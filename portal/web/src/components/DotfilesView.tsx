import { Copy, KeyRound, PanelLeft, Pencil, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { api, dotfilesApi, type DotfilesTokenView, type StoredFile } from "../api.js";
import { buildRelativeTreeNodes, type ExplorerTreeNode } from "../explorer.js";
import { cn } from "../lib/utils.js";
import { schemaForPath } from "../schemas.js";
import { CodeEditor } from "./CodeEditor.js";
import { HistoryDialog } from "./HistoryDialog.js";
import { InlineRenameInput } from "./InlineRenameInput.js";
import { SaveDialog } from "./SaveDialog.js";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { FileTree } from "./ui/file-tree.js";
import { Input } from "./ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

const DEFAULT_SYSTEMS = ["macos", "linux", "windows", "openwrt"];
const STANDALONE_SYSTEMS = new Set(["openwrt"]);

function isStandaloneSystem(sys: string): boolean {
  return STANDALONE_SYSTEMS.has(sys.toLowerCase());
}

function systemOf(path: string, systems: string[]): string | undefined {
  const first = path.split("/")[0] ?? "";
  if (first === "common") return "common";
  return systems.includes(first) ? first : undefined;
}

function stripLayer(path: string, layer: string): string {
  return path.startsWith(layer + "/") ? path.slice(layer.length + 1) : path;
}

function collectExpandKeys(nodes: ExplorerTreeNode[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const walk = (list: ExplorerTreeNode[]) => {
    for (const n of list) {
      if (n.children) {
        out[n.key] = true;
        walk(n.children);
      }
    }
  };
  walk(nodes);
  return out;
}

export interface DotfilesViewProps {
  onStatus?: (msg: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function DotfilesView({ onStatus, onDirtyChange }: DotfilesViewProps) {
  const [files, setFiles] = useState<StoredFile[]>([]);
  const [systems, setSystems] = useState<string[]>([...DEFAULT_SYSTEMS]);
  const [tokens, setTokens] = useState<DotfilesTokenView[]>([]);
  const [layer, setLayer] = useState<string>("common");
  const [subTab, setSubTab] = useState<"files" | "tokens">("files");

  const [selected, setSelected] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [docEpoch, setDocEpoch] = useState(0);
  const [error, setError] = useState<string>();
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});

  const [saving, setSaving] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [creatingFile, setCreatingFile] = useState(false);

  const [renamingPath, setRenamingPath] = useState<string>();
  const [renameBusy, setRenameBusy] = useState(false);

  const [newTokenOpen, setNewTokenOpen] = useState(false);
  const [tokenName, setTokenName] = useState("");
  const [tokenSystem, setTokenSystem] = useState("macos");
  const [creatingToken, setCreatingToken] = useState(false);
  const [confirmAction, setConfirmAction] = useState<
    { kind: "deleteFile"; path: string } | { kind: "rotateToken"; name: string } | { kind: "revokeToken"; name: string }
  >();

  const byPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files]);
  const current = selected ? byPath.get(selected) : undefined;
  const draft = current ? (drafts[current.path] ?? current.content) : "";
  const dirty = !!current && drafts[current.path] !== undefined && drafts[current.path] !== current.content;
  const anyDirty = useMemo(
    () => files.some((f) => drafts[f.path] !== undefined && drafts[f.path] !== f.content),
    [files, drafts],
  );

  useEffect(() => {
    onDirtyChange?.(anyDirty);
  }, [anyDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  function setCurrentDraft(value: string) {
    if (!current) return;
    setDrafts((prev) => {
      if (value === current.content) {
        if (!(current.path in prev)) return prev;
        const next = { ...prev };
        delete next[current.path];
        return next;
      }
      return { ...prev, [current.path]: value };
    });
  }

  async function loadAll(
    selectAfter?: string,
    opts?: { clearPath?: string; moveDraft?: { from: string; to: string }; autoPickLayer?: boolean },
  ) {
    try {
      const [fr, tr] = await Promise.all([api.files("dotfiles"), dotfilesApi.tokens()]);
      setFiles(fr.files);
      const validPaths = new Set(fr.files.map((f) => f.path));
      setDrafts((prev) => {
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (k === opts?.clearPath) continue;
          if (opts?.moveDraft && k === opts.moveDraft.from) {
            if (validPaths.has(opts.moveDraft.to)) next[opts.moveDraft.to] = v;
            continue;
          }
          if (validPaths.has(k)) next[k] = v;
        }
        return next;
      });
      const discovered = new Set<string>([...DEFAULT_SYSTEMS, ...tr.systems]);
      for (const f of fr.files) {
        const first = f.path.split("/")[0];
        if (first && first !== "common" && f.path.includes("/")) discovered.add(first);
      }
      const sortedSystems = [...discovered].sort();
      setSystems(sortedSystems);
      setTokens(tr.tokens);

      const isVisibleIn = (p: string, targetLayer: string) => {
        if (!systemOf(p, sortedSystems)) return true;
        if (targetLayer === "common") return p.startsWith("common/");
        if (isStandaloneSystem(targetLayer)) return p.startsWith(targetLayer + "/");
        if (p.startsWith(targetLayer + "/")) return true;
        if (p.startsWith("common/")) {
          return !validPaths.has(`${targetLayer}/${stripLayer(p, "common")}`);
        }
        return false;
      };

      let activeLayer = layer;
      if (selectAfter && validPaths.has(selectAfter) && !isVisibleIn(selectAfter, activeLayer)) {
        const targetLayer = systemOf(selectAfter, sortedSystems);
        if (targetLayer && targetLayer !== activeLayer) {
          activeLayer = targetLayer;
          setLayer(targetLayer);
        }
      } else if (
        opts?.autoPickLayer &&
        fr.files.length > 0 &&
        !fr.files.some((f) => isVisibleIn(f.path, activeLayer))
      ) {
        const firstLayered = fr.files.map((f) => systemOf(f.path, sortedSystems)).find((l): l is string => !!l);
        if (firstLayered && firstLayered !== activeLayer) {
          activeLayer = firstLayered;
          setLayer(firstLayered);
        }
      }

      const next = selectAfter && validPaths.has(selectAfter) ? selectAfter : selected;
      const target =
        (next && validPaths.has(next) && isVisibleIn(next, activeLayer)
          ? fr.files.find((f) => f.path === next)
          : undefined) ?? fr.files.find((f) => isVisibleIn(f.path, activeLayer));
      if (target) {
        setSelected(target.path);
        if (opts?.clearPath === target.path || target.path !== selected) {
          setDocEpoch((n) => n + 1);
        }
      } else {
        setSelected(undefined);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    loadAll(undefined, { autoPickLayer: true });
  }, []);

  const commonFiles = useMemo(() => files.filter((f) => f.path.startsWith("common/")), [files]);
  const layerFiles = useMemo(() => files.filter((f) => f.path.startsWith(layer + "/")), [files, layer]);
  const unlayeredFiles = useMemo(() => files.filter((f) => !systemOf(f.path, systems)), [files, systems]);

  const effectiveEntries = useMemo(() => {
    const out: { file: StoredFile; rel: string; prefix: string; tag?: "override" | "common"; inherited?: boolean }[] = [];
    if (layer === "common") {
      for (const f of commonFiles) {
        out.push({ file: f, rel: stripLayer(f.path, "common"), prefix: "common/" });
      }
    } else if (isStandaloneSystem(layer)) {
      for (const f of layerFiles) {
        out.push({ file: f, rel: stripLayer(f.path, layer), prefix: `${layer}/` });
      }
    } else {
      const overridden = new Set(layerFiles.map((f) => stripLayer(f.path, layer)));
      for (const f of layerFiles) {
        const rel = stripLayer(f.path, layer);
        out.push({
          file: f,
          rel,
          tag: commonFiles.some((c) => stripLayer(c.path, "common") === rel) ? "override" : undefined,
          prefix: `${layer}/`,
        });
      }
      for (const c of commonFiles) {
        const rel = stripLayer(c.path, "common");
        if (!overridden.has(rel)) {
          out.push({ file: c, rel, tag: "common", inherited: true, prefix: "common/" });
        }
      }
    }
    return out.sort((a, b) => a.rel.localeCompare(b.rel));
  }, [layer, commonFiles, layerFiles]);

  const treeNodes = useMemo<ExplorerTreeNode[]>(() => {
    const nodes: ExplorerTreeNode[] = [
      {
        key: "sec:layer",
        label:
          layer === "common"
            ? "COMMON (SHARED)"
            : isStandaloneSystem(layer)
              ? `${layer.toUpperCase()} (STANDALONE · /)`
              : `${layer.toUpperCase()} (EFFECTIVE)`,
        selectable: false,
        data: { kind: "section", section: "routing", dir: `${layer}/`, count: effectiveEntries.length },
        children: buildRelativeTreeNodes(effectiveEntries, `${layer}:`),
      },
    ];
    if (unlayeredFiles.length) {
      nodes.push({
        key: "sec:unlayered",
        label: "UNLAYERED",
        selectable: false,
        data: { kind: "section", section: "templates", dir: "", count: unlayeredFiles.length },
        children: buildRelativeTreeNodes(
          unlayeredFiles.map((f) => ({ file: f, rel: f.path, prefix: "", unlayered: true })),
          "unlayered:",
        ),
      });
    }
    return nodes;
  }, [layer, effectiveEntries, unlayeredFiles]);

  const visiblePaths = useMemo(
    () => [...effectiveEntries.map((e) => e.file.path), ...unlayeredFiles.map((f) => f.path)],
    [effectiveEntries, unlayeredFiles],
  );

  useEffect(() => {
    if (selected && visiblePaths.includes(selected)) return;
    const fallback = visiblePaths[0];
    if (fallback !== selected) {
      setSelected(fallback);
      setDocEpoch((n) => n + 1);
    }
  }, [visiblePaths, selected]);

  useEffect(() => {
    setExpandedKeys((prev) => ({ ...collectExpandKeys(treeNodes), ...prev }));
  }, [treeNodes]);

  function openFile(path: string) {
    setExplorerOpen(false);
    if (path === selected) return;
    const f = byPath.get(path);
    if (!f) return;
    setSelected(path);
    setDocEpoch((n) => n + 1);
    setError(undefined);
  }

  async function createFile() {
    const clean = newPath.trim().replace(/^\/+/, "");
    if (!clean) return;
    const full = clean.includes("/") && (clean.startsWith("common/") || systems.some((s) => clean.startsWith(s + "/"))) ? clean : `${layer}/${clean}`;
    setCreatingFile(true);
    setError(undefined);
    try {
      await api.save("dotfiles", full, "", 0);
      setNewFileOpen(false);
      setExplorerOpen(false);
      setNewPath("");
      await loadAll(full);
      toast.success(`Created ${full}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCreatingFile(false);
    }
  }

  async function overrideInLayer(commonPath: string) {
    if (layer === "common") return;
    const f = byPath.get(commonPath);
    if (!f) return;
    const target = `${layer}/${stripLayer(commonPath, "common")}`;
    setError(undefined);
    try {
      await api.save("dotfiles", target, f.content, 0);
      await loadAll(target);
      toast.success(`Created ${layer} override: ${target}`);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function submitInlineRename(fromPath: string, prefix: string, newSuffix: string) {
    const clean = newSuffix.trim().replace(/^\/+/, "");
    setRenamingPath(undefined);
    if (!clean) return;
    const to = prefix + clean;
    if (to === fromPath) return;
    const f = byPath.get(fromPath);
    if (!f) return;
    setRenameBusy(true);
    setError(undefined);
    try {
      await api.rename("dotfiles", fromPath, to, f.version);
      await loadAll(selected === fromPath ? to : selected, { moveDraft: { from: fromPath, to } });
      toast.success(`Renamed ${fromPath} → ${to}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRenameBusy(false);
    }
  }

  async function runConfirmedAction() {
    if (!confirmAction) return;
    const act = confirmAction;
    setConfirmAction(undefined);
    setError(undefined);
    try {
      if (act.kind === "deleteFile") {
        const f = byPath.get(act.path);
        if (!f) return;
        await api.remove("dotfiles", act.path, f.version);
        await loadAll(undefined, { clearPath: act.path });
        toast.info(`Deleted ${act.path}`);
      } else if (act.kind === "rotateToken") {
        await dotfilesApi.rotateToken(act.name);
        await loadAll();
        toast.success(`Rotated token "${act.name}"`);
      } else {
        await dotfilesApi.removeToken(act.name);
        await loadAll();
        toast.info(`Revoked token "${act.name}"`);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function createToken() {
    if (!tokenName.trim()) return;
    setCreatingToken(true);
    setError(undefined);
    try {
      await dotfilesApi.createToken(tokenName.trim(), tokenSystem);
      const createdName = tokenName.trim();
      setNewTokenOpen(false);
      setTokenName("");
      await loadAll();
      toast.success(`Created sync token "${createdName}"`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCreatingToken(false);
    }
  }

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`Copied ${label}`);
    } catch {
      setError("Clipboard copy failed");
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-2.5 py-1.5 sm:px-3">
        <div className="flex items-center gap-1">
          {subTab === "files" && (
            <Button
              size="icon-xs"
              variant="ghost"
              className="h-7 w-7 md:hidden"
              onClick={() => setExplorerOpen((o) => !o)}
              title="Toggle dotfiles explorer"
              aria-label="Toggle dotfiles explorer"
            >
              <PanelLeft className="h-4 w-4" />
            </Button>
          )}
          <Button size="xs" variant={subTab === "files" ? "secondary" : "ghost"} onClick={() => setSubTab("files")}>
            Files ({files.length})
          </Button>
          <Button
            size="xs"
            variant={subTab === "tokens" ? "secondary" : "ghost"}
            onClick={() => {
              setExplorerOpen(false);
              setSubTab("tokens");
            }}
          >
            Sync Tokens ({tokens.length})
          </Button>
        </div>

        {subTab === "files" && (
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-1 text-[11px] font-medium text-muted-foreground">Layer:</span>
            <Button size="xs" variant={layer === "common" ? "default" : "outline"} onClick={() => setLayer("common")}>
              common
            </Button>
            {systems.map((sys) => (
              <Button key={sys} size="xs" variant={layer === sys ? "default" : "outline"} onClick={() => setLayer(sys)}>
                {sys}
              </Button>
            ))}
          </div>
        )}
      </div>

      {error && (
        <div className="mx-3 mt-2 flex items-center justify-between rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <span>{error}</span>
          <button type="button" className="ml-2 underline cursor-pointer" onClick={() => setError(undefined)}>
            Dismiss
          </button>
        </div>
      )}

      {subTab === "files" ? (
        <div className="relative flex min-h-0 flex-1">
          {explorerOpen && (
            <div
              className="fixed inset-0 z-30 bg-black/40 md:hidden"
              aria-hidden="true"
              onClick={() => setExplorerOpen(false)}
            />
          )}
          <aside
            className={cn(
              "flex min-h-0 w-[min(85vw,20rem)] shrink-0 flex-col overflow-hidden border-r bg-sidebar text-sidebar-foreground md:w-72",
              "fixed inset-y-0 left-0 z-40 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] transition-transform duration-200 ease-out md:static md:z-auto md:translate-x-0 md:pt-0 md:pb-0",
              explorerOpen ? "translate-x-0 shadow-xl" : "-translate-x-full",
            )}
          >
            <div className="flex items-center justify-between border-b px-3 py-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Dotfiles Explorer</span>
              <div className="flex items-center gap-0.5">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title={`New file in ${layer}/`}
                  aria-label="New dotfile"
                  onClick={() => {
                    setNewPath("");
                    setNewFileOpen(true);
                  }}
                >
                  <Plus className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="md:hidden"
                  title="Close explorer"
                  aria-label="Close explorer"
                  onClick={() => setExplorerOpen(false)}
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
            <FileTree
              nodes={treeNodes}
              selectedKey={selected}
              expandedKeys={expandedKeys}
              onToggleExpand={(key) => setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }))}
              filterPlaceholder="Filter dotfiles…"
              onSelect={(node) => {
                if (node.data.kind === "file") openFile(node.data.file.path);
              }}
              renderNode={(node) => {
                if (node.data.kind === "section") {
                  return <span className="truncate">{node.label}</span>;
                }
                if (node.data.kind === "folder") {
                  const dir = node.data.dir;
                  const canAdd = node.key.startsWith(`${layer}:`);
                  return (
                    <div className="flex min-w-0 flex-1 items-center justify-between gap-1">
                      <span className="truncate text-xs">{node.label}</span>
                      {canAdd && (
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          className="h-5 w-5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"
                          title={`New file in ${layer}/${dir}`}
                          aria-label={`New file in ${layer}/${dir}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setNewPath(dir);
                            setNewFileOpen(true);
                          }}
                        >
                          <Plus className="h-3 w-3" />
                        </Button>
                      )}
                    </div>
                  );
                }
                const path = node.data.file.path;
                const prefix = node.data.prefix;
                const tag = node.data.tag;
                if (renamingPath === path) {
                  return (
                    <InlineRenameInput
                      initial={node.label}
                      busy={renameBusy}
                      onCommit={(val) => submitInlineRename(path, prefix, val)}
                      onCancel={() => setRenamingPath(undefined)}
                    />
                  );
                }
                const isFileDirty = drafts[path] !== undefined && drafts[path] !== node.data.file.content;
                const isSelected = selected === path;
                return (
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    {isFileDirty && (
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" title="Unsaved changes" />
                    )}
                    <span className="min-w-0 flex-1 truncate font-mono text-xs" title={path}>
                      {node.label}
                    </span>
                    {tag === "override" && <Badge variant="warning">override</Badge>}
                    {tag === "common" && <Badge variant="info">common</Badge>}
                    <div
                      className={cn(
                        "shrink-0 items-center gap-0.5",
                        isSelected ? "flex" : "hidden group-hover:flex",
                      )}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {tag === "common" && layer !== "common" && (
                        <Button
                          variant="ghost"
                          size="xs"
                          className="h-5 px-1 text-[10px]"
                          title={`Override in ${layer}/`}
                          onClick={() => overrideInLayer(path)}
                        >
                          Override
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="h-5 w-5"
                        title="Rename"
                        aria-label={`Rename ${path}`}
                        onClick={() => setRenamingPath(path)}
                      >
                        <Pencil className="h-3 w-3" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="h-5 w-5 text-destructive hover:text-destructive"
                        title="Delete"
                        aria-label={`Delete ${path}`}
                        onClick={() => setConfirmAction({ kind: "deleteFile", path })}
                      >
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    </div>
                  </div>
                );
              }}
            />
          </aside>

          <section className="flex min-h-0 min-w-0 flex-1 flex-col">
            {current ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-3 py-2 md:px-4">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
                    <span className="truncate font-mono text-xs font-medium">{current.path}</span>
                    <Badge variant="outline">v{current.version}</Badge>
                    {(() => {
                      const schema = schemaForPath(current.path);
                      return schema ? (
                        <Badge variant="secondary" title={`Schema validation & completion: ${schema.title}`}>
                          {schema.title}
                        </Badge>
                      ) : null;
                    })()}
                    {dirty && <Badge variant="warning">unsaved</Badge>}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {layer !== "common" && !isStandaloneSystem(layer) && current.path.startsWith("common/") && (
                      <Button variant="outline" size="xs" onClick={() => overrideInLayer(current.path)}>
                        Override for {layer}
                      </Button>
                    )}
                    <Button variant="outline" size="xs" onClick={() => setHistoryOpen(true)}>
                      History
                    </Button>
                    {dirty && (
                      <Button variant="ghost" size="xs" onClick={() => { setCurrentDraft(current.content); setDocEpoch((n) => n + 1); }}>
                        Revert
                      </Button>
                    )}
                    <Button size="xs" disabled={!dirty} onClick={() => setSaving(true)}>
                      Save
                    </Button>
                  </div>
                </div>
                <div className="flex min-h-0 flex-1">
                  <CodeEditor
                    content={draft}
                    path={current.path}
                    docKey={`${current.path}:${docEpoch}`}
                    onChange={setCurrentDraft}
                    onSave={() => {
                      if (dirty) setSaving(true);
                    }}
                  />
                </div>
              </>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-muted-foreground">
                <span>
                  {files.length === 0
                    ? "No dotfiles yet. Click + in the explorer to add one."
                    : `No dotfiles in the "${layer}" layer.`}
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      setNewPath("");
                      setNewFileOpen(true);
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    New file in {layer}/
                  </Button>
                  <Button variant="outline" size="xs" className="md:hidden" onClick={() => setExplorerOpen(true)}>
                    <PanelLeft className="h-3.5 w-3.5" />
                    Open Explorer
                  </Button>
                </div>
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="flex-1 overflow-auto p-3 sm:p-5">
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold">Dotfiles Sync Tokens ({tokens.length})</h2>
                <p className="text-xs text-muted-foreground">
                  One-command bootstrap for each machine. Desktop layers merge <code className="font-mono">common/*</code> with their OS layer into <code className="font-mono">$HOME</code>; <code className="font-mono">openwrt</code> is standalone and syncs <code className="font-mono">openwrt/*</code> under <code className="font-mono">/</code>.
                </p>
              </div>
              <Button
                size="sm"
                onClick={() => {
                  setTokenName("");
                  setTokenSystem(systems[0] ?? "macos");
                  setNewTokenOpen(true);
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                New Token
              </Button>
            </div>

            <div className="flex flex-col gap-2.5">
              {tokens.map((t) => (
                <div key={t.name} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-3 py-2.5 sm:px-4 sm:py-3">
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 flex items-center gap-1.5">
                      <strong className="text-sm">{t.name}</strong>
                      <Badge variant="info">{t.system}</Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Updated {new Date(t.updated_at).toLocaleString()} by {t.updated_by}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() => {
                          const cmd = isStandaloneSystem(t.system)
                            ? `uclient-fetch -qO /usr/bin/dothub-sync '${t.syncSh}' && chmod +x /usr/bin/dothub-sync && dothub-sync sync`
                            : `mkdir -p ~/.local/bin && curl -fsSL '${t.syncSh}' -o ~/.local/bin/dothub-sync && chmod +x ~/.local/bin/dothub-sync && ~/.local/bin/dothub-sync sync`;
                          copy(cmd, `${t.name} dothub-sync install command`);
                        }}
                      >
                        <Copy className="h-3 w-3" />
                        Copy dothub-sync
                      </Button>
                      <Button variant="outline" size="xs" onClick={() => copy(t.installSh, `${t.name} install command`)}>
                        <Copy className="h-3 w-3" />
                        {isStandaloneSystem(t.system) ? "Copy sh install" : "Copy curl | sh"}
                      </Button>
                      {!isStandaloneSystem(t.system) && (
                        <Button variant="outline" size="xs" onClick={() => copy(t.installPs1, `${t.name} PowerShell command`)}>
                          <Copy className="h-3 w-3" />
                          Copy PowerShell
                        </Button>
                      )}
                      <Button variant="ghost" size="xs" onClick={() => copy(t.manifestUrl, `${t.name} manifest URL`)}>
                        Manifest URL
                      </Button>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="Rotate token"
                      aria-label={`Rotate token ${t.name}`}
                      onClick={() => setConfirmAction({ kind: "rotateToken", name: t.name })}
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="text-destructive hover:text-destructive"
                      title="Revoke token"
                      aria-label={`Revoke token ${t.name}`}
                      onClick={() => setConfirmAction({ kind: "revokeToken", name: t.name })}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
              {tokens.length === 0 && (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  No sync tokens yet. Create one to get a one-line install command.
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {saving && current && (
        <SaveDialog
          space="dotfiles"
          file={current}
          text={draft}
          onClose={() => setSaving(false)}
          onSaved={async () => {
            setSaving(false);
            await loadAll(current.path, { clearPath: current.path });
            toast.success(`Saved ${current.path}`);
            onStatus?.(`Saved ${current.path}`);
          }}
        />
      )}

      {historyOpen && current && (
        <HistoryDialog
          space="dotfiles"
          path={current.path}
          current={draft}
          onClose={() => setHistoryOpen(false)}
          onLoad={(content) => {
            setHistoryOpen(false);
            setCurrentDraft(content);
            setDocEpoch((n) => n + 1);
            toast.info("Loaded historical version into editor — click Save to apply.");
          }}
        />
      )}

      <Dialog open={newFileOpen} onOpenChange={setNewFileOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>New Dotfile</DialogTitle>
            <DialogDescription>
              Relative path inside <code className="font-mono">{layer}/</code> (or include a layer prefix like <code className="font-mono">macos/.zshrc</code>).
            </DialogDescription>
          </DialogHeader>
          <Input
            value={newPath}
            onChange={(e) => setNewPath(e.target.value)}
            placeholder={isStandaloneSystem(layer) ? "e.g. etc/config/firewall or etc/dropbear/authorized_keys" : "e.g. .gitconfig or .config/nvim/init.lua"}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === "Enter" && newPath.trim()) createFile();
            }}
          />
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setNewFileOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={creatingFile || !newPath.trim()} onClick={createFile}>
              {creatingFile ? "Creating…" : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={newTokenOpen} onOpenChange={setNewTokenOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>New Sync Token</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">Machine / label</label>
              <Input value={tokenName} onChange={(e) => setTokenName(e.target.value)} placeholder="e.g. macbook-pro" autoFocus />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">Target OS layer</label>
              <Select value={tokenSystem} onValueChange={setTokenSystem}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {systems.map((sys) => (
                    <SelectItem key={sys} value={sys}>
                      {sys}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setNewTokenOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={creatingToken || !tokenName.trim()} onClick={createToken}>
              {creatingToken ? "Creating…" : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!confirmAction} onOpenChange={(open) => !open && setConfirmAction(undefined)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmAction?.kind === "deleteFile"
                ? "Delete dotfile"
                : confirmAction?.kind === "rotateToken"
                  ? "Rotate sync token"
                  : "Revoke sync token"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmAction?.kind === "deleteFile"
                ? `Delete "${confirmAction.path}"? Previous versions stay in History.`
                : confirmAction?.kind === "rotateToken"
                  ? `Rotate token "${confirmAction.name}"? Existing install commands using the old secret will stop working.`
                  : `Revoke token "${confirmAction?.name}"?`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel />
            <AlertDialogAction onClick={runConfirmedAction}>
              {confirmAction?.kind === "rotateToken" ? "Rotate" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
