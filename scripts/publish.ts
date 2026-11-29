/**
 * Publish rendered subscriptions to the SUBS KV namespace (design section 14):
 *   tsx scripts/publish.ts OUT_DIR [FAILED_LIST]
 * OUT_DIR is render-all's output; FAILED_LIST names subscriptions whose real-client check failed
 * (one per line). Writes t:<hash> → name for every subscription with a token, s:<name>:* for the
 * ones that passed, and removes keys of deleted subscriptions and revoked tokens.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const [out, failedList] = process.argv.slice(2);
if (!out) {
  console.error("usage: publish.ts OUT_DIR [FAILED_LIST]");
  process.exit(2);
}
const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as {
  subscriptions: string[];
  ok: string[];
  failed: { name: string }[];
  tokens: Record<string, string>;
};
const checkFailed = new Set(failedList && existsSync(failedList) ? readFileSync(failedList, "utf8").split(/\s+/).filter(Boolean) : []);
const publishOk = report.ok.filter((n) => !checkFailed.has(n));

const WRANGLER = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "bin", "wrangler.js");
const kv = (...args: string[]) =>
  execFileSync(process.execPath, [WRANGLER, "kv", ...args, "--binding", "SUBS", "--remote"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });

const puts: { key: string; value: string }[] = [];
for (const [name, hash] of Object.entries(report.tokens)) puts.push({ key: `t:${hash}`, value: name });
for (const name of publishOk) {
  puts.push({ key: `s:${name}:mihomo`, value: readFileSync(join(out, name, "mihomo.yaml"), "utf8") });
  puts.push({ key: `s:${name}:singbox`, value: readFileSync(join(out, name, "singbox.json"), "utf8") });
}

const existing = (prefix: string) => (JSON.parse(kv("key", "list", "--prefix", prefix)) as { name: string }[]).map((k) => k.name);
const keepTokens = new Set(Object.values(report.tokens).map((h) => `t:${h}`));
const live = new Set(report.subscriptions);
const deletes = [
  ...existing("t:").filter((k) => !keepTokens.has(k)),
  ...existing("s:").filter((k) => !live.has(k.split(":")[1]!)),
  // Keys of the single-subscription layout.
  ...["mihomo", "singbox"].filter((k) => existing(k).includes(k)),
];

const tmp = mkdtempSync(join(tmpdir(), "kv-"));
if (puts.length) {
  writeFileSync(join(tmp, "put.json"), JSON.stringify(puts));
  kv("bulk", "put", join(tmp, "put.json"));
}
if (deletes.length) {
  writeFileSync(join(tmp, "delete.json"), JSON.stringify(deletes));
  kv("bulk", "delete", join(tmp, "delete.json"), "--force");
}
console.log(`published ${publishOk.length} subscription(s), ${Object.keys(report.tokens).length} token(s); removed ${deletes.length} stale key(s)`);
const failed = [...report.failed.map((f) => f.name), ...checkFailed];
if (failed.length) {
  console.error(`not published (kept their previous version): ${[...new Set(failed)].join(", ")}`);
  process.exit(1);
}
