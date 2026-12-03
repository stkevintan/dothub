/**
 * /ui/api/subscriptions: structured subscriptions in D1 (proxy_subscriptions).
 * Subscriptions are rendered on the fly when clients fetch /<token>/mihomo or /<token>/singbox;
 * no KV cache or CI publish step is needed.
 */
import { SUB_NAME, rulesPath, selectNodes, subscriptionSchema, type Subscription } from "../../src/subscriptions.js";
import { ProxyStore, renderSubscriptionLive } from "./proxy-store.js";
import { ConflictError, type FileStore } from "./store.js";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export interface SubscriptionView {
  name: string;
  version: number;
  rules: string;
  nodes: Subscription["nodes"];
  matched: string[];
  unknown: string[];
  links?: { mihomo: string; singbox: string };
  error?: string;
}

export async function subscriptionsApi(
  req: Request,
  url: URL,
  route: string,
  db: D1Database,
  secret: string,
  space: string,
  baseUrl: string,
  store: FileStore,
  proxy: ProxyStore,
  who: string,
): Promise<Response> {
  const base = baseUrl.replace(/\/+$/, "");
  const files = await store.list(space);
  const byPath = new Map(files.map((f) => [f.path, f]));
  const rules = files
    .filter((f) => f.path.startsWith("rules/") && f.path.endsWith(".yaml"))
    .map((f) => f.path.slice(6, -5))
    .sort();

  if (route === "/subscriptions" && req.method === "GET") {
    const allNodes = await proxy.listNodes();
    const enabledNodes = allNodes.filter((n) => n.enabled);
    const allTags = [...new Set(allNodes.flatMap((n) => n.tags))].sort();
    const subs: SubscriptionView[] = [];
    for (const s of await proxy.listSubs()) {
      try {
        const sel = selectNodes(enabledNodes, s.nodes);
        const token = await proxy.decryptToken(secret, s);
        subs.push({
          name: s.name,
          version: s.version,
          rules: s.rules,
          nodes: s.nodes,
          matched: sel.nodes.map((n) => n.name),
          unknown: sel.unknown,
          links: { mihomo: `${base}/${token}/mihomo`, singbox: `${base}/${token}/singbox` },
          error: byPath.has(rulesPath(s.rules)) ? undefined : `rule set "${s.rules}" does not exist`,
        });
      } catch (e) {
        subs.push({ name: s.name, version: s.version, rules: s.rules, nodes: s.nodes, matched: [], unknown: [], error: (e as Error).message });
      }
    }
    return json({
      rules,
      nodes: allNodes.map(({ name, tags, enabled }) => ({ name, tags, enabled })),
      tags: allTags,
      subscriptions: subs,
    });
  }

  const m = route.match(/^\/subscriptions(?:\/([^/]+))?(\/token|\/preview)?$/);
  if (!m) return json({ error: "not found" }, 404);

  if (m[1] && m[2] === "/preview" && req.method === "GET") {
    const name = decodeURIComponent(m[1]);
    const sub = await proxy.getSub(name);
    if (!sub) return json({ error: "no such subscription" }, 404);
    const fmt = url.searchParams.get("format") === "singbox" ? "singbox" : "mihomo";
    try {
      const token = await proxy.decryptToken(secret, sub);
      const rendered = await renderSubscriptionLive(db, secret, space, base, sub, token);
      return json({
        name: sub.name,
        format: fmt,
        content: fmt === "singbox" ? rendered.singbox : rendered.mihomo,
        warnings: rendered.warnings,
      });
    } catch (e) {
      return json({ error: (e as Error).message }, 422);
    }
  }

  const input = (await req.json().catch(() => ({}))) as { name?: unknown; rules?: unknown; nodes?: unknown; baseVersion?: unknown };
  const name = m[1] ? decodeURIComponent(m[1]) : typeof input.name === "string" ? input.name.trim() : "";
  if (!SUB_NAME.test(name)) {
    return json({ error: 'name: 1–64 characters, not "." or "..", and cannot contain / \\ < > : " | ? * or control characters' }, 400);
  }

  const parseInput = (): Subscription => {
    const r = subscriptionSchema.safeParse({ rules: input.rules ?? "default", nodes: input.nodes ?? undefined });
    if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    if (!byPath.has(rulesPath(r.data.rules))) throw new Error(`rule set "${r.data.rules}" does not exist`);
    // Validate regexes eagerly.
    selectNodes([], r.data.nodes);
    return r.data;
  };

  try {
    if (!m[1] && req.method === "POST") {
      if (await proxy.getSub(name)) return json({ error: `subscription "${name}" already exists` }, 409);
      const sub = parseInput();
      const created = await proxy.createSub(secret, name, sub.rules, sub.nodes, who);
      return json({ ok: true, name, version: created.sub.version }, 201);
    }
    if (m[1] && !m[2] && req.method === "PUT") {
      const sub = parseInput();
      const cur = await proxy.getSub(name);
      if (!cur) return json({ error: "no such subscription" }, 404);
      const version = await proxy.updateSub(name, sub.rules, sub.nodes, Number(input.baseVersion ?? cur.version), who);
      return json({ ok: true, name, version });
    }
    if (m[1] && m[2] === "/token" && req.method === "POST") {
      await proxy.rotateSubToken(secret, name, who);
      return json({ ok: true, name });
    }
    if (m[1] && !m[2] && req.method === "DELETE") {
      const deleted = await proxy.deleteSub(name);
      if (!deleted) return json({ error: "no such subscription" }, 404);
      return json({ ok: true });
    }
  } catch (e) {
    if (e instanceof ConflictError) return json({ error: e.message, version: e.current }, e.current === 0 ? 404 : 409);
    if (e instanceof Error && !("status" in e)) return json({ error: e.message }, 422);
    throw e;
  }
  return json({ error: "method not allowed" }, 405);
}
