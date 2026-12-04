import { beforeEach, describe, expect, it } from "vitest";
import { resetCertCache, verifyAccess } from "../portal/worker/access.js";
import { editable } from "../portal/worker/github.js";
import { readFileSync } from "node:fs";
import { handle, type Env } from "../portal/worker/index.js";
import { nodeSchema } from "../src/schema.js";
import { emptyNodeForm, fromNode, toNode } from "../portal/web/src/node-form.js";
import { memoryD1 } from "./d1.js";

const TEAM = "https://team.cloudflareaccess.com";
const AUD = "aud-tag";
const NOW = 1_800_000_000_000;

const b64url = (b: ArrayBuffer | Uint8Array) =>
  Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64url");

async function keyPair(kid: string) {
  const kp = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = { ...((await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey), kid };
  return { kid, priv: kp.privateKey, jwk };
}

const good = await keyPair("k1");
const other = await keyPair("k2");

async function sign(claims: Record<string, unknown>, key = good, header: Record<string, unknown> = {}) {
  const h = b64url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", kid: key.kid, ...header })));
  const p = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.priv, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(sig)}`;
}

const claims = (over: Record<string, unknown> = {}) => ({
  aud: [AUD],
  iss: TEAM,
  email: "Me@Example.com",
  exp: NOW / 1000 + 600,
  ...over,
});

let certFetches = 0;
const fetchCerts = async (url: string) => {
  certFetches++;
  expect(url).toBe(`${TEAM}/cdn-cgi/access/certs`);
  return { keys: [good.jwk] };
};
const cfg = { teamDomain: TEAM + "/", aud: AUD, allowed: ["me@example.com"] };

beforeEach(() => {
  resetCertCache();
  certFetches = 0;
});

describe("verifyAccess", () => {
  it("recognises service tokens (machines) by common_name", async () => {
    const t = await sign({ aud: [AUD], iss: TEAM, exp: NOW / 1000 + 600, common_name: "abc.access" });
    expect(await verifyAccess(t, cfg, fetchCerts, NOW)).toEqual({ email: "", service: "abc.access" });
  });

  it("accepts a valid token and caches the certs", async () => {
    expect(await verifyAccess(await sign(claims()), cfg, fetchCerts, NOW)).toEqual({ email: "me@example.com" });
    await verifyAccess(await sign(claims()), cfg, fetchCerts, NOW + 1000);
    expect(certFetches).toBe(1);
  });

  const cases: [string, () => Promise<string | null>, RegExp, typeof cfg?][] = [
    ["missing token", async () => null, /missing/],
    ["garbage", async () => "a.b", /malformed/],
    ["wrong audience", () => sign(claims({ aud: ["other"] })), /audience/],
    ["expired", () => sign(claims({ exp: NOW / 1000 - 1 })), /expired/],
    ["wrong issuer", () => sign(claims({ iss: "https://evil.cloudflareaccess.com" })), /issuer/],
    ["email not allowed", () => sign(claims({ email: "x@example.com" })), /not allowed/],
    ["unknown key", () => sign(claims(), other), /unknown signing key/],
    ["forged signature", async () => {
      const t = await sign(claims(), other, { kid: "k1" });
      return t;
    }, /bad signature/],
    ["alg none", async () => {
      const [, p] = (await sign(claims())).split(".");
      return `${b64url(new TextEncoder().encode(JSON.stringify({ alg: "none", kid: "k1" })))}.${p}.`;
    }, /unsupported/],
    ["unconfigured portal", () => sign(claims()), /not configured/, { teamDomain: "", aud: "", allowed: [] }],
  ];
  for (const [name, token, err, c] of cases)
    it(`rejects: ${name}`, async () => {
      await expect(verifyAccess(await token(), c ?? cfg, fetchCerts, NOW)).rejects.toThrow(err);
    });
});

describe("editable", () => {
  const repo = { repo: "o/r", paths: ["config/", "base"] };
  it("allows files under the configured prefixes only", () => {
    expect(editable(repo, "config/nodes.yaml")).toBe(true);
    expect(editable(repo, "base/singbox.json")).toBe(true);
    for (const p of ["src/cli.ts", "configx/a", "config/../src/cli.ts", "/config/a", "config//a", "config\\a", "", "baseline/x"])
      expect(editable(repo, p), p).toBe(false);
    expect(editable({ repo: "o/d", paths: [""] }, ".zshrc")).toBe(true);
  });
});

describe("portal worker", () => {
  const RULES = readFileSync(new URL("../defaults/rules/default.yaml", import.meta.url), "utf8");
  const MIHOMO = readFileSync(new URL("../defaults/base/mihomo.yaml", import.meta.url), "utf8");
  const SINGBOX = readFileSync(new URL("../defaults/base/singbox.json", import.meta.url), "utf8");
  const dispatches: string[] = [];
  const fakeGitHub = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/dispatches") && init?.method === "POST") {
      dispatches.push(url);
      return new Response(null, { status: 204 });
    }
    return new Response("{}", { status: 404 });
  };
  const env = (over: Partial<Env> = {}): Env => ({
    ASSETS: { fetch: async () => new Response("<html>", { headers: { "content-type": "text/html" } }) } as unknown as Fetcher,
    DB: memoryD1(),
    ENCRYPTION_KEY: "test-encryption-key-for-portal-tests",
    SUB_BASE_URL: "https://sub.test",
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ALLOWED_EMAILS: "me@example.com",
    SPACES: JSON.stringify([
      { name: "proxy", paths: ["rules/", "rule-sets/", "base/"], validate: "proxy" },
      { name: "dotfiles", paths: [""], validate: "syntax" },
    ]),
    GITHUB_TOKEN: "ghp_test",
    VERIFY: JSON.stringify({ repo: "o/r", workflow: "verify-profile.yml", ref: "main" }),
    ...over,
  });
  const call = async (path: string, opts: { token?: string | null; env?: Env; method?: string; body?: unknown; portal?: boolean } = {}) => {
    const token = opts.token === undefined ? await sign(claims()) : opts.token;
    const headers: Record<string, string> = token ? { "cf-access-jwt-assertion": token } : {};
    if (opts.portal !== false && opts.method && opts.method !== "GET") headers["x-portal"] = "1";
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    return handle(
      new Request("https://sub.test" + path, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
      opts.env ?? env(),
      { fetchCerts, fetch: fakeGitHub as typeof fetch, now: NOW },
    );
  };
  const put = (e: Env, path: string, content: string, baseVersion: number, space = "proxy") =>
    call(`/ui/api/files?space=${space}&path=${encodeURIComponent(path)}`, { env: e, method: "PUT", body: { content, baseVersion } });
  const seeded = async () => {
    const e = env();
    // The proxy space is validated as a whole, so seed the base files and shared rule sets before rules/default.yaml.
    await e.DB.prepare("INSERT INTO files VALUES ('proxy','base/mihomo.yaml',?1,1,'t','seed'), ('proxy','base/singbox.json',?2,1,'t','seed')").bind(MIHOMO, SINGBOX).run();
    for (const rs of ["private", "ads", "geosite-cn", "geoip-cn"]) {
      const content = readFileSync(new URL(`../defaults/rule-sets/${rs}.yaml`, import.meta.url), "utf8");
      await e.DB.prepare("INSERT INTO files VALUES ('proxy',?1,?2,1,'t','seed')").bind(`rule-sets/${rs}.yaml`, content).run();
    }
    expect((await put(e, "rules/default.yaml", RULES, 0)).status).toBe(200);
    return e;
  };

  it("rejects requests without a valid JWT, static files included", async () => {
    for (const p of ["/ui/", "/ui/assets/x.js", "/ui/api/spaces"]) expect((await call(p, { token: null })).status, p).toBe(403);
    expect((await call("/ui/", { env: env({ ACCESS_AUD: "" }) })).status).toBe(403);
  });

  it("serves the SPA with security headers and redirects /ui", async () => {
    const r = await call("/ui/");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    const redirect = await call("/ui");
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("https://sub.test/ui/");
  });

  it("lists spaces and all files of a space in one request, with server timing", async () => {
    const e = await seeded();
    expect(await (await call("/ui/api/me", { env: e })).json()).toEqual({ email: "me@example.com" });
    expect(await (await call("/ui/api/spaces", { env: e })).json()).toEqual([
      { name: "proxy", paths: ["rules/", "rule-sets/", "base/"] },
      { name: "dotfiles", paths: [""] },
    ]);
    const r = await call("/ui/api/files?space=proxy", { env: e });
    expect(r.headers.get("server-timing")).toMatch(/^access;dur=\d+, api;dur=\d+$/);
    const files = ((await r.json()) as { files: { path: string; version: number; updated_by: string }[] }).files;
    expect(files.map((f) => [f.path, f.version, f.updated_by])).toEqual([
      ["base/mihomo.yaml", 1, "seed"],
      ["base/singbox.json", 1, "seed"],
      ["rule-sets/ads.yaml", 1, "seed"],
      ["rule-sets/geoip-cn.yaml", 1, "seed"],
      ["rule-sets/geosite-cn.yaml", 1, "seed"],
      ["rule-sets/private.yaml", 1, "seed"],
      ["rules/default.yaml", 1, "me@example.com"],
    ]);
  });

  it("saves with versions, refuses stale saves, keeps history without auto-dispatching CI", async () => {
    const e = await seeded();
    dispatches.length = 0;
    const edited = RULES.replace("final: Proxy", "final: DIRECT");
    const ok = await put(e, "rules/default.yaml", edited, 1);
    expect(await ok.json()).toEqual({ ok: true, version: 2 });
    expect(dispatches).toHaveLength(0);

    const stale = await put(e, "rules/default.yaml", RULES, 1);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ version: 2 });

    const h = (await (await call("/ui/api/history?space=proxy&path=rules/default.yaml", { env: e })).json()) as { versions: { version: number }[] };
    expect(h.versions.map((v) => v.version)).toEqual([2, 1]);
    const v1 = (await (await call("/ui/api/history?space=proxy&path=rules/default.yaml&version=1", { env: e })).json()) as { content: string };
    expect(v1.content).toBe(RULES);

    // Restore = save the old content on top of the latest version.
    expect(await (await put(e, "rules/default.yaml", v1.content, 2)).json()).toMatchObject({ version: 3 });
  });

  it("validates on save: proxy schema and plain syntax", async () => {
    const e = await seeded();
    const bad = await put(e, "rules/default.yaml", RULES.replace("final: Proxy", "final: Nowhere"), 1);
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: string }).error).toMatch(/final: unknown target "Nowhere"/);
    expect((await put(e, "base/singbox.json", "{ nope", 1)).status).toBe(422);
    expect((await put(e, ".zshrc", "alias ll='ls -l'\n", 0, "dotfiles")).status).toBe(200);
    expect((await put(e, "x.yaml", "a: [", 0, "dotfiles")).status).toBe(422);
  });

  it("lets machines (service tokens) download exports and nothing else", async () => {
    const e = await seeded();
    const ex = { ...e, EXPORT_SPACES: "dotfiles" };
    await put(ex, "dot_zshrc", "alias ll='ls -l'\n", 0, "dotfiles");
    const machine = await sign({ aud: [AUD], iss: TEAM, exp: NOW / 1000 + 600, common_name: "laptop.access" });
    const tarRes = await call("/ui/api/export/dotfiles.tar", { env: ex, token: machine });
    expect(tarRes.status).toBe(200);
    expect(tarRes.headers.get("content-type")).toBe("application/x-tar");
    expect(new TextDecoder().decode(await tarRes.arrayBuffer())).toContain("alias ll='ls -l'");
    expect((await call("/ui/api/export/proxy.tar", { env: ex, token: machine })).status).toBe(404);
    for (const p of ["/ui/api/files?space=dotfiles", "/ui/api/nodes", "/ui/"]) expect((await call(p, { env: ex, token: machine })).status, p).toBe(403);
  });

  it("deletes into history and enforces paths, headers and versions", async () => {
    const e = await seeded();
    expect((await put(e, "src/cli.ts", "x", 0)).status).toBe(403);
    expect((await put(e, "config/../src/cli.ts", "x", 0)).status).toBe(403);
    expect((await call("/ui/api/files?space=nope", { env: e })).status).toBe(404);
    expect((await call("/ui/api/files?space=proxy&path=rules/default.yaml", { env: e, method: "PUT", body: { content: "x", baseVersion: 1 }, portal: false })).status).toBe(403);
    expect((await call("/ui/api/files?space=proxy&path=rules/default.yaml", { env: e, method: "PUT", body: { content: "x" } })).status).toBe(400);

    await put(e, ".vimrc", "set nu\n", 0, "dotfiles");
    const del = await call("/ui/api/files?space=dotfiles&path=.vimrc", { env: e, method: "DELETE", body: { baseVersion: 1 } });
    expect(await del.json()).toEqual({ ok: true });
    const h = (await (await call("/ui/api/history?space=dotfiles&path=.vimrc", { env: e })).json()) as { versions: { version: number; deleted: boolean }[] };
    expect(h.versions.map((v) => [v.version, v.deleted])).toEqual([[2, true], [1, false]]);
    // Recreating continues the numbering.
    expect(await (await put(e, ".vimrc", "set nu rnu\n", 0, "dotfiles")).json()).toMatchObject({ version: 3 });
  });

  it("renames files with validation and conflict checks", async () => {
    const e = await seeded();
    // Create an unused local rule set, then rename it.
    expect((await put(e, "rule-sets/work.yaml", "type: local\ndomain_suffix: [work.test]\n", 0)).status).toBe(200);
    const ok = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "rule-sets/work.yaml", to: "rule-sets/office.yaml", baseVersion: 1 },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, version: 1 });

    // Renaming a .yaml rule set to .json succeeds even when its content is still YAML (rename first, edit second).
    const toJson = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "rule-sets/office.yaml", to: "rule-sets/office.json", baseVersion: 1 },
    });
    expect(toJson.status).toBe(200);

    // Renaming another file onto a duplicate rule-set stem (.yaml vs .json) is refused (422).
    expect((await put(e, "rule-sets/other.yaml", "type: local\ndomain_suffix: [other.test]\n", 0)).status).toBe(200);
    const dupStem = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "rule-sets/other.yaml", to: "rule-sets/office.yaml", baseVersion: 1 },
    });
    expect(dupStem.status).toBe(422);

    // Create a legacy subscription referencing rules/default.yaml so private.yaml is actively in use.
    const legSub = await call("/ui/api/subscriptions", {
      env: e,
      method: "POST",
      body: { name: "legacy-ref", rules: "default" },
    });
    expect(legSub.status).toBe(201);

    // Renaming a rule set that is referenced by an active legacy rules/default.yaml is refused (422).
    const inUse = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "rule-sets/private.yaml", to: "rule-sets/private2.yaml", baseVersion: 1 },
    });
    expect(inUse.status).toBe(422);

    // Renaming a referenced .yaml rule set to .json when its content isn't valid JSON is refused (422).
    const refToJson = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "rule-sets/private.yaml", to: "rule-sets/private.json", baseVersion: 1 },
    });
    expect(refToJson.status).toBe(422);

    // Renaming base/singbox.json away is allowed because built-in client defaults provide fallback.
    const baseRename = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "base/singbox.json", to: "base/singbox.old.json", baseVersion: 1 },
    });
    expect(baseRename.status).toBe(200);

    // Renaming a non-routing file into rules/*.yaml is refused (422) so broken profiles cannot poison future saves.
    expect((await put(e, "base/note.yaml", "foo: bar\n", 0)).status).toBe(200);
    const badRuleRename = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "base/note.yaml", to: "rules/broken.yaml", baseVersion: 1 },
    });
    expect(badRuleRename.status).toBe(422);

    // Renaming onto an existing file is refused (409).
    const exists = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "rule-sets/office.json", to: "rule-sets/private.yaml", baseVersion: 1 },
    });
    expect(exists.status).toBe(409);

    // Unreferenced rule-sets/office.json (still holding YAML text) does not break live validation of rules/default.yaml.
    const saveOther = await put(e, "rule-sets/other.yaml", "type: local\ndomain_suffix: [other2.test]\n", 1);
    expect(saveOther.status).toBe(200);

    // Renaming a rules file referenced by a D1 subscription is refused (422).
    await call("/ui/api/nodes", { env: e, method: "POST", body: { link: "trojan://pw@hk.example:443#HK" } });
    await call("/ui/api/subscriptions", { env: e, method: "POST", body: { name: "phone", rules: "default" } });
    const ruleInUse = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "rules/default.yaml", to: "rules/alt.yaml", baseVersion: 1 },
    });
    expect(ruleInUse.status).toBe(422);
  });
});

describe("portal D1 nodes, subscriptions & check API", () => {
  const ENC_KEY = "test-encryption-key-for-portal-d1";

  function setup() {
    const verifyDispatches: { ref: string; inputs?: Record<string, string> }[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (url.host === "api.github.com") {
        if (url.pathname === "/repos/o/r/actions/workflows/verify-profile.yml/dispatches" && method === "POST") {
          verifyDispatches.push(JSON.parse(String(init!.body)));
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/repos/o/r/actions/workflows/verify-profile.yml/runs") {
          return Response.json({
            workflow_runs: [
              { id: 2, status: "completed", conclusion: "success", event: "workflow_dispatch", created_at: "t2", updated_at: "t2", html_url: "https://github.com/run/2", display_title: "Check subscription: phone" },
            ],
          });
        }
        return new Response("{}", { status: 404 });
      }
      return new Response("", { status: 404 });
    };
    const env: Env = {
      ASSETS: {} as Fetcher,
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      ALLOWED_EMAILS: "me@example.com",
      DB: memoryD1(),
      ENCRYPTION_KEY: ENC_KEY,
      SPACES: JSON.stringify([{ name: "proxy", paths: ["rules/", "rule-sets/", "base/"], validate: "proxy" }]),
      GITHUB_TOKEN: "ghp",
      SUB_BASE_URL: "https://sub.test/",
      VERIFY: JSON.stringify({ repo: "o/r", workflow: "verify-profile.yml", ref: "main" }),
    };
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { "x-portal": "1" }, e = env) =>
      handle(
        new Request("https://sub.test" + path, {
          method,
          headers: { "cf-access-jwt-assertion": await sign(claims()), "content-type": "application/json", ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        e,
        { fetchCerts, fetch: fetchImpl as typeof fetch, now: NOW },
      );
    const seed = (path: string, content: string) => env.DB.prepare("INSERT INTO files VALUES ('proxy', ?1, ?2, 1, 't', 'seed')").bind(path, content).run();
    const read = (f: string) => readFileSync(new URL(`../defaults/${f}`, import.meta.url), "utf8");
    void seed("rules/default.yaml", read("rules/default.yaml"));
    void seed("base/mihomo.yaml", read("base/mihomo.yaml"));
    void seed("base/singbox.json", read("base/singbox.json"));
    for (const rs of ["private", "ads", "geosite-cn", "geoip-cn"]) {
      void seed(`rule-sets/${rs}.yaml`, read(`rule-sets/${rs}.yaml`));
    }
    return { call, env, verifyDispatches };
  }

  it("adds nodes from share links, tags & disables them, and never leaks credentials", async () => {
    const { call } = setup();
    const link = `ss://${Buffer.from("aes-256-gcm:topsecret").toString("base64url")}@home.example:33851#Home-SS`;
    const r = await call("POST", "/ui/api/nodes", { link, tags: ["home", "hk"] });
    const text = await r.text();
    expect(r.status).toBe(200);
    const body = JSON.parse(text) as { ok: boolean; added: { id: string; name: string; tags: string[]; enabled: boolean }[]; errors: string[] };
    expect(body.ok).toBe(true);
    expect(body.added).toHaveLength(1);
    expect(body.added[0]).toMatchObject({ name: "Home-SS", tags: ["home", "hk"], enabled: true });
    expect(text).not.toContain("topsecret");

    const id = body.added[0]!.id;
    const patched = await call("PATCH", `/ui/api/nodes/${id}`, { enabled: false, tags: ["home"] });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ ok: true, enabled: false, tags: ["home"] });

    const list = await (await call("GET", "/ui/api/nodes")).text();
    expect(list).not.toContain("topsecret");
    expect(JSON.parse(list).nodes).toEqual([
      expect.objectContaining({ id, name: "Home-SS", type: "ss", server: "home.example", port: 33851, tags: ["home"], enabled: false }),
    ]);

    const bad = await call("POST", "/ui/api/nodes", { link: "wireguard://topsecret@h:1" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain("topsecret");
    expect((await call("POST", "/ui/api/nodes", { link }, {})).status).toBe(403);
  });

  it("edits nodes keeping hidden credentials, supports renaming and Clash YAML bulk import", async () => {
    const { call } = setup();
    const node = { name: "JP", type: "vless", server: "jp.example", port: 443, uuid: "secret-uuid", flow: "xtls-rprx-vision", tls: { sni: "www.example.com" }, reality: { public_key: "PK", short_id: "ab" } };
    const created = (await (await call("POST", "/ui/api/nodes", { node, tags: ["jp"] })).json()) as { added: { id: string }[] };
    const id = created.added[0]!.id;
    expect((await call("POST", "/ui/api/nodes", { node })).status).toBe(409);
    expect((await call("POST", "/ui/api/nodes", { node: { ...node, name: "X", uuid: "" } })).status).toBe(400);

    // Edit form gets everything except credentials.
    const got = (await (await call("GET", `/ui/api/nodes/${id}`)).json()) as { node: Record<string, unknown>; tags: string[]; enabled: boolean };
    expect(got.node).toMatchObject({ name: "JP", server: "jp.example", uuid: "", reality: { public_key: "PK" } });
    expect(got.tags).toEqual(["jp"]);
    expect(JSON.stringify(got)).not.toContain("secret-uuid");

    // Saving with empty uuid keeps the stored one and allows renaming.
    expect((await call("PUT", `/ui/api/nodes/${id}`, { node: { ...got.node, name: "JP-01", port: 8443 }, tags: ["jp", "fast"], enabled: true })).status).toBe(200);
    const list = (await (await call("GET", "/ui/api/nodes")).json()) as { nodes: { name: string; port: number; tags: string[] }[] };
    expect(list.nodes).toEqual([expect.objectContaining({ name: "JP-01", port: 8443, tags: ["jp", "fast"] })]);

    // Clash YAML import.
    const clash = "proxies:\n  - { name: HK, type: ss, server: hk.example, port: 8388, cipher: aes-256-gcm, password: p }\n  - { name: Bad, type: wireguard, server: x, port: 1 }\n";
    const imp = (await (await call("POST", "/ui/api/nodes", { text: clash })).json()) as { added: { name: string }[]; errors: string[] };
    expect(imp.added.map((a) => a.name)).toEqual(["HK"]);
    expect(imp.errors).toEqual(['proxy 2: proxy type "wireguard" is not supported']);

    // Delete node.
    expect((await call("DELETE", `/ui/api/nodes/${id}`)).status).toBe(200);
    expect((await call("DELETE", `/ui/api/nodes/${id}`)).status).toBe(404);
  });

  it("creates D1 subscriptions with tag filtering, live preview, token rotation and on-demand check", async () => {
    const { call, verifyDispatches, env } = setup();
    await call("POST", "/ui/api/nodes", { link: "trojan://pw1@hk.example:443#HK", tags: ["hk", "fast"] });
    await call("POST", "/ui/api/nodes", { link: "trojan://pw2@jp.example:443#JP", tags: ["jp"] });

    const created = await call("POST", "/ui/api/subscriptions", { name: "phone", rules: "default", nodes: { tags: ["hk"] } });
    expect(await created.json()).toMatchObject({ ok: true, name: "phone", version: 1 });
    expect((await call("POST", "/ui/api/subscriptions", { name: "phone" })).status).toBe(409);
    expect((await call("POST", "/ui/api/subscriptions", { name: "bad/name" })).status).toBe(400);
    expect((await call("POST", "/ui/api/subscriptions", { name: ".." })).status).toBe(400);
    expect((await call("POST", "/ui/api/subscriptions", { name: "x", rules: "nope" })).status).toBe(422);
    expect((await call("POST", "/ui/api/subscriptions", { name: "x", nodes: { include: "(" } })).status).toBe(422);

    const list = (await (await call("GET", "/ui/api/subscriptions")).json()) as {
      rules: string[];
      nodes: { name: string; tags: string[]; enabled: boolean }[];
      tags: string[];
      subscriptions: { name: string; matched: string[]; links: { mihomo: string } }[];
    };
    expect(list.rules).toEqual(["default"]);
    expect(list.tags).toEqual(["fast", "hk", "jp"]);
    expect(list.subscriptions.map((x) => [x.name, x.matched])).toEqual([["phone", ["HK"]]]);
    const token = list.subscriptions[0]!.links.mihomo.match(/^https:\/\/sub\.test\/([A-Za-z0-9_-]+)\/mihomo$/)![1]!;

    // Live preview renders mihomo and singbox on demand.
    const pm = await call("GET", "/ui/api/subscriptions/phone/preview?format=mihomo");
    expect(pm.status).toBe(200);
    expect(((await pm.json()) as { content: string }).content).toContain("name: HK");
    const ps = await call("GET", "/ui/api/subscriptions/phone/preview?format=singbox");
    expect(ps.status).toBe(200);
    const sbContent = ((await ps.json()) as { content: string }).content;
    expect(JSON.parse(sbContent).outbounds.some((o: { tag?: string }) => o.tag === "HK")).toBe(true);

    // Regenerate token.
    await call("POST", "/ui/api/subscriptions/phone/token");
    const again = (await (await call("GET", "/ui/api/subscriptions")).json()) as { subscriptions: { links: { mihomo: string } }[] };
    expect(again.subscriptions[0]!.links.mihomo).not.toContain(token);

    // Edit with optimistic locking.
    expect(await (await call("PUT", "/ui/api/subscriptions/phone", { rules: "default", nodes: { include: "JP" }, baseVersion: 1 })).json()).toMatchObject({ version: 2 });
    expect((await call("PUT", "/ui/api/subscriptions/phone", { rules: "default", baseVersion: 1 })).status).toBe(409);

    // On-demand profile check dispatches verify-profile.yml.
    expect((await call("POST", "/ui/api/check", { kind: "subscription", name: "phone" })).status).toBe(200);
    expect((await call("POST", "/ui/api/check", { kind: "rules", name: "default" })).status).toBe(200);
    expect(verifyDispatches).toEqual([
      { ref: "main", inputs: { kind: "subscription", name: "phone" } },
      { ref: "main", inputs: { kind: "rules", name: "default" } },
    ]);
    expect((await call("POST", "/ui/api/check", { kind: "subscription", name: "missing" })).status).toBe(404);
    expect((await call("POST", "/ui/api/check", { kind: "rules", name: "missing" })).status).toBe(404);
    expect((await call("POST", "/ui/api/check", { kind: "other", name: "phone" })).status).toBe(400);
    expect((await call("POST", "/ui/api/check", { kind: "rules", name: "default" }, {})).status).toBe(403);
    expect((await call("POST", "/ui/api/check", { kind: "rules", name: "default" }, { "x-portal": "1" }, { ...env, VERIFY: undefined })).status).toBe(503);
    expect(await (await call("GET", "/ui/api/check")).json()).toEqual({
      runs: [{ id: 2, status: "completed", conclusion: "success", event: "workflow_dispatch", created_at: "t2", updated_at: "t2", html_url: "https://github.com/run/2", display_title: "Check subscription: phone" }],
    });

    // Delete subscription.
    expect((await call("DELETE", "/ui/api/subscriptions/phone")).status).toBe(200);
    expect(((await (await call("GET", "/ui/api/subscriptions")).json()) as { subscriptions: unknown[] }).subscriptions).toEqual([]);

    // Mixed-case subscription name preserves case and works with PUT + /ui/api/check.
    const createMixed = await call("POST", "/ui/api/subscriptions", { name: "MyPhone", rules: "default" });
    expect(createMixed.status).toBe(201);
    expect(await createMixed.json()).toMatchObject({ ok: true, name: "MyPhone" });
    const putMixed = await call("PUT", "/ui/api/subscriptions/MyPhone", { rules: "default" });
    expect(putMixed.status).toBe(200);
    expect(await putMixed.json()).toMatchObject({ ok: true, name: "MyPhone" });
    // Check accepts relaxed names with spaces/uppercase (reaches 404 for nonexistent profile instead of 400).
    expect((await call("POST", "/ui/api/check", { kind: "rules", name: "Work Rules" })).status).toBe(404);
    expect((await call("POST", "/ui/api/check", { kind: "subscription", name: "MyPhone" })).status).toBe(200);
  });

  it("blocks disabling, retagging, deleting, or renaming a node when it would break a subscription", async () => {
    const { call } = setup();
    const hkRes = (await (await call("POST", "/ui/api/nodes", { link: "trojan://pw1@hk.example:443#HK", tags: ["hk"] })).json()) as { added: { id: string }[] };
    const hkId = hkRes.added[0]!.id;
    await call("POST", "/ui/api/nodes", { link: "trojan://pw2@jp.example:443#JP", tags: ["jp"] });
    await call("POST", "/ui/api/subscriptions", { name: "hk-only", rules: "default", nodes: { tags: ["hk"] } });
    await call("POST", "/ui/api/subscriptions", { name: "pinned", rules: "default", nodes: { names: ["HK"] } });

    // Disabling the only matching node for hk-only fails with 422.
    expect((await call("PATCH", `/ui/api/nodes/${hkId}`, { enabled: false })).status).toBe(422);
    // Removing the "hk" tag breaks hk-only -> 422.
    expect((await call("PATCH", `/ui/api/nodes/${hkId}`, { tags: [] })).status).toBe(422);
    // Deleting HK breaks hk-only / pinned -> 422.
    expect((await call("DELETE", `/ui/api/nodes/${hkId}`)).status).toBe(422);
    // Renaming HK while pinned selects it by name -> 422.
    const got = (await (await call("GET", `/ui/api/nodes/${hkId}`)).json()) as { node: Record<string, unknown> };
    const ren = await call("PUT", `/ui/api/nodes/${hkId}`, { node: { ...got.node, name: "HK-Renamed" }, tags: ["hk"], enabled: true });
    expect(ren.status).toBe(422);
    expect(((await ren.json()) as { error: string }).error).toMatch(/pinned/);

    // An already-broken subscription (matching no nodes) must not block unrelated node edits.
    await call("POST", "/ui/api/subscriptions", { name: "empty-us", rules: "default", nodes: { tags: ["us"] } });
    const jpList = (await (await call("GET", "/ui/api/nodes")).json()) as { nodes: { id: string; name: string }[] };
    const jpId = jpList.nodes.find((n) => n.name === "JP")!.id;
    expect((await call("PATCH", `/ui/api/nodes/${jpId}`, { enabled: false })).status).toBe(200);
  });

  it("rejects nodes calls without a valid JWT or missing ENCRYPTION_KEY", async () => {
    const { env, call } = setup();
    const unauth = await handle(new Request("https://sub.test/ui/api/nodes"), env, { fetchCerts, fetch, now: NOW });
    expect(unauth.status).toBe(403);
    const noKey = await call("GET", "/ui/api/nodes", undefined, { "x-portal": "1" }, { ...env, ENCRYPTION_KEY: undefined });
    expect(noKey.status).toBe(503);
  });
});

describe("portal explorer grouping", async () => {
  const { groupProxyFiles, ruleSetKind, buildProxyTreeNodes, buildGenericTreeNodes, buildRelativeTreeNodes } = await import("../portal/web/src/explorer.js");
  const file = (path: string, content = "") => ({ path, content, version: 1, updated_at: "t", updated_by: "u" });

  it("splits proxy files into routing, ruleSets, and templates while excluding legacy folders", () => {
    const groups = groupProxyFiles([
      file("subscriptions/phone.yaml"),
      file("rules/default.yaml"),
      file("rules/blacklist.yaml"),
      file("rule-sets/gfw.yaml", "type: remote\nbehavior: domain\n"),
      file("rule-sets/my-proxy.yaml", "type: local\ndomain_suffix:\n  - example.com\n"),
      file("lists/legacy.yaml", "domain_suffix:\n  - old.example\n"),
      file("config/groups.yaml"),
      file("base/mihomo.yaml"),
    ]);
    expect(groups.routing.map((f) => f.path)).toEqual(["rules/blacklist.yaml", "rules/default.yaml"]);
    expect(groups.ruleSets.map((f) => f.path)).toEqual(["rule-sets/gfw.yaml", "rule-sets/my-proxy.yaml"]);
    expect(groups.templates.map((f) => f.path)).toEqual(["base/mihomo.yaml"]);
  });

  it("classifies local and remote rule-set tags", () => {
    expect(ruleSetKind("rule-sets/a.yaml", "type: remote\n")).toBe("remote");
    expect(ruleSetKind("rule-sets/b.yaml", "type: local\n")).toBe("local");
    expect(ruleSetKind("rule-sets/c.yaml", "behavior: domain\nmihomo: https://x\n")).toBe("remote");
    expect(ruleSetKind("rule-sets/d.yaml", "domain_suffix:\n  - a.com\n")).toBe("local");
    expect(ruleSetKind("rule-sets/e.yaml", "behavior: domain\npayload:\n  - '+.a.com'\n")).toBe("local");
    expect(ruleSetKind("rule-sets/f.yaml", '{"version":3,"rules":[{"domain":["a.com"]}]}')).toBe("local");
    expect(ruleSetKind("rule-sets/sb.json", '{"version":3,"rules":[{"domain_suffix":["a.com"]}]}')).toBe("local");
    expect(ruleSetKind("rules/default.yaml", "")).toBeUndefined();
  });

  it("builds nested folder hierarchies for rule sets, generic, and relative trees", () => {
    const proxyNodes = buildProxyTreeNodes([
      file("rules/default.yaml"),
      file("rules/work/office.yaml"),
      file("rule-sets/sb.json", '{"version":3,"rules":[{"domain_suffix":["a.com"]}]}'),
      file("rule-sets/gfw.yaml", "type: remote\nbehavior: domain\n"),
      file("rule-sets/cn/direct.yaml", "type: local\ndomain_suffix:\n  - cn\n"),
      file("base/mihomo.yaml", "port: 7890\n"),
      file("base/singbox.json", "{}"),
    ]);
    // Routing lives inside Subscriptions and templates live in Client Defaults: explorer only shows RULE SETS
    expect(proxyNodes.map((n) => n.key)).toEqual(["sec:ruleSets"]);

    // RULE SETS: folders first (cn/direct.yaml), then root files
    expect(proxyNodes[0]!.children!.map((c) => c.label)).toEqual(["cn", "gfw.yaml", "sb.json"]);
    expect(proxyNodes[0]!.children![0]!.data).toEqual({ kind: "folder", dir: "rule-sets/cn/" });
    expect(
      proxyNodes[0]!.children![0]!.children!.map((c) => [c.key, c.label, (c.data as { tag?: string }).tag]),
    ).toEqual([["rule-sets/cn/direct.yaml", "direct.yaml", "local"]]);
    expect(
      proxyNodes[0]!.children!.slice(1).map((c) => [c.key, c.label, (c.data as { tag?: string }).tag]),
    ).toEqual([
      ["rule-sets/gfw.yaml", "gfw.yaml", "remote"],
      ["rule-sets/sb.json", "sb.json", "local"],
    ]);

    const genericNodes = buildGenericTreeNodes(new Map([
      ["a/b/c.txt", file("a/b/c.txt")],
      ["root.txt", file("root.txt")],
    ]));
    expect(genericNodes.map((n) => n.label)).toEqual(["a", "root.txt"]);
    expect(genericNodes[0]!.children![0]!.children![0]!.key).toBe("a/b/c.txt");

    const relNodes = buildRelativeTreeNodes([
      { file: file("common/.config/starship.toml"), rel: ".config/starship.toml", prefix: "common/", tag: "common", inherited: true },
      { file: file("common/.zshrc"), rel: ".zshrc", prefix: "common/" },
    ], "inherited:");
    expect(relNodes.map((n) => n.label)).toEqual([".config", ".zshrc"]);
    expect(relNodes[0]!.children![0]!.key).toBe("common/.config/starship.toml");
  });

  it("includes virtual empty folders in rule sets and validates folder creation / drag-drop moves", async () => {
    const { buildProxyTreeNodes, validateFolderName, canMoveFileToDir } = await import("../portal/web/src/explorer.js");
    const file = (path: string, content = "") => ({
      path,
      content,
      version: 1,
      updated_at: "2026-01-01T00:00:00Z",
      updated_by: "a@b.com",
    });

    const nodes = buildProxyTreeNodes(
      [file("rules/default.yaml"), file("rule-sets/gfw.yaml", "type: remote\n"), file("base/mihomo.yaml")],
      ["rules/work", "rule-sets/cn/apps", "custom-tpl"],
    );
    expect(nodes.map((n) => n.key)).toEqual(["sec:ruleSets"]);
    expect(nodes[0]!.children!.map((c) => [c.label, c.data.kind])).toEqual([
      ["cn", "folder"],
      ["gfw.yaml", "file"],
    ]);
    expect(nodes[0]!.children![0]!.children!.map((c) => c.label)).toEqual(["apps"]);

    // Folder name validation (uppercase & common characters allowed; traversal / commas / reserved roots rejected)
    expect(validateFolderName("work", "routing")).toBeUndefined();
    expect(validateFolderName("cn/apps", "ruleSets")).toBeUndefined();
    expect(validateFolderName("Work", "routing")).toBeUndefined();
    expect(validateFolderName("Loyalsoldier_Rules", "ruleSets")).toBeUndefined();
    expect(validateFolderName("a,b", "ruleSets")).toBeTruthy();
    expect(validateFolderName("../evil", "templates")).toBeTruthy();
    expect(validateFolderName("a/b/c/d/e/f", "ruleSets")).toBeTruthy();
    expect(validateFolderName("Custom_Folder", "templates")).toBeUndefined();
    for (const reserved of ["rules", "rule-sets", "lists", "subscriptions", "config"]) {
      expect(validateFolderName(reserved, "templates")).toBeTruthy();
      expect(validateFolderName(`${reserved}/sub`, "templates")).toBeTruthy();
    }

    // Drag-and-drop move guards
    expect(canMoveFileToDir("proxy", "rule-sets/gfw.yaml", "rule-sets/cn/")).toBe(true);
    expect(canMoveFileToDir("proxy", "rule-sets/cn/gfw.yaml", "rule-sets/")).toBe(true);
    expect(canMoveFileToDir("proxy", "rule-sets/gfw.yaml", "rule-sets/")).toBe(false); // no-op
    expect(canMoveFileToDir("proxy", "rule-sets/gfw.yaml", "rules/work/")).toBe(false); // cross-section
    expect(canMoveFileToDir("proxy", "lists/legacy.yaml", "")).toBe(false); // legacy list cannot drop to TEMPLATES
    expect(canMoveFileToDir("proxy", "rules/default.yaml", "rules/work/")).toBe(true);
    expect(canMoveFileToDir("proxy", "base/mihomo.yaml", "custom-tpl/")).toBe(true);
    expect(canMoveFileToDir("proxy", "base/mihomo.yaml", "rules/")).toBe(false);
    expect(canMoveFileToDir("proxy", "base/mihomo.yaml", "subscriptions/")).toBe(false);
    expect(canMoveFileToDir("proxy", "base/mihomo.yaml", "lists/")).toBe(false);
    expect(canMoveFileToDir("proxy", "base/mihomo.yaml", "config/")).toBe(false);
  });

  it("supports nested subfolders in rule-sets/ paths and rejects traversal", async () => {
    const { parseRuleSetPath, collectRuleSets, parseRuleSetFile } = await import("../src/lists.js");
    const { subscriptionSchema } = await import("../src/subscriptions.js");
    const { rulesFileSchema } = await import("../src/schema.js");

    expect(parseRuleSetPath("rule-sets/cn/direct.yaml")).toEqual({ name: "cn/direct", ext: "yaml" });
    expect(parseRuleSetPath("rule-sets/cn/sub/apps.json")).toEqual({ name: "cn/sub/apps", ext: "json" });
    expect(parseRuleSetPath("rule-sets/../evil.yaml")).toBeNull();
    expect(parseRuleSetPath("rule-sets/cn//direct.yaml")).toBeNull();
    const collected = collectRuleSets([["rule-sets/cn/direct.yaml", "type: local\ndomain_suffix:\n  - example.cn\n"]]);
    expect(Object.keys(collected)).toEqual(["cn/direct"]);
    const parsed = parseRuleSetFile("cn/direct", collected["cn/direct"]!.content);
    expect(parsed.kind).toBe("local");

    // Subscriptions accept nested routing profiles and reject traversal
    expect(subscriptionSchema.safeParse({ rules: "work/office" }).success).toBe(true);
    expect(subscriptionSchema.safeParse({ rules: "../evil" }).success).toBe(false);
    expect(subscriptionSchema.safeParse({ rules: "work//office" }).success).toBe(false);

    // Inline list rule_sets accept nested rule-sets/<folder>/<name>
    expect(
      rulesFileSchema.safeParse({
        final: "DIRECT",
        groups: [{ name: "Proxy", type: "select", members: ["DIRECT"] }],
        rule_sets: { cn: { list: "cn/direct" } },
        rules: [{ rule_set: ["cn"], target: "DIRECT" }],
      }).success,
    ).toBe(true);
  });

  it("renders nested rules/<folder>/<name> referencing nested rule-sets/<folder>/<name> via CLI", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { execFileSync } = await import("node:child_process");

    const tmp = mkdtempSync(join(tmpdir(), "sub-worker-nested-"));
    try {
      mkdirSync(join(tmp, "rules/work"), { recursive: true });
      mkdirSync(join(tmp, "rule-sets/cn"), { recursive: true });
      mkdirSync(join(tmp, "base"), { recursive: true });
      writeFileSync(join(tmp, "base/mihomo.yaml"), "port: 7890\n");
      writeFileSync(join(tmp, "base/singbox.json"), '{"outbounds":[]}\n');
      writeFileSync(join(tmp, "rule-sets/cn/direct.yaml"), "type: local\ndomain_suffix:\n  - example.cn\n");
      writeFileSync(
        join(tmp, "rules/work/office.yaml"),
        "final: DIRECT\ngroups:\n  - name: Proxy\n    type: select\n    members: [DIRECT]\nrules:\n  - { rule_set: [cn/direct], target: DIRECT }\n",
      );
      const outDir = join(tmp, "out");
      execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", "check", "--rules", "work/office", "--out", outDir], {
        env: { ...process.env, CONFIG_ROOT: tmp },
        stdio: "pipe",
      });
      expect(readFileSync(join(outDir, "work/office/mihomo.yaml"), "utf8")).toContain("RULE-SET,cn/direct,DIRECT");
      expect(readFileSync(join(outDir, "work/office/singbox.json"), "utf8")).toContain('"cn/direct"');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("node-form payload builder", () => {
  it("produces strict nodeSchema-valid payloads for all supported protocols", () => {
    const cases = [
      {
        ...emptyNodeForm("ss"),
        name: "ss-hk",
        server: "1.2.3.4",
        port: "8388",
        method: "2022-blake3-aes-128-gcm",
        password: "secret",
        udp: false,
      },
      {
        ...emptyNodeForm("trojan"),
        name: "tr-jp",
        server: "tr.example.com",
        port: "443",
        password: "pw",
        sni: "tr.example.com",
        alpn: "h2, http/1.1",
        fingerprint: "chrome",
        transport: "ws" as const,
        wsPath: "/ws",
        wsHost: "cdn.example.com",
      },
      {
        ...emptyNodeForm("vless"),
        name: "vl-reality",
        server: "vl.example.com",
        port: "443",
        uuid: "11111111-1111-1111-1111-111111111111",
        flow: "xtls-rprx-vision",
        security: "reality" as const,
        sni: "www.microsoft.com",
        fingerprint: "chrome",
        publicKey: "pubkey123",
        shortId: "abcd",
      },
      {
        ...emptyNodeForm("vmess"),
        name: "vm-grpc",
        server: "vm.example.com",
        port: "443",
        uuid: "22222222-2222-2222-2222-222222222222",
        vmessCipher: "auto",
        security: "tls" as const,
        sni: "vm.example.com",
        transport: "grpc" as const,
        grpcService: "gun",
      },
      {
        ...emptyNodeForm("hysteria2"),
        name: "hy2-us",
        server: "hy2.example.com",
        port: "443",
        password: "hy2pw",
        obfs: true,
        obfsPassword: "obfspw",
        up: "100",
        down: "500",
        sni: "hy2.example.com",
        insecure: true,
      },
      {
        ...emptyNodeForm("tuic"),
        name: "tuic-sg",
        server: "tuic.example.com",
        port: "443",
        uuid: "33333333-3333-3333-3333-333333333333",
        password: "tuicpw",
        congestion: "bbr",
        sni: "tuic.example.com",
        alpn: "h3",
      },
    ];

    for (const form of cases) {
      const payload = toNode(form);
      const parsed = nodeSchema.safeParse(payload);
      expect(parsed.success, `${form.type}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`).toBe(true);
    }
  });

  it("hydrates nested tls, transport, reality, and hysteria2 obfs in fromNode", () => {
    const hy2 = fromNode({
      type: "hysteria2",
      name: "hy2-1",
      server: "hy2.example.com",
      port: 443,
      obfs: { type: "salamander" },
      up_mbps: 50,
      down_mbps: 200,
      tls: { sni: "sni.example.com", insecure: true, alpn: ["h3"], fingerprint: "safari" },
    });
    expect(hy2.obfs).toBe(true);
    expect(hy2.sni).toBe("sni.example.com");
    expect(hy2.insecure).toBe(true);
    expect(hy2.alpn).toBe("h3");
    expect(hy2.fingerprint).toBe("safari");
    expect(hy2.up).toBe("50");
    expect(hy2.down).toBe("200");

    const vless = fromNode({
      type: "vless",
      name: "vl-1",
      server: "vl.example.com",
      port: 443,
      flow: "xtls-rprx-vision",
      tls: { sni: "www.apple.com", fingerprint: "chrome" },
      reality: { public_key: "pk", short_id: "01" },
      transport: { type: "grpc", service_name: "svc" },
    });
    expect(vless.security).toBe("reality");
    expect(vless.publicKey).toBe("pk");
    expect(vless.shortId).toBe("01");
    expect(vless.transport).toBe("grpc");
    expect(vless.grpcService).toBe("svc");
  });
});

describe("portal Monaco language & schema mapping", () => {
  it("normalizes chezmoi dot_ prefixes while keeping .tmpl files out of strict validators", async () => {
    const { isTemplatePath, normalizeSchemaPath, languageIdFor, modelUriFor } = await import(
      "../portal/web/src/languages.js"
    );

    expect(isTemplatePath("common/dot_claude/settings.json.tmpl")).toBe(true);
    expect(isTemplatePath("common/dot_claude/settings.json")).toBe(false);

    expect(normalizeSchemaPath("common/dot_claude/settings.json.tmpl")).toBe("common/.claude/settings.json.tmpl");
    expect(normalizeSchemaPath("macos/dot_config/zed/settings.json")).toBe("macos/.config/zed/settings.json");
    expect(normalizeSchemaPath("common/dot_zshrc")).toBe("common/.zshrc");
    expect(normalizeSchemaPath("/rules/default.yaml")).toBe("rules/default.yaml");

    expect(languageIdFor("rules/default.yaml")).toBe("yaml");
    expect(languageIdFor("base/singbox.json")).toBe("json");
    expect(languageIdFor("common/dot_claude/settings.json")).toBe("json");
    // Validating languages wrapped in chezmoi .tmpl switch to non-validating gotemplate highlighting.
    expect(languageIdFor("common/dot_claude/settings.json.tmpl")).toBe("gotemplate");
    expect(languageIdFor("common/config.yaml.tmpl")).toBe("gotemplate");
    // Non-validating languages keep their underlying Monarch highlighting in .tmpl files.
    expect(languageIdFor("common/dot_config/starship.toml.tmpl")).toBe("toml");
    expect(languageIdFor("common/dot_zshrc.tmpl")).toBe("shell");
    expect(languageIdFor("common/dot_zshrc")).toBe("shell");
    expect(languageIdFor("common/dot_config/nvim/init.lua")).toBe("lua");
    expect(languageIdFor("windows/Microsoft.PowerShell_profile.ps1")).toBe("powershell");
    expect(languageIdFor("notes.unknown")).toBe("plaintext");

    expect(modelUriFor("common/dot_claude/settings.json", "edit-1")).toBe(
      "inmemory://portal/edit-1/common/.claude/settings.json",
    );
    expect(modelUriFor("common/dot_claude/settings.json.tmpl", "edit-2")).toBe(
      "inmemory://portal/edit-2/common/.claude/settings.json.tmpl",
    );
  });

  it("matches proxy and dotfile paths to the intended built-in schemas without overlap", async () => {
    const { JSON_SCHEMAS, YAML_SCHEMAS, schemaForPath } = await import("../portal/web/src/schemas.js");

    // Proxy YAML & JSON
    expect(schemaForPath("rules/default.yaml")?.uri).toBe("https://sub-worker.local/schemas/rules-profile.json");
    expect(schemaForPath("rules/work/cn.yaml")?.uri).toBe("https://sub-worker.local/schemas/rules-profile.json");
    expect(schemaForPath("rule-sets/gfw.yaml")?.uri).toBe("https://sub-worker.local/schemas/rule-set-yaml.json");
    expect(schemaForPath("rule-sets/mihomo.yaml")?.uri).toBe("https://sub-worker.local/schemas/rule-set-yaml.json");
    expect(schemaForPath("rule-sets/singbox.json")?.uri).toBe("https://sub-worker.local/schemas/rule-set-json.json");
    expect(schemaForPath("lists/my-direct.yaml")?.uri).toBe("https://sub-worker.local/schemas/legacy-list.json");
    expect(schemaForPath("nodes.yaml")?.uri).toBe("https://sub-worker.local/schemas/nodes.json");
    expect(schemaForPath("base/mihomo.yaml")?.uri).toBe("https://sub-worker.local/schemas/mihomo-config.json");
    expect(schemaForPath("base/singbox.json")?.uri).toBe("https://sub-worker.local/schemas/singbox-config.json");

    // Dotfiles JSON & YAML (chezmoi dot_ matches, .tmpl skips schema validation)
    expect(schemaForPath("common/dot_claude/settings.json")?.uri).toBe(
      "https://sub-worker.local/schemas/claude-settings.json",
    );
    expect(schemaForPath("common/dot_claude/settings.json.tmpl")).toBeUndefined();
    expect(schemaForPath("macos/dot_config/Code/User/settings.json")?.uri).toBe(
      "https://sub-worker.local/schemas/vscode-settings.json",
    );
    expect(schemaForPath("common/dot_config/zed/settings.json")?.uri).toBe(
      "https://sub-worker.local/schemas/zed-settings.json",
    );
    expect(schemaForPath("common/tsconfig.json")?.uri).toBe("https://sub-worker.local/schemas/tsconfig.json");
    expect(schemaForPath("common/package.json")?.uri).toBe("https://sub-worker.local/schemas/package.json");
    expect(schemaForPath("common/dot_prettierrc.yaml")?.uri).toBe("https://sub-worker.local/schemas/prettier-yaml.json");
    expect(schemaForPath("common/docker-compose.yml")?.uri).toBe("https://sub-worker.local/schemas/docker-compose.json");
    expect(schemaForPath("common/.github/workflows/ci.yml")?.uri).toBe(
      "https://sub-worker.local/schemas/github-workflow.json",
    );
    expect(schemaForPath("common/dot_zshrc")).toBeUndefined();

    // Rule-set schemas accept all backend-supported shapes (local, remote, Clash payload+behavior/type, sing-box rules+type, plain text).
    const yamlRuleSet = YAML_SCHEMAS.find((s) => s.uri === "https://sub-worker.local/schemas/rule-set-yaml.json");
    const yamlBranches = (yamlRuleSet?.schema.oneOf ?? []) as Array<Record<string, unknown>>;
    expect(yamlBranches.some((b) => b.type === "string")).toBe(true);
    const payloadBranch = yamlBranches.find(
      (b) => Array.isArray(b.required) && (b.required as string[]).includes("payload"),
    );
    expect(Object.keys((payloadBranch?.properties as Record<string, unknown>) ?? {})).toEqual(
      expect.arrayContaining(["type", "behavior", "payload"]),
    );
    const singboxBranch = yamlBranches.find(
      (b) => Array.isArray(b.required) && (b.required as string[]).includes("rules"),
    );
    expect(Object.keys((singboxBranch?.properties as Record<string, unknown>) ?? {})).toEqual(
      expect.arrayContaining(["type", "version", "rules"]),
    );

    const legacyList = YAML_SCHEMAS.find((s) => s.uri === "https://sub-worker.local/schemas/legacy-list.json");
    const legacyBranches = (legacyList?.schema.oneOf ?? []) as Array<Record<string, unknown>>;
    expect(legacyBranches.some((b) => b.type === "string")).toBe(true);
    expect(
      legacyBranches.some((b) => Array.isArray(b.required) && (b.required as string[]).includes("payload")),
    ).toBe(true);
    expect(
      legacyBranches.some((b) => Array.isArray(b.required) && (b.required as string[]).includes("rules")),
    ).toBe(true);

    const jsonRuleSet = JSON_SCHEMAS.find((s) => s.uri === "https://sub-worker.local/schemas/rule-set-json.json");
    const jsonBranches = (jsonRuleSet?.schema.oneOf ?? []) as Array<Record<string, unknown>>;
    const jsonSingbox = jsonBranches.find(
      (b) => Array.isArray(b.required) && (b.required as string[]).includes("rules"),
    );
    expect(Object.keys((jsonSingbox?.properties as Record<string, unknown>) ?? {})).toEqual(
      expect.arrayContaining(["type", "version", "rules"]),
    );

    // Every registered schema has a unique URI and at least one fileMatch pattern.
    const all = [...YAML_SCHEMAS, ...JSON_SCHEMAS];
    const uris = new Set(all.map((s) => s.uri));
    expect(uris.size).toBe(all.length);
    for (const entry of all) {
      expect(entry.fileMatch.length).toBeGreaterThan(0);
      expect(typeof entry.schema).toBe("object");
    }
  });
});

describe("remote rule-set preview API & helpers", () => {
  it("extracts remote sources, flags .srs/.mrs as unsupported, and picks previewable defaults", async () => {
    const { extractRemoteSources, pickDefaultRemoteTarget, previewLanguageForUrl, formatBytes } = await import(
      "../portal/web/src/remote-preview.js"
    );

    expect(extractRemoteSources("rules/default.yaml", "final: DIRECT\n")).toBeNull();
    expect(extractRemoteSources("rule-sets/my.yaml", "type: local\ndomain_suffix:\n  - example.com\n")).toBeNull();

    const bothBinary = extractRemoteSources(
      "rule-sets/gfw.yaml",
      [
        "type: remote",
        "behavior: domain",
        "mihomo: https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/gfw.mrs",
        "singbox: https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs",
      ].join("\n"),
    );
    expect(bothBinary).toHaveLength(2);
    expect(bothBinary![0]!.unsupportedReason).toMatch(/\.mrs/);
    expect(bothBinary![1]!.unsupportedReason).toMatch(/\.srs/);
    expect(pickDefaultRemoteTarget(bothBinary!)).toBe("mihomo");

    const mixed = extractRemoteSources(
      "rule-sets/mixed.yaml",
      [
        "type: remote",
        "behavior: domain",
        "mihomo: https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/gfw.mrs",
        "singbox: https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-gfw.json",
      ].join("\n"),
    );
    expect(pickDefaultRemoteTarget(mixed!)).toBe("singbox");
    expect(mixed![1]!.unsupportedReason).toBeUndefined();
    expect(mixed![1]!.language).toBe("json");

    expect(previewLanguageForUrl("https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt")).toBe("yaml");
    expect(previewLanguageForUrl("https://example.com/rules.yaml")).toBe("yaml");
    expect(previewLanguageForUrl("https://example.com/rules.list")).toBe("plaintext");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.00 MB");
  });

  it("handles POST /ui/api/remote-preview with caching, force refresh, binary rejection, SSRF guard, and truncation", async () => {
    const { MAX_PREVIEW_BYTES } = await import("../portal/worker/remote-preview.js");
    const db = memoryD1();
    const env: Env = {
      ASSETS: { fetch: async () => new Response("ok") } as unknown as Fetcher,
      DB: db,
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      ALLOWED_EMAILS: "me@example.com",
      SPACES: JSON.stringify([{ name: "proxy", paths: [""], validate: "proxy" }]),
    };
    const jwt = await sign(claims());
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });
      if (url.endsWith("/ok.yaml")) {
        return new Response("payload:\n  - '+.example.com'\n", {
          status: 200,
          headers: { "content-type": "text/yaml; charset=utf-8" },
        });
      }
      if (url.endsWith("/binary.txt")) {
        return new Response(new Uint8Array([0x53, 0x52, 0x53, 0x00, 0x01, 0x02]), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      if (url.endsWith("/huge.list")) {
        const line = "DOMAIN-SUFFIX,example.com\n";
        const repeated = line.repeat(Math.ceil((MAX_PREVIEW_BYTES + 1024) / line.length));
        return new Response(repeated, { status: 200, headers: { "content-type": "text/plain" } });
      }
      return new Response("not found", { status: 404 });
    };

    const callPreview = (body: unknown, extraHeaders: Record<string, string> = { "x-portal": "1" }) =>
      handle(
        new Request("https://sub.example.com/ui/api/remote-preview", {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": jwt,
            "content-type": "application/json",
            ...extraHeaders,
          },
          body: JSON.stringify(body),
        }),
        env,
        { fetchCerts, fetch: mockFetch, now: NOW },
      );

    // Requires X-Portal header
    expect((await callPreview({ url: "https://example.com/ok.yaml" }, {})).status).toBe(403);

    // Normal load uses edge cache
    const r1 = await callPreview({ url: "https://example.com/ok.yaml" });
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as { content: string; truncated: boolean; bytes: number };
    expect(j1.content).toContain("+.example.com");
    expect(j1.truncated).toBe(false);
    expect(j1.bytes).toBeGreaterThan(0);
    expect((calls[0]!.init as { cf?: { cacheEverything?: boolean } })?.cf?.cacheEverything).toBe(true);

    // Force refresh bypasses cache
    const r2 = await callPreview({ url: "https://example.com/ok.yaml", force: true });
    expect(r2.status).toBe(200);
    expect((calls[1]!.init as { cf?: { cacheTtl?: number } })?.cf?.cacheTtl).toBe(0);
    expect((calls[1]!.init?.headers as Record<string, string>)?.["cache-control"]).toBe("no-cache");

    // Rejects .srs and .mrs without fetching upstream
    const beforeBinCalls = calls.length;
    expect((await callPreview({ url: "https://example.com/gfw.srs" })).status).toBe(415);
    expect((await callPreview({ url: "https://example.com/gfw.mrs" })).status).toBe(415);
    expect(calls.length).toBe(beforeBinCalls);

    // Rejects unsafe / private URLs
    expect((await callPreview({ url: "http://example.com/ok.yaml" })).status).toBe(400);
    expect((await callPreview({ url: "https://127.0.0.1/ok.yaml" })).status).toBe(400);
    expect((await callPreview({ url: "https://localhost/ok.yaml" })).status).toBe(400);

    // Rejects binary content even without .srs/.mrs extension
    expect((await callPreview({ url: "https://example.com/binary.txt" })).status).toBe(415);

    // Truncates oversized text files cleanly at newline boundary
    const rHuge = await callPreview({ url: "https://example.com/huge.list" });
    expect(rHuge.status).toBe(200);
    const jHuge = (await rHuge.json()) as { content: string; truncated: boolean; bytes: number };
    expect(jHuge.truncated).toBe(true);
    expect(jHuge.bytes).toBe(MAX_PREVIEW_BYTES);
    expect(jHuge.content.endsWith("\n")).toBe(true);

    // Upstream 404 returns 502
    expect((await callPreview({ url: "https://example.com/missing.list" })).status).toBe(502);
  });

  it("renames and deletes non-empty folders while protecting referenced rule sets and preserving history", async () => {
    const { FileStore } = await import("../portal/worker/store.js");
    const db = memoryD1();
    const store = new FileStore(db);
    const read = (f: string) => readFileSync(new URL(`../defaults/${f}`, import.meta.url), "utf8");
    await store.put("proxy", "rules/default.yaml", read("rules/default.yaml"), 0, "seed");
    await store.put("proxy", "base/mihomo.yaml", read("base/mihomo.yaml"), 0, "seed");
    await store.put("proxy", "base/singbox.json", read("base/singbox.json"), 0, "seed");
    for (const rs of ["private", "ads", "geosite-cn", "geoip-cn"]) {
      await store.put("proxy", `rule-sets/${rs}.yaml`, read(`rule-sets/${rs}.yaml`), 0, "seed");
    }
    await store.put("proxy", "rule-sets/custom/My_One.yaml", "type: local\ndomain_suffix:\n  - one.example\n", 0, "seed");
    await store.put("proxy", "rule-sets/custom/Sub/Two.json", JSON.stringify({ version: 3, rules: [{ domain_suffix: ["two.example"] }] }), 0, "seed");

    const env: Env = {
      ASSETS: { fetch: async () => new Response("ok") } as unknown as Fetcher,
      DB: db,
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      ALLOWED_EMAILS: "me@example.com",
      SPACES: JSON.stringify([{ name: "proxy", paths: [""], validate: "proxy" }]),
    };
    const jwt = await sign(claims());
    const post = (route: string, body: unknown) =>
      handle(
        new Request(`https://sub.example.com/ui/api${route}?space=proxy`, {
          method: "POST",
          headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", "x-portal": "1" },
          body: JSON.stringify(body),
        }),
        env,
        { fetchCerts, fetch: async () => new Response("ok"), now: NOW },
      );

    // Rename folder including uppercase destination
    const rRename = await post("/folders/rename", { fromDir: "rule-sets/custom/", toDir: "rule-sets/Custom_Renamed/" });
    expect(rRename.status).toBe(200);
    expect(await rRename.json()).toEqual({ ok: true, count: 2 });
    const afterRename = (await store.list("proxy")).map((f) => f.path);
    expect(afterRename).toContain("rule-sets/Custom_Renamed/My_One.yaml");
    expect(afterRename).toContain("rule-sets/Custom_Renamed/Sub/Two.json");
    expect(afterRename).not.toContain("rule-sets/custom/My_One.yaml");

    // Cannot move a folder into itself
    expect((await post("/folders/rename", { fromDir: "rule-sets/Custom_Renamed/", toDir: "rule-sets/Custom_Renamed/Inner/" })).status).toBe(400);

    // Deleting base/ folder succeeds (built-in client defaults serve as fallback)
    expect((await post("/folders/delete", { dir: "base/" })).status).toBe(200);

    // Cannot delete folder containing referenced rule-sets
    expect((await post("/folders/delete", { dir: "rule-sets/" })).status).toBe(422);

    // Deleting unreferenced folder succeeds and keeps history
    const rDel = await post("/folders/delete", { dir: "rule-sets/Custom_Renamed/" });
    expect(rDel.status).toBe(200);
    expect(await rDel.json()).toEqual({ ok: true, count: 2 });
    const afterDel = (await store.list("proxy")).map((f) => f.path);
    expect(afterDel).not.toContain("rule-sets/Custom_Renamed/My_One.yaml");
    const hist = await store.history("proxy", "rule-sets/Custom_Renamed/My_One.yaml");
    expect(hist[0]?.deleted).toBe(true);
  });

  it("ships all 13 built-in Loyalsoldier/clash-rules remote rule sets and seeds them idempotently", async () => {
    const { parseRuleSetFile, isSafeUpstreamUrl } = await import("../src/lists.js");
    const { insertIfMissingSql } = await import("../scripts/d1-sql.js");
    const expected = [
      ["direct", "domain"],
      ["proxy", "domain"],
      ["reject", "domain"],
      ["private", "domain"],
      ["apple", "domain"],
      ["icloud", "domain"],
      ["google", "domain"],
      ["gfw", "domain"],
      ["tld-not-cn", "domain"],
      ["telegramcidr", "ipcidr"],
      ["lancidr", "ipcidr"],
      ["cncidr", "ipcidr"],
      ["applications", "classical"],
    ] as const;

    for (const [name, behavior] of expected) {
      const content = readFileSync(new URL(`../defaults/rule-sets/loyalsoldier/${name}.yaml`, import.meta.url), "utf8");
      const parsed = parseRuleSetFile(`loyalsoldier/${name}`, content);
      expect(parsed.kind).toBe("remote");
      if (parsed.kind === "remote") {
        expect(parsed.behavior).toBe(behavior);
        expect(parsed.mihomo).toBe(`https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/${name}.txt`);
        expect(isSafeUpstreamUrl(parsed.mihomo!)).toBe(true);
      }
    }

    // insertIfMissingSql guards on file_versions so user-deleted defaults are never resurrected
    const sql = insertIfMissingSql("proxy", "rule-sets/loyalsoldier/direct.yaml", "type: remote\n", "2026-12-03T00:00:00Z", "seed");
    expect(sql).toContain("WHERE NOT EXISTS (SELECT 1 FROM file_versions");
  });

  it("parses, serializes, and describes remote rule-set configs for the modal editor", async () => {
    const {
      parseRemoteRuleSetConfig,
      serializeRemoteRuleSetConfig,
      describeRemoteFormat,
      isMirroredUpstreamUrl,
    } = await import("../portal/web/src/remote-preview.js");

    const yaml = serializeRemoteRuleSetConfig({
      behavior: "domain",
      mihomo: "https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt",
      singbox: "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs",
    });
    expect(yaml).toContain("type: remote");
    const parsed = parseRemoteRuleSetConfig("rule-sets/gfw.yaml", yaml);
    expect(parsed).toEqual({
      behavior: "domain",
      mihomo: "https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt",
      singbox: "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs",
    });

    // Serializing to a .json remote descriptor writes valid JSON instead of YAML
    const jsonOut = serializeRemoteRuleSetConfig(
      {
        behavior: "domain",
        mihomo: "https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt",
      },
      "rule-sets/gfw.json",
    );
    expect(JSON.parse(jsonOut)).toEqual({
      type: "remote",
      behavior: "domain",
      mihomo: "https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt",
    });
    expect(parseRemoteRuleSetConfig("rule-sets/gfw.json", jsonOut)).toEqual({
      behavior: "domain",
      mihomo: "https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt",
    });
    expect(parseRemoteRuleSetConfig("rule-sets/local.yaml", "type: local\ndomain: [a.com]\n")).toBeNull();
    expect(describeRemoteFormat("https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs")).toBe(
      "sing-box binary (.srs)",
    );
    expect(describeRemoteFormat("https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt")).toBe(
      "Clash YAML (.txt)",
    );
    expect(isMirroredUpstreamUrl("https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt")).toBe(true);
    expect(isMirroredUpstreamUrl("https://example.com/custom.list")).toBe(false);
  });
});

describe("visual routing editor & subscription rule summaries", () => {
  it("round-trips routing profiles losslessly and guards unsupported fields", async () => {
    const { parseRoutingDoc, serializeRoutingDoc, listAvailableRuleSets } = await import(
      "../portal/web/src/routing-editor.js"
    );

    const yaml = [
      "final: Proxy",
      "groups:",
      "  - name: Proxy",
      "    type: select",
      "    members: [Auto, DIRECT]",
      "    include: '.*'",
      "  - name: Auto",
      "    type: url-test",
      "    include: 'HK|JP'",
      "    exclude: 'test'",
      "    url: https://www.gstatic.com/generate_204",
      "    interval: 300",
      "rule_sets:",
      "  legacy-inline:",
      "    list: my-list",
      "rules:",
      "  - { rule_set: [loyalsoldier/proxy, legacy-inline], target: Proxy }",
      "  - { domain_suffix: [example.com], target: DIRECT }",
      "  - { ip_cidr: [10.0.0.0/8], target: DIRECT }",
      "",
    ].join("\n");

    const parsed = parseRoutingDoc(yaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.doc.final).toBe("Proxy");
    expect(parsed.doc.groups).toHaveLength(2);
    expect(parsed.doc.groups[1]?.exclude).toBe("test");
    expect(parsed.doc.groups[1]?.interval).toBe(300);
    expect(parsed.doc.inlineRuleSets).toEqual({ "legacy-inline": { list: "my-list" } });
    expect(parsed.doc.rules).toHaveLength(3);

    const out = serializeRoutingDoc(parsed.doc);
    const reparsed = parseRoutingDoc(out);
    expect(reparsed).toEqual(parsed);

    // applyRoutingDoc preserves comments and formatting of defaults/rules/default.yaml
    const { readFileSync } = await import("node:fs");
    const { applyRoutingDoc } = await import("../portal/web/src/routing-editor.js");
    const defaultYaml = readFileSync("defaults/rules/default.yaml", "utf8");
    const parsedDefault = parseRoutingDoc(defaultYaml);
    expect(parsedDefault.ok).toBe(true);
    if (!parsedDefault.ok) return;
    const updatedYaml = applyRoutingDoc(defaultYaml, { ...parsedDefault.doc, final: "DIRECT" });
    expect(updatedYaml).toContain('base/singbox.json refers to the group "Proxy"');
    expect(updatedYaml).toContain("# every node, after the explicit members");
    const reparsedUpdated = parseRoutingDoc(updatedYaml);
    expect(reparsedUpdated.ok).toBe(true);
    if (reparsedUpdated.ok) {
      expect(reparsedUpdated.doc.final).toBe("DIRECT");
      expect(reparsedUpdated.doc.groups).toEqual(parsedDefault.doc.groups);
      expect(reparsedUpdated.doc.rules).toEqual(parsedDefault.doc.rules);
    }

    // Renaming a group and editing a rule in place also preserve comments
    const editedDoc = {
      ...parsedDefault.doc,
      groups: parsedDefault.doc.groups.map((g) => (g.name === "Proxy" ? { ...g, name: "Main" } : g)),
      rules: parsedDefault.doc.rules.map((r, i) =>
        i === 2 ? { ...r, values: [...r.values, "example.ai"] } : r,
      ),
      final: "Main",
    };
    const editedYaml = applyRoutingDoc(defaultYaml, editedDoc);
    expect(editedYaml).toContain("# every node, after the explicit members");
    const reparsedEdited = parseRoutingDoc(editedYaml);
    expect(reparsedEdited.ok).toBe(true);
    if (reparsedEdited.ok) {
      expect(reparsedEdited.doc.groups[0]?.name).toBe("Main");
      expect(reparsedEdited.doc.rules[2]?.values).toContain("example.ai");
      expect(reparsedEdited.doc.final).toBe("Main");
    }

    // Unknown top-level key refuses visual editing so raw YAML is never dropped
    const unsupported = parseRoutingDoc("final: DIRECT\ncustom_ext: 1\n");
    expect(unsupported.ok).toBe(false);

    // listAvailableRuleSets prefers rule-sets/ over legacy lists/
    const avail = listAvailableRuleSets([
      { path: "lists/my-direct.yaml", content: "domain_suffix: [a.cn]\n" },
      { path: "rule-sets/my-direct.yaml", content: "type: local\ndomain_suffix: [b.cn]\n" },
      { path: "rule-sets/loyalsoldier/proxy.yaml", content: "type: remote\nbehavior: domain\nmihomo: https://example.com/p.txt\n" },
    ]);
    expect(avail).toEqual([
      { name: "loyalsoldier/proxy", kind: "remote", path: "rule-sets/loyalsoldier/proxy.yaml" },
      { name: "my-direct", kind: "local", path: "rule-sets/my-direct.yaml" },
    ]);
  });

  it("returns ruleSummaries (groups, rule-set kinds, missing refs) from GET /ui/api/subscriptions", async () => {
    const { FileStore } = await import("../portal/worker/store.js");
    const db = memoryD1();
    const store = new FileStore(db);
    await store.put("proxy", "rule-sets/local-one.yaml", "type: local\ndomain_suffix:\n  - a.com\n", 0, "seed");
    await store.put(
      "proxy",
      "rule-sets/remote-one.yaml",
      "type: remote\nbehavior: domain\nmihomo: https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt\n",
      0,
      "seed",
    );
    await store.put(
      "proxy",
      "rules/default.yaml",
      [
        "final: Proxy",
        "groups:",
        "  - name: Proxy",
        "    type: select",
        "    members: [DIRECT]",
        "rules:",
        "  - { rule_set: [local-one, remote-one, missing-one], target: Proxy }",
        "",
      ].join("\n"),
      0,
      "seed",
    );
    await store.put("proxy", "rules/broken.yaml", "groups: not-an-array\n", 0, "seed");

    const env: Env = {
      ASSETS: { fetch: async () => new Response("ok") } as unknown as Fetcher,
      DB: db,
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      ALLOWED_EMAILS: "me@example.com",
      SPACES: JSON.stringify([{ name: "proxy", paths: [""], validate: "proxy" }]),
    };
    const jwt = await sign(claims());
    const res = await handle(
      new Request("https://sub.example.com/ui/api/subscriptions", {
        headers: { "cf-access-jwt-assertion": jwt, "x-portal": "1" },
      }),
      env,
      { fetchCerts, fetch: globalThis.fetch, now: NOW },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      rules: string[];
      ruleSummaries: Array<{
        name: string;
        groups: Array<{ name: string; type: string }>;
        ruleSets: Array<{ name: string; kind: string }>;
        ruleCount: number;
        final?: string;
        error?: string;
      }>;
    };
    expect(body.rules).toEqual(["broken", "default"]);
    const def = body.ruleSummaries.find((s) => s.name === "default");
    expect(def).toEqual({
      name: "default",
      groups: [{ name: "Proxy", type: "select" }],
      ruleSets: [
        { name: "local-one", kind: "local" },
        { name: "remote-one", kind: "remote" },
        { name: "missing-one", kind: "missing" },
      ],
      ruleCount: 1,
      final: "Proxy",
    });
    const broken = body.ruleSummaries.find((s) => s.name === "broken");
    expect(broken?.error).toBeTruthy();
  });

  it("supports inline subscription routing, rule-set protection, and /ui/api/client-defaults", async () => {
    const { FileStore } = await import("../portal/worker/store.js");
    const db = memoryD1();
    const store = new FileStore(db);
    const encKey = Buffer.alloc(32, 9).toString("base64");
    await store.put("proxy", "rule-sets/custom-inline.yaml", "type: local\ndomain_suffix:\n  - inline.test\n", 0, "seed");

    const env: Env = {
      ASSETS: { fetch: async () => new Response("ok") } as unknown as Fetcher,
      DB: db,
      ENCRYPTION_KEY: encKey,
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      ALLOWED_EMAILS: "me@example.com",
      SPACES: JSON.stringify([{ name: "proxy", paths: [""], validate: "proxy" }]),
    };
    const jwt = await sign(claims());
    const req = (path: string, method = "GET", body?: unknown) =>
      handle(
        new Request(`https://sub.example.com${path}`, {
          method,
          headers: {
            "cf-access-jwt-assertion": jwt,
            "x-portal": "1",
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        env,
        { fetchCerts, fetch: globalThis.fetch, now: NOW },
      );

    const nodeRes = await req("/ui/api/nodes", "POST", {
      link: "trojan://pw@jp.example:443#jp-1",
      tags: ["jp"],
    });
    expect(nodeRes.status).toBe(200);

    // Create subscription with inline routingYaml (no rules/*.yaml or base/* needed)
    const routingYaml = [
      "groups:",
      "  - name: Main",
      "    type: select",
      "    include: \".*\"",
      "rules:",
      "  - { rule_set: [custom-inline], target: Main }",
      "final: DIRECT",
      "",
    ].join("\n");
    const createRes = await req("/ui/api/subscriptions", "POST", {
      name: "inline-sub",
      routingYaml,
    });
    expect(createRes.status).toBe(201);

    // Listing subscriptions exposes routingYaml, routingSource: "inline", routingSummary, and ruleSets
    const listRes = await req("/ui/api/subscriptions");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      subscriptions: Array<{
        name: string;
        routingSource: string;
        routingYaml: string;
        routingSummary?: { groups: Array<{ name: string }>; ruleSets: Array<{ name: string; kind: string }> };
      }>;
      ruleSets: Array<{ name: string; kind: string }>;
    };
    expect(listBody.ruleSets).toEqual([{ name: "custom-inline", kind: "local", path: "rule-sets/custom-inline.yaml" }]);
    const sub = listBody.subscriptions.find((s) => s.name === "inline-sub");
    expect(sub?.routingSource).toBe("inline");
    expect(sub?.routingYaml).toBe(routingYaml);
    expect(sub?.routingSummary?.groups.map((g) => g.name)).toEqual(["Main"]);
    expect(sub?.routingSummary?.ruleSets).toEqual([{ name: "custom-inline", kind: "local" }]);

    // Preview renders using built-in defaults and aligns sing-box DNS detour to "Main"
    const prevRes = await req("/ui/api/subscriptions/inline-sub/preview?format=singbox");
    expect(prevRes.status).toBe(200);
    const prevJson = (await prevRes.json()) as { content: string };
    const prevSb = JSON.parse(prevJson.content) as { dns: { servers: Array<{ tag: string; detour?: string }> } };
    expect(prevSb.dns.servers.find((s) => s.tag === "remote")?.detour).toBe("Main");

    // Deleting a rule-set referenced by an inline subscription is blocked (422)
    const delRuleSet = await req("/ui/api/files?space=proxy&path=rule-sets/custom-inline.yaml", "DELETE", {
      baseVersion: 1,
    });
    expect(delRuleSet.status).toBe(422);

    // Unreferenced hidden legacy rules/default.yaml must NOT block renaming or deleting its rule-sets
    await req("/ui/api/files?space=proxy&path=rule-sets/orphan-rs.yaml", "PUT", {
      content: "domain_suffix:\n  - orphan.test\n",
      baseVersion: 0,
    });
    await req("/ui/api/files?space=proxy&path=rules/default.yaml", "PUT", {
      content: "groups:\n  - name: Proxy\n    type: select\n    all_nodes: true\nrules:\n  - rule_set: [orphan-rs]\n    target: Proxy\nfinal: DIRECT\n",
      baseVersion: 0,
    });
    const renameOrphan = await req("/ui/api/files/rename?space=proxy", "POST", {
      from: "rule-sets/orphan-rs.yaml",
      to: "rule-sets/orphan-renamed.yaml",
      baseVersion: 1,
    });
    expect(renameOrphan.status).toBe(200);
    const renamedVer = ((await renameOrphan.json()) as { version: number }).version;
    const delOrphan = await req("/ui/api/files?space=proxy&path=rule-sets/orphan-renamed.yaml", "DELETE", {
      baseVersion: renamedVer,
    });
    expect(delOrphan.status).toBe(200);

    // PUT without routingYaml preserves existing inline routing_yaml
    const putNodesOnly = await req("/ui/api/subscriptions/inline-sub", "PUT", {
      nodes: { names: ["jp-1"] },
      baseVersion: 1,
    });
    expect(putNodesOnly.status).toBe(200);
    const afterPut = (await (await req("/ui/api/subscriptions")).json()) as {
      subscriptions: Array<{ name: string; routingSource: string; routingYaml: string }>;
    };
    const subAfterPut = afterPut.subscriptions.find((s) => s.name === "inline-sub");
    expect(subAfterPut?.routingSource).toBe("inline");
    expect(subAfterPut?.routingYaml).toBe(routingYaml);

    // Deleting a node explicitly named in an inline subscription group is blocked even with built-in bases
    const node2Res = await req("/ui/api/nodes", "POST", {
      link: "trojan://pw@us.example:443#us-1",
      tags: ["us"],
    });
    expect(node2Res.status).toBe(200);
    const pinnedRouting = [
      "groups:",
      "  - name: Pinned",
      "    type: select",
      "    members: [us-1]",
      "rules:",
      "  - domain_suffix: [pinned.test]",
      "    target: Pinned",
      "final: Pinned",
      "",
    ].join("\n");
    const createPinned = await req("/ui/api/subscriptions", "POST", {
      name: "pinned-sub",
      routingYaml: pinnedRouting,
    });
    expect(createPinned.status).toBe(201);
    const nodesList = (await (await req("/ui/api/nodes")).json()) as { nodes: Array<{ id: string; name: string }> };
    const usId = nodesList.nodes.find((n) => n.name === "us-1")!.id;
    const delNode = await req(`/ui/api/nodes/${encodeURIComponent(usId)}`, "DELETE");
    expect(delNode.status).toBe(422);
    expect(((await delNode.json()) as { error: string }).error).toContain('would break subscription "pinned-sub"');

    // Creating a node whose name collides with a group in an inline subscription is rejected
    const collideNode = await req("/ui/api/nodes", "POST", {
      link: "trojan://pw@x.example:443#Pinned",
    });
    expect(collideNode.status).toBe(400);
    expect(((await collideNode.json()) as { error: string }).error).toContain("rule-group or built-in name");

    // Client defaults API: built-in -> override -> stale 409 -> reset
    const cd0 = await (await req("/ui/api/client-defaults")).json() as {
      mihomo: { customized: boolean; content: string; version: number };
      singbox: { customized: boolean; content: string; version: number };
    };
    expect(cd0.mihomo.customized).toBe(false);
    expect(cd0.mihomo.version).toBe(0);
    expect(cd0.singbox.customized).toBe(false);

    const customMihomo = cd0.mihomo.content.replace("log-level: warning", "log-level: info");
    const cdPut = await req("/ui/api/client-defaults", "PUT", { target: "mihomo", content: customMihomo, baseVersion: 0 });
    expect(cdPut.status).toBe(200);
    const cd1 = await (await req("/ui/api/client-defaults")).json() as {
      mihomo: { customized: boolean; content: string; version: number };
    };
    expect(cd1.mihomo.customized).toBe(true);
    expect(cd1.mihomo.content).toContain("log-level: info");

    // Stale baseVersion on PUT and DELETE returns 409
    const cdStalePut = await req("/ui/api/client-defaults", "PUT", { target: "mihomo", content: customMihomo, baseVersion: 0 });
    expect(cdStalePut.status).toBe(409);
    const cdStaleDel = await req("/ui/api/client-defaults", "DELETE", { target: "mihomo", baseVersion: 0 });
    expect(cdStaleDel.status).toBe(409);

    const cdDel = await req("/ui/api/client-defaults", "DELETE", { target: "mihomo", baseVersion: cd1.mihomo.version });
    expect(cdDel.status).toBe(200);
    const cd2 = await (await req("/ui/api/client-defaults")).json() as { mihomo: { customized: boolean } };
    expect(cd2.mihomo.customized).toBe(false);
  });
});