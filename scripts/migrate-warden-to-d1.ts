/**
 * One-time migration script: import existing Bitwarden `node-*` items and D1 `subscriptions/*.yaml`
 * (+ `sub-token-*` tokens from Bitwarden) into the new encrypted D1 tables (`proxy_nodes` and
 * `proxy_subscriptions`).
 *
 * Usage:
 *   ENCRYPTION_KEY=... bw list items | tsx scripts/migrate-warden-to-d1.ts [--apply] [--prefix node-]
 *
 * Without --apply, prints a dry-run summary (never prints secrets or tokens).
 * With --apply, writes idempotent `INSERT OR IGNORE` SQL and executes it against remote D1.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encryptJson, encryptText, sha256Hex } from "../src/crypto.js";
import { parseShareLink } from "../src/links.js";
import { nodeSchema } from "../src/schema.js";
import { parseSubscription, tokenItem } from "../src/subscriptions.js";
import { q } from "./d1-sql.js";

interface BwItem {
  name: string;
  login?: { password?: string };
}

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const apply = process.argv.includes("--apply");
const prefix = arg("--prefix") ?? "node-";
const key = process.env.ENCRYPTION_KEY;
if (!key) {
  console.error("ENCRYPTION_KEY is required");
  process.exit(2);
}

const WRANGLER = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "bin", "wrangler.js");
const wrangler = (...args: string[]) =>
  execFileSync(process.execPath, [WRANGLER, "d1", "execute", "cfg-portal", "--remote", "-c", "wrangler.toml", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });

function query<T>(sql: string): T[] {
  const out = JSON.parse(wrangler("--json", "--command", sql)) as { results: T[] }[];
  return out[0]?.results ?? [];
}

async function readStdin(): Promise<string> {
  const file = arg("--file");
  if (file) return readFileSync(file, "utf8");
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function parseNodePayload(raw: string, fallbackName: string) {
  const t = raw.trim();
  if (t.startsWith("{")) return nodeSchema.parse(JSON.parse(t));
  return nodeSchema.parse(parseShareLink(t, fallbackName));
}

async function main() {
  const items = JSON.parse(await readStdin()) as BwItem[];
  const byName = new Map(items.map((i) => [i.name, i.login?.password ?? ""]));
  const at = new Date().toISOString();
  const by = "migrate-warden";
  const stmts: string[] = [];

  // 1. Nodes from Bitwarden items with prefix (default "node-").
  let nodeCount = 0;
  for (const item of items) {
    if (!item.name.startsWith(prefix)) continue;
    const raw = item.login?.password?.trim();
    if (!raw) continue;
    const fallback = item.name.slice(prefix.length) || item.name;
    try {
      const node = parseNodePayload(raw, fallback);
      const id = crypto.randomUUID();
      const enc = await encryptJson(key!, node);
      stmts.push(
        `INSERT OR IGNORE INTO proxy_nodes (id, name, type, server, port, tags, enabled, config_enc, updated_at, updated_by) ` +
          `VALUES (${q(id)}, ${q(node.name)}, ${q(node.type)}, ${q(node.server)}, ${node.port}, '[]', 1, ${q(enc)}, ${q(at)}, ${q(by)});`,
      );
      nodeCount++;
      console.log(`  node: ${node.name} (${node.type}, ${node.server}:${node.port})`);
    } catch (e) {
      console.warn(`  skip node ${item.name}: ${(e as Error).message}`);
    }
  }

  // 2. Subscriptions from D1 files `subscriptions/*.yaml` + tokens from Bitwarden `sub-token-*`.
  const subFiles = query<{ path: string; content: string }>(
    `SELECT path, content FROM files WHERE space = 'proxy' AND path LIKE 'subscriptions/%.yaml' ORDER BY path`,
  );
  let subCount = 0;
  for (const f of subFiles) {
    const name = f.path.slice("subscriptions/".length, -".yaml".length);
    const token = byName.get(tokenItem(name))?.trim();
    if (!token) {
      console.warn(`  skip subscription ${name}: no ${tokenItem(name)} in Bitwarden`);
      continue;
    }
    const parsed = parseSubscription(f.content);
    const hash = await sha256Hex(token);
    const enc = await encryptText(key!, token);
    const nodesJson = parsed.nodes ? JSON.stringify(parsed.nodes) : null;
    stmts.push(
      `INSERT OR IGNORE INTO proxy_subscriptions (name, rules, nodes_json, token_hash, token_enc, version, updated_at, updated_by) ` +
        `VALUES (${q(name)}, ${q(parsed.rules)}, ${nodesJson ? q(nodesJson) : "NULL"}, ${q(hash)}, ${q(enc)}, 1, ${q(at)}, ${q(by)});`,
    );
    subCount++;
    console.log(`  subscription: ${name} (rules=${parsed.rules})`);
  }

  console.log(`\nPrepared ${nodeCount} node(s) and ${subCount} subscription(s).`);
  if (!apply) {
    console.log("Dry run only. Re-run with --apply to write to remote D1.");
    return;
  }
  if (!stmts.length) {
    console.log("Nothing to insert.");
    return;
  }
  const sqlFile = join(mkdtempSync(join(tmpdir(), "migrate-")), "migrate.sql");
  writeFileSync(sqlFile, stmts.join("\n"));
  wrangler("--file", sqlFile, "--yes");
  console.log("Migration applied to D1.");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
