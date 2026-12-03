import { ChevronDown, ChevronRight, FileCode2, FileText, Folder, FolderOpen, Search, X } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import type { ExplorerTreeNode } from "../../explorer.js";
import { cn } from "../../lib/utils.js";
import { Input } from "./input.js";

function filterTree(nodes: ExplorerTreeNode[], q: string): ExplorerTreeNode[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return nodes;
  const out: ExplorerTreeNode[] = [];
  for (const node of nodes) {
    const labelMatch = node.label.toLowerCase().includes(needle) || node.key.toLowerCase().includes(needle);
    if (node.children) {
      const matchedChildren = filterTree(node.children, needle);
      if (matchedChildren.length > 0 || (node.data.kind !== "section" && labelMatch)) {
        out.push({ ...node, children: matchedChildren.length > 0 ? matchedChildren : node.children });
      }
    } else if (labelMatch) {
      out.push(node);
    }
  }
  return out;
}

export interface FileTreeProps {
  nodes: ExplorerTreeNode[];
  selectedKey?: string;
  expandedKeys: Record<string, boolean>;
  onToggleExpand: (key: string) => void;
  onSelect: (node: ExplorerTreeNode) => void;
  renderNode: (node: ExplorerTreeNode, isExpanded: boolean) => ReactNode;
  filterPlaceholder?: string;
  emptyText?: string;
}

export function FileTree({
  nodes,
  selectedKey,
  expandedKeys,
  onToggleExpand,
  onSelect,
  renderNode,
  filterPlaceholder = "Filter files…",
  emptyText = "No matching files",
}: FileTreeProps) {
  const [query, setQuery] = useState("");
  const visibleNodes = useMemo(() => filterTree(nodes, query), [nodes, query]);
  const filtering = query.trim().length > 0;

  const renderBranch = (list: ExplorerTreeNode[], depth: number) =>
    list.map((node) => {
      const hasChildren = Array.isArray(node.children);
      const isExpanded = filtering ? true : !!expandedKeys[node.key];
      const isSelected = selectedKey === node.key;
      const isSection = node.data.kind === "section";
      const isFolder = node.data.kind === "folder";

      return (
        <div key={node.key} role="treeitem" aria-expanded={hasChildren ? isExpanded : undefined} aria-selected={isSelected}>
          <div
            className={cn(
              "group flex items-center gap-1 rounded-md px-1.5 py-1 text-[13px] select-none transition-colors",
              isSection
                ? "mt-1.5 first:mt-0 text-[11px] font-semibold tracking-wider text-muted-foreground hover:bg-accent/50 cursor-pointer"
                : "cursor-pointer hover:bg-accent hover:text-accent-foreground",
              isSelected && !isSection && "bg-accent text-accent-foreground font-medium",
            )}
            style={{ paddingLeft: `${depth * 14 + 6}px` }}
            onClick={() => {
              if (hasChildren) onToggleExpand(node.key);
              if (node.selectable !== false) onSelect(node);
            }}
          >
            {hasChildren ? (
              <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground">
                {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              </span>
            ) : (
              <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground">
                {node.label.endsWith(".json") || node.label.endsWith(".yaml") || node.label.endsWith(".yml") ? (
                  <FileCode2 className="h-3.5 w-3.5" />
                ) : (
                  <FileText className="h-3.5 w-3.5" />
                )}
              </span>
            )}
            {isFolder && (
              <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground">
                {isExpanded ? <FolderOpen className="h-3.5 w-3.5" /> : <Folder className="h-3.5 w-3.5" />}
              </span>
            )}
            <div className="flex min-w-0 flex-1 items-center gap-1.5">{renderNode(node, isExpanded)}</div>
          </div>
          {hasChildren && isExpanded && node.children && node.children.length > 0 && (
            <div role="group">{renderBranch(node.children, depth + 1)}</div>
          )}
        </div>
      );
    });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden p-2">
      <div className="relative shrink-0">
        <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={filterPlaceholder}
          className="h-7 pl-7 pr-6 text-xs"
          aria-label={filterPlaceholder}
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery("")}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer"
            aria-label="Clear filter"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
      <div role="tree" className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
        {visibleNodes.length > 0 ? (
          renderBranch(visibleNodes, 0)
        ) : (
          <p className="px-2 py-4 text-center text-xs text-muted-foreground">{emptyText}</p>
        )}
      </div>
    </div>
  );
}
