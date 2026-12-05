import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  inferMihomoFormat,
  listToMihomo,
  listToSingbox,
  parseClashRuleSet,
  parseList,
  parseRuleSetFile,
  parseSingboxRuleSet,
  tryFastClashPayloadToSingbox,
} from "../src/lists.js";
import { render } from "../src/render/index.js";
import { fakeLookup } from "../src/secrets.js";
import { validateSpace } from "../portal/worker/validate.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { memoryD1 } from "./d1.js";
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
    expect(parseList("My_Rule.List", "domain: [a.com]").domain).toEqual(["a.com"]);
    expect(() => parseList("bad,name", "domain: [a.com]")).toThrow(/invalid rule-set name/);
    expect(() => parseList("../evil", "domain: [a.com]")).toThrow(/invalid rule-set name/);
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
    expect(s.dns.rules.map((r: any) => r.rule_set?.[0]).filter(Boolean)).toEqual(["mine", "mine"]);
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
    const db = memoryD1();
    const rows: Record<string, string> = {
      "rule-sets/mine.yaml": "type: local\n" + lists.mine,
      "rule-sets/gfw.yaml": "type: remote\nbehavior: domain\nmihomo: https://x.test/gfw.mrs\nsingbox: https://x.test/gfw.srs\n",
      "lists/broken.yaml": "nope: 1",
    };
    for (const [p, c] of Object.entries(rows)) {
      await db.prepare("INSERT INTO files VALUES ('proxy', ?1, ?2, 1, 't', 'seed')").bind(p, c).run();
    }
    await db
      .prepare("INSERT INTO proxy_subscriptions (name, rules, nodes_json, token_hash, token_enc, version, updated_at, updated_by) VALUES ('phone', 'default', NULL, ?1, ?2, 1, 't', 'seed')")
      .bind(await sha256Hex(TOKEN), await encryptText("test-key-at-least-16-chars", TOKEN))
      .run();
    return {
      DB: db,
      ENCRYPTION_KEY: "test-key-at-least-16-chars",
      ASSETS: {} as Fetcher,
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
      ALLOWED_EMAILS: "",
      SPACES: "[]",
    };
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
    const db = memoryD1();
    await db.prepare("INSERT INTO files VALUES ('proxy', 'rule-sets/mine.yaml', 'domain: [a.com]', 1, 't', 'seed')").run();
    await db
      .prepare("INSERT INTO proxy_subscriptions (name, rules, nodes_json, token_hash, token_enc, version, updated_at, updated_by) VALUES ('phone', 'default', NULL, ?1, ?2, 1, 't', 'seed')")
      .bind(await tokenHash(TOKEN), await encryptText("test-key-at-least-16-chars", TOKEN))
      .run();
    const env: Env = {
      DB: db,
      ENCRYPTION_KEY: "test-key-at-least-16-chars",
      ASSETS: {} as Fetcher,
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
      ALLOWED_EMAILS: "",
      SPACES: "[]",
    };
    for (const f of ["mine-json", "minexlist", "mine.jsonx"]) expect((await worker.fetch(new Request(`https://sub.test/${TOKEN}/lists/${f}`), env)).status, f).toBe(404);
    expect((await worker.fetch(new Request(`https://sub.test/${TOKEN}/lists/mine.json`), env)).status).toBe(200);
  });
});

describe("native local formats & single-source remote conversion", () => {
  it("accepts pasted Clash YAML payload, plain Clash lines, and sing-box source JSON in rule-sets/", () => {
    const clashYaml = parseRuleSetFile(
      "clash-yaml",
      "payload:\n  - '+.google.com'\n  - '.sub.org'\n  - 'exact.net'\n  - '*.wild.io'\n  - '203.0.113.0/24'\n",
    );
    expect(clashYaml.kind).toBe("local");
    if (clashYaml.kind !== "local") throw new Error("expected local");
    expect(JSON.parse(listToSingbox(clashYaml))).toEqual({
      version: 3,
      rules: [
        { domain: ["exact.net"], domain_suffix: ["google.com", ".sub.org"], domain_regex: ["^[^.]+\\.wild\\.io$"] },
        { ip_cidr: ["203.0.113.0/24"] },
      ],
    });

    const clashLines = parseRuleSetFile(
      "clash-lines",
      "# comment\nDOMAIN-SUFFIX,github.com\nDOMAIN,api.github.com\nIP-CIDR,198.51.100.0/24,no-resolve\nPROCESS-NAME,curl\n",
    );
    expect(clashLines.kind).toBe("local");
    if (clashLines.kind !== "local") throw new Error("expected local");
    expect(listToMihomo(clashLines).trim().split("\n")).toEqual([
      "DOMAIN,api.github.com",
      "DOMAIN-SUFFIX,github.com",
      "IP-CIDR,198.51.100.0/24,no-resolve",
      "PROCESS-NAME,curl",
    ]);

    const sbJson = parseRuleSetFile(
      "sb-local",
      JSON.stringify({
        version: 3,
        rules: [
          { domain_suffix: "example.com", domain_keyword: ["track"] },
          { type: "logical", mode: "or", rules: [{ ip_cidr: ["2001:db8::/32"] }] },
        ],
      }),
    );
    expect(sbJson.kind).toBe("local");
    if (sbJson.kind !== "local") throw new Error("expected local");
    expect(listToMihomo(sbJson).trim().split("\n")).toEqual([
      "DOMAIN-SUFFIX,example.com",
      "DOMAIN-KEYWORD,track",
      "IP-CIDR6,2001:db8::/32,no-resolve",
    ]);

    // Portal validation accepts pasted plain-text Clash and sing-box JSON in rule-sets/.
    const files = new Map([
      ["rules/r.yaml", `groups:\n  - { name: Proxy, type: select, include: ".*" }\nrules:\n  - { rule_set: [pasted], target: Proxy }\nfinal: DIRECT\n`],
      ["base/mihomo.yaml", base.mihomoBaseYaml],
      ["base/singbox.json", base.singboxBaseJson],
      ["config/nodes.yaml", one],
      ["rule-sets/pasted.yaml", "DOMAIN-SUFFIX,example.com\n+.foo.org\n"],
    ]);
    expect(() => validateSpace("proxy", files, "rule-sets/pasted.yaml")).not.toThrow();
  });

  it("renders single-source remote rule sets with automatic conversion and Loyalsoldier yaml format", () => {
    expect(inferMihomoFormat("https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt")).toBe("yaml");
    expect(inferMihomoFormat("https://sub.test/gh/Loyalsoldier/clash-rules/release/proxy.txt")).toBe("yaml");
    expect(inferMihomoFormat("https://cdn.jsdelivr.net/gh/Loyalsoldier/clash-rules@release/proxy.txt")).toBe("yaml");
    expect(inferMihomoFormat("https://x.test/other.txt")).toBe("text");

    const cleanRules = `
groups:
  - { name: Proxy, type: select, include: ".*" }
rules:
  - { rule_set: [ls-proxy], target: Proxy }
  - { rule_set: [ls-jsdelivr], target: Proxy }
  - { rule_set: [ls-override], target: Proxy }
  - { rule_set: [other-clash], target: Proxy }
  - { rule_set: [sb-only], target: Proxy }
final: DIRECT
`;
    const ruleSets = {
      "ls-proxy": "type: remote\nbehavior: domain\nmihomo: https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt\n",
      "ls-jsdelivr": "type: remote\nbehavior: domain\nmihomo: https://cdn.jsdelivr.net/gh/Loyalsoldier/clash-rules@release/reject.txt\n",
      "ls-override":
        "type: remote\nbehavior: domain\nmihomo: https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt\nsingbox: https://x.test/my-proxy.srs\n",
      "other-clash": "type: remote\nbehavior: domain\nmihomo: https://x.test/other.yaml\n",
      "sb-only": "type: remote\nsingbox: https://x.test/custom.json\n",
    };
    const out = render({ nodesYaml: one, rulesYaml: cleanRules, ...base, ruleSets }, fakeLookup, [], undefined, {
      ruleMirror: "https://sub.test/gh",
      listBase: "https://sub.test/TOK/lists",
    });

    const m = parse(out.mihomo)["rule-providers"];
    expect(m["ls-proxy"]).toMatchObject({
      behavior: "domain",
      format: "yaml",
      url: "https://sub.test/gh/Loyalsoldier/clash-rules/release/proxy.txt",
    });
    expect(m["ls-proxy"].proxy).toBeUndefined();
    expect(m["ls-jsdelivr"]).toMatchObject({
      behavior: "domain",
      format: "yaml",
      url: "https://sub.test/gh/Loyalsoldier/clash-rules/release/reject.txt",
    });
    expect(m["ls-jsdelivr"].proxy).toBeUndefined();
    expect(m["sb-only"]).toMatchObject({
      behavior: "classical",
      format: "text",
      url: "https://sub.test/TOK/lists/sb-only.list",
    });
    expect(m["sb-only"].proxy).toBeUndefined();

    const s = JSON.parse(out.singbox);
    const byTag = Object.fromEntries(s.route.rule_set.map((r: any) => [r.tag, r]));
    expect(byTag["ls-proxy"]).toMatchObject({
      format: "binary",
      url: "https://sub.test/srs/loyalsoldier/proxy.srs",
      download_detour: "DIRECT",
    });
    expect(byTag["ls-jsdelivr"]).toMatchObject({
      format: "binary",
      url: "https://sub.test/srs/loyalsoldier/reject.srs",
      download_detour: "DIRECT",
    });
    // jsDelivr-only version aliases (@latest, partial semver) must not be rewritten to raw.githubusercontent.com.
    const jsdAliasOut = render(
      {
        nodesYaml: one,
        rulesYaml: `groups:\n  - { name: Proxy, type: select, include: ".*" }\nrules:\n  - { rule_set: [cn], target: DIRECT }\nfinal: Proxy\n`,
        ...base,
        ruleSets: {
          cn: "type: remote\nbehavior: domain\nmihomo: https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@latest/geo/geosite/cn.mrs\nsingbox: https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@3.2/geo/geosite/cn.srs\n",
        },
      },
      fakeLookup,
      [],
      undefined,
      { ruleMirror: "https://sub.test/gh", listBase: "https://sub.test/TOK/lists" },
    );
    expect(parse(jsdAliasOut.mihomo)["rule-providers"].cn.url).toBe(
      "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@latest/geo/geosite/cn.mrs",
    );
    expect(JSON.parse(jsdAliasOut.singbox).route.rule_set[0].url).toBe(
      "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@3.2/geo/geosite/cn.srs",
    );
    expect(byTag["ls-override"]).toMatchObject({
      format: "binary",
      url: "https://x.test/my-proxy.srs",
      download_detour: "Proxy",
    });
    expect(byTag["other-clash"]).toMatchObject({
      format: "source",
      url: "https://sub.test/TOK/lists/other-clash.json",
      download_detour: "DIRECT",
    });
    expect(byTag["sb-only"]).toMatchObject({
      format: "source",
      url: "https://x.test/custom.json",
      download_detour: "Proxy",
    });
  });

  it("refuses single-source binary .mrs/.srs, non-https URLs, and missing behavior for mihomo", () => {
    expect(() => parseRuleSetFile("a", "type: remote\nbehavior: domain\nmihomo: https://x.test/a.mrs\n")).toThrow(/binary \.mrs/);
    expect(() => parseRuleSetFile("b", "type: remote\nsingbox: https://x.test/b.srs\n")).toThrow(/binary \.srs/);
    expect(() => parseRuleSetFile("c", "type: remote\nmihomo: https://x.test/c.yaml\n")).toThrow(/behavior/);
    expect(() => parseRuleSetFile("d", "type: remote\nsingbox: http://127.0.0.1/d.json\n")).toThrow(/public https/);
  });

  it("worker converts single-source remote rule sets on the fly", async () => {
    const TOKEN = "t0ken-0123456789abcdef";
    const db = memoryD1();
    await db
      .prepare("INSERT INTO files VALUES ('proxy', 'rule-sets/ls-proxy.yaml', ?1, 1, 't', 'seed')")
      .bind("type: remote\nbehavior: domain\nmihomo: https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt\n")
      .run();
    await db
      .prepare("INSERT INTO files VALUES ('proxy', 'rule-sets/sb-only.yaml', ?1, 1, 't', 'seed')")
      .bind("type: remote\nsingbox: https://example.com/rules.json\n")
      .run();
    await db
      .prepare("INSERT INTO proxy_subscriptions (name, rules, nodes_json, token_hash, token_enc, version, updated_at, updated_by) VALUES ('phone', 'default', NULL, ?1, ?2, 1, 't', 'seed')")
      .bind(await tokenHash(TOKEN), await encryptText("test-key-at-least-16-chars", TOKEN))
      .run();
    const env: Env = {
      DB: db,
      ENCRYPTION_KEY: "test-key-at-least-16-chars",
      ASSETS: {} as Fetcher,
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
      ALLOWED_EMAILS: "",
      SPACES: "[]",
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (u: string) => {
      if (String(u).includes("proxy.txt")) return new Response("payload:\n  - '+.google.com'\n  - 'github.com'\n", { status: 200 });
      if (String(u).includes("rules.json"))
        return new Response(JSON.stringify({ version: 3, rules: [{ domain_suffix: ["openai.com"] }, { ip_cidr: ["1.1.1.0/24"] }] }), { status: 200 });
      return new Response("nope", { status: 404 });
    }) as typeof fetch;
    try {
      const sbRes = await worker.fetch(new Request(`https://sub.test/${TOKEN}/lists/ls-proxy.json`), env);
      expect(sbRes.status).toBe(200);
      expect(await sbRes.json()).toEqual({ version: 3, rules: [{ domain: ["github.com"], domain_suffix: ["google.com"] }] });
      // Requesting .list on a mihomo-only remote returns 404 (mihomo fetches upstream directly).
      expect((await worker.fetch(new Request(`https://sub.test/${TOKEN}/lists/ls-proxy.list`), env)).status).toBe(404);

      const mhRes = await worker.fetch(new Request(`https://sub.test/${TOKEN}/lists/sb-only.list`), env);
      expect(mhRes.status).toBe(200);
      expect(await mhRes.text()).toBe("DOMAIN-SUFFIX,openai.com\nIP-CIDR,1.1.1.0/24,no-resolve\n");
      expect((await worker.fetch(new Request(`https://sub.test/${TOKEN}/lists/sb-only.json`), env)).status).toBe(404);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("direct parser helpers skip unsupported classical and combined sing-box AND rules safely", () => {
    const parsed = parseClashRuleSet("payload:\n  - 'DOMAIN-SUFFIX,foo.com'\n  - 'GEOIP,CN'\n  - 'DST-PORT,443'\n", "classical");
    expect(parsed).toEqual({ domain_suffix: ["foo.com"] });
    const sb = parseSingboxRuleSet(
      JSON.stringify({
        version: 3,
        rules: [
          { domain: "a.com" },
          { invert: true, domain: "bad.com" },
          { domain_suffix: ["example.com"], process_name: ["curl"] },
          { domain_suffix: ["x.com"], port: [443] },
          { process_name: ["git"] },
        ],
      }),
    );
    expect(sb).toEqual({ domain: ["a.com"], process_name: ["git"] });

    // Local pasted sing-box JSON is strict and refuses combined/unsupported rules rather than broadening them.
    expect(() =>
      parseRuleSetFile("combined", JSON.stringify({ version: 3, rules: [{ domain_suffix: ["example.com"], process_name: ["curl"] }] })),
    ).toThrow(/combined sing-box rule/);
    expect(() =>
      parseRuleSetFile("with-port", JSON.stringify({ version: 3, rules: [{ domain_suffix: ["x.com"], port: [443] }] })),
    ).toThrow(/unsupported sing-box matcher/);

    // Inline rule_sets format override is respected by renderMihomo.
    const inlineRules = `
groups:
  - { name: Proxy, type: select, include: ".*" }
rule_sets:
  custom: { behavior: domain, format: yaml, mihomo: "https://cdn.example/x.txt", singbox: "https://cdn.example/x.srs" }
rules:
  - { rule_set: [custom], target: Proxy }
final: DIRECT
`;
    const rendered = render({ nodesYaml: one, rulesYaml: inlineRules, ...base }, fakeLookup);
    expect(parse(rendered.mihomo)["rule-providers"].custom.format).toBe("yaml");
  });

  it("supports rule-sets/<name>.json for local sing-box source rule sets and rejects duplicates", async () => {
    const sbContent = JSON.stringify({
      version: 3,
      rules: [{ domain_suffix: ["example.com"], domain: ["api.example.com"] }],
    });
    const files = new Map([
      ["rules/r.yaml", `groups:\n  - { name: Proxy, type: select, include: ".*" }\nrules:\n  - { rule_set: [sb], target: Proxy }\nfinal: DIRECT\n`],
      ["base/mihomo.yaml", base.mihomoBaseYaml],
      ["base/singbox.json", base.singboxBaseJson],
      ["rule-sets/sb.json", sbContent],
    ]);
    expect(() => validateSpace("proxy", files, "rule-sets/sb.json")).not.toThrow();

    // JSON with duplicate keys (valid JSON, rejected by yaml.parse) passes both per-file check and render.
    const dupKeys = new Map(files);
    dupKeys.set("rule-sets/sb.json", '{"version":3,"rules":[{"domain":["a.com"],"domain":["b.com"]}]}');
    expect(() => validateSpace("proxy", dupKeys, "rule-sets/sb.json")).not.toThrow();

    // Non-JSON syntax inside a .json rule set is rejected with the .json filename.
    const badJson = new Map(files);
    badJson.set("rule-sets/sb.json", "type: local\ndomain_suffix: [example.com]\n");
    expect(() => validateSpace("proxy", badJson, "rule-sets/sb.json")).toThrow(/rule-sets\/sb\.json: invalid JSON/);

    // Same name in both .yaml and .json is rejected.
    const dup = new Map(files);
    dup.set("rule-sets/sb.yaml", "type: local\ndomain_suffix: [example.com]\n");
    expect(() => validateSpace("proxy", dup, "rule-sets/sb.yaml")).toThrow(/duplicate rule set "sb"/);

    // Worker serves both .json and .list from rule-sets/sb.json.
    const TOKEN = "t0ken-sb-json-0123456789";
    const db = memoryD1();
    await db
      .prepare("INSERT INTO proxy_subscriptions (name, rules, nodes_json, token_hash, token_enc, version, updated_at, updated_by) VALUES ('test', 'r', NULL, ?1, ?2, 1, 't', 'seed')")
      .bind(await tokenHash(TOKEN), await encryptText("test-key-at-least-16-chars", TOKEN))
      .run();
    await db.prepare("INSERT INTO files VALUES ('proxy', 'rule-sets/sb.json', ?1, 1, 't', 'seed')").bind(sbContent).run();
    const env: Env = {
      DB: db,
      ENCRYPTION_KEY: "test-key-at-least-16-chars",
      ASSETS: {} as Fetcher,
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
      ALLOWED_EMAILS: "",
      SPACES: "[]",
    };
    const jsonRes = await worker.fetch(new Request(`https://sub.test/${TOKEN}/lists/sb.json`), env);
    expect(jsonRes.status).toBe(200);
    expect(await jsonRes.json()).toEqual({ version: 3, rules: [{ domain: ["api.example.com"], domain_suffix: ["example.com"] }] });
    const listRes = await worker.fetch(new Request(`https://sub.test/${TOKEN}/lists/sb.list`), env);
    expect(listRes.status).toBe(200);
    expect(await listRes.text()).toBe("DOMAIN,api.example.com\nDOMAIN-SUFFIX,example.com\n");

    // Store rule sets referenced only by base/singbox.json DNS rules are still declared even when
    // no route rule uses them, while unreferenced invalid drafts in rule-sets/ are skipped.
    const dnsOnlyRules = `groups:\n  - { name: Proxy, type: select, include: ".*" }\nrules: []\nfinal: Proxy\n`;
    const renderedDns = render(
      {
        nodesYaml: one,
        rulesYaml: dnsOnlyRules,
        ...base,
        ruleSets: {
          "geosite-cn": { content: "type: local\ndomain_suffix: [cn.example]\n", ext: "yaml" },
          "draft-sb": { content: "# YAML not yet converted to JSON\n", ext: "json" },
        },
      },
      fakeLookup,
    );
    const sbDnsCfg = JSON.parse(renderedDns.singbox) as { route: { rule_set?: { tag: string }[] } };
    expect(sbDnsCfg.route.rule_set?.map((r) => r.tag)).toContain("geosite-cn");
    expect(sbDnsCfg.route.rule_set?.map((r) => r.tag)).not.toContain("draft-sb");
  });

  it("fast-converts Loyalsoldier-style domain payload lists without yaml.parse and falls back cleanly", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const dec = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b));

    // Suffix-only (e.g. reject.txt, gfw.txt)
    const suffixOnly = tryFastClashPayloadToSingbox(enc("payload:\n  - '+.ads.example.com'\n  - '.sub.example.org'\n"), "domain");
    expect(suffixOnly).not.toBeNull();
    expect(dec(suffixOnly!)).toEqual({ version: 3, rules: [{ domain_suffix: ["ads.example.com", ".sub.example.org"] }] });

    // Domain-only
    const domainOnly = tryFastClashPayloadToSingbox(enc("payload:\n  - 'a.example.com'\n  - 'b.example.com'\n"), "domain");
    expect(domainOnly).not.toBeNull();
    expect(dec(domainOnly!)).toEqual({ version: 3, rules: [{ domain: ["a.example.com", "b.example.com"] }] });

    // Mixed exact + suffix (e.g. direct.txt, proxy.txt)
    const mixed = tryFastClashPayloadToSingbox(enc("payload:\r\n  - '+.google.com'\r\n  - 'github.com'\r\n"), "domain");
    expect(mixed).not.toBeNull();
    expect(dec(mixed!)).toEqual({ version: 3, rules: [{ domain: ["github.com"], domain_suffix: ["google.com"] }] });

    // Wildcards, invalid domains, flow-style YAML, and non-domain behavior return null for fallback
    expect(tryFastClashPayloadToSingbox(enc("payload:\n  - '*.example.com'\n"), "domain")).toBeNull();
    expect(tryFastClashPayloadToSingbox(enc("payload:\n  - 'bad..domain'\n"), "domain")).toBeNull();
    expect(tryFastClashPayloadToSingbox(enc("payload: ['+.a.com']\n"), "domain")).toBeNull();
    expect(tryFastClashPayloadToSingbox(enc("payload:\n  - '1.1.1.0/24'\n"), "ipcidr")).toBeNull();

    // parseClashRuleSet handles both fast block sequences and flow-style YAML fallback
    expect(parseClashRuleSet("payload:\n  - '1.1.1.0/24'\n  - '2.2.2.0/24'\n", "ipcidr")).toEqual({
      ip_cidr: ["1.1.1.0/24", "2.2.2.0/24"],
    });
    expect(parseClashRuleSet("payload: ['+.flow.example']\n", "domain")).toEqual({
      domain_suffix: ["flow.example"],
    });
  });
});
