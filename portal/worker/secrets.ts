/**
 * /ui/api/secrets: manage the bot vault's items. Values are write-only: no route returns one.
 */
import { parse } from "yaml";
import { BitwardenClient, BitwardenError, randomToken, type ItemSummary } from "@webfuse/bitwarden-sdk";
import { mergeSecrets, nodeValue, parseNodeValue, parsePasted, redact } from "../../src/clash.js";
import { describeNode } from "../../src/links.js";
import { nodeSchema } from "../../src/schema.js";
import { REF, listRefs } from "../../src/secrets.js";
import type { GitHub } from "./github.js";
import { syncSubscriptionsToKv } from "./kv-publish.js";
import type { FileStore } from "./store.js";

export interface SecretsEnv {
  BW_SERVER?: string;
  BW_DEVICE_ID?: string;
  BW_EMAIL?: string;
  BW_LOGIN_HASH?: string;
  BW_USER_KEY?: string;
  /** JSON: { space, files: string[], always: string[] } — where the config's ${bw:…} refs live. */
  SECRET_REFS?: string;
  /** Item-name prefix of share-link nodes (config/nodes.yaml vault_nodes.prefix). */
  NODE_PREFIX?: string;
  /** JSON: { repo, workflow, ref } — optional full CI publish workflow (manual trigger). */
  PUBLISH?: string;
  /** JSON: { repo, workflow, ref } — on-demand per-profile sing-box / mihomo check workflow. */
  VERIFY?: string;
  /** Public base of the subscription links, e.g. https://sub.divcat.net */
  SUB_BASE_URL?: string;
  /** Proxy space name in D1 (default: "proxy"). */
  SUB_SPACE?: string;
  /** Live rendered subscriptions KV namespace (shared with sub-worker). */
  SUBS?: KVNamespace;
}

export const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_VALUE = 10 * 1024;

export interface Need {
  ref: string;
  item: string;
  field?: string;
  present: boolean;
}

let cached: { creds: string; fetchImpl: typeof fetch; vault: BitwardenClient } | undefined;

export function vaultFrom(env: SecretsEnv, fetchImpl: typeof fetch): BitwardenClient | undefined {
  if (!env.BW_SERVER || !env.BW_EMAIL || !env.BW_LOGIN_HASH || !env.BW_USER_KEY) return undefined;
  const creds = `${env.BW_SERVER}|${env.BW_EMAIL}|${env.BW_LOGIN_HASH}|${env.BW_USER_KEY}`;
  // One client per isolate, so its access token is reused across requests (logins are slow
  // and Warden rate-limits them).
  if (cached?.creds !== creds || cached.fetchImpl !== fetchImpl) {
    const vault = BitwardenClient.fromKeys({
      server: env.BW_SERVER,
      device: { id: env.BW_DEVICE_ID || "33cfa640-bc3c-4420-9076-c699ea888bf0", name: "cfg-portal" },
      keys: { email: env.BW_EMAIL, loginHash: env.BW_LOGIN_HASH, userKey: env.BW_USER_KEY },
      fetch: fetchImpl,
    });
    cached = { creds, fetchImpl, vault };
  }
  return cached.vault;
}

/** All config files of a space (the D1 store). */
export type ListFiles = (space: string) => Promise<{ path: string; content: string }[]>;

/**
 * Items the portal manages itself: shown, never edited or deleted from the Secrets list.
 * portal-github-token and portal-selftest belong to CI; sub-* are subscription tokens
 * (managed on the Subscriptions page).
 */
export function isProtected(name: string): boolean {
  return name === "portal-github-token" || name === "portal-selftest" || name.startsWith("sub-");
}

/** Every ${bw:…} the config uses, plus the always-needed items, with whether it exists. */
export async function needs(env: SecretsEnv, list: ListFiles | undefined, items: ItemSummary[]): Promise<Need[]> {
  const cfg = JSON.parse(env.SECRET_REFS || "{}") as { space?: string; prefixes?: string[]; always?: string[] };
  const refs = new Set<string>((cfg.always ?? []).map((i) => `\${bw:${i}}`));
  if (list && cfg.space)
    for (const f of await list(cfg.space)) {
      if (!(cfg.prefixes ?? []).some((p) => f.path.startsWith(p))) continue;
      try {
        for (const r of listRefs(parse(f.content))) refs.add(r);
      } catch {
        // A missing or unparsable file contributes no refs; the editor shows its errors.
      }
    }
  const byName = new Map(items.map((i) => [i.name, i]));
  return [...refs].map((ref) => {
    const m = [...ref.matchAll(REF)][0]!;
    const item = m[1]!.trim();
    const field = m[2]?.trim();
    const it = byName.get(item);
    const present = !!it && (field && !["password", "username", "notes", "uri"].includes(field) ? it.fieldNames.includes(field) : it.hasPassword);
    return { ref, item, field, present };
  });
}

type PublishResult = "started" | "not configured" | `failed: ${string}`;

function workflowCfg(raw: string | undefined): { repo: string; workflow: string; ref: string } | undefined {
  try {
    const c = JSON.parse(raw || "null") as { repo?: string; workflow?: string; ref?: string } | null;
    return c?.repo && c.workflow && c.ref ? { repo: c.repo, workflow: c.workflow, ref: c.ref } : undefined;
  } catch {
    return undefined;
  }
}

/** Ask CI to render, check with real clients and publish. Never throws. */
export async function publish(env: SecretsEnv, gh: GitHub | undefined): Promise<PublishResult> {
  const c = workflowCfg(env.PUBLISH);
  if (!c || !gh) return "not configured";
  try {
    await gh.dispatch(c.repo, c.workflow, c.ref);
    return "started";
  } catch (e) {
    return `failed: ${(e as Error).message}`;
  }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export async function secretsApi(
  req: Request,
  route: string,
  env: SecretsEnv,
  fetchImpl: typeof fetch,
  gh?: GitHub,
  list?: ListFiles,
  store?: FileStore,
): Promise<Response> {
  if (route === "/publish") {
    const c = workflowCfg(env.PUBLISH);
    if (!c || !gh) return json({ error: "publishing is not configured" }, 503);
    if (req.method === "POST") {
      const r = await publish(env, gh);
      return r === "started" ? json({ ok: true }) : json({ error: r }, 502);
    }
    if (req.method === "GET") return json({ runs: await gh.runs(c.repo, c.workflow, c.ref) });
    return json({ error: "method not allowed" }, 405);
  }
  if (route === "/check") {
    const c = workflowCfg(env.VERIFY);
    if (!c || !gh) return json({ error: "profile verification is not configured" }, 503);
    if (req.method === "GET") return json({ runs: await gh.runs(c.repo, c.workflow, c.ref, 10) });
    if (req.method === "POST") {
      const body = (await req.json().catch(() => null)) as { kind?: unknown; name?: unknown } | null;
      const kind = body?.kind === "subscription" || body?.kind === "rules" ? body.kind : undefined;
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!kind || !NAME.test(name)) return json({ error: "kind (subscription|rules) and valid name are required" }, 400);
      if (store) {
        const space = env.SUB_SPACE || "proxy";
        const file = kind === "subscription" ? `subscriptions/${name}.yaml` : `rules/${name}.yaml`;
        if (!(await store.get(space, file))) return json({ error: `no such ${kind}: ${name}` }, 404);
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
  const vault = vaultFrom(env, fetchImpl);
  if (!vault) return json({ error: "vault is not configured (run the deploy to bootstrap it)" }, 503);
  const syncKv = async () => (store ? (await syncSubscriptionsToKv(env, store, vault)).status : "skipped");
  try {
    if (route === "/secrets" && req.method === "GET") {
      const items = await vault.list();
      return json({ items: items.map((i) => ({ ...i, protected: isProtected(i.name) })), needs: await needs(env, list, items) });
    }
    const prefix = env.NODE_PREFIX || "node-";
    const nodeErr = (r: { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } }) =>
      r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    /** Display names of all nodes, and the vault item names in use. */
    const nodeIndex = async () => {
      const names = new Set<string>();
      for (const i of await vault.getAll((n) => n.startsWith(prefix))) {
        try {
          names.add(parseNodeValue(i.login?.password ?? "", i.name.slice(prefix.length)).name);
        } catch {
          // unreadable nodes are listed with their error elsewhere
        }
      }
      return { names, items: new Set((await vault.list()).map((i) => i.name)) };
    };
    /** Names a node must not take: groups of every rule set and the built-in targets. */
    const reservedNames = async () => {
      const out = new Set(["DIRECT", "REJECT"]);
      const cfg = JSON.parse(env.SECRET_REFS || "{}") as { space?: string };
      if (list && cfg.space)
        for (const f of await list(cfg.space)) {
          if (!f.path.startsWith("rules/")) continue;
          try {
            for (const g of ((parse(f.content) ?? {}) as { groups?: { name?: string }[] }).groups ?? []) if (g.name) out.add(g.name);
          } catch {
            // an invalid rule set is reported by the editor
          }
        }
      return out;
    };
    /** A vault item name for a display name: readable when possible, unique always. */
    const itemFor = async (name: string, items: Set<string>) => {
      const slug = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
      const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name)))]
        .slice(0, 4)
        .map((x) => x.toString(16).padStart(2, "0"))
        .join("");
      for (const candidate of [slug, slug ? `${slug}-${hash}` : hash, `${hash}-${items.size}`]) if (candidate && !items.has(prefix + candidate)) return prefix + candidate;
      return prefix + `${hash}-${Date.now()}`;
    };

    if (route === "/nodes" && req.method === "GET") {
      // Summaries only (type, server, port): values are decrypted here and never returned.
      const nodes = [];
      for (const i of await vault.getAll((n) => n.startsWith(prefix))) {
        try {
          nodes.push({ item: i.name, ...describeNode(parseNodeValue(i.login?.password ?? "", i.name.slice(prefix.length))) });
        } catch (e) {
          nodes.push({ item: i.name, error: (e as Error).message });
        }
      }
      return json({ prefix, nodes });
    }
    const one = route.match(/^\/nodes\/([^/]+)$/);
    if (one && req.method === "GET") {
      // For the edit form: everything except the credentials (password, uuid, obfs password).
      const item = decodeURIComponent(one[1]!);
      if (!item.startsWith(prefix)) return json({ error: "not a node" }, 404);
      const it = await vault.get(item);
      if (!it) return json({ error: "no such node" }, 404);
      try {
        return json({ item, node: redact(parseNodeValue(it.login?.password ?? "", item.slice(prefix.length))) });
      } catch (e) {
        // The stored value no longer parses (e.g. a setting that is now refused): the form opens
        // empty so the node can be entered again in full.
        return json({ error: (e as Error).message, broken: true }, 422);
      }
    }
    if (route === "/nodes" && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as { node?: unknown; text?: unknown; link?: unknown; name?: unknown } | null;
      if (!body) return json({ error: "invalid JSON" }, 400);
      const { names, items } = await nodeIndex();
      const reserved = await reservedNames();
      const clash = (name: string) =>
        names.has(name) ? `a node named "${name}" already exists (edit it instead)` : reserved.has(name) ? `"${name}" is the name of a group or a built-in target` : undefined;
      // Form: one node in this project's format.
      if (body.node !== undefined) {
        const r = nodeSchema.safeParse(body.node);
        if (!r.success) return json({ error: nodeErr(r) }, 400);
        const problem = clash(r.data.name);
        if (problem) return json({ error: problem }, 409);
        const item = await itemFor(r.data.name, items);
        await vault.setValue(item, nodeValue(r.data));
        return json({ ok: true, added: [{ item, ...describeNode(r.data) }], errors: [], publish: await syncKv() });
      }
      // Import: share links (one per line) or clash YAML (a proxy, a list, or a whole config).
      const text = typeof body.text === "string" ? body.text : typeof body.link === "string" ? body.link : undefined;
      if (text === undefined || text.length > 256 * 1024) return json({ error: "send node, or text up to 256 KB" }, 400);
      const fallback = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
      const { nodes, errors } = parsePasted(text, fallback);
      const added = [];
      const writes = [];
      for (const { node, value } of nodes) {
        const problem = clash(node.name);
        if (problem) {
          errors.push(`"${node.name}": ${problem}`);
          continue;
        }
        const item = await itemFor(node.name, items);
        items.add(item);
        names.add(node.name);
        writes.push({ name: item, login: { password: value } });
        added.push({ item, ...describeNode(node) });
      }
      if (!added.length) return json({ error: errors.join("; ") || "nothing to add", errors }, 400);
      // One request for the whole batch: Workers limit sub-requests per request, and a batch
      // that stops half-way would leave some nodes written and the rest not.
      await vault.createMany(writes);
      return json({ ok: true, added, errors, publish: await syncKv() });
    }
    if (one && req.method === "PUT") {
      const item = decodeURIComponent(one[1]!);
      if (!item.startsWith(prefix)) return json({ error: "not a node" }, 404);
      const it = await vault.get(item);
      if (!it) return json({ error: "no such node" }, 404);
      const body = (await req.json().catch(() => null)) as { node?: Record<string, unknown> } | null;
      if (!body?.node || typeof body.node !== "object") return json({ error: "send node" }, 400);
      let current;
      try {
        current = parseNodeValue(it.login?.password ?? "", item.slice(prefix.length));
      } catch {
        current = undefined; // unparseable: replaced by the full node sent
      }
      let r;
      if (current) {
        // Names are what subscriptions and groups select by: a rename would silently drop the
        // node from them (or collide), so it is a delete and re-add.
        if (body.node.name !== undefined && String(body.node.name).trim() !== current.name.trim())
          return json({ error: `renaming is not supported here: delete "${current.name}" and add it again under the new name` }, 400);
        r = nodeSchema.safeParse(mergeSecrets(current, { ...body.node, name: current.name }));
      } else {
        r = nodeSchema.safeParse(body.node);
        if (r.success) {
          const { names } = await nodeIndex();
          const reserved = await reservedNames();
          if (names.has(r.data.name) || reserved.has(r.data.name)) return json({ error: `the name "${r.data.name}" is already used by a node or group` }, 409);
        }
      }
      if (!r.success) return json({ error: nodeErr(r) }, 400);
      await vault.setValue(item, nodeValue(r.data));
      return json({ ok: true, item, node: describeNode(r.data), publish: await syncKv() });
    }
    const m = route.match(/^\/secrets\/([^/]+)$/);
    if (!m) return json({ error: "not found" }, 404);
    const name = decodeURIComponent(m[1]!);
    if (!NAME.test(name)) return json({ error: "invalid item name" }, 400);
    if (isProtected(name)) return json({ error: `"${name}" is managed by the portal and cannot be changed here` }, 403);

    if (req.method === "PUT") {
      const body = (await req.json().catch(() => null)) as { field?: unknown; value?: unknown; generate?: { length?: unknown } } | null;
      if (!body) return json({ error: "invalid JSON" }, 400);
      const field = body.field === undefined || body.field === "" || body.field === "password" ? undefined : body.field;
      if (field !== undefined && (typeof field !== "string" || !NAME.test(field))) return json({ error: "invalid field name" }, 400);
      let value: string;
      if (body.generate) {
        const len = Number(body.generate.length ?? 32);
        if (!Number.isInteger(len) || len < 16 || len > 128) return json({ error: "length must be 16–128" }, 400);
        value = randomToken(len);
      } else if (typeof body.value === "string" && body.value.length > 0 && body.value.length <= MAX_VALUE) {
        value = body.value;
      } else return json({ error: "value must be a non-empty string up to 10 KB" }, 400);
      const r = await vault.setValue(name, value, field);
      // The value itself is never echoed back, generated or not.
      return json({ ok: true, created: r.created, publish: await syncKv() });
    }
    if (req.method === "DELETE") {
      return (await vault.delete(name)) ? json({ ok: true, publish: await syncKv() }) : json({ error: "no such item" }, 404);
    }
    return json({ error: "method not allowed" }, 405);
  } catch (e) {
    if (e instanceof BitwardenError) return json({ error: e.message }, e.status === 404 || e.status === 409 ? e.status : 502);
    return json({ error: "vault error" }, 502);
  }
}
