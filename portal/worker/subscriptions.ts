/**
 * /ui/api/subscriptions (design section 14): each subscription is subscriptions/<name>.yaml in
 * D1 plus a generated token in the bot vault (item sub-<name>). Links are shown to the owner.
 */
import { randomToken, type BitwardenClient } from "@webfuse/bitwarden-sdk";
import { stringify } from "yaml";
import { parseNodeValue } from "../../src/clash.js";
import { SUB_NAME, parseSubscription, rulesPath, selectNodes, subPath, subscriptionSchema, tokenItem, type Subscription } from "../../src/subscriptions.js";
import type { GitHub } from "./github.js";
import { syncSubscriptionsToKv } from "./kv-publish.js";
import { type SecretsEnv } from "./secrets.js";
import { ConflictError, type FileStore } from "./store.js";
import { validateSpace } from "./validate.js";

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

/** Node names from the vault (items with the node prefix), in vault order. */
async function nodeNames(vault: BitwardenClient, prefix: string): Promise<string[]> {
  const out: string[] = [];
  for (const i of await vault.getAll((n) => n.startsWith(prefix))) {
    try {
      out.push(parseNodeValue(i.login?.password ?? "", i.name.slice(prefix.length)).name);
    } catch {
      // Broken links show up on the Secrets page; they cannot be selected.
    }
  }
  return out;
}

function body(sub: Subscription): string {
  const clean = subscriptionSchema.parse(sub);
  const nodes = clean.nodes && Object.fromEntries(Object.entries(clean.nodes).filter(([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && !v.length)));
  return stringify({ rules: clean.rules, ...(nodes && Object.keys(nodes).length ? { nodes } : {}) });
}

export async function subscriptionsApi(
  req: Request,
  route: string,
  env: SecretsEnv & { SUB_SPACE?: string },
  store: FileStore,
  vault: BitwardenClient,
  gh: GitHub | undefined,
  who: string,
): Promise<Response> {
  const space = env.SUB_SPACE || "proxy";
  const prefix = env.NODE_PREFIX || "node-";
  const base = (env.SUB_BASE_URL ?? "").replace(/\/+$/, "");
  const files = await store.list(space);
  const byPath = new Map(files.map((f) => [f.path, f]));
  const rules = files.filter((f) => f.path.startsWith("rules/") && f.path.endsWith(".yaml")).map((f) => f.path.slice(6, -5));

  // Validate the whole space with a change applied, as file saves do.
  const check = (path: string, content: string | undefined) => {
    const m = new Map(files.map((f) => [f.path, f.content]));
    if (content === undefined) m.delete(path);
    else m.set(path, content);
    validateSpace("proxy", m, path);
  };

  if (route === "/subscriptions" && req.method === "GET") {
    const names = await nodeNames(vault, prefix);
    const tokens = new Map((await vault.getAll((n) => n.startsWith("sub-"))).map((i) => [i.name, i.login?.password]));
    const subs: SubscriptionView[] = [];
    for (const f of files.filter((f) => f.path.startsWith("subscriptions/") && f.path.endsWith(".yaml"))) {
      const name = f.path.slice(14, -5);
      try {
        const sub = parseSubscription(f.content);
        const sel = selectNodes(names.map((n) => ({ name: n })), sub.nodes);
        const token = tokens.get(tokenItem(name));
        subs.push({
          name,
          version: f.version,
          rules: sub.rules,
          nodes: sub.nodes,
          matched: sel.nodes.map((n) => n.name),
          unknown: sel.unknown,
          links: token ? { mihomo: `${base}/${token}/mihomo`, singbox: `${base}/${token}/singbox` } : undefined,
        });
      } catch (e) {
        subs.push({ name, version: f.version, rules: "", nodes: undefined, matched: [], unknown: [], error: (e as Error).message });
      }
    }
    return json({ rules, nodes: names, subscriptions: subs });
  }

  const m = route.match(/^\/subscriptions(?:\/([^/]+))?(\/token)?$/);
  if (!m) return json({ error: "not found" }, 404);
  const input = (await req.json().catch(() => ({}))) as { name?: unknown; rules?: unknown; nodes?: unknown; baseVersion?: unknown };
  const name = m[1] ? decodeURIComponent(m[1]) : typeof input.name === "string" ? input.name.trim().toLowerCase() : "";
  if (!SUB_NAME.test(name)) return json({ error: "name: lower-case letters, digits and -, up to 40 characters" }, 400);
  const path = subPath(name);

  const parsed = () => {
    const r = subscriptionSchema.safeParse({ rules: input.rules ?? "default", nodes: input.nodes ?? undefined });
    if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    if (!byPath.has(rulesPath(r.data.rules))) throw new Error(`rule set "${r.data.rules}" does not exist`);
    return body(r.data);
  };

  const syncKv = async () => (await syncSubscriptionsToKv(env, store, vault)).status;

  try {
    if (!m[1] && req.method === "POST") {
      if (byPath.has(path)) return json({ error: `subscription "${name}" already exists` }, 409);
      const text = parsed();
      check(path, text);
      const version = await store.put(space, path, text, 0, who);
      await vault.setValue(tokenItem(name), randomToken(32));
      return json({ ok: true, name, version, publish: await syncKv() });
    }
    if (m[1] && !m[2] && req.method === "PUT") {
      const text = parsed();
      check(path, text);
      const version = await store.put(space, path, text, Number(input.baseVersion ?? byPath.get(path)?.version ?? 0), who);
      // A subscription made before tokens existed (or whose token was lost) gets one now.
      if (!(await vault.list()).some((i) => i.name === tokenItem(name))) await vault.setValue(tokenItem(name), randomToken(32));
      return json({ ok: true, name, version, publish: await syncKv() });
    }
    if (m[1] && m[2] && req.method === "POST") {
      if (!byPath.has(path)) return json({ error: "no such subscription" }, 404);
      await vault.setValue(tokenItem(name), randomToken(32));
      return json({ ok: true, name, publish: await syncKv() });
    }
    if (m[1] && !m[2] && req.method === "DELETE") {
      const f = byPath.get(path);
      if (!f) return json({ error: "no such subscription" }, 404);
      await store.delete(space, path, f.version, who);
      await vault.delete(tokenItem(name));
      return json({ ok: true, publish: await syncKv() });
    }
  } catch (e) {
    if (e instanceof ConflictError) return json({ error: e.message, version: e.current }, 409);
    if (e instanceof Error && !("status" in e)) return json({ error: e.message }, 422);
    throw e;
  }
  return json({ error: "method not allowed" }, 405);
}
