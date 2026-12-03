#!/usr/bin/env node
/**
 * Config lives under CONFIG_ROOT (CI writes the D1 copy there; default ./defaults):
 *   rules/<name>.yaml, base/mihomo.yaml, base/singbox.json, subscriptions/<name>.yaml,
 *   optional config/nodes.yaml.
 *
 * Usage:
 *   tsx src/cli.ts check [--out DIR]           render every rule set with fake secrets (into DIR/<rules>/),
 *                                              check every subscription
 *   tsx src/cli.ts refs                        list the ${bw:…} references the config uses
 *   tsx src/cli.ts render-all --out DIR        render every subscription that has a token; vault JSON
 *                                              (`bw list items`) on stdin. Writes DIR/<name>/{mihomo.yaml,
 *                                              singbox.json} and DIR/report.json (incl. token hashes)
 *   tsx src/cli.ts secret ITEM[#FIELD]         print one vault value (vault JSON on stdin)
 *
 * Exit codes: 0 ok (see report.json for per-subscription failures), 1 error,
 * 3 nothing to publish (no nodes or no subscriptions).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { NoNodesError, render, type Sources } from "./render/index.js";
import { fakeLookup, listRefs, vaultLookup, type VaultItem } from "./secrets.js";
import { parseSubscription, tokenItem } from "./subscriptions.js";

const root = process.env.CONFIG_ROOT || join(process.cwd(), "defaults");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const names = (dir: string) =>
  existsSync(join(root, dir))
    ? readdirSync(join(root, dir))
        .filter((f) => f.endsWith(".yaml"))
        .map((f) => f.slice(0, -5))
        .sort()
    : [];

function sources(rules: string): Sources {
  return {
    // Optional: without it, every bot-vault item named node-* is a node (see render/index.ts).
    nodesYaml: existsSync(join(root, "config/nodes.yaml")) ? read("config/nodes.yaml") : "",
    rulesYaml: read(`rules/${rules}.yaml`),
    mihomoBaseYaml: read("base/mihomo.yaml"),
    singboxBaseJson: read("base/singbox.json"),
    ruleSets: Object.fromEntries(names("rule-sets").map((n) => [n, read(`rule-sets/${n}.yaml`)])),
    lists: Object.fromEntries(names("lists").map((n) => [n, read(`lists/${n}.yaml`)])),
  };
}

/** The public base URL (deploy sets SUB_BASE_URL): rule files come from its mirror, own lists from it. */
const subBase = process.env.SUB_BASE_URL?.replace(/\/+$/, "");
const renderOptions = (token?: string) => ({
  ruleMirror: subBase ? `${subBase}/gh` : undefined,
  listBase: subBase && token ? `${subBase}/${token}/lists` : undefined,
});

async function stdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

class NothingToPublish extends Error {}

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
    if (!onlyRules) {
      for (const s of names("subscriptions")) {
        const sub = parseSubscription(read(`subscriptions/${s}.yaml`));
        if (!existsSync(join(root, `rules/${sub.rules}.yaml`))) throw new Error(`subscriptions/${s}: no rule set "${sub.rules}"`);
      }
    }
    console.log("ok");
    return;
  }
  if (cmd === "refs") {
    const docs = names("rules").map((r) => parse(read(`rules/${r}.yaml`)));
    if (existsSync(join(root, "config/nodes.yaml"))) docs.push(parse(read("config/nodes.yaml")));
    for (const r of listRefs(docs)) console.log(r);
    return;
  }
  if (cmd === "render-all") {
    const dir = arg("--out");
    if (!dir) throw new Error("render-all needs --out DIR");
    const items = JSON.parse(await stdin()) as VaultItem[];
    const lookup = vaultLookup(items);
    const links = items.filter((i) => i.login?.password).map((i) => ({ item: i.name, link: i.login!.password! }));
    const ok: string[] = [];
    const failed: { name: string; error: string }[] = [];
    const skipped: string[] = [];
    // Token hash of every subscription that has a token, rendered or not: a failed one keeps
    // serving its previous config under the same link.
    const tokens: Record<string, string> = {};
    let noNodes = 0;
    const only = arg("--only");
    const allSubs = names("subscriptions");
    if (only && !allSubs.includes(only)) throw new Error(`subscription "${only}" does not exist`);
    const subs = only ? [only] : allSubs;
    for (const name of subs) {
      const token = lookup(tokenItem(name), undefined);
      if (!token) {
        skipped.push(name);
        console.warn(`warning: subscription "${name}" has no token (vault item ${tokenItem(name)}); skipped`);
        continue;
      }
      tokens[name] = createHash("sha256").update(token).digest("hex");
      try {
        const sub = parseSubscription(read(`subscriptions/${name}.yaml`));
        if (!existsSync(join(root, `rules/${sub.rules}.yaml`))) throw new Error(`no rule set "${sub.rules}"`);
        const out = render(sources(sub.rules), lookup, links, sub.nodes, renderOptions(token));
        for (const w of out.warnings) console.warn(`warning: ${name}: ${w}`);
        const d = join(dir, name);
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, "mihomo.yaml"), out.mihomo);
        writeFileSync(join(d, "singbox.json"), out.singbox);
        ok.push(name);
      } catch (e) {
        if (e instanceof NoNodesError) noNodes++;
        failed.push({ name, error: (e as Error).message });
      }
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "report.json"), JSON.stringify({ subscriptions: subs, ok, failed, skipped, tokens }, null, 2));
    for (const f of failed) console.error(`subscription "${f.name}" failed: ${f.error}`);
    console.log(`rendered ${ok.length} subscription(s); ${failed.length} failed; ${skipped.length} without token`);
    if (!subs.length) throw new NothingToPublish("no subscriptions yet: create one in the portal (Subscriptions → New)");
    if (!ok.length && noNodes === failed.length && failed.length) throw new NothingToPublish("no nodes yet: add one in the portal (Secrets → Add node)");
    return;
  }
  if (cmd === "secret") {
    const ref = process.argv[3];
    if (!ref) throw new Error("secret needs ITEM[#FIELD]");
    const [item, field] = ref.split("#") as [string, string | undefined];
    process.stdout.write(vaultLookup(JSON.parse(await stdin()) as VaultItem[])(item, field) ?? "");
    return;
  }
  console.error("usage: cli.ts check | refs | render-all --out DIR | secret ITEM[#FIELD]");
  process.exit(2);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(e instanceof NothingToPublish || e instanceof NoNodesError ? 3 : 1);
});
