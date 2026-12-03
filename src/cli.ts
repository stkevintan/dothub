#!/usr/bin/env node
/**
 * Config lives under CONFIG_ROOT (CI writes the D1 copy there; default ./defaults):
 *   rules/<name>.yaml, base/mihomo.yaml, base/singbox.json, rule-sets/<name>.yaml.
 *
 * Usage:
 *   tsx src/cli.ts check [--out DIR] [--rules NAME]
 *     Render every (or one) routing profile with dummy nodes (into DIR/<rules>/).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectRuleSets } from "./lists.js";
import { render, type Sources } from "./render/index.js";
import { fakeLookup } from "./secrets.js";

const root = process.env.CONFIG_ROOT || join(process.cwd(), "defaults");
const read = (p: string) => readFileSync(join(root, p), "utf8");

function walkFiles(baseDir: string, prefix = ""): string[] {
  if (!existsSync(baseDir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(join(baseDir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

const names = (dir: string) =>
  walkFiles(join(root, dir))
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => f.slice(0, -5));

function readRuleSets() {
  const entries: [string, string][] = walkFiles(join(root, "rule-sets"))
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".json"))
    .map((f) => [`rule-sets/${f}`, read(`rule-sets/${f}`)]);
  return collectRuleSets(entries);
}

function sources(rules: string): Sources {
  return {
    nodesYaml: existsSync(join(root, "config/nodes.yaml")) ? read("config/nodes.yaml") : "",
    rulesYaml: read(`rules/${rules}.yaml`),
    mihomoBaseYaml: read("base/mihomo.yaml"),
    singboxBaseJson: read("base/singbox.json"),
    ruleSets: readRuleSets(),
    lists: Object.fromEntries(names("lists").map((n) => [n, read(`lists/${n}.yaml`)])),
  };
}

/** The public base URL (deploy sets SUB_BASE_URL): rule files come from its mirror. */
const subBase = process.env.SUB_BASE_URL?.replace(/\/+$/, "");
const renderOptions = () => ({
  ruleMirror: subBase ? `${subBase}/gh` : undefined,
});

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === "check") {
    const dir = arg("--out");
    const onlyRules = arg("--rules");
    const ruleNames = onlyRules ? [onlyRules] : names("rules");
    if (onlyRules && !existsSync(join(root, `rules/${onlyRules}.yaml`))) {
      throw new Error(`rules/${onlyRules}.yaml does not exist`);
    }
    for (const r of ruleNames) {
      const out = render(sources(r), fakeLookup, [], undefined, renderOptions());
      for (const w of out.warnings) console.warn(`warning: rules/${r}: ${w}`);
      if (dir) {
        mkdirSync(join(dir, r), { recursive: true });
        writeFileSync(join(dir, r, "mihomo.yaml"), out.mihomo);
        writeFileSync(join(dir, r, "singbox.json"), out.singbox);
      }
    }
    console.log("ok");
    return;
  }
  console.error("usage: cli.ts check [--out DIR] [--rules NAME]");
  process.exit(2);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
