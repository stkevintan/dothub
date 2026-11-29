/**
 * Format checks on save (design section 13, C2). Publishing still runs the real clients in CI.
 */
import { parse } from "yaml";
import { NoNodesError, render } from "../../src/render/index.js";
import { fakeLookup } from "../../src/secrets.js";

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

/**
 * Check a space as it would be after the change. `files` maps path → content (the changed
 * file already applied). Throws an Error whose message is shown to the user.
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
  try {
    render(
      {
        nodesYaml: files.get("config/nodes.yaml") ?? "",
        rulesYaml: need("config/rules.yaml"),
        mihomoBaseYaml: need("base/mihomo.yaml"),
        singboxBaseJson: need("base/singbox.json"),
      },
      fakeLookup,
    );
  } catch (e) {
    if (e instanceof NoNodesError) return;
    throw e;
  }
}
