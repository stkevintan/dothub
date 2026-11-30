/**
 * Clash / mihomo proxy definitions → nodes, and splitting pasted input (links and/or YAML)
 * into node values. A node's vault item holds either a share link or one proxy as JSON.
 */
import { parse } from "yaml";
import { parseShareLink } from "./links.js";
import { nodeSchema, type Node } from "./schema.js";
import { NON_PROXY, fromSingbox, isSingbox } from "./singbox-import.js";

type Obj = Record<string, unknown>;

const s = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : String(v));
const n = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));
// YAML core booleans (what mihomo reads): true/True/TRUE, false/False/FALSE.
const isTrue = (v: unknown) => v === true || (typeof v === "string" && /^true$/i.test(v));
const isFalse = (v: unknown) => v === false || (typeof v === "string" && /^false$/i.test(v));
const b = (v: unknown) => (isTrue(v) ? true : undefined);

/**
 * Parse pasted or stored text. JSON keeps its own types. YAML is read with the failsafe schema,
 * so every scalar stays the string it was written as: mihomo reads passwords, uuids and short
 * ids as strings, and the core schema would turn "0123" into 123 or "1e10" into 10000000000.
 */
export function parseText(text: string): unknown {
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.parse(t);
    } catch {
      // not JSON: a YAML flow mapping/sequence
    }
  }
  // merge: YAML `<<: *anchor` keys, which hand-written Clash configs use to share settings.
  return parse(t, { schema: "failsafe", merge: true });
}
const PREFIX: Record<string, number> = { "": 1e-6, k: 1e-3, m: 1, g: 1e3, t: 1e6 };

/** mihomo bandwidth ("100", "100 Mbps", "1 Gbps", "500 KBps") → Mbps. Unknown units are refused. */
export const mbps = (v: unknown) => {
  if (v === undefined || v === null || v === "") return undefined;
  const m = String(v).trim().match(/^([\d.]+)\s*([A-Za-z]*)$/);
  if (!m) throw new Error(`bandwidth "${v}" is not understood`);
  const unit = m[2]!;
  if (!unit) return Number(m[1]); // a bare number is Mbps
  // "bps" = bits, "Bps" = bytes; the prefix (k/M/G/T) may be either case.
  const tail = unit.slice(-3);
  const factor = PREFIX[unit.slice(0, -3).toLowerCase()];
  if ((tail !== "bps" && tail !== "Bps") || factor === undefined) throw new Error(`bandwidth unit "${unit}" is not supported`);
  return Math.round(Number(m[1]) * factor * (tail === "Bps" ? 8 : 1) * 1000) / 1000;
};

function clean<T>(o: T): T {
  if (Array.isArray(o)) return o.map(clean) as T;
  if (o && typeof o === "object") {
    const out: Obj = {};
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

function tls(p: Obj, sniKey: "sni" | "servername") {
  // Certificate pinning and client certificates cannot be carried to both clients; dropping
  // them (with skip-cert-verify) would silently remove server authentication.
  for (const k of ["fingerprint", "certificate", "private-key"])
    if (p[k]) throw new Error(`TLS "${k}" (certificate pinning / client certificates) is not supported`);
  const alpn = Array.isArray(p.alpn) ? p.alpn.map(String) : undefined;
  return { sni: s(p[sniKey]) ?? s(p.sni) ?? s(p.servername), insecure: b(p["skip-cert-verify"]), alpn, fingerprint: s(p["client-fingerprint"]) };
}

function transport(p: Obj) {
  const net = s(p.network) ?? "tcp";
  if (net === "ws") {
    const o = (p["ws-opts"] ?? {}) as Obj;
    const headers = (o.headers ?? {}) as Obj;
    // Only Host can be carried to both clients; refuse rather than silently drop others.
    const extra = Object.keys(headers).filter((h) => h.toLowerCase() !== "host");
    if (extra.length) throw new Error(`WebSocket header(s) ${extra.join(", ")} are not supported (only Host)`);
    for (const k of ["max-early-data", "early-data-header-name", "v2ray-http-upgrade"]) if (o[k] !== undefined && !isFalse(o[k]) && String(o[k]) !== "0" && o[k] !== "") throw new Error(`ws-opts.${k} is not supported`);
    return { type: "ws" as const, path: s(o.path), host: s(headers.Host) ?? s(headers.host) };
  }
  if (net === "grpc") return { type: "grpc" as const, service_name: s(((p["grpc-opts"] ?? {}) as Obj)["grpc-service-name"]) ?? "" };
  if (net === "tcp") return undefined;
  throw new Error(`network "${net}" is not supported`);
}

/** Proxy keys fromClash understands (others are refused). */
const CLASH_KEYS = new Set([
  "name", "type", "server", "port", "udp", "cipher", "password", "uuid", "alterId", "flow", "tls", "servername", "sni",
  "skip-cert-verify", "alpn", "client-fingerprint", "reality-opts", "network", "ws-opts", "grpc-opts", "up", "down",
  "obfs", "obfs-password", "congestion-controller",
  // checked below (refused when they do something)
  "plugin", "smux", "dialer-proxy", "ports", "hop-interval", "fingerprint", "certificate", "private-key",
]);

/** One clash proxy mapping → node. Errors never include credentials. */
export function fromClash(p: Obj): Node {
  const type = s(p.type);
  // Only keys this converter understands are accepted: anything else (udp-over-tcp, ip-version,
  // interface-name, tfo, …) could change how traffic goes, so it is refused, never dropped.
  const unknown = Object.keys(p).filter((k) => !CLASH_KEYS.has(k));
  if (unknown.length) throw new Error(`unsupported setting(s): ${unknown.join(", ")}`);
  // Settings that change where or how traffic goes: refused, never dropped.
  if (s(p["dialer-proxy"])) throw new Error("dialer-proxy (chained proxies) is not supported");
  if (p.smux && isTrue((p.smux as Obj).enabled)) throw new Error("smux (multiplexing) is not supported");
  if (s(p.ports) || s(p["hop-interval"])) throw new Error("port hopping (ports / hop-interval) is not supported");
  // mihomo: udp defaults to off for ss/vmess/vless/trojan; hysteria2 and tuic are UDP anyway.
  const udpDefaultOff = type === "ss" || type === "vmess" || type === "vless" || type === "trojan";
  const udp = udpDefaultOff ? (isTrue(p.udp) ? undefined : false) : undefined; // hysteria2/tuic: always UDP
  const base = { name: (s(p.name) ?? "").trim(), server: s(p.server) ?? "", port: n(p.port) ?? 0, udp };
  let node: unknown;
  switch (type) {
    case "ss":
      if (p.plugin) throw new Error("ss plugins are not supported");
      node = { ...base, type: "ss", method: s(p.cipher), password: p.password == null ? (["none", "plain"].includes(String(p.cipher)) ? "" : undefined) : String(p.password) }; // none/plain have no password
      break;
    case "vmess":
      // Rendered with alterId 0 (AEAD); legacy alter IDs would change the authentication.
      if (Number(p.alterId ?? 0) !== 0) throw new Error("VMess alterId other than 0 is not supported");
      node = { ...base, type: "vmess", uuid: s(p.uuid), security: s(p.cipher), tls: isTrue(p.tls) ? tls(p, "servername") : undefined, transport: transport(p) };
      break;
    case "vless": {
      const reality = p["reality-opts"] as Obj | undefined;
      node = {
        ...base,
        type: "vless",
        uuid: s(p.uuid),
        flow: s(p.flow),
        tls: isTrue(p.tls) || reality ? tls(p, "servername") : undefined,
        reality: reality ? { public_key: s(reality["public-key"]) ?? "", short_id: s(reality["short-id"]) } : undefined,
        transport: transport(p),
      };
      break;
    }
    case "trojan":
      node = { ...base, type: "trojan", password: s(p.password), tls: tls(p, "sni"), transport: transport(p) };
      break;
    case "hysteria2":
      node = {
        ...base,
        type: "hysteria2",
        password: s(p.password),
        up_mbps: mbps(p.up),
        down_mbps: mbps(p.down),
        obfs: s(p.obfs) ? { type: s(p.obfs), password: s(p["obfs-password"]) ?? "" } : undefined,
        tls: tls(p, "sni"),
      };
      break;
    case "tuic":
      node = { ...base, type: "tuic", uuid: s(p.uuid), password: s(p.password), congestion_control: s(p["congestion-controller"]), tls: tls(p, "sni") };
      break;
    default:
      throw new Error(`proxy type "${type ?? "?"}" is not supported`);
  }
  const r = nodeSchema.safeParse(clean(node));
  if (!r.success) throw new Error(`invalid ${type} proxy "${base.name}": ` + r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  if (!r.data.name) throw new Error(`${type} proxy has no name`);
  return r.data;
}

/** Marker of a node stored in this project's own format (what the portal form saves). */
export const NODE_FORMAT = "sub-worker/node@1";

function nativeNode(obj: Obj, fallbackName?: string): Node {
  const { format: _f, ...rest } = obj;
  const r = nodeSchema.safeParse({ ...rest, name: rest.name ?? fallbackName });
  if (!r.success) throw new Error("invalid node: " + r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  return r.data;
}

/** The vault value for a node in the native format. */
export const nodeValue = (node: Node): string => JSON.stringify({ format: NODE_FORMAT, ...node });

/** Fields that authenticate to the server: never sent back to the browser. */
export function redact(node: Node): Node {
  const copy = JSON.parse(JSON.stringify(node)) as Obj;
  for (const k of ["password", "uuid"]) if (k in copy) copy[k] = "";
  if (copy.obfs && typeof copy.obfs === "object") (copy.obfs as Obj).password = "";
  return copy as unknown as Node;
}

/** Apply an edit: empty secret fields keep their current values. */
export function mergeSecrets(current: Node, edited: Obj): Obj {
  const cur = current as unknown as Obj;
  const out = { ...edited };
  for (const k of ["password", "uuid"]) if ((out[k] === "" || out[k] === undefined) && cur[k] !== undefined && out.type === cur.type) out[k] = cur[k];
  const eo = out.obfs as Obj | undefined, co = cur.obfs as Obj | undefined;
  if (eo && co && !eo.password) out.obfs = { ...eo, password: co.password };
  return out;
}

/** A stored node value: a share link, one clash proxy as JSON/YAML, or a native node. */
export function parseNodeValue(value: string, fallbackName?: string): Node {
  const v = value.trim();
  if (/^[a-z0-9]+:\/\//i.test(v)) return parseShareLink(v, fallbackName);
  let p: unknown;
  try {
    p = parseText(v);
  } catch {
    throw new Error("neither a share link nor a clash proxy");
  }
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("neither a share link nor a clash proxy");
  const obj = p as Obj;
  if (obj.format === NODE_FORMAT) return nativeNode(obj, fallbackName);
  return fromClash({ ...obj, name: obj.name ?? fallbackName });
}

/** What to store for one pasted node: its parsed form and the value kept in the vault. */
export interface Pasted {
  node: Node;
  value: string;
}

/**
 * Split pasted text into nodes: share links (one per line), or YAML that is a whole clash
 * config (`proxies:`), a list of proxies, or a single proxy. Returns the nodes and per-entry errors.
 */
export function parsePasted(text: string, fallbackName?: string): { nodes: Pasted[]; errors: string[] } {
  const t = text.trim();
  const nodes: Pasted[] = [];
  const errors: string[] = [];
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length && lines.every((l) => /^[a-z0-9]+:\/\//i.test(l))) {
    lines.forEach((l, i) => {
      try {
        // A name given beside a single link without "#name" is used for it, and kept in the stored link.
        const node = parseShareLink(l, lines.length === 1 ? fallbackName : undefined);
        // A name that came from the Name field (not the link) is kept by storing the node in
        // the native format; links like vmess:// would otherwise lose it on the next read.
        const fromLink = (() => {
          try {
            return parseShareLink(l).name === node.name;
          } catch {
            return false;
          }
        })();
        nodes.push({ node, value: fromLink ? l : nodeValue(node) });
      } catch (e) {
        errors.push(`line ${i + 1}: ${(e as Error).message}`);
      }
    });
    return { nodes, errors };
  }
  let doc: unknown;
  try {
    doc = parseText(t);
  } catch (e) {
    return { nodes, errors: [`not share links and not valid YAML: ${(e as Error).message.split("\n")[0]}`] };
  }
  // sing-box: a whole config (outbounds), a list of outbounds, or one outbound.
  if (isSingbox(doc)) {
    const outs: unknown[] = Array.isArray(doc) ? doc : Array.isArray((doc as Obj).outbounds) ? ((doc as Obj).outbounds as unknown[]) : [doc];
    outs.forEach((o, i) => {
      if (!o || typeof o !== "object") return errors.push(`outbound ${i + 1}: not an object`);
      if (NON_PROXY.has(String((o as Obj).type))) return; // groups, direct, dns…: not nodes
      try {
        const node = fromSingbox(o as Obj);
        nodes.push({ node, value: nodeValue(node) });
      } catch (e) {
        errors.push(`outbound ${i + 1}: ${(e as Error).message}`);
      }
    });
    if (!nodes.length && !errors.length) errors.push("no proxy outbounds found");
    return { nodes, errors };
  }
  const list: unknown[] = Array.isArray(doc) ? doc : doc && typeof doc === "object" && Array.isArray((doc as Obj).proxies) ? ((doc as Obj).proxies as unknown[]) : doc && typeof doc === "object" ? [doc] : [];
  if (!list.length) return { nodes, errors: ["no proxies found (expected share links, Clash YAML or sing-box JSON)"] };
  list.forEach((p, i) => {
    try {
      if (!p || typeof p !== "object") throw new Error("not a mapping");
      const node = fromClash(p as Obj);
      nodes.push({ node, value: JSON.stringify(p) });
    } catch (e) {
      errors.push(`proxy ${i + 1}: ${(e as Error).message}`);
    }
  });
  return { nodes, errors };
}
