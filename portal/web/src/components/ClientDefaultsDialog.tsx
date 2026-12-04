import { useEffect, useState } from "react";
import { RotateCcw, Save, Settings2 } from "lucide-react";
import { clientDefaultsApi, type ClientDefaultsResponse } from "../api.js";
import { CodeEditor } from "./CodeEditor.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";

export interface ClientDefaultsDialogProps {
  onClose: () => void;
}

export function ClientDefaultsDialog({ onClose }: ClientDefaultsDialogProps) {
  const [data, setData] = useState<ClientDefaultsResponse>();
  const [tab, setTab] = useState<"mihomo" | "singbox">("mihomo");
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const load = async (keepTab?: "mihomo" | "singbox") => {
    setLoading(true);
    setError(undefined);
    try {
      const res = await clientDefaultsApi.get();
      setData(res);
      const t = keepTab ?? tab;
      setDraft(t === "mihomo" ? res.mihomo.content : res.singbox.content);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load("mihomo");
  }, []);

  const current = data ? data[tab] : undefined;
  const dirty = current !== undefined && draft !== current.content;

  const switchTab = (next: "mihomo" | "singbox") => {
    if (next === tab) return;
    if (dirty && !window.confirm("Discard unsaved edits to this template?")) return;
    setTab(next);
    setError(undefined);
    setNotice(undefined);
    if (data) setDraft(data[next].content);
  };

  const save = async () => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await clientDefaultsApi.save(tab, draft, current?.version ?? 0);
      await load(tab);
      setNotice(`Saved custom ${tab === "mihomo" ? "Mihomo" : "sing-box"} base template.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const resetToDefault = async () => {
    if (!window.confirm(`Reset ${tab === "mihomo" ? "Mihomo" : "sing-box"} base template to the built-in default?`)) return;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await clientDefaultsApi.reset(tab, current?.version ?? 0);
      await load(tab);
      setNotice(`Reset ${tab === "mihomo" ? "Mihomo" : "sing-box"} template to built-in default.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Settings2 className="h-4 w-4 text-muted-foreground" />
            <span>Client Base Templates (Advanced)</span>
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            Low-level client skeleton (DNS, TUN, inbounds, sniffer) shared by all subscriptions. Built-in defaults work out of the box; customize only if you need non-standard DNS or inbound settings.
          </p>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5">
              <button
                type="button"
                className={`rounded-sm px-3 py-1 text-xs font-medium transition-colors ${
                  tab === "mihomo" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => switchTab("mihomo")}
              >
                Mihomo (YAML)
              </button>
              <button
                type="button"
                className={`rounded-sm px-3 py-1 text-xs font-medium transition-colors ${
                  tab === "singbox" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => switchTab("singbox")}
              >
                sing-box (JSON)
              </button>
            </div>

            {current && (
              <div className="flex items-center gap-2">
                <Badge variant={current.customized ? "warning" : "secondary"}>
                  {current.customized ? `Customized (v${current.version})` : "Built-in default"}
                </Badge>
                {current.customized && (
                  <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => void resetToDefault()}>
                    <RotateCcw className="h-3.5 w-3.5" />
                    Reset to built-in
                  </Button>
                )}
              </div>
            )}
          </div>

          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}
          {notice && (
            <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
              {notice}
            </div>
          )}

          <div className="h-[52vh] min-h-[300px] overflow-hidden rounded-md border border-border">
            {loading ? (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">Loading…</div>
            ) : (
              <CodeEditor
                path={tab === "mihomo" ? "base/mihomo.yaml" : "base/singbox.json"}
                docKey={`client-defaults:${tab}:${current?.version ?? 0}:${current?.customized ? "custom" : "builtin"}`}
                content={draft}
                onChange={setDraft}
              />
            )}
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
          <Button type="button" size="sm" disabled={busy || loading || !dirty} onClick={() => void save()}>
            <Save className="h-3.5 w-3.5" />
            Save Override
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
