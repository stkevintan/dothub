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

/** Turn flat paths (plus optional virtual empty folder paths) into a sorted folder tree (folders first). */
export function buildTree(files: { path: string }[], extraDirs: Iterable<string> = []): TreeNode[] {
  const root: TreeNode = { name: "", path: "", children: [] };
  const ensureFolder = (parts: string[]) => {
    let node = root;
    parts.forEach((part, i) => {
      const path = parts.slice(0, i + 1).join("/");
      let next = node.children!.find((c) => c.children && c.name === part);
      if (!next) {
        next = { name: part, path, children: [] };
        node.children!.push(next);
      }
      node = next;
    });
    return node;
  };
  for (const dir of extraDirs) {
    const parts = dir.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.length > 0) ensureFolder(parts);
  }
  for (const f of files) {
    const parts = f.path.split("/");
    const parent = parts.length > 1 ? ensureFolder(parts.slice(0, -1)) : root;
    parent.children!.push({ name: parts[parts.length - 1]!, path: f.path });
  }
  const sort = (n: TreeNode) => {
    n.children?.sort((a, b) => (a.children ? 0 : 1) - (b.children ? 0 : 1) || a.name.localeCompare(b.name));
    n.children?.forEach(sort);
  };
  sort(root);
  return root.children!;
}

const STRICT_SEGMENT = /^[a-z0-9][a-z0-9-]{0,39}$/;
const RESERVED_TEMPLATE_ROOTS = new Set(["rules", "rule-sets", "lists", "subscriptions", "config"]);

/** Validate a user-entered folder name (optionally nested like `cn/apps`) for a given proxy section or generic space. */
export function validateFolderName(raw: string, section?: "routing" | "ruleSets" | "templates"): string | undefined {
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "Folder name cannot be empty.";
  const segments = trimmed.split("/");
  if (segments.length > 5) return "Folder nesting is too deep (max 5 levels).";
  if (section === "templates" && RESERVED_TEMPLATE_ROOTS.has(segments[0]!)) {
    return `"${segments[0]}" is a reserved folder name in TEMPLATES.`;
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || /[\\<>:"|?*\x00-\x1f]/.test(seg)) {
      return `Invalid folder name segment: "${seg}"`;
    }
    if ((section === "routing" || section === "ruleSets") && !STRICT_SEGMENT.test(seg)) {
      return "Folder names in ROUTING / RULE SETS must use lowercase letters, digits, and '-' (starting with a letter or digit).";
    }
  }
  return undefined;
}

/** Check whether dragging `sourcePath` onto `targetDir` is a valid same-section move (not a no-op). */
export function canMoveFileToDir(space: string, sourcePath: string, targetDir: string): boolean {
  const cleanDir = targetDir.replace(/^\/+/, "");
  const normalizedDir = cleanDir && !cleanDir.endsWith("/") ? `${cleanDir}/` : cleanDir;
  const slash = sourcePath.lastIndexOf("/");
  const currentDir = slash >= 0 ? sourcePath.slice(0, slash + 1) : "";
  if (currentDir === normalizedDir) return false;
  if (space !== "proxy") return true;
  if (sourcePath.startsWith("rules/")) return normalizedDir.startsWith("rules/");
  if (sourcePath.startsWith("rule-sets/")) return normalizedDir.startsWith("rule-sets/");
  if (sourcePath.startsWith("lists/")) return normalizedDir.startsWith("lists/");
  const targetRoot = normalizedDir.split("/")[0] ?? "";
  return !RESERVED_TEMPLATE_ROOTS.has(targetRoot);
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

/** Build nested ExplorerTreeNode[] for the Proxy Rules space (ROUTING / RULE SETS / TEMPLATES). */
export function buildProxyTreeNodes(files: Iterable<StoredFile>, extraDirs: Iterable<string> = []): PrimeTreeNode[] {
  const g = groupProxyFiles(files);
  const routingDirs: string[] = [];
  const ruleSetDirs: string[] = [];
  const templateDirs: string[] = [];
  for (const raw of extraDirs) {
    const clean = raw.replace(/^\/+|\/+$/g, "");
    if (!clean) continue;
    if (clean.startsWith("rules/")) {
      const rel = clean.slice("rules/".length);
      if (rel) routingDirs.push(rel);
    } else if (clean.startsWith("rule-sets/")) {
      const rel = clean.slice("rule-sets/".length);
      if (rel) ruleSetDirs.push(rel);
    } else if (!RESERVED_TEMPLATE_ROOTS.has(clean.split("/")[0]!)) {
      templateDirs.push(clean);
    }
  }
  return [
    {
      key: "sec:routing",
      label: "ROUTING",
      icon: "pi pi-directions",
      selectable: false,
      data: { kind: "section", section: "routing", dir: "rules/", count: g.routing.length } satisfies ExplorerNodeData,
      children: buildRelativeTreeNodes(
        g.routing.map((f) => ({
          file: f,
          rel: f.path.replace(/^rules\//, ""),
          prefix: "rules/",
        })),
        "sec:routing:",
        "rules/",
        routingDirs,
      ),
    },
    {
      key: "sec:ruleSets",
      label: "RULE SETS",
      icon: "pi pi-list",
      selectable: false,
      data: { kind: "section", section: "ruleSets", dir: "rule-sets/", count: g.ruleSets.length } satisfies ExplorerNodeData,
      children: buildRelativeTreeNodes(
        g.ruleSets.map((f) => ({
          file: f,
          rel: f.path.replace(/^(rule-sets|lists)\//, ""),
          prefix: f.path.startsWith("rule-sets/") ? "rule-sets/" : "lists/",
          tag: ruleSetKind(f.path, f.content),
        })),
        "sec:ruleSets:",
        "rule-sets/",
        ruleSetDirs,
      ),
    },
    {
      key: "sec:templates",
      label: "TEMPLATES",
      icon: "pi pi-cog",
      selectable: false,
      data: { kind: "section", section: "templates", dir: "", count: g.templates.length } satisfies ExplorerNodeData,
      children: buildRelativeTreeNodes(
        g.templates.map((f) => ({
          file: f,
          rel: f.path,
          prefix: "",
        })),
        "sec:templates:",
        "",
        templateDirs,
      ),
    },
  ];
}

/** Build ExplorerTreeNode[] for any generic flat-file space. */
export function buildGenericTreeNodes(stored: Map<string, StoredFile>, extraDirs: Iterable<string> = []): PrimeTreeNode[] {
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
  return convert(buildTree(flat, extraDirs));
}

/** Build a nested ExplorerTreeNode[] from relative paths inside a section or dotfiles layer. */
export function buildRelativeTreeNodes(
  entries: { file: StoredFile; rel: string; prefix: string; tag?: "local" | "remote" | "override" | "common"; inherited?: boolean; unlayered?: boolean }[],
  keyPrefix: string,
  dirPrefix = "",
  extraDirs: Iterable<string> = [],
): PrimeTreeNode[] {
  const byRel = new Map(entries.map((e) => [e.rel, e]));
  const tree = buildTree(entries.map((e) => ({ path: e.rel })), extraDirs);
  const convert = (nodes: TreeNode[]): PrimeTreeNode[] =>
    nodes.map((n) => {
      if (n.children) {
        return {
          key: `${keyPrefix}dir:${n.path}`,
          label: n.name,
          icon: "pi pi-folder",
          selectable: false,
          data: { kind: "folder", dir: `${dirPrefix}${n.path}/` } satisfies ExplorerNodeData,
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

