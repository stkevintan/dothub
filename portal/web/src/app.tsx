import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { api, checkApi, type Run, type Space, type StoredFile } from "./api.js";
import { Dotfiles } from "./dotfiles.js";
import { Editor } from "./editor.js";
import { buildTree, groupProxyFiles, ruleSetKind, type TreeNode } from "./explorer.js";
import { InlineRenameInput } from "./inline-rename.js";
import { Nodes } from "./nodes.js";
import { Subscriptions } from "./subscriptions.js";
import { type FilePresetId, HistorySheet, NewFileSheet, SaveSheet } from "./sheets.js";

const LAST = "cfg-portal:last";

const VIEWS = ["subscriptions", "nodes", "files", "dotfiles"] as const;
type View = (typeof VIEWS)[number];

function ActivityIcon({ kind }: { kind: string }) {
  switch (kind) {
    case "proxy":
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z" />
        </svg>
      );
    case "subscriptions":
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9" />
          <path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5" />
          <circle cx="12" cy="12" r="2" />
          <path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5" />
          <path d="M19.1 4.9C23 8.8 23 15.1 19.1 19" />
        </svg>
      );
    case "nodes":
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="6" rx="1.5" />
          <rect x="3" y="14" width="18" height="6" rx="1.5" />
          <circle cx="7" cy="7" r="1" />
          <circle cx="7" cy="17" r="1" />
        </svg>
      );
    case "dotfiles":
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M7 9l3 3-3 3" />
          <path d="M13 15h4" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6" />
        </svg>
      );
  }
}

function Section({
  title,
  count,
  open,
  onToggle,
  actions,
  children,
}: {
  title: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  actions?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <section class={open ? "sec" : "sec collapsed"}>
      <div
        class="sec-hd"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle();
          }
        }}
      >
        <span class="sec-chev" aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span class="sec-title">{title}</span>
        <span class="sec-count">{count}</span>
        {actions && (
          <span class="sec-acts" onClick={(e) => e.stopPropagation()}>
            {actions}
          </span>
        )}
      </div>
      {open && <div class="sec-body">{children}</div>}
    </section>
  );
}

function FileRow({
  file,
  label,
  current,
  isDirty,
  tag,
  renaming,
  renameBusy,
  open,
  onRename,
  onCommitRename,
  onCancelRename,
  onDelete,
}: {
  file: StoredFile;
  label: string;
  current?: string;
  isDirty: boolean;
  tag?: "local" | "remote";
  renaming: boolean;
  renameBusy: boolean;
  open: (path: string) => void;
  onRename: (file: StoredFile) => void;
  onCommitRename: (file: StoredFile, label: string, nextLabel: string) => void;
  onCancelRename: () => void;
  onDelete: (file: StoredFile) => void;
}) {
  const active = file.path === current;
  return (
    <li class={active ? "tree-item current" : "tree-item"}>
      {renaming ? (
        <InlineRenameInput
          initial={label}
          busy={renameBusy}
          onCommit={(next) => onCommitRename(file, label, next)}
          onCancel={onCancelRename}
        />
      ) : (
        <>
          <button type="button" class={active ? "file current" : "file"} onClick={() => open(file.path)} title={file.path}>
            <span class="file-label">{label}</span>
            {tag && <span class={`tag ${tag}`}>{tag}</span>}
            {isDirty && <span class="dirty-dot" title="Unsaved changes">●</span>}
          </button>
          <span class="tree-actions">
            <button
              type="button"
              class="tree-act"
              title={`Rename ${file.path}`}
              aria-label={`Rename ${file.path}`}
              onClick={(e) => {
                e.stopPropagation();
                onRename(file);
              }}
            >
              ✎
            </button>
            <button
              type="button"
              class="tree-act danger"
              title={`Delete ${file.path}`}
              aria-label={`Delete ${file.path}`}
              onClick={(e) => {
                e.stopPropagation();
                onDelete(file);
              }}
            >
              🗑
            </button>
          </span>
        </>
      )}
    </li>
  );
}

function Tree({
  nodes,
  current,
  open,
  dirty,
  stored,
  renamingPath,
  renameBusy,
  onNewIn,
  onRename,
  onCommitRename,
  onCancelRename,
  onDelete,
}: {
  nodes: TreeNode[];
  current?: string;
  open: (path: string) => void;
  dirty: Set<string>;
  stored: Map<string, StoredFile>;
  renamingPath?: string;
  renameBusy: boolean;
  onNewIn: (dir: string) => void;
  onRename: (file: StoredFile) => void;
  onCommitRename: (file: StoredFile, label: string, nextLabel: string) => void;
  onCancelRename: () => void;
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
              </summary>
              <Tree
                nodes={n.children}
                current={current}
                open={open}
                dirty={dirty}
                stored={stored}
                renamingPath={renamingPath}
                renameBusy={renameBusy}
                onNewIn={onNewIn}
                onRename={onRename}
                onCommitRename={onCommitRename}
                onCancelRename={onCancelRename}
                onDelete={onDelete}
              />
            </details>
          </li>
        ) : (
          (() => {
            const f = stored.get(n.path);
            if (!f) return null;
            return (
              <FileRow
                key={n.path}
                file={f}
                label={n.name}
                current={current}
                isDirty={dirty.has(n.path)}
                renaming={renamingPath === f.path}
                renameBusy={renameBusy}
                open={open}
                onRename={onRename}
                onCommitRename={onCommitRename}
                onCancelRename={onCancelRename}
                onDelete={onDelete}
              />
            );
          })()
        ),
      )}
    </ul>
  );
}

function spaceTitle(name?: string): string {
  if (name === "proxy") return "PROXY RULES";
  if (name === "dotfiles") return "DOTFILES";
  return (name ?? "FILES").toUpperCase();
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
  const [newFileModal, setNewFileModal] = useState<{ dir?: string; preset?: FilePresetId } | null>(null);
  const [renaming, setRenaming] = useState<StoredFile | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  const [checkRuns, setCheckRuns] = useState<Run[]>([]);
  const [checkRequestedAt, setCheckRequestedAt] = useState<Record<string, number>>({});
  const [checkPoll, setCheckPoll] = useState(0);
  const [secOpen, setSecOpen] = useState<{ routing: boolean; ruleSets: boolean; templates: boolean }>({
    routing: true,
    ruleSets: true,
    templates: false,
  });
  const [view, setView] = useState<View>(VIEWS.includes(location.hash.slice(1) as View) ? (location.hash.slice(1) as View) : "subscriptions");
  const show = (v: View) => {
    setView(v);
    history.replaceState(null, "", `#${v}`);
    setDrawer(false);
  };
  const selectSpace = (name: string) => {
    setSpace(name);
    setView("files");
    history.replaceState(null, "", "#files");
  };
  const fail = (e: unknown) => setError((e as Error).message);

  useEffect(() => {
    api.me().then((m) => setMe(m.email), fail);
    api.spaces().then((ss) => {
      setSpaces(ss);
      const last = JSON.parse(localStorage.getItem(LAST) ?? "null") as { space: string; path: string } | null;
      const start = ss.find((x) => x.name === last?.space) ?? ss[0];
      if (start) setSpace(start.name);
      if (view === "files" && (!last?.path || start?.name !== last.space)) setDrawer(true);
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
        if (p && map.has(p) && !(space === "proxy" && p.startsWith("subscriptions/"))) {
          setPath(p);
          setDocKey(`${p}@${map.get(p)!.version}@${Date.now()}`);
          if (space === "proxy" && !p.startsWith("rules/") && !p.startsWith("rule-sets/") && !p.startsWith("lists/")) {
            setSecOpen((s) => (s.templates ? s : { ...s, templates: true }));
          }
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
  const currentRuleProfile =
    view === "files" && space === "proxy" && file?.path.startsWith("rules/") && file.path.endsWith(".yaml")
      ? file.path.slice(6, -5)
      : undefined;

  useEffect(() => {
    if (!currentRuleProfile) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const r = await checkApi.runs();
        if (stop) return;
        setCheckRuns(r.runs);
        const now = Date.now();
        const pendingReq = Object.values(checkRequestedAt).some((t) => now - t < 30_000);
        if (r.runs.some((x) => x.status !== "completed") || pendingReq) {
          timer = setTimeout(poll, 5000);
        }
      } catch {
        // verify workflow may not be configured
      }
    };
    timer = setTimeout(poll, checkPoll ? 2500 : 0);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [currentRuleProfile, checkPoll]);

  const ruleCheck = useMemo(() => {
    if (!currentRuleProfile) return undefined;
    const title = `Check rules: ${currentRuleProfile}`;
    const run = checkRuns.find((r) => r.display_title === title);
    const reqAt = checkRequestedAt[currentRuleProfile] ?? 0;
    const runAt = run ? new Date(run.created_at).getTime() : 0;
    if (reqAt && (!run || runAt < reqAt - 5000)) {
      return { label: "Checking…", cls: "check-pill busy", busy: true as const, url: undefined as string | undefined };
    }
    if (!run) return undefined;
    if (run.status !== "completed") return { label: `Checking (${run.status})…`, cls: "check-pill busy", busy: true as const, url: run.html_url };
    if (run.conclusion === "success") return { label: "Check ✓", cls: "check-pill ok", busy: false as const, url: run.html_url };
    return { label: `Check ${run.conclusion ?? "failed"}`, cls: "check-pill bad", busy: false as const, url: run.html_url };
  }, [currentRuleProfile, checkRuns, checkRequestedAt]);

  const runRuleCheck = () => {
    if (!currentRuleProfile) return;
    checkApi.start("rules", currentRuleProfile).then(
      () => {
        setCheckRequestedAt((m) => ({ ...m, [currentRuleProfile]: Date.now() }));
        setCheckPoll((n) => n + 1);
        setNote(`Started sing-box & mihomo check for rules/${currentRuleProfile}.yaml`);
      },
      (e) => setError((e as Error).message),
    );
  };
  const dirtyPaths = useMemo(
    () => new Set([...drafts].filter(([p, t]) => stored.get(p)?.content !== t).map(([p]) => p)),
    [drafts, stored],
  );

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

  const openNewFile = (opts: { dir?: string; preset?: FilePresetId } = {}) => {
    setError(undefined);
    setView("files");
    setNewFileModal(opts);
  };
  const openRename = (target: StoredFile) => {
    setError(undefined);
    setRenaming(target);
  };
  const commitRename = async (target: StoredFile, label: string, nextLabel: string) => {
    if (!space) return setRenaming(null);
    const prefix = target.path.endsWith(label) ? target.path.slice(0, target.path.length - label.length) : "";
    const to = prefix && !nextLabel.startsWith(prefix) ? `${prefix}${nextLabel}` : nextLabel;
    if (!to || to === target.path) return setRenaming(null);
    if (stored.has(to)) {
      setError(`${to} already exists`);
      return setRenaming(null);
    }
    setRenameBusy(true);
    setError(undefined);
    try {
      const r = await api.rename(space, target.path, to, target.version);
      setRenaming(null);
      setDrafts((d) => {
        if (!d.has(target.path)) return d;
        const n = new Map(d);
        n.set(to, n.get(target.path)!);
        n.delete(target.path);
        return n;
      });
      setNote(`Renamed ${target.path} → ${to} (v${r.version})`);
      const nextOpen = path === target.path ? to : path;
      await reload(nextOpen);
      if (path === target.path) {
        setPath(to);
        localStorage.setItem(LAST, JSON.stringify({ space, path: to }));
      }
    } catch (e) {
      setError((e as Error).message);
      setRenaming(null);
    } finally {
      setRenameBusy(false);
    }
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

  const proxyGroups = useMemo(() => (space === "proxy" ? groupProxyFiles(stored.values()) : null), [space, stored]);
  const files = useMemo(() => [...stored.values()].map((f) => ({ path: f.path, sha: String(f.version), size: f.content.length })), [stored]);
  const tree = useMemo(() => buildTree(files), [files]);

  const hasProxy = spaces.some((s) => s.name === "proxy");
  const hasDotfiles = spaces.some((s) => s.name === "dotfiles");
  const otherSpaces = spaces.filter((s) => s.name !== "proxy" && s.name !== "dotfiles");
  const showSide = view === "files";
  const initials = me ? me[0]!.toUpperCase() : "?";

  const toggleSec = (k: keyof typeof secOpen) => setSecOpen((s) => ({ ...s, [k]: !s[k] }));

  return (
    <div class={`app${drawer ? " drawer-open" : ""}${showSide ? "" : " no-side"}`}>
      <nav class="actbar" aria-label="Workspace">
        <button
          type="button"
          class={view === "subscriptions" ? "act-btn on" : "act-btn"}
          title="Subscriptions"
          aria-label="Subscriptions"
          onClick={() => show("subscriptions")}
        >
          <ActivityIcon kind="subscriptions" />
        </button>
        <button
          type="button"
          class={view === "nodes" ? "act-btn on" : "act-btn"}
          title="Proxy Nodes"
          aria-label="Proxy Nodes"
          onClick={() => show("nodes")}
        >
          <ActivityIcon kind="nodes" />
        </button>
        {hasProxy && (
          <button
            type="button"
            class={view === "files" && space === "proxy" ? "act-btn on" : "act-btn"}
            title="Proxy Rules"
            aria-label="Proxy Rules"
            onClick={() => selectSpace("proxy")}
          >
            <ActivityIcon kind="proxy" />
          </button>
        )}
        {hasDotfiles && (
          <button
            type="button"
            class={view === "dotfiles" ? "act-btn on" : "act-btn"}
            title="Dotfiles"
            aria-label="Dotfiles"
            onClick={() => show("dotfiles")}
          >
            <ActivityIcon kind="dotfiles" />
          </button>
        )}
        {otherSpaces.map((s) => (
          <button
            key={s.name}
            type="button"
            class={view === "files" && space === s.name ? "act-btn on" : "act-btn"}
            title={spaceTitle(s.name)}
            aria-label={spaceTitle(s.name)}
            onClick={() => selectSpace(s.name)}
          >
            <ActivityIcon kind={s.name} />
          </button>
        ))}
        <div class="act-spacer" />
        {me && (
          <span class="act-avatar" title={me} aria-label={me}>
            {initials}
          </span>
        )}
      </nav>

      <header class="bar">
        <button class="icon" aria-label="Navigation" onClick={() => setDrawer(!drawer)}>
          ☰
        </button>
        {view === "files" && file ? (
          <span class="edtab" title={file.path}>
            <span class="edtab-name">{file.path}</span>
            {dirty && <span class="dirty-dot" title="Unsaved changes">●</span>}
          </span>
        ) : (
          <span class="title">
            {view === "nodes" ? "Proxy Nodes" : view === "subscriptions" ? "Subscriptions" : view === "dotfiles" ? "Dotfiles" : spaceTitle(space)}
          </span>
        )}
        <span class="bar-spacer" />
        {loading && <span class="spinner" aria-label="Loading" />}
        {view === "files" && file && (
          <>
            {ruleCheck && (
              <span class={ruleCheck.cls}>
                {ruleCheck.url ? (
                  <a href={ruleCheck.url} target="_blank" rel="noopener noreferrer">
                    {ruleCheck.label}
                  </a>
                ) : (
                  ruleCheck.label
                )}
              </span>
            )}
            {currentRuleProfile && (
              <button
                class="bar-btn"
                disabled={dirty || ruleCheck?.busy}
                title={dirty ? "Save changes before checking" : `Verify rules/${currentRuleProfile}.yaml with real sing-box and mihomo`}
                onClick={runRuleCheck}
              >
                {ruleCheck?.busy ? "Checking…" : "Check"}
              </button>
            )}
            <button class="bar-btn" onClick={() => setSheet("history")}>History</button>
            <button class="bar-btn primary" disabled={!dirty} onClick={() => setSheet("save")}>Save</button>
          </>
        )}
      </header>

      <nav class="side" aria-label="Explorer">
        <div class="mobile-nav" role="tablist" aria-label="Workspace">
          <button type="button" class={view === "subscriptions" ? "mnav-btn on" : "mnav-btn"} onClick={() => show("subscriptions")}>
            Subs
          </button>
          <button type="button" class={view === "nodes" ? "mnav-btn on" : "mnav-btn"} onClick={() => show("nodes")}>
            Nodes
          </button>
          {hasProxy && (
            <button type="button" class={view === "files" && space === "proxy" ? "mnav-btn on" : "mnav-btn"} onClick={() => selectSpace("proxy")}>
              Rules
            </button>
          )}
          {hasDotfiles && (
            <button type="button" class={view === "dotfiles" ? "mnav-btn on" : "mnav-btn"} onClick={() => show("dotfiles")}>
              Dotfiles
            </button>
          )}
          {otherSpaces.map((s) => (
            <button
              key={s.name}
              type="button"
              class={view === "files" && space === s.name ? "mnav-btn on" : "mnav-btn"}
              onClick={() => selectSpace(s.name)}
            >
              {s.name}
            </button>
          ))}
        </div>

        <div class="side-top">
          <span class="side-title">{spaceTitle(space)}</span>
          <button type="button" class="tree-act" title="Refresh files" aria-label="Refresh files" onClick={() => reload(path)}>
            ↻
          </button>
        </div>

        <div class="sections">
          {space === "proxy" && proxyGroups ? (
            <>
              <Section
                title="ROUTING"
                count={proxyGroups.routing.length}
                open={secOpen.routing}
                onToggle={() => toggleSec("routing")}
                actions={
                  <button
                    type="button"
                    class="sec-pill"
                    title="New routing profile"
                    onClick={() => openNewFile({ dir: "rules/", preset: "routing" })}
                  >
                    + Route
                  </button>
                }
              >
                <ul class="sec-list">
                  {proxyGroups.routing.map((f) => (
                    <FileRow
                      key={f.path}
                      file={f}
                      label={f.path.replace(/^rules\//, "")}
                      current={path}
                      isDirty={dirtyPaths.has(f.path)}
                      renaming={renaming?.path === f.path}
                      renameBusy={renameBusy}
                      open={open}
                      onRename={openRename}
                      onCommitRename={commitRename}
                      onCancelRename={() => setRenaming(null)}
                      onDelete={deleteFile}
                    />
                  ))}
                  {proxyGroups.routing.length === 0 && <li class="sec-empty">No routing profiles</li>}
                </ul>
              </Section>

              <Section
                title="RULE SETS"
                count={proxyGroups.ruleSets.length}
                open={secOpen.ruleSets}
                onToggle={() => toggleSec("ruleSets")}
                actions={
                  <>
                    <button
                      type="button"
                      class="sec-pill local"
                      title="New local rule list"
                      onClick={() => openNewFile({ dir: "rule-sets/", preset: "rule-local" })}
                    >
                      +L
                    </button>
                    <button
                      type="button"
                      class="sec-pill"
                      title="New remote rule set"
                      onClick={() => openNewFile({ dir: "rule-sets/", preset: "rule-remote" })}
                    >
                      +R
                    </button>
                  </>
                }
              >
                <ul class="sec-list">
                  {proxyGroups.ruleSets.map((f) => (
                    <FileRow
                      key={f.path}
                      file={f}
                      label={f.path.replace(/^(rule-sets|lists)\//, "")}
                      current={path}
                      isDirty={dirtyPaths.has(f.path)}
                      tag={ruleSetKind(f.path, f.content)}
                      renaming={renaming?.path === f.path}
                      renameBusy={renameBusy}
                      open={open}
                      onRename={openRename}
                      onCommitRename={commitRename}
                      onCancelRename={() => setRenaming(null)}
                      onDelete={deleteFile}
                    />
                  ))}
                  {proxyGroups.ruleSets.length === 0 && <li class="sec-empty">No rule sets yet</li>}
                </ul>
              </Section>

              <Section
                title="TEMPLATES"
                count={proxyGroups.templates.length}
                open={secOpen.templates}
                onToggle={() => toggleSec("templates")}
                actions={
                  <button
                    type="button"
                    class="sec-pill"
                    title="New template or config file"
                    onClick={() => openNewFile({ dir: "base/", preset: "custom" })}
                  >
                    +
                  </button>
                }
              >
                <ul class="sec-list">
                  {proxyGroups.templates.map((f) => (
                    <FileRow
                      key={f.path}
                      file={f}
                      label={f.path}
                      current={path}
                      isDirty={dirtyPaths.has(f.path)}
                      renaming={renaming?.path === f.path}
                      renameBusy={renameBusy}
                      open={open}
                      onRename={openRename}
                      onCommitRename={commitRename}
                      onCancelRename={() => setRenaming(null)}
                      onDelete={deleteFile}
                    />
                  ))}
                  {proxyGroups.templates.length === 0 && <li class="sec-empty">No base templates</li>}
                </ul>
              </Section>
            </>
          ) : (
            <Section
              title="FILES"
              count={files.length}
              open={true}
              onToggle={() => {}}
              actions={
                <button
                  type="button"
                  class="sec-pill"
                  title={`New file in ${space ?? "space"}`}
                  onClick={() => openNewFile({ dir: "", preset: "custom" })}
                >
                  + File
                </button>
              }
            >
              <Tree
                nodes={tree}
                current={path}
                open={open}
                dirty={dirtyPaths}
                stored={stored}
                renamingPath={renaming?.path}
                renameBusy={renameBusy}
                onNewIn={(dir) => openNewFile({ dir, preset: "custom" })}
                onRename={openRename}
                onCommitRename={commitRename}
                onCancelRename={() => setRenaming(null)}
                onDelete={deleteFile}
              />
              {space === "dotfiles" && (
                <p class="hint side-hint">chezmoi source names (dot_zshrc, private_dot_ssh/config.tmpl). Machines apply them with machine/cfg.</p>
              )}
            </Section>
          )}
        </div>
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
        {view === "nodes" ? (
          <Nodes />
        ) : view === "subscriptions" ? (
          <Subscriptions />
        ) : view === "dotfiles" ? (
          <Dotfiles me={me} />
        ) : file ? (
          <Editor path={file.path} content={text} docKey={docKey} onChange={edit} />
        ) : (
          <p class="empty">Choose a file.</p>
        )}
      </main>

      <footer class="status">
        {view === "nodes"
          ? "D1 encrypted (AES-256-GCM) · live on save"
          : view === "subscriptions"
            ? "rendered live from D1 on every client refresh"
            : view === "dotfiles"
              ? "per-system layered dotfiles (common + system) · silent background sync"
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
          saved={(version) => {
            setSheet(undefined);
            setStored((m) => new Map(m).set(file.path, { ...file, content: text, version, updated_at: new Date().toISOString(), updated_by: me ?? "" }));
            setDrafts((d) => {
              const n = new Map(d);
              n.delete(file.path);
              return n;
            });
            setNote(`Saved v${version} (live)`);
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
      {newFileModal !== null && space && (
        <NewFileSheet
          space={space}
          initialDir={newFileModal.dir}
          lockedPreset={newFileModal.preset}
          existing={stored}
          close={() => setNewFileModal(null)}
          created={async (p, version) => {
            setNewFileModal(null);
            setNote(`Created ${p} (v${version})`);
            await reload(p);
            setPath(p);
            setView("files");
            setDrawer(false);
            localStorage.setItem(LAST, JSON.stringify({ space, path: p }));
          }}
        />
      )}
    </div>
  );
}
