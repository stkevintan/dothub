import { beforeEach, describe, expect, it } from "vitest";
import { resetCertCache, verifyAccess } from "../portal/worker/access.js";
import { editable } from "../portal/worker/github.js";
import { handle, type Env } from "../portal/worker/index.js";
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
  const gh: string[] = [];
  const fakeGitHub = async (input: RequestInfo | URL) => {
    const url = String(input);
    gh.push(url);
    if (url.includes("/git/trees/"))
      return Response.json({
        truncated: false,
        tree: [
          { path: "config", type: "tree", sha: "t" },
          { path: "config/nodes.yaml", type: "blob", sha: "s1", size: 10 },
          { path: "src/cli.ts", type: "blob", sha: "s2", size: 10 },
        ],
      });
    if (url.endsWith("/git/blobs/s1")) return Response.json({ encoding: "base64", content: Buffer.from("nodes: []\n").toString("base64") });
    if (url.includes("/contents/config/nodes.yaml"))
      return Response.json({ type: "file", encoding: "base64", content: Buffer.from("nodes: []\n").toString("base64"), sha: "s1" });
    return new Response("{}", { status: 404 });
  };
  const env = (over: Partial<Env> = {}): Env => ({
    ASSETS: { fetch: async () => new Response("<html>", { headers: { "content-type": "text/html" } }) } as unknown as Fetcher,
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ALLOWED_EMAILS: "me@example.com",
    REPOS: JSON.stringify([{ repo: "o/r", paths: ["config/"] }]),
    GITHUB_TOKEN: "ghp_test",
    ...over,
  });
  const call = async (path: string, opts: { token?: string | null; env?: Env; method?: string } = {}) => {
    const token = opts.token === undefined ? await sign(claims()) : opts.token;
    const headers: Record<string, string> = token ? { "cf-access-jwt-assertion": token } : {};
    return handle(new Request("https://sub.test" + path, { method: opts.method ?? "GET", headers }), opts.env ?? env(), {
      fetchCerts,
      fetch: fakeGitHub as typeof fetch,
      now: NOW,
    });
  };

  it("rejects requests without a valid JWT, static files included", async () => {
    for (const p of ["/ui/", "/ui/assets/x.js", "/ui/api/repos"]) {
      expect((await call(p, { token: null })).status, p).toBe(403);
    }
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

  it("lists only editable files and reads them", async () => {
    expect(await (await call("/ui/api/me")).json()).toEqual({ email: "me@example.com" });
    expect(await (await call("/ui/api/repos")).json()).toEqual([{ repo: "o/r", paths: ["config/"], branch: "main" }]);
    const tree = (await (await call("/ui/api/tree?repo=o/r")).json()) as { files: { path: string }[] };
    expect(tree.files.map((f) => f.path)).toEqual(["config/nodes.yaml"]);
    const file = (await (await call("/ui/api/file?repo=o/r&path=config/nodes.yaml")).json()) as { content: string; sha: string };
    expect(file).toMatchObject({ content: "nodes: []\n", sha: "s1" });
  });

  it("returns all editable files in one request, with server timing", async () => {
    const r = await call("/ui/api/files?repo=o/r");
    expect(r.headers.get("server-timing")).toMatch(/^access;dur=\d+, api;dur=\d+$/);
    expect(await r.json()).toEqual({ ref: "main", files: [{ path: "config/nodes.yaml", sha: "s1", content: "nodes: []\n" }] });
  });

  it("refuses other repos, paths outside the allow-list and writes", async () => {
    expect((await call("/ui/api/tree?repo=o/other")).status).toBe(404);
    gh.length = 0;
    expect((await call("/ui/api/file?repo=o/r&path=src/cli.ts")).status).toBe(403);
    expect((await call("/ui/api/file?repo=o/r&path=config/../src/cli.ts")).status).toBe(403);
    expect(gh).toEqual([]);
    expect((await call("/ui/api/repos", { method: "POST" })).status).toBe(405);
    expect((await call("/ui/api/tree?repo=o/r", { env: env({ GITHUB_TOKEN: undefined }) })).status).toBe(503);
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
  const { randomKey, toBase64: b64, keyToBytes: keyBytes, decryptString } = await import("@rustup/bitwarden-sdk");
  const userKey = randomKey();

  function setup() {
    const ciphers = new Map<string, Record<string, unknown>>();
    const dispatches: string[] = [];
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
          return Response.json({ workflow_runs: [{ id: 1, status: "completed", conclusion: "success", event: "workflow_dispatch", created_at: "t", updated_at: "t", html_url: "https://github.com/run/1", extra: "x" }] });
        if (url.pathname.endsWith("/contents/config/nodes.yaml"))
          return Response.json({ type: "file", encoding: "base64", sha: "s", content: Buffer.from("nodes:\n  - password: ${bw:node-a}\n    method: ${bw:node-a#method}\n").toString("base64") });
        return new Response("{}", { status: 404 });
      }
      if (url.pathname === "/identity/connect/token") return Response.json({ access_token: "AT", expires_in: 3600 });
      if (url.pathname === "/api/sync") return Response.json({ ciphers: [...ciphers.values()] });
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
      REPOS: "[]",
      GITHUB_TOKEN: "ghp",
      BW_SERVER: "https://vault.test",
      BW_EMAIL: "bot@x",
      BW_LOGIN_HASH: "H",
      BW_USER_KEY: b64(keyBytes(userKey)),
      SECRET_REFS: JSON.stringify({ repo: "o/r", files: ["config/nodes.yaml"], always: ["sub-tokens"] }),
      SUB_BASE_URL: "https://sub.test/",
      PUBLISH: JSON.stringify({ repo: "o/r", workflow: "deploy.yml", ref: "main" }),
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
    return { ciphers, call, env, dispatches };
  }

  it("lists items with the config's needs and what is missing", async () => {
    const { call } = setup();
    await call("PUT", "/ui/api/secrets/node-a", { value: "pw" });
    const r = (await (await call("GET", "/ui/api/secrets")).json()) as { items: { name: string }[]; needs: { ref: string; present: boolean }[] };
    expect(r.items.map((i) => i.name)).toEqual(["node-a"]);
    expect(r.needs).toEqual([
      { ref: "${bw:sub-tokens}", item: "sub-tokens", present: false },
      { ref: "${bw:node-a}", item: "node-a", present: true },
      { ref: "${bw:node-a#method}", item: "node-a", field: "method", present: false },
    ]);
  });

  it("sets and generates values without ever returning them", async () => {
    const { call, ciphers } = setup();
    const r = await call("PUT", "/ui/api/secrets/sub-tokens", { generate: { length: 32 } });
    const text = await r.text();
    expect(JSON.parse(text)).toEqual({ ok: true, created: true, publish: "started" });
    const c = [...ciphers.values()][0] as { login: { password: string } };
    const token = await decryptString(c.login.password, userKey);
    expect(token).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(text).not.toContain(token);

    await call("PUT", "/ui/api/secrets/node-a", { field: "method", value: "aes-256-gcm" });
    const list = (await (await call("GET", "/ui/api/secrets")).json()) as { items: unknown };
    expect(JSON.stringify(list)).not.toContain("aes-256-gcm");
    expect(JSON.stringify(list)).not.toContain(token);
  });

  it("reveals only subscription links, built from sub-tokens", async () => {
    const { call } = setup();
    await call("PUT", "/ui/api/secrets/sub-tokens", { value: "A".repeat(20) + ",short" });
    await call("PUT", "/ui/api/secrets/sub-tokens", { field: "phone", value: "B".repeat(20) });
    const r = (await (await call("GET", "/ui/api/links")).json()) as { links: unknown[] };
    expect(r.links).toEqual([
      { label: "default", mihomo: `https://sub.test/${"A".repeat(20)}/mihomo`, singbox: `https://sub.test/${"A".repeat(20)}/singbox` },
      { label: "phone", mihomo: `https://sub.test/${"B".repeat(20)}/mihomo`, singbox: `https://sub.test/${"B".repeat(20)}/singbox` },
    ]);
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
    expect(JSON.parse(text)).toEqual({ ok: true, created: true, item: "node-home-ss", node: { name: "Home-SS", type: "ss", server: "home.example", port: 33851 }, publish: "started" });
    expect(text).not.toContain("topsecret");

    const named = await call("POST", "/ui/api/nodes", { link: "trojan://pw2@azure.example:443", name: "Azure" });
    expect(((await named.json()) as { item: string }).item).toBe("node-azure");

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

  it("starts the publish workflow after each change and reports runs", async () => {
    const { call, dispatches, env } = setup();
    const r = (await (await call("PUT", "/ui/api/secrets/sub-tokens", { generate: { length: 32 } })).json()) as { publish: string };
    expect(r.publish).toBe("started");
    await call("POST", "/ui/api/nodes", { link: "trojan://pw@a.example:443#A" });
    await call("DELETE", "/ui/api/secrets/node-a");
    expect(dispatches).toEqual(["main", "main", "main"]);
    expect(await (await call("GET", "/ui/api/publish")).json()).toEqual({
      runs: [{ id: 1, status: "completed", conclusion: "success", event: "workflow_dispatch", created_at: "t", updated_at: "t", html_url: "https://github.com/run/1" }],
    });
    expect((await call("POST", "/ui/api/publish")).status).toBe(200);
    expect((await call("POST", "/ui/api/publish", undefined, {})).status).toBe(403);
    const off = (await (await call("PUT", "/ui/api/secrets/x", { value: "v" }, { "x-portal": "1" }, { ...env, PUBLISH: undefined })).json()) as { publish: string };
    expect(off.publish).toBe("not configured");
  });

  it("rejects secrets calls without a valid JWT", async () => {
    const { env } = setup();
    const r = await handle(new Request("https://sub.test/ui/api/secrets"), env, { fetchCerts, fetch: fetch, now: NOW });
    expect(r.status).toBe(403);
  });
});
