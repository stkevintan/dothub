/**
 * cfg-portal: the config portal served at https://sub.divcat.net/ui.
 *
 * It has no public route: sub-worker forwards /ui and /ui/* here through a service
 * binding. Every request, static files included, must carry a valid Cloudflare Access
 * JWT for an allowed email (see access.ts). Config files live in D1 (store.ts, design
 * section 13); secrets in the Warden bot vault can be set and deleted but never read back
 * (secrets.ts).
 */
import { AccessError, verifyAccess, type FetchCerts, type Identity } from "./access.js";
import { GitHub, HttpError, editable, type Fetch } from "./github.js";
import { BitwardenError } from "@webfuse/bitwarden-sdk";
import { syncSubscriptionsToKv } from "./kv-publish.js";
import { secretsApi, vaultFrom, type SecretsEnv } from "./secrets.js";
import { subscriptionsApi } from "./subscriptions.js";
import { ConflictError, FileStore } from "./store.js";
import { tar } from "./tar.js";
import { validateSpace, type Validator } from "./validate.js";

export interface Env extends SecretsEnv {
  ASSETS: Fetcher;
  DB: D1Database;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ALLOWED_EMAILS: string;
  /** JSON: Space[] */
  SPACES: string;
  /** Comma-separated spaces machines may download as tar (Access service tokens). */
  EXPORT_SPACES?: string;
  /** Used only to start and watch the publish workflow. */
  GITHUB_TOKEN?: string;
}

export interface Space {
  name: string;
  /** Editable path prefixes ("" = anything). */
  paths: string[];
  validate: Validator;
  /** Start the publish workflow after a change. */
  publish?: boolean;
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

function spaces(env: Env): Space[] {
  try {
    return (JSON.parse(env.SPACES || "[]") as Space[]).filter((s) => typeof s.name === "string" && Array.isArray(s.paths));
  } catch {
    return [];
  }
}

const MAX_FILE = 256 * 1024;

async function api(req: Request, url: URL, env: Env, deps: Deps, who: Identity): Promise<Response> {
  const route = url.pathname.slice("/ui/api".length);
  const list = spaces(env);
  if (route === "/me") return json({ email: who.email });
  if (route === "/spaces") return json(list.map(({ name, paths }) => ({ name, paths })));

  const space = list.find((s) => s.name === url.searchParams.get("space"));
  if (!space) return json({ error: "unknown space" }, 404);
  const store = new FileStore(env.DB);
  const path = url.searchParams.get("path") ?? "";
  const checkPath = () => editable({ repo: space.name, paths: space.paths }, path);
  const syncAfterSave = async () =>
    space.publish ? (await syncSubscriptionsToKv(env, store, vaultFrom(env, deps.fetch))).status : "off";

  if (route === "/files" && req.method === "GET") return json({ files: await store.list(space.name) });

  if (route === "/files" && (req.method === "PUT" || req.method === "DELETE")) {
    if (!checkPath()) return json({ error: "path not editable" }, 403);
    const body = (await req.json().catch(() => null)) as { content?: unknown; baseVersion?: unknown } | null;
    const base = Number(body?.baseVersion ?? -1);
    if (!Number.isInteger(base) || base < 0) return json({ error: "baseVersion is required" }, 400);
    const current = new Map((await store.list(space.name)).map((f) => [f.path, f.content]));
    if (req.method === "PUT") {
      if (typeof body?.content !== "string" || body.content.length > MAX_FILE) return json({ error: "content must be a string up to 256 KB" }, 400);
      current.set(path, body.content);
    } else current.delete(path);
    try {
      validateSpace(space.validate, current, path);
    } catch (e) {
      return json({ error: (e as Error).message }, 422);
    }
    try {
      if (req.method === "PUT") {
        const version = await store.put(space.name, path, body!.content as string, base, who.email);
        return json({ ok: true, version, publish: await syncAfterSave() });
      }
      await store.delete(space.name, path, base, who.email);
      return json({ ok: true, publish: await syncAfterSave() });
    } catch (e) {
      if (e instanceof ConflictError) return json({ error: e.message, version: e.current }, 409);
      throw e;
    }
  }

  if (route === "/files/rename" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as { from?: unknown; to?: unknown; baseVersion?: unknown } | null;
    const from = typeof body?.from === "string" ? body.from.trim() : "";
    const to = typeof body?.to === "string" ? body.to.trim() : "";
    const base = Number(body?.baseVersion ?? -1);
    if (!from || !to || from === to) return json({ error: "from and to must be different non-empty paths" }, 400);
    if (!Number.isInteger(base) || base < 1) return json({ error: "baseVersion is required" }, 400);
    if (!editable({ repo: space.name, paths: space.paths }, from) || !editable({ repo: space.name, paths: space.paths }, to)) {
      return json({ error: "path not editable" }, 403);
    }
    if (space.validate === "proxy" && (from.startsWith("subscriptions/") || to.startsWith("subscriptions/"))) {
      return json({ error: "subscriptions cannot be renamed here; manage them on the Subscriptions page" }, 403);
    }
    const current = new Map((await store.list(space.name)).map((f) => [f.path, f.content]));
    const content = current.get(from);
    if (content === undefined) return json({ error: `${from} not found` }, 404);
    if (current.has(to)) return json({ error: `${to} already exists` }, 409);
    current.delete(from);
    current.set(to, content);
    try {
      validateSpace(space.validate, current, to);
      validateSpace(space.validate, current, from);
    } catch (e) {
      return json({ error: (e as Error).message }, 422);
    }
    try {
      const version = await store.rename(space.name, from, to, base, who.email);
      return json({ ok: true, version, publish: await syncAfterSave() });
    } catch (e) {
      if (e instanceof ConflictError) return json({ error: e.message, version: e.current }, 409);
      throw e;
    }
  }

  if (route === "/history" && req.method === "GET") {
    if (!checkPath()) return json({ error: "path not editable" }, 403);
    const v = url.searchParams.get("version");
    if (v === null) return json({ versions: await store.history(space.name, path) });
    const content = await store.version(space.name, path, Number(v));
    return content === null ? json({ error: "no such version" }, 404) : json({ version: Number(v), content });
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

  // Exports (tar of a space) are what machines download, e.g. dotfiles for chezmoi.
  const exp = url.pathname.match(/^\/ui\/api\/export\/([a-z0-9-]+)\.tar$/);
  const exportable = (env.EXPORT_SPACES || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (exp && req.method === "GET") {
    if (!exportable.includes(exp[1]!)) return json({ error: "space is not exportable" }, 404);
    const files = await new FileStore(env.DB).list(exp[1]!);
    return new Response(tar(files.map((f) => ({ path: f.path, content: f.content }))), {
      headers: { "content-type": "application/x-tar", "content-disposition": `attachment; filename="${exp[1]}.tar"`, ...SECURITY_HEADERS },
    });
  }
  // Machines (Access service tokens) may only download exports.
  if (who.service) return json({ error: "machines may only download exports" }, 403);

  if (url.pathname.startsWith("/ui/api/")) {
    const route = url.pathname.slice("/ui/api".length);
    const gh = env.GITHUB_TOKEN ? new GitHub(env.GITHUB_TOKEN, deps.fetch) : undefined;
    const list = (space: string) => new FileStore(env.DB).list(space);
    if (route === "/subscriptions" || route.startsWith("/subscriptions/")) {
      if (req.method !== "GET" && req.headers.get("x-portal") !== "1") return json({ error: "missing X-Portal header" }, 403);
      const vault = vaultFrom(env, deps.fetch);
      if (!vault) return json({ error: "vault is not configured (run the deploy to bootstrap it)" }, 503);
      try {
        return await subscriptionsApi(req, route, env, new FileStore(env.DB), vault, gh, who.email);
      } catch (e) {
        return json({ error: e instanceof BitwardenError ? e.message : "internal error" }, 502);
      }
    }
    if (route === "/nodes" || route.startsWith("/nodes/") || route === "/publish" || route === "/check" || route === "/secrets" || route.startsWith("/secrets/")) {
      // Mutations need a header a cross-site form cannot send.
      if (req.method !== "GET" && req.headers.get("x-portal") !== "1") return json({ error: "missing X-Portal header" }, 403);
      return secretsApi(req, route, env, deps.fetch, gh, list, new FileStore(env.DB));
    }
    if (req.method !== "GET" && req.headers.get("x-portal") !== "1") return json({ error: "missing X-Portal header" }, 403);
    const t1 = Date.now();
    let res: Response;
    try {
      res = await api(req, url, env, deps, who);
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
