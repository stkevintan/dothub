/**
 * /ui/api/secrets: manage the bot vault's items. Values are write-only: no route returns one.
 */
import { parse } from "yaml";
import { BitwardenClient, BitwardenError, randomToken, type ItemSummary } from "@rustup/bitwarden-sdk";
import { describeNode, parseShareLink } from "../../src/links.js";
import { REF, listRefs } from "../../src/secrets.js";
import type { GitHub } from "./github.js";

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
  /** JSON: { repo, workflow, ref } — the deploy workflow that publishes subscriptions. */
  PUBLISH?: string;
  /** Public base of the subscription links, e.g. https://sub.divcat.net */
  SUB_BASE_URL?: string;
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

/** Reads a config file of a space (the D1 store); undefined when missing. */
export type ReadFile = (space: string, path: string) => Promise<string | undefined>;

/** Every ${bw:…} the config uses, plus the always-needed items, with whether it exists. */
export async function needs(env: SecretsEnv, read: ReadFile | undefined, items: ItemSummary[]): Promise<Need[]> {
  const cfg = JSON.parse(env.SECRET_REFS || "{}") as { space?: string; files?: string[]; always?: string[] };
  const refs = new Set<string>((cfg.always ?? []).map((i) => `\${bw:${i}}`));
  if (read && cfg.space)
    for (const f of cfg.files ?? []) {
      try {
        const text = await read(cfg.space, f);
        if (text !== undefined) for (const r of listRefs(parse(text))) refs.add(r);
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

function publishCfg(env: SecretsEnv): { repo: string; workflow: string; ref: string } | undefined {
  try {
    const c = JSON.parse(env.PUBLISH || "null") as { repo?: string; workflow?: string; ref?: string } | null;
    return c?.repo && c.workflow && c.ref ? { repo: c.repo, workflow: c.workflow, ref: c.ref } : undefined;
  } catch {
    return undefined;
  }
}

/** Ask CI to render, check with real clients and publish. Never throws. */
export async function publish(env: SecretsEnv, gh: GitHub | undefined): Promise<PublishResult> {
  const c = publishCfg(env);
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

export async function secretsApi(req: Request, route: string, env: SecretsEnv, fetchImpl: typeof fetch, gh?: GitHub, read?: ReadFile): Promise<Response> {
  const vault = vaultFrom(env, fetchImpl);
  if (!vault) return json({ error: "vault is not configured (run the deploy to bootstrap it)" }, 503);
  try {
    if (route === "/secrets" && req.method === "GET") {
      const items = await vault.list();
      return json({ items, needs: await needs(env, read, items) });
    }
    if (route === "/publish") {
      const c = publishCfg(env);
      if (!c || !gh) return json({ error: "publishing is not configured" }, 503);
      if (req.method === "POST") {
        const r = await publish(env, gh);
        return r === "started" ? json({ ok: true }) : json({ error: r }, 502);
      }
      if (req.method === "GET") return json({ runs: await gh.runs(c.repo, c.workflow, c.ref) });
    }
    const prefix = env.NODE_PREFIX || "node-";
    if (route === "/nodes" && req.method === "GET") {
      // Summaries only (type, server, port): links are decrypted here and never returned.
      const items = (await vault.list()).filter((i) => i.name.startsWith(prefix));
      const nodes = [];
      for (const i of items) {
        const link = (await vault.get(i.id))?.login?.password;
        try {
          if (!link) throw new Error("no link in the password field");
          nodes.push({ item: i.name, ...describeNode(parseShareLink(link, i.name.slice(prefix.length))) });
        } catch (e) {
          nodes.push({ item: i.name, error: (e as Error).message });
        }
      }
      return json({ prefix, nodes });
    }
    if (route === "/nodes" && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as { link?: unknown; name?: unknown } | null;
      if (!body || typeof body.link !== "string" || body.link.length > 4096) return json({ error: "link must be a string" }, 400);
      const wanted = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
      let node;
      try {
        node = parseShareLink(body.link, wanted);
      } catch (e) {
        return json({ error: (e as Error).message }, 400);
      }
      const slug = (wanted ?? node.name).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64 - prefix.length);
      if (!slug) return json({ error: "give the node a name" }, 400);
      const item = prefix + slug;
      // Keep the display name stable: the link's #fragment wins, so store one that matches.
      const link = wanted && !body.link.includes("#") ? `${body.link.trim()}#${encodeURIComponent(wanted)}` : body.link.trim();
      const r = await vault.setValue(item, link);
      return json({ ok: true, created: r.created, item, node: describeNode(parseShareLink(link, slug)), publish: await publish(env, gh) });
    }
    if (route === "/links" && req.method === "GET") {
      // The one deliberate reveal: subscription links embed their tokens, and the owner needs them.
      const t = await vault.get("sub-tokens");
      const entries: [string, string][] = t ? [["default", t.login?.password ?? ""], ...t.fields.map((f): [string, string] => [f.name, f.value])] : [];
      const base = (env.SUB_BASE_URL ?? "").replace(/\/+$/, "");
      const links = entries.flatMap(([label, v]) =>
        v
          .split(",")
          .map((x) => x.trim())
          .filter((x) => x.length >= 16)
          .map((tok) => ({ label, mihomo: `${base}/${tok}/mihomo`, singbox: `${base}/${tok}/singbox` })),
      );
      return json({ links });
    }
    const m = route.match(/^\/secrets\/([^/]+)$/);
    if (!m) return json({ error: "not found" }, 404);
    const name = decodeURIComponent(m[1]!);
    if (!NAME.test(name)) return json({ error: "invalid item name" }, 400);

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
      return json({ ok: true, created: r.created, publish: await publish(env, gh) });
    }
    if (req.method === "DELETE") {
      return (await vault.delete(name)) ? json({ ok: true, publish: await publish(env, gh) }) : json({ error: "no such item" }, 404);
    }
    return json({ error: "method not allowed" }, 405);
  } catch (e) {
    if (e instanceof BitwardenError) return json({ error: e.message }, e.status === 404 || e.status === 409 ? e.status : 502);
    return json({ error: "vault error" }, 502);
  }
}
