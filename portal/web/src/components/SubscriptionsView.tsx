import { CheckCircle2, Copy, Eye, KeyRound, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  checkApi,
  subsApi,
  type Run,
  type SubNodeRef,
  type SubSelection,
  type SubscriptionView,
} from "../api.js";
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
import { Checkbox } from "./ui/checkbox.js";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Input } from "./ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

interface SubscriptionsData {
  rules: string[];
  nodes: SubNodeRef[];
  tags: string[];
  subscriptions: SubscriptionView[];
}

function fmtFilter(f?: SubSelection): string {
  if (!f) return "all enabled nodes";
  const parts: string[] = [];
  if (f.names?.length) parts.push(`names: ${f.names.join(", ")}`);
  if (f.tags?.length) parts.push(`tags: ${f.tags.join(", ")}`);
  if (f.include) parts.push(`/${f.include}/`);
  if (f.exclude) parts.push(`!/${f.exclude}/`);
  return parts.length ? parts.join(" · ") : "all enabled nodes";
}

export function SubscriptionsView() {
  const [data, setData] = useState<SubscriptionsData>();
  const [error, setError] = useState<string>();
  const [preview, setPreview] = useState<{ name: string; format: "mihomo" | "singbox"; content: string }>();
  const [editing, setEditing] = useState<SubscriptionView | "new">();
  const [confirmAction, setConfirmAction] = useState<{ kind: "rotate" | "delete"; name: string }>();

  const [runs, setRuns] = useState<Run[]>([]);
  const [requestedAt, setRequestedAt] = useState<Record<string, number>>({});
  const requestedAtRef = useRef<Record<string, number>>({});
  const pollRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(true);

  const [fName, setFName] = useState("");
  const [fRules, setFRules] = useState("default");
  const [fTags, setFTags] = useState<string[]>([]);
  const [fNames, setFNames] = useState<string[]>([]);
  const [fInclude, setFInclude] = useState("");
  const [fExclude, setFExclude] = useState("");
  const [fBusy, setFBusy] = useState(false);

  async function load() {
    try {
      const r = await subsApi.list();
      setData(r);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  function pollChecks(delay = 0) {
    clearTimeout(pollRef.current);
    pollRef.current = setTimeout(async () => {
      if (!mountedRef.current) return;
      try {
        const r = await checkApi.runs();
        if (!mountedRef.current) return;
        setRuns(r.runs);
        const now = Date.now();
        const pendingReq = Object.entries(requestedAtRef.current).some(([name, ts]) => {
          if (now - ts >= 30_000) return false;
          const run = r.runs.find((x) => x.display_title === `Check subscription: ${name}`);
          return !run || new Date(run.created_at).getTime() < ts - 5000;
        });
        if (r.runs.some((x) => x.status !== "completed") || pendingReq) pollChecks(5000);
      } catch {
        // verify workflow may not be configured
      }
    }, delay);
  }

  useEffect(() => {
    mountedRef.current = true;
    load();
    pollChecks(0);
    return () => {
      mountedRef.current = false;
      clearTimeout(pollRef.current);
    };
  }, []);

  function subCheckState(name: string) {
    const title = `Check subscription: ${name}`;
    const run = runs.find((r) => r.display_title === title);
    const reqAt = requestedAt[name] ?? 0;
    const runAt = run ? new Date(run.created_at).getTime() : 0;
    if (reqAt && Date.now() - reqAt < 30_000 && (!run || runAt < reqAt - 5000)) {
      return { label: "Checking…", variant: "info" as const, busy: true, url: undefined as string | undefined };
    }
    if (!run) return undefined;
    if (run.status !== "completed") return { label: `Checking (${run.status})…`, variant: "info" as const, busy: true, url: run.html_url };
    if (run.conclusion === "success") return { label: "Check ✓", variant: "success" as const, busy: false, url: run.html_url };
    return { label: `Check ${run.conclusion ?? "failed"}`, variant: "destructive" as const, busy: false, url: run.html_url };
  }

  async function startCheck(name: string) {
    setError(undefined);
    try {
      await checkApi.start("subscription", name);
      const next = { ...requestedAtRef.current, [name]: Date.now() };
      requestedAtRef.current = next;
      setRequestedAt(next);
      pollChecks(2500);
      toast.info(`Started sing-box & mihomo check for "${name}"`);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  function openNew() {
    setEditing("new");
    setFName("");
    setFRules(data?.rules[0] ?? "default");
    setFTags([]);
    setFNames([]);
    setFInclude("");
    setFExclude("");
  }

  function openEdit(s: SubscriptionView) {
    setEditing(s);
    setFName(s.name);
    setFRules(s.rules);
    setFTags([...(s.nodes?.tags ?? [])]);
    setFNames([...(s.nodes?.names ?? [])]);
    setFInclude(s.nodes?.include ?? "");
    setFExclude(s.nodes?.exclude ?? "");
  }

  function toggleArr(arr: string[], setter: (next: string[]) => void, val: string) {
    setter(arr.includes(val) ? arr.filter((x) => x !== val) : [...arr, val]);
  }

  async function saveForm() {
    if (!editing) return;
    setFBusy(true);
    setError(undefined);
    const filter: SubSelection = {};
    if (fTags.length) filter.tags = fTags;
    if (fNames.length) filter.names = fNames;
    if (fInclude.trim()) filter.include = fInclude.trim();
    if (fExclude.trim()) filter.exclude = fExclude.trim();
    const nodes = Object.keys(filter).length ? filter : undefined;
    try {
      if (editing === "new") {
        await subsApi.create(fName.trim(), fRules, nodes);
        toast.success(`Created subscription "${fName.trim()}"`);
      } else {
        await subsApi.update(editing.name, fRules, nodes, editing.version);
        toast.success(`Updated subscription "${editing.name}"`);
      }
      setEditing(undefined);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setFBusy(false);
    }
  }

  async function runConfirmedAction() {
    if (!confirmAction) return;
    const act = confirmAction;
    setConfirmAction(undefined);
    setError(undefined);
    try {
      if (act.kind === "rotate") {
        await subsApi.regenerate(act.name);
        toast.success(`Rotated token for "${act.name}"`);
      } else {
        await subsApi.remove(act.name);
        toast.info(`Deleted subscription "${act.name}"`);
      }
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function openPreview(name: string, format: "mihomo" | "singbox") {
    setError(undefined);
    try {
      const r = await subsApi.preview(name, format);
      setPreview({ name, format, content: r.content });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`Copied ${label}`);
    } catch {
      setError("Clipboard copy failed");
    }
  }

  return (
    <div className="flex-1 overflow-auto p-3 sm:p-5">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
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
            <h2 className="text-base font-semibold">Subscriptions ({data?.subscriptions.length ?? 0})</h2>
            <p className="text-xs text-muted-foreground">
              Rendered live from D1 on every client refresh. Use Check to verify with real sing-box &amp; mihomo binaries in CI.
            </p>
          </div>
          <Button size="sm" onClick={openNew}>
            <Plus className="h-3.5 w-3.5" />
            New Subscription
          </Button>
        </div>

        <div className="flex flex-col gap-2.5">
          {data?.subscriptions.map((s) => {
            const chk = subCheckState(s.name);
            return (
              <div
                key={s.name}
                className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-3 py-2.5 sm:px-4 sm:py-3 ${s.error ? "border-destructive" : ""}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="mb-1 flex flex-wrap items-center gap-1.5">
                    <strong className="text-sm">{s.name}</strong>
                    <Badge variant="info">rules/{s.rules}.yaml</Badge>
                    <Badge variant={s.matched.length > 0 ? "success" : "warning"}>{s.matched.length} nodes</Badge>
                    {chk &&
                      (chk.url ? (
                        <a href={chk.url} target="_blank" rel="noopener noreferrer">
                          <Badge variant={chk.variant}>{chk.label}</Badge>
                        </a>
                      ) : (
                        <Badge variant={chk.variant}>{chk.label}</Badge>
                      ))}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Filter: {fmtFilter(s.nodes)}
                    {s.error && <span className="text-destructive"> · {s.error}</span>}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {s.links && (
                      <>
                        <Button variant="outline" size="xs" onClick={() => copy(s.links!.mihomo, `${s.name} Mihomo URL`)}>
                          <Copy className="h-3 w-3" />
                          Mihomo URL
                        </Button>
                        <Button variant="outline" size="xs" onClick={() => copy(s.links!.singbox, `${s.name} sing-box URL`)}>
                          <Copy className="h-3 w-3" />
                          sing-box URL
                        </Button>
                      </>
                    )}
                    <Button variant="ghost" size="xs" onClick={() => openPreview(s.name, "mihomo")}>
                      <Eye className="h-3 w-3" />
                      Preview Mihomo
                    </Button>
                    <Button variant="ghost" size="xs" onClick={() => openPreview(s.name, "singbox")}>
                      <Eye className="h-3 w-3" />
                      Preview sing-box
                    </Button>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button variant="outline" size="xs" disabled={chk?.busy} onClick={() => startCheck(s.name)}>
                    <CheckCircle2 className="h-3 w-3" />
                    {chk?.busy ? "Checking…" : "Check"}
                  </Button>
                  <Button variant="outline" size="xs" onClick={() => openEdit(s)}>
                    <Pencil className="h-3 w-3" />
                    Edit
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    title="Rotate token"
                    aria-label={`Rotate token for ${s.name}`}
                    onClick={() => setConfirmAction({ kind: "rotate", name: s.name })}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="text-destructive hover:text-destructive"
                    title="Delete subscription"
                    aria-label={`Delete ${s.name}`}
                    onClick={() => setConfirmAction({ kind: "delete", name: s.name })}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            );
          })}
          {data && data.subscriptions.length === 0 && (
            <p className="py-6 text-center text-xs text-muted-foreground">
              No subscriptions yet. Click <strong>New Subscription</strong> to create one.
            </p>
          )}
        </div>
      </div>

      <Dialog open={!!editing} onOpenChange={(open) => !open && setEditing(undefined)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{editing === "new" ? "New Subscription" : `Edit Subscription · ${fName}`}</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            {editing === "new" && (
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Name</label>
                <Input value={fName} onChange={(e) => setFName(e.target.value)} placeholder="e.g. phone" autoFocus />
              </div>
            )}
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">Routing profile</label>
              <Select value={fRules} onValueChange={setFRules}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(data?.rules ?? ["default"]).map((r) => (
                    <SelectItem key={r} value={r}>
                      rules/{r}.yaml
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {(data?.tags.length ?? 0) > 0 && (
              <fieldset className="rounded-md border p-3">
                <legend className="px-1 text-xs font-medium">Filter by tags</legend>
                <div className="flex flex-wrap gap-3">
                  {data!.tags.map((t) => (
                    <label key={t} className="flex items-center gap-1.5 text-xs cursor-pointer">
                      <Checkbox checked={fTags.includes(t)} onCheckedChange={() => toggleArr(fTags, setFTags, t)} />
                      <span>{t}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {(data?.nodes.length ?? 0) > 0 && (
              <fieldset className="rounded-md border p-3">
                <legend className="px-1 text-xs font-medium">Pin specific nodes (optional)</legend>
                <div className="flex flex-wrap gap-3">
                  {data!.nodes.map((n) => (
                    <label key={n.name} className="flex items-center gap-1.5 text-xs cursor-pointer">
                      <Checkbox checked={fNames.includes(n.name)} onCheckedChange={() => toggleArr(fNames, setFNames, n.name)} />
                      <span>{n.name}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Include regex</label>
                <Input value={fInclude} onChange={(e) => setFInclude(e.target.value)} placeholder="e.g. HK|JP" />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Exclude regex</label>
                <Input value={fExclude} onChange={(e) => setFExclude(e.target.value)} placeholder="e.g. test" />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setEditing(undefined)}>
              Cancel
            </Button>
            <Button size="sm" disabled={fBusy || (editing === "new" && !fName.trim())} onClick={saveForm}>
              {fBusy ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!preview} onOpenChange={(open) => !open && setPreview(undefined)}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>
              Preview · {preview?.name} ({preview?.format})
            </DialogTitle>
          </DialogHeader>
          <pre className="max-h-[60vh] overflow-auto rounded-md bg-zinc-950 p-3 font-mono text-xs text-zinc-100">
            {preview?.content}
          </pre>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => preview && copy(preview.content, `${preview.name} ${preview.format} config`)}
            >
              <Copy className="h-3.5 w-3.5" />
              Copy
            </Button>
            <Button size="sm" onClick={() => setPreview(undefined)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!confirmAction} onOpenChange={(open) => !open && setConfirmAction(undefined)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmAction?.kind === "rotate" ? "Rotate subscription token" : "Delete subscription"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmAction?.kind === "rotate"
                ? `Rotate token for "${confirmAction.name}"? Old subscription URLs will immediately return 404.`
                : `Delete subscription "${confirmAction?.name}"?`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel />
            <AlertDialogAction onClick={runConfirmedAction}>
              {confirmAction?.kind === "rotate" ? "Rotate" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
