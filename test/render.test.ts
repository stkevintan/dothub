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
      { clash_mode: "Direct", outbound: "DIRECT" },
      { clash_mode: "Global", outbound: "Proxy" },
      { rule_set: ["cn"], outbound: "DIRECT" },
      { domain_suffix: ["ads.test"], action: "reject" },
      { ip_cidr: ["10.0.0.0/8", "fd00::/8"], outbound: "Proxy" },
    ]);
    expect(s.experimental).toEqual({ clash_api: { default_mode: "Rule" } });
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
    const ruleSets = Object.fromEntries(
      ["private", "ads", "geosite-cn", "geoip-cn"].map((n) => [n, read(`defaults/rule-sets/${n}.yaml`)]),
    );
    const r = render(
      {
        nodesYaml: "",
        rulesYaml: read("defaults/rules/default.yaml"),
        mihomoBaseYaml: read("defaults/base/mihomo.yaml"),
        singboxBaseJson: read("defaults/base/singbox.json"),
        ruleSets,
      },
      fakeLookup,
    );
    expect(r.mihomo).toContain("proxies:");
  });
});

describe("blacklist mode (final DIRECT)", () => {
  const read = (p: string) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
  const base = { mihomoBaseYaml: read("defaults/base/mihomo.yaml"), singboxBaseJson: read("defaults/base/singbox.json") };
  const one = `nodes:\n  - { name: A, type: ss, server: a.test, port: 1, method: aes-128-gcm, password: p }\n`;
  const sets = `
rule_sets:
  cn: { behavior: domain, mihomo: "https://x.test/cn.mrs", singbox: "https://x.test/cn.srs" }
  gfw: { behavior: domain, mihomo: "https://x.test/gfw.mrs", singbox: "https://x.test/gfw.srs" }
  tg: { behavior: ipcidr, mihomo: "https://x.test/tg.mrs", singbox: "https://x.test/tg.srs" }
  geosite-cn: { behavior: domain, mihomo: "https://x.test/gcn.mrs", singbox: "https://x.test/gcn.srs" }`;
  const blacklist = `
groups:
  - { name: Proxy, type: select, include: ".*" }${sets}
rules:
  - { rule_set: [cn], target: DIRECT }
  - { domain_suffix: [ads.test], target: REJECT }
  - { domain_keyword: [ai], target: Proxy }
  - { rule_set: [gfw, tg], target: Proxy }
  - { rule_set: [tg], target: Proxy }
  - { ip_cidr: ["10.0.0.0/8"], target: Proxy }
final: DIRECT
`;

  it("makes sing-box DNS follow the route rules: proxied domains fake IP, the rest local", () => {
    const out = render({ nodesYaml: one, rulesYaml: blacklist, ...base }, fakeLookup);
    const s = JSON.parse(out.singbox);
    expect(s.dns.rules).toEqual([
      { clash_mode: "Direct", server: "local" },
      { clash_mode: "Global", query_type: ["A"], server: "fakeip" },
      { clash_mode: "Global", server: "remote" },
      { rule_set: ["cn"], server: "local" },
      { domain_keyword: ["ai"], query_type: ["A"], server: "fakeip" },
      { domain_keyword: ["ai"], server: "remote" },
      { rule_set: ["gfw"], query_type: ["A"], server: "fakeip" },
      { rule_set: ["gfw"], server: "remote" },
    ]);
    expect(s.dns.final).toBe("local");
    expect(s.dns.servers).toEqual(JSON.parse(base.singboxBaseJson).dns.servers);
    expect(s.route.final).toBe("DIRECT");
    expect(s.experimental.clash_api).toEqual({ default_mode: "Rule" });
    // geosite-cn is no longer referenced (not by the route, not by the DNS): not declared.
    expect(s.route.rule_set.map((r: any) => r.tag)).toEqual(["cn", "gfw", "tg"]);
    // Rule files download through Proxy, not DIRECT (GitHub may be blocked).
    expect(new Set(s.route.rule_set.map((r: any) => r.download_detour))).toEqual(new Set(["Proxy"]));
    const m = parse(out.mihomo);
    expect(new Set(Object.values(m["rule-providers"]).map((p: any) => p.proxy))).toEqual(new Set(["Proxy"]));
    expect(m.rules.at(-1)).toBe("MATCH,DIRECT");
  });

  it("leaves the base DNS alone when final is a proxy, and declares the rule sets it uses", () => {
    const whitelist = `
groups:
  - { name: Proxy, type: select, include: ".*" }${sets}
rules:
  - { rule_set: [cn], target: DIRECT }
final: Proxy
`;
    const s = JSON.parse(render({ nodesYaml: one, rulesYaml: whitelist, ...base }, fakeLookup).singbox);
    const baseDns = JSON.parse(base.singboxBaseJson).dns;
    expect(s.dns).toEqual({
      ...baseDns,
      rules: [
        { clash_mode: "Direct", server: "local" },
        { clash_mode: "Global", query_type: ["A"], server: "fakeip" },
        { clash_mode: "Global", server: "remote" },
        ...baseDns.rules,
      ],
    });
    // The base DNS refers to geosite-cn although no route rule does: it must still be declared.
    expect(s.route.rule_set.map((r: any) => r.tag)).toEqual(["cn", "geosite-cn"]);
  });

  it("keeps the base DNS and warns when it has no local server", () => {
    const dns = { servers: [{ type: "https", tag: "remote", server: "1.1.1.1", detour: "Proxy" }], rules: [], final: "remote" };
    const out = render({ nodesYaml: one, rulesYaml: blacklist, ...base, singboxBaseJson: JSON.stringify({ dns, route: {} }) }, fakeLookup);
    expect(JSON.parse(out.singbox).dns).toEqual(dns);
    expect(out.warnings.join("\n")).toMatch(/no local server/);
  });

  it("fetches mirrored rule files directly from the mirror", () => {
    const rs = blacklist.replace("https://x.test/gfw.mrs", "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/gfw.mrs")
      .replace("https://x.test/gfw.srs", "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs");
    const out = render({ nodesYaml: one, rulesYaml: rs, ...base }, fakeLookup, [], undefined, { ruleMirror: "https://sub.test/gh/" });
    const s = JSON.parse(out.singbox);
    const by = Object.fromEntries(s.route.rule_set.map((r: any) => [r.tag, r]));
    expect(by.gfw).toMatchObject({ url: "https://sub.test/gh/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs", download_detour: "DIRECT" });
    // Not on GitHub: unchanged, still through Proxy.
    expect(by.cn).toMatchObject({ url: "https://x.test/cn.srs", download_detour: "Proxy" });
    const m = parse(out.mihomo)["rule-providers"];
    expect(m.gfw.url).toBe("https://sub.test/gh/MetaCubeX/meta-rules-dat/meta/geo/geosite/gfw.mrs");
    expect(m.gfw.proxy).toBeUndefined();
    expect(m.cn.proxy).toBe("Proxy");
  });

  it("renders the repository's blacklist rule set", () => {
    const ruleSets = Object.fromEntries(
      ["my-proxy", "private", "ads", "tld-not-cn", "gfw", "telegram-ip", "geosite-cn"].map((n) => [n, read(`defaults/rule-sets/${n}.yaml`)]),
    );
    const out = render({ nodesYaml: one, rulesYaml: read("defaults/rules/blacklist.yaml"), ...base, ruleSets }, fakeLookup);
    const s = JSON.parse(out.singbox);
    expect(s.dns.final).toBe("local");
    expect(s.dns.rules[0]).toEqual({ clash_mode: "Direct", server: "local" });
    expect(s.dns.rules[3]).toEqual({ rule_set: ["private"], server: "local" });
    expect(s.dns.rules.some((r: any) => r.rule_set?.includes("ads"))).toBe(false);
    expect(s.dns.rules.some((r: any) => r.rule_set?.includes("telegram-ip"))).toBe(false);
    expect(out.warnings).toEqual([]);
  });

  it("aligns sing-box DNS server detour and Global clash_mode when the first proxy group is renamed from Proxy", () => {
    const customGroupRules = `
groups:
  - { name: Main, type: select, include: ".*" }
rules:
  - { domain_suffix: [example.com], target: Main }
final: Main
`;
    const out = render({ nodesYaml: one, rulesYaml: customGroupRules, ...base }, fakeLookup);
    const s = JSON.parse(out.singbox);
    const remote = s.dns.servers.find((srv: any) => srv.tag === "remote");
    expect(remote.detour).toBe("Main");
    expect(s.route.rules).toContainEqual({ clash_mode: "Global", outbound: "Main" });
    expect(s.route.rules).toContainEqual({ clash_mode: "Direct", outbound: "DIRECT" });
  });

  it("preserves custom clash_mode rules and clash_api.default_mode from singbox base", () => {
    const customBase = JSON.parse(base.singboxBaseJson);
    customBase.route.rules.push({ clash_mode: "Custom", outbound: "DIRECT" });
    customBase.dns.rules.unshift({ clash_mode: "Custom", server: "local" });
    customBase.experimental.clash_api = { default_mode: "Global", external_controller: "127.0.0.1:9090" };
    const whitelist = `
groups:
  - { name: Proxy, type: select, include: ".*" }${sets}
rules:
  - { rule_set: [cn], target: DIRECT }
final: Proxy
`;
    const out = render(
      { nodesYaml: one, rulesYaml: whitelist, ...base, singboxBaseJson: JSON.stringify(customBase) },
      fakeLookup,
    );
    const s = JSON.parse(out.singbox);
    expect(s.route.rules.filter((r: any) => "clash_mode" in r)).toEqual([{ clash_mode: "Custom", outbound: "DIRECT" }]);
    expect(s.dns.rules.filter((r: any) => "clash_mode" in r)).toEqual([{ clash_mode: "Custom", server: "local" }]);
    expect(s.experimental.clash_api).toEqual({ default_mode: "Global", external_controller: "127.0.0.1:9090" });

    // Also preserved in blacklist mode (final: DIRECT) where blacklistDns rebuilds DNS rules.
    const blOut = render(
      { nodesYaml: one, rulesYaml: blacklist, ...base, singboxBaseJson: JSON.stringify(customBase) },
      fakeLookup,
    );
    const bl = JSON.parse(blOut.singbox);
    expect(bl.route.rules.filter((r: any) => "clash_mode" in r)).toEqual([{ clash_mode: "Custom", outbound: "DIRECT" }]);
    expect(bl.dns.rules.filter((r: any) => "clash_mode" in r)).toEqual([{ clash_mode: "Custom", server: "local" }]);
    expect(bl.dns.rules[0]).toEqual({ clash_mode: "Custom", server: "local" });
    expect(bl.experimental.clash_api).toEqual({ default_mode: "Global", external_controller: "127.0.0.1:9090" });

    // Nested logical rules containing clash_mode are also detected and preserved in blacklist mode.
    const logicalBase = JSON.parse(base.singboxBaseJson);
    const logicalRoute = { type: "logical", mode: "and", rules: [{ clash_mode: "Direct" }, { domain_suffix: ["lan"] }], outbound: "DIRECT" };
    const logicalDns = { type: "logical", mode: "and", rules: [{ clash_mode: "Direct" }, { rule_set: ["geosite-cn"] }], server: "local" };
    logicalBase.route.rules.push(logicalRoute);
    logicalBase.dns.rules.unshift(logicalDns);
    const lOut = render(
      { nodesYaml: one, rulesYaml: blacklist, ...base, singboxBaseJson: JSON.stringify(logicalBase) },
      fakeLookup,
    );
    const ls = JSON.parse(lOut.singbox);
    expect(ls.route.rules.some((r: any) => "clash_mode" in r)).toBe(false);
    expect(ls.route.rules).toContainEqual(logicalRoute);
    expect(ls.dns.rules.some((r: any) => "clash_mode" in r)).toBe(false);
    expect(ls.dns.rules[0]).toEqual(logicalDns);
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
