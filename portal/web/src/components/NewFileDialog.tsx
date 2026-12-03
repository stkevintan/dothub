import { useMemo, useState } from "react";
import { api, type StoredFile } from "../api.js";
import { serializeRemoteRuleSetConfig, type RemoteBehavior, type RemoteFormat } from "../remote-preview.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Input } from "./ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

export type FilePresetId = "rule-local" | "rule-remote" | "routing" | "custom";
type LocalFormat = "yaml" | "json";
type Behavior = RemoteBehavior;

const LOCAL_YAML_TPL = `type: local
domain_suffix:
  - example.com
# domain:
#   - exact.example.com
# domain_keyword:
#   - example
# ip_cidr:
#   - 10.0.0.0/8
`;

const LOCAL_JSON_TPL = `{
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

const ROUTING_TPL = `final: Proxy

rules:
  - { rule_set: [private, cn-direct], target: DIRECT }
  - { rule_set: [gfw], target: Proxy }
`;

export interface NewFileDialogProps {
  space: string;
  initialDir?: string;
  lockedPreset?: FilePresetId;
  existing: Map<string, StoredFile>;
  onClose: () => void;
  onCreated: (path: string, version: number) => void;
}

export function NewFileDialog({ space, initialDir = "", lockedPreset, existing, onClose, onCreated }: NewFileDialogProps) {
  const isProxy = space === "proxy";
  const initialPreset: FilePresetId =
    lockedPreset ??
    (isProxy
      ? initialDir.startsWith("rules/")
        ? "routing"
        : initialDir.startsWith("rule-sets/")
          ? "rule-local"
          : initialDir
            ? "custom"
            : "rule-local"
      : "custom");

  const initialFolder =
    initialPreset === "routing"
      ? initialDir.replace(/^rules\/?/, "").replace(/\/+$/, "")
      : initialPreset === "rule-local" || initialPreset === "rule-remote"
        ? initialDir.replace(/^rule-sets\/?/, "").replace(/\/+$/, "")
        : initialDir.replace(/^\/+/, "").replace(/\/+$/, "");

  const [preset, setPreset] = useState<FilePresetId>(initialPreset);
  const [folder, setFolder] = useState(initialFolder);
  const [name, setName] = useState("");
  const [localFmt, setLocalFmt] = useState<LocalFormat>("yaml");
  const [behavior, setBehavior] = useState<Behavior>("domain");
  const [remoteFormat, setRemoteFormat] = useState<RemoteFormat | "__auto__">("__auto__");
  const [mihomoUrl, setMihomoUrl] = useState("");
  const [singboxUrl, setSingboxUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const existingRoutes = useMemo(
    () =>
      [...existing.values()]
        .filter((f) => f.path.startsWith("rules/") && f.path.endsWith(".yaml"))
        .map((f) => f.path)
        .sort(),
    [existing],
  );
  const [copyFrom, setCopyFrom] = useState<string>(existingRoutes[0] ?? "__blank__");

  const targetPath = useMemo(() => {
    const cleanName = name.trim().replace(/^\/+/, "");
    if (!cleanName) return "";
    const cleanFolder = folder.trim().replace(/^\/+|\/+$/g, "");
    const raw = cleanFolder ? `${cleanFolder}/${cleanName}` : cleanName;
    if (preset === "rule-local") {
      if (raw.endsWith(".json")) return `rule-sets/${raw}`;
      if (raw.endsWith(".yaml")) return `rule-sets/${raw}`;
      return `rule-sets/${raw}.${localFmt}`;
    }
    if (preset === "rule-remote") return `rule-sets/${raw.endsWith(".yaml") ? raw : `${raw}.yaml`}`;
    if (preset === "routing") return `rules/${raw.endsWith(".yaml") ? raw : `${raw}.yaml`}`;
    return raw;
  }, [folder, name, preset, localFmt]);

  const title =
    preset === "routing"
      ? "New Routing Profile"
      : preset === "rule-local"
        ? "New Local Rule List"
        : preset === "rule-remote"
          ? "New Remote Rule Set"
          : lockedPreset === "custom"
            ? "New File"
            : `New file in ${space}`;

  const isRulePresetLocked = lockedPreset === "rule-local" || lockedPreset === "rule-remote";
  const remoteJsonHint = preset === "rule-remote" && name.trim().toLowerCase().endsWith(".json");

  async function submit() {
    const p = targetPath;
    const segments = p.split("/");
    if (!p || p.endsWith("/") || segments.some((s) => !s || s === "." || s === "..")) {
      setError("Enter a valid folder and file name.");
      return;
    }
    if (existing.has(p)) {
      setError(`${p} already exists.`);
      return;
    }
    if (preset === "rule-remote") {
      const m = mihomoUrl.trim();
      const s = singboxUrl.trim();
      if (!m && !s) {
        setError("Enter at least one of Mihomo URL or Sing-box URL.");
        return;
      }
      if (m && !/^https:\/\//i.test(m)) {
        setError("Mihomo URL must start with https://");
        return;
      }
      if (s && !/^https:\/\//i.test(s)) {
        setError("Sing-box URL must start with https://");
        return;
      }
    }
    const content =
      preset === "rule-local"
        ? p.endsWith(".json")
          ? LOCAL_JSON_TPL
          : LOCAL_YAML_TPL
        : preset === "rule-remote"
          ? serializeRemoteRuleSetConfig(
              {
                behavior,
                format: remoteFormat === "__auto__" ? undefined : remoteFormat,
                mihomo: mihomoUrl.trim() || undefined,
                singbox: singboxUrl.trim() || undefined,
              },
              p,
            )
          : preset === "routing"
            ? (copyFrom !== "__blank__" ? existing.get(copyFrom)?.content : undefined) ?? ROUTING_TPL
            : "";
    setBusy(true);
    setError(undefined);
    try {
      const r = await api.save(space, p, content, 0);
      onCreated(p, r.version);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          {isProxy && !lockedPreset && (
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium">File type</label>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    ["rule-local", "Local Rule"],
                    ["rule-remote", "Remote Rule"],
                    ["routing", "Routing Profile"],
                    ["custom", "Custom"],
                  ] as const
                ).map(([id, label]) => (
                  <Button
                    key={id}
                    type="button"
                    size="sm"
                    variant={preset === id ? "default" : "outline"}
                    onClick={() => {
                      setPreset(id);
                    }}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            </div>
          )}

          {isProxy && isRulePresetLocked && (
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium">Rule set type</label>
              <div className="grid grid-cols-2 gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant={preset === "rule-local" ? "default" : "outline"}
                  onClick={() => setPreset("rule-local")}
                >
                  Local Rule (.yaml / .json)
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={preset === "rule-remote" ? "default" : "outline"}
                  onClick={() => setPreset("rule-remote")}
                >
                  Remote Rule (.yaml)
                </Button>
              </div>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-medium">Folder (optional)</label>
            <Input
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
              placeholder={
                preset === "rule-local" || preset === "rule-remote"
                  ? "e.g. cn"
                  : preset === "routing"
                    ? "e.g. work"
                    : "e.g. base"
              }
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-medium">{preset === "custom" ? "File name" : "Name"}</label>
            <Input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={
                preset === "rule-local"
                  ? localFmt === "json"
                    ? "e.g. my-singbox-rules"
                    : "e.g. my-proxy"
                  : preset === "rule-remote"
                    ? "e.g. telegram"
                    : preset === "routing"
                      ? "e.g. office"
                      : "e.g. custom.yaml"
              }
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
          </div>

          {preset === "rule-local" && (
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium">Format</label>
              <div className="grid grid-cols-2 gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant={localFmt === "yaml" ? "default" : "outline"}
                  onClick={() => setLocalFmt("yaml")}
                >
                  YAML / Clash (.yaml)
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={localFmt === "json" ? "default" : "outline"}
                  onClick={() => setLocalFmt("json")}
                >
                  sing-box source (.json)
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Both formats can be referenced as <code>rule_set: [&lt;name&gt;]</code> in routing files.
              </p>
            </div>
          )}

          {preset === "rule-remote" && (
            <div className="flex flex-col gap-2.5">
              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1.5">
                  <label className="text-xs font-medium">Behavior</label>
                  <Select value={behavior} onValueChange={(v) => setBehavior(v as Behavior)}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="domain">domain</SelectItem>
                      <SelectItem value="ipcidr">ipcidr</SelectItem>
                      <SelectItem value="classical">classical</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1.5">
                  <label className="text-xs font-medium">Mihomo format</label>
                  <Select value={remoteFormat} onValueChange={(v) => setRemoteFormat(v as RemoteFormat | "__auto__")}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__auto__">Auto-detect</SelectItem>
                      <SelectItem value="yaml">yaml</SelectItem>
                      <SelectItem value="text">text</SelectItem>
                      <SelectItem value="mrs">mrs (binary)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium">Mihomo URL</label>
                <Input
                  value={mihomoUrl}
                  onChange={(e) => setMihomoUrl(e.target.value)}
                  placeholder="https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt"
                  className="font-mono text-xs"
                  onKeyDown={(e) => e.key === "Enter" && submit()}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium">Sing-box URL (optional)</label>
                <Input
                  value={singboxUrl}
                  onChange={(e) => setSingboxUrl(e.target.value)}
                  placeholder="https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs"
                  className="font-mono text-xs"
                  onKeyDown={(e) => e.key === "Enter" && submit()}
                />
                <p className="text-[11px] text-muted-foreground">
                  Provide at least one URL. Text/YAML Clash sources are auto-converted for sing-box if Sing-box URL is left empty.
                </p>
              </div>
              {remoteJsonHint && (
                <div className="flex items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                  <span>Need a sing-box JSON rule set? Switch to Local Rule.</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setPreset("rule-local");
                      setLocalFmt("json");
                    }}
                  >
                    Switch to Local (.json)
                  </Button>
                </div>
              )}
            </div>
          )}

          {preset === "routing" && existingRoutes.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium">Start from</label>
              <Select value={copyFrom} onValueChange={setCopyFrom}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__blank__">Minimal template</SelectItem>
                  {existingRoutes.map((p) => (
                    <SelectItem key={p} value={p}>
                      Copy from {p}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {targetPath && (
            <p className="text-xs text-muted-foreground">
              Will create: <code className="rounded bg-muted px-1 py-0.5">{targetPath}</code>
            </p>
          )}

          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy || !targetPath} onClick={submit}>
            {busy ? "Creating…" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
