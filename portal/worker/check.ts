/**
 * /ui/api/check: on-demand real client (sing-box / mihomo) verification for a single
 * subscription or routing profile via GitHub Actions (verify-profile.yml).
 */
import type { GitHub } from "./github.js";
import type { ProxyStore } from "./proxy-store.js";
import type { FileStore } from "./store.js";

const SUB_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const RULES_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}(\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}){0,5}$/;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

function workflowCfg(raw: string | undefined): { repo: string; workflow: string; ref: string } | undefined {
  try {
    const c = JSON.parse(raw || "null") as { repo?: string; workflow?: string; ref?: string } | null;
    return c?.repo && c.workflow && c.ref ? { repo: c.repo, workflow: c.workflow, ref: c.ref } : undefined;
  } catch {
    return undefined;
  }
}

export async function checkApi(
  req: Request,
  verifyRaw: string | undefined,
  space: string,
  store: FileStore,
  proxy: ProxyStore,
  gh: GitHub | undefined,
): Promise<Response> {
  const c = workflowCfg(verifyRaw);
  if (!c || !gh) return json({ error: "profile verification is not configured" }, 503);
  if (req.method === "GET") return json({ runs: await gh.runs(c.repo, c.workflow, c.ref, 10) });
  if (req.method === "POST") {
    const body = (await req.json().catch(() => null)) as { kind?: unknown; name?: unknown } | null;
    const kind = body?.kind === "subscription" || body?.kind === "rules" ? body.kind : undefined;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const validName = kind === "subscription" ? SUB_NAME.test(name) : kind === "rules" ? RULES_NAME.test(name) : false;
    if (!kind || !validName) return json({ error: "kind (subscription|rules) and valid name are required" }, 400);
    if (kind === "subscription") {
      if (!(await proxy.getSub(name))) return json({ error: `no such subscription: ${name}` }, 404);
    } else {
      if (!(await store.get(space, `rules/${name}.yaml`))) return json({ error: `no such rules: ${name}` }, 404);
    }
    try {
      await gh.dispatch(c.repo, c.workflow, c.ref, { kind, name });
      return json({ ok: true, kind, name });
    } catch (e) {
      return json({ error: `failed: ${(e as Error).message}` }, 502);
    }
  }
  return json({ error: "method not allowed" }, 405);
}
