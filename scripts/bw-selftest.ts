/**
 * Interop check run in CI: the portal's vault client writes the item "portal-selftest"
 * (password and a custom field), then the official `bw` CLI (logged in, BW_SESSION set)
 * must read back the same values. Nothing secret is printed.
 *   tsx scripts/bw-selftest.ts < bootstrap.json
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Vault } from "../src/bitwarden/client.js";
import { randomToken, symKey, unb64 } from "../src/bitwarden/crypto.js";

const boot = JSON.parse(readFileSync(0, "utf8")) as Record<string, string>;
const vault = new Vault({
  server: process.env.BW_SERVER!,
  email: boot.BW_EMAIL!,
  loginHash: boot.BW_LOGIN_HASH!,
  userKey: symKey(unb64(boot.BW_USER_KEY!)),
  deviceId: "9c2e4b6a-1d3f-4a5b-8c7d-2e4f6a8b0c1d",
});

const NAME = "portal-selftest";
const pw = randomToken(24);
const probe = randomToken(24);
await vault.set(NAME, pw);
await vault.set(NAME, probe, "probe");

const bw = (...args: string[]) => execFileSync("bw", args, { encoding: "utf8" });
bw("sync");
const item = JSON.parse(bw("get", "item", NAME)) as { login?: { password?: string }; fields?: { name: string; value: string }[] };
const ok = item.login?.password === pw && item.fields?.find((f) => f.name === "probe")?.value === probe;
const listed = (await vault.list()).find((i) => i.name === NAME);
if (!ok || !listed?.hasPassword || !listed.fields.includes("probe")) {
  console.error("selftest failed: values written by the portal client did not read back through bw");
  process.exit(1);
}
console.log("selftest ok: portal client and bw agree");
