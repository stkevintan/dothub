import { useEffect, useMemo, useState } from "preact/hooks";
import { api, type FileContent, type FileEntry, type Repo } from "./api.js";
import { Editor } from "./editor.js";
import { Secrets } from "./secrets.js";

const LAST = "cfg-portal:last";

interface TreeNode {
  name: string;
  path: string;
  children?: TreeNode[];
}

/** Turn flat paths into a sorted folder tree (folders first). */
export function buildTree(files: FileEntry[]): TreeNode[] {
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

function Tree({ nodes, current, open }: { nodes: TreeNode[]; current?: string; open: (path: string) => void }) {
  return (
    <ul class="tree">
      {nodes.map((n) =>
        n.children ? (
          <li key={n.path}>
            <details open>
              <summary>{n.name}/</summary>
              <Tree nodes={n.children} current={current} open={open} />
            </details>
          </li>
        ) : (
          <li key={n.path}>
            <button class={n.path === current ? "file current" : "file"} onClick={() => open(n.path)}>
              {n.name}
            </button>
          </li>
        ),
      )}
    </ul>
  );
}

export function App() {
  const [me, setMe] = useState<string>();
  const [repos, setRepos] = useState<Repo[]>([]);
  const [repo, setRepo] = useState<string>();
  const [files, setFiles] = useState<FileEntry[]>([]);
  // All file contents of the current repo, loaded in one request: switching files is local.
  const [contents, setContents] = useState<Map<string, FileContent>>(new Map());
  const [file, setFile] = useState<FileContent>();
  const [drawer, setDrawer] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [view, setView] = useState<"files" | "secrets">(location.hash === "#secrets" ? "secrets" : "files");
  const show = (v: "files" | "secrets") => {
    setView(v);
    history.replaceState(null, "", v === "secrets" ? "#secrets" : "#");
    setDrawer(false);
  };

  const fail = (e: unknown) => setError((e as Error).message);

  useEffect(() => {
    api.me().then((m) => setMe(m.email), fail);
    api.repos().then((rs) => {
      setRepos(rs);
      const last = JSON.parse(localStorage.getItem(LAST) ?? "null") as { repo: string; path: string } | null;
      const start = rs.find((r) => r.repo === last?.repo) ?? rs[0];
      if (start) setRepo(start.repo);
      if (!last?.path || start?.repo !== last.repo) setDrawer(true);
    }, fail);
  }, []);

  useEffect(() => {
    if (!repo) return;
    setFiles([]);
    setLoading(true);
    api
      .files(repo)
      .then((t) => {
        const map = new Map(t.files.map((f) => [f.path, { path: f.path, ref: t.ref, sha: f.sha, content: f.content }]));
        setContents(map);
        setFiles(t.files.map((f) => ({ path: f.path, sha: f.sha, size: f.content.length })));
        const last = JSON.parse(localStorage.getItem(LAST) ?? "null") as { repo: string; path: string } | null;
        const f = last?.repo === repo ? map.get(last.path) : undefined;
        if (f) setFile(f);
      }, fail)
      .finally(() => setLoading(false));
  }, [repo]);

  const open = (path: string) => {
    if (!repo) return;
    const f = contents.get(path);
    if (!f) return;
    setError(undefined);
    setFile(f);
    setView("files");
    setDrawer(false);
    localStorage.setItem(LAST, JSON.stringify({ repo, path }));
  };

  const tree = useMemo(() => buildTree(files), [files]);

  return (
    <div class={drawer ? "app drawer-open" : "app"}>
      <header class="bar">
        <button class="icon" aria-label="Files" onClick={() => setDrawer(!drawer)}>
          ☰
        </button>
        <span class="title">{view === "secrets" ? "Secrets" : file ? file.path : "Config Portal"}</span>
        {loading && <span class="spinner" aria-label="Loading" />}
      </header>

      <nav class="side" aria-label="Files">
        <div class="tabs" role="tablist">
          <button role="tab" aria-selected={view === "files"} class={view === "files" ? "tab on" : "tab"} onClick={() => show("files")}>Files</button>
          <button role="tab" aria-selected={view === "secrets"} class={view === "secrets" ? "tab on" : "tab"} onClick={() => show("secrets")}>Secrets</button>
        </div>
        <select value={repo} onChange={(e) => setRepo((e.target as HTMLSelectElement).value)}>
          {repos.map((r) => (
            <option key={r.repo} value={r.repo}>
              {r.repo}
            </option>
          ))}
        </select>
        <Tree nodes={tree} current={file?.path} open={open} />
        <footer class="who">{me ?? ""}</footer>
      </nav>
      <div class="scrim" onClick={() => setDrawer(false)} />

      <main class="main">
        {error && (
          <div class="error" role="alert">
            {error} <button onClick={() => setError(undefined)}>×</button>
          </div>
        )}
        {view === "secrets" ? (
          <Secrets />
        ) : file ? (
          <Editor path={file.path} content={file.content} readOnly />
        ) : (
          <p class="empty">Choose a file.</p>
        )}
      </main>

      <footer class="status">
        {view === "secrets" ? "bot vault · values are write-only" : file ? `${repo} · ${file.ref} · read-only` : repo ?? ""}
      </footer>
    </div>
  );
}
