/**
 * Move config files between the D1 store (design section 13) and a directory.
 *
 *   tsx scripts/d1-config.ts pull --space proxy --dir DIR       D1 -> DIR (for rendering and backups)
 *   tsx scripts/d1-config.ts push --space proxy --dir DIR [--if-empty] [--by NAME]
 *                                                               DIR -> D1 as new versions (seed, restore)
 *
 * Uses `wrangler d1 execute cfg-portal --remote` with portal/wrangler.toml; CLOUDFLARE_API_TOKEN
 * and CLOUDFLARE_ACCOUNT_ID come from the environment.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { q, upsertSql } from "./d1-sql.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const cmd = process.argv[2];
const space = arg("--space") ?? "proxy";
const dir = arg("--dir");
if (!dir || (cmd !== "pull" && cmd !== "push")) {
  console.error("usage: d1-config.ts pull|push --space NAME --dir DIR [--if-empty] [--by NAME]");
  process.exit(2);
}

// Run wrangler's own entry with this Node (no shell, so arguments are passed as they are).
const WRANGLER = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "bin", "wrangler.js");
const wrangler = (...args: string[]) =>
  execFileSync(process.execPath, [WRANGLER, "d1", "execute", "cfg-portal", "--remote", "-c", "portal/wrangler.toml", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });

function query<T>(sql: string): T[] {
  const out = JSON.parse(wrangler("--json", "--command", sql)) as { results: T[] }[];
  return out[0]?.results ?? [];
}

function walk(root: string): string[] {
  const out: string[] = [];
  const go = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) go(p);
      else out.push(relative(root, p).split(sep).join("/"));
    }
  };
  go(root);
  return out.sort();
}

if (cmd === "pull") {
  const files = query<{ path: string; content: string }>(`SELECT path, content FROM files WHERE space = ${q(space)} ORDER BY path`);
  for (const f of files) {
    const target = join(dir, f.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.content);
  }
  console.log(`pulled ${files.length} file(s) of space "${space}" into ${dir}`);
} else {
  if (process.argv.includes("--if-empty")) {
    const n = query<{ n: number }>(`SELECT COUNT(*) AS n FROM files WHERE space = ${q(space)}`)[0]?.n ?? 0;
    if (n > 0) {
      console.log(`space "${space}" already has ${n} file(s); not seeding`);
      process.exit(0);
    }
  }
  const at = new Date().toISOString();
  const by = arg("--by") ?? "ci";
  const files = walk(dir);
  const sqlFile = join(mkdtempSync(join(tmpdir(), "d1-")), "push.sql");
  writeFileSync(sqlFile, files.map((p) => upsertSql(space, p, readFileSync(join(dir, p), "utf8"), at, by)).join("\n"));
  wrangler("--file", sqlFile, "--yes");
  console.log(`pushed ${files.length} file(s) into space "${space}" (unchanged ones keep their version)`);
}
