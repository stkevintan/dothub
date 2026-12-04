import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  KeyRound,
  Pencil,
  Plus,
  QrCode,
  Trash2,
} from "lucide-react";
import QRCode from "qrcode";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  checkApi,
  subsApi,
  type RuleProfileSummary,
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
import { cn } from "../lib/utils.js";

interface SubscriptionsData {
  rules: string[];
  ruleSummaries?: RuleProfileSummary[];
  nodes: SubNodeRef[];
  tags: string[];
  subscriptions: SubscriptionView[];
}

function fmtFilter(f?: SubSelection): string {
  if (!f) return "All enabled nodes";
  const parts: string[] = [];
  if (f.names?.length) parts.push(`nodes: ${f.names.join(", ")}`);
  if (f.tags?.length) parts.push(`tags: ${f.tags.join(", ")}`);
  if (f.include) parts.push(`include /${f.include}/`);
  if (f.exclude) parts.push(`exclude /${f.exclude}/`);
  return parts.length ? parts.join(" · ") : "All enabled nodes";
}

function matchPreviewNodes(
  all: SubNodeRef[],
  sel?: SubSelection,
): { nodes: SubNodeRef[]; error?: string } {
  if (!sel || (!sel.names?.length && !sel.tags?.length && !sel.include && !sel.exclude)) {
    return { nodes: all };
  }
  let inc: RegExp | undefined;
  let exc: RegExp | undefined;
  try {
    if (sel.include) inc = new RegExp(sel.include);
  } catch (e) {
    return { nodes: [], error: `Include regex: ${(e as Error).message}` };
  }
  try {
    if (sel.exclude) exc = new RegExp(sel.exclude);
  } catch (e) {
    return { nodes: [], error: `Exclude regex: ${(e as Error).message}` };
  }
  const names = new Set(sel.names ?? []);
  const tags = new Set(sel.tags ?? []);
  const base = !names.size && !tags.size && !inc;
  const hasTag = (n: SubNodeRef) => !!tags.size && (n.tags ?? []).some((t) => tags.has(t));
  const nodes = all.filter((n) => (base || names.has(n.name) || hasTag(n) || inc?.test(n.name)) && !exc?.test(n.name));
  return { nodes };
}

function RuleSummaryBox({
  summary,
  ruleName,
  onOpenRule,
}: {
  summary?: RuleProfileSummary;
  ruleName: string;
  onOpenRule?: (ruleName: string) => void;
}) {
  if (!summary) {
    return (
      <div className="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
        Using <span className="font-mono">rules/{ruleName}.yaml</span>
      </div>
    );
  }
  if (summary.error) {
    return (
      <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="font-medium">rules/{summary.name}.yaml has an error</div>
          <div className="mt-0.5 break-all text-[11px]">{summary.error}</div>
        </div>
      </div>
    );
  }
  const missing = summary.ruleSets.filter((rs) => rs.kind === "missing");
  return (
    <div className="rounded-md border bg-muted/20 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-foreground">Routing summary</span>
          <Badge variant="outline" className="font-mono text-[10px]">
            {summary.groups.length} groups
          </Badge>
          <Badge variant="outline" className="font-mono text-[10px]">
            {summary.ruleCount} rules
          </Badge>
          {summary.final && (
            <Badge variant="secondary" className="font-mono text-[10px]">
              final → {summary.final}
            </Badge>
          )}
        </div>
        {onOpenRule && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => onOpenRule(summary.name)}
          >
            <ExternalLink className="h-3 w-3" />
            Edit routing
          </Button>
        )}
      </div>

      {summary.groups.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          <span className="mr-1 text-[11px] text-muted-foreground">Groups:</span>
          {summary.groups.map((g) => (
            <Badge key={g.name} variant="secondary" className="font-mono text-[10px]" title={`${g.name} (${g.type})`}>
              {g.name}
            </Badge>
          ))}
        </div>
      )}

      {summary.ruleSets.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          <span className="mr-1 text-[11px] text-muted-foreground">Rule sets:</span>
          {summary.ruleSets.map((rs) => (
            <Badge
              key={rs.name}
              variant={rs.kind === "missing" ? "destructive" : "outline"}
              className="gap-1 font-mono text-[10px]"
              title={
                rs.kind === "missing"
                  ? `rule-sets/${rs.name}.yaml not found`
                  : `${rs.name} (${rs.kind})`
              }
            >
              <span>{rs.name}</span>
              <span className="opacity-70">
                {rs.kind === "local" ? "L" : rs.kind === "remote" ? "R" : rs.kind === "inline" ? "in" : "missing"}
              </span>
            </Badge>
          ))}
        </div>
      )}

      {missing.length > 0 && (
        <p className="mt-2 flex items-center gap-1 text-[11px] text-destructive">
          <AlertTriangle className="h-3 w-3 shrink-0" />
          Missing {missing.length} rule set(s): {missing.map((m) => m.name).join(", ")}
        </p>
      )}
    </div>
  );
}

export function SubscriptionsView({ onOpenRule }: { onOpenRule?: (ruleName: string) => void }) {
  const [data, setData] = useState<SubscriptionsData>();
  const [error, setError] = useState<string>();
  const [preview, setPreview] = useState<{ name: string; format: "mihomo" | "singbox"; content: string }>();
  const [qrState, setQrState] = useState<{
    name: string;
    format: "mihomo" | "singbox";
    links: { mihomo: string; singbox: string };
    dataUrl?: string;
  }>();
  const [editing, setEditing] = useState<SubscriptionView | "new">();
  const [confirmAction, setConfirmAction] = useState<{ kind: "rotate" | "delete"; name: string }>();

  const [runs, setRuns] = useState<Run[]>([]);
  const [requestedAt, setRequestedAt] = useState<Record<string, number>>({});
  const requestedAtRef = useRef<Record<string, number>>({});
  const pollRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(true);

  const [fName, setFName] = useState("");
  const [fRules, setFRules] = useState("default");
  const [fNodeMode, setFNodeMode] = useState<"all" | "custom">("all");
  const [fTags, setFTags] = useState<string[]>([]);
  const [fNames, setFNames] = useState<string[]>([]);
  const [fInclude, setFInclude] = useState("");
  const [fExclude, setFExclude] = useState("");
  const [fShowRegex, setFShowRegex] = useState(false);
  const [fBusy, setFBusy] = useState(false);

  const summaryByRule = useMemo(
    () => new Map((data?.ruleSummaries ?? []).map((s) => [s.name, s])),
    [data?.ruleSummaries],
  );

  const draftFilter = useMemo<SubSelection | undefined>(() => {
    if (fNodeMode === "all") return undefined;
    const filter: SubSelection = {};
    if (fTags.length) filter.tags = fTags;
    if (fNames.length) filter.names = fNames;
    if (fInclude.trim()) filter.include = fInclude.trim();
    if (fExclude.trim()) filter.exclude = fExclude.trim();
    return Object.keys(filter).length ? filter : undefined;
  }, [fNodeMode, fTags, fNames, fInclude, fExclude]);

  const enabledNodes = useMemo(
    () => (data?.nodes ?? []).filter((n) => n.enabled),
    [data?.nodes],
  );

  const liveMatch = useMemo(
    () => matchPreviewNodes(enabledNodes, draftFilter),
    [enabledNodes, draftFilter],
  );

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

  useEffect(() => {
    if (!qrState) return;
    let cancelled = false;
    const url = qrState.format === "mihomo" ? qrState.links.mihomo : qrState.links.singbox;
    QRCode.toDataURL(url, { width: 240, margin: 2 })
      .then((dataUrl) => {
        if (!cancelled) {
          setQrState((prev) => (prev ? { ...prev, dataUrl } : prev));
        }
      })
      .catch(() => {
        // ignore QR generation failure
      });
    return () => {
      cancelled = true;
    };
  }, [qrState?.name, qrState?.format, qrState?.links.mihomo, qrState?.links.singbox]);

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
    setFRules(data?.rules.includes("default") ? "default" : (data?.rules[0] ?? "default"));
    setFNodeMode("all");
    setFTags([]);
    setFNames([]);
    setFInclude("");
    setFExclude("");
    setFShowRegex(false);
  }

  function openEdit(s: SubscriptionView) {
    const hasFilter = !!(
      s.nodes?.tags?.length ||
      s.nodes?.names?.length ||
      s.nodes?.include ||
      s.nodes?.exclude
    );
    setEditing(s);
    setFName(s.name);
    setFRules(s.rules);
    setFNodeMode(hasFilter ? "custom" : "all");
    setFTags([...(s.nodes?.tags ?? [])]);
    setFNames([...(s.nodes?.names ?? [])]);
    setFInclude(s.nodes?.include ?? "");
    setFExclude(s.nodes?.exclude ?? "");
    setFShowRegex(!!(s.nodes?.include || s.nodes?.exclude));
  }

  function toggleArr(arr: string[], setter: (next: string[]) => void, val: string) {
    setter(arr.includes(val) ? arr.filter((x) => x !== val) : [...arr, val]);
  }

  async function saveForm() {
    if (!editing || liveMatch.error) return;
    setFBusy(true);
    setError(undefined);
    try {
      if (editing === "new") {
        await subsApi.create(fName.trim(), fRules, draftFilter);
        toast.success(`Created subscription "${fName.trim()}"`);
      } else {
        await subsApi.update(editing.name, fRules, draftFilter, editing.version);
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
              Combine your <strong>Nodes</strong> + a <strong>Routing profile</strong> into a live subscription URL or QR code for Mihomo &amp; sing-box.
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
            const rs = summaryByRule.get(s.rules);
            const missingRuleSets = rs?.ruleSets.filter((x) => x.kind === "missing") ?? [];
            return (
              <div
                key={s.name}
                className={`flex flex-wrap items-start justify-between gap-3 rounded-lg border bg-card px-3 py-3 sm:px-4 ${s.error || rs?.error || missingRuleSets.length > 0 ? "border-destructive/60" : ""}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                    <strong className="text-sm">{s.name}</strong>
                    <button
                      type="button"
                      onClick={() => onOpenRule?.(s.rules)}
                      disabled={!onOpenRule}
                      className={cn(onOpenRule && "cursor-pointer hover:opacity-80")}
                      title={onOpenRule ? `Open rules/${s.rules}.yaml` : undefined}
                    >
                      <Badge variant="info">rules/{s.rules}.yaml</Badge>
                    </button>
                    <Badge variant={s.matched.length > 0 ? "success" : "warning"}>{s.matched.length} nodes</Badge>
                    {rs && !rs.error && (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {rs.groups.length} groups · {rs.ruleSets.length} rule sets
                      </Badge>
                    )}
                    {missingRuleSets.length > 0 && (
                      <Badge variant="destructive" className="gap-1 text-[10px]">
                        <AlertTriangle className="h-2.5 w-2.5" />
                        {missingRuleSets.length} missing rule set
                      </Badge>
                    )}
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
                    Nodes: {fmtFilter(s.nodes)}
                    {s.matched.length > 0 && (
                      <span className="text-foreground/80">
                        {" "}
                        ({s.matched.slice(0, 5).join(", ")}
                        {s.matched.length > 5 ? ` +${s.matched.length - 5}` : ""})
                      </span>
                    )}
                    {s.error && <span className="text-destructive"> · {s.error}</span>}
                    {rs?.error && <span className="text-destructive"> · {rs.error}</span>}
                  </p>

                  <div className="mt-2.5 flex flex-wrap gap-1.5">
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
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() => setQrState({ name: s.name, format: "mihomo", links: s.links! })}
                        >
                          <QrCode className="h-3 w-3" />
                          QR Code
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
            <div className="rounded-lg border border-dashed py-8 text-center text-xs text-muted-foreground">
              <p>No subscriptions yet.</p>
              <p className="mt-1">
                Click <strong>New Subscription</strong> to pick your nodes and a routing profile, and get a ready-to-scan link.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* 3-step visual Subscription Assembler */}
      <Dialog open={!!editing} onOpenChange={(open) => !open && setEditing(undefined)}>
        <DialogContent className="max-h-[90dvh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing === "new" ? "Assemble Subscription" : `Edit Subscription · ${fName}`}</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            {editing === "new" && (
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-semibold">1. Subscription name</label>
                <Input value={fName} onChange={(e) => setFName(e.target.value)} placeholder="e.g. phone, mac, home" autoFocus />
              </div>
            )}

            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-semibold">
                  {editing === "new" ? "2. Pick nodes" : "1. Pick nodes"}
                </label>
                <div className="inline-flex rounded-md border bg-muted/40 p-0.5">
                  <button
                    type="button"
                    onClick={() => setFNodeMode("all")}
                    className={cn(
                      "rounded-sm px-2.5 py-1 text-[11px] font-medium transition-colors",
                      fNodeMode === "all" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    All enabled ({enabledNodes.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setFNodeMode("custom")}
                    className={cn(
                      "rounded-sm px-2.5 py-1 text-[11px] font-medium transition-colors",
                      fNodeMode === "custom" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Custom selection
                  </button>
                </div>
              </div>

              {fNodeMode === "custom" && (
                <div className="flex flex-col gap-2.5 rounded-md border bg-muted/15 p-3">
                  {(data?.tags.length ?? 0) > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <span className="text-[11px] font-medium text-muted-foreground">By tags (OR)</span>
                      <div className="flex flex-wrap gap-2.5">
                        {data!.tags.map((t) => (
                          <label key={t} className="flex items-center gap-1.5 text-xs cursor-pointer">
                            <Checkbox checked={fTags.includes(t)} onCheckedChange={() => toggleArr(fTags, setFTags, t)} />
                            <span>{t}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {(data?.nodes.length ?? 0) > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <span className="text-[11px] font-medium text-muted-foreground">Pin specific nodes</span>
                      <div className="flex max-h-36 flex-wrap gap-2.5 overflow-y-auto">
                        {data!.nodes.map((n) => (
                          <label
                            key={n.name}
                            className={cn(
                              "flex items-center gap-1.5 text-xs cursor-pointer",
                              !n.enabled && "text-muted-foreground",
                            )}
                          >
                            <Checkbox checked={fNames.includes(n.name)} onCheckedChange={() => toggleArr(fNames, setFNames, n.name)} />
                            <span>{n.name}</span>
                            {!n.enabled && <span className="text-[10px]">(disabled)</span>}
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="border-t pt-2">
                    <button
                      type="button"
                      onClick={() => setFShowRegex((v) => !v)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground cursor-pointer"
                    >
                      {fShowRegex ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                      Advanced regex filter
                    </button>
                    {fShowRegex && (
                      <div className="mt-2 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <div className="flex flex-col gap-1">
                          <label className="text-[11px] text-muted-foreground">Include regex</label>
                          <Input
                            value={fInclude}
                            onChange={(e) => setFInclude(e.target.value)}
                            placeholder="e.g. HK|JP"
                            className="h-8 font-mono text-xs"
                          />
                        </div>
                        <div className="flex flex-col gap-1">
                          <label className="text-[11px] text-muted-foreground">Exclude regex</label>
                          <Input
                            value={fExclude}
                            onChange={(e) => setFExclude(e.target.value)}
                            placeholder="e.g. test|expired"
                            className="h-8 font-mono text-xs"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Live matched-node preview */}
              <div
                className={cn(
                  "rounded-md border px-3 py-2 text-xs",
                  liveMatch.error
                    ? "border-destructive/50 bg-destructive/10 text-destructive"
                    : liveMatch.nodes.length === 0
                      ? "border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-400"
                      : "bg-muted/20",
                )}
              >
                {liveMatch.error ? (
                  <span>{liveMatch.error}</span>
                ) : liveMatch.nodes.length === 0 ? (
                  <span>0 nodes matched. Add enabled nodes or relax the filter.</span>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      Matched ({liveMatch.nodes.length}):
                    </span>
                    {liveMatch.nodes.slice(0, 12).map((n) => (
                      <Badge key={n.name} variant="secondary" className="text-[10px]">
                        {n.name}
                      </Badge>
                    ))}
                    {liveMatch.nodes.length > 12 && (
                      <span className="text-[11px] text-muted-foreground">+{liveMatch.nodes.length - 12} more</span>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <label className="text-xs font-semibold">
                {editing === "new" ? "3. Choose routing profile" : "2. Choose routing profile"}
              </label>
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
              <RuleSummaryBox
                summary={summaryByRule.get(fRules)}
                ruleName={fRules}
                onOpenRule={
                  onOpenRule
                    ? (name) => {
                        setEditing(undefined);
                        onOpenRule(name);
                      }
                    : undefined
                }
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setEditing(undefined)}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={fBusy || !!liveMatch.error || (editing === "new" && !fName.trim())}
              onClick={saveForm}
            >
              {fBusy ? "Saving…" : editing === "new" ? "Create Subscription" : "Save Changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* QR Code Dialog */}
      <Dialog open={!!qrState} onOpenChange={(open) => !open && setQrState(undefined)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Scan Subscription · {qrState?.name}</DialogTitle>
          </DialogHeader>
          {qrState && (
            <div className="flex flex-col items-center gap-3">
              <div className="inline-flex rounded-md border bg-muted/40 p-0.5">
                <button
                  type="button"
                  onClick={() => setQrState((prev) => (prev ? { ...prev, format: "mihomo" } : prev))}
                  className={cn(
                    "rounded-sm px-3 py-1 text-xs font-medium transition-colors",
                    qrState.format === "mihomo" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Mihomo / Clash
                </button>
                <button
                  type="button"
                  onClick={() => setQrState((prev) => (prev ? { ...prev, format: "singbox" } : prev))}
                  className={cn(
                    "rounded-sm px-3 py-1 text-xs font-medium transition-colors",
                    qrState.format === "singbox" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  sing-box
                </button>
              </div>

              <div className="flex h-60 w-60 items-center justify-center rounded-lg border bg-white p-2">
                {qrState.dataUrl ? (
                  <img
                    src={qrState.dataUrl}
                    alt={`${qrState.name} ${qrState.format} QR code`}
                    className="h-full w-full"
                  />
                ) : (
                  <span className="text-xs text-muted-foreground">Generating…</span>
                )}
              </div>

              <p className="w-full break-all rounded-md border bg-muted/30 p-2 font-mono text-[10px] text-muted-foreground">
                {qrState.format === "mihomo" ? qrState.links.mihomo : qrState.links.singbox}
              </p>
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                qrState &&
                copy(
                  qrState.format === "mihomo" ? qrState.links.mihomo : qrState.links.singbox,
                  `${qrState.name} ${qrState.format} URL`,
                )
              }
            >
              <Copy className="h-3.5 w-3.5" />
              Copy URL
            </Button>
            <Button size="sm" onClick={() => setQrState(undefined)}>
              Done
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
