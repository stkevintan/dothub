/**
 * Format & schema checks on save. Real-client binary verification (sing-box / mihomo) runs on demand via Check.
 */
import { parse } from "yaml";
import { DEFAULT_MIHOMO_BASE_YAML, DEFAULT_SINGBOX_BASE_JSON } from "../../src/default-bases.js";
import { NoNodesError, render } from "../../src/render/index.js";
import { rulesFileSchema } from "../../src/schema.js";
import { fakeLookup } from "../../src/secrets.js";
import { collectRuleSets, parseRuleSetFile, parseRuleSetPath } from "../../src/lists.js";

export type Validator = "proxy" | "syntax";

export interface SubscriptionRefs {
  /** Legacy subscriptions referencing rules/<name>.yaml (routing_yaml is null). */
  profileRefs?: Map<string, string[]>;
  /** Subscriptions with inline routing YAML (sub name -> routing_yaml). */
  inlineRouting?: Map<string, string>;
  /** Known enabled node names (with tags) so groups naming explicit nodes validate cleanly. */
  nodes?: Array<{ name: string; tags: string[] }>;
}

function normalizeRefs(input?: Map<string, string[]> | SubscriptionRefs): {
  profileRefs?: Map<string, string[]>;
  inlineRouting?: Map<string, string>;
  nodes?: Array<{ name: string; tags: string[] }>;
} {
  if (!input) return {};
  if (input instanceof Map) return { profileRefs: input };
  return input;
}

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
  referencedRules?: Map<string, string[]> | SubscriptionRefs,
): void {
  const content = files.get(changed);
  const isRuleStore = kind === "proxy" && changed.startsWith("rule-sets/");
  if (content !== undefined && !isRuleStore) syntax(changed, content);
  if (kind !== "proxy") return;

  const { profileRefs, inlineRouting, nodes: refNodes } = normalizeRefs(referencedRules);
  const dummyNodes = (refNodes ?? []).map((n) => ({
    name: n.name,
    type: "trojan" as const,
    server: "example.invalid",
    port: 443,
    password: "fake",
    tags: n.tags,
  }));
  const mihomoBaseYaml = files.get("base/mihomo.yaml") ?? DEFAULT_MIHOMO_BASE_YAML;
  const singboxBaseJson = files.get("base/singbox.json") ?? DEFAULT_SINGBOX_BASE_JSON;
  if (changed.startsWith("rule-sets/")) {
    const m = parseRuleSetPath(changed);
    if (!m) throw new Error(`${changed}: rule sets are files rule-sets/<name>.yaml or rule-sets/<name>.json`);
    if (content !== undefined) parseRuleSetFile(m.name, content, "rule-sets", m.ext);
  }
  if (changed.startsWith("lists/")) {
    const m = changed.match(/^lists\/(.+)\.yaml$/);
    if (!m) throw new Error(`${changed}: lists are files lists/<name>.yaml`);
    if (content !== undefined) parseRuleSetFile(m[1]!, content, "lists");
  }
  const ruleSets = collectRuleSets(files);
  const lists = Object.fromEntries(inDir(files, "lists/").map((n) => [n, files.get(`lists/${n}.yaml`)!]));
  const rules = inDir(files, "rules/");
  if (profileRefs) {
    for (const [ruleName, subs] of profileRefs.entries()) {
      if (!rules.includes(ruleName)) {
        throw new Error(`rule set "${ruleName}" is used by subscription(s): ${subs.join(", ")}`);
      }
    }
  }
  const activeRules = profileRefs ? rules.filter((r) => profileRefs.has(r)) : rules;
  const toRender = changed.startsWith("rules/") ? rules.filter((r) => `rules/${r}.yaml` === changed) : activeRules;
  for (const r of toRender) {
    try {
      render(
        {
          nodes: dummyNodes,
          rulesYaml: files.get(`rules/${r}.yaml`)!,
          mihomoBaseYaml,
          singboxBaseJson,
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
  if (inlineRouting && !changed.startsWith("rules/")) {
    for (const [subName, routingYaml] of inlineRouting.entries()) {
      try {
        render(
          {
            nodes: dummyNodes,
            rulesYaml: routingYaml,
            mihomoBaseYaml,
            singboxBaseJson,
            ruleSets,
            lists,
          },
          fakeLookup,
        );
      } catch (e) {
        if (e instanceof NoNodesError) continue;
        throw new Error(`subscription "${subName}": ${(e as Error).message}`);
      }
    }
  }
}

function ruleSetStem(path: string): string | undefined {
  const rs = parseRuleSetPath(path);
  if (rs) return rs.name;
  const legacy = path.match(/^lists\/(.+)\.yaml$/);
  return legacy?.[1];
}

function routingUsesRuleSet(raw: string, stem: string): boolean {
  let parsed;
  try {
    parsed = rulesFileSchema.parse(parse(raw) ?? {});
  } catch {
    return false;
  }
  const usedInRules = parsed.rules.some((rule) => rule.rule_set?.includes(stem) && !(stem in parsed.rule_sets));
  const usedInLists = Object.values(parsed.rule_sets).some((rs) => "list" in rs && rs.list === stem);
  return usedInRules || usedInLists;
}

function findRuleSetRef(
  files: Map<string, string>,
  rules: string[],
  stem: string,
  inlineRouting?: Map<string, string>,
): string | undefined {
  for (const r of rules) {
    const raw = files.get(`rules/${r}.yaml`);
    if (raw && routingUsesRuleSet(raw, stem)) return `rules/${r}.yaml`;
  }
  if (inlineRouting) {
    for (const [subName, raw] of inlineRouting.entries()) {
      if (routingUsesRuleSet(raw, stem)) return `subscription "${subName}"`;
    }
  }
  const sbRaw = files.get("base/singbox.json") ?? DEFAULT_SINGBOX_BASE_JSON;
  if (sbRaw) {
    try {
      const sb = JSON.parse(sbRaw) as { dns?: { rules?: { rule_set?: string | string[] }[] } };
      for (const dr of sb?.dns?.rules ?? []) {
        const sets = Array.isArray(dr.rule_set) ? dr.rule_set : dr.rule_set ? [dr.rule_set] : [];
        if (sets.includes(stem)) return "base/singbox.json";
      }
    } catch {
      // ignore invalid base json here
    }
  }
  return undefined;
}

/**
 * Structural check for renaming `from` → `to` without blocking unreferenced extension changes, so
 * a user can rename e.g. `rule-sets/sb.yaml` → `rule-sets/sb.json` before editing its body into
 * JSON, while still protecting actively referenced rule sets.
 */
export function validateRename(
  kind: Validator,
  files: Map<string, string>,
  from: string,
  to: string,
  referencedRules?: Map<string, string[]> | SubscriptionRefs,
): void {
  if (kind !== "proxy") return;
  const { profileRefs, inlineRouting } = normalizeRefs(referencedRules);
  if (to.startsWith("rule-sets/") && !parseRuleSetPath(to)) {
    throw new Error(`${to}: rule sets are files rule-sets/<name>.yaml or rule-sets/<name>.json`);
  }
  if (to.startsWith("lists/") && !/^lists\/(.+)\.yaml$/.test(to)) {
    throw new Error(`${to}: lists are files lists/<name>.yaml`);
  }
  // Reject duplicate stems across .yaml and .json (path-only check; does not parse file content).
  const ruleSets = collectRuleSets(files);
  const rules = inDir(files, "rules/");
  if (profileRefs) {
    for (const [ruleName, subs] of profileRefs.entries()) {
      if (!rules.includes(ruleName)) {
        throw new Error(`rule set "${ruleName}" is used by subscription(s): ${subs.join(", ")}`);
      }
    }
  }
  const activeRules = profileRefs ? rules.filter((r) => profileRefs.has(r)) : rules;
  const fromStem = ruleSetStem(from);
  const toStem = ruleSetStem(to);
  if (fromStem && fromStem !== toStem && !(fromStem in ruleSets) && !files.has(`lists/${fromStem}.yaml`)) {
    const ref = findRuleSetRef(files, activeRules, fromStem, inlineRouting);
    if (ref) throw new Error(`${from} is referenced by ${ref}`);
  }
  // If the target rule-set stem is actively referenced (e.g. renaming referenced foo.yaml → foo.json),
  // its content must parse under the new extension or live subscriptions would break immediately.
  if (toStem) {
    const ref = findRuleSetRef(files, activeRules, toStem, inlineRouting);
    if (ref) {
      const content = files.get(to)!;
      const rs = parseRuleSetPath(to);
      try {
        if (rs) parseRuleSetFile(rs.name, content, "rule-sets", rs.ext);
        else parseRuleSetFile(toStem, content, "lists");
      } catch (e) {
        throw new Error(`${to} is referenced by ${ref}: ${(e as Error).message}`);
      }
    }
  }
  // A file moved into rules/ becomes a routing profile: it must render, or every later base/rule-set save fails.
  if (to.startsWith("rules/") && to.endsWith(".yaml")) {
    validateSpace(kind, files, to, referencedRules);
  }
}

/**
 * Structural check for batch folder rename or delete. `files` is the candidate space state after
 * removing `removed` and adding `added`.
 */
export function validateFolderMutation(
  kind: Validator,
  files: Map<string, string>,
  removed: string[],
  added: string[],
  referencedRules?: Map<string, string[]> | SubscriptionRefs,
): void {
  if (kind !== "proxy") return;
  const { profileRefs, inlineRouting } = normalizeRefs(referencedRules);
  for (const to of added) {
    if (to.startsWith("rule-sets/") && !parseRuleSetPath(to)) {
      throw new Error(`${to}: rule sets are files rule-sets/<name>.yaml or rule-sets/<name>.json`);
    }
    if (to.startsWith("lists/") && !/^lists\/(.+)\.yaml$/.test(to)) {
      throw new Error(`${to}: lists are files lists/<name>.yaml`);
    }
  }
  const ruleSets = collectRuleSets(files);
  const rules = inDir(files, "rules/");
  if (profileRefs) {
    for (const [ruleName, subs] of profileRefs.entries()) {
      if (!rules.includes(ruleName)) {
        throw new Error(`rule set "${ruleName}" is used by subscription(s): ${subs.join(", ")}`);
      }
    }
  }
  const activeRules = profileRefs ? rules.filter((r) => profileRefs.has(r)) : rules;
  for (const from of removed) {
    const fromStem = ruleSetStem(from);
    if (fromStem && !(fromStem in ruleSets) && !files.has(`lists/${fromStem}.yaml`)) {
      const ref = findRuleSetRef(files, activeRules, fromStem, inlineRouting);
      if (ref) throw new Error(`${from} is referenced by ${ref}`);
    }
  }
  for (const to of added) {
    const toStem = ruleSetStem(to);
    if (toStem) {
      const ref = findRuleSetRef(files, activeRules, toStem, inlineRouting);
      if (ref) {
        const content = files.get(to)!;
        const rs = parseRuleSetPath(to);
        try {
          if (rs) parseRuleSetFile(rs.name, content, "rule-sets", rs.ext);
          else parseRuleSetFile(toStem, content, "lists");
        } catch (e) {
          throw new Error(`${to} is referenced by ${ref}: ${(e as Error).message}`);
        }
      }
    }
    if (to.startsWith("rules/") && to.endsWith(".yaml")) {
      validateSpace(kind, files, to, referencedRules);
    }
  }
}
