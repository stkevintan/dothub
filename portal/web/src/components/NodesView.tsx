import { Globe, Pencil, Plus, Server, Trash2, Upload } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { nodesApi, remoteSubsApi, type NodeSummary } from "../api.js";
import { NodeFormDialog, type NodeEditPayload } from "./NodeFormDialog.js";
import { RemoteSubsPanel } from "./RemoteSubsPanel.js";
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
import { Textarea } from "./ui/textarea.js";

export function NodesView() {
  const [tab, setTab] = useState<"local" | "remote">("local");
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [remoteCount, setRemoteCount] = useState<number>(0);
  const [filterTag, setFilterTag] = useState<string>();
  const [importing, setImporting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<NodeEditPayload>();
  const [deleting, setDeleting] = useState<NodeSummary>();
  const [importText, setImportText] = useState("");
  const [importTags, setImportTags] = useState("");
  const [importIssues, setImportIssues] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function load() {
    try {
      const r = await nodesApi.list();
      setNodes(r.nodes);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    load();
    remoteSubsApi
      .list()
      .then((r) => setRemoteCount(r.remoteSubs.length))
      .catch(() => {});
  }, []);

  const allTags = useMemo(() => [...new Set(nodes.flatMap((n) => n.tags))].sort(), [nodes]);
  const visible = useMemo(() => (filterTag ? nodes.filter((n) => n.tags.includes(filterTag)) : nodes), [nodes, filterTag]);

  async function toggleEnabled(n: NodeSummary, val: boolean) {
    setError(undefined);
    try {
      await nodesApi.patch(n.id, { enabled: val });
      toast.success(`${val ? "Enabled" : "Disabled"} ${n.name}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function startEdit(n: NodeSummary) {
    setError(undefined);
    try {
      const r = await nodesApi.get(n.id);
      setEditing({ id: r.id, tags: r.tags, enabled: r.enabled, node: r.node as Record<string, unknown> });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function confirmRemove() {
    if (!deleting) return;
    const target = deleting;
    setDeleting(undefined);
    setError(undefined);
    try {
      await nodesApi.remove(target.id);
      toast.info(`Deleted ${target.name}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function submitImport() {
    setBusy(true);
    setError(undefined);
    setImportIssues([]);
    const tags = importTags
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      const r = await nodesApi.import(importText, undefined, tags.length ? tags : undefined);
      if (r.errors.length) {
        setImportIssues(r.errors);
        if (r.added.length) {
          toast.success(`Imported ${r.added.length} node(s) with ${r.errors.length} error(s)`);
          await load();
        }
      } else {
        setImporting(false);
        setImportText("");
        setImportTags("");
        toast.success(`Imported ${r.added.length} node(s)`);
        await load();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex-1 overflow-auto p-3 sm:p-5">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
        <div className="flex items-center gap-1 self-start rounded-lg border bg-muted/40 p-1">
          <button
            type="button"
            onClick={() => setTab("local")}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition cursor-pointer ${
              tab === "local" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Server className="h-3.5 w-3.5" />
            Local Nodes ({nodes.length})
          </button>
          <button
            type="button"
            onClick={() => setTab("remote")}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition cursor-pointer ${
              tab === "remote" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Globe className="h-3.5 w-3.5" />
            Remote Sources ({remoteCount})
          </button>
        </div>

        {tab === "remote" ? (
          <RemoteSubsPanel onCountChange={setRemoteCount} />
        ) : (
        <>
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
            <h2 className="text-base font-semibold">Proxy Nodes ({nodes.length})</h2>
            <p className="text-xs text-muted-foreground">
              Stored encrypted in SQLite. Changes take effect on live subscriptions immediately.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => { setImporting(true); setImportIssues([]); }}>
              <Upload className="h-3.5 w-3.5" />
              Import
            </Button>
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus className="h-3.5 w-3.5" />
              New Node
            </Button>
          </div>
        </div>

        {allTags.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            <Button size="xs" variant={!filterTag ? "default" : "outline"} onClick={() => setFilterTag(undefined)}>
              All ({nodes.length})
            </Button>
            {allTags.map((t) => (
              <Button key={t} size="xs" variant={filterTag === t ? "default" : "outline"} onClick={() => setFilterTag(t)}>
                {t}
              </Button>
            ))}
          </div>
        )}

        <div className="flex flex-col gap-2.5">
          {visible.map((n) => (
            <div
              key={n.id}
              className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-3 py-2.5 sm:px-4 sm:py-3 ${!n.enabled ? "opacity-60" : ""}`}
            >
              <div className="min-w-0 flex-1">
                <div className="mb-1 flex flex-wrap items-center gap-1.5">
                  <strong className="truncate text-sm">{n.name}</strong>
                  <Badge variant="info">{n.type}</Badge>
                  {n.tags.map((t) => (
                    <Badge key={t} variant="secondary">
                      {t}
                    </Badge>
                  ))}
                  {!n.enabled && <Badge variant="warning">disabled</Badge>}
                </div>
                <p className="truncate font-mono text-xs text-muted-foreground">
                  {n.server}:{n.port}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Switch checked={n.enabled} onCheckedChange={(v) => toggleEnabled(n, v)} aria-label={`Enable ${n.name}`} />
                <Button variant="outline" size="xs" onClick={() => startEdit(n)}>
                  <Pencil className="h-3 w-3" />
                  Edit
                </Button>
                <Button variant="ghost" size="icon-xs" className="text-destructive hover:text-destructive" onClick={() => setDeleting(n)} aria-label={`Delete ${n.name}`}>
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          ))}
          {visible.length === 0 && (
            <p className="py-6 text-center text-xs text-muted-foreground">
              No nodes yet. Click <strong>Import</strong> to paste share links or Clash YAML, or <strong>New Node</strong> to add one manually.
            </p>
          )}
        </div>
        </>
        )}
      </div>

      <Dialog open={importing} onOpenChange={setImporting}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Import Proxy Nodes</DialogTitle>
            <DialogDescription>
              Paste share links (vless://, vmess://, trojan://, ss://, hysteria2://, tuic://, anytls://), base64 subscription text, or Clash YAML.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <Textarea
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              rows={8}
              placeholder="vless://...&#10;trojan://..."
              className="font-mono"
            />
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">Tags for imported nodes (comma-separated)</label>
              <Input value={importTags} onChange={(e) => setImportTags(e.target.value)} placeholder="hk, premium" />
            </div>
            {importIssues.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-destructive">
                {importIssues.map((msg, i) => (
                  <li key={i}>{msg}</li>
                ))}
              </ul>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setImporting(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={busy || !importText.trim()} onClick={submitImport}>
              {busy ? "Importing…" : "Import"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {(creating || editing) && (
        <NodeFormDialog
          edit={editing}
          onClose={() => {
            setCreating(false);
            setEditing(undefined);
          }}
          onSaved={async (msg) => {
            setCreating(false);
            setEditing(undefined);
            toast.success(msg);
            await load();
          }}
        />
      )}

      <AlertDialog open={!!deleting} onOpenChange={(open) => !open && setDeleting(undefined)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete node</AlertDialogTitle>
            <AlertDialogDescription>
              Delete node &quot;{deleting?.name}&quot;? Subscriptions that depend exclusively on it will block deletion.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel />
            <AlertDialogAction onClick={confirmRemove}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
