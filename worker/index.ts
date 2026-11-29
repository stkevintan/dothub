/**
 * Serves pre-rendered subscriptions from KV. It never sees the vault: CI renders the
 * configs (with secrets) and writes them to KV under the keys "mihomo" and "singbox".
 *
 *   GET /<token>/mihomo    (alias: /<token>/clash)
 *   GET /<token>/singbox
 *
 * SUB_TOKENS is a Worker secret, set by CI from the bot-vault item "sub-tokens":
 * comma-separated tokens, one per device/person, so a leaked link can be revoked by removing its token. Anything else answers 404.
 */
export interface Env {
  SUBS: KVNamespace;
  /** Service binding to cfg-portal, which serves /ui (see portal/). */
  PORTAL?: Fetcher;
  SUB_TOKENS: string;
  /** Profile name shown in clients. */
  PROFILE_NAME?: string;
}

const FORMATS: Record<string, { key: string; type: string; ext: string }> = {
  mihomo: { key: "mihomo", type: "text/yaml; charset=utf-8", ext: "yaml" },
  clash: { key: "mihomo", type: "text/yaml; charset=utf-8", ext: "yaml" },
  singbox: { key: "singbox", type: "application/json; charset=utf-8", ext: "json" },
};

const notFound = () => new Response("not found", { status: 404 });

/** Constant-time comparison so response timing doesn't leak token prefixes. */
async function same(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

export async function tokenOk(token: string, configured: string | undefined): Promise<boolean> {
  const tokens = (configured ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length >= 16);
  let ok = false;
  for (const t of tokens) if (await same(token, t)) ok = true;
  return ok;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);
    // The config portal. Exact prefix match only; cfg-portal checks the Access JWT itself.
    if (pathname === "/ui" || pathname.startsWith("/ui/")) return env.PORTAL ? env.PORTAL.fetch(req) : notFound();

    if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });
    const parts = pathname.split("/").filter(Boolean);
    if (parts.length !== 2) return notFound();
    const [token, format] = parts as [string, string];
    const f = FORMATS[format];
    if (!f || !(await tokenOk(token, env.SUB_TOKENS))) return notFound();

    const body = await env.SUBS.get(f.key);
    if (body === null) return new Response("not rendered yet", { status: 503 });

    const name = env.PROFILE_NAME ?? "sub";
    return new Response(req.method === "HEAD" ? null : body, {
      headers: {
        "content-type": f.type,
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${name}.${f.ext}`)}`,
        "profile-update-interval": "12",
        "cache-control": "no-store",
        "x-robots-tag": "noindex",
      },
    });
  },
} satisfies ExportedHandler<Env>;
