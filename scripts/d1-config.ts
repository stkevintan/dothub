/**
 * Move config files between the D1 store and a directory, or render a D1 subscription for verification.
 *
 *   tsx scripts/d1-config.ts pull --space proxy --dir DIR       D1 -> DIR
 *   tsx scripts/d1-config.ts push --space proxy --dir DIR [--if-empty] [--by NAME]
 *                                                               DIR -> D1 as new versions (seed, restore)
 *   tsx scripts/d1-config.ts render-sub --name NAME --out DIR   Render a subscription from D1 for verify.sh
 *
 * Uses `wrangler d1 execute cfg-portal --remote` with wrangler.toml; CLOUDFLARE_API_TOKEN,
 * CLOUDFLARE_ACCOUNT_ID, and (for render-sub) ENCRYPTION_KEY come from the environment.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { decryptJson, decryptText } from "../src/crypto.js";
import { DEFAULT_MIHOMO_BASE_YAML, DEFAULT_SINGBOX_BASE_JSON } from "../src/default-bases.js";
import { collectRuleSets } from "../src/lists.js";
import { render, type TaggedNode } from "../src/render/index.js";
import type { Node } from "../src/schema.js";
import type { Selection } from "../src/subscriptions.js";
import { insertIfMissingSql, q, upsertSql } from "./d1-sql.js";

const noSecrets = () => {
  throw new Error("Bitwarden ${bw:...} references are no longer supported");
};

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const cmd = process.argv[2];
const space = arg("--space") ?? "proxy";
const dir = arg("--dir");
if (cmd !== "pull" && cmd !== "push" && cmd !== "render-sub") {
  console.error("usage: d1-config.ts pull|push --space NAME --dir DIR [--if-empty] [--by NAME] | render-sub --name NAME --out DIR");
  process.exit(2);
}

// Run wrangler's own entry with this Node (no shell, so arguments are passed as they are).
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

async function main() {
  if (cmd === "pull") {
    if (!dir) throw new Error("pull requires --dir");
    const files = query<{ path: string; content: string }>(`SELECT path, content FROM files WHERE space = ${q(space)} ORDER BY path`);
    for (const f of files) {
      const target = join(dir, f.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.content);
    }
    console.log(`pulled ${files.length} file(s) of space "${space}" into ${dir}`);
    return;
  }

  if (cmd === "push") {
    if (!dir) throw new Error("push requires --dir");
    if (process.argv.includes("--if-empty")) {
      const n = query<{ n: number }>(`SELECT COUNT(*) AS n FROM files WHERE space = ${q(space)}`)[0]?.n ?? 0;
      if (n > 0) {
        console.log(`space "${space}" already has ${n} file(s); not seeding`);
        return;
      }
    }
    const at = new Date().toISOString();
    const by = arg("--by") ?? "ci";
    const prefix = (arg("--prefix") ?? "").replace(/^\/+|\/+$/g, "");
    const missingOnly = process.argv.includes("--missing-only");
    const files = walk(dir);
    const sqlFile = join(mkdtempSync(join(tmpdir(), "d1-")), "push.sql");
    writeFileSync(
      sqlFile,
      files
        .map((p) => {
          const target = prefix ? `${prefix}/${p}` : p;
          const content = readFileSync(join(dir, p), "utf8");
          return missingOnly ? insertIfMissingSql(space, target, content, at, by) : upsertSql(space, target, content, at, by);
        })
        .join("\n"),
    );
    wrangler("--file", sqlFile, "--yes");
    console.log(`pushed ${files.length} file(s) into space "${space}" (${missingOnly ? "only paths never previously created" : "unchanged ones keep their version"})`);
    return;
  }

  if (cmd === "render-sub") {
    const name = arg("--name");
    const outDir = arg("--out");
    const key = process.env.ENCRYPTION_KEY;
    if (!name || !outDir) throw new Error("render-sub requires --name and --out");
    if (!key) throw new Error("ENCRYPTION_KEY is required");
    const subRows = query<{ name: string; rules: string; routing_yaml: string | null; nodes_json: string | null; token_enc: string }>(
      `SELECT name, rules, routing_yaml, nodes_json, token_enc FROM proxy_subscriptions WHERE name = ${q(name)}`,
    );
    const sub = subRows[0];
    if (!sub) throw new Error(`subscription "${name}" not found in D1`);
    const fileRows = query<{ path: string; content: string }>(`SELECT path, content FROM files WHERE space = 'proxy'`);
    const files = new Map(fileRows.map((r) => [r.path, r.content]));
    const rulesYaml = sub.routing_yaml && sub.routing_yaml.trim() ? sub.routing_yaml : files.get(`rules/${sub.rules}.yaml`);
    const mihomoBaseYaml = files.get("base/mihomo.yaml") ?? DEFAULT_MIHOMO_BASE_YAML;
    const singboxBaseJson = files.get("base/singbox.json") ?? DEFAULT_SINGBOX_BASE_JSON;
    if (!rulesYaml) {
      throw new Error(`missing inline routing and rules/${sub.rules}.yaml in D1`);
    }
    const ruleSets = collectRuleSets(files);
    const lists: Record<string, string> = {};
    for (const [p, content] of files) {
      if (p.startsWith("lists/") && p.endsWith(".yaml")) lists[p.slice(6, -5)] = content;
    }
    const nodeRows = query<{ tags: string; config_enc: string }>(`SELECT tags, config_enc FROM proxy_nodes WHERE enabled = 1 ORDER BY name`);
    const nodes: TaggedNode[] = [];
    for (const r of nodeRows) {
      const cfg = await decryptJson<Node>(key, r.config_enc);
      let tags: string[] = [];
      try {
        const parsed = JSON.parse(r.tags);
        if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === "string");
      } catch {
        // ignore
      }
      nodes.push({ ...cfg, tags });
    }
    const selection = sub.nodes_json ? (JSON.parse(sub.nodes_json) as Selection) : undefined;
    const token = await decryptText(key, sub.token_enc);
    const subBase = process.env.SUB_BASE_URL?.replace(/\/+$/, "");
    const out = render(
      { nodesYaml: "", nodes, rulesYaml, mihomoBaseYaml, singboxBaseJson, ruleSets, lists },
      noSecrets,
      [],
      selection,
      {
        ruleMirror: subBase ? `${subBase}/gh` : undefined,
        listBase: subBase ? `${subBase}/${token}/lists` : undefined,
      },
    );
    for (const w of out.warnings) console.warn(`warning: ${name}: ${w}`);
    const target = join(outDir, name);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "mihomo.yaml"), out.mihomo);
    writeFileSync(join(target, "singbox.json"), out.singbox);
    console.log(`rendered subscription "${name}" into ${target}`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
