/**
 * Single Cloudflare Worker serving both:
 *   - /ui and /ui/*                        Cloudflare Access-protected management portal
 *   - GET /<token>/mihomo (or /clash)      Live-rendered mihomo YAML directly from D1
 *   - GET /<token>/singbox                 Live-rendered sing-box JSON directly from D1
 *   - GET /<token>/lists/<name>.json|.list Local or single-source converted rule sets
 *   - GET /gh/<owner>/<repo>/<ref>/<path>  Cached rule-file mirror (src/mirror.ts)
 *
 * No Bitwarden, no KV cache, no second Worker. Saving in the portal is immediately live.
 */
import { sha256Hex } from "../src/crypto.js";
import {
  isSafeUpstreamUrl,
  LIST_NAME,
  listToMihomo,
  listToSingbox,
  parseClashRuleSet,
  parseRuleSetFile,
  parseSingboxRuleSet,
  tryFastClashPayloadToSingbox,
} from "../src/lists.js";
import { mirrorUpstream } from "../src/mirror.js";
import { NoNodesError } from "../src/render/index.js";
import { handleDotfilesSync } from "../portal/worker/dotfiles.js";
import { handle as handlePortal, type Env as PortalEnv } from "../portal/worker/index.js";
import { ProxyStore, renderSubscriptionLive } from "../portal/worker/proxy-store.js";

export type Env = PortalEnv;

const FORMATS: Record<string, { key: "mihomo" | "singbox"; type: string; ext: string }> = {
  mihomo: { key: "mihomo", type: "text/yaml; charset=utf-8", ext: "yaml" },
  clash: { key: "mihomo", type: "text/yaml; charset=utf-8", ext: "yaml" },
  singbox: { key: "singbox", type: "application/json; charset=utf-8", ext: "json" },
};

const notFound = () => new Response("not found", { status: 404 });
const SRS_PATH = /^\/srs\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.srs$/;

/** Pre-compiled binary `.srs` rule sets deployed as Workers static assets (zero Worker CPU). */
async function srsAsset(pathname: string, origin: string, method: string, env: Env): Promise<Response> {
  if (!SRS_PATH.test(pathname) || !env.ASSETS) return notFound();
  const res = await env.ASSETS.fetch(new Request(new URL(pathname, origin), { method }));
  if (res.status === 404) return notFound();
  if (!res.ok) return new Response("asset error", { status: 502 });
  const headers = new Headers({
    "content-type": "application/octet-stream",
    "cache-control": "public, max-age=3600",
    "x-robots-tag": "noindex",
  });
  const etag = res.headers.get("etag");
  if (etag) headers.set("etag", etag);
  const len = res.headers.get("content-length");
  if (len) headers.set("content-length", len);
  return new Response(method === "HEAD" ? null : res.body, { headers });
}

export const tokenHash = sha256Hex;

/** Rule-file mirror: only the repositories and file types in src/mirror.ts. */
async function mirror(path: string, method: string): Promise<Response> {
  const upstream = mirrorUpstream(path);
  if (!upstream) return notFound();
  const r = await fetch(upstream, { cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 86400, "404": 60, "500-599": 0 } } } as RequestInit);
  if (r.status === 404) return notFound();
  if (!r.ok) return new Response("upstream error", { status: 502 });
  return new Response(method === "HEAD" ? null : r.body, {
    headers: { "content-type": "application/octet-stream", "cache-control": "public, max-age=3600", "x-robots-tag": "noindex" },
  });
}

async function validToken(env: Env, token: string): Promise<boolean> {
  if (token.length < 16 || token.length > 128) return false;
  return (await new ProxyStore(env.DB).findSubByTokenHash(await sha256Hex(token))) !== null;
}

/**
 * Own local rule set or single-source remote rule set converted on the fly for a subscription holder:
 * <name>.json (sing-box source) or <name>.list (mihomo classical text).
 */
async function list(token: string, file: string, method: string, env: Env, ctx?: ExecutionContext): Promise<Response> {
  let decoded: string;
  try {
    decoded = file.split("/").map(decodeURIComponent).join("/");
  } catch {
    return notFound();
  }
  const m = decoded.match(/^(.+)\.(json|list)$/);
  if (!m || !LIST_NAME.test(m[1]!) || !(await validToken(env, token))) return notFound();
  const space = env.SUB_SPACE || "proxy";
  const stmt = env.DB.prepare("SELECT content FROM files WHERE space = ?1 AND path = ?2");
  const yamlRow = await stmt.bind(space, `rule-sets/${m[1]}.yaml`).first<{ content: string }>();
  const jsonRow = yamlRow ? null : await stmt.bind(space, `rule-sets/${m[1]}.json`).first<{ content: string }>();
  const legacyRow = yamlRow || jsonRow ? null : await stmt.bind(space, `lists/${m[1]}.yaml`).first<{ content: string }>();
  const row = yamlRow ?? jsonRow ?? legacyRow;
  if (!row) return notFound();
  let parsed;
  try {
    parsed = parseRuleSetFile(m[1]!, row.content, legacyRow ? "lists" : "rule-sets", jsonRow ? "json" : "yaml");
  } catch {
    return new Response("invalid list", { status: 500 });
  }
  const contentType = m[2] === "json" ? "application/json; charset=utf-8" : "text/plain; charset=utf-8";
  if (parsed.kind === "local") {
    const body = m[2] === "json" ? listToSingbox(parsed) : listToMihomo(parsed);
    return new Response(method === "HEAD" ? null : body, {
      headers: { "content-type": contentType, "cache-control": "private, max-age=300", "x-robots-tag": "noindex" },
    });
  }
  const wantSingbox = m[2] === "json";
  const upstream = wantSingbox ? (!parsed.singbox ? parsed.mihomo : undefined) : !parsed.mihomo ? parsed.singbox : undefined;
  if (!upstream) return notFound();
  if (!isSafeUpstreamUrl(upstream)) return new Response("invalid upstream url", { status: 400 });

  // Cache converted remote rule sets at the Cloudflare edge keyed by upstream + behavior + target
  // format (token-free so all subscriptions share the cached conversion after token validation).
  const edgeCache = typeof caches !== "undefined" && "default" in caches ? (caches as unknown as { default: Cache }).default : null;
  const cacheKey = edgeCache
    ? new Request(
        `https://cache.sub-worker.internal/list-convert/v1?u=${encodeURIComponent(upstream)}&b=${encodeURIComponent(parsed.behavior ?? "")}&f=${m[2]}`,
      )
    : null;
  if (edgeCache && cacheKey && method === "GET") {
    try {
      const hit = await edgeCache.match(cacheKey);
      if (hit) {
        return new Response(hit.body, {
          status: hit.status,
          headers: { "content-type": contentType, "cache-control": "private, max-age=3600", "x-robots-tag": "noindex" },
        });
      }
    } catch {
      // ignore cache errors and fall through to upstream
    }
  }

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

  let body: string | Uint8Array<ArrayBuffer>;
  try {
    if (wantSingbox) {
      const buf = new Uint8Array(await r.arrayBuffer());
      const fast = tryFastClashPayloadToSingbox(buf, parsed.behavior);
      if (fast) {
        body = fast;
      } else {
        const converted = parseClashRuleSet(new TextDecoder().decode(buf), parsed.behavior);
        body = listToSingbox(converted, { compact: true });
      }
    } else {
      const converted = parseSingboxRuleSet(await r.text());
      body = listToMihomo(converted);
    }
  } catch {
    return new Response("upstream rule set could not be converted", { status: 502 });
  }

  const headers = { "content-type": contentType, "cache-control": "private, max-age=3600", "x-robots-tag": "noindex" };
  if (edgeCache && cacheKey) {
    const toCache = new Response(body, {
      headers: { "content-type": contentType, "cache-control": "public, max-age=3600" },
    });
    const put = edgeCache.put(cacheKey, toCache).catch(() => {});
    if (ctx) ctx.waitUntil(put);
    else await put;
  }
  return new Response(body, { headers });
}

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;
    if (pathname === "/ui" || pathname.startsWith("/ui/")) return handlePortal(req, env);

    if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });
    if (pathname.startsWith("/gh/")) return mirror(pathname.slice(4), req.method);
    if (pathname.startsWith("/srs/")) return srsAsset(pathname, url.origin, req.method, env);
    if (pathname.startsWith("/d/")) return handleDotfilesSync(req, url, env.DB, env.SUB_BASE_URL || url.origin);

    const parts = pathname.split("/").filter(Boolean);
    if (parts.length >= 3 && parts[1] === "lists") return list(parts[0]!, parts.slice(2).join("/"), req.method, env, ctx);
    if (parts.length !== 2) return notFound();
    const [token, format] = parts as [string, string];
    const f = FORMATS[format];
    if (!f || token.length < 16 || token.length > 128) return notFound();

    const sub = await new ProxyStore(env.DB).findSubByTokenHash(await sha256Hex(token));
    if (!sub) return notFound();
    if (!env.ENCRYPTION_KEY) return new Response("server not configured", { status: 503 });

    let rendered;
    try {
      rendered = await renderSubscriptionLive(env.DB, env.ENCRYPTION_KEY, env.SUB_SPACE || "proxy", env.SUB_BASE_URL || url.origin, sub, token);
    } catch (e) {
      if (e instanceof NoNodesError) return new Response("no nodes enabled for this subscription", { status: 503 });
      return new Response(`render error: ${(e as Error).message}`, { status: 500 });
    }

    const body = f.key === "singbox" ? rendered.singbox : rendered.mihomo;
    const browser = (req.headers.get("accept") ?? "").includes("text/html");
    return new Response(req.method === "HEAD" ? null : body, {
      headers: {
        "content-type": browser ? "text/plain; charset=utf-8" : f.type,
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(`${sub.name}.${f.ext}`)}`,
        "profile-update-interval": "12",
        "cache-control": "no-store",
        "x-robots-tag": "noindex",
      },
    });
  },
} satisfies ExportedHandler<Env>;
