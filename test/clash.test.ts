import { describe, expect, it } from "vitest";
import { fromClash, mergeSecrets, nodeValue, parseNodeValue, parsePasted, redact } from "../src/clash.js";
import { proxy } from "../src/render/mihomo.js";
import { vaultNodes } from "../src/render/index.js";

const PROXIES = [
  { name: "SS", type: "ss", server: "a.example", port: 8388, udp: true, cipher: "2022-blake3-aes-128-gcm", password: "AAAAAAAAAAAAAAAAAAAAAA==" },
  { name: "TJ", type: "trojan", server: "b.example", port: 443, udp: true, password: "p", sni: "b.example", "skip-cert-verify": true, network: "ws", "ws-opts": { path: "/ws", headers: { Host: "h.example" } } },
  {
    name: "VL", type: "vless", server: "c.example", port: 443, udp: true, uuid: "u", flow: "xtls-rprx-vision", tls: true, servername: "www.example.com", "client-fingerprint": "chrome",
    "reality-opts": { "public-key": "PK", "short-id": "ab" },
  },
  { name: "VM", type: "vmess", server: "d.example", port: 443, udp: true, uuid: "u", alterId: 0, cipher: "auto", tls: true, servername: "d.example", network: "grpc", "grpc-opts": { "grpc-service-name": "svc" } },
  { name: "HY", type: "hysteria2", server: "e.example", port: 443, udp: true, password: "p", up: "20 Mbps", down: "100 Mbps", obfs: "salamander", "obfs-password": "o", sni: "e.example" },
  { name: "TU", type: "tuic", server: "f.example", port: 443, udp: true, uuid: "u", password: "p", "congestion-controller": "bbr", sni: "f.example", alpn: ["h3"] },
];

describe("clash proxies", () => {
  for (const p of PROXIES)
    it(`round-trips ${p.type} through the renderer`, () => {
      expect(proxy(fromClash(p))).toEqual(p);
    });

  it("rejects what cannot be rendered, without echoing credentials", () => {
    expect(() => fromClash({ name: "x", type: "wireguard", server: "s", port: 1 })).toThrow(/wireguard/);
    expect(() => fromClash({ name: "x", type: "ss", server: "s", port: 1, cipher: "aes-128-gcm", password: "secret", plugin: "obfs" })).toThrow(/plugins/);
    try {
      fromClash({ name: "x", type: "ss", server: "s", port: "nope", cipher: "aes-128-gcm", password: "secret" });
    } catch (e) {
      expect((e as Error).message).not.toContain("secret");
    }
  });

  it("splits pasted input: links per line, a whole config, a list, or one proxy", () => {
    expect(parsePasted("trojan://p@a.example:443#A\nss://YWVzLTEyOC1nY206cA@b.example:1#B").nodes.map((x) => x.node.name)).toEqual(["A", "B"]);
    expect(parsePasted("mixed-port: 7890\nproxies:\n  - { name: X, type: trojan, server: x.example, port: 443, password: p }\n").nodes.map((x) => x.node.name)).toEqual(["X"]);
    expect(parsePasted("- { name: Y, type: trojan, server: y.example, port: 443, password: p }").nodes).toHaveLength(1);
    expect(parsePasted("{ name: Z, type: trojan, server: z.example, port: 443, password: p }").nodes).toHaveLength(1);
    expect(parsePasted("hello: world").errors[0]).toMatch(/unsupported setting/);
  });
});

describe("node values in the vault", () => {
  it("accepts share links, clash JSON and the native format", () => {
    const native = nodeValue({ name: "N", type: "trojan", server: "n.example", port: 443, password: "p" });
    const nodes = vaultNodes("node-", [
      { item: "node-a", link: "trojan://p@a.example:443#A" },
      { item: "node-b", link: JSON.stringify(PROXIES[0]) },
      { item: "node-n", link: native },
    ]);
    expect(nodes.map((x) => x.name)).toEqual(["A", "SS", "N"]);
    expect(parseNodeValue(native).type).toBe("trojan");
  });

  it("redacts credentials and merges them back when left empty", () => {
    const n = fromClash(PROXIES[4]!);
    const r = redact(n) as unknown as Record<string, unknown>;
    expect(r.password).toBe("");
    expect((r.obfs as Record<string, unknown>).password).toBe("");
    const merged = mergeSecrets(n, { ...r, port: 8443 }) as Record<string, unknown>;
    expect(merged).toMatchObject({ password: "p", port: 8443, obfs: { password: "o" } });
    // Switching protocol does not carry credentials over.
    expect(mergeSecrets(n, { ...r, type: "trojan" }).password).toBe("");
  });
});

describe("TLS without explicit settings", () => {
  it("keeps TLS on for Clash vmess/vless and vless links that only say tls", () => {
    const vm = fromClash({ name: "VM", type: "vmess", server: "d.example", port: 443, uuid: "u", cipher: "auto", tls: true });
    expect(vm).toMatchObject({ tls: {} });
    expect(proxy(vm)).toMatchObject({ tls: true });
    const vl = fromClash({ name: "VL", type: "vless", server: "c.example", port: 443, uuid: "u", tls: true });
    expect(proxy(vl)).toMatchObject({ tls: true });
    const link = parseNodeValue("vless://u@c.example:443?security=tls&type=tcp#L");
    expect(proxy(link)).toMatchObject({ tls: true });
    // And plain (no TLS) stays plain.
    expect(proxy(fromClash({ name: "P", type: "vmess", server: "d.example", port: 80, uuid: "u" }))).not.toHaveProperty("tls");
  });
});

describe("settings the node format cannot carry are refused, not dropped", () => {
  it("rejects extra WebSocket headers and legacy VMess alter IDs", () => {
    const ws = { name: "W", type: "trojan", server: "b.example", port: 443, password: "p", network: "ws", "ws-opts": { path: "/", headers: { Host: "h", Authorization: "Basic x" } } };
    expect(() => fromClash(ws)).toThrow(/Authorization are not supported/);
    expect(() => fromClash({ ...ws, "ws-opts": { headers: { host: "h" } } })).not.toThrow();
    expect(() => fromClash({ ...ws, "ws-opts": { "max-early-data": 2048 } })).toThrow(/max-early-data/);
    expect(() => fromClash({ name: "V", type: "vmess", server: "d.example", port: 443, uuid: "u", alterId: 64 })).toThrow(/alterId/);
    expect(() => fromClash({ name: "V", type: "vmess", server: "d.example", port: 443, uuid: "u", alterId: 0 })).not.toThrow();
  });
});

describe("vmess links", () => {
  it("reject legacy alter IDs", () => {
    const link = (aid: number) => "vmess://" + Buffer.from(JSON.stringify({ v: "2", ps: "V", add: "d.example", port: "443", id: "u", aid, net: "tcp" })).toString("base64");
    expect(() => parseNodeValue(link(64))).toThrow(/alterId/);
    expect(parseNodeValue(link(0)).name).toBe("V");
  });
});

describe("bandwidth and certificate pinning", () => {
  it("converts mihomo bandwidth units to Mbps and refuses unknown ones", async () => {
    const { mbps } = await import("../src/clash.js");
    expect(mbps("100")).toBe(100);
    expect(mbps(50)).toBe(50);
    expect(mbps("20 Mbps")).toBe(20);
    expect(mbps("1 Gbps")).toBe(1000);
    expect(mbps("500 Kbps")).toBe(0.5);
    expect(mbps("10 MBps")).toBe(80);
    expect(mbps("1 gbps")).toBe(1000);
    expect(() => mbps("10 furlongs")).toThrow(/not supported/);
    expect(() => mbps("fast")).toThrow(/not understood/);
  });

  it("refuses certificate pins and client certificates instead of dropping them", () => {
    const base = { name: "T", type: "trojan", server: "b.example", port: 443, password: "p", "skip-cert-verify": true };
    expect(() => fromClash({ ...base, fingerprint: "a".repeat(64) })).toThrow(/certificate pinning/);
    expect(() => fromClash({ ...base, certificate: "x", "private-key": "y" })).toThrow(/certificate/);
    expect(() => fromClash({ ...base, "client-fingerprint": "chrome" })).not.toThrow();
  });
});

describe("pinned share links", () => {
  it("are refused", () => {
    expect(() => parseNodeValue("hy2://p@e.example:443?pinSHA256=abc#H")).toThrow(/pinning/);
  });
});

describe("review round 6", () => {
  it("keeps a typed name for links that carry none (vmess, empty #)", () => {
    const vm = "vmess://" + Buffer.from(JSON.stringify({ v: "2", add: "v.example", port: "443", id: "u", net: "tcp" })).toString("base64");
    for (const link of [vm, "trojan://p@t.example:443#"]) {
      const [p] = parsePasted(link, "HK 1").nodes;
      expect(p!.node.name).toBe("HK 1");
      // What is stored reads back with the same name, whatever the item is called.
      expect(parseNodeValue(p!.value, "hk-1").name).toBe("HK 1");
    }
    // A link that names itself is stored as is.
    expect(parsePasted("trojan://p@t.example:443#T", "ignored").nodes[0]!.value).toBe("trojan://p@t.example:443#T");
  });

  it("leaves UDP off for Clash ss/vmess/vless/trojan unless udp: true", () => {
    const off = fromClash({ name: "S", type: "ss", server: "a.example", port: 1, cipher: "aes-128-gcm", password: "p" });
    expect(proxy(off).udp).toBe(false);
    expect(proxy(fromClash({ name: "S", type: "ss", server: "a.example", port: 1, cipher: "aes-128-gcm", password: "p", udp: true })).udp).toBe(true);
    expect(proxy(fromClash({ name: "H", type: "hysteria2", server: "e.example", port: 443, password: "p" })).udp).toBe(true);
  });
});

describe("sing-box TCP-only outbounds", () => {
  it("sets network tcp when UDP is off", async () => {
    const { outbound } = await import("../src/render/singbox.js");
    expect(outbound(fromClash({ name: "S", type: "ss", server: "a.example", port: 1, cipher: "aes-128-gcm", password: "p" }))).toMatchObject({ network: "tcp" });
    expect(outbound(fromClash({ name: "S", type: "ss", server: "a.example", port: 1, cipher: "aes-128-gcm", password: "p", udp: true }))).not.toHaveProperty("network");
  });
});

describe("UDP on UDP protocols", () => {
  it("cannot be switched off for hysteria2 and tuic, in either client", async () => {
    const { outbound } = await import("../src/render/singbox.js");
    const hy = fromClash({ name: "H", type: "hysteria2", server: "e.example", port: 443, password: "p", udp: false });
    expect(hy.udp).toBeUndefined();
    expect(proxy({ ...hy, udp: false }).udp).toBe(true);
    expect(outbound({ ...hy, udp: false })).not.toHaveProperty("network");
  });
});

describe("names are trimmed everywhere", () => {
  it("trims Clash and native names", () => {
    expect(fromClash({ name: " HK 01 ", type: "trojan", server: "a.example", port: 443, password: "p" }).name).toBe("HK 01");
    expect(parseNodeValue(JSON.stringify({ format: "sub-worker/node@1", name: "N ", type: "trojan", server: "a.example", port: 443, password: "p" })).name).toBe("N");
  });
});

describe("sing-box import", () => {
  it("round-trips every node type through the sing-box renderer", async () => {
    const { outbound } = await import("../src/render/singbox.js");
    const { fromSingbox } = await import("../src/singbox-import.js");
    for (const p of PROXIES) {
      const o = outbound(fromClash(p));
      expect(outbound(fromSingbox(o))).toEqual(o);
    }
  });

  it("takes a whole config, a list or one outbound; skips groups; refuses what it cannot carry", () => {
    const cfg = JSON.stringify({
      outbounds: [
        { type: "selector", tag: "Proxy", outbounds: ["A"] },
        { type: "trojan", tag: "A", server: "a.example", server_port: 443, password: "p", tls: { enabled: true } },
        { type: "direct", tag: "direct" },
        { type: "vmess", tag: "V", server: "v.example", server_port: 443, uuid: "u", alter_id: 64 },
        { type: "shadowsocks", tag: "S", server: "s.example", server_port: 1, method: "aes-128-gcm", password: "p", network: "tcp" },
      ],
    });
    const r = parsePasted(cfg);
    expect(r.nodes.map((n) => n.node.name)).toEqual(["A", "S"]);
    expect(r.nodes[0]!.node).toMatchObject({ tls: {} });
    expect(r.nodes[1]!.node.udp).toBe(false);
    expect(r.errors).toEqual(["outbound 4: VMess alter_id other than 0 is not supported"]);
    expect(parseNodeValue(r.nodes[0]!.value).name).toBe("A");
    expect(parsePasted('{ "type": "trojan", "tag": "One", "server": "o.example", "server_port": 443, "password": "p" }').nodes).toHaveLength(1);
    const pinned = parsePasted('[{ "type": "trojan", "tag": "P", "server": "p.example", "server_port": 443, "password": "p", "tls": { "enabled": true, "certificate_public_key_sha256": ["x"] } }]');
    expect(pinned.errors[0]).toMatch(/certificate/);
  });
});

describe("scalars keep the text they were written as", () => {
  it("does not turn digit-only passwords or short ids into numbers", () => {
    const yaml = [
      "proxies:",
      "  - name: R",
      "    type: vless",
      "    server: r.example",
      "    port: 443",
      "    uuid: 00000000-0000-4000-8000-000000000000",
      "    tls: true",
      "    udp: false",
      "    reality-opts: { public-key: PK, short-id: 0123 }",
      "  - { name: T, type: trojan, server: t.example, port: 443, password: 00123456, udp: true }",
      "  - { name: E, type: trojan, server: e.example, port: 443, password: 1e10, sni: e.example }",
      "  - { name: F, type: vmess, server: f.example, port: 443, uuid: u, tls: false }",
    ].join("\n");
    const r = parsePasted(yaml);
    expect(r.errors).toEqual([]);
    const by = Object.fromEntries(r.nodes.map((n) => [n.node.name, n]));
    expect((by.R!.node as { reality?: { short_id?: string } }).reality?.short_id).toBe("0123");
    expect((by.T!.node as { password: string }).password).toBe("00123456");
    expect((by.E!.node as { password: string }).password).toBe("1e10");
    expect(by.F!.node).not.toHaveProperty("tls");
    expect(by.T!.node.udp).toBeUndefined();
    // What is stored reads back the same.
    expect((parseNodeValue(by.T!.value) as { password: string }).password).toBe("00123456");
  });
});

describe("clash settings that change the route", () => {
  it("are refused", () => {
    const base = { name: "T", type: "trojan", server: "t.example", port: 443, password: "p" };
    expect(() => fromClash({ ...base, "dialer-proxy": "relay" })).toThrow(/dialer-proxy/);
    expect(() => fromClash({ ...base, smux: { enabled: true } })).toThrow(/smux/);
    expect(() => fromClash({ ...base, smux: { enabled: false } })).not.toThrow();
    expect(() => fromClash({ name: "H", type: "hysteria2", server: "h.example", port: 443, password: "p", ports: "20000-30000" })).toThrow(/port hopping/);
  });
});

describe("review round: booleans, merge keys, ss none", () => {
  it("reads True/TRUE as booleans, honours YAML merge keys, allows ss method none without password", () => {
    const yaml = [
      "common: &c { udp: TRUE, skip-cert-verify: True }",
      "proxies:",
      "  - { <<: *c, name: V, type: vmess, server: v.example, port: 443, uuid: u, tls: True }",
      "  - { name: N, type: ss, server: n.example, port: 8388, cipher: none, password: '' }",
    ].join("\n");
    const r = parsePasted(yaml);
    expect(r.errors).toEqual([]);
    const v = r.nodes[0]!.node as { tls?: { insecure?: boolean }; udp?: boolean };
    expect(v.tls).toMatchObject({ insecure: true });
    expect(v.udp).toBeUndefined();
    expect(r.nodes[1]!.node).toMatchObject({ method: "none", password: "" });
    expect(() => fromClash({ name: "X", type: "ss", server: "x", port: 1, cipher: "aes-128-gcm", password: "" })).toThrow(/password: is required/);
  });
});

describe("ss none without a password key", () => {
  it("is accepted from Clash and sing-box", async () => {
    const { fromSingbox } = await import("../src/singbox-import.js");
    expect(fromClash({ name: "N", type: "ss", server: "n.example", port: 8388, cipher: "none" })).toMatchObject({ method: "none", password: "" });
    expect(fromSingbox({ type: "shadowsocks", tag: "N", server: "n.example", server_port: 8388, method: "none" })).toMatchObject({ password: "" });
    expect(() => fromSingbox({ type: "shadowsocks", tag: "X", server: "x", server_port: 1, method: "aes-128-gcm" })).toThrow(/password/);
  });
});

describe("unknown settings are refused", () => {
  it("in Clash proxies and sing-box outbounds (and their tls)", async () => {
    const { fromSingbox } = await import("../src/singbox-import.js");
    expect(() => fromClash({ name: "S", type: "ss", server: "s", port: 1, cipher: "aes-128-gcm", password: "p", "udp-over-tcp": true })).toThrow(/unsupported setting\(s\): udp-over-tcp/);
    expect(() => fromSingbox({ type: "shadowsocks", tag: "S", server: "s", server_port: 1, method: "aes-128-gcm", password: "p", udp_over_tcp: true })).toThrow(/udp_over_tcp/);
    expect(() => fromSingbox({ type: "trojan", tag: "T", server: "t", server_port: 443, password: "p", tls: { enabled: true, min_version: "1.3" } })).toThrow(/tls setting\(s\): min_version/);
  });
});
