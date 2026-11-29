/**
 * Format checks on save (design sections 13 and 14). Publishing still runs the real clients in CI.
 */
import { parse } from "yaml";
import { NoNodesError, render } from "../../src/render/index.js";
import { fakeLookup } from "../../src/secrets.js";
import { parseSubscription, selectNodes } from "../../src/subscriptions.js";

export type Validator = "proxy" | "syntax";

function syntax(path: string, content: string): void {
  if (/\.ya?ml(\.tmpl)?$/.test(path)) {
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
 * applied (a deleted file is absent). Throws an Error whose message is shown to the user.
 */
export function validateSpace(kind: Validator, files: Map<string, string>, changed: string): void {
  const content = files.get(changed);
  if (content !== undefined) syntax(changed, content);
  if (kind !== "proxy") return;

  const need = (p: string) => {
    const c = files.get(p);
    if (c === undefined) throw new Error(`${p} is required`);
    return c;
  };
  const rules = inDir(files, "rules/");
  if (!rules.length) throw new Error("at least one rule set (rules/<name>.yaml) is required");
  // Only what the change can affect: one rule set, or all of them for shared files.
  const toRender = changed.startsWith("rules/") ? rules.filter((r) => `rules/${r}.yaml` === changed) : changed.startsWith("subscriptions/") ? [] : rules;
  for (const r of toRender) {
    try {
      render(
        {
          nodesYaml: files.get("config/nodes.yaml") ?? "",
          rulesYaml: need(`rules/${r}.yaml`),
          mihomoBaseYaml: need("base/mihomo.yaml"),
          singboxBaseJson: need("base/singbox.json"),
        },
        fakeLookup,
      );
    } catch (e) {
      if (e instanceof NoNodesError) continue;
      throw new Error(rules.length > 1 ? `rules/${r}.yaml: ${(e as Error).message}` : (e as Error).message);
    }
  }
  for (const s of inDir(files, "subscriptions/")) {
    let sub;
    try {
      sub = parseSubscription(need(`subscriptions/${s}.yaml`));
      selectNodes([], sub.nodes); // checks the regexes
    } catch (e) {
      throw new Error(`subscriptions/${s}.yaml: ${(e as Error).message}`);
    }
    if (!rules.includes(sub.rules)) throw new Error(`subscription "${s}" uses rule set "${sub.rules}", which does not exist`);
  }
}
