import { useEffect, useMemo, useState } from "preact/hooks";
import { api, dotfilesApi, type DotfilesTokenView, type StoredFile } from "./api.js";
import { Editor } from "./editor.js";
import { InlineRenameInput } from "./inline-rename.js";
import { HistorySheet, SaveSheet } from "./sheets.js";

const BUILTIN_SYSTEMS = ["macos", "linux", "windows"] as const;
const SYSTEM_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const TEMPLATES: { id: string; label: string; path: string; content: string }[] = [
  { id: "zshrc", label: ".zshrc", path: ".zshrc", content: "# Zsh configuration\nexport EDITOR=vim\nalias ll='ls -la'\n" },
  { id: "bashrc", label: ".bashrc", path: ".bashrc", content: "# Bash configuration\nexport EDITOR=vim\nalias ll='ls -la'\n" },
  {
    id: "gitconfig",
    label: ".gitconfig",
    path: ".gitconfig",
    content: "[init]\n\tdefaultBranch = main\n[pull]\n\trebase = true\n",
  },
  { id: "vimrc", label: ".vimrc", path: ".vimrc", content: "set number\nset expandtab\nset shiftwidth=2\n" },
  {
    id: "ps1",
    label: "PowerShell Profile",
    path: "Documents/PowerShell/Microsoft.PowerShell_profile.ps1",
    content: "# PowerShell profile\nSet-Alias ll Get-ChildItem\n",
  },
  { id: "custom", label: "Custom path…", path: "", content: "" },
];

function stripLayer(path: string, layer: string): string {
  const prefix = `${layer}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

export function Dotfiles({ me }: { me?: string }) {
  const [files, setFiles] = useState<Map<string, StoredFile>>(new Map());
  const [tokens, setTokens] = useState<DotfilesTokenView[]>([]);
  const [customSystems, setCustomSystems] = useState<string[]>([]);
  const [layer, setLayer] = useState<string>("common");
  const [tab, setTab] = useState<"files" | "sync">("files");
  const [selected, setSelected] = useState<string>();
  const [drafts, setDrafts] = useState<Map<string, string>>(new Map());
  const [docKey, setDocKey] = useState("");
  const [sheet, setSheet] = useState<"save" | "history">();
  const [renaming, setRenaming] = useState<StoredFile | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [tpl, setTpl] = useState("zshrc");
  const [newRelPath, setNewRelPath] = useState(".zshrc");
  const [addingSys, setAddingSys] = useState(false);
  const [newSys, setNewSys] = useState("");
  const [tokName, setTokName] = useState("");
  const [tokSys, setTokSys] = useState("macos");
  const [copied, setCopied] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();

  const reload = async (keepPath?: string) => {
    setBusy(true);
    try {
      const [fr, tr] = await Promise.all([api.files("dotfiles"), dotfilesApi.tokens()]);
      const map = new Map(fr.files.map((f) => [f.path, f]));
      setFiles(map);
      setTokens(tr.tokens);
      const discovered = new Set<string>(tr.systems);
      for (const f of fr.files) {
        const i = f.path.indexOf("/");
        if (i > 0) {
          const top = f.path.slice(0, i);
          if (top !== "common" && SYSTEM_RE.test(top)) discovered.add(top);
        }
      }
      setCustomSystems([...discovered].filter((s) => !(BUILTIN_SYSTEMS as readonly string[]).includes(s)).sort());
      if (keepPath && map.has(keepPath)) {
        setSelected(keepPath);
        setDocKey(`${keepPath}@${map.get(keepPath)!.version}@${Date.now()}`);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    reload();
  }, []);

  const allSystems = useMemo(() => [...BUILTIN_SYSTEMS, ...customSystems], [customSystems]);
  const allLayers = useMemo(() => ["common", ...allSystems], [allSystems]);

  const layerFiles = useMemo(() => {
    const prefix = `${layer}/`;
    return [...files.values()]
      .filter((f) => f.path.startsWith(prefix))
      .sort((a, b) => a.path.localeCompare(b.path));
  }, [files, layer]);

  // Inherited files from common/ that are NOT overridden by the active concrete system.
  const inheritedFiles = useMemo(() => {
    if (layer === "common") return [];
    const ownRels = new Set(layerFiles.map((f) => stripLayer(f.path, layer)));
    return [...files.values()]
      .filter((f) => f.path.startsWith("common/") && !ownRels.has(stripLayer(f.path, "common")))
      .sort((a, b) => a.path.localeCompare(b.path));
  }, [files, layer, layerFiles]);

  // Any legacy/unlayered files at the root of the dotfiles space (e.g. old chezmoi files)
  // that do not belong to common/ or any system layer. Kept visible, editable, and 1-click movable.
  const unlayeredFiles = useMemo(() => {
    const known = new Set(allLayers);
    return [...files.values()]
      .filter((f) => {
        const slash = f.path.indexOf("/");
        return slash <= 0 || !known.has(f.path.slice(0, slash));
      })
      .sort((a, b) => a.path.localeCompare(b.path));
  }, [files, allLayers]);

  const file = selected ? files.get(selected) : undefined;
  const text = selected ? (drafts.get(selected) ?? file?.content ?? "") : "";
  const dirty = !!file && drafts.has(file.path) && drafts.get(file.path) !== file.content;

  const openFile = (p: string) => {
    const f = files.get(p);
    if (!f) return;
    setError(undefined);
    setSelected(p);
    setDocKey(`${p}@${f.version}@${Date.now()}`);
  };

  const switchLayer = (next: string) => {
    setLayer(next);
    setError(undefined);
    const prefix = `${next}/`;
    if (selected && !selected.startsWith(prefix)) {
      const first = [...files.values()].filter((f) => f.path.startsWith(prefix)).sort((a, b) => a.path.localeCompare(b.path))[0];
      if (first) openFile(first.path);
      else setSelected(undefined);
    }
  };

  const createFile = async (e: Event) => {
    e.preventDefault();
    const rel = newRelPath.trim().replace(/^\/+/, "");
    if (!rel || rel.includes("..") || rel.includes("\\")) return setError("Enter a valid relative path (e.g. .zshrc or .config/starship.toml)");
    const full = `${layer}/${rel}`;
    if (files.has(full)) return setError(`${full} already exists`);
    const preset = TEMPLATES.find((t) => t.id === tpl);
    const initial = preset && preset.id !== "custom" ? preset.content : "";
    try {
      await api.save("dotfiles", full, initial, 0);
      setCreating(false);
      setNote(`Created ${full}`);
      await reload(full);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const overrideInherited = async (commonFile: StoredFile) => {
    if (layer === "common") return;
    const rel = stripLayer(commonFile.path, "common");
    const target = `${layer}/${rel}`;
    try {
      await api.save("dotfiles", target, commonFile.content, 0);
      setNote(`Created ${layer} override: ${rel}`);
      await reload(target);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const deleteFile = async (target: StoredFile) => {
    if (!confirm(`Delete ${target.path}? Machines syncing this system will remove it on next sync.`)) return;
    try {
      await api.remove("dotfiles", target.path, target.version);
      setNote(`Deleted ${target.path}`);
      setDrafts((d) => {
        const n = new Map(d);
        n.delete(target.path);
        return n;
      });
      if (target.path === selected) setSelected(undefined);
      await reload(target.path === selected ? undefined : selected);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const moveUnlayeredToCommon = async (f: StoredFile) => {
    const target = `common/${f.path.replace(/^\/+/, "")}`;
    if (files.has(target)) return setError(`${target} already exists`);
    try {
      await api.rename("dotfiles", f.path, target, f.version);
      setLayer("common");
      setNote(`Moved ${f.path} → ${target}`);
      await reload(target);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const addCustomSystem = (e: Event) => {
    e.preventDefault();
    const s = newSys.trim().toLowerCase();
    if (!SYSTEM_RE.test(s) || s === "common") return setError("System name must be lowercase letters, digits, or hyphens (not 'common').");
    if (!allSystems.includes(s)) setCustomSystems((prev) => [...prev, s].sort());
    setAddingSys(false);
    setNewSys("");
    switchLayer(s);
    setTokSys(s);
  };

  const createToken = async (e: Event) => {
    e.preventDefault();
    const name = tokName.trim();
    if (!name) return setError("Enter a machine/token name (e.g. macbook-pro).");
    try {
      await dotfilesApi.createToken(name, tokSys);
      setTokName("");
      setNote(`Created sync token "${name}" for ${tokSys}`);
      await reload(selected);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const commitRename = async (f: StoredFile, prefix: string, nextRel: string) => {
    const to = prefix && !nextRel.startsWith(prefix) ? `${prefix}${nextRel}` : nextRel;
    if (!to || to === f.path) return setRenaming(null);
    if (files.has(to)) {
      setError(`${to} already exists`);
      return setRenaming(null);
    }
    setRenameBusy(true);
    setError(undefined);
    try {
      await api.rename("dotfiles", f.path, to, f.version);
      const wasSelected = f.path === selected;
      setRenaming(null);
      setDrafts((d) => {
        if (!d.has(f.path)) return d;
        const n = new Map(d);
        n.set(to, n.get(f.path)!);
        n.delete(f.path);
        return n;
      });
      setNote(`Renamed ${f.path} → ${to}`);
      await reload(wasSelected ? to : selected);
    } catch (err) {
      setError((err as Error).message);
      setRenaming(null);
    } finally {
      setRenameBusy(false);
    }
  };

  const rotateToken = async (name: string) => {
    if (!confirm(`Rotate token "${name}"? Existing machines using it must re-run the install command.`)) return;
    try {
      await dotfilesApi.rotateToken(name);
      setNote(`Rotated token "${name}"`);
      await reload(selected);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const removeToken = async (name: string) => {
    if (!confirm(`Revoke sync token "${name}"?`)) return;
    try {
      await dotfilesApi.removeToken(name);
      setNote(`Revoked token "${name}"`);
      await reload(selected);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const copy = async (id: string, val: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopied(id);
      setTimeout(() => setCopied((c) => (c === id ? undefined : c)), 1500);
    } catch {
      setError("Clipboard copy failed");
    }
  };

  return (
    <div class="df-wrap">
      <div class="df-bar">
        <div class="df-systems" role="tablist" aria-label="Dotfiles systems">
          {allLayers.map((l) => (
            <button
              key={l}
              type="button"
              class={layer === l ? "df-pill on" : "df-pill"}
              onClick={() => switchLayer(l)}
            >
              {l}
            </button>
          ))}
          {addingSys ? (
            <form class="df-add-sys" onSubmit={addCustomSystem}>
              <input
                type="text"
                placeholder="e.g. wsl"
                value={newSys}
                onInput={(e) => setNewSys((e.target as HTMLInputElement).value)}
                autoFocus
              />
              <button type="submit" class="bar-btn primary">Add</button>
              <button type="button" class="bar-btn" onClick={() => setAddingSys(false)}>×</button>
            </form>
          ) : (
            <button type="button" class="df-pill add" title="Add custom system profile" onClick={() => setAddingSys(true)}>
              + System
            </button>
          )}
        </div>
        <div class="df-mode">
          <button type="button" class={tab === "files" ? "bar-btn primary" : "bar-btn"} onClick={() => setTab("files")}>
            Files
          </button>
          <button type="button" class={tab === "sync" ? "bar-btn primary" : "bar-btn"} onClick={() => setTab("sync")}>
            Sync ({tokens.length})
          </button>
        </div>
      </div>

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

      {tab === "files" ? (
        <div class="df-body">
          <aside class="df-side">
            <div class="df-side-hd">
              <span>{layer === "common" ? "COMMON (ALL SYSTEMS)" : `${layer.toUpperCase()} FILES`}</span>
              <button
                type="button"
                class="sec-pill"
                onClick={() => {
                  setCreating(true);
                  setTpl(layer === "windows" ? "ps1" : "zshrc");
                  setNewRelPath(layer === "windows" ? "Documents/PowerShell/Microsoft.PowerShell_profile.ps1" : ".zshrc");
                }}
              >
                + New
              </button>
            </div>

            {creating && (
              <form class="df-new-form" onSubmit={createFile}>
                <select
                  value={tpl}
                  onChange={(e) => {
                    const id = (e.target as HTMLSelectElement).value;
                    setTpl(id);
                    const found = TEMPLATES.find((t) => t.id === id);
                    if (found && found.path) setNewRelPath(found.path);
                  }}
                >
                  {TEMPLATES.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  placeholder="Relative to $HOME, e.g. .zshrc"
                  value={newRelPath}
                  onInput={(e) => setNewRelPath((e.target as HTMLInputElement).value)}
                />
                <div class="df-new-acts">
                  <button type="submit" class="bar-btn primary">Create</button>
                  <button type="button" class="bar-btn" onClick={() => setCreating(false)}>Cancel</button>
                </div>
              </form>
            )}

            <ul class="sec-list">
              {layerFiles.map((f) => {
                const rel = stripLayer(f.path, layer);
                const isDirty = drafts.has(f.path) && drafts.get(f.path) !== f.content;
                const overridesCommon = layer !== "common" && files.has(`common/${rel}`);
                return (
                  <li key={f.path} class={f.path === selected ? "tree-item current" : "tree-item"}>
                    {renaming?.path === f.path ? (
                      <InlineRenameInput
                        initial={rel}
                        busy={renameBusy}
                        onCommit={(next) => commitRename(f, `${layer}/`, next)}
                        onCancel={() => setRenaming(null)}
                      />
                    ) : (
                      <>
                        <button type="button" class={f.path === selected ? "file current" : "file"} onClick={() => openFile(f.path)} title={f.path}>
                          <span class="file-label">{rel}</span>
                          {overridesCommon && <span class="tag local" title="Overrides common/">override</span>}
                          {isDirty && <span class="dirty-dot">●</span>}
                        </button>
                        <span class="tree-actions">
                          <button type="button" class="tree-act" title="Rename" onClick={() => setRenaming(f)}>✎</button>
                          <button type="button" class="tree-act danger" title="Delete" onClick={() => deleteFile(f)}>🗑</button>
                        </span>
                      </>
                    )}
                  </li>
                );
              })}
              {layerFiles.length === 0 && (
                <li class="sec-empty">No files in {layer}/ yet. Click + New to add one.</li>
              )}
            </ul>

            {layer !== "common" && (
              <>
                <div class="df-side-hd df-inherited-hd">
                  <span>INHERITED FROM COMMON ({inheritedFiles.length})</span>
                </div>
                <ul class="sec-list">
                  {inheritedFiles.map((cf) => {
                    const rel = stripLayer(cf.path, "common");
                    return (
                      <li key={cf.path} class="tree-item df-inherited">
                        <button
                          type="button"
                          class="file"
                          onClick={() => {
                            setLayer("common");
                            openFile(cf.path);
                          }}
                          title={`Inherited from ${cf.path} (click to edit in common)`}
                        >
                          <span class="file-label">{rel}</span>
                          <span class="tag remote">common</span>
                        </button>
                        <span class="tree-actions">
                          <button
                            type="button"
                            class="tree-act"
                            title={`Create ${layer}/${rel} override`}
                            onClick={() => overrideInherited(cf)}
                          >
                            ⧉
                          </button>
                        </span>
                      </li>
                    );
                  })}
                  {inheritedFiles.length === 0 && <li class="sec-empty">None</li>}
                </ul>
              </>
            )}

            {unlayeredFiles.length > 0 && (
              <>
                <div class="df-side-hd df-inherited-hd" title="Files outside common/ or system folders are not synced until moved into a layer">
                  <span>UNLAYERED / LEGACY ({unlayeredFiles.length})</span>
                </div>
                <ul class="sec-list">
                  {unlayeredFiles.map((uf) => {
                    const isDirty = drafts.has(uf.path) && drafts.get(uf.path) !== uf.content;
                    return (
                      <li key={uf.path} class={uf.path === selected ? "tree-item current" : "tree-item"}>
                        {renaming?.path === uf.path ? (
                          <InlineRenameInput
                            initial={uf.path}
                            busy={renameBusy}
                            onCommit={(next) => commitRename(uf, "", next)}
                            onCancel={() => setRenaming(null)}
                          />
                        ) : (
                          <>
                            <button type="button" class={uf.path === selected ? "file current" : "file"} onClick={() => openFile(uf.path)} title={uf.path}>
                              <span class="file-label">{uf.path}</span>
                              {isDirty && <span class="dirty-dot">●</span>}
                            </button>
                            <span class="tree-actions">
                              <button type="button" class="tree-act" title="Move to common/" onClick={() => moveUnlayeredToCommon(uf)}>→</button>
                              <button type="button" class="tree-act" title="Rename" onClick={() => setRenaming(uf)}>✎</button>
                              <button type="button" class="tree-act danger" title="Delete" onClick={() => deleteFile(uf)}>🗑</button>
                            </span>
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </aside>

          <section class="df-editor">
            {file ? (
              <>
                <div class="df-ed-bar">
                  <span class="edtab-name">{file.path}</span>
                  {dirty && <span class="dirty-dot" title="Unsaved changes">●</span>}
                  <span class="bar-spacer" />
                  <button type="button" class="bar-btn" onClick={() => setSheet("history")}>History</button>
                  <button type="button" class="bar-btn primary" disabled={!dirty} onClick={() => setSheet("save")}>Save</button>
                </div>
                <div class="df-ed-pane">
                  <Editor
                    path={file.path}
                    content={text}
                    docKey={docKey}
                    onChange={(v) => setDrafts((d) => new Map(d).set(file.path, v))}
                  />
                </div>
              </>
            ) : (
              <div class="df-empty">
                <p>Select a dotfile on the left, or click <strong>+ New</strong> to create one in <code>{layer}/</code>.</p>
                <p class="hint">
                  Files in <code>common/</code> sync to every machine; files in <code>macos/</code>, <code>linux/</code>, or <code>windows/</code> extend or override them.
                </p>
              </div>
            )}
          </section>
        </div>
      ) : (
        <div class="df-sync">
          <form class="df-tok-form" onSubmit={createToken}>
            <input
              type="text"
              placeholder="Machine name (e.g. macbook-pro, devbox-win)"
              value={tokName}
              onInput={(e) => setTokName((e.target as HTMLInputElement).value)}
            />
            <select value={tokSys} onChange={(e) => setTokSys((e.target as HTMLSelectElement).value)}>
              {allSystems.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <button type="submit" class="bar-btn primary" disabled={busy}>
              + Create Sync Token
            </button>
          </form>

          <p class="hint">
            Run the one-line command once on each machine. It backs up existing files to <code>~/.dotfiles-backup/</code>, applies <code>common/ + &lt;system&gt;/</code>, and installs a silent background job (launchd / systemd / Windows Task Scheduler) that polls with ETag every 5 minutes.
          </p>

          <div class="df-tok-list">
            {tokens.map((t) => {
              const isWin = t.system === "windows";
              const primaryCmd = isWin ? t.installPs1 : t.installSh;
              const altCmd = isWin ? t.installSh : t.installPs1;
              return (
                <article key={t.name} class="df-tok-card">
                  <header class="df-tok-hd">
                    <strong>{t.name}</strong>
                    <span class="tag local">{t.system}</span>
                    <span class="bar-spacer" />
                    <button type="button" class="bar-btn" onClick={() => rotateToken(t.name)}>Rotate</button>
                    <button type="button" class="bar-btn danger" onClick={() => removeToken(t.name)}>Revoke</button>
                  </header>
                  <div class="df-cmd-row">
                    <code>{primaryCmd}</code>
                    <button type="button" class="bar-btn primary" onClick={() => copy(`${t.name}:p`, primaryCmd)}>
                      {copied === `${t.name}:p` ? "Copied ✓" : "Copy"}
                    </button>
                  </div>
                  <details class="df-alt">
                    <summary>{isWin ? "POSIX / WSL command" : "Windows PowerShell command"}</summary>
                    <div class="df-cmd-row">
                      <code>{altCmd}</code>
                      <button type="button" class="bar-btn" onClick={() => copy(`${t.name}:a`, altCmd)}>
                        {copied === `${t.name}:a` ? "Copied ✓" : "Copy"}
                      </button>
                    </div>
                  </details>
                </article>
              );
            })}
            {tokens.length === 0 && <p class="empty">No sync tokens yet. Create one above to connect a machine.</p>}
          </div>
        </div>
      )}

      {sheet === "save" && file && (
        <SaveSheet
          space="dotfiles"
          file={file}
          text={text}
          close={() => setSheet(undefined)}
          saved={(version) => {
            setSheet(undefined);
            setFiles((m) => new Map(m).set(file.path, { ...file, content: text, version, updated_at: new Date().toISOString(), updated_by: me ?? "" }));
            setDrafts((d) => {
              const n = new Map(d);
              n.delete(file.path);
              return n;
            });
            setNote(`Saved ${file.path} (v${version}) — machines will pick it up on next sync.`);
          }}
        />
      )}

      {sheet === "history" && file && (
        <HistorySheet
          space="dotfiles"
          path={file.path}
          current={text}
          close={() => setSheet(undefined)}
          load={(content) => {
            setSheet(undefined);
            setDrafts((d) => new Map(d).set(file.path, content));
            setDocKey(`${file.path}@restore@${Date.now()}`);
          }}
        />
      )}
    </div>
  );
}
