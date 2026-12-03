import type { StoredFile } from "./api.js";

export interface TreeNode {
  name: string;
  path: string;
  children?: TreeNode[];
}

export interface ProxyGroups {
  routing: StoredFile[];
  ruleSets: StoredFile[];
  templates: StoredFile[];
}

/** Group proxy-space files into the three VS Code explorer sections; legacy nodes/subscriptions/lists are hidden. */
export function groupProxyFiles(files: Iterable<StoredFile>): ProxyGroups {
  const routing: StoredFile[] = [];
  const ruleSets: StoredFile[] = [];
  const templates: StoredFile[] = [];
  for (const f of files) {
    if (f.path.startsWith("subscriptions/") || f.path.startsWith("lists/") || f.path.startsWith("config/")) continue;
    if (f.path.startsWith("rules/")) routing.push(f);
    else if (f.path.startsWith("rule-sets/")) ruleSets.push(f);
    else templates.push(f);
  }
  const byPath = (a: StoredFile, b: StoredFile) => a.path.localeCompare(b.path);
  routing.sort(byPath);
  ruleSets.sort(byPath);
  templates.sort(byPath);
  return { routing, ruleSets, templates };
}

/** Turn flat paths into a sorted folder tree (folders first). */
export function buildTree(files: { path: string }[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", children: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let node = root;
    parts.forEach((part, i) => {
      const path = parts.slice(0, i + 1).join("/");
      if (i === parts.length - 1) {
        node.children!.push({ name: part, path });
        return;
      }
      let next = node.children!.find((c) => c.children && c.name === part);
      if (!next) {
        next = { name: part, path, children: [] };
        node.children!.push(next);
      }
      node = next;
    });
  }
  const sort = (n: TreeNode) => {
    n.children?.sort((a, b) => (a.children ? 0 : 1) - (b.children ? 0 : 1) || a.name.localeCompare(b.name));
    n.children?.forEach(sort);
  };
  sort(root);
  return root.children!;
}

/** Lightweight label for rule-store files so the explorer shows local vs remote at a glance. */
export function ruleSetKind(path: string, content: string): "local" | "remote" | undefined {
  if (path.startsWith("lists/") && path.endsWith(".yaml")) return "local";
  if (!path.startsWith("rule-sets/")) return undefined;
  if (path.endsWith(".json")) {
    if (/"type"\s*:\s*"remote"/.test(content)) return "remote";
    if (/"type"\s*:\s*"local"/.test(content) || /"rules"\s*:/.test(content)) return "local";
    return /"(mihomo|singbox)"\s*:/.test(content) ? "remote" : "local";
  }
  if (!path.endsWith(".yaml")) return undefined;
  if (/^\s*type:\s*remote\b/m.test(content)) return "remote";
  if (/^\s*type:\s*local\b/m.test(content)) return "local";
  if (/^\s*payload:/m.test(content)) return "local";
  return /^\s*(mihomo|singbox):/m.test(content) ? "remote" : "local";
}
