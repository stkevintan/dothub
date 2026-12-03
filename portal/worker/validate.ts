/**
 * Format checks on save (design sections 13 and 14). Publishing still runs the real clients in CI.
 */
import { parse } from "yaml";
import { NoNodesError, render } from "../../src/render/index.js";
import { fakeLookup } from "../../src/secrets.js";
import { parseSubscription, selectNodes } from "../../src/subscriptions.js";
import { parseList, parseRuleSetFile } from "../../src/lists.js";

export type Validator = "proxy" | "syntax" | "keys";

const KEY_LINE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}( .*)?$/;

/** authorized_keys-style public keys: one key per line, # comments and blank lines allowed. */
function keys(path: string, content: string): void {
  if (!path.endsWith(".keys")) throw new Error(`${path}: public key files must end in .keys`);
  content.split("\n").forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith("#")) return;
    if (!KEY_LINE.test(t)) throw new Error(`${path}:${i + 1}: not a public key (expected "ssh-ed25519 AAAA… comment")`);
    if (/PRIVATE KEY/.test(t)) throw new Error(`${path}:${i + 1}: looks like a private key`);
  });
}

function syntax(path: string, content: string): void {
  // Templates (*.tmpl) are not plain YAML/JSON until chezmoi renders them.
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
 * applied (a deleted file is absent). Throws an Error whose message is shown to the user.
 */
export function validateSpace(kind: Validator, files: Map<string, string>, changed: string): void {
  const content = files.get(changed);
  if (content !== undefined && kind === "keys") return keys(changed, content);
  const isRuleStore = kind === "proxy" && (changed.startsWith("rule-sets/") || changed.startsWith("lists/"));
  if (content !== undefined && !isRuleStore) syntax(changed, content);
  if (kind !== "proxy") return;

  const need = (p: string) => {
    const c = files.get(p);
    if (c === undefined) throw new Error(`${p} is required`);
    return c;
  };
  // Shared rule store (rule-sets/<name>.yaml, local or remote) and legacy lists/<name>.yaml.
  if (changed.startsWith("rule-sets/")) {
    const m = changed.match(/^rule-sets\/(.+)\.yaml$/);
    if (!m) throw new Error(`${changed}: rule sets are files rule-sets/<name>.yaml`);
    if (content !== undefined) parseRuleSetFile(m[1]!, content, "rule-sets");
  }
  if (changed.startsWith("lists/")) {
    const m = changed.match(/^lists\/(.+)\.yaml$/);
    if (!m) throw new Error(`${changed}: lists are files lists/<name>.yaml`);
    if (content !== undefined) parseList(m[1]!, content, "lists");
  }
  const ruleSets = Object.fromEntries(inDir(files, "rule-sets/").map((n) => [n, files.get(`rule-sets/${n}.yaml`)!]));
  const lists = Object.fromEntries(inDir(files, "lists/").map((n) => [n, files.get(`lists/${n}.yaml`)!]));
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
