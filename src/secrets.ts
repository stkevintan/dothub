/**
 * Secret references look like `${bw:ITEM}` or `${bw:ITEM#FIELD}`.
 *
 * - `${bw:ITEM}`            -> the item's login password
 * - `${bw:ITEM#username}`   -> login username
 * - `${bw:ITEM#password}`   -> login password
 * - `${bw:ITEM#notes}`      -> the item's notes
 * - `${bw:ITEM#uri}`        -> first login URI
 * - `${bw:ITEM#<other>}`    -> custom field named <other>
 *
 * ITEM is the item name in the bot vault and must be unique there.
 */
export const REF = /\$\{bw:([^}#]+)(?:#([^}]+))?\}/g;

/** Minimal shape of `bw list items` output that we read. */
export interface VaultItem {
  name: string;
  notes?: string | null;
  login?: { username?: string | null; password?: string | null; uris?: { uri?: string | null }[] | null } | null;
  fields?: { name?: string | null; value?: string | null }[] | null;
}

export type Lookup = (item: string, field: string | undefined) => string | undefined;

export function vaultLookup(items: VaultItem[]): Lookup {
  const byName = new Map<string, VaultItem[]>();
  for (const it of items) byName.set(it.name, [...(byName.get(it.name) ?? []), it]);
  return (name, field) => {
    const found = byName.get(name);
    if (!found) return undefined;
    if (found.length > 1) throw new Error(`vault has ${found.length} items named "${name}"; names must be unique`);
    const it = found[0]!;
    switch (field ?? "password") {
      case "password":
        return it.login?.password ?? undefined;
      case "username":
        return it.login?.username ?? undefined;
      case "notes":
        return it.notes ?? undefined;
      case "uri":
        return it.login?.uris?.[0]?.uri ?? undefined;
      default:
        return it.fields?.find((f) => f.name === field)?.value ?? undefined;
    }
  };
}

/** Lookup that returns a deterministic placeholder, for validating configs without the vault. */
export const fakeLookup: Lookup = (item, field) => `fake-${item}${field ? "-" + field : ""}`;

/** List every reference used anywhere in a value. */
export function listRefs(value: unknown): string[] {
  const out = new Set<string>();
  walk(value, (s) => {
    for (const m of s.matchAll(REF)) out.add(m[0]);
    return s;
  });
  return [...out];
}

/**
 * Replace every reference in every string of `value`. Collects all missing references
 * and throws once, so the error names each item that must be added to the vault.
 */
export function resolveSecrets<T>(value: T, lookup: Lookup): T {
  const missing = new Set<string>();
  const out = walk(value, (s) =>
    s.replace(REF, (ref, item: string, field: string | undefined) => {
      const v = lookup(item.trim(), field?.trim());
      if (v === undefined || v === "") {
        missing.add(ref);
        return ref;
      }
      return v;
    }),
  );
  if (missing.size) throw new Error("secrets missing from the vault: " + [...missing].join(", "));
  return out as T;
}

function walk(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((v) => walk(v, fn));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, fn)]));
  return value;
}

const FAKE_MARK = "fake-";
const b64 = (n: number) => Buffer.from(new Uint8Array(n).fill(1)).toString("base64");

/**
 * Fake secrets must still look valid to sing-box/mihomo config checks. Replace each
 * fake value with one of the right shape for where it is used.
 */
export function shapeFakes<T>(value: T, method?: string, key = ""): T {
  if (typeof value === "string") {
    if (!value.startsWith(FAKE_MARK)) return value;
    if (key === "uuid") return "00000000-0000-4000-8000-000000000000" as T;
    if (key === "public_key") return Buffer.from(new Uint8Array(32).fill(1)).toString("base64url") as T;
    if (key === "short_id") return "0123abcd" as T;
    if (key === "password" && method?.startsWith("2022-")) return b64(method.includes("128") ? 16 : 32) as T;
    if (key === "url") return "https://example.com/sub" as T;
    if (key === "method") return "aes-256-gcm" as T;
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => shapeFakes(v, method, key)) as T;
  if (value && typeof value === "object") {
    const m = (value as { method?: unknown }).method;
    const meth = typeof m === "string" ? m : method;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shapeFakes(v, meth, k)])) as T;
  }
  return value;
}

/** Vault item holding the subscription tokens: its password and every custom field value. */
export const TOKENS_ITEM = "sub-tokens";

/**
 * Collect subscription tokens from the `sub-tokens` item. Each value may hold several
 * comma-separated tokens. Tokens shorter than 16 characters are rejected (the Worker
 * would ignore them).
 */
export function subTokens(items: VaultItem[]): string[] {
  const found = items.filter((i) => i.name === TOKENS_ITEM);
  if (found.length !== 1)
    throw new Error(`bot vault needs exactly one item named "${TOKENS_ITEM}" (found ${found.length})`);
  const it = found[0]!;
  const values = [it.login?.password, ...(it.fields ?? []).map((f) => f.value)];
  const tokens = values.flatMap((v) => (v ?? "").split(",")).map((t) => t.trim()).filter(Boolean);
  const short = tokens.filter((t) => t.length < 16).length;
  if (short) throw new Error(`"${TOKENS_ITEM}": ${short} token(s) shorter than 16 characters`);
  if (!tokens.length) throw new Error(`"${TOKENS_ITEM}" has no tokens: set its password or add custom fields`);
  return [...new Set(tokens)];
}
