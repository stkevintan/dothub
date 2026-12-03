/**
 * Format & schema checks on save. Real-client binary verification (sing-box / mihomo) runs on demand via Check.
 */
import { parse } from "yaml";
import { NoNodesError, render } from "../../src/render/index.js";
import { fakeLookup } from "../../src/secrets.js";
import { parseRuleSetFile } from "../../src/lists.js";

export type Validator = "proxy" | "syntax";

function syntax(path: string, content: string): void {
  if (/\.ya?ml$/.test(path)) {
    try {
      parse(content);
    } catch (e) {
      throw new Error(`${path}: ${(e as Error).message.split("\n")[0]}`);
    }
  } else if (/\.json$/.test(path)) {
    try {
      JSON.parse(content);
    } catch (e) {
      throw new Error(`${path}: invalid JSON: ${(e as Error).message}`);
    }
  }
}

const inDir = (files: Map<string, string>, dir: string) =>
  [...files.keys()].filter((p) => p.startsWith(dir) && p.endsWith(".yaml")).map((p) => p.slice(dir.length, -5));

/**
 * Check a space as it would be after the change. `files` maps path → content with the change
 * applied (a deleted file is absent). `referencedRules` lists rule-set names used by active
 * D1 subscriptions so deleting a referenced rule file is rejected.
 */
export function validateSpace(
  kind: Validator,
  files: Map<string, string>,
  changed: string,
  referencedRules?: Map<string, string[]>,
): void {
  const content = files.get(changed);
  const isRuleStore = kind === "proxy" && changed.startsWith("rule-sets/");
  if (content !== undefined && !isRuleStore) syntax(changed, content);
  if (kind !== "proxy") return;

  const need = (p: string) => {
    const c = files.get(p);
    if (c === undefined) throw new Error(`${p} is required`);
    return c;
  };
  if (changed.startsWith("rule-sets/")) {
    const m = changed.match(/^rule-sets\/(.+)\.yaml$/);
    if (!m) throw new Error(`${changed}: rule sets are files rule-sets/<name>.yaml`);
    if (content !== undefined) parseRuleSetFile(m[1]!, content, "rule-sets");
  }
  if (changed.startsWith("lists/")) {
    const m = changed.match(/^lists\/(.+)\.yaml$/);
    if (!m) throw new Error(`${changed}: lists are files lists/<name>.yaml`);
    if (content !== undefined) parseRuleSetFile(m[1]!, content, "lists");
  }
  const ruleSets = Object.fromEntries(inDir(files, "rule-sets/").map((n) => [n, files.get(`rule-sets/${n}.yaml`)!]));
  const lists = Object.fromEntries(inDir(files, "lists/").map((n) => [n, files.get(`lists/${n}.yaml`)!]));
  const rules = inDir(files, "rules/");
  if (!rules.length) throw new Error("at least one rule set (rules/<name>.yaml) is required");
  if (referencedRules) {
    for (const [ruleName, subs] of referencedRules.entries()) {
      if (!rules.includes(ruleName)) {
        throw new Error(`rule set "${ruleName}" is used by subscription(s): ${subs.join(", ")}`);
      }
    }
  }
  const toRender = changed.startsWith("rules/") ? rules.filter((r) => `rules/${r}.yaml` === changed) : rules;
  for (const r of toRender) {
    try {
      render(
        {
          nodes: [],
          rulesYaml: need(`rules/${r}.yaml`),
          mihomoBaseYaml: need("base/mihomo.yaml"),
          singboxBaseJson: need("base/singbox.json"),
          ruleSets,
          lists,
        },
        fakeLookup,
      );
    } catch (e) {
      if (e instanceof NoNodesError) continue;
      throw new Error(rules.length > 1 ? `rules/${r}.yaml: ${(e as Error).message}` : (e as Error).message);
    }
  }
}
