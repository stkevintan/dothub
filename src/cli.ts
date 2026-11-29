#!/usr/bin/env node
/**
 * Usage:
 *   tsx src/cli.ts check                         validate config, render with fake secrets
 *   tsx src/cli.ts refs                          list the vault items the config needs
 *   tsx src/cli.ts render --out DIR [--fake]     render; real secrets come as `bw list items` JSON on stdin
 *   tsx src/cli.ts secret ITEM[#FIELD]           print one vault value (vault JSON on stdin); prints nothing if absent
 *   tsx src/cli.ts tokens                        print subscription tokens (comma-separated) from vault JSON on stdin
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { NoNodesError, render, type Sources } from "./render/index.js";
import { fakeLookup, listRefs, subTokens, vaultLookup, type VaultItem } from "./secrets.js";

// Config files: CONFIG_ROOT (CI writes the D1 copy there), else ./defaults (seed copy in git).
const root = process.env.CONFIG_ROOT || join(process.cwd(), "defaults");
const read = (p: string) => readFileSync(join(root, p), "utf8");

function sources(): Sources {
  return {
    // Optional: without it, every bot-vault item named node-* is a node (see render/index.ts).
    nodesYaml: existsSync(join(root, "config/nodes.yaml")) ? read("config/nodes.yaml") : "",
    rulesYaml: read("config/rules.yaml"),
    mihomoBaseYaml: read("base/mihomo.yaml"),
    singboxBaseJson: read("base/singbox.json"),
  };
}

async function stdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === "check") {
    const out = render(sources(), fakeLookup);
    for (const w of out.warnings) console.warn("warning: " + w);
    console.log("ok");
    return;
  }
  if (cmd === "refs") {
    const s = sources();
    for (const r of listRefs([parse(s.nodesYaml), parse(s.rulesYaml)])) console.log(r);
    return;
  }
  if (cmd === "render") {
    const dir = arg("--out");
    if (!dir) throw new Error("render needs --out DIR");
    const fake = process.argv.includes("--fake");
    const items = fake ? [] : (JSON.parse(await stdin()) as VaultItem[]);
    const links = items.filter((i) => i.login?.password).map((i) => ({ item: i.name, link: i.login!.password! }));
    const out = render(sources(), fake ? fakeLookup : vaultLookup(items), links);
    for (const w of out.warnings) console.warn("warning: " + w);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "mihomo.yaml"), out.mihomo);
    writeFileSync(join(dir, "singbox.json"), out.singbox);
    console.log(`wrote ${dir}/mihomo.yaml and ${dir}/singbox.json`);
    return;
  }
  if (cmd === "secret") {
    const ref = process.argv[3];
    if (!ref) throw new Error("secret needs ITEM[#FIELD]");
    const [item, field] = ref.split("#") as [string, string | undefined];
    process.stdout.write(vaultLookup(JSON.parse(await stdin()) as VaultItem[])(item, field) ?? "");
    return;
  }
  if (cmd === "tokens") {
    process.stdout.write(subTokens(JSON.parse(await stdin()) as VaultItem[]).join(","));
    return;
  }
  console.error("usage: cli.ts check | refs | render --out DIR [--fake] | secret ITEM[#FIELD] | tokens");
  process.exit(2);
}

main().catch((e) => {
  console.error((e as Error).message);
  // 3 = nothing to publish (no nodes yet); deploy treats it as a skip, not a failure.
  process.exit(e instanceof NoNodesError ? 3 : 1);
});
