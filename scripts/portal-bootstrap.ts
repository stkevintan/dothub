/**
 * One-time (per bot password) derivation for the portal's vault client, run in CI where the
 * KDF's CPU cost does not matter:
 *   BW_SERVER, BW_EMAIL, BW_PASSWORD (env)  ->  JSON for `wrangler secret bulk` on stdout:
 *   { BW_EMAIL, BW_LOGIN_HASH, BW_USER_KEY }
 * The Worker then logs in with the hash and encrypts with the user key, never running the KDF.
 */
import { BitwardenClient } from "@webfuse/bitwarden-sdk";
import { argon2id } from "hash-wasm";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};

try {
  const bw = await BitwardenClient.login({
    server: env("BW_SERVER"),
    email: env("BW_EMAIL"),
    password: env("BW_PASSWORD"),
    device: { id: "6f1d2a7e-5b0c-4c8e-9a3f-0b7c1d2e3f40", name: "cfg-portal bootstrap" },
    argon2id: (o) =>
      argon2id({ password: o.password, salt: o.salt, iterations: o.iterations, memorySize: o.memoryKiB, parallelism: o.parallelism, hashLength: 32, outputType: "binary" }),
  });
  const k = bw.exportKeys();
  process.stdout.write(JSON.stringify({ BW_EMAIL: k.email, BW_LOGIN_HASH: k.loginHash, BW_USER_KEY: k.userKey }));
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
