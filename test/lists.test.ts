import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { listToMihomo, listToSingbox, parseList, parseRuleSetFile } from "../src/lists.js";
import { render } from "../src/render/index.js";
import { fakeLookup } from "../src/secrets.js";
import { validateSpace } from "../portal/worker/validate.js";
import worker, { tokenHash, type Env } from "../worker/index.js";

const read = (p: string) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

describe("own lists", () => {
  it("parses and converts to both clients' formats", () => {
    const l = parseList("mine", "domain_suffix: [example.com, .foo.org]\ndomain: [api.bar.com]\ndomain_keyword: [tracker]\nip_cidr: [203.0.113.0/24, 2001:db8::/32]\n");
    expect(JSON.parse(listToSingbox(l))).toEqual({
      version: 3,
      rules: [
        { domain: ["api.bar.com"], domain_suffix: ["example.com", ".foo.org"], domain_keyword: ["tracker"] },
        { ip_cidr: ["203.0.113.0/24", "2001:db8::/32"] },
      ],
    });
    expect(listToMihomo(l).trim().split("\n")).toEqual([
      "DOMAIN,api.bar.com",
      "DOMAIN-SUFFIX,example.com",
      "DOMAIN-SUFFIX,foo.org",
      "DOMAIN-KEYWORD,tracker",
      "IP-CIDR,203.0.113.0/24,no-resolve",
      "IP-CIDR6,2001:db8::/32,no-resolve",
    ]);
  });

  it("refuses empty lists, bad entries, unknown keys and bad names", () => {
    expect(() => parseList("x", "")).toThrow(/at least one entry/);
    expect(() => parseList("x", "domain: [not a domain]")).toThrow(/domain.0: not a valid domain/);
    expect(() => parseList("x", "ip_cidr: [10.0.0.0/33]")).toThrow(/not a valid CIDR/);
    expect(() => parseList("x", "ip_cidr: [10.0.0.0]")).toThrow(/not a valid CIDR/);
    expect(() => parseList("x", "domains: [a.com]")).toThrow(/domains/);
    expect(() => parseList("Bad_Name", "domain: [a.com]")).toThrow(/list names/);
    expect(() => parseList("x", "domain: [a.com")).toThrow(/lists\/x.yaml/);
  });
});

const base = { mihomoBaseYaml: read("defaults/base/mihomo.yaml"), singboxBaseJson: read("defaults/base/singbox.json") };
const one = `nodes:\n  - { name: A, type: ss, server: a.test, port: 1, method: aes-128-gcm, password: p }\n`;
const rules = `
groups:
  - { name: Proxy, type: select, include: ".*" }
rule_sets:
  mine: { list: mine }
  ips: { list: ips }
  geosite-cn: { behavior: domain, mihomo: "https://x.test/gcn.mrs", singbox: "https://x.test/gcn.srs" }
rules:
  - { rule_set: [mine], target: Proxy }
  - { rule_set: [ips], target: Proxy }
final: DIRECT
`;
const lists = { mine: "domain_suffix: [example.com]\n", ips: "ip_cidr: [203.0.113.0/24]\n" };

describe("rule sets from own lists", () => {
  it("point at the Worker under the token and download directly", () => {
    const out = render({ nodesYaml: one, rulesYaml: rules, ...base, lists }, fakeLookup, [], undefined, { listBase: "https://sub.test/TOK/lists/" });
    const s = JSON.parse(out.singbox);
    expect(s.route.rule_set.slice(0, 2)).toEqual([
      { tag: "mine", type: "remote", format: "source", url: "https://sub.test/TOK/lists/mine.json", download_detour: "DIRECT" },
      { tag: "ips", type: "remote", format: "source", url: "https://sub.test/TOK/lists/ips.json", download_detour: "DIRECT" },
    ]);
    // Only the domain list takes part in DNS.
    expect(s.dns.rules.map((r: any) => r.rule_set?.[0])).toEqual(["mine", "mine"]);
    const m = parse(out.mihomo)["rule-providers"];
    expect(m.mine).toMatchObject({ behavior: "classical", format: "text", url: "https://sub.test/TOK/lists/mine.list" });
    expect(m.mine.proxy).toBeUndefined();
  });

  it("refuses a rule set that uses a missing list", () => {
    expect(() => render({ nodesYaml: one, rulesYaml: rules, ...base, lists: { mine: lists.mine } }, fakeLookup)).toThrow(/unknown list "ips" \(add rule-sets\/ips.yaml\)/);
  });

  it("supports shared rule-sets/<name>.yaml (local and remote) without inline rule_sets", () => {
    const cleanRules = `
groups:
  - { name: Proxy, type: select, include: ".*" }
rules:
  - { rule_set: [my-local], target: Proxy }
  - { rule_set: [gfw], target: Proxy }
final: DIRECT
`;
    const ruleSets = {
      "my-local": "type: local\ndomain_suffix: [example.com]\n",
      gfw: "type: remote\nbehavior: domain\nmihomo: https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/gfw.mrs\nsingbox: https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs\n",
      unused: "type: remote\nbehavior: ipcidr\nmihomo: https://x.test/u.mrs\nsingbox: https://x.test/u.srs\n",
    };
    const parsedLocal = parseRuleSetFile("my-local", ruleSets["my-local"]);
    const parsedRemote = parseRuleSetFile("gfw", ruleSets.gfw);
    expect(parsedLocal.kind).toBe("local");
    expect(parsedRemote.kind).toBe("remote");
    expect(() => parseRuleSetFile("bad", "type: bogus\n")).toThrow(/type must be "local" or "remote"/);

    const out = render({ nodesYaml: one, rulesYaml: cleanRules, ...base, ruleSets }, fakeLookup, [], undefined, {
      ruleMirror: "https://sub.test/gh",
      listBase: "https://sub.test/TOK/lists",
    });
    const s = JSON.parse(out.singbox);
    expect(s.route.rule_set.map((r: any) => r.tag)).toEqual(["my-local", "gfw"]);
    expect(s.route.rule_set[0]).toMatchObject({ format: "source", url: "https://sub.test/TOK/lists/my-local.json", download_detour: "DIRECT" });
    expect(s.route.rule_set[1]).toMatchObject({
      format: "binary",
      url: "https://sub.test/gh/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs",
      download_detour: "DIRECT",
    });
  });

  it("portal: checks a saved list, and refuses deleting one a rule set uses", () => {
    const files = new Map([
      ["rules/r.yaml", rules],
      ["base/mihomo.yaml", base.mihomoBaseYaml],
      ["base/singbox.json", base.singboxBaseJson],
      ["config/nodes.yaml", one],
      ["lists/mine.yaml", lists.mine],
      ["lists/ips.yaml", lists.ips],
    ]);
    expect(() => validateSpace("proxy", files, "lists/mine.yaml")).not.toThrow();
    expect(() => validateSpace("proxy", new Map(files).set("lists/mine.yaml", "domain: [bad domain]"), "lists/mine.yaml")).toThrow(/not a valid domain/);
    expect(() => validateSpace("proxy", new Map(files).set("lists/x.txt", "a"), "lists/x.txt")).toThrow(/lists\/<name>.yaml/);
    const without = new Map(files);
    without.delete("lists/ips.yaml");
    expect(() => validateSpace("proxy", without, "lists/ips.yaml")).toThrow(/unknown list "ips"/);
  });
});

describe("worker: own lists", () => {
  const TOKEN = "t0ken-0123456789abcdef";
  async function env(): Promise<Env> {
    const kv: Record<string, string> = { [`t:${await tokenHash(TOKEN)}`]: "phone" };
    const rows: Record<string, string> = {
      "rule-sets/mine.yaml": "type: local\n" + lists.mine,
      "rule-sets/gfw.yaml": "type: remote\nbehavior: domain\nmihomo: https://x.test/gfw.mrs\nsingbox: https://x.test/gfw.srs\n",
      "lists/broken.yaml": "nope: 1",
    };
    const DB = {
      prepare: (sql: string) => ({
        bind: (path: string) => ({ first: async () => (sql.includes("space = 'proxy'") && rows[path] !== undefined ? { content: rows[path] } : null) }),
      }),
    };
    return { SUBS: { get: async (k: string) => kv[k] ?? null } as unknown as KVNamespace, DB: DB as unknown as D1Database };
  }
  const get = async (path: string) => worker.fetch(new Request("https://sub.test" + path), await env());

  it("serves a list to subscription holders in both formats", async () => {
    const j = await get(`/${TOKEN}/lists/mine.json`);
    expect(j.status).toBe(200);
    expect(await j.json()).toEqual({ version: 3, rules: [{ domain_suffix: ["example.com"] }] });
    const t = await get(`/${TOKEN}/lists/mine.list`);
    expect(await t.text()).toBe("DOMAIN-SUFFIX,example.com\n");
  });

  it("answers 404 without a valid token, for remote/unknown lists and other names", async () => {
    for (const p of ["/wrong-token-0123456789/lists/mine.json", `/${TOKEN}/lists/gfw.json`, `/${TOKEN}/lists/none.json`, `/${TOKEN}/lists/mine.yaml`, `/${TOKEN}/lists/..json`, `/${TOKEN}/lists/Mine.json`])
      expect((await get(p)).status, p).toBe(404);
    expect((await get(`/${TOKEN}/lists/broken.json`)).status).toBe(500);
  });
});

describe("worker: list file names", () => {
  it("needs a literal .json or .list extension", async () => {
    const TOKEN = "t0ken-0123456789abcdef";
    const env = {
      SUBS: { get: async (k: string) => (k === `t:${await tokenHash(TOKEN)}` ? "phone" : null) } as unknown as KVNamespace,
      DB: { prepare: () => ({ bind: () => ({ first: async () => ({ content: "domain: [a.com]" }) }) }) } as unknown as D1Database,
    };
    for (const f of ["mine-json", "minexlist", "mine.jsonx"]) expect((await worker.fetch(new Request(`https://sub.test/${TOKEN}/lists/${f}`), env)).status, f).toBe(404);
    expect((await worker.fetch(new Request(`https://sub.test/${TOKEN}/lists/mine.json`), env)).status).toBe(200);
  });
});
