/**
 * Serves pre-rendered subscriptions from KV (design section 14). It never sees the vault or
 * a plain token: CI writes, per subscription,
 *   t:<sha256(token)>     -> subscription name
 *   s:<name>:mihomo       -> rendered mihomo YAML
 *   s:<name>:singbox      -> rendered sing-box JSON
 *
 *   GET /<token>/mihomo    (alias: /<token>/clash)
 *   GET /<token>/singbox
 *
 * The token alone selects the subscription. GET /keys/<group> serves public SSH keys.
 * GET /gh/<owner>/<repo>/<ref>/<path> mirrors rule files (src/mirror.ts), cached for a day.
 * GET /<token>/lists/<name>.json | .list serves an own list (lists/<name>.yaml in D1, design
 * section 16) as a sing-box source rule set or mihomo classical text, to subscription holders.
 * Anything else answers 404.
 * /ui and /ui/* go to the config portal (service binding).
 */
import { mirrorUpstream } from "../src/mirror.js";
import { isSafeUpstreamUrl, LIST_NAME, listToMihomo, listToSingbox, parseClashRuleSet, parseRuleSetFile, parseSingboxRuleSet } from "../src/lists.js";

export interface Env {
  SUBS: KVNamespace;
  /** The config store (portal D1); only public keys are read from it (space "ssh"). */
  DB?: D1Database;
  /** Service binding to cfg-portal, which serves /ui (see portal/). */
  PORTAL?: Fetcher;
}

const FORMATS: Record<string, { key: string; type: string; ext: string }> = {
  mihomo: { key: "mihomo", type: "text/yaml; charset=utf-8", ext: "yaml" },
  clash: { key: "mihomo", type: "text/yaml; charset=utf-8", ext: "yaml" },
  singbox: { key: "singbox", type: "application/json; charset=utf-8", ext: "json" },
};

const notFound = () => new Response("not found", { status: 404 });

/** Rule-file mirror: only the repositories and file types in src/mirror.ts. */
async function mirror(path: string, method: string): Promise<Response> {
  const upstream = mirrorUpstream(path);
  if (!upstream) return notFound();
  // Cache successes for a day; a missing file only briefly, errors not at all.
  const r = await fetch(upstream, { cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 86400, "404": 60, "500-599": 0 } } } as RequestInit);
  if (r.status === 404) return notFound();
  if (!r.ok) return new Response("upstream error", { status: 502 });
  return new Response(method === "HEAD" ? null : r.body, {
    headers: { "content-type": "application/octet-stream", "cache-control": "public, max-age=3600", "x-robots-tag": "noindex" },
  });
}

export async function tokenHash(token: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const validToken = async (env: Env, token: string) =>
  token.length >= 16 && token.length <= 128 && (await env.SUBS.get(`t:${await tokenHash(token)}`)) !== null;

/**
 * An own list or single-source remote rule set converted on the fly for a subscription holder:
 * <name>.json (sing-box source) or <name>.list (mihomo classical text).
 */
async function list(token: string, file: string, method: string, env: Env): Promise<Response> {
  const m = file.match(/^(.+)\.(json|list)$/);
  if (!m || !LIST_NAME.test(m[1]!) || !env.DB || !(await validToken(env, token))) return notFound();
  const stmt = env.DB.prepare("SELECT content FROM files WHERE space = 'proxy' AND path = ?1");
  const row =
    (await stmt.bind(`rule-sets/${m[1]}.yaml`).first<{ content: string }>()) ??
    (await stmt.bind(`lists/${m[1]}.yaml`).first<{ content: string }>());
  if (!row) return notFound();
  let parsed;
  try {
    parsed = parseRuleSetFile(m[1]!, row.content);
  } catch {
    // Saving checks lists; this only happens if D1 was written another way.
    return new Response("invalid list", { status: 500 });
  }
  const contentType = m[2] === "json" ? "application/json; charset=utf-8" : "text/plain; charset=utf-8";
  if (parsed.kind === "local") {
    const body = m[2] === "json" ? listToSingbox(parsed) : listToMihomo(parsed);
    return new Response(method === "HEAD" ? null : body, {
      headers: { "content-type": contentType, "cache-control": "private, max-age=300", "x-robots-tag": "noindex" },
    });
  }
  // Single-source remote rule set: convert the provided upstream into the missing client's format.
  const wantSingbox = m[2] === "json";
  const upstream = wantSingbox ? (!parsed.singbox ? parsed.mihomo : undefined) : !parsed.mihomo ? parsed.singbox : undefined;
  if (!upstream) return notFound();
  if (!isSafeUpstreamUrl(upstream)) return new Response("invalid upstream url", { status: 400 });
  const r = await fetch(upstream, {
    cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 86400, "404": 60, "500-599": 0 } },
  } as RequestInit);
  if (r.status === 404) return notFound();
  if (!r.ok) return new Response("upstream error", { status: 502 });
  if (method === "HEAD") {
    return new Response(null, {
      headers: { "content-type": contentType, "cache-control": "private, max-age=3600", "x-robots-tag": "noindex" },
    });
  }
  const raw = await r.text();
  let body: string;
  try {
    const converted = wantSingbox ? parseClashRuleSet(raw, parsed.behavior) : parseSingboxRuleSet(raw);
    body = wantSingbox ? listToSingbox(converted) : listToMihomo(converted);
  } catch {
    return new Response("upstream rule set could not be converted", { status: 502 });
  }
  return new Response(body, {
    headers: { "content-type": contentType, "cache-control": "private, max-age=3600", "x-robots-tag": "noindex" },
  });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);
    // The config portal. Exact prefix match only; cfg-portal checks the Access JWT itself.
    if (pathname === "/ui" || pathname.startsWith("/ui/")) return env.PORTAL ? env.PORTAL.fetch(req) : notFound();

    if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });

    // Public SSH keys, like github.com/<user>.keys: /keys/<group>
    const keys = pathname.match(/^\/keys\/([a-z0-9][a-z0-9-]{0,39})$/);
    if (keys && env.DB) {
      const row = await env.DB.prepare("SELECT content FROM files WHERE space = 'ssh' AND path = ?1").bind(`keys/${keys[1]}.keys`).first<{ content: string }>();
      if (!row) return notFound();
      const body = row.content
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
        .join("\n");
      return new Response(req.method === "HEAD" ? null : body + "\n", { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "max-age=60" } });
    }
    if (pathname.startsWith("/gh/")) return mirror(pathname.slice(4), req.method);

    const parts = pathname.split("/").filter(Boolean);
    if (parts.length === 3 && parts[1] === "lists") return list(parts[0]!, parts[2]!, req.method, env);
    if (parts.length !== 2) return notFound();
    const [token, format] = parts as [string, string];
    const f = FORMATS[format];
    if (!f || token.length < 16 || token.length > 128) return notFound();

    const name = await env.SUBS.get(`t:${await tokenHash(token)}`);
    if (!name) return notFound();
    const body = await env.SUBS.get(`s:${name}:${f.key}`);
    if (body === null) return new Response("not rendered yet", { status: 503 });

    // Shown in a browser rather than downloaded: inline, and plain text where a page is asked for
    // (browsers download text/yaml). Clients still take the profile name from the filename.
    const browser = (req.headers.get("accept") ?? "").includes("text/html");
    return new Response(req.method === "HEAD" ? null : body, {
      headers: {
        "content-type": browser ? "text/plain; charset=utf-8" : f.type,
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(`${name}.${f.ext}`)}`,
        "profile-update-interval": "12",
        "cache-control": "no-store",
        "x-robots-tag": "noindex",
      },
    });
  },
} satisfies ExportedHandler<Env>;
