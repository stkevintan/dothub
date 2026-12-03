/**
 * Web Crypto helpers shared between the Cloudflare Worker and Node CLI/scripts.
 * Encrypts node credentials and subscription tokens at rest in D1 (AES-256-GCM).
 */
const te = new TextEncoder();
const td = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", te.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** URL-safe random token (base64url, no padding). */
export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return toBase64(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function importAesKey(secret: string): Promise<CryptoKey> {
  if (!secret || secret.length < 16) {
    throw new Error("ENCRYPTION_KEY must be at least 16 characters");
  }
  const raw = await crypto.subtle.digest("SHA-256", te.encode(secret));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptText(secret: string, plaintext: string): Promise<string> {
  const key = await importAesKey(secret);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, te.encode(plaintext));
  return `v1:${toBase64(iv)}:${toBase64(new Uint8Array(ct))}`;
}

export async function decryptText(secret: string, blob: string): Promise<string> {
  const parts = blob.split(":");
  if (parts.length !== 3 || parts[0] !== "v1") throw new Error("unsupported ciphertext format");
  const key = await importAesKey(secret);
  const iv = fromBase64(parts[1]!);
  const ct = fromBase64(parts[2]!);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as Uint8Array<ArrayBuffer> },
    key,
    ct as Uint8Array<ArrayBuffer>,
  );
  return td.decode(pt);
}

export const encryptJson = (secret: string, value: unknown) => encryptText(secret, JSON.stringify(value));

export async function decryptJson<T>(secret: string, blob: string): Promise<T> {
  return JSON.parse(await decryptText(secret, blob)) as T;
}
