/**
 * On-demand remote rule-set preview for the management portal.
 * Fetches a public https:// upstream URL (rejecting binary .srs / .mrs files and private hosts),
 * streams up to MAX_PREVIEW_BYTES, and returns UTF-8 text for read-only display in Monaco.
 */
import { isSafeUpstreamUrl } from "../../src/lists.js";
import type { Fetch } from "./github.js";

export const MAX_PREVIEW_BYTES = 1024 * 1024; // 1 MiB

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS },
  });

/** Returns the unsupported binary extension (".srs" or ".mrs") if the URL points to a binary rule set. */
export function unsupportedBinaryExt(u: string): ".srs" | ".mrs" | undefined {
  try {
    const p = new URL(u).pathname.toLowerCase();
    if (p.endsWith(".srs")) return ".srs";
    if (p.endsWith(".mrs")) return ".mrs";
  } catch {
    // invalid URL handled separately
  }
  return undefined;
}

function looksBinary(bytes: Uint8Array): boolean {
  const sample = Math.min(bytes.length, 8192);
  for (let i = 0; i < sample; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

async function readBounded(res: Response, limit: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > limit) return { bytes: buf.subarray(0, limit), truncated: true };
    return { bytes: buf, truncated: false };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      if (total + value.length > limit) {
        const remain = limit - total;
        if (remain > 0) {
          chunks.push(value.subarray(0, remain));
          total += remain;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return { bytes: out, truncated };
}

export async function remotePreviewApi(req: Request, fetchFn: Fetch): Promise<Response> {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  const body = (await req.json().catch(() => null)) as { url?: unknown; force?: unknown } | null;
  const rawUrl = typeof body?.url === "string" ? body.url.trim() : "";
  const force = body?.force === true;

  if (!rawUrl || !isSafeUpstreamUrl(rawUrl)) {
    return json({ error: "url must be a public https:// URL" }, 400);
  }
  const binExt = unsupportedBinaryExt(rawUrl);
  if (binExt) {
    return json({ error: `Binary rule-set format (${binExt}) is not supported for preview` }, 415);
  }

  let upstreamRes: Response;
  try {
    const init: RequestInit = force
      ? ({
          headers: { "cache-control": "no-cache", pragma: "no-cache" },
          cf: { cacheEverything: false, cacheTtl: 0 },
        } as RequestInit)
      : ({
          cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 3600, "404": 60, "500-599": 0 } },
        } as RequestInit);
    upstreamRes = await fetchFn(rawUrl, init);
  } catch (e) {
    return json({ error: `failed to fetch upstream: ${(e as Error).message}` }, 502);
  }

  if (!upstreamRes.ok) {
    return json({ error: `upstream returned HTTP ${upstreamRes.status}` }, 502);
  }

  const contentType = upstreamRes.headers.get("content-type") ?? "";
  const { bytes, truncated } = await readBounded(upstreamRes, MAX_PREVIEW_BYTES);
  if (looksBinary(bytes)) {
    return json({ error: "Binary file content is not supported for preview" }, 415);
  }

  let content = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (truncated) {
    const lastNl = content.lastIndexOf("\n");
    if (lastNl > 0) content = content.slice(0, lastNl + 1);
  }

  return json({
    url: rawUrl,
    status: upstreamRes.status,
    contentType,
    content,
    bytes: bytes.length,
    truncated,
    fetchedAt: new Date().toISOString(),
  });
}
