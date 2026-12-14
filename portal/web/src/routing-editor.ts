import { isMap, isSeq, parse, parseDocument, stringify, type Document, type YAMLMap, type YAMLSeq } from "yaml";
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

export type RuleMatcherKind =
  | "rule_set"
  | "domain_suffix"
  | "domain"
  | "domain_keyword"
  | "ip_cidr"
  | "ip_is_private";

export const RULE_MATCHERS: readonly RuleMatcherKind[] = [
  "rule_set",
  "domain_suffix",
  "domain",
  "domain_keyword",
  "ip_cidr",
  "ip_is_private",
];

export interface RoutingRule {
  matcher: RuleMatcherKind;
  values: string[];
  target: string;
}

export interface RoutingChain {
  name: string;
  node: string;
  via: string;
}

export interface RoutingDoc {
  groups: RoutingGroup[];
  chains?: RoutingChain[];
  rules: RoutingRule[];
  final: string;
  default_proxy?: string;
  inlineRuleSets?: Record<string, unknown>;
}

export type ParseRoutingResult =
  | { ok: true; doc: RoutingDoc }
  | { ok: false; error: string };

const ALLOWED_TOP_KEYS = new Set(["groups", "chains", "rule_sets", "rules", "final", "default_proxy"]);
const ALLOWED_CHAIN_KEYS = new Set(["name", "node", "via"]);
const ALLOWED_GROUP_KEYS = new Set(["name", "type", "members", "include", "exclude", "providers", "url", "interval"]);
const ALLOWED_RULE_KEYS = new Set([
  "rule_set",
  "domain_suffix",
  "domain",
  "domain_keyword",
  "ip_cidr",
  "ip_is_private",
  "target",
]);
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

  let chains: RoutingChain[] | undefined;
  if (obj.chains !== undefined) {
    if (!Array.isArray(obj.chains)) {
      return { ok: false, error: "chains must be a list." };
    }
    const parsedChains: RoutingChain[] = [];
    for (let i = 0; i < obj.chains.length; i++) {
      const c = obj.chains[i];
      if (!c || typeof c !== "object" || Array.isArray(c)) {
        return { ok: false, error: `chains[${i}] must be an object.` };
      }
      const cObj = c as Record<string, unknown>;
      for (const k of Object.keys(cObj)) {
        if (!ALLOWED_CHAIN_KEYS.has(k)) {
          return { ok: false, error: `chains[${i}] has unsupported field "${k}" — edit in YAML mode.` };
        }
      }
      if (typeof cObj.name !== "string" || typeof cObj.node !== "string" || typeof cObj.via !== "string") {
        return { ok: false, error: `chains[${i}] requires string fields name, node, and via.` };
      }
      parsedChains.push({ name: cObj.name, node: cObj.node, via: cObj.via });
    }
    if (parsedChains.length > 0) chains = parsedChains;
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
    if (typeof rObj.target !== "string") {
      return { ok: false, error: `rules[${i}].target must be a string.` };
    }
    if (matcher === "ip_is_private") {
      if (vals !== true) {
        return { ok: false, error: `rules[${i}].ip_is_private must be true.` };
      }
      rules.push({ matcher, values: [], target: rObj.target });
    } else {
      if (!isStringArray(vals)) {
        return { ok: false, error: `rules[${i}].${matcher} must be a string array.` };
      }
      rules.push({ matcher, values: [...vals], target: rObj.target });
    }
  }

  if (obj.default_proxy !== undefined && typeof obj.default_proxy !== "string") {
    return { ok: false, error: "default_proxy must be a string." };
  }
  const defaultProxy =
    typeof obj.default_proxy === "string" && obj.default_proxy.trim() !== ""
      ? obj.default_proxy.trim()
      : undefined;

  const finalTarget = typeof obj.final === "string" ? obj.final : "";
  return { ok: true, doc: { groups, chains, rules, final: finalTarget, default_proxy: defaultProxy, inlineRuleSets } };
}

function groupToPlain(g: RoutingGroup): Record<string, unknown> {
  const entry: Record<string, unknown> = { name: g.name, type: g.type };
  if (g.members && g.members.length > 0) entry.members = g.members;
  if (g.include) entry.include = g.include;
  if (g.exclude) entry.exclude = g.exclude;
  if (g.providers && g.providers.length > 0) entry.providers = g.providers;
  if (g.url) entry.url = g.url;
  if (g.interval !== undefined && Number.isFinite(g.interval) && g.interval > 0) entry.interval = g.interval;
  return entry;
}

function ruleToPlain(r: RoutingRule): Record<string, unknown> {
  if (r.matcher === "ip_is_private") {
    return {
      ip_is_private: true,
      target: r.target,
    };
  }
  return {
    [r.matcher]: r.values,
    target: r.target,
  };
}

export function serializeRoutingDoc(doc: RoutingDoc): string {
  const out: Record<string, unknown> = {
    groups: doc.groups.map(groupToPlain),
  };
  if (doc.chains && doc.chains.length > 0) {
    out.chains = doc.chains.map((c) => ({ name: c.name, node: c.node, via: c.via }));
  }
  if (doc.inlineRuleSets && Object.keys(doc.inlineRuleSets).length > 0) {
    out.rule_sets = doc.inlineRuleSets;
  }
  out.rules = doc.rules.map(ruleToPlain);
  out.final = doc.final;
  if (doc.default_proxy && doc.default_proxy.trim() !== "") {
    out.default_proxy = doc.default_proxy.trim();
  }
  return stringify(out, { lineWidth: 0 });
}

function canonicalKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalKey).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalKey(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function patchYamlMap(doc: Document, map: YAMLMap, next: Record<string, unknown>): void {
  const nextKeys = new Set(Object.keys(next));
  // Remove deleted keys
  for (const pair of [...map.items]) {
    const key = String(pair.key);
    if (!nextKeys.has(key)) {
      map.delete(key);
    }
  }
  // Update changed keys or add new ones while keeping unchanged nodes (and their comments)
  for (const [k, v] of Object.entries(next)) {
    const existing = map.get(k, true);
    if (existing && typeof existing === "object" && "toJSON" in existing && typeof existing.toJSON === "function") {
      if (canonicalKey(existing.toJSON()) === canonicalKey(v)) continue;
    } else if (canonicalKey(existing) === canonicalKey(v)) {
      continue;
    }
    map.set(k, doc.createNode(v));
  }
}

function updateSeqPreservingNodes(
  doc: Document,
  existingSeq: YAMLSeq | undefined,
  nextItems: Record<string, unknown>[],
  opts?: { matchByKey?: string; preferFlow?: boolean },
): YAMLSeq {
  const exactPool = new Map<string, unknown[]>();
  const keyPool = new Map<string, YAMLMap[]>();
  let flowCount = 0;

  if (existingSeq) {
    for (const item of existingSeq.items) {
      if (isMap(item)) {
        if (item.flow) flowCount++;
        const json = item.toJSON();
        const ck = canonicalKey(json);
        const list = exactPool.get(ck) ?? [];
        list.push(item);
        exactPool.set(ck, list);
        if (opts?.matchByKey && json && typeof json === "object") {
          const id = (json as Record<string, unknown>)[opts.matchByKey];
          if (typeof id === "string") {
            const klist = keyPool.get(id) ?? [];
            klist.push(item);
            keyPool.set(id, klist);
          }
        }
      }
    }
  }

  const useFlow =
    opts?.preferFlow ?? (existingSeq && existingSeq.items.length > 0 ? flowCount >= existingSeq.items.length / 2 : false);
  const used = new Set<unknown>();
  const nextNodes: Array<unknown | undefined> = new Array(nextItems.length).fill(undefined);

  // Pass 1: exact matches (keeps untouched items + comments across reorders)
  for (let i = 0; i < nextItems.length; i++) {
    const plain = nextItems[i]!;
    const exactList = exactPool.get(canonicalKey(plain));
    if (!exactList) continue;
    while (exactList.length > 0) {
      const cand = exactList.shift()!;
      if (!used.has(cand)) {
        used.add(cand);
        nextNodes[i] = cand;
        break;
      }
    }
  }

  // Pass 2: key matches (e.g. group with same name whose fields changed)
  if (opts?.matchByKey) {
    for (let i = 0; i < nextItems.length; i++) {
      if (nextNodes[i] !== undefined) continue;
      const plain = nextItems[i]!;
      const id = plain[opts.matchByKey];
      if (typeof id !== "string") continue;
      const klist = keyPool.get(id);
      if (!klist) continue;
      while (klist.length > 0) {
        const cand = klist.shift()!;
        if (!used.has(cand)) {
          used.add(cand);
          patchYamlMap(doc, cand, plain);
          nextNodes[i] = cand;
          break;
        }
      }
    }
  }

  // Pass 3: positional fallback (preserves comments on group renames and in-place rule edits)
  for (let i = 0; i < nextItems.length; i++) {
    if (nextNodes[i] !== undefined) continue;
    const plain = nextItems[i]!;
    const posCand = existingSeq?.items[i];
    if (posCand && isMap(posCand) && !used.has(posCand)) {
      used.add(posCand);
      patchYamlMap(doc, posCand, plain);
      nextNodes[i] = posCand;
      continue;
    }
    const node = doc.createNode(plain);
    if (useFlow && isMap(node)) {
      node.flow = true;
    }
    nextNodes[i] = node;
  }

  if (existingSeq) {
    existingSeq.items = nextNodes;
    return existingSeq;
  }
  const seq = doc.createNode(nextItems) as YAMLSeq;
  if (useFlow) {
    for (const item of seq.items) {
      if (isMap(item)) item.flow = true;
    }
  }
  return seq;
}

/**
 * Apply visual editor changes back onto the original YAML text while preserving
 * file/inline comments, `rule_sets`, and formatting of unchanged items.
 */
export function applyRoutingDoc(originalYaml: string, next: RoutingDoc): string {
  const doc = parseDocument(originalYaml);
  if (doc.errors.length > 0 || !isMap(doc.contents)) {
    return serializeRoutingDoc(next);
  }

  const existingGroups = doc.get("groups", true);
  const nextGroupsPlain = next.groups.map(groupToPlain);
  const groupsSeq = updateSeqPreservingNodes(
    doc,
    isSeq(existingGroups) ? existingGroups : undefined,
    nextGroupsPlain,
    { matchByKey: "name", preferFlow: false },
  );
  if (!isSeq(existingGroups)) {
    doc.set("groups", groupsSeq);
  }

  const existingRules = doc.get("rules", true);
  const nextRulesPlain = next.rules.map(ruleToPlain);
  const rulesSeq = updateSeqPreservingNodes(
    doc,
    isSeq(existingRules) ? existingRules : undefined,
    nextRulesPlain,
  );
  if (!isSeq(existingRules)) {
    doc.set("rules", rulesSeq);
  }

  if (doc.get("final") !== next.final) {
    doc.set("final", next.final);
  }

  const nextDefaultProxy = next.default_proxy?.trim() || undefined;
  if (nextDefaultProxy) {
    if (doc.get("default_proxy") !== nextDefaultProxy) {
      doc.set("default_proxy", nextDefaultProxy);
    }
  } else if (doc.has("default_proxy")) {
    doc.delete("default_proxy");
  }

  return doc.toString({ lineWidth: 0 });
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
