import { parse, stringify } from "yaml";
import { nodesFileSchema, rulesFileSchema, validate, type Config } from "../schema.js";
import { fakeLookup, resolveSecrets, shapeFakes, type Lookup } from "../secrets.js";
import { renderMihomo } from "./mihomo.js";
import { renderSingbox } from "./singbox.js";

export interface Sources {
  nodesYaml: string;
  rulesYaml: string;
  mihomoBaseYaml: string;
  singboxBaseJson: string;
}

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
    nodes = nodesFileSchema.parse(parse(src.nodesYaml) ?? {});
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
export function render(src: Sources, lookup: Lookup): Rendered {
  const fake = lookup === fakeLookup;
  const raw = load(src);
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
