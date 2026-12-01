import { useEffect, useMemo, useState } from "preact/hooks";
import { api, type Space, type StoredFile } from "./api.js";
import { Editor } from "./editor.js";
import { Secrets } from "./secrets.js";
import { Subscriptions } from "./subscriptions.js";
import { HistorySheet, SaveSheet } from "./sheets.js";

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

function Tree({ nodes, current, open, dirty }: { nodes: TreeNode[]; current?: string; open: (path: string) => void; dirty: Set<string> }) {
  return (
    <ul class="tree">
      {nodes.map((n) =>
        n.children ? (
          <li key={n.path}>
            <details open>
              <summary>{n.name}/</summary>
              <Tree nodes={n.children} current={current} open={open} dirty={dirty} />
            </details>
          </li>
        ) : (
          <li key={n.path}>
            <button class={n.path === current ? "file current" : "file"} onClick={() => open(n.path)}>
              {n.name}
              {dirty.has(n.path) ? " ●" : ""}
            </button>
          </li>
        ),
      )}
    </ul>
  );
}

/** Starting content of a new own list (lists/<name>.yaml, design section 16). */
const LIST_TEMPLATE = `# Your own list. Use it in a rule set:
#   rule_sets:  { my-list: { list: <this file's name> } }
#   rules:      - { rule_set: [my-list], target: Proxy }
# Keep domains and IP ranges in separate lists for the best sing-box DNS.
domain_suffix: [example.com]
# domain: [api.example.com]
# domain_keyword: [example]
# ip_cidr: [203.0.113.0/24]
`;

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

  // New file: optionally a copy of the open one (e.g. a new rule set from rules/default.yaml).
  const newFile = async () => {
    if (!space) return;
    const hint = space === "ssh" ? "keys/servers.keys" : space === "proxy" ? "rules/global.yaml" : "dot_zshrc";
    const p = prompt(space === "proxy" ? `New file (rules/<name>.yaml for a rule set, lists/<name>.yaml for your own list)` : `New file in "${space}" (path)`, hint)?.trim();
    if (!p) return;
    if (stored.has(p)) return setError(`${p} already exists`);
    const copy =
      file && confirm(`Start as a copy of ${file.path}?`)
        ? text
        : space === "ssh"
          ? "# ssh-ed25519 AAAA… comment\n"
          : space === "proxy" && p.startsWith("lists/")
            ? LIST_TEMPLATE
            : "";
    try {
      const r = await api.save(space, p, copy, 0);
      setNote(`Created ${p} (v${r.version})`);
      await reload(p);
      open(p);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const deleteFile = async () => {
    if (!space || !file || !confirm(`Delete ${file.path}? It stays in History.`)) return;
    try {
      await api.remove(space, file.path, file.version);
      setNote(`Deleted ${file.path}`);
      setPath(undefined);
      await reload();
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
            <button class="bar-btn" onClick={deleteFile} aria-label="Delete file">
              🗑
            </button>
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
        {view === "files" && (
          <button class="small new-file" onClick={newFile}>
            + New file
          </button>
        )}
        <Tree nodes={tree} current={path} open={open} dirty={new Set([...drafts].filter(([p, t]) => stored.get(p)?.content !== t).map(([p]) => p))} />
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
    </div>
  );
}
