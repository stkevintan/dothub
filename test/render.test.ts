import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { render, type Sources } from "../src/render/index.js";
import { fakeLookup, listRefs, resolveSecrets, vaultLookup } from "../src/secrets.js";

const baseSources = {
  mihomoBaseYaml: "mixed-port: 7890\nrules: ['DOMAIN,local.test,DIRECT']\n",
  singboxBaseJson: JSON.stringify({ outbounds: [], route: { rules: [{ action: "sniff" }] } }),
};

const nodes = `
nodes:
  - { name: A, type: ss, server: a.test, port: 1, method: aes-128-gcm, password: "\${bw:a}" }
  - name: B
    type: vless
    server: b.test
    port: 443
    uuid: \${bw:b#uuid}
    tls: { sni: sni.test, fingerprint: chrome }
    reality: { public_key: pk, short_id: "01" }
    transport: { type: ws, path: /p, host: h.test }
  - { name: C, type: hysteria2, server: c.test, port: 443, password: p, up_mbps: 10, obfs: { type: salamander, password: o } }
  - { name: D, type: tuic, server: d.test, port: 443, uuid: u, password: p, congestion_control: bbr }
  - { name: E, type: trojan, server: e.test, port: 443, password: p, tls: { insecure: true } }
  - { name: F, type: vmess, server: f.test, port: 443, uuid: u, transport: { type: grpc, service_name: g } }
providers:
  - { name: air, url: "\${bw:air#uri}" }
`;

const rules = `
groups:
  - { name: Proxy, type: select, members: [Auto, DIRECT], include: ".*", exclude: "^F$" }
  - { name: Auto, type: url-test, include: "^[A-C]$" }
  - { name: Air, type: select, providers: [air] }
rule_sets:
  cn: { behavior: domain, mihomo: "https://x.test/cn.mrs", singbox: "https://x.test/cn.srs" }
  unused: { behavior: ipcidr, mihomo: "https://x.test/u.mrs", singbox: "https://x.test/u.srs" }
rules:
  - { rule_set: [cn], target: DIRECT }
  - { domain_suffix: [ads.test], target: REJECT }
  - { ip_cidr: ["10.0.0.0/8", "fd00::/8"], target: Proxy }
  - { domain: [air.test], target: Air }
final: Proxy
`;

const src = (over: Partial<Sources> = {}): Sources => ({ nodesYaml: nodes, rulesYaml: rules, ...baseSources, ...over });

const vault = vaultLookup([
  { name: "a", login: { password: "secret-a" } },
  { name: "b", fields: [{ name: "uuid", value: "uuid-b" }] },
  { name: "air", login: { uris: [{ uri: "https://air.test/sub?token=t" }] } },
]);

describe("render", () => {
  const out = render(src(), vault);
  const m = parse(out.mihomo);
  const s = JSON.parse(out.singbox);

  it("fills secrets from the vault", () => {
    expect(m.proxies[0].password).toBe("secret-a");
    expect(s.outbounds.find((o: any) => o.tag === "B").uuid).toBe("uuid-b");
    expect(m["proxy-providers"].air.url).toBe("https://air.test/sub?token=t");
  });

  it("maps every node type for mihomo", () => {
    const by = Object.fromEntries(m.proxies.map((p: any) => [p.name, p]));
    expect(by.A).toMatchObject({ type: "ss", cipher: "aes-128-gcm" });
    expect(by.B).toMatchObject({
      type: "vless",
      tls: true,
      servername: "sni.test",
      "client-fingerprint": "chrome",
      "reality-opts": { "public-key": "pk", "short-id": "01" },
      network: "ws",
      "ws-opts": { path: "/p", headers: { Host: "h.test" } },
    });
    expect(by.C).toMatchObject({ type: "hysteria2", up: "10 Mbps", obfs: "salamander", "obfs-password": "o" });
    expect(by.D).toMatchObject({ type: "tuic", "congestion-controller": "bbr" });
    expect(by.E).toMatchObject({ type: "trojan", "skip-cert-verify": true });
    expect(by.F).toMatchObject({ type: "vmess", cipher: "auto", network: "grpc", "grpc-opts": { "grpc-service-name": "g" } });
  });

  it("maps every node type for sing-box", () => {
    const by = Object.fromEntries(s.outbounds.map((o: any) => [o.tag, o]));
    expect(by.A).toMatchObject({ type: "shadowsocks", method: "aes-128-gcm", server_port: 1 });
    expect(by.B.tls).toMatchObject({ enabled: true, server_name: "sni.test", reality: { enabled: true, public_key: "pk" } });
    expect(by.B.transport).toEqual({ type: "ws", path: "/p", headers: { Host: "h.test" } });
    expect(by.C).toMatchObject({ type: "hysteria2", up_mbps: 10, obfs: { type: "salamander", password: "o" }, tls: { enabled: true } });
    expect(by.D).toMatchObject({ type: "tuic", congestion_control: "bbr", tls: { enabled: true } });
    expect(by.E.tls).toMatchObject({ enabled: true, insecure: true });
    expect(by.F.transport).toEqual({ type: "grpc", service_name: "g" });
    expect(by.DIRECT).toEqual({ type: "direct", tag: "DIRECT" });
  });

  it("resolves groups with include/exclude", () => {
    const g = Object.fromEntries(m["proxy-groups"].map((x: any) => [x.name, x]));
    expect(g.Proxy.proxies).toEqual(["Auto", "DIRECT", "A", "B", "C", "D", "E"]);
    expect(g.Auto).toMatchObject({ type: "url-test", proxies: ["A", "B", "C"], interval: 300 });
    expect(g.Air).toEqual({ name: "Air", type: "select", use: ["air"] });
  });

  it("renders mihomo rules after base rules, only used rule-providers", () => {
    expect(m.rules).toEqual([
      "DOMAIN,local.test,DIRECT",
      "RULE-SET,cn,DIRECT",
      "DOMAIN-SUFFIX,ads.test,REJECT",
      "IP-CIDR,10.0.0.0/8,Proxy,no-resolve",
      "IP-CIDR6,fd00::/8,Proxy,no-resolve",
      "DOMAIN,air.test,Air",
      "MATCH,Proxy",
    ]);
    expect(Object.keys(m["rule-providers"])).toEqual(["cn"]);
    expect(m["rule-providers"].cn).toMatchObject({ format: "mrs", proxy: "Proxy" });
    expect(m["mixed-port"]).toBe(7890);
  });

  it("renders sing-box route: reject action, drops provider-only groups with a warning", () => {
    expect(s.route.rules).toEqual([
      { action: "sniff" },
      { rule_set: ["cn"], outbound: "DIRECT" },
      { domain_suffix: ["ads.test"], action: "reject" },
      { ip_cidr: ["10.0.0.0/8", "fd00::/8"], outbound: "Proxy" },
    ]);
    expect(s.route.final).toBe("Proxy");
    expect(s.route.rule_set).toEqual([
      { tag: "cn", type: "remote", format: "binary", url: "https://x.test/cn.srs", download_detour: "Proxy" },
    ]);
    expect(s.outbounds.some((o: any) => o.tag === "Air")).toBe(false);
    expect(out.warnings.join("\n")).toMatch(/air.*mihomo-only/);
    expect(out.warnings.join("\n")).toMatch(/group "Air"/);
    expect(out.warnings.join("\n")).toMatch(/rules\[3\]/);
  });

  it("renders the repository's own config with fake secrets", () => {
    const read = (p: string) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
    const r = render(
      {
        nodesYaml: "",
        rulesYaml: read("defaults/config/rules.yaml"),
        mihomoBaseYaml: read("defaults/base/mihomo.yaml"),
        singboxBaseJson: read("defaults/base/singbox.json"),
      },
      fakeLookup,
    );
    expect(r.mihomo).toContain("proxies:");
  });
});

describe("validation", () => {
  const fails = (over: Partial<Sources>) => () => render(src(over), vault);

  it("lists every cross-reference problem at once", () => {
    const bad = rules
      .replace("members: [Auto, DIRECT]", "members: [Nope, DIRECT]")
      .replace("target: Proxy }", "target: Missing }")
      .replace("rule_set: [cn]", "rule_set: [nope]");
    expect(fails({ rulesYaml: bad })).toThrow(/unknown member "Nope"[\s\S]*unknown rule_set "nope"[\s\S]*unknown target "Missing"/);
  });

  it("rejects duplicate names, cycles, bad regex and unknown fields", () => {
    expect(fails({ rulesYaml: rules.replace("name: Auto", "name: A") })).toThrow(/duplicate name "A"/);
    expect(fails({ rulesYaml: rules.replace('include: "^[A-C]$"', "members: [Proxy]") })).toThrow(/cycle/);
    expect(fails({ rulesYaml: rules.replace('exclude: "^F$"', 'exclude: "("') })).toThrow(/invalid regex/);
    expect(fails({ nodesYaml: nodes.replace("port: 1,", "port: 1, colour: red,") })).toThrow(/nodes.yaml is invalid/);
    expect(fails({ rulesYaml: rules.replace("{ domain: [air.test], target: Air }", "{ domain: [x], ip_cidr: [y], target: Air }") })).toThrow(
      /exactly one non-empty matcher/,
    );
  });

  it("names missing vault items without revealing present ones", () => {
    const partial = vaultLookup([{ name: "a", login: { password: "secret-a" } }]);
    let msg = "";
    try {
      render(src(), partial);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("${bw:b#uuid}");
    expect(msg).toContain("${bw:air#uri}");
    expect(msg).not.toContain("secret-a");
  });
});

describe("secrets", () => {
  it("lists refs and rejects duplicate vault names", () => {
    expect(listRefs({ a: "${bw:x}", b: ["${bw:y#f} and ${bw:x}"] })).toEqual(["${bw:x}", "${bw:y#f}"]);
    const dup = vaultLookup([{ name: "x" }, { name: "x" }]);
    expect(() => resolveSecrets("${bw:x}", dup)).toThrow(/2 items named "x"/);
  });
});

describe("subTokens", () => {
  const long = (c: string) => c.repeat(16);
  it("collects password and custom fields, split on commas, de-duplicated", async () => {
    const { subTokens } = await import("../src/secrets.js");
    const items = [
      { name: "other", login: { password: long("x") } },
      { name: "sub-tokens", login: { password: `${long("a")}, ${long("b")}` }, fields: [{ name: "phone", value: long("c") }, { name: "dup", value: long("a") }] },
    ];
    expect(subTokens(items)).toEqual([long("a"), long("b"), long("c")]);
  });
  it("fails when the item is missing, duplicated, empty or has short tokens", async () => {
    const { subTokens } = await import("../src/secrets.js");
    expect(() => subTokens([])).toThrow(/exactly one item named "sub-tokens"/);
    expect(() => subTokens([{ name: "sub-tokens" }, { name: "sub-tokens" }])).toThrow(/found 2/);
    expect(() => subTokens([{ name: "sub-tokens" }])).toThrow(/has no tokens/);
    expect(() => subTokens([{ name: "sub-tokens", login: { password: "short" } }])).toThrow(/shorter than 16/);
  });
});
