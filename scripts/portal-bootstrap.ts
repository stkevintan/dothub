/**
 * One-time (per bot password) derivation for the portal's vault client, run in CI where the
 * KDF's CPU cost does not matter:
 *   BW_SERVER, BW_EMAIL, BW_PASSWORD (env)  ->  JSON for `wrangler secret bulk` on stdout:
 *   { BW_EMAIL, BW_LOGIN_HASH, BW_USER_KEY }
 * The Worker then logs in with the hash and encrypts with the user key, never running the KDF.
 */
import { argon2id } from "hash-wasm";
import { b64, decryptBytes, masterPasswordHash, pbkdf2MasterKey, stretch, symKey } from "../src/bitwarden/crypto.js";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};

async function main() {
  const server = env("BW_SERVER").replace(/\/+$/, "");
  const email = env("BW_EMAIL").trim().toLowerCase();
  const password = env("BW_PASSWORD");

  const pre = (await (
    await fetch(`${server}/identity/accounts/prelogin`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    })
  ).json()) as Record<string, number | null>;
  const kdf = pre.kdf ?? pre.Kdf;
  const iterations = (pre.kdfIterations ?? pre.KdfIterations)!;

  let masterKey: Uint8Array<ArrayBuffer>;
  if (kdf === 0) masterKey = await pbkdf2MasterKey(password, email, iterations);
  else if (kdf === 1) {
    const salt = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email)));
    const hex = await argon2id({
      password,
      salt,
      iterations,
      memorySize: (pre.kdfMemory ?? pre.KdfMemory)! * 1024,
      parallelism: (pre.kdfParallelism ?? pre.KdfParallelism)!,
      hashLength: 32,
      outputType: "hex",
    });
    masterKey = new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
  } else throw new Error(`unsupported KDF type ${kdf}`);

  const loginHash = await masterPasswordHash(masterKey, password);
  const r = await fetch(`${server}/identity/connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "password",
      username: email,
      password: loginHash,
      scope: "api offline_access",
      client_id: "web",
      deviceType: "14",
      deviceIdentifier: "6f1d2a7e-5b0c-4c8e-9a3f-0b7c1d2e3f40",
      deviceName: "cfg-portal bootstrap",
    }),
  });
  if (!r.ok) throw new Error(`login failed (${r.status})`);
  const tok = (await r.json()) as Record<string, string>;
  const protectedKey = tok.Key ?? tok.key;
  if (!protectedKey) throw new Error("login response has no Key");
  const userKey = symKey(await decryptBytes(protectedKey, await stretch(masterKey)));

  process.stdout.write(JSON.stringify({ BW_EMAIL: email, BW_LOGIN_HASH: loginHash, BW_USER_KEY: b64(new Uint8Array([...userKey.enc, ...userKey.mac])) }));
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
