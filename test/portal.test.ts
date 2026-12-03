import { beforeEach, describe, expect, it } from "vitest";
import { resetCertCache, verifyAccess } from "../portal/worker/access.js";
import { editable } from "../portal/worker/github.js";
import { readFileSync } from "node:fs";
import { handle, type Env } from "../portal/worker/index.js";
import { memoryD1 } from "./d1.js";
import subWorker from "../worker/index.js";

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
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ALLOWED_EMAILS: "me@example.com",
    SPACES: JSON.stringify([
      { name: "proxy", paths: ["rules/", "rule-sets/", "base/", "subscriptions/", "config/"], validate: "proxy", publish: true },
      { name: "dotfiles", paths: [""], validate: "syntax" },
    ]),
    GITHUB_TOKEN: "ghp_test",
    PUBLISH: JSON.stringify({ repo: "o/r", workflow: "deploy.yml", ref: "main" }),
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
      { name: "proxy", paths: ["rules/", "rule-sets/", "base/", "subscriptions/", "config/"] },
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
    expect(await ok.json()).toEqual({ ok: true, version: 2, publish: "skipped" });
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
    for (const p of ["/ui/api/files?space=dotfiles", "/ui/api/secrets", "/ui/"]) expect((await call(p, { env: ex, token: machine })).status, p).toBe(403);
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
    expect(await del.json()).toEqual({ ok: true, publish: "off" });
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

    // Renaming a rule set that is referenced by rules/default.yaml is refused (422).
    const inUse = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "rule-sets/private.yaml", to: "rule-sets/private2.yaml", baseVersion: 1 },
    });
    expect(inUse.status).toBe(422);

    // Renaming onto an existing file is refused (409).
    const exists = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "rule-sets/office.yaml", to: "rule-sets/private.yaml", baseVersion: 1 },
    });
    expect(exists.status).toBe(409);

    // Renaming subscriptions is refused because their tokens are tied to vault item names.
    await put(e, "subscriptions/phone.yaml", "rules: default\n", 0);
    const subRename = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "subscriptions/phone.yaml", to: "subscriptions/mobile.yaml", baseVersion: 1 },
    });
    expect(subRename.status).toBe(403);
    const subTarget = await call("/ui/api/files/rename?space=proxy", {
      env: e,
      method: "POST",
      body: { from: "rule-sets/office.yaml", to: "subscriptions/mobile.yaml", baseVersion: 1 },
    });
    expect(subTarget.status).toBe(403);
  });
});

describe("sub-worker forwards /ui to the portal", () => {
  const seen: string[] = [];
  const env = {
    SUBS: { get: async () => null } as unknown as KVNamespace,
    SUB_TOKENS: "",
    PORTAL: { fetch: async (r: Request) => (seen.push(new URL(r.url).pathname), new Response("portal")) } as unknown as Fetcher,
  };
  it("forwards exact /ui and /ui/… only", async () => {
    for (const p of ["/ui", "/ui/", "/ui/api/repos"]) {
      const r = await subWorker.fetch(new Request("https://sub.test" + p), env);
      expect(await r.text(), p).toBe("portal");
    }
    for (const p of ["/UI/", "/uix", "//ui/", "/x/ui/"]) {
      const r = await subWorker.fetch(new Request("https://sub.test" + p), env);
      expect(r.status, p).toBe(404);
    }
    expect(seen).toEqual(["/ui", "/ui/", "/ui/api/repos"]);
  });
  it("answers 404 for /ui when the portal binding is missing", async () => {
    const r = await subWorker.fetch(new Request("https://sub.test/ui/"), { ...env, PORTAL: undefined });
    expect(r.status).toBe(404);
  });
});

describe("portal secrets API", async () => {
  const { randomKey, toBase64: b64, keyToBytes: keyBytes, decryptString } = await import("@webfuse/bitwarden-sdk");
  const userKey = randomKey();

  function memoryKv(): { kv: KVNamespace; data: Map<string, string>; puts: string[] } {
    const data = new Map<string, string>();
    const puts: string[] = [];
    const kv = {
      get: async (k: string) => data.get(k) ?? null,
      put: async (k: string, v: string) => {
        puts.push(k);
        data.set(k, v);
      },
      delete: async (k: string) => {
        data.delete(k);
      },
      list: async (opts?: { prefix?: string }) => {
        const prefix = opts?.prefix ?? "";
        const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
        return { keys, list_complete: true, cacheStatus: null };
      },
    } as unknown as KVNamespace;
    return { kv, data, puts };
  }

  function setup(opts: { withKv?: boolean } = {}) {
    const ciphers = new Map<string, Record<string, unknown>>();
    const dispatches: string[] = [];
    const verifyDispatches: { ref: string; inputs?: Record<string, string> }[] = [];
    const requests: string[] = [];
    const { kv, data: kvData, puts: kvPuts } = memoryKv();
    let n = 0;
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (url.host === "api.github.com") {
        if (url.pathname === "/repos/o/r/actions/workflows/deploy.yml/dispatches" && method === "POST") {
          dispatches.push(JSON.parse(String(init!.body)).ref);
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/repos/o/r/actions/workflows/deploy.yml/runs")
          return Response.json({ workflow_runs: [{ id: 1, status: "completed", conclusion: "success", event: "workflow_dispatch", created_at: "t", updated_at: "t", html_url: "https://github.com/run/1", display_title: "Deploy", extra: "x" }] });
        if (url.pathname === "/repos/o/r/actions/workflows/verify-profile.yml/dispatches" && method === "POST") {
          verifyDispatches.push(JSON.parse(String(init!.body)));
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/repos/o/r/actions/workflows/verify-profile.yml/runs")
          return Response.json({
            workflow_runs: [
              { id: 2, status: "completed", conclusion: "success", event: "workflow_dispatch", created_at: "t2", updated_at: "t2", html_url: "https://github.com/run/2", display_title: "Check subscription: phone" },
            ],
          });
        if (url.pathname.endsWith("/contents/config/nodes.yaml"))
          return Response.json({ type: "file", encoding: "base64", sha: "s", content: Buffer.from("nodes:\n  - password: ${bw:node-a}\n    method: ${bw:node-a#method}\n").toString("base64") });
        return new Response("{}", { status: 404 });
      }
      if (url.pathname === "/identity/connect/token") return Response.json({ access_token: "AT", expires_in: 3600 });
      if (url.pathname === "/api/sync") return Response.json({ ciphers: [...ciphers.values()] });
      if (url.pathname === "/api/ciphers/import" && method === "POST") {
        for (const c of (JSON.parse(String(init!.body)) as { ciphers: Record<string, unknown>[] }).ciphers) {
          const id = `c${++n}`;
          ciphers.set(id, { ...c, id, revisionDate: "r", deletedDate: null });
        }
        return new Response("");
      }
      requests.push(`${method} ${url.pathname}`);
      if (url.pathname === "/api/ciphers" && method === "POST") {
        const id = `c${++n}`;
        ciphers.set(id, { ...JSON.parse(String(init!.body)), id, revisionDate: "r", deletedDate: null });
        return Response.json(ciphers.get(id));
      }
      const m = url.pathname.match(/^\/api\/ciphers\/([^/]+)(\/delete)?$/);
      if (m && method === "PUT") {
        const old = ciphers.get(m[1]!)!;
        ciphers.set(m[1]!, m[2] ? { ...old, deletedDate: "now" } : { ...old, ...JSON.parse(String(init!.body)) });
        return new Response("");
      }
      return new Response("", { status: 404 });
    };
    const env: Env = {
      ASSETS: {} as Fetcher,
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      ALLOWED_EMAILS: "me@example.com",
      DB: memoryD1(),
      SPACES: JSON.stringify([{ name: "proxy", paths: ["rules/", "base/", "subscriptions/", "config/"], validate: "proxy", publish: true }]),
      GITHUB_TOKEN: "ghp",
      BW_SERVER: "https://vault.test",
      BW_EMAIL: "bot@x",
      BW_LOGIN_HASH: "H",
      BW_USER_KEY: b64(keyBytes(userKey)),
      SECRET_REFS: JSON.stringify({ space: "proxy", prefixes: ["config/", "rules/"], always: ["portal-github-token"] }),
      SUB_BASE_URL: "https://sub.test/",
      PUBLISH: JSON.stringify({ repo: "o/r", workflow: "deploy.yml", ref: "main" }),
      VERIFY: JSON.stringify({ repo: "o/r", workflow: "verify-profile.yml", ref: "main" }),
      ...(opts.withKv ? { SUBS: kv } : {}),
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
    if (!opts.withKv) void seed("config/nodes.yaml", "nodes:\n  - password: ${bw:node-a}\n    method: ${bw:node-a#method}\n");
    const read = (f: string) => readFileSync(new URL(`../defaults/${f}`, import.meta.url), "utf8");
    void seed("rules/default.yaml", read("rules/default.yaml"));
    void seed("base/mihomo.yaml", read("base/mihomo.yaml"));
    void seed("base/singbox.json", read("base/singbox.json"));
    for (const rs of ["private", "ads", "geosite-cn", "geoip-cn"]) {
      void seed(`rule-sets/${rs}.yaml`, read(`rule-sets/${rs}.yaml`));
    }
    return { ciphers, call, env, dispatches, verifyDispatches, requests, kvData, kvPuts };
  }

  it("lists items with the config's needs and what is missing", async () => {
    const { call } = setup();
    await call("PUT", "/ui/api/secrets/node-a", { value: "pw" });
    const r = (await (await call("GET", "/ui/api/secrets")).json()) as { items: { name: string }[]; needs: { ref: string; present: boolean }[] };
    expect(r.items.map((i) => i.name)).toEqual(["node-a"]);
    expect(r.needs).toEqual([
      { ref: "${bw:portal-github-token}", item: "portal-github-token", present: false },
      { ref: "${bw:node-a}", item: "node-a", present: true },
      { ref: "${bw:node-a#method}", item: "node-a", field: "method", present: false },
    ]);
  });

  it("sets and generates values without ever returning them", async () => {
    const { call, ciphers } = setup();
    const r = await call("PUT", "/ui/api/secrets/api-key", { generate: { length: 32 } });
    const text = await r.text();
    expect(JSON.parse(text)).toEqual({ ok: true, created: true, publish: "skipped" });
    const c = [...ciphers.values()][0] as { login: { password: string } };
    const token = await decryptString(c.login.password, userKey);
    expect(token).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(text).not.toContain(token);

    await call("PUT", "/ui/api/secrets/node-a", { field: "method", value: "aes-256-gcm" });
    const list = (await (await call("GET", "/ui/api/secrets")).json()) as { items: unknown };
    expect(JSON.stringify(list)).not.toContain("aes-256-gcm");
    expect(JSON.stringify(list)).not.toContain(token);
  });

  it("protects items the portal manages", async () => {
    const { call } = setup();
    for (const name of ["portal-github-token", "portal-selftest", "sub-phone"]) {
      expect((await call("PUT", `/ui/api/secrets/${name}`, { value: "x" })).status, name).toBe(403);
      expect((await call("DELETE", `/ui/api/secrets/${name}`)).status, name).toBe(403);
    }
  });

  it("creates subscriptions with generated tokens, lists links and matched nodes", async () => {
    const { call, ciphers } = setup();
    await call("POST", "/ui/api/nodes", { link: "trojan://pw@hk.example:443#HK" });
    await call("POST", "/ui/api/nodes", { link: "trojan://pw@jp.example:443#JP" });
    const created = await call("POST", "/ui/api/subscriptions", { name: "phone", rules: "default", nodes: { names: ["HK"] } });
    expect(await created.json()).toMatchObject({ ok: true, name: "phone", version: 1, publish: "skipped" });
    expect((await call("POST", "/ui/api/subscriptions", { name: "phone" })).status).toBe(409);
    expect((await call("POST", "/ui/api/subscriptions", { name: "Bad Name" })).status).toBe(400);
    expect((await call("POST", "/ui/api/subscriptions", { name: "x", rules: "nope" })).status).toBe(422);
    expect((await call("POST", "/ui/api/subscriptions", { name: "x", nodes: { include: "(" } })).status).toBe(422);

    const list = (await (await call("GET", "/ui/api/subscriptions")).json()) as {
      rules: string[];
      nodes: string[];
      subscriptions: { name: string; matched: string[]; links: { mihomo: string } }[];
    };
    expect(list.rules).toEqual(["default"]);
    expect(list.nodes).toEqual(["HK", "JP"]);
    expect(list.subscriptions.map((x) => [x.name, x.matched])).toEqual([["phone", ["HK"]]]);
    const token = list.subscriptions[0]!.links.mihomo.match(/^https:\/\/sub\.test\/([A-Za-z0-9]{32})\/mihomo$/)![1]!;

    // Regenerate: a new token replaces the old one in the vault.
    await call("POST", "/ui/api/subscriptions/phone/token");
    const again = (await (await call("GET", "/ui/api/subscriptions")).json()) as { subscriptions: { links: { mihomo: string } }[] };
    expect(again.subscriptions[0]!.links.mihomo).not.toContain(token);

    // Edit, conflict, then delete: the file goes to history, the token item to the trash.
    expect(await (await call("PUT", "/ui/api/subscriptions/phone", { rules: "default", nodes: { include: "JP" }, baseVersion: 1 })).json()).toMatchObject({ version: 2 });
    expect((await call("PUT", "/ui/api/subscriptions/phone", { rules: "default", baseVersion: 1 })).status).toBe(409);
    expect((await call("DELETE", "/ui/api/subscriptions/phone")).status).toBe(200);
    expect(((await (await call("GET", "/ui/api/subscriptions")).json()) as { subscriptions: unknown[] }).subscriptions).toEqual([]);
    for (const c of [...ciphers.values()].filter((c) => !c.deletedDate)) expect(await decryptString(c.name as string, userKey)).not.toBe("sub-phone");
  });

  it("validates input, requires the X-Portal header, deletes to trash", async () => {
    const { call, env, ciphers } = setup();
    expect((await call("PUT", "/ui/api/secrets/a", { value: "x" }, {})).status).toBe(403);
    expect((await call("PUT", "/ui/api/secrets/bad%20name", { value: "x" })).status).toBe(400);
    expect((await call("PUT", "/ui/api/secrets/a", { field: "../x", value: "x" })).status).toBe(400);
    expect((await call("PUT", "/ui/api/secrets/a", { value: "" })).status).toBe(400);
    expect((await call("PUT", "/ui/api/secrets/a", { generate: { length: 8 } })).status).toBe(400);
    expect((await call("PUT", "/ui/api/secrets/a", { value: "x".repeat(10 * 1024 + 1) })).status).toBe(400);
    await call("PUT", "/ui/api/secrets/a", { value: "x" });
    expect((await call("DELETE", "/ui/api/secrets/a")).status).toBe(200);
    expect([...ciphers.values()][0]!.deletedDate).toBe("now");
    expect((await call("DELETE", "/ui/api/secrets/a")).status).toBe(404);
    expect((await call("GET", "/ui/api/secrets", undefined, {}, { ...env, BW_USER_KEY: undefined })).status).toBe(503);
  });

  it("adds nodes from share links and lists summaries without credentials", async () => {
    const { call } = setup();
    const link = `ss://${Buffer.from("aes-256-gcm:topsecret").toString("base64url")}@home.example:33851#Home-SS`;
    const r = await call("POST", "/ui/api/nodes", { link });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ ok: true, added: [{ item: "node-home-ss", name: "Home-SS", type: "ss", server: "home.example", port: 33851 }], errors: [], publish: "skipped" });
    expect(text).not.toContain("topsecret");

    const named = await call("POST", "/ui/api/nodes", { link: "trojan://pw2@azure.example:443#Azure" });
    expect(((await named.json()) as { added: { item: string }[] }).added[0]!.item).toBe("node-azure");

    const list = await (await call("GET", "/ui/api/nodes")).text();
    expect(JSON.parse(list)).toEqual({
      prefix: "node-",
      nodes: [
        { item: "node-azure", name: "Azure", type: "trojan", server: "azure.example", port: 443 },
        { item: "node-home-ss", name: "Home-SS", type: "ss", server: "home.example", port: 33851 },
      ],
    });
    expect(list).not.toContain("topsecret");
    expect(list).not.toContain("pw2");

    const bad = await call("POST", "/ui/api/nodes", { link: "wireguard://topsecret@h:1" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain("topsecret");
    expect((await call("POST", "/ui/api/nodes", { link }, {})).status).toBe(403);
  });

  it("syncs subscriptions directly to SUBS KV without auto-dispatching CI, and supports optional publish + on-demand check", async () => {
    const { call, dispatches, verifyDispatches, kvData, kvPuts, env } = setup({ withKv: true });
    await call("POST", "/ui/api/nodes", { link: "trojan://pw@hk.example:443#HK" });
    const created = await call("POST", "/ui/api/subscriptions", { name: "phone", rules: "default", nodes: { names: ["HK"] } });
    expect(await created.json()).toMatchObject({ ok: true, name: "phone", version: 1, publish: "synced" });
    expect(dispatches).toEqual([]);

    // Rendered mihomo + singbox + token mapping are immediately live in SUBS KV.
    expect(kvData.get("s:phone:mihomo")).toContain("hk.example");
    expect(kvData.get("s:phone:singbox")).toContain("hk.example");
    const tokenKeys = [...kvData.keys()].filter((k) => k.startsWith("t:"));
    expect(tokenKeys).toHaveLength(1);
    expect(kvData.get(tokenKeys[0]!)).toBe("phone");

    // Unrelated secret save must not rewrite unchanged KV keys.
    kvPuts.length = 0;
    expect(await (await call("PUT", "/ui/api/secrets/unrelated", { value: "x" })).json()).toMatchObject({ ok: true, publish: "synced" });
    expect(kvPuts).toEqual([]);

    // Manual publish workflow is optional and still works on demand.
    expect(await (await call("GET", "/ui/api/publish")).json()).toEqual({
      runs: [{ id: 1, status: "completed", conclusion: "success", event: "workflow_dispatch", created_at: "t", updated_at: "t", html_url: "https://github.com/run/1", display_title: "Deploy" }],
    });
    expect((await call("POST", "/ui/api/publish")).status).toBe(200);
    expect(dispatches).toEqual(["main"]);
    expect((await call("POST", "/ui/api/publish", undefined, {})).status).toBe(403);

    // On-demand profile check dispatches verify-profile.yml with kind + name.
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

    // Deleting the subscription removes its keys from SUBS KV.
    expect((await call("DELETE", "/ui/api/subscriptions/phone")).status).toBe(200);
    expect([...kvData.keys()]).toEqual([]);
  });

  it("adds nodes from the form, edits them keeping hidden credentials, imports clash YAML", async () => {
    const { call } = setup();
    const node = { name: "JP", type: "vless", server: "jp.example", port: 443, uuid: "secret-uuid", flow: "xtls-rprx-vision", tls: { sni: "www.example.com" }, reality: { public_key: "PK", short_id: "ab" } };
    const r = await call("POST", "/ui/api/nodes", { node });
    expect(await r.json()).toMatchObject({ added: [{ item: "node-jp", name: "JP", type: "vless" }] });
    expect((await call("POST", "/ui/api/nodes", { node })).status).toBe(409);
    expect((await call("POST", "/ui/api/nodes", { node: { ...node, name: "X", uuid: "" } })).status).toBe(400);

    // The edit form gets everything but the credentials.
    const got = (await (await call("GET", "/ui/api/nodes/node-jp")).json()) as { node: Record<string, unknown> };
    expect(got.node).toMatchObject({ name: "JP", server: "jp.example", uuid: "", reality: { public_key: "PK" } });
    expect(JSON.stringify(got)).not.toContain("secret-uuid");

    // Saving with an empty uuid keeps the stored one.
    expect((await call("PUT", "/ui/api/nodes/node-jp", { node: { ...got.node, port: 8443 } })).status).toBe(200);
    const yaml = (await (await call("GET", "/ui/api/subscriptions")).json()) as { nodes: string[] };
    expect(yaml.nodes).toContain("JP");

    const clash = "proxies:\n  - { name: HK, type: ss, server: hk.example, port: 8388, cipher: aes-256-gcm, password: p }\n  - { name: Bad, type: wireguard, server: x, port: 1 }\n";
    const imp = (await (await call("POST", "/ui/api/nodes", { text: clash })).json()) as { added: { name: string }[]; errors: string[] };
    expect(imp.added.map((a) => a.name)).toEqual(["HK"]);
    expect(imp.errors).toEqual(['proxy 2: proxy type "wireguard" is not supported']);
  });

  it("imports non-ASCII names into unique items and refuses real duplicates, group names and renames", async () => {
    const { call } = setup();
    const yaml = [
      "proxies:",
      "  - { name: '🇭🇰 香港 01', type: trojan, server: a.example, port: 443, password: p }",
      "  - { name: '🇭🇰 香港 02', type: trojan, server: b.example, port: 443, password: p }",
      "  - { name: '🇯🇵 日本 01', type: trojan, server: c.example, port: 443, password: p }",
      "  - { name: '香港', type: trojan, server: d.example, port: 443, password: p }",
      "  - { name: Proxy, type: trojan, server: e.example, port: 443, password: p }",
    ].join("\n");
    const r = (await (await call("POST", "/ui/api/nodes", { text: yaml })).json()) as { added: { item: string; name: string }[]; errors: string[] };
    expect(r.added.map((a) => a.name)).toEqual(["🇭🇰 香港 01", "🇭🇰 香港 02", "🇯🇵 日本 01", "香港"]);
    expect(new Set(r.added.map((a) => a.item)).size).toBe(4);
    for (const a of r.added) expect(a.item).toMatch(/^node-[a-z0-9._-]+$/);
    expect(r.errors).toEqual(['"Proxy": "Proxy" is the name of a group or a built-in target']);

    const again = (await (await call("POST", "/ui/api/nodes", { text: yaml })).json()) as { errors: string[] };
    expect(again.errors[0]).toMatch(/already exists/);

    // Renaming through edit is refused; other edits keep the name.
    const item = r.added[0]!.item;
    const got = (await (await call("GET", `/ui/api/nodes/${item}`)).json()) as { node: Record<string, unknown> };
    expect((await call("PUT", `/ui/api/nodes/${item}`, { node: { ...got.node, name: "HK" } })).status).toBe(400);
    expect((await call("PUT", `/ui/api/nodes/${item}`, { node: { ...got.node, port: 8443 } })).status).toBe(200);

    // A single link without #name takes the Name field; without it the error says so.
    const named = (await (await call("POST", "/ui/api/nodes", { text: "trojan://pw@z.example:443", name: "Zed" })).json()) as { added: { name: string }[] };
    expect(named.added[0]!.name).toBe("Zed");
    const unnamed = await call("POST", "/ui/api/nodes", { text: "trojan://pw@y.example:443" });
    expect(((await unnamed.json()) as { error: string }).error).toMatch(/add "#Name" to it or fill in the Name field/);
  });

  it("opens broken nodes for re-entry and replaces them; requires Reality keys and obfs passwords", async () => {
    const { call } = setup();
    // A stored link that is now refused (VMess alterId).
    const old = "vmess://" + Buffer.from(JSON.stringify({ v: "2", ps: "Old", add: "o.example", port: "443", id: "u", aid: 64, net: "tcp" })).toString("base64");
    // Store the broken value directly (node items are not protected on the generic route).
    expect((await call("PUT", "/ui/api/secrets/node-old", { value: old })).status).toBe(200);
    const got = await call("GET", "/ui/api/nodes/node-old");
    expect(got.status).toBe(422);
    expect(await got.json()).toMatchObject({ broken: true, error: expect.stringMatching(/alterId/) });
    const fixed = { name: "Old", type: "vmess", server: "o.example", port: 443, uuid: "new-uuid" };
    expect((await call("PUT", "/ui/api/nodes/node-old", { node: fixed })).status).toBe(200);
    expect((await call("GET", "/ui/api/nodes/node-old")).status).toBe(200);

    const reality = { name: "R", type: "vless", server: "r.example", port: 443, uuid: "u", tls: {}, reality: { public_key: "" } };
    expect(((await (await call("POST", "/ui/api/nodes", { node: reality })).json()) as { error: string }).error).toMatch(/reality.public_key: is required/);
    const hy = { name: "H", type: "hysteria2", server: "h.example", port: 443, password: "p", obfs: { type: "salamander", password: "" } };
    expect(((await (await call("POST", "/ui/api/nodes", { node: hy })).json()) as { error: string }).error).toMatch(/obfs.password: is required/);
  });

  it("imports a large Clash list with a bounded number of vault requests", async () => {
    const { call, requests } = setup();
    const yaml = "proxies:\n" + Array.from({ length: 80 }, (_, i) => `  - { name: N${i}, type: trojan, server: n${i}.example, port: 443, password: p }`).join("\n");
    requests.length = 0;
    const r = (await (await call("POST", "/ui/api/nodes", { text: yaml })).json()) as { added: unknown[] };
    expect(r.added).toHaveLength(80);
    // Sync/list reads plus one bulk write, independent of the number of nodes.
    expect(requests.length).toBeLessThan(10);
    expect(((await (await call("GET", "/ui/api/nodes")).json()) as { nodes: unknown[] }).nodes).toHaveLength(80);
  });

  it("rejects secrets calls without a valid JWT", async () => {
    const { env } = setup();
    const r = await handle(new Request("https://sub.test/ui/api/secrets"), env, { fetchCerts, fetch: fetch, now: NOW });
    expect(r.status).toBe(403);
  });
});

describe("portal explorer grouping", async () => {
  const { groupProxyFiles, ruleSetKind } = await import("../portal/web/src/explorer.js");
  const file = (path: string, content = "") => ({ path, content, version: 1, updated_at: "t", updated_by: "u" });

  it("splits proxy files into routing, ruleSets, and templates while excluding subscriptions", () => {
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
    expect(groups.ruleSets.map((f) => f.path)).toEqual(["lists/legacy.yaml", "rule-sets/gfw.yaml", "rule-sets/my-proxy.yaml"]);
    expect(groups.templates.map((f) => f.path)).toEqual(["base/mihomo.yaml", "config/groups.yaml"]);
  });

  it("classifies local and remote rule-set tags", () => {
    expect(ruleSetKind("rule-sets/a.yaml", "type: remote\n")).toBe("remote");
    expect(ruleSetKind("rule-sets/b.yaml", "type: local\n")).toBe("local");
    expect(ruleSetKind("rule-sets/c.yaml", "behavior: domain\nmihomo: https://x\n")).toBe("remote");
    expect(ruleSetKind("rule-sets/d.yaml", "domain_suffix:\n  - a.com\n")).toBe("local");
    expect(ruleSetKind("rule-sets/e.yaml", "behavior: domain\npayload:\n  - '+.a.com'\n")).toBe("local");
    expect(ruleSetKind("rule-sets/f.yaml", '{"version":3,"rules":[{"domain":["a.com"]}]}')).toBe("local");
    expect(ruleSetKind("lists/legacy.yaml", "")).toBe("local");
    expect(ruleSetKind("rules/default.yaml", "")).toBeUndefined();
  });
});
