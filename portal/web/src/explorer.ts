import type { StoredFile } from "./api.js";

export interface ExplorerTreeNode {
  key: string;
  label: string;
  icon?: string;
  selectable?: boolean;
  data: ExplorerNodeData;
  children?: ExplorerTreeNode[];
}
type PrimeTreeNode = ExplorerTreeNode;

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

export type ExplorerNodeData =
  | {
      kind: "section";
      section: "routing" | "ruleSets" | "templates";
      dir: string;
      count: number;
    }
  | {
      kind: "folder";
      dir: string;
    }
  | {
      kind: "file";
      file: StoredFile;
      label: string;
      prefix: string;
      tag?: "local" | "remote" | "override" | "common";
      inherited?: boolean;
      unlayered?: boolean;
    };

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

function fileIcon(path: string): string {
  if (path.endsWith(".json")) return "pi pi-code";
  if (path.endsWith(".yaml") || path.endsWith(".yml")) return "pi pi-file";
  return "pi pi-file-edit";
}

/** Build PrimeVue TreeNode[] for the Proxy Rules space (ROUTING / RULE SETS / TEMPLATES). */
export function buildProxyTreeNodes(files: Iterable<StoredFile>): PrimeTreeNode[] {
  const g = groupProxyFiles(files);
  return [
    {
      key: "sec:routing",
      label: "ROUTING",
      icon: "pi pi-directions",
      selectable: false,
      data: { kind: "section", section: "routing", dir: "rules/", count: g.routing.length } satisfies ExplorerNodeData,
      children: g.routing.map((f) => {
        const label = f.path.replace(/^rules\//, "");
        return {
          key: f.path,
          label,
          icon: fileIcon(f.path),
          leaf: true,
          data: { kind: "file", file: f, label, prefix: "rules/" } satisfies ExplorerNodeData,
        };
      }),
    },
    {
      key: "sec:ruleSets",
      label: "RULE SETS",
      icon: "pi pi-list",
      selectable: false,
      data: { kind: "section", section: "ruleSets", dir: "rule-sets/", count: g.ruleSets.length } satisfies ExplorerNodeData,
      children: g.ruleSets.map((f) => {
        const label = f.path.replace(/^(rule-sets|lists)\//, "");
        const prefix = f.path.startsWith("rule-sets/") ? "rule-sets/" : "lists/";
        return {
          key: f.path,
          label,
          icon: fileIcon(f.path),
          leaf: true,
          data: {
            kind: "file",
            file: f,
            label,
            prefix,
            tag: ruleSetKind(f.path, f.content),
          } satisfies ExplorerNodeData,
        };
      }),
    },
    {
      key: "sec:templates",
      label: "TEMPLATES",
      icon: "pi pi-cog",
      selectable: false,
      data: { kind: "section", section: "templates", dir: "base/", count: g.templates.length } satisfies ExplorerNodeData,
      children: g.templates.map((f) => ({
        key: f.path,
        label: f.path,
        icon: fileIcon(f.path),
        leaf: true,
        data: { kind: "file", file: f, label: f.path, prefix: "" } satisfies ExplorerNodeData,
      })),
    },
  ];
}

/** Build PrimeVue TreeNode[] for any generic flat-file space. */
export function buildGenericTreeNodes(stored: Map<string, StoredFile>): PrimeTreeNode[] {
  const flat = [...stored.values()].map((f) => ({ path: f.path }));
  const convert = (nodes: TreeNode[]): PrimeTreeNode[] =>
    nodes.map((n) => {
      if (n.children) {
        return {
          key: `dir:${n.path}`,
          label: n.name,
          icon: "pi pi-folder",
          selectable: false,
          data: { kind: "folder", dir: `${n.path}/` } satisfies ExplorerNodeData,
          children: convert(n.children),
        };
      }
      const f = stored.get(n.path)!;
      const slash = f.path.lastIndexOf("/");
      const prefix = slash >= 0 ? f.path.slice(0, slash + 1) : "";
      return {
        key: f.path,
        label: n.name,
        icon: fileIcon(f.path),
        leaf: true,
        data: { kind: "file", file: f, label: n.name, prefix } satisfies ExplorerNodeData,
      };
    });
  return convert(buildTree(flat));
}

/** Build a nested PrimeVue TreeNode[] from relative paths inside a dotfiles layer. */
export function buildRelativeTreeNodes(
  entries: { file: StoredFile; rel: string; prefix: string; tag?: "override" | "common"; inherited?: boolean; unlayered?: boolean }[],
  keyPrefix: string,
): PrimeTreeNode[] {
  const byRel = new Map(entries.map((e) => [e.rel, e]));
  const tree = buildTree(entries.map((e) => ({ path: e.rel })));
  const convert = (nodes: TreeNode[]): PrimeTreeNode[] =>
    nodes.map((n) => {
      if (n.children) {
        return {
          key: `${keyPrefix}dir:${n.path}`,
          label: n.name,
          icon: "pi pi-folder",
          selectable: false,
          data: { kind: "folder", dir: `${n.path}/` } satisfies ExplorerNodeData,
          children: convert(n.children),
        };
      }
      const e = byRel.get(n.path)!;
      const slash = e.file.path.lastIndexOf("/");
      const filePrefix = slash >= 0 ? e.file.path.slice(0, slash + 1) : "";
      return {
        key: e.file.path,
        label: n.name,
        icon: fileIcon(e.file.path),
        leaf: true,
        data: {
          kind: "file",
          file: e.file,
          label: n.name,
          prefix: filePrefix,
          tag: e.tag,
          inherited: e.inherited,
          unlayered: e.unlayered,
        } satisfies ExplorerNodeData,
      };
    });
  return convert(tree);
}
