import { useEffect, useMemo, useState } from "preact/hooks";
import { api, type Space, type StoredFile } from "./api.js";
import { Editor } from "./editor.js";
import { Secrets } from "./secrets.js";
import { Subscriptions } from "./subscriptions.js";
import { HistorySheet, NewFileSheet, RenameSheet, SaveSheet } from "./sheets.js";

const LAST = "cfg-portal:last";

const VIEWS = ["subscriptions", "files", "secrets"] as const;
type View = (typeof VIEWS)[number];

interface TreeNode {
  name: string;
  path: string;
  children?: TreeNode[];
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

/** Lightweight label for rule-store files so the tree shows local vs remote at a glance. */
function ruleSetKind(path: string, content: string): "local" | "remote" | undefined {
  if (path.startsWith("lists/") && path.endsWith(".yaml")) return "local";
  if (!path.startsWith("rule-sets/") || !path.endsWith(".yaml")) return undefined;
  if (/^\s*type:\s*remote\b/m.test(content)) return "remote";
  if (/^\s*type:\s*local\b/m.test(content)) return "local";
  return /^\s*(mihomo|singbox|behavior):/m.test(content) ? "remote" : "local";
}

function Tree({
  space,
  nodes,
  current,
  open,
  dirty,
  stored,
  onNewIn,
  onRename,
  onDelete,
}: {
  space?: string;
  nodes: TreeNode[];
  current?: string;
  open: (path: string) => void;
  dirty: Set<string>;
  stored: Map<string, StoredFile>;
  onNewIn: (dir: string) => void;
  onRename: (file: StoredFile) => void;
  onDelete: (file: StoredFile) => void;
}) {
  return (
    <ul class="tree">
      {nodes.map((n) =>
        n.children ? (
          <li key={n.path}>
            <details open>
              <summary class="tree-folder">
                <span class="tree-name">{n.name}/</span>
                {!(space === "proxy" && n.path === "subscriptions") && (
                  <span class="tree-actions">
                    <button
                      type="button"
                      class="tree-act"
                      title={`New file in ${n.path}/`}
                      aria-label={`New file in ${n.path}/`}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        onNewIn(`${n.path}/`);
                      }}
                    >
                      +
                    </button>
                  </span>
                )}
              </summary>
              <Tree
                space={space}
                nodes={n.children}
                current={current}
                open={open}
                dirty={dirty}
                stored={stored}
                onNewIn={onNewIn}
                onRename={onRename}
                onDelete={onDelete}
              />
            </details>
          </li>
        ) : (
          (() => {
            const f = stored.get(n.path);
            const tag = f ? ruleSetKind(f.path, f.content) : undefined;
            const isSub = space === "proxy" && n.path.startsWith("subscriptions/");
            return (
              <li key={n.path} class={n.path === current ? "tree-item current" : "tree-item"}>
                <button type="button" class={n.path === current ? "file current" : "file"} onClick={() => open(n.path)}>
                  <span class="file-label">{n.name}</span>
                  {tag && <span class={`tag ${tag}`}>{tag}</span>}
                  {dirty.has(n.path) && <span class="dirty-dot" title="Unsaved changes">●</span>}
                </button>
                {f && (
                  <span class="tree-actions">
                    {!isSub && (
                      <button
                        type="button"
                        class="tree-act"
                        title={`Rename ${f.path}`}
                        aria-label={`Rename ${f.path}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onRename(f);
                        }}
                      >
                        ✎
                      </button>
                    )}
                    <button
                      type="button"
                      class="tree-act danger"
                      title={`Delete ${f.path}`}
                      aria-label={`Delete ${f.path}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDelete(f);
                      }}
                    >
                      🗑
                    </button>
                  </span>
                )}
              </li>
            );
          })()
        ),
      )}
    </ul>
  );
}

export function App() {
  const [me, setMe] = useState<string>();
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [space, setSpace] = useState<string>();
  // All files of the space, loaded in one request: switching files is local.
  const [stored, setStored] = useState<Map<string, StoredFile>>(new Map());
  // Unsaved editor text per path.
  const [drafts, setDrafts] = useState<Map<string, string>>(new Map());
  const [path, setPath] = useState<string>();
  const [docKey, setDocKey] = useState("");
  const [sheet, setSheet] = useState<"save" | "history">();
  const [newFileDir, setNewFileDir] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<StoredFile | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  const [view, setView] = useState<View>(VIEWS.includes(location.hash.slice(1) as View) ? (location.hash.slice(1) as View) : "subscriptions");
  const show = (v: View) => {
    setView(v);
    history.replaceState(null, "", `#${v}`);
    setDrawer(false);
  };
  const fail = (e: unknown) => setError((e as Error).message);

  useEffect(() => {
    api.me().then((m) => setMe(m.email), fail);
    api.spaces().then((ss) => {
      setSpaces(ss);
      const last = JSON.parse(localStorage.getItem(LAST) ?? "null") as { space: string; path: string } | null;
      const start = ss.find((x) => x.name === last?.space) ?? ss[0];
      if (start) setSpace(start.name);
      if (!last?.path || start?.name !== last.space) setDrawer(true);
    }, fail);
  }, []);

  const reload = (keepPath?: string) => {
    if (!space) return;
    setLoading(true);
    return api
      .files(space)
      .then((r) => {
        const map = new Map(r.files.map((f) => [f.path, f]));
        setStored(map);
        const last = JSON.parse(localStorage.getItem(LAST) ?? "null") as { space: string; path: string } | null;
        const p = keepPath ?? (last?.space === space ? last.path : undefined);
        if (p && map.has(p)) {
          setPath(p);
          setDocKey(`${p}@${map.get(p)!.version}@${Date.now()}`);
        }
      }, fail)
      .finally(() => setLoading(false));
  };
  useEffect(() => {
    setStored(new Map());
    setDrafts(new Map());
    setPath(undefined);
    reload();
  }, [space]);

  const file = path ? stored.get(path) : undefined;
  const text = path ? (drafts.get(path) ?? file?.content ?? "") : "";
  const dirty = !!file && drafts.has(file.path) && drafts.get(file.path) !== file.content;

  const open = (p: string) => {
    if (!stored.has(p)) return;
    setError(undefined);
    setPath(p);
    setDocKey(`${p}@${stored.get(p)!.version}@${Date.now()}`);
    setView("files");
    setDrawer(false);
    localStorage.setItem(LAST, JSON.stringify({ space, path: p }));
  };
  const edit = (t: string) => {
    if (!path) return;
    setDrafts((d) => new Map(d).set(path, t));
  };

  const openNewFile = (dir = "") => {
    setError(undefined);
    setView("files");
    setNewFileDir(dir);
  };
  const openRename = (target: StoredFile) => {
    if (drafts.has(target.path) && drafts.get(target.path) !== target.content) {
      return setError(`Save or discard unsaved changes in ${target.path} before renaming.`);
    }
    setError(undefined);
    setRenaming(target);
  };
  const deleteFile = async (target: StoredFile | undefined = file) => {
    if (!space || !target || !confirm(`Delete ${target.path}? It stays in History.`)) return;
    try {
      await api.remove(space, target.path, target.version);
      setNote(`Deleted ${target.path}`);
      setDrafts((d) => {
        const n = new Map(d);
        n.delete(target.path);
        return n;
      });
      if (target.path === path) setPath(undefined);
      await reload(target.path === path ? undefined : path);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const files = useMemo(() => [...stored.values()].map((f) => ({ path: f.path, sha: String(f.version), size: f.content.length })), [stored]);
  const tree = useMemo(() => buildTree(files), [files]);

  return (
    <div class={drawer ? "app drawer-open" : "app"}>
      <header class="bar">
        <button class="icon" aria-label="Files" onClick={() => setDrawer(!drawer)}>
          ☰
        </button>
        <span class="title">
          {view === "secrets" ? "Secrets" : view === "subscriptions" ? "Subscriptions" : file ? file.path : "Config Portal"}
          {view === "files" && dirty ? " ●" : ""}
        </span>
        {loading && <span class="spinner" aria-label="Loading" />}
        {view === "files" && file && (
          <>
            <button class="bar-btn" onClick={() => setSheet("history")}>History</button>
            <button class="bar-btn primary" disabled={!dirty} onClick={() => setSheet("save")}>Save</button>
          </>
        )}
      </header>

      <nav class="side" aria-label="Files">
        <div class="tabs" role="tablist">
          {VIEWS.map((v) => (
            <button key={v} role="tab" aria-selected={view === v} class={view === v ? "tab on" : "tab"} onClick={() => show(v)}>
              {v[0]!.toUpperCase() + v.slice(1)}
            </button>
          ))}
        </div>
        {spaces.length > 1 && (
          <select value={space} onChange={(e) => setSpace((e.target as HTMLSelectElement).value)}>
            {spaces.map((x) => (
              <option key={x.name} value={x.name}>
                {x.name}
              </option>
            ))}
          </select>
        )}
        <div class="explorer-bar">
          <span class="explorer-title">Files</span>
          <div class="explorer-actions">
            <button type="button" class="tree-act" title="New file" aria-label="New file" onClick={() => openNewFile("")}>
              +
            </button>
            <button type="button" class="tree-act" title="Refresh files" aria-label="Refresh files" onClick={() => reload(path)}>
              ↻
            </button>
          </div>
        </div>
        <Tree
          space={space}
          nodes={tree}
          current={path}
          open={open}
          dirty={new Set([...drafts].filter(([p, t]) => stored.get(p)?.content !== t).map(([p]) => p))}
          stored={stored}
          onNewIn={openNewFile}
          onRename={openRename}
          onDelete={deleteFile}
        />
        {view === "files" && space === "ssh" && <p class="hint">Each keys/&lt;group&gt;.keys is published at {location.origin}/keys/&lt;group&gt;</p>}
        {view === "files" && space === "dotfiles" && <p class="hint">chezmoi source names (dot_zshrc, private_dot_ssh/config.tmpl). Machines apply them with machine/cfg.</p>}
        <footer class="who">{me ?? ""}</footer>
      </nav>
      <div class="scrim" onClick={() => setDrawer(false)} />

      <main class="main">
        {error && (
          <div class="error" role="alert">
            {error} <button onClick={() => setError(undefined)}>×</button>
          </div>
        )}
        {note && (
          <div class="note" role="status">
            {note} <button onClick={() => setNote(undefined)}>×</button>
          </div>
        )}
        {view === "secrets" ? (
          <Secrets />
        ) : view === "subscriptions" ? (
          <Subscriptions />
        ) : file ? (
          <Editor path={file.path} content={text} docKey={docKey} onChange={edit} />
        ) : (
          <p class="empty">Choose a file.</p>
        )}
      </main>

      <footer class="status">
        {view === "secrets"
          ? "bot vault · values are write-only"
          : view === "subscriptions"
            ? "each subscription has its own link"
          : file
            ? `${space} · v${file.version} · ${new Date(file.updated_at).toLocaleString()} · ${file.updated_by}${dirty ? " · unsaved" : ""}`
            : (space ?? "")}
      </footer>

      {sheet === "save" && file && space && (
        <SaveSheet
          space={space}
          file={file}
          text={text}
          close={() => setSheet(undefined)}
          saved={(version, publish) => {
            setSheet(undefined);
            setStored((m) => new Map(m).set(file.path, { ...file, content: text, version, updated_at: new Date().toISOString(), updated_by: me ?? "" }));
            setDrafts((d) => {
              const n = new Map(d);
              n.delete(file.path);
              return n;
            });
            setNote(`Saved v${version}${publish === "started" ? " · publishing (see Secrets → status)" : ""}`);
          }}
        />
      )}
      {sheet === "history" && file && space && (
        <HistorySheet
          space={space}
          path={file.path}
          current={text}
          close={() => setSheet(undefined)}
          load={(content, v) => {
            setSheet(undefined);
            setDrafts((d) => new Map(d).set(file.path, content));
            setDocKey(`${file.path}@restore${v}@${Date.now()}`);
            setNote(`Loaded v${v} into the editor; review and Save to make it current`);
          }}
        />
      )}
      {newFileDir !== null && space && (
        <NewFileSheet
          space={space}
          initialDir={newFileDir || undefined}
          existing={stored}
          close={() => setNewFileDir(null)}
          created={async (p, version) => {
            setNewFileDir(null);
            setNote(`Created ${p} (v${version})`);
            await reload(p);
            setPath(p);
            setView("files");
            setDrawer(false);
            localStorage.setItem(LAST, JSON.stringify({ space, path: p }));
          }}
        />
      )}
      {renaming && space && (
        <RenameSheet
          space={space}
          file={renaming}
          existing={stored}
          close={() => setRenaming(null)}
          renamed={async (from, to, version) => {
            setRenaming(null);
            setNote(`Renamed ${from} → ${to} (v${version})`);
            const nextOpen = path === from ? to : path;
            await reload(nextOpen);
            if (path === from) {
              setPath(to);
              localStorage.setItem(LAST, JSON.stringify({ space, path: to }));
            }
          }}
        />
      )}
    </div>
  );
}
