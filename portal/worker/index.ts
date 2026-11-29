/**
 * cfg-portal: the config portal served at https://sub.divcat.net/ui.
 *
 * It has no public route: sub-worker forwards /ui and /ui/* here through a service
 * binding. Every request, static files included, must carry a valid Cloudflare Access
 * JWT for an allowed email (see access.ts). Files are read-only (M1); secrets in the
 * Warden bot vault can be set and deleted but never read back (secrets.ts).
 */
import { AccessError, verifyAccess, type FetchCerts, type Identity } from "./access.js";
import { GitHub, HttpError, editable, type Fetch, type RepoConfig } from "./github.js";
import { secretsApi, type SecretsEnv } from "./secrets.js";

export interface Env extends SecretsEnv {
  ASSETS: Fetcher;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ALLOWED_EMAILS: string;
  /** JSON: RepoConfig[] */
  REPOS: string;
  GITHUB_TOKEN?: string;
}

/** Injected in tests. */
export interface Deps {
  fetchCerts: FetchCerts;
  fetch: Fetch;
  now?: number;
}

const defaultDeps: Deps = {
  fetchCerts: async (url) => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`certs answered ${r.status}`);
    return r.json();
  },
  fetch: (input, init) => fetch(input, init),
};

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS } });

function repos(env: Env): RepoConfig[] {
  try {
    const list = JSON.parse(env.REPOS || "[]") as RepoConfig[];
    return list.filter((r) => typeof r.repo === "string" && Array.isArray(r.paths));
  } catch {
    return [];
  }
}

async function api(url: URL, env: Env, deps: Deps, who: Identity): Promise<Response> {
  const route = url.pathname.slice("/ui/api".length);
  const list = repos(env);

  if (route === "/me") return json({ email: who.email });
  if (route === "/repos") return json(list.map((r) => ({ repo: r.repo, paths: r.paths, branch: r.branch ?? "main" })));

  const cfg = list.find((r) => r.repo === url.searchParams.get("repo"));
  if (!cfg) return json({ error: "unknown repo" }, 404);
  if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not set" }, 503);
  const gh = new GitHub(env.GITHUB_TOKEN, deps.fetch);
  const ref = url.searchParams.get("ref") || cfg.branch || "main";

  if (route === "/tree") {
    const files = (await gh.tree(cfg.repo, ref)).filter((f) => editable(cfg, f.path));
    return json({ ref, files });
  }
  if (route === "/files") {
    // Every editable file in one response, so switching files in the UI needs no request.
    const files = (await gh.tree(cfg.repo, ref)).filter((f) => editable(cfg, f.path) && f.size <= 512 * 1024).slice(0, 100);
    const contents = await Promise.all(files.map(async (f) => ({ path: f.path, sha: f.sha, content: await gh.blob(cfg.repo, f.sha) })));
    return json({ ref, files: contents });
  }
    if (route === "/file") {
    const path = url.searchParams.get("path") ?? "";
    if (!editable(cfg, path)) return json({ error: "path not editable" }, 403);
    return json({ ref, path, ...(await gh.file(cfg.repo, path, ref)) });
  }
  return json({ error: "not found" }, 404);
}

export async function handle(req: Request, env: Env, deps: Deps = defaultDeps): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname !== "/ui" && !url.pathname.startsWith("/ui/")) return new Response("not found", { status: 404 });

  const t0 = Date.now();
  let who: Identity;
  try {
    who = await verifyAccess(
      req.headers.get("cf-access-jwt-assertion"),
      {
        teamDomain: env.ACCESS_TEAM_DOMAIN,
        aud: env.ACCESS_AUD,
        allowed: (env.ALLOWED_EMAILS || "")
          .split(",")
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean),
      },
      deps.fetchCerts,
      deps.now,
    );
  } catch (e) {
    const msg = e instanceof AccessError ? e.message : "access check failed";
    return new Response(`forbidden: ${msg}`, { status: 403, headers: SECURITY_HEADERS });
  }

  if (url.pathname.startsWith("/ui/api/")) {
    const route = url.pathname.slice("/ui/api".length);
    if (route === "/links" || route === "/nodes" || route === "/publish" || route === "/secrets" || route.startsWith("/secrets/")) {
      // Mutations need a header a cross-site form cannot send.
      if (req.method !== "GET" && req.headers.get("x-portal") !== "1") return json({ error: "missing X-Portal header" }, 403);
      const gh = env.GITHUB_TOKEN ? new GitHub(env.GITHUB_TOKEN, deps.fetch) : undefined;
      return secretsApi(req, route, env, deps.fetch, gh);
    }
    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
    const t1 = Date.now();
    let res: Response;
    try {
      res = await api(url, env, deps, who);
    } catch (e) {
      res = e instanceof HttpError ? json({ error: e.message }, e.status) : json({ error: "internal error" }, 500);
    }
    // Where the time goes (visible in the browser's network panel).
    res.headers.set("server-timing", `access;dur=${t1 - t0}, api;dur=${Date.now() - t1}`);
    return res;
  }

  // Static SPA. /ui -> /ui/ so relative asset URLs resolve.
  if (url.pathname === "/ui") return Response.redirect(new URL("/ui/", url).toString(), 302);
  const res = await env.ASSETS.fetch(req);
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (k !== "cache-control" || !res.ok) out.headers.set(k, v);
  out.headers.set(
    "content-security-policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  return out;
}

export default {
  fetch: (req: Request, env: Env) => handle(req, env),
} satisfies ExportedHandler<Env>;
