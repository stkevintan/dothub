import { useState } from "react";
import { api, type StoredFile } from "../api.js";
import {
  serializeRemoteRuleSetConfig,
  type RemoteBehavior,
  type RemoteFormat,
  type RemoteRuleSetConfig,
} from "../remote-preview.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Input } from "./ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

export interface RemoteConfigDialogProps {
  space: string;
  file: StoredFile;
  initial: RemoteRuleSetConfig;
  onClose: () => void;
  onSaved: (version: number, content: string) => void;
}

export function RemoteConfigDialog({ space, file, initial, onClose, onSaved }: RemoteConfigDialogProps) {
  const [behavior, setBehavior] = useState<RemoteBehavior>(initial.behavior ?? "domain");
  const [format, setFormat] = useState<RemoteFormat | "__auto__">(initial.format ?? "__auto__");
  const [mihomo, setMihomo] = useState(initial.mihomo ?? "");
  const [singbox, setSingbox] = useState(initial.singbox ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function submit() {
    const m = mihomo.trim();
    const s = singbox.trim();
    if (!m && !s) {
      setError("Enter at least one of mihomo URL or sing-box URL.");
      return;
    }
    if (m && !/^https:\/\//i.test(m)) {
      setError("mihomo URL must start with https://");
      return;
    }
    if (s && !/^https:\/\//i.test(s)) {
      setError("sing-box URL must start with https://");
      return;
    }
    const content = serializeRemoteRuleSetConfig(
      {
        behavior,
        format: format === "__auto__" ? undefined : format,
        mihomo: m || undefined,
        singbox: s || undefined,
      },
      file.path,
    );
    setBusy(true);
    setError(undefined);
    try {
      const r = await api.save(space, file.path, content, file.version);
      onSaved(r.version, content);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Edit Remote Rule Set</DialogTitle>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div className="rounded-md bg-muted/60 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
            {file.path}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium">Behavior</label>
              <Select value={behavior} onValueChange={(v) => setBehavior(v as RemoteBehavior)}>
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
              <Select value={format} onValueChange={(v) => setFormat(v as RemoteFormat | "__auto__")}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__auto__">Auto-detect from URL</SelectItem>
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
              value={mihomo}
              onChange={(e) => setMihomo(e.target.value)}
              placeholder="https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt"
              className="font-mono text-xs"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-medium">Sing-box URL (optional)</label>
            <Input
              value={singbox}
              onChange={(e) => setSingbox(e.target.value)}
              placeholder="https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs"
              className="font-mono text-xs"
            />
            <p className="text-[11px] text-muted-foreground">
              If omitted, text/YAML Clash sources are auto-converted for sing-box on the fly.
            </p>
          </div>

          {error && <div className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</div>}
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={submit} disabled={busy || (!mihomo.trim() && !singbox.trim())}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
