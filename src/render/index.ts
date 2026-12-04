import { parse, stringify } from "yaml";
import { nodesFileSchema, rulesFileSchema, validate, type Config, type Node } from "../schema.js";
import { parseNodeValue } from "../clash.js";
import { fakeLookup, resolveSecrets, shapeFakes, type Lookup } from "../secrets.js";
import { selectNodes, type Selection } from "../subscriptions.js";
import { renderMihomo } from "./mihomo.js";
import { renderSingbox } from "./singbox.js";
import { mirrored, precompiledSrsPath } from "../mirror.js";
import { inferMihomoFormat, isDomainOnly, parseList, parseRuleSetFile, type RuleList, type RuleSetSource } from "../lists.js";

export type TaggedNode = Node & { tags?: string[] };

export interface Sources {
  nodesYaml?: string;
  /** Structured nodes loaded directly from D1 (replaces Bitwarden vault_nodes). */
  nodes?: TaggedNode[];
  rulesYaml: string;
  mihomoBaseYaml: string;
  singboxBaseJson: string;
  /** Shared rule sets: name → content (or { content, ext }) of rule-sets/<name>.{yaml,json}. */
  ruleSets?: Record<string, RuleSetSource>;
  /** Legacy own lists: name → content of lists/<name>.yaml. */
  lists?: Record<string, string>;
}

/** Bot-vault items that may hold share links: name and password (the link). */
export interface VaultLink {
  item: string;
  link: string;
}

/** Placeholder used when rendering without the vault (checks and CI on pull requests). */
const FAKE_VAULT_NODE = { name: "vault-node", type: "ss" as const, server: "vault-node.example.com", port: 8388, method: "aes-256-gcm", password: "fake" };

/** Nodes from vault_nodes; errors name the item, never the link. */
/**
 * Nodes from vault items with the prefix. An item that does not parse (e.g. a stored link with
 * a setting that is refused since) is skipped with a warning: one bad item must not stop every
 * subscription from publishing. The portal shows such items with their error.
 */
export function vaultNodes(prefix: string, links: VaultLink[], warnings: string[] = []) {
  const nodes = [];
  for (const { item, link } of links.filter((l) => l.item.startsWith(prefix)).sort((a, b) => a.item.localeCompare(b.item))) {
    try {
      nodes.push(parseNodeValue(link, item.slice(prefix.length)));
    } catch (e) {
      warnings.push(`vault item "${item}" skipped: ${(e as Error).message}`);
    }
  }
  return nodes;
}

/** Nothing to publish yet: not a failure, the current subscriptions stay as they are. */
export class NoNodesError extends Error {}

export interface Rendered {
  mihomo: string;
  singbox: string;
  warnings: string[];
}

/** Where clients download own lists when rendering without a token (check, portal validation). */
export const PLACEHOLDER_LIST_BASE = "https://sub.invalid/TOKEN/lists";

function load(src: Sources, listBase: string): Config {
  const where = (file: string, e: unknown) => {
    const err = e as { issues?: { path: PropertyKey[]; message: string }[] };
    if (err.issues)
      return new Error(`${file} is invalid:\n` + err.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n"));
    return new Error(`${file}: ${(e as Error).message}`);
  };
  let nodes, rules;
  try {
    // No config/nodes.yaml: nodes come from D1 proxy_nodes (or vault_nodes in legacy callers).
    nodes = nodesFileSchema.parse(src.nodesYaml?.trim() ? (parse(src.nodesYaml) ?? {}) : src.nodes !== undefined ? {} : { vault_nodes: { prefix: "node-" } });
  } catch (e) {
    throw where("config/nodes.yaml", e);
  }
  try {
    rules = rulesFileSchema.parse(parse(src.rulesYaml) ?? {});
  } catch (e) {
    throw where("config/rules.yaml", e);
  }
  // Shared rule store (rule-sets/<name>.yaml, local or remote) plus legacy lists/<name>.yaml.
  const encodeListPath = (n: string) => n.split("/").map(encodeURIComponent).join("/");
  const localRuleSet = (listName: string, list: RuleList) => ({
    list: listName,
    // "domain" only without IP ranges or process rules: sing-box DNS rules use domain-only rule sets.
    behavior: isDomainOnly(list) ? ("domain" as const) : ("ipcidr" as const),
    mihomo: `${listBase}/${encodeListPath(listName)}.list`,
    mihomoBehavior: "classical" as const,
    mihomoFormat: "text" as const,
    mihomoDirect: true,
    singbox: `${listBase}/${encodeListPath(listName)}.json`,
    singboxDirect: true,
  });
  const needed = new Set<string>();
  for (const r of rules.rules) {
    for (const rs of r.rule_set ?? []) {
      if (!(rs in rules.rule_sets)) needed.add(rs);
    }
  }
  try {
    const sb = JSON.parse(src.singboxBaseJson) as { dns?: { rules?: { rule_set?: string | string[] }[] } };
    for (const dr of sb?.dns?.rules ?? []) {
      const sets = Array.isArray(dr.rule_set) ? dr.rule_set : dr.rule_set ? [dr.rule_set] : [];
      for (const rs of sets) {
        if (!(rs in rules.rule_sets)) needed.add(rs);
      }
    }
  } catch {
    // Invalid singboxBaseJson is reported later by renderSingbox.
  }
  const ruleSets: Config["rule_sets"] = {};
  for (const [name, content] of Object.entries(src.lists ?? {})) {
    try {
      ruleSets[name] = localRuleSet(name, parseList(name, content, "lists"));
    } catch (e) {
      if (needed.has(name)) throw e;
    }
  }
  for (const [name, entry] of Object.entries(src.ruleSets ?? {})) {
    const { content, ext } = typeof entry === "string" ? { content: entry, ext: "yaml" as const } : entry;
    let parsed;
    try {
      parsed = parseRuleSetFile(name, content, "rule-sets", ext);
    } catch (e) {
      if (needed.has(name)) throw e;
      continue;
    }
    if (parsed.kind === "local") {
      ruleSets[name] = localRuleSet(name, parsed);
    } else {
      const mihomo = parsed.mihomo ?? `${listBase}/${encodeListPath(name)}.list`;
      const srsPath = !parsed.singbox && parsed.mihomo ? precompiledSrsPath(parsed.mihomo) : undefined;
      const singbox =
        parsed.singbox ??
        (srsPath ? `${new URL(listBase).origin}${srsPath}` : `${listBase}/${encodeListPath(name)}.json`);
      ruleSets[name] = {
        behavior: parsed.behavior ?? "classical",
        mihomo,
        mihomoFormat: parsed.mihomo ? (parsed.format ?? inferMihomoFormat(parsed.mihomo)) : "text",
        mihomoBehavior: parsed.mihomo ? (parsed.behavior ?? "classical") : "classical",
        mihomoDirect: !parsed.mihomo,
        singbox,
        singboxDirect: !parsed.singbox,
      };
    }
  }
  // Inline rule_sets in rules/<name>.yaml remain supported and override store entries of the same name.
  const errors: string[] = [];
  for (const [name, rs] of Object.entries(rules.rule_sets)) {
    if (!("list" in rs)) {
      ruleSets[name] = { ...rs, mihomoFormat: rs.format };
      continue;
    }
    const storeEntry = src.ruleSets?.[rs.list];
    const legacyContent = src.lists?.[rs.list];
    if (storeEntry !== undefined) {
      const { content, ext } = typeof storeEntry === "string" ? { content: storeEntry, ext: "yaml" as const } : storeEntry;
      const parsed = parseRuleSetFile(rs.list, content, "rule-sets", ext);
      if (parsed.kind !== "local") {
        errors.push(`rule_sets.${name}: "${rs.list}" is a remote rule set, not a local list`);
        continue;
      }
      ruleSets[name] = localRuleSet(rs.list, parsed);
    } else if (legacyContent !== undefined) {
      ruleSets[name] = localRuleSet(rs.list, parseList(rs.list, legacyContent, "lists"));
    } else {
      errors.push(`rule_sets.${name}: unknown list "${rs.list}" (add rule-sets/${rs.list}.yaml)`);
    }
  }
  if (errors.length) throw new Error(`config/rules.yaml is invalid:\n` + errors.map((e) => `  - ${e}`).join("\n"));
  return { ...nodes, ...rules, rule_sets: ruleSets };
}

/** Parse, validate, fill in secrets and render both client formats. */
export interface RenderOptions {
  /** Base URL of the rule-file mirror (src/mirror.ts), e.g. https://sub.example.com/gh. */
  ruleMirror?: string;
  /** Where clients download own lists, e.g. https://sub.example.com/<token>/lists. */
  listBase?: string;
}

export function render(src: Sources, lookup: Lookup, links: VaultLink[] = [], selection?: Selection, opts: RenderOptions = {}): Rendered {
  const fake = lookup === fakeLookup;
  const loaded = load(src, (opts.listBase ?? PLACEHOLDER_LIST_BASE).replace(/\/+$/, ""));
  const skipped: string[] = [];
  const directNodes: TaggedNode[] = src.nodes ?? [];
  const fromVault: TaggedNode[] = loaded.vault_nodes ? (fake ? [FAKE_VAULT_NODE] : vaultNodes(loaded.vault_nodes.prefix, links, skipped)) : [];
  const all: TaggedNode[] = [...loaded.nodes, ...directNodes, ...fromVault];
  if (fake && !all.length) all.push(FAKE_VAULT_NODE);
  // With fake secrets the real node names are unknown: keep the placeholder.
  const picked = fake ? all : selectNodes(all, selection).nodes;
  const cleanNodes: Node[] = picked.map((n) => {
    const { tags: _tags, ...rest } = n;
    return rest as Node;
  });
  const raw = { ...loaded, nodes: cleanNodes };
  if (!raw.nodes.length && !raw.providers.length)
    throw new NoNodesError(
      src.nodes !== undefined
        ? "no nodes yet: add a node on the Nodes page"
        : loaded.vault_nodes
          ? `no nodes yet: add a share link as a bot-vault item named "${loaded.vault_nodes.prefix}…" (portal → Nodes → Add node)`
          : "no nodes: add some on the Nodes page",
    );
  const groups = validate(raw);
  // Secrets are resolved only after validation, so error messages never contain them.
  const resolved = resolveSecrets(raw, lookup);
  const shaped = fake ? shapeFakes(resolved) : resolved;
  // Own/converted lists and rule files the mirror serves are fetched directly; the rest through a proxy group.
  const direct = new Set(Object.entries(shaped.rule_sets).filter(([, rs]) => rs.list).map(([n]) => n));
  const cfg = opts.ruleMirror
    ? {
        ...shaped,
        rule_sets: Object.fromEntries(
          Object.entries(shaped.rule_sets).map(([name, rs]) => {
            if (rs.list) return [name, rs];
            const m = rs.mihomoDirect ? undefined : mirrored(rs.mihomo, opts.ruleMirror!);
            const s = rs.singboxDirect ? undefined : mirrored(rs.singbox, opts.ruleMirror!);
            return [
              name,
              {
                ...rs,
                mihomo: m ?? rs.mihomo,
                mihomoDirect: rs.mihomoDirect || !!m,
                singbox: s ?? rs.singbox,
                singboxDirect: rs.singboxDirect || !!s,
              },
            ];
          }),
        ),
      }
    : shaped;
  const resolvedGroups = groups.map((g) => ({ ...g, ...cfg.groups.find((x) => x.name === g.name)!, resolved: g.resolved }));

  const mihomo = renderMihomo(cfg, resolvedGroups, parse(src.mihomoBaseYaml) ?? {}, direct);
  const sb = renderSingbox(cfg, resolvedGroups, JSON.parse(src.singboxBaseJson), direct);
  return {
    mihomo: stringify(mihomo, { lineWidth: 0 }),
    singbox: JSON.stringify(sb.config, null, 2) + "\n",
    warnings: [...skipped, ...sb.warnings],
  };
}
