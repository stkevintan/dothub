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
