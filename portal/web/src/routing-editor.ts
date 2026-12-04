import { parse, stringify } from "yaml";
import type { StoredFile } from "./api.js";
import { ruleSetKind } from "./explorer.js";

export type GroupType = "select" | "url-test" | "fallback";

export interface RoutingGroup {
  name: string;
  type: GroupType;
  members?: string[];
  include?: string;
  exclude?: string;
  providers?: string[];
  url?: string;
  interval?: number;
}

export type RuleMatcherKind = "rule_set" | "domain_suffix" | "domain" | "domain_keyword" | "ip_cidr";

export const RULE_MATCHERS: readonly RuleMatcherKind[] = [
  "rule_set",
  "domain_suffix",
  "domain",
  "domain_keyword",
  "ip_cidr",
];

export interface RoutingRule {
  matcher: RuleMatcherKind;
  values: string[];
  target: string;
}

export interface RoutingDoc {
  groups: RoutingGroup[];
  rules: RoutingRule[];
  final: string;
  inlineRuleSets?: Record<string, unknown>;
}

export type ParseRoutingResult =
  | { ok: true; doc: RoutingDoc }
  | { ok: false; error: string };

const ALLOWED_TOP_KEYS = new Set(["groups", "rule_sets", "rules", "final"]);
const ALLOWED_GROUP_KEYS = new Set(["name", "type", "members", "include", "exclude", "providers", "url", "interval"]);
const ALLOWED_RULE_KEYS = new Set(["rule_set", "domain_suffix", "domain", "domain_keyword", "ip_cidr", "target"]);
const GROUP_TYPES = new Set<string>(["select", "url-test", "fallback"]);

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

export function parseRoutingDoc(yamlText: string): ParseRoutingResult {
  let raw: unknown;
  try {
    raw = parse(yamlText);
  } catch (e) {
    return { ok: false, error: (e as Error).message.split("\n")[0] || "Invalid YAML" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Routing file must be a YAML mapping." };
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_TOP_KEYS.has(k)) {
      return { ok: false, error: `Unsupported top-level key "${k}" — edit in YAML mode.` };
    }
  }

  if (!Array.isArray(obj.groups)) {
    return { ok: false, error: "Missing groups list." };
  }
  const groups: RoutingGroup[] = [];
  for (let i = 0; i < obj.groups.length; i++) {
    const g = obj.groups[i];
    if (!g || typeof g !== "object" || Array.isArray(g)) {
      return { ok: false, error: `groups[${i}] must be an object.` };
    }
    const gObj = g as Record<string, unknown>;
    for (const k of Object.keys(gObj)) {
      if (!ALLOWED_GROUP_KEYS.has(k)) {
        return { ok: false, error: `groups[${i}] has unsupported field "${k}" — edit in YAML mode.` };
      }
    }
    if (typeof gObj.name !== "string") {
      return { ok: false, error: `groups[${i}].name must be a string.` };
    }
    if (typeof gObj.type !== "string" || !GROUP_TYPES.has(gObj.type)) {
      return { ok: false, error: `groups[${i}].type must be select, url-test, or fallback.` };
    }
    if (gObj.members !== undefined && !isStringArray(gObj.members)) {
      return { ok: false, error: `groups[${i}].members must be a string array.` };
    }
    if (gObj.providers !== undefined && !isStringArray(gObj.providers)) {
      return { ok: false, error: `groups[${i}].providers must be a string array.` };
    }
    if (gObj.include !== undefined && typeof gObj.include !== "string") {
      return { ok: false, error: `groups[${i}].include must be a string.` };
    }
    if (gObj.exclude !== undefined && typeof gObj.exclude !== "string") {
      return { ok: false, error: `groups[${i}].exclude must be a string.` };
    }
    if (gObj.url !== undefined && typeof gObj.url !== "string") {
      return { ok: false, error: `groups[${i}].url must be a string.` };
    }
    if (gObj.interval !== undefined && typeof gObj.interval !== "number") {
      return { ok: false, error: `groups[${i}].interval must be a number.` };
    }
    const group: RoutingGroup = { name: gObj.name, type: gObj.type as GroupType };
    if (gObj.members?.length) group.members = [...gObj.members];
    if (gObj.include !== undefined && gObj.include !== "") group.include = gObj.include;
    if (gObj.exclude !== undefined && gObj.exclude !== "") group.exclude = gObj.exclude;
    if (gObj.providers?.length) group.providers = [...gObj.providers];
    if (gObj.url !== undefined && gObj.url !== "") group.url = gObj.url;
    if (gObj.interval !== undefined) group.interval = gObj.interval;
    groups.push(group);
  }

  let inlineRuleSets: Record<string, unknown> | undefined;
  if (obj.rule_sets !== undefined) {
    if (!obj.rule_sets || typeof obj.rule_sets !== "object" || Array.isArray(obj.rule_sets)) {
      return { ok: false, error: "rule_sets must be a mapping." };
    }
    const entries = obj.rule_sets as Record<string, unknown>;
    if (Object.keys(entries).length > 0) inlineRuleSets = entries;
  }

  const rawRules = obj.rules ?? [];
  if (!Array.isArray(rawRules)) {
    return { ok: false, error: "rules must be a list." };
  }
  const rules: RoutingRule[] = [];
  for (let i = 0; i < rawRules.length; i++) {
    const r = rawRules[i];
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      return { ok: false, error: `rules[${i}] must be an object.` };
    }
    const rObj = r as Record<string, unknown>;
    for (const k of Object.keys(rObj)) {
      if (!ALLOWED_RULE_KEYS.has(k)) {
        return { ok: false, error: `rules[${i}] has unsupported field "${k}" — edit in YAML mode.` };
      }
    }
    const presentMatchers = RULE_MATCHERS.filter((m) => rObj[m] !== undefined);
    if (presentMatchers.length !== 1) {
      return { ok: false, error: `rules[${i}] must have exactly one matcher.` };
    }
    const matcher = presentMatchers[0]!;
    const vals = rObj[matcher];
    if (!isStringArray(vals)) {
      return { ok: false, error: `rules[${i}].${matcher} must be a string array.` };
    }
    if (typeof rObj.target !== "string") {
      return { ok: false, error: `rules[${i}].target must be a string.` };
    }
    rules.push({ matcher, values: [...vals], target: rObj.target });
  }

  const finalTarget = typeof obj.final === "string" ? obj.final : "";
  return { ok: true, doc: { groups, rules, final: finalTarget, inlineRuleSets } };
}

export function serializeRoutingDoc(doc: RoutingDoc): string {
  const out: Record<string, unknown> = {
    groups: doc.groups.map((g) => {
      const entry: Record<string, unknown> = { name: g.name, type: g.type };
      if (g.members && g.members.length > 0) entry.members = g.members;
      if (g.include) entry.include = g.include;
      if (g.exclude) entry.exclude = g.exclude;
      if (g.providers && g.providers.length > 0) entry.providers = g.providers;
      if (g.url) entry.url = g.url;
      if (g.interval !== undefined && Number.isFinite(g.interval) && g.interval > 0) entry.interval = g.interval;
      return entry;
    }),
  };
  if (doc.inlineRuleSets && Object.keys(doc.inlineRuleSets).length > 0) {
    out.rule_sets = doc.inlineRuleSets;
  }
  out.rules = doc.rules.map((r) => ({
    [r.matcher]: r.values,
    target: r.target,
  }));
  out.final = doc.final;
  return stringify(out, { lineWidth: 0 });
}

export interface AvailableRuleSet {
  name: string;
  path: string;
  kind: "local" | "remote";
}

/** List canonical rule-set reference names from proxy space files (`rule-sets/*` takes precedence over `lists/*`). */
export function listAvailableRuleSets(files: Iterable<Pick<StoredFile, "path" | "content">>): AvailableRuleSet[] {
  const byName = new Map<string, AvailableRuleSet>();
  const list = [...files];
  for (const f of list) {
    if (f.path.startsWith("lists/") && f.path.endsWith(".yaml")) {
      const name = f.path.slice("lists/".length, -5);
      if (name && !byName.has(name)) {
        byName.set(name, { name, path: f.path, kind: "local" });
      }
    }
  }
  for (const f of list) {
    if (f.path.startsWith("rule-sets/") && (f.path.endsWith(".yaml") || f.path.endsWith(".json"))) {
      const name = f.path.slice("rule-sets/".length, -5);
      const kind = ruleSetKind(f.path, f.content) ?? "local";
      if (name) {
        byName.set(name, { name, path: f.path, kind });
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
