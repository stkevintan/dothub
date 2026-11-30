/**
 * sing-box outbounds → nodes (the inverse of src/render/singbox.ts outbound()). Settings a node
 * cannot carry are refused, never dropped; errors never include credentials.
 */
import { nodeSchema, type Node } from "./schema.js";

type Obj = Record<string, unknown>;

const SB_KEYS = new Set([
  "type", "tag", "server", "server_port", "method", "password", "uuid", "security", "alter_id", "flow", "tls", "transport",
  "network", "up_mbps", "down_mbps", "obfs", "congestion_control",
  // checked below (refused when they do something)
  "plugin", "multiplex", "detour", "server_ports", "hop_interval",
]);
const SB_TLS_KEYS = new Set([
  "enabled", "server_name", "insecure", "alpn", "utls", "reality",
  "certificate", "certificate_path", "certificate_public_key_sha256", "client_certificate", "client_key", "ech",
]);

/** Outbound types that are not proxies (groups, direct, dns…): skipped on import, not errors. */
export const NON_PROXY = new Set(["selector", "urltest", "direct", "block", "dns"]);

const s = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : String(v));
const on = (v: unknown) => v === true || (typeof v === "string" && /^true$/i.test(v));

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

function tls(o: Obj): { tls?: Obj; reality?: Obj } {
  const t = o.tls as Obj | undefined;
  if (!t || !on(t.enabled)) return {};
  const unknownTls = Object.keys(t).filter((k) => !SB_TLS_KEYS.has(k));
  if (unknownTls.length) throw new Error(`unsupported tls setting(s): ${unknownTls.join(", ")}`);
  for (const k of ["certificate", "certificate_path", "certificate_public_key_sha256", "client_certificate", "client_key", "ech"])
    if (t[k]) throw new Error(`tls.${k} (certificate pinning / client certificates / ECH) is not supported`);
  const utls = t.utls as Obj | undefined;
  const reality = t.reality as Obj | undefined;
  return {
    tls: {
      sni: s(t.server_name),
      insecure: on(t.insecure) ? true : undefined,
      alpn: Array.isArray(t.alpn) ? t.alpn.map(String) : undefined,
      fingerprint: on(utls?.enabled) ? s(utls?.fingerprint) : undefined,
    },
    reality: on(reality?.enabled) ? { public_key: s(reality!.public_key) ?? "", short_id: s(reality!.short_id) } : undefined,
  };
}

function transport(o: Obj) {
  const t = o.transport as Obj | undefined;
  if (!t) return undefined;
  if (t.type === "ws") {
    const headers = (t.headers ?? {}) as Obj;
    const extra = Object.keys(headers).filter((h) => h.toLowerCase() !== "host");
    if (extra.length) throw new Error(`transport header(s) ${extra.join(", ")} are not supported (only Host)`);
    if (t.max_early_data || t.early_data_header_name) throw new Error("ws early data is not supported");
    return { type: "ws" as const, path: s(t.path), host: s(headers.Host) ?? s(headers.host) };
  }
  if (t.type === "grpc") return { type: "grpc" as const, service_name: s(t.service_name) ?? "" };
  throw new Error(`transport "${String(t.type)}" is not supported`);
}

export function fromSingbox(o: Obj): Node {
  const type = s(o.type);
  // Only keys this converter understands; others (udp_over_tcp, packet_encoding, domain_strategy, …)
  // could change how traffic goes, so they are refused, never dropped.
  const unknown = Object.keys(o).filter((k) => !SB_KEYS.has(k));
  if (unknown.length) throw new Error(`unsupported setting(s): ${unknown.join(", ")}`);
  if (o.multiplex && on((o.multiplex as Obj).enabled)) throw new Error("multiplex is not supported");
  if (o.detour) throw new Error("detour is not supported");
  const tcpOnly = o.network === "tcp";
  if (o.network && !tcpOnly) throw new Error(`network "${String(o.network)}" is not supported`);
  const base = { name: (s(o.tag) ?? "").trim(), server: s(o.server) ?? "", port: Number(o.server_port ?? 0), udp: tcpOnly ? false : undefined };
  let node: unknown;
  switch (type) {
    case "shadowsocks":
      if (o.plugin) throw new Error("shadowsocks plugins are not supported");
      node = { ...base, type: "ss", method: s(o.method), password: o.password == null || o.password === "" ? (["none", "plain"].includes(String(o.method)) ? "" : undefined) : String(o.password) };
      break;
    case "vmess":
      if (Number(o.alter_id ?? 0) !== 0) throw new Error("VMess alter_id other than 0 is not supported");
      node = { ...base, type: "vmess", uuid: s(o.uuid), security: s(o.security), ...tls(o), transport: transport(o) };
      break;
    case "vless":
      node = { ...base, type: "vless", uuid: s(o.uuid), flow: s(o.flow), ...tls(o), transport: transport(o) };
      break;
    case "trojan":
      node = { ...base, type: "trojan", password: s(o.password), ...tls(o), transport: transport(o) };
      break;
    case "hysteria2": {
      const obfs = o.obfs as Obj | undefined;
      if (o.server_ports || o.hop_interval) throw new Error("port hopping is not supported");
      node = {
        ...base,
        udp: undefined,
        type: "hysteria2",
        password: s(o.password),
        up_mbps: o.up_mbps !== undefined ? Number(o.up_mbps) : undefined,
        down_mbps: o.down_mbps !== undefined ? Number(o.down_mbps) : undefined,
        obfs: obfs ? { type: s(obfs.type), password: s(obfs.password) ?? "" } : undefined,
        ...tls(o),
      };
      break;
    }
    case "tuic":
      node = { ...base, udp: undefined, type: "tuic", uuid: s(o.uuid), password: s(o.password), congestion_control: s(o.congestion_control), ...tls(o) };
      break;
    default:
      throw new Error(`outbound type "${type ?? "?"}" is not supported`);
  }
  const r = nodeSchema.safeParse(clean(node));
  if (!r.success) throw new Error(`invalid ${type} outbound "${base.name}": ` + r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  return r.data;
}

/** Does this parsed document look like sing-box (a config with outbounds, or outbound objects)? */
export function isSingbox(doc: unknown): boolean {
  const looks = (x: unknown) => !!x && typeof x === "object" && "server_port" in (x as Obj) || (!!x && typeof x === "object" && NON_PROXY.has(String((x as Obj).type)) && "tag" in (x as Obj));
  if (Array.isArray(doc)) return doc.some(looks);
  if (doc && typeof doc === "object") return Array.isArray((doc as Obj).outbounds) || looks(doc);
  return false;
}
