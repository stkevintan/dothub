/**
 * Direct Worker-side KV sync for proxy subscriptions.
 *
 * Saving a proxy file, node, secret or subscription validates syntax/schema and writes the
 * rendered subscriptions straight to the SUBS KV namespace — no CI publish round-trip needed.
 * Real-client verification (sing-box / mihomo binaries) runs on demand via the Check button.
 */
import type { BitwardenClient, Item } from "@webfuse/bitwarden-sdk";
import { render, type Sources } from "../../src/render/index.js";
import { vaultLookup, type VaultItem } from "../../src/secrets.js";
import { parseSubscription, tokenItem } from "../../src/subscriptions.js";
import type { SecretsEnv } from "./secrets.js";
import type { FileStore } from "./store.js";

export interface KvSyncResult {
  status: "synced" | "partial" | "skipped" | `failed: ${string}`;
  ok: string[];
  failed: { name: string; error: string }[];
}

function toVaultItem(i: Item): VaultItem {
  return {
    name: i.name,
    notes: i.notes,
    login: i.login ? { username: i.login.username, password: i.login.password, uris: i.login.uris?.map((uri) => ({ uri })) } : undefined,
    fields: i.fields,
  };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function listKeys(kv: KVNamespace, prefix: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list({ prefix, cursor });
    for (const k of page.keys) out.push(k.name);
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  return out;
}

const inDir = (files: Map<string, string>, dir: string) =>
  [...files.keys()]
    .filter((p) => p.startsWith(dir) && p.endsWith(".yaml"))
    .map((p) => p.slice(dir.length, -5))
    .sort();

/** Render every subscription from D1 + Warden vault and write directly to SUBS KV. Never throws. */
export async function syncSubscriptionsToKv(
  env: SecretsEnv & { SUBS?: KVNamespace; SUB_SPACE?: string },
  store: FileStore,
  vault: BitwardenClient | undefined,
): Promise<KvSyncResult> {
  if (!env.SUBS || !vault) return { status: "skipped", ok: [], failed: [] };
  try {
    const space = env.SUB_SPACE || "proxy";
    const base = (env.SUB_BASE_URL ?? "").replace(/\/+$/, "");
    const files = new Map((await store.list(space)).map((f) => [f.path, f.content]));
    const mihomoBaseYaml = files.get("base/mihomo.yaml");
    const singboxBaseJson = files.get("base/singbox.json");
    if (mihomoBaseYaml === undefined || singboxBaseJson === undefined) {
      return { status: "skipped", ok: [], failed: [] };
    }

    const ruleSets = Object.fromEntries(inDir(files, "rule-sets/").map((n) => [n, files.get(`rule-sets/${n}.yaml`)!]));
    const lists = Object.fromEntries(inDir(files, "lists/").map((n) => [n, files.get(`lists/${n}.yaml`)!]));
    const nodesYaml = files.get("config/nodes.yaml") ?? "";
    const subs = inDir(files, "subscriptions/");

    const items = (await vault.getAll()).map(toVaultItem);
    const lookup = vaultLookup(items);
    const links = items.filter((i) => i.login?.password).map((i) => ({ item: i.name, link: i.login!.password! }));

    const ok: string[] = [];
    const failed: { name: string; error: string }[] = [];
    const keepTokens = new Set<string>();
    const desired = new Map<string, string>();

    for (const name of subs) {
      const token = lookup(tokenItem(name), undefined);
      if (!token) continue;
      const tokenKey = `t:${await sha256Hex(token)}`;
      keepTokens.add(tokenKey);
      desired.set(tokenKey, name);
      try {
        const sub = parseSubscription(files.get(`subscriptions/${name}.yaml`)!);
        const rulesYaml = files.get(`rules/${sub.rules}.yaml`);
        if (rulesYaml === undefined) throw new Error(`no rule set "${sub.rules}"`);
        const sources: Sources = { nodesYaml, rulesYaml, mihomoBaseYaml, singboxBaseJson, ruleSets, lists };
        const out = render(sources, lookup, links, sub.nodes, {
          ruleMirror: base ? `${base}/gh` : undefined,
          listBase: base ? `${base}/${token}/lists` : undefined,
        });
        desired.set(`s:${name}:mihomo`, out.mihomo);
        desired.set(`s:${name}:singbox`, out.singbox);
        ok.push(name);
      } catch (e) {
        failed.push({ name, error: (e as Error).message });
      }
    }

    // Only write keys whose value changed to avoid KV per-key 1/s write limits and daily write quota burn.
    await Promise.all(
      [...desired.entries()].map(async ([key, value]) => {
        const current = await env.SUBS!.get(key);
        if (current !== value) await env.SUBS!.put(key, value);
      }),
    );

    const live = new Set(subs);
    const [existingTokens, existingSubs] = await Promise.all([listKeys(env.SUBS, "t:"), listKeys(env.SUBS, "s:")]);
    const stale = [
      ...existingTokens.filter((k) => !keepTokens.has(k)),
      ...existingSubs.filter((k) => !live.has(k.split(":")[1]!)),
    ];
    if (stale.length) await Promise.all(stale.map((k) => env.SUBS!.delete(k)));

    return { status: failed.length ? "partial" : "synced", ok, failed };
  } catch (e) {
    return { status: `failed: ${(e as Error).message}`, ok: [], failed: [] };
  }
}
