/**
 * Minimal client for a Bitwarden-compatible server (Warden), enough to manage the bot
 * vault's items from a Worker: log in with a precomputed master-password hash, list items,
 * create/update one value, soft-delete. Values are encrypted here with the account's user
 * key (or the item's own key when it has one); the server never sees plaintext.
 */
import { decryptBytes, decryptString, encryptString, symKey, type SymKey } from "./crypto.js";

export interface VaultCredentials {
  server: string;
  email: string;
  /** Master-password hash (base64), from the bootstrap. */
  loginHash: string;
  /** 64-byte user key, from the bootstrap. */
  userKey: SymKey;
  /** Stable device id for this client. */
  deviceId: string;
}

/** A cipher as the server sends and accepts it (camelCase). Encrypted strings stay opaque. */
interface Field {
  name: string | null;
  value: string | null;
  type: number;
  linkedId?: number | null;
}
interface Cipher {
  id: string;
  type: number;
  name: string;
  notes?: string | null;
  favorite?: boolean;
  folderId?: string | null;
  organizationId?: string | null;
  reprompt?: number;
  key?: string | null;
  login?: { username?: string | null; password?: string | null; uris?: unknown; totp?: string | null; [k: string]: unknown } | null;
  secureNote?: unknown;
  fields?: Field[] | null;
  revisionDate?: string;
  deletedDate?: string | null;
  [k: string]: unknown;
}

export interface ItemSummary {
  id: string;
  name: string;
  hasPassword: boolean;
  fields: string[];
  updated?: string;
}

export class VaultError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Field type 1 = hidden: Bitwarden apps mask it. */
const HIDDEN = 1;

/** Normalise PascalCase keys some servers send into camelCase, recursively. */
function camel(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(camel);
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k[0]!.toLowerCase() + k.slice(1), camel(x)]));
  return v;
}

export class Vault {
  private token?: { value: string; until: number };

  constructor(
    private creds: VaultCredentials,
    private fetchImpl: typeof fetch = fetch,
    private now: () => number = Date.now,
  ) {}

  private get base() {
    return this.creds.server.replace(/\/+$/, "");
  }

  private async login(): Promise<string> {
    if (this.token && this.token.until > this.now()) return this.token.value;
    const body = new URLSearchParams({
      grant_type: "password",
      username: this.creds.email,
      password: this.creds.loginHash,
      scope: "api offline_access",
      client_id: "web",
      deviceType: "14",
      deviceIdentifier: this.creds.deviceId,
      deviceName: "cfg-portal",
    });
    const r = await this.fetchImpl(`${this.base}/identity/connect/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body,
    });
    if (!r.ok) throw new VaultError(502, `vault login failed (${r.status})`);
    const j = (await r.json()) as { access_token: string; expires_in: number };
    // Refresh a minute early.
    this.token = { value: j.access_token, until: this.now() + (j.expires_in - 60) * 1000 };
    return j.access_token;
  }

  private async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.login();
    const r = await this.fetchImpl(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new VaultError(502, `vault ${method} ${path.split("?")[0]} failed (${r.status})`);
    const text = await r.text();
    return (text ? camel(JSON.parse(text)) : undefined) as T;
  }

  private async ciphers(): Promise<Cipher[]> {
    const s = await this.api<{ ciphers?: Cipher[] }>("GET", "/api/sync?excludeDomains=true");
    return (s.ciphers ?? []).filter((c) => !c.deletedDate && !c.organizationId && (c.type === 1 || c.type === 2));
  }

  /** The key an item's strings are encrypted with: its own key if it has one, else the user key. */
  private async itemKey(c: Cipher): Promise<SymKey> {
    return c.key ? symKey(await decryptBytes(c.key, this.creds.userKey)) : this.creds.userKey;
  }

  private async named(): Promise<{ cipher: Cipher; name: string; key: SymKey }[]> {
    const out = [];
    for (const c of await this.ciphers()) {
      try {
        const key = await this.itemKey(c);
        out.push({ cipher: c, name: await decryptString(c.name, key), key });
      } catch {
        // An item this key cannot read (e.g. from another account) is skipped.
      }
    }
    return out;
  }

  /** Names only: values are never decrypted here. */
  async list(): Promise<ItemSummary[]> {
    const out: ItemSummary[] = [];
    for (const { cipher: c, name, key } of await this.named()) {
      const fields: string[] = [];
      for (const f of c.fields ?? []) if (f.name) fields.push(await decryptString(f.name, key));
      out.push({ id: c.id, name, hasPassword: !!c.login?.password, fields, updated: c.revisionDate });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  private async find(name: string) {
    const hits = (await this.named()).filter((n) => n.name === name);
    if (hits.length > 1) throw new VaultError(409, `${hits.length} items are named "${name}"; rename or delete the extras`);
    return hits[0];
  }

  /**
   * Set an item's password (field undefined) or a custom field, creating the item (a
   * Login) if it does not exist. Other values of the item are sent back untouched.
   */
  async set(name: string, value: string, field?: string): Promise<{ id: string; created: boolean }> {
    const hit = await this.find(name);
    if (!hit) {
      const key = this.creds.userKey;
      const body = {
        type: 1,
        name: await encryptString(name, key),
        notes: null,
        favorite: false,
        folderId: null,
        organizationId: null,
        reprompt: 0,
        login: { username: null, password: field ? null : await encryptString(value, key), uris: null, totp: null },
        fields: field ? [{ name: await encryptString(field, key), value: await encryptString(value, key), type: HIDDEN, linkedId: null }] : null,
      };
      const c = await this.api<Cipher>("POST", "/api/ciphers", body);
      return { id: c.id, created: true };
    }

    const { cipher: c, key } = hit;
    const next: Cipher = { ...c, fields: c.fields ? c.fields.map((f) => ({ ...f })) : [] };
    if (!field) {
      if (c.type !== 1) throw new VaultError(400, `"${name}" is not a login item; set a custom field instead`);
      next.login = { ...(c.login ?? {}), password: await encryptString(value, key) };
    } else {
      let found = false;
      for (const f of next.fields!) {
        if (f.name && (await decryptString(f.name, key)) === field) {
          f.value = await encryptString(value, key);
          found = true;
        }
      }
      if (!found) next.fields!.push({ name: await encryptString(field, key), value: await encryptString(value, key), type: HIDDEN, linkedId: null });
    }
    const body = {
      type: next.type,
      name: next.name,
      notes: next.notes ?? null,
      favorite: next.favorite ?? false,
      folderId: next.folderId ?? null,
      organizationId: null,
      reprompt: next.reprompt ?? 0,
      key: next.key ?? null,
      login: next.type === 1 ? next.login : undefined,
      secureNote: next.type === 2 ? next.secureNote : undefined,
      fields: next.fields!.length ? next.fields : null,
      lastKnownRevisionDate: c.revisionDate,
    };
    await this.api("PUT", `/api/ciphers/${c.id}`, body);
    return { id: c.id, created: false };
  }

  /** Decrypted password and custom fields of one item. Used only where a value must be shown on purpose. */
  async reveal(name: string): Promise<{ password?: string; fields: Record<string, string> } | undefined> {
    const hit = await this.find(name);
    if (!hit) return undefined;
    const { cipher: c, key } = hit;
    const fields: Record<string, string> = {};
    for (const f of c.fields ?? []) if (f.name && f.value) fields[await decryptString(f.name, key)] = await decryptString(f.value, key);
    return { password: c.login?.password ? await decryptString(c.login.password, key) : undefined, fields };
  }

  /** Move an item to the trash (Warden keeps it there for its trash retention). */
  async remove(name: string): Promise<boolean> {
    const hit = await this.find(name);
    if (!hit) return false;
    await this.api("PUT", `/api/ciphers/${hit.cipher.id}/delete`);
    return true;
  }
}
