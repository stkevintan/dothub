import { parse, stringify } from "yaml";
import { nodesFileSchema, rulesFileSchema, validate, type Config } from "../schema.js";
import { parseShareLink } from "../links.js";
import { fakeLookup, resolveSecrets, shapeFakes, type Lookup } from "../secrets.js";
import { selectNodes, type Selection } from "../subscriptions.js";
import { renderMihomo } from "./mihomo.js";
import { renderSingbox } from "./singbox.js";

export interface Sources {
  nodesYaml: string;
  rulesYaml: string;
  mihomoBaseYaml: string;
  singboxBaseJson: string;
}

/** Bot-vault items that may hold share links: name and password (the link). */
export interface VaultLink {
  item: string;
  link: string;
}

/** Placeholder used when rendering without the vault (checks and CI on pull requests). */
const FAKE_VAULT_NODE = { name: "vault-node", type: "ss" as const, server: "vault-node.example.com", port: 8388, method: "aes-256-gcm", password: "fake" };

/** Nodes from vault_nodes; errors name the item, never the link. */
export function vaultNodes(prefix: string, links: VaultLink[]) {
  const errors: string[] = [];
  const nodes = [];
  for (const { item, link } of links.filter((l) => l.item.startsWith(prefix)).sort((a, b) => a.item.localeCompare(b.item))) {
    try {
      nodes.push(parseShareLink(link, item.slice(prefix.length)));
    } catch (e) {
      errors.push(`vault item "${item}": ${(e as Error).message}`);
    }
  }
  if (errors.length) throw new Error("vault nodes are invalid:\n  - " + errors.join("\n  - "));
  return nodes;
}

/** Nothing to publish yet: not a failure, the current subscriptions stay as they are. */
export class NoNodesError extends Error {}

export interface Rendered {
  mihomo: string;
  singbox: string;
  warnings: string[];
}

function load(src: Sources): Config {
  const where = (file: string, e: unknown) => {
    const err = e as { issues?: { path: PropertyKey[]; message: string }[] };
    if (err.issues)
      return new Error(`${file} is invalid:\n` + err.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n"));
    return new Error(`${file}: ${(e as Error).message}`);
  };
  let nodes, rules;
  try {
    // No config/nodes.yaml: nodes come from the bot vault (items named node-*).
    nodes = nodesFileSchema.parse(src.nodesYaml.trim() ? (parse(src.nodesYaml) ?? {}) : { vault_nodes: { prefix: "node-" } });
  } catch (e) {
    throw where("config/nodes.yaml", e);
  }
  try {
    rules = rulesFileSchema.parse(parse(src.rulesYaml) ?? {});
  } catch (e) {
    throw where("config/rules.yaml", e);
  }
  return { ...nodes, ...rules };
}

/** Parse, validate, fill in secrets and render both client formats. */
export function render(src: Sources, lookup: Lookup, links: VaultLink[] = [], selection?: Selection): Rendered {
  const fake = lookup === fakeLookup;
  const loaded = load(src);
  const fromVault = loaded.vault_nodes ? (fake ? [FAKE_VAULT_NODE] : vaultNodes(loaded.vault_nodes.prefix, links)) : [];
  const all = [...loaded.nodes, ...fromVault];
  // With fake secrets the real node names are unknown: keep the placeholder.
  const raw = { ...loaded, nodes: fake ? all : selectNodes(all, selection).nodes };
  if (!raw.nodes.length && !raw.providers.length)
    throw new NoNodesError(
      loaded.vault_nodes
        ? `no nodes yet: add a share link as a bot-vault item named "${loaded.vault_nodes.prefix}…" (portal → Secrets → Add node)`
        : "no nodes: add some to config/nodes.yaml, or remove it to use the bot vault",
    );
  const groups = validate(raw);
  // Secrets are resolved only after validation, so error messages never contain them.
  const resolved = resolveSecrets(raw, lookup);
  const cfg = fake ? shapeFakes(resolved) : resolved;
  const resolvedGroups = groups.map((g) => ({ ...g, ...cfg.groups.find((x) => x.name === g.name)!, resolved: g.resolved }));

  const mihomo = renderMihomo(cfg, resolvedGroups, parse(src.mihomoBaseYaml) ?? {});
  const sb = renderSingbox(cfg, resolvedGroups, JSON.parse(src.singboxBaseJson));
  return {
    mihomo: stringify(mihomo, { lineWidth: 0 }),
    singbox: JSON.stringify(sb.config, null, 2) + "\n",
    warnings: sb.warnings,
  };
}
