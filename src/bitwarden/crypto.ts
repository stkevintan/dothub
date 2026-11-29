/**
 * The small part of Bitwarden's client crypto the portal needs, on WebCrypto only so it
 * runs in Workers, Node and browsers alike.
 *
 * - Symmetric keys are 64 bytes: 32 for AES-256-CBC, 32 for HMAC-SHA256.
 * - Encrypted strings are type 2: "2.<iv b64>|<ciphertext b64>|<mac b64>", mac = HMAC(iv || ct).
 * - The master key (PBKDF2 or Argon2id of the password) is stretched with HKDF-Expand into
 *   such a 64-byte key, which decrypts the account's protected user key.
 */

export interface SymKey {
  enc: Uint8Array<ArrayBuffer>;
  mac: Uint8Array<ArrayBuffer>;
}

const te = new TextEncoder();
const td = new TextDecoder();

export function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function unb64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function symKey(bytes: Uint8Array): SymKey {
  if (bytes.length !== 64) throw new Error(`expected a 64-byte key, got ${bytes.length}`);
  return { enc: new Uint8Array(bytes.slice(0, 32)), mac: new Uint8Array(bytes.slice(32, 64)) };
}

export const keyBytes = (k: SymKey): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(64);
  out.set(k.enc, 0);
  out.set(k.mac, 32);
  return out;
};

async function hmac(key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

export async function encryptBytes(data: Uint8Array, key: SymKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const k = await crypto.subtle.importKey("raw", key.enc, { name: "AES-CBC" }, false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, k, new Uint8Array(data)));
  const mac = await hmac(key.mac, concat(iv, ct));
  return `2.${b64(iv)}|${b64(ct)}|${b64(mac)}`;
}

export const encryptString = (s: string, key: SymKey) => encryptBytes(te.encode(s), key);

export async function decryptBytes(enc: string, key: SymKey): Promise<Uint8Array<ArrayBuffer>> {
  const dot = enc.indexOf(".");
  if (dot < 0 || enc.slice(0, dot) !== "2") throw new Error("unsupported encrypted string type");
  const [ivS, ctS, macS] = enc.slice(dot + 1).split("|");
  if (!ivS || !ctS || !macS) throw new Error("malformed encrypted string");
  const iv = unb64(ivS);
  const ct = unb64(ctS);
  if (!equal(await hmac(key.mac, concat(iv, ct)), unb64(macS))) throw new Error("MAC mismatch (wrong key?)");
  const k = await crypto.subtle.importKey("raw", key.enc, { name: "AES-CBC" }, false, ["decrypt"]);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv }, k, ct));
}

export const decryptString = async (enc: string, key: SymKey) => td.decode(await decryptBytes(enc, key));

/** PBKDF2-SHA256 master key: password, salt = normalized email. */
export async function pbkdf2MasterKey(password: string, email: string, iterations: number): Promise<Uint8Array<ArrayBuffer>> {
  return pbkdf2(te.encode(password), te.encode(email.trim().toLowerCase()), iterations);
}

export async function pbkdf2(password: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey("raw", password, "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, k, 256));
}

/** The hash the server checks at login: PBKDF2(masterKey, salt = password, 1 round). */
export async function masterPasswordHash(masterKey: Uint8Array<ArrayBuffer>, password: string): Promise<string> {
  return b64(await pbkdf2(masterKey, te.encode(password), 1));
}

/** HKDF-Expand (no extract) of the master key into the 64-byte key that wraps the user key. */
export async function stretch(masterKey: Uint8Array<ArrayBuffer>): Promise<SymKey> {
  const one = (info: string) => hmac(masterKey, concat(te.encode(info), new Uint8Array([1])));
  return { enc: await one("enc"), mac: await one("mac") };
}

/** Random 64-byte key, e.g. for tests. */
export function randomKey(): SymKey {
  return symKey(crypto.getRandomValues(new Uint8Array(64)));
}

/** URL-safe random token of the given length (letters and digits only). */
export function randomToken(length: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const out: string[] = [];
  // Rejection sampling: 62 * 4 = 248 < 256.
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < 248 && out.length < length) out.push(alphabet[b % 62]!);
    }
  }
  return out.join("");
}
