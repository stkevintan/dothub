/**
 * Portal handler served at /ui and /ui/* inside the single sub-worker.
 *
 * Every request, static files included, must carry a valid Cloudflare Access JWT for an allowed
 * email (see access.ts). Config files, structured proxy nodes, and subscriptions all live in D1;
 * node credentials and subscription tokens are encrypted at rest with ENCRYPTION_KEY.
 */
import { AccessError, verifyAccess, type FetchCerts, type Identity } from "./access.js";
import { checkApi } from "./check.js";
import { DotfilesTokenStore, dotfilesTokensApi } from "./dotfiles.js";
import { GitHub, HttpError, editable, type Fetch } from "./github.js";
import { nodesApi } from "./nodes.js";
import { ProxyStore } from "./proxy-store.js";
import { remotePreviewApi } from "./remote-preview.js";
import { ConflictError, FileStore } from "./store.js";
import { subscriptionsApi } from "./subscriptions.js";
import { tar } from "./tar.js";
import { DEFAULT_MIHOMO_BASE_YAML, DEFAULT_SINGBOX_BASE_JSON } from "../../src/default-bases.js";
import { validateFolderMutation, validateRename, validateSpace, type SubscriptionRefs, type Validator } from "./validate.js";

export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ALLOWED_EMAILS: string;
  /** JSON: Space[] */
  SPACES: string;
  /** Comma-separated spaces machines may download as tar (Access service tokens). */
  EXPORT_SPACES?: string;
  /** Public base URL for subscription links, e.g. https://sub.divcat.net */
  SUB_BASE_URL?: string;
  /** Proxy space name in D1 (default: "proxy"). */
  SUB_SPACE?: string;
  /** JSON: { repo, workflow, ref } — on-demand per-profile sing-box / mihomo check workflow. */
  VERIFY?: string;
  /** AES-256-GCM secret for encrypting node credentials & subscription tokens in D1. */
  ENCRYPTION_KEY?: string;
  /** Optional GitHub token used only to trigger/list the on-demand verify-profile workflow. */
  GITHUB_TOKEN?: string;
}

export interface Space {
  name: string;
  /** Editable path prefixes ("" = anything). */
  paths: string[];
  validate: Validator;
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

async function referencedRules(proxy: ProxyStore): Promise<SubscriptionRefs> {
  const profileRefs = new Map<string, string[]>();
  const inlineRouting = new Map<string, string>();
  const [subs, nodeRows] = await Promise.all([proxy.listSubs(), proxy.listNodes()]);
  for (const s of subs) {
    if (s.routing_yaml) {
      inlineRouting.set(s.name, s.routing_yaml);
    } else {
      const list = profileRefs.get(s.rules) ?? [];
      list.push(s.name);
      profileRefs.set(s.rules, list);
    }
  }
  const nodes = nodeRows.filter((n) => n.enabled).map((n) => ({ name: n.name, tags: n.tags }));
  return { profileRefs, inlineRouting, nodes };
}

async function api(req: Request, url: URL, env: Env, who: Identity): Promise<Response> {
  const route = url.pathname.slice("/ui/api".length);
  const list = spaces(env);
  if (route === "/me") return json({ email: who.email });
  if (route === "/spaces") return json(list.map(({ name, paths }) => ({ name, paths })));

  const space = list.find((s) => s.name === url.searchParams.get("space"));
  if (!space) return json({ error: "unknown space" }, 404);
  const store = new FileStore(env.DB);
  const proxy = new ProxyStore(env.DB);
  const path = url.searchParams.get("path") ?? "";
  const checkPath = () => editable({ repo: space.name, paths: space.paths }, path);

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
      validateSpace(space.validate, current, path, space.validate === "proxy" ? await referencedRules(proxy) : undefined);
    } catch (e) {
      return json({ error: (e as Error).message }, 422);
    }
    try {
      if (req.method === "PUT") {
        const version = await store.put(space.name, path, body!.content as string, base, who.email);
        return json({ ok: true, version });
      }
      await store.delete(space.name, path, base, who.email);
      return json({ ok: true });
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
    const current = new Map((await store.list(space.name)).map((f) => [f.path, f.content]));
    const content = current.get(from);
    if (content === undefined) return json({ error: `${from} not found` }, 404);
    if (current.has(to)) return json({ error: `${to} already exists` }, 409);
    current.delete(from);
    current.set(to, content);
    try {
      const refs = space.validate === "proxy" ? await referencedRules(proxy) : undefined;
      validateRename(space.validate, current, from, to, refs);
    } catch (e) {
      return json({ error: (e as Error).message }, 422);
    }
    try {
      const version = await store.rename(space.name, from, to, base, who.email);
      return json({ ok: true, version });
    } catch (e) {
      if (e instanceof ConflictError) return json({ error: e.message, version: e.current }, 409);
      throw e;
    }
  }

  const normalizeDir = (raw: unknown): string | null => {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
    if (!trimmed) return null;
    const segs = trimmed.split("/");
    if (segs.some((s) => !s || s === "." || s === ".." || /[\\<>:"|?*\x00-\x1f]/.test(s))) return null;
    return `${trimmed}/`;
  };

  if (route === "/folders/rename" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as { fromDir?: unknown; toDir?: unknown } | null;
    const fromDir = normalizeDir(body?.fromDir);
    const toDir = normalizeDir(body?.toDir);
    if (!fromDir || !toDir || fromDir === toDir) return json({ error: "fromDir and toDir must be different non-empty folder paths" }, 400);
    if (toDir.startsWith(fromDir)) return json({ error: "cannot move a folder into itself" }, 400);
    const all = await store.list(space.name);
    const matched = all.filter((f) => f.path.startsWith(fromDir));
    if (!matched.length) return json({ ok: true, count: 0 });
    const matchedSet = new Set(matched.map((f) => f.path));
    const current = new Map(all.map((f) => [f.path, f.content]));
    const moves: { from: string; to: string; version: number; content: string }[] = [];
    for (const f of matched) {
      const to = toDir + f.path.slice(fromDir.length);
      if (!editable({ repo: space.name, paths: space.paths }, f.path) || !editable({ repo: space.name, paths: space.paths }, to)) {
        return json({ error: `path not editable: ${to}` }, 403);
      }
      if (current.has(to) && !matchedSet.has(to)) {
        return json({ error: `${to} already exists` }, 409);
      }
      moves.push({ from: f.path, to, version: f.version, content: f.content });
    }
    for (const m of moves) current.delete(m.from);
    for (const m of moves) current.set(m.to, m.content);
    try {
      const refs = space.validate === "proxy" ? await referencedRules(proxy) : undefined;
      validateFolderMutation(
        space.validate,
        current,
        moves.map((m) => m.from),
        moves.map((m) => m.to),
        refs,
      );
    } catch (e) {
      return json({ error: (e as Error).message }, 422);
    }
    const count = await store.renameMany(space.name, moves, who.email);
    return json({ ok: true, count });
  }

  if (route === "/folders/delete" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as { dir?: unknown } | null;
    const dir = normalizeDir(body?.dir);
    if (!dir) return json({ error: "dir is required" }, 400);
    const all = await store.list(space.name);
    const matched = all.filter((f) => f.path.startsWith(dir));
    if (!matched.length) return json({ ok: true, count: 0 });
    const current = new Map(all.map((f) => [f.path, f.content]));
    for (const f of matched) {
      if (!editable({ repo: space.name, paths: space.paths }, f.path)) {
        return json({ error: `path not editable: ${f.path}` }, 403);
      }
      current.delete(f.path);
    }
    try {
      const refs = space.validate === "proxy" ? await referencedRules(proxy) : undefined;
      validateFolderMutation(
        space.validate,
        current,
        matched.map((f) => f.path),
        [],
        refs,
      );
    } catch (e) {
      return json({ error: (e as Error).message }, 422);
    }
    const count = await store.deleteMany(
      space.name,
      matched.map((f) => ({ path: f.path, version: f.version })),
      who.email,
    );
    return json({ ok: true, count });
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

  // Exports (tar of a space) are what machines download (e.g. dotfiles).
  const exp = url.pathname.match(/^\/ui\/api\/export\/([a-z0-9-]+)\.tar$/);
  const exportable = (env.EXPORT_SPACES || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (exp && req.method === "GET") {
    if (!exportable.includes(exp[1]!)) return json({ error: "space is not exportable" }, 404);
    const files = await new FileStore(env.DB).list(exp[1]!);
    return new Response(tar(files.map((f) => ({ path: f.path, content: f.content }))), {
      headers: { "content-type": "application/x-tar", "content-disposition": `attachment; filename="${exp[1]}.tar"`, ...SECURITY_HEADERS },
    });
  }
  if (who.service) return json({ error: "machines may only download exports" }, 403);

  if (url.pathname.startsWith("/ui/api/")) {
    const route = url.pathname.slice("/ui/api".length);
    if (req.method !== "GET" && req.headers.get("x-portal") !== "1") return json({ error: "missing X-Portal header" }, 403);
    const space = env.SUB_SPACE || "proxy";
    const store = new FileStore(env.DB);
    const proxy = new ProxyStore(env.DB);
    const gh = env.GITHUB_TOKEN ? new GitHub(env.GITHUB_TOKEN, deps.fetch) : undefined;

    if (route === "/check") {
      return checkApi(req, env.VERIFY, space, store, proxy, gh);
    }
    if (route === "/remote-preview") {
      return remotePreviewApi(req, deps.fetch);
    }
    if (route === "/nodes" || route.startsWith("/nodes/")) {
      if (!env.ENCRYPTION_KEY) return json({ error: "ENCRYPTION_KEY is not configured" }, 503);
      return nodesApi(req, route, env.ENCRYPTION_KEY, space, store, proxy, who.email);
    }
    if (route === "/client-defaults") {
      const all = await store.list(space);
      const byPath = new Map(all.map((f) => [f.path, f]));
      if (req.method === "GET") {
        const mihomo = byPath.get("base/mihomo.yaml");
        const singbox = byPath.get("base/singbox.json");
        return json({
          mihomo: {
            content: mihomo?.content ?? DEFAULT_MIHOMO_BASE_YAML,
            customized: !!mihomo,
            version: mihomo?.version ?? 0,
            defaultContent: DEFAULT_MIHOMO_BASE_YAML,
          },
          singbox: {
            content: singbox?.content ?? DEFAULT_SINGBOX_BASE_JSON,
            customized: !!singbox,
            version: singbox?.version ?? 0,
            defaultContent: DEFAULT_SINGBOX_BASE_JSON,
          },
        });
      }
      if (req.method === "PUT" || req.method === "DELETE") {
        const body = (await req.json().catch(() => null)) as { target?: unknown; content?: unknown; baseVersion?: unknown } | null;
        const target = body?.target === "mihomo" || body?.target === "singbox" ? body.target : undefined;
        if (!target) return json({ error: 'target must be "mihomo" or "singbox"' }, 400);
        if (typeof body?.baseVersion !== "number" || !Number.isInteger(body.baseVersion) || body.baseVersion < 0) {
          return json({ error: "baseVersion must be a non-negative integer" }, 400);
        }
        const baseVersion = body.baseVersion;
        const path = target === "mihomo" ? "base/mihomo.yaml" : "base/singbox.json";
        const existing = byPath.get(path);
        const current = new Map(all.map((f) => [f.path, f.content]));
        if (req.method === "PUT") {
          if (typeof body?.content !== "string" || body.content.length > MAX_FILE) {
            return json({ error: "content must be a string up to 256 KB" }, 400);
          }
          current.set(path, body.content);
        } else {
          current.delete(path);
        }
        try {
          validateSpace("proxy", current, path, await referencedRules(proxy));
        } catch (e) {
          return json({ error: (e as Error).message }, 422);
        }
        try {
          if (req.method === "PUT") {
            const version = await store.put(space, path, body!.content as string, baseVersion, who.email);
            return json({ ok: true, version });
          }
          if (!existing) {
            if (baseVersion !== 0) return json({ error: `version conflict: expected ${baseVersion}, current is 0`, version: 0 }, 409);
            return json({ ok: true });
          }
          await store.delete(space, path, baseVersion, who.email);
          return json({ ok: true });
        } catch (e) {
          if (e instanceof ConflictError) return json({ error: e.message, version: e.current }, 409);
          throw e;
        }
      }
      return json({ error: "method not allowed" }, 405);
    }
    if (route === "/subscriptions" || route.startsWith("/subscriptions/")) {
      if (!env.ENCRYPTION_KEY) return json({ error: "ENCRYPTION_KEY is not configured" }, 503);
      return subscriptionsApi(req, url, route, env.DB, env.ENCRYPTION_KEY, space, env.SUB_BASE_URL || url.origin, store, proxy, who.email);
    }
    if (route === "/dotfiles/tokens" || route.startsWith("/dotfiles/tokens/")) {
      if (!env.ENCRYPTION_KEY) return json({ error: "ENCRYPTION_KEY is not configured" }, 503);
      return dotfilesTokensApi(req, route, env.ENCRYPTION_KEY, env.SUB_BASE_URL || url.origin, store, new DotfilesTokenStore(env.DB), who.email);
    }

    const t1 = Date.now();
    let res: Response;
    try {
      res = await api(req, url, env, who);
    } catch (e) {
      res = e instanceof HttpError ? json({ error: e.message }, e.status) : json({ error: "internal error" }, 500);
    }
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
