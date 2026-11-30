/**
 * Parse standard proxy share links into nodes:
 *   ss://  (SIP002 and legacy), trojan://, vless://, vmess:// (v2 JSON), hysteria2:// (hy2://), tuic://
 * Runs in Node, Workers and browsers (atob/URL only). Throws with a message that never
 * includes the link itself, since links carry passwords.
 */
import { nodeSchema, type Node } from "./schema.js";

function b64decode(s: string): string {
  const t = s.replace(/-/g, "+").replace(/_/g, "/").replace(/\s/g, "");
  const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

const dec = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Host without IPv6 brackets. */
const host = (u: URL) => u.hostname.replace(/^\[|\]$/g, "");

function port(u: URL, fallback?: number): number {
  const p = u.port ? Number(u.port) : fallback;
  if (!p) throw new Error("link has no port");
  return p;
}

function tls(q: URLSearchParams, defaultSni?: string) {
  // Certificate pins cannot be carried to both clients; refuse rather than drop them.
  if (q.get("pinSHA256") || q.get("pcs")) throw new Error("certificate pinning is not supported");
  const sni = q.get("sni") || q.get("peer") || defaultSni;
  const insecure = ["1", "true"].includes(q.get("allowInsecure") ?? q.get("insecure") ?? "");
  const alpn = q.get("alpn")?.split(",").filter(Boolean);
  const fp = q.get("fp") || undefined;
  return { sni: sni || undefined, insecure: insecure || undefined, alpn: alpn?.length ? alpn : undefined, fingerprint: fp };
}

type Transport = { type: "ws"; path?: string; host?: string } | { type: "grpc"; service_name: string };

function transport(q: URLSearchParams): Transport | undefined {
  const type = q.get("type") ?? q.get("net") ?? "tcp";
  if (type === "ws") return { type: "ws", path: q.get("path") ? dec(q.get("path")!) : undefined, host: q.get("host") || undefined };
  if (type === "grpc") return { type: "grpc", service_name: q.get("serviceName") || q.get("service_name") || "" };
  if (type === "tcp" || type === "") return undefined;
  throw new Error(`transport "${type}" is not supported`);
}

/** Drop undefined values (and empty objects) so the result validates cleanly. */
function clean<T>(o: T): T {
  if (Array.isArray(o)) return o.map(clean) as T;
  if (o && typeof o === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      if (v === undefined) continue;
      const c = clean(v);
      // An empty `tls` still means "TLS on" (server name defaults to the server): keep it.
      if (c && typeof c === "object" && !Array.isArray(c) && !Object.keys(c).length && k !== "tls") continue;
      out[k] = c;
    }
    return out as T;
  }
  return o;
}

export function parseShareLink(link: string, fallbackName?: string): Node {
  const trimmed = link.trim();
  const scheme = trimmed.slice(0, trimmed.indexOf("://")).toLowerCase();
  if (!scheme) throw new Error("not a share link (expected scheme://…)");
  const name = (fragment: string) => dec(fragment.replace(/^#/, "")).trim() || fallbackName || "";

  let node: unknown;
  if (scheme === "vmess") {
    const j = JSON.parse(b64decode(trimmed.slice(8).split("#")[0]!)) as Record<string, string | number | undefined>;
    // Rendered with alterId 0 (AEAD); a legacy alter ID would change the authentication.
    if (Number(j.aid ?? 0) !== 0) throw new Error("VMess alterId other than 0 is not supported");
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(j)) if (v !== undefined && v !== "") q.set(k, String(v));
    const useTls = j.tls === "tls";
    node = {
      name: String(j.ps ?? "").trim() || fallbackName,
      type: "vmess",
      server: String(j.add),
      port: Number(j.port),
      uuid: String(j.id),
      security: j.scy ? String(j.scy) : undefined,
      tls: useTls ? tls(q, (j.sni as string) || (j.host as string) || undefined) : undefined,
      transport: transport(new URLSearchParams({ type: String(j.net ?? "tcp"), path: String(j.path ?? ""), host: String(j.host ?? ""), serviceName: String(j.path ?? "") })),
    };
  } else if (scheme === "ss") {
    const rest = trimmed.slice(5);
    const [body = "", frag = ""] = rest.split("#");
    let method: string, password: string, server: string, p: number;
    if (body.includes("@")) {
      // SIP002: userinfo is base64url(method:password), or percent-encoded method:password (SS2022).
      const u = new URL(`ss://${body}`);
      const info = dec(u.username) + (u.password ? `:${dec(u.password)}` : "");
      const plain = info.includes(":") ? info : b64decode(info);
      const i = plain.indexOf(":");
      method = plain.slice(0, i);
      password = plain.slice(i + 1);
      server = host(u);
      p = port(u);
      if (u.searchParams.get("plugin")) throw new Error("ss plugins are not supported");
    } else {
      // Legacy: base64(method:password@host:port)
      const plain = b64decode(body.split("?")[0]!);
      const m = plain.match(/^([^:]+):(.*)@([^@]+):(\d+)$/);
      if (!m) throw new Error("malformed ss link");
      method = m[1]!;
      password = m[2]!;
      server = m[3]!.replace(/^\[|\]$/g, "");
      p = Number(m[4]);
    }
    node = { name: name(frag), type: "ss", server, port: p, method, password };
  } else {
    const normalized = scheme === "hy2" ? `hysteria2${trimmed.slice(3)}` : trimmed;
    const u = new URL(normalized.replace(/^[a-z0-9]+:\/\//i, "http://"));
    const q = u.searchParams;
    const n = name(u.hash);
    const user = dec(u.username);
    if (scheme === "trojan") {
      node = { name: n, type: "trojan", server: host(u), port: port(u, 443), password: user, tls: tls(q, host(u)), transport: transport(q) };
    } else if (scheme === "vless") {
      const security = q.get("security") ?? "none";
      node = {
        name: n,
        type: "vless",
        server: host(u),
        port: port(u, 443),
        uuid: user,
        flow: q.get("flow") || undefined,
        tls: security === "tls" || security === "reality" ? tls(q) : undefined,
        reality: security === "reality" ? { public_key: q.get("pbk") ?? "", short_id: q.get("sid") || undefined } : undefined,
        transport: transport(q),
      };
    } else if (scheme === "hysteria2" || scheme === "hy2") {
      const obfs = q.get("obfs");
      node = {
        name: n,
        type: "hysteria2",
        server: host(u),
        port: port(u, 443),
        password: user + (u.password ? `:${dec(u.password)}` : ""),
        obfs: obfs ? { type: obfs, password: q.get("obfs-password") ?? "" } : undefined,
        up_mbps: q.get("upmbps") ? Number(q.get("upmbps")) : undefined,
        down_mbps: q.get("downmbps") ? Number(q.get("downmbps")) : undefined,
        tls: tls(q),
      };
    } else if (scheme === "tuic") {
      node = {
        name: n,
        type: "tuic",
        server: host(u),
        port: port(u, 443),
        uuid: user,
        password: dec(u.password),
        congestion_control: q.get("congestion_control") || undefined,
        tls: tls(q),
      };
    } else throw new Error(`unsupported link type "${scheme}"`);
  }

  if (!(node as { name?: string }).name) throw new Error(`${scheme} link has no name: add "#Name" to it or fill in the Name field`);
  const parsed = nodeSchema.safeParse(clean(node));
  if (!parsed.success)
    throw new Error(`invalid ${scheme} link: ` + parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  return parsed.data;
}

/** A display-safe summary: everything but credentials. */
export function describeNode(n: Node): { name: string; type: string; server: string; port: number } {
  return { name: n.name, type: n.type, server: n.server, port: n.port };
}
