/**
 * Interop check run in CI: the portal's vault client (from the bootstrap keys) writes the item
 * "portal-selftest" (password and a custom field), then the official `bw` CLI (logged in,
 * BW_SESSION set) must read back the same values. Nothing secret is printed.
 *   tsx scripts/bw-selftest.ts < bootstrap.json
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { BitwardenClient, randomToken } from "@webfuse/bitwarden-sdk";

const boot = JSON.parse(readFileSync(0, "utf8")) as Record<string, string>;
const vault = BitwardenClient.fromKeys({
  server: process.env.BW_SERVER!,
  device: { id: "9c2e4b6a-1d3f-4a5b-8c7d-2e4f6a8b0c1d", name: "cfg-portal selftest" },
  keys: { email: boot.BW_EMAIL!, loginHash: boot.BW_LOGIN_HASH!, userKey: boot.BW_USER_KEY! },
});

const NAME = "portal-selftest";
const pw = randomToken(24);
const probe = randomToken(24);
await vault.setValue(NAME, pw);
await vault.setValue(NAME, probe, "probe");

const bw = (...args: string[]) => execFileSync("bw", args, { encoding: "utf8" });
bw("sync");
const item = JSON.parse(bw("get", "item", NAME)) as { login?: { password?: string }; fields?: { name: string; value: string }[] };
const ok = item.login?.password === pw && item.fields?.find((f) => f.name === "probe")?.value === probe;
const listed = (await vault.list()).find((i) => i.name === NAME);
if (!ok || !listed?.hasPassword || !listed.fieldNames.includes("probe")) {
  console.error("selftest failed: values written by the portal client did not read back through bw");
  process.exit(1);
}
console.log("selftest ok: portal client and bw agree");
