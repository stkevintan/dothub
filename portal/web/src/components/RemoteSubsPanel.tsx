import { AlertTriangle, ChevronDown, ChevronRight, Globe, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { remoteSubsApi, type RemoteSubView } from "../api.js";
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
import { Input } from "./ui/input.js";
import { Switch } from "./ui/switch.js";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let v = bytes;
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024;
    idx++;
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[idx]}`;
}

function formatInterval(secs: number): string {
  if (!secs || secs <= 0) return "Manual";
  if (secs % 86400 === 0) return `Every ${secs / 86400}d`;
  if (secs % 3600 === 0) return `Every ${secs / 3600}h`;
  return `Every ${Math.round(secs / 60)}m`;
}

function formatExpire(ts: number): string {
  if (!ts || ts <= 0) return "No expiry";
  const d = new Date(ts * 1000);
  return d.toISOString().slice(0, 10);
}

function maskUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname.length > 24 ? `${u.pathname.slice(0, 20)}...` : u.pathname;
    const qs = u.search ? "?***" : "";
    return `${u.origin}${path}${qs}`;
  } catch {
    return raw.length > 40 ? `${raw.slice(0, 36)}...` : raw;
  }
}

interface FormState {
  id?: string;
  name: string;
  url: string;
  tags: string;
  refreshIntervalSecs: number;
  userAgent: string;
  filterInvalid: boolean;
  includePattern: string;
  excludePattern: string;
  renamePrefix: string;
  renamePattern: string;
  renameReplacement: string;
  refetch: boolean;
}

const EMPTY_FORM: FormState = {
  name: "",
  url: "",
  tags: "",
  refreshIntervalSecs: 21600,
  userAgent: "",
  filterInvalid: true,
  includePattern: "",
  excludePattern: "",
  renamePrefix: "",
  renamePattern: "",
  renameReplacement: "",
  refetch: true,
};

export function RemoteSubsPanel({ onCountChange }: { onCountChange?: (count: number) => void }) {
  const [items, setItems] = useState<RemoteSubView[]>([]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [form, setForm] = useState<FormState | null>(null);
  const [deleting, setDeleting] = useState<RemoteSubView>();
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function load() {
    try {
      const r = await remoteSubsApi.list();
      setItems(r.remoteSubs);
      onCountChange?.(r.remoteSubs.length);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    load();
  }, []);

  function openNew() {
    setForm({ ...EMPTY_FORM });
  }

  function openEdit(item: RemoteSubView) {
    setForm({
      id: item.id,
      name: item.name,
      url: item.url,
      tags: item.tags.join(", "),
      refreshIntervalSecs: item.refreshIntervalSecs,
      userAgent: item.userAgent ?? "",
      filterInvalid: item.filterInvalid,
      includePattern: item.includePattern ?? "",
      excludePattern: item.excludePattern ?? "",
      renamePrefix: item.renamePrefix ?? "",
      renamePattern: item.renamePattern ?? "",
      renameReplacement: item.renameReplacement ?? "",
      refetch: true,
    });
  }

  async function saveForm() {
    if (!form) return;
    setSaving(true);
    setError(undefined);
    const tags = form.tags
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      if (form.id) {
        await remoteSubsApi.patch(form.id, {
          name: form.name.trim(),
          url: form.url.trim(),
          tags,
          refreshIntervalSecs: form.refreshIntervalSecs,
          userAgent: form.userAgent.trim() || null,
          filterInvalid: form.filterInvalid,
          includePattern: form.includePattern.trim() || null,
          excludePattern: form.excludePattern.trim() || null,
          renamePrefix: form.renamePrefix || null,
          renamePattern: form.renamePattern.trim() || null,
          renameReplacement: form.renameReplacement || null,
          refetch: form.refetch,
        });
        toast.success(`Saved ${form.name.trim()}`);
      } else {
        const res = await remoteSubsApi.create({
          name: form.name.trim(),
          url: form.url.trim(),
          tags,
          refreshIntervalSecs: form.refreshIntervalSecs,
          userAgent: form.userAgent.trim() || undefined,
          filterInvalid: form.filterInvalid,
          includePattern: form.includePattern.trim() || undefined,
          excludePattern: form.excludePattern.trim() || undefined,
          renamePrefix: form.renamePrefix || undefined,
          renamePattern: form.renamePattern.trim() || undefined,
          renameReplacement: form.renameReplacement || undefined,
          fetchNow: true,
        });
        if (res.fetch && !res.fetch.ok) {
          toast.warning(`Added ${res.remoteSub.name}, but initial fetch failed: ${res.fetch.error}`);
        } else {
          toast.success(
            `Added ${res.remoteSub.name} (${res.remoteSub.nodeCount} nodes${
              res.fetch?.filteredCount ? `, filtered ${res.fetch.filteredCount}` : ""
            })`,
          );
        }
      }
      setForm(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function toggleEnabled(item: RemoteSubView, val: boolean) {
    setError(undefined);
    try {
      await remoteSubsApi.patch(item.id, { enabled: val });
      toast.success(`${val ? "Enabled" : "Disabled"} ${item.name}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function refreshOne(item: RemoteSubView) {
    setRefreshingId(item.id);
    setError(undefined);
    try {
      const r = await remoteSubsApi.refresh(item.id);
      toast.success(
        `Refreshed ${item.name}: ${r.fetch.nodeCount ?? r.remoteSub.nodeCount} nodes${
          r.fetch.filteredCount ? ` (${r.fetch.filteredCount} filtered)` : ""
        }`,
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
      await load();
    } finally {
      setRefreshingId(null);
    }
  }

  async function refreshAll() {
    setRefreshingAll(true);
    setError(undefined);
    try {
      const r = await remoteSubsApi.refreshAll();
      setItems(r.remoteSubs);
      onCountChange?.(r.remoteSubs.length);
      const ok = r.results.filter((x) => x.ok).length;
      const fail = r.results.length - ok;
      if (fail > 0) {
        toast.warning(`Refreshed ${ok}/${r.results.length} sources (${fail} failed)`);
      } else {
        toast.success(`Refreshed ${ok} remote source(s)`);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRefreshingAll(false);
    }
  }

  async function confirmRemove() {
    if (!deleting) return;
    const target = deleting;
    setDeleting(undefined);
    setError(undefined);
    try {
      await remoteSubsApi.remove(target.id);
      toast.info(`Deleted ${target.name}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {error && (
        <div className="flex items-center justify-between rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <span>{error}</span>
          <button type="button" className="ml-2 underline cursor-pointer" onClick={() => setError(undefined)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">Remote Sources ({items.length})</h2>
          <p className="text-xs text-muted-foreground">
            Pull upstream Base64 / Clash YAML / sing-box subscriptions, filter &amp; rename nodes, and pass through
            Subscription-Userinfo traffic headers. Select them in Subscriptions via tag{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-[11px]">remote:&lt;name&gt;</code>.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={refreshAll} disabled={refreshingAll || items.length === 0}>
            <RefreshCw className={`h-3.5 w-3.5 ${refreshingAll ? "animate-spin" : ""}`} />
            Refresh All
          </Button>
          <Button size="sm" onClick={openNew}>
            <Plus className="h-3.5 w-3.5" />
            Add Remote Source
          </Button>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="rounded-lg border border-dashed p-8 text-center text-xs text-muted-foreground">
          No remote subscription sources yet. Click <strong>Add Remote Source</strong> to pull nodes from an upstream
          provider URL.
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {items.map((item) => {
            const ui = item.userinfoParsed;
            const used = ui ? ui.upload + ui.download : 0;
            const pct = ui && ui.total > 0 ? Math.min(100, Math.round((used / ui.total) * 100)) : null;
            const isOpen = !!expanded[item.id];
            return (
              <div key={item.id} className="rounded-lg border bg-card p-3.5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Switch checked={item.enabled} onCheckedChange={(v) => toggleEnabled(item, v)} />
                      <Globe className="h-4 w-4 text-muted-foreground" />
                      <span className="text-sm font-semibold">{item.name}</span>
                      <Badge variant="secondary" className="text-[11px]">
                        {item.nodeCount} nodes
                      </Badge>
                      <Badge variant="outline" className="text-[11px]">
                        {formatInterval(item.refreshIntervalSecs)}
                      </Badge>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        remote:{item.name}
                      </Badge>
                      {item.tags.map((t) => (
                        <Badge key={t} variant="secondary" className="text-[10px]">
                          {t}
                        </Badge>
                      ))}
                    </div>
                    <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                      {maskUrl(item.url)}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                      <span>
                        Last sync: {item.lastFetchedAt ? new Date(item.lastFetchedAt).toLocaleString() : "Never"}
                      </span>
                      {item.renamePrefix && <span>Prefix: {item.renamePrefix}</span>}
                      {item.includePattern && <span>Include: /{item.includePattern}/</span>}
                      {item.excludePattern && <span>Exclude: /{item.excludePattern}/</span>}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => refreshOne(item)}
                      disabled={refreshingId === item.id}
                      title="Refresh now"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${refreshingId === item.id ? "animate-spin" : ""}`} />
                      Sync
                    </Button>
                    <Button variant="ghost" size="icon-xs" onClick={() => openEdit(item)} title="Edit">
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="text-destructive hover:text-destructive"
                      onClick={() => setDeleting(item)}
                      title="Delete"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                {ui && ui.total > 0 && (
                  <div className="mt-2.5 flex flex-col gap-1">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>
                        Traffic: {formatBytes(used)} / {formatBytes(ui.total)} ({pct}%)
                      </span>
                      <span>Expires: {formatExpire(ui.expire)}</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={`h-full rounded-full ${pct !== null && pct >= 90 ? "bg-destructive" : "bg-primary"}`}
                        style={{ width: `${pct ?? 0}%` }}
                      />
                    </div>
                  </div>
                )}

                {item.lastError && (
                  <div className="mt-2 flex items-start gap-1.5 rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="break-all">{item.lastError}</span>
                  </div>
                )}

                {item.nodes.length > 0 && (
                  <div className="mt-2 border-t pt-2">
                    <button
                      type="button"
                      className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                      onClick={() => setExpanded((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                    >
                      {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                      {isOpen ? "Hide" : "Preview"} cached nodes ({item.nodes.length})
                    </button>
                    {isOpen && (
                      <div className="mt-2 max-h-48 overflow-auto rounded border bg-muted/20 p-2 font-mono text-[11px]">
                        {item.nodes.map((n, idx) => (
                          <div key={`${n.name}-${idx}`} className="flex items-center justify-between gap-2 py-0.5">
                            <span className="truncate">{n.name}</span>
                            <span className="shrink-0 text-muted-foreground">
                              {n.type} · {n.server}:{n.port}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <Dialog open={!!form} onOpenChange={(o) => !o && setForm(null)}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{form?.id ? "Edit Remote Source" : "Add Remote Source"}</DialogTitle>
            <DialogDescription>
              Upstream URL and cached nodes are encrypted at rest with AES-256-GCM.
            </DialogDescription>
          </DialogHeader>
          {form && (
            <div className="flex flex-col gap-3 text-xs">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="font-medium">Name</span>
                  <Input
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="e.g. AirportA"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-medium">Auto-refresh</span>
                  <select
                    className="h-8 rounded-md border bg-background px-2 text-xs"
                    value={form.refreshIntervalSecs}
                    onChange={(e) => setForm({ ...form, refreshIntervalSecs: Number(e.target.value) })}
                  >
                    <option value={0}>Manual only</option>
                    <option value={3600}>Every 1 hour</option>
                    <option value={21600}>Every 6 hours</option>
                    <option value={43200}>Every 12 hours</option>
                    <option value={86400}>Every 24 hours</option>
                  </select>
                </label>
              </div>

              <label className="flex flex-col gap-1">
                <span className="font-medium">Subscription URL</span>
                <Input
                  value={form.url}
                  onChange={(e) => setForm({ ...form, url: e.target.value })}
                  placeholder="https://provider.example/sub?token=..."
                />
              </label>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="font-medium">Extra Tags (comma-separated)</span>
                  <Input
                    value={form.tags}
                    onChange={(e) => setForm({ ...form, tags: e.target.value })}
                    placeholder="airport, hk"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-medium">Custom User-Agent (optional)</span>
                  <Input
                    value={form.userAgent}
                    onChange={(e) => setForm({ ...form, userAgent: e.target.value })}
                    placeholder="clash.meta/1.19.0"
                  />
                </label>
              </div>

              <div className="rounded-md border p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-medium">Node Processing</span>
                  <label className="flex items-center gap-2">
                    <Switch
                      checked={form.filterInvalid}
                      onCheckedChange={(v) => setForm({ ...form, filterInvalid: v })}
                    />
                    <span>Filter invalid &amp; traffic-info nodes</span>
                  </label>
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-muted-foreground">Include regex</span>
                    <Input
                      value={form.includePattern}
                      onChange={(e) => setForm({ ...form, includePattern: e.target.value })}
                      placeholder="HK|JP|SG"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-muted-foreground">Exclude regex</span>
                    <Input
                      value={form.excludePattern}
                      onChange={(e) => setForm({ ...form, excludePattern: e.target.value })}
                      placeholder="倍|实验|过期"
                    />
                  </label>
                  <label className="flex flex-col gap-1 sm:col-span-2">
                    <span className="text-muted-foreground">Name prefix</span>
                    <Input
                      value={form.renamePrefix}
                      onChange={(e) => setForm({ ...form, renamePrefix: e.target.value })}
                      placeholder="[A] "
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-muted-foreground">Regex rename pattern</span>
                    <Input
                      value={form.renamePattern}
                      onChange={(e) => setForm({ ...form, renamePattern: e.target.value })}
                      placeholder="\s+\[.*?\]"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-muted-foreground">Replacement</span>
                    <Input
                      value={form.renameReplacement}
                      onChange={(e) => setForm({ ...form, renameReplacement: e.target.value })}
                      placeholder="(empty to remove)"
                    />
                  </label>
                </div>
              </div>

              {form.id && (
                <label className="flex items-center gap-2">
                  <Switch checked={form.refetch} onCheckedChange={(v) => setForm({ ...form, refetch: v })} />
                  <span>Re-fetch from upstream immediately after saving</span>
                </label>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setForm(null)}>
              Cancel
            </Button>
            <Button onClick={saveForm} disabled={saving || !form?.name.trim() || !form?.url.trim()}>
              {saving ? "Saving..." : form?.id ? "Save" : "Add & Sync"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(undefined)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete remote source &ldquo;{deleting?.name}&rdquo;?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the upstream URL and its cached nodes. Live subscriptions will immediately stop including
              nodes from this source.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={confirmRemove}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
