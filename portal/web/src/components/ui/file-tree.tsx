import { ChevronDown, ChevronRight, FileCode2, FileText, Folder, FolderOpen, Search, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { ExplorerTreeNode } from "../../explorer.js";
import { cn } from "../../lib/utils.js";
import { Input } from "./input.js";

function InlineNewFolderRow({
  depth,
  placeholder,
  onCommit,
  onCancel,
}: {
  depth: number;
  placeholder: string;
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  const [val, setVal] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const finish = (commit: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    const trimmed = val.trim();
    if (commit && trimmed) onCommit(trimmed);
    else onCancel();
  };

  return (
    <div
      className="flex items-center gap-1 rounded-md px-1.5 py-1 text-[13px]"
      style={{ paddingLeft: `${depth * 14 + 6}px` }}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground">
        <ChevronRight className="h-3.5 w-3.5 opacity-40" />
      </span>
      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground">
        <Folder className="h-3.5 w-3.5" />
      </span>
      <input
        ref={inputRef}
        value={val}
        placeholder={placeholder}
        aria-label="New folder name"
        className="h-6 w-full rounded border border-ring bg-background px-1.5 font-mono text-xs text-foreground outline-none"
        onChange={(e) => setVal(e.target.value)}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            e.preventDefault();
            finish(true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            finish(false);
          }
        }}
        onBlur={() => finish(true)}
      />
    </div>
  );
}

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
  creatingFolderUnder?: string;
  newFolderPlaceholder?: string;
  onCommitNewFolder?: (parentKey: string, name: string) => void;
  onCancelNewFolder?: () => void;
  canDrag?: (node: ExplorerTreeNode) => boolean;
  canDrop?: (sourceKey: string, target: ExplorerTreeNode) => boolean;
  onDropNode?: (sourceKey: string, target: ExplorerTreeNode) => void;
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
  creatingFolderUnder,
  newFolderPlaceholder = "folder-name",
  onCommitNewFolder,
  onCancelNewFolder,
  canDrag,
  canDrop,
  onDropNode,
}: FileTreeProps) {
  const [query, setQuery] = useState("");
  const [draggingKey, setDraggingKey] = useState<string>();
  const [dropTargetKey, setDropTargetKey] = useState<string>();
  const visibleNodes = useMemo(() => filterTree(nodes, query), [nodes, query]);
  const filtering = query.trim().length > 0;

  const renderBranch = (list: ExplorerTreeNode[], depth: number) =>
    list.map((node) => {
      const hasChildren = Array.isArray(node.children);
      const creatingHere = creatingFolderUnder === node.key;
      const isExpanded = filtering || creatingHere ? true : !!expandedKeys[node.key];
      const isSelected = selectedKey === node.key;
      const isSection = node.data.kind === "section";
      const isFolder = node.data.kind === "folder";
      const draggable = !!canDrag?.(node);
      const isDropTarget = dropTargetKey === node.key;

      return (
        <div key={node.key} role="treeitem" aria-expanded={hasChildren ? isExpanded : undefined} aria-selected={isSelected}>
          <div
            draggable={draggable}
            onDragStart={
              draggable
                ? (e) => {
                    e.dataTransfer.setData("text/plain", node.key);
                    e.dataTransfer.effectAllowed = "move";
                    setDraggingKey(node.key);
                  }
                : undefined
            }
            onDragEnd={() => {
              setDraggingKey(undefined);
              setDropTargetKey(undefined);
            }}
            onDragOver={(e) => {
              if (!draggingKey || !canDrop?.(draggingKey, node)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (dropTargetKey !== node.key) setDropTargetKey(node.key);
            }}
            onDragLeave={(e) => {
              if (dropTargetKey === node.key && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDropTargetKey(undefined);
              }
            }}
            onDrop={(e) => {
              const src = draggingKey || e.dataTransfer.getData("text/plain");
              setDraggingKey(undefined);
              setDropTargetKey(undefined);
              if (!src || !canDrop?.(src, node)) return;
              e.preventDefault();
              onDropNode?.(src, node);
            }}
            className={cn(
              "group flex items-center gap-1 rounded-md px-1.5 py-1.5 md:py-1 text-[13px] select-none transition-colors",
              isSection
                ? "mt-1.5 first:mt-0 text-[11px] font-semibold tracking-wider text-muted-foreground hover:bg-accent/50 cursor-pointer"
                : "cursor-pointer hover:bg-accent hover:text-accent-foreground",
              isSelected && !isSection && "bg-accent text-accent-foreground font-medium",
              isDropTarget && "bg-primary/15 ring-1 ring-primary",
              draggingKey === node.key && "opacity-50",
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
          {hasChildren && isExpanded && (creatingHere || (node.children && node.children.length > 0)) && (
            <div role="group">
              {creatingHere && onCommitNewFolder && onCancelNewFolder && (
                <InlineNewFolderRow
                  depth={depth + 1}
                  placeholder={newFolderPlaceholder}
                  onCommit={(name) => onCommitNewFolder(node.key, name)}
                  onCancel={onCancelNewFolder}
                />
              )}
              {node.children && node.children.length > 0 && renderBranch(node.children, depth + 1)}
            </div>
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
          className="h-8 md:h-7 pl-7 pr-6 text-xs"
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
        {creatingFolderUnder === "__root__" && onCommitNewFolder && onCancelNewFolder && (
          <InlineNewFolderRow
            depth={0}
            placeholder={newFolderPlaceholder}
            onCommit={(name) => onCommitNewFolder("__root__", name)}
            onCancel={onCancelNewFolder}
          />
        )}
        {visibleNodes.length > 0 ? (
          renderBranch(visibleNodes, 0)
        ) : creatingFolderUnder === "__root__" ? null : (
          <p className="px-2 py-4 text-center text-xs text-muted-foreground">{emptyText}</p>
        )}
      </div>
    </div>
  );
}
