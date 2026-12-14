export type NodeProtocol = "ss" | "trojan" | "vless" | "vmess" | "hysteria2" | "tuic" | "anytls";
export type NodeSecurity = "none" | "tls" | "reality";
export type NodeTransport = "tcp" | "ws" | "grpc";

export interface NodeFormState {
  type: NodeProtocol;
  name: string;
  server: string;
  port: string;
  udp: boolean;
  method: string;
  password: string;
  uuid: string;
  flow: string;
  security: NodeSecurity;
  vmessCipher: string;
  sni: string;
  insecure: boolean;
  alpn: string;
  fingerprint: string;
  publicKey: string;
  shortId: string;
  transport: NodeTransport;
  wsPath: string;
  wsHost: string;
  grpcService: string;
  obfs: boolean;
  obfsPassword: string;
  up: string;
  down: string;
  congestion: string;
}

export const NODE_PROTOCOLS: { value: NodeProtocol; label: string }[] = [
  { value: "ss", label: "Shadowsocks" },
  { value: "trojan", label: "Trojan" },
  { value: "vless", label: "VLESS" },
  { value: "vmess", label: "VMess" },
  { value: "hysteria2", label: "Hysteria2" },
  { value: "tuic", label: "TUIC v5" },
  { value: "anytls", label: "AnyTLS" },
];

export const SS_METHODS = [
  "2022-blake3-aes-128-gcm",
  "2022-blake3-aes-256-gcm",
  "2022-blake3-chacha20-poly1305",
  "aes-128-gcm",
  "aes-256-gcm",
  "chacha20-ietf-poly1305",
];

export const VMESS_CIPHERS = ["auto", "aes-128-gcm", "chacha20-poly1305", "zero", "none"];
export const FINGERPRINTS = ["", "chrome", "firefox", "safari", "edge", "ios", "android", "random"];
export const VLESS_FLOWS = ["", "xtls-rprx-vision"];
export const TUIC_CONGESTIONS = ["bbr", "cubic", "new_reno"];

export const DEFAULT_PORT: Record<NodeProtocol, string> = {
  ss: "8388",
  trojan: "443",
  vless: "443",
  vmess: "443",
  hysteria2: "443",
  tuic: "443",
  anytls: "443",
};

export function emptyNodeForm(type: NodeProtocol = "vless"): NodeFormState {
  return {
    type,
    name: "",
    server: "",
    port: DEFAULT_PORT[type],
    udp: true,
    method: SS_METHODS[0]!,
    password: "",
    uuid: "",
    flow: "",
    security: "tls",
    vmessCipher: "auto",
    sni: "",
    insecure: false,
    alpn: "",
    fingerprint: "",
    publicKey: "",
    shortId: "",
    transport: "tcp",
    wsPath: "",
    wsHost: "",
    grpcService: "",
    obfs: false,
    obfsPassword: "",
    up: "",
    down: "",
    congestion: "bbr",
  };
}

function cleanObj<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Build a strict nodeSchema-compatible payload from form state. */
export function toNode(f: NodeFormState): Record<string, unknown> {
  const buildTls = (on: boolean) => {
    if (!on) return undefined;
    const alpn = f.alpn
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return cleanObj({
      sni: f.sni.trim() || undefined,
      insecure: f.insecure || undefined,
      alpn: alpn.length ? alpn : undefined,
      fingerprint: f.fingerprint.trim() || undefined,
    });
  };

  const buildTransport = () => {
    if (f.transport === "ws") {
      return cleanObj({
        type: "ws",
        path: f.wsPath.trim() || undefined,
        host: f.wsHost.trim() || undefined,
      });
    }
    if (f.transport === "grpc") {
      return { type: "grpc", service_name: f.grpcService.trim() };
    }
    return undefined;
  };

  const udpSwitch =
    f.type === "ss" || f.type === "vmess" || f.type === "vless" || f.type === "trojan" || f.type === "anytls";
  const base = cleanObj({
    name: f.name.trim(),
    server: f.server.trim(),
    port: Number(f.port || DEFAULT_PORT[f.type]),
    udp: udpSwitch && !f.udp ? false : undefined,
  });

  switch (f.type) {
    case "ss":
      return { ...base, type: "ss", method: f.method, password: f.password };
    case "trojan":
      return cleanObj({
        ...base,
        type: "trojan",
        password: f.password,
        tls: buildTls(true),
        transport: buildTransport(),
      });
    case "vless":
      return cleanObj({
        ...base,
        type: "vless",
        uuid: f.uuid.trim(),
        flow: f.flow.trim() || undefined,
        tls: buildTls(f.security !== "none"),
        reality:
          f.security === "reality"
            ? cleanObj({
                public_key: f.publicKey.trim(),
                short_id: f.shortId.trim() || undefined,
              })
            : undefined,
        transport: buildTransport(),
      });
    case "vmess":
      return cleanObj({
        ...base,
        type: "vmess",
        uuid: f.uuid.trim(),
        security: f.vmessCipher.trim() || undefined,
        tls: buildTls(f.security === "tls"),
        transport: buildTransport(),
      });
    case "hysteria2":
      return cleanObj({
        ...base,
        type: "hysteria2",
        password: f.password,
        obfs: f.obfs ? { type: "salamander", password: f.obfsPassword } : undefined,
        up_mbps: f.up.trim() ? Number(f.up) : undefined,
        down_mbps: f.down.trim() ? Number(f.down) : undefined,
        tls: buildTls(true),
      });
    case "tuic":
      return cleanObj({
        ...base,
        type: "tuic",
        uuid: f.uuid.trim(),
        password: f.password,
        congestion_control: f.congestion.trim() || undefined,
        tls: buildTls(true),
      });
    case "anytls":
      return cleanObj({
        ...base,
        type: "anytls",
        password: f.password,
        tls: buildTls(true),
      });
  }
}

/** Hydrate form state from a redacted node object returned by GET /api/nodes/:id. */
export function fromNode(n: Record<string, unknown>): NodeFormState {
  const type = (typeof n.type === "string" ? n.type : "vless") as NodeProtocol;
  const t = (n.tls as Record<string, unknown> | undefined) ?? {};
  const tr = (n.transport as Record<string, unknown> | undefined) ?? {};
  const re = (n.reality as Record<string, unknown> | undefined) ?? undefined;
  const obfs = (n.obfs as Record<string, unknown> | undefined) ?? undefined;
  return {
    ...emptyNodeForm(type),
    type,
    name: String(n.name ?? ""),
    server: String(n.server ?? ""),
    port: n.port !== undefined ? String(n.port) : DEFAULT_PORT[type],
    udp: n.udp !== false,
    method: typeof n.method === "string" ? n.method : SS_METHODS[0]!,
    password: "",
    uuid: "",
    flow: typeof n.flow === "string" ? n.flow : "",
    security: re ? "reality" : n.tls ? "tls" : "none",
    vmessCipher: typeof n.security === "string" ? n.security : "auto",
    sni: typeof t.sni === "string" ? t.sni : "",
    insecure: Boolean(t.insecure),
    alpn: Array.isArray(t.alpn) ? (t.alpn as string[]).join(", ") : "",
    fingerprint: typeof t.fingerprint === "string" ? t.fingerprint : "",
    publicKey: typeof re?.public_key === "string" ? re.public_key : "",
    shortId: typeof re?.short_id === "string" ? re.short_id : "",
    transport: (typeof tr.type === "string" ? tr.type : "tcp") as NodeTransport,
    wsPath: typeof tr.path === "string" ? tr.path : "",
    wsHost: typeof tr.host === "string" ? tr.host : "",
    grpcService: typeof tr.service_name === "string" ? tr.service_name : "",
    obfs: Boolean(obfs),
    obfsPassword: "",
    up: n.up_mbps !== undefined ? String(n.up_mbps) : "",
    down: n.down_mbps !== undefined ? String(n.down_mbps) : "",
    congestion: typeof n.congestion_control === "string" ? n.congestion_control : "bbr",
  };
}
