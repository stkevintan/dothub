import { useEffect, useState } from "preact/hooks";
import { ApiError, api, type StoredFile, type Version } from "./api.js";
import { Diff } from "./editor.js";

const when = (iso: string) => new Date(iso).toLocaleString();

/** Review the change, then save. Format errors (422) and conflicts (409) are shown here. */
export function SaveSheet({
  space,
  file,
  text,
  close,
  saved,
}: {
  space: string;
  file: StoredFile;
  text: string;
  close: () => void;
  saved: (version: number) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const r = await api.save(space, file.path, text, file.version);
      saved(r.version);
    } catch (e) {
      const err = e as ApiError;
      setError(err.status === 409 ? `${err.message}. Your edit is kept in the editor; reload the file to see the newer version.` : err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="sheet-backdrop" onClick={close}>
      <div class="sheet wide" onClick={(e) => e.stopPropagation()}>
        <h2>Save {file.path}</h2>
        <Diff path={file.path} original={file.content} modified={text} />
        {error && <p class="error-text">{error}</p>}
        <div class="actions">
          <button type="button" onClick={close}>Cancel</button>
          <button type="button" class="primary" disabled={busy} onClick={save}>
            {busy ? "Saving…" : `Save as version ${file.version + 1}`}
          </button>
        </div>
        <p class="hint">Syntax checked on save; proxy subscriptions update immediately. Use Check to verify with real sing-box and mihomo.</p>
      </div>
    </div>
  );
}

/** Versions of a file; pick one to compare with the editor and load it back. */
export function HistorySheet({
  space,
  path,
  current,
  close,
  load,
}: {
  space: string;
  path: string;
  current: string;
  close: () => void;
  load: (content: string, version: number) => void;
}) {
  const [versions, setVersions] = useState<Version[]>();
  const [picked, setPicked] = useState<{ version: number; content: string }>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    api.history(space, path).then((r) => setVersions(r.versions), (e) => setError((e as Error).message));
  }, [space, path]);
  const pick = (v: Version) =>
    api.version(space, path, v.version).then((r) => setPicked({ version: v.version, content: r.content }), (e) => setError((e as Error).message));

  return (
    <div class="sheet-backdrop" onClick={close}>
      <div class="sheet wide" onClick={(e) => e.stopPropagation()}>
        <h2>History of {path}</h2>
        {error && <p class="error-text">{error}</p>}
        {picked ? (
          <>
            <p class="hint">Version {picked.version} compared with the editor (green = in the editor, red = in version {picked.version}).</p>
            <Diff path={path} original={picked.content} modified={current} />
            <div class="actions">
              <button type="button" onClick={() => setPicked(undefined)}>Back</button>
              <button type="button" class="primary" onClick={() => load(picked.content, picked.version)}>
                Load version {picked.version} into the editor
              </button>
            </div>
          </>
        ) : !versions ? (
          <p class="hint">Loading…</p>
        ) : (
          <ul class="rows">
            {versions.map((v) => (
              <li key={v.version} class="row">
                <div class="grow">
                  <strong>v{v.version}</strong> {v.deleted ? "· deleted" : ""}
                  <div class="hint">
                    {when(v.updated_at)} · {v.updated_by}
                  </div>
                </div>
                {!v.deleted && <button onClick={() => pick(v)}>View</button>}
              </li>
            ))}
          </ul>
        )}
        {!picked && (
          <div class="actions">
            <button type="button" onClick={close}>Close</button>
          </div>
        )}
      </div>
    </div>
  );
}

export type FilePresetId = "rule-local" | "rule-remote" | "routing" | "custom";

interface FilePreset {
  id: FilePresetId;
  label: string;
  title: string;
  desc: string;
  dir?: string;
  ext?: string;
  placeholder: string;
  template: string;
}

const RULE_LOCAL_TEMPLATE = `# Local rule list: referenced by name in rules/*.yaml (e.g. rule_set: [my-list]).
# Supports structured YAML below, or paste Clash (payload: / DOMAIN-SUFFIX,...) directly.
type: local
domain_suffix:
  - example.com
# domain: [api.example.com]
# domain_keyword: [example]
# domain_regex: ["^ads\\\\."]
# ip_cidr: [203.0.113.0/24]
# process_name: [curl]
`;

const RULE_LOCAL_JSON_TEMPLATE = `{
  "version": 3,
  "rules": [
    {
      "domain_suffix": [
        "example.com"
      ]
    }
  ]
}
`;

const RULE_REMOTE_TEMPLATE = `# Remote rule set: provide mihomo, singbox, or both.
# Single-source text/yaml Clash or .json sing-box URLs are auto-converted for the other client.
type: remote
behavior: domain # domain | ipcidr | classical
mihomo: https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt
# singbox: https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs
`;

const ROUTING_TEMPLATE = `groups:
  - name: Proxy
    type: select
    members: [Auto, DIRECT]
    include: ".*"

  - name: Auto
    type: url-test
    include: ".*"
    interval: 300

rules:
  - { rule_set: [private], target: DIRECT }
  - { rule_set: [ads], target: REJECT }
  - { rule_set: [geosite-cn], target: DIRECT }
  - { rule_set: [geoip-cn], target: DIRECT }

final: Proxy
`;

function presetsFor(space: string): FilePreset[] {
  if (space === "proxy") {
    return [
      { id: "rule-local", label: "rule-local", title: "New local rule list", desc: "YAML / Clash rules (.yaml) or sing-box source (.json) → rule-sets/<name>.{yaml,json}", dir: "rule-sets/", ext: ".yaml", placeholder: "my-work", template: RULE_LOCAL_TEMPLATE },
      { id: "rule-remote", label: "rule-remote", title: "New remote rule set", desc: "Upstream Clash and/or sing-box URL (auto-converted when single-source) → rule-sets/<name>.yaml", dir: "rule-sets/", ext: ".yaml", placeholder: "proxy", template: RULE_REMOTE_TEMPLATE },
      { id: "routing", label: "routing", title: "New routing profile", desc: "Proxy groups, rules and final action → rules/<name>.yaml", dir: "rules/", ext: ".yaml", placeholder: "global", template: ROUTING_TEMPLATE },
      { id: "custom", label: "custom", title: "New template or config file", desc: "Base client template or custom file (e.g. base/custom.yaml)", placeholder: "base/custom.yaml", template: "" },
    ];
  }
  return [{ id: "custom", label: "custom", title: `New file in ${space}`, desc: "Relative file path in this space", placeholder: "dot_zshrc", template: "" }];
}

function defaultPresetFor(space: string, initialDir?: string, lockedPreset?: FilePresetId): FilePresetId {
  if (lockedPreset) return lockedPreset;
  if (space === "proxy") {
    if (initialDir === "rule-sets/") return "rule-local";
    if (initialDir === "rules/") return "routing";
    if (initialDir) return "custom";
    return "rule-local";
  }
  return "custom";
}

/** Create a new file; when lockedPreset is set, opens a focused single-purpose form for that section. */
export function NewFileSheet({
  space,
  initialDir,
  lockedPreset,
  existing,
  close,
  created,
}: {
  space: string;
  initialDir?: string;
  lockedPreset?: FilePresetId;
  existing: Map<string, StoredFile>;
  close: () => void;
  created: (path: string, version: number) => void;
}) {
  const presets = presetsFor(space);
  const [presetId, setPresetId] = useState<FilePresetId>(() => defaultPresetFor(space, initialDir, lockedPreset));
  const preset = presets.find((p) => p.id === presetId) ?? presets[0]!;
  const [name, setName] = useState(() => (preset.id === "custom" && initialDir ? initialDir : ""));
  const [localExt, setLocalExt] = useState<".yaml" | ".json">(".yaml");
  const [copyFrom, setCopyFrom] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const routingFiles = [...existing.keys()].filter((p) => p.startsWith("rules/") && p.endsWith(".yaml")).sort();

  const effectiveExt = preset.id === "rule-local" ? localExt : preset.ext;
  const fullPath = (() => {
    const raw = name.trim().replace(/^\/+/, "");
    if (!raw || raw.endsWith("/")) return "";
    if (!preset.dir) return raw;
    const base0 = raw.startsWith(preset.dir) ? raw.slice(preset.dir.length) : raw;
    const stripped =
      preset.id === "rule-local"
        ? base0.replace(/\.(yaml|json)$/, "")
        : effectiveExt && base0.endsWith(effectiveExt)
          ? base0.slice(0, -effectiveExt.length)
          : base0;
    return stripped ? `${preset.dir}${stripped}${effectiveExt ?? ""}` : "";
  })();

  const onNameInput = (val: string) => {
    setName(val);
    if (preset.id === "rule-local") {
      const trimmed = val.trim();
      if (trimmed.endsWith(".json")) setLocalExt(".json");
      else if (trimmed.endsWith(".yaml")) setLocalExt(".yaml");
    }
  };

  const pickPreset = (id: FilePresetId) => {
    setPresetId(id);
    setError(undefined);
    if (id === "custom" && initialDir && !name) setName(initialDir);
    if (id !== "custom" && name === initialDir) setName("");
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    if (!fullPath) return setError("Enter a file name");
    if (existing.has(fullPath)) return setError(`${fullPath} already exists`);
    if (preset.dir === "rule-sets/") {
      const alt = fullPath.endsWith(".json") ? fullPath.replace(/\.json$/, ".yaml") : fullPath.replace(/\.yaml$/, ".json");
      if (existing.has(alt)) return setError(`Rule set already exists as ${alt}`);
    }
    const content =
      preset.id === "routing" && copyFrom && existing.has(copyFrom)
        ? existing.get(copyFrom)!.content
        : preset.id === "rule-local" && localExt === ".json"
          ? RULE_LOCAL_JSON_TEMPLATE
          : preset.template;
    setBusy(true);
    setError(undefined);
    try {
      const r = await api.save(space, fullPath, content, 0);
      created(fullPath, r.version);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="sheet-backdrop" onClick={close}>
      <form class="sheet" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>{lockedPreset || presets.length === 1 ? preset.title : `New file in ${space}`}</h2>
        {(lockedPreset || presets.length === 1) && <p class="hint">{preset.desc}</p>}
        {!lockedPreset && presets.length > 1 && (
          <div class="preset-grid" role="radiogroup" aria-label="File type">
            {presets.map((p) => (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={preset.id === p.id}
                class={preset.id === p.id ? "preset on" : "preset"}
                onClick={() => pickPreset(p.id)}
              >
                <strong>{p.label}</strong>
                <span class="hint">{p.desc}</span>
              </button>
            ))}
          </div>
        )}
        <label>
          {preset.dir ? "Name" : "Path"}
          <input
            autoFocus
            value={name}
            placeholder={preset.placeholder}
            onInput={(e) => onNameInput((e.target as HTMLInputElement).value)}
          />
        </label>
        {preset.id === "rule-local" && (
          <label>
            Format
            <select value={localExt} onChange={(e) => setLocalExt((e.target as HTMLSelectElement).value as ".yaml" | ".json")}>
              <option value=".yaml">YAML / Clash (.yaml)</option>
              <option value=".json">sing-box source (.json)</option>
            </select>
          </label>
        )}
        {preset.id === "routing" && routingFiles.length > 0 && (
          <label>
            Start from
            <select value={copyFrom} onChange={(e) => setCopyFrom((e.target as HTMLSelectElement).value)}>
              <option value="">Default template</option>
              {routingFiles.map((p) => (
                <option key={p} value={p}>
                  Copy of {p}
                </option>
              ))}
            </select>
          </label>
        )}
        {fullPath && (
          <p class="hint">
            Path: <code>{fullPath}</code>
          </p>
        )}
        {error && <p class="error-text">{error}</p>}
        <div class="actions">
          <button type="button" onClick={close}>Cancel</button>
          <button type="submit" class="primary" disabled={busy || !fullPath}>
            {busy ? "Creating…" : "Create"}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Rename a file (validates the whole space before committing). */
export function RenameSheet({
  space,
  file,
  existing,
  close,
  renamed,
}: {
  space: string;
  file: StoredFile;
  existing: Map<string, StoredFile>;
  close: () => void;
  renamed: (from: string, to: string, version: number) => void;
}) {
  const [to, setTo] = useState(file.path);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const target = to.trim().replace(/^\/+/, "");

  const submit = async (e: Event) => {
    e.preventDefault();
    if (!target || target === file.path) return close();
    if (existing.has(target)) return setError(`${target} already exists`);
    setBusy(true);
    setError(undefined);
    try {
      const r = await api.rename(space, file.path, target, file.version);
      renamed(file.path, target, r.version);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="sheet-backdrop" onClick={close}>
      <form class="sheet" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>Rename file</h2>
        <p class="hint">
          From: <code>{file.path}</code>
        </p>
        <label>
          New path
          <input autoFocus value={to} onInput={(e) => setTo((e.target as HTMLInputElement).value)} />
        </label>
        {error && <p class="error-text">{error}</p>}
        <div class="actions">
          <button type="button" onClick={close}>Cancel</button>
          <button type="submit" class="primary" disabled={busy || !target || target === file.path}>
            {busy ? "Renaming…" : "Rename"}
          </button>
        </div>
      </form>
    </div>
  );
}
