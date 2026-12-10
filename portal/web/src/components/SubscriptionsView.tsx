import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  CopyPlus,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  KeyRound,
  Link2,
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
  templatesApi,
  type AvailableRuleSet,
  type RuleProfileSummary,
  type Run,
  type SubNodeRef,
  type SubSelection,
  type SubscriptionView,
  type TemplateDefaults,
  type TemplateSummary,
} from "../api.js";
import { BUILTIN_DAE_TEMPLATE, BUILTIN_MIHOMO_TEMPLATE, BUILTIN_SINGBOX_TEMPLATE, TEMPLATES_PREFIX } from "../explorer.js";
import { applyRoutingDoc, parseRoutingDoc, serializeRoutingDoc, type RoutingDoc } from "../routing-editor.js";
import { RoutingEditor } from "./RoutingEditor.js";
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
  ruleSets?: AvailableRuleSet[];
  templates?: TemplateSummary[];
  defaultTemplates?: TemplateDefaults;
  nodes: SubNodeRef[];
  tags: string[];
  subscriptions: SubscriptionView[];
}

const INHERIT_TEMPLATE = "__inherit__";

function shortTemplateLabel(path: string): string {
  if (path === BUILTIN_MIHOMO_TEMPLATE) return "base/mihomo.yaml (built-in)";
  if (path === BUILTIN_SINGBOX_TEMPLATE) return "base/singbox.json (built-in)";
  if (path === BUILTIN_DAE_TEMPLATE) return "base/dae.dae (built-in)";
  return path.startsWith(TEMPLATES_PREFIX) ? path.slice(TEMPLATES_PREFIX.length) : path;
}

function clashDeepLink(url: string, name: string): string {
  return `clash://install-config?url=${encodeURIComponent(url)}&name=${encodeURIComponent(name)}`;
}

function singboxDeepLink(url: string, name: string): string {
  return `sing-box://import-remote-profile?url=${encodeURIComponent(url)}#${encodeURIComponent(name)}`;
}

function starterRoutingDoc(): RoutingDoc {
  return {
    groups: [
      { name: "Proxy", type: "select", members: ["Auto"], include: ".*" },
      { name: "Auto", type: "url-test", include: ".*" },
    ],
    rules: [{ matcher: "ip_is_private", values: [], target: "DIRECT" }],
    final: "Proxy",
  };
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

export interface SubscriptionsViewProps {
  onOpenTemplates?: (templatePath?: string) => void;
}

export function SubscriptionsView({ onOpenTemplates }: SubscriptionsViewProps) {
  const [data, setData] = useState<SubscriptionsData>();
  const [error, setError] = useState<string>();
  const [preview, setPreview] = useState<{ name: string; format: "mihomo" | "singbox" | "dae"; content: string }>();
  const [qrState, setQrState] = useState<{
    name: string;
    format: "auto" | "mihomo" | "singbox" | "dae";
    links: { auto?: string; mihomo: string; singbox: string; dae?: string };
    dataUrl?: string;
  }>();
  const [editing, setEditing] = useState<SubscriptionView | "new">();
  const [confirmAction, setConfirmAction] = useState<{ kind: "rotate" | "delete"; name: string }>();
  const [defaultsBusy, setDefaultsBusy] = useState<"mihomo" | "singbox" | "dae" | undefined>();

  const [runs, setRuns] = useState<Run[]>([]);
  const [checkingSubs, setCheckingSubs] = useState<Record<string, boolean>>({});
  const [checkDetail, setCheckDetail] = useState<{ name: string; run: Run }>();
  const mountedRef = useRef(true);

  const [fName, setFName] = useState("");
  const [fCopyFrom, setFCopyFrom] = useState<string>("__blank__");
  const [fNodeMode, setFNodeMode] = useState<"all" | "custom">("all");
  const [fTags, setFTags] = useState<string[]>([]);
  const [fNames, setFNames] = useState<string[]>([]);
  const [fInclude, setFInclude] = useState("");
  const [fExclude, setFExclude] = useState("");
  const [fShowRegex, setFShowRegex] = useState(false);
  const [fMihomoTemplate, setFMihomoTemplate] = useState<string>(INHERIT_TEMPLATE);
  const [fSingboxTemplate, setFSingboxTemplate] = useState<string>(INHERIT_TEMPLATE);
  const [fDaeTemplate, setFDaeTemplate] = useState<string>(INHERIT_TEMPLATE);
  const [fRoutingDoc, setFRoutingDoc] = useState<RoutingDoc>(() => starterRoutingDoc());
  const [fOrigRoutingYaml, setFOrigRoutingYaml] = useState<string>();
  const [fRoutingUnsupported, setFRoutingUnsupported] = useState<string>();
  const [fBusy, setFBusy] = useState(false);

  const availableRuleSets = useMemo<AvailableRuleSet[]>(() => data?.ruleSets ?? [], [data?.ruleSets]);
  const mihomoTemplates = useMemo<TemplateSummary[]>(
    () => (data?.templates ?? []).filter((t) => t.client === "mihomo"),
    [data?.templates],
  );
  const singboxTemplates = useMemo<TemplateSummary[]>(
    () => (data?.templates ?? []).filter((t) => t.client === "singbox"),
    [data?.templates],
  );
  const daeTemplates = useMemo<TemplateSummary[]>(
    () => (data?.templates ?? []).filter((t) => t.client === "dae"),
    [data?.templates],
  );
  const effectiveDefaultMihomo = data?.defaultTemplates?.mihomo || BUILTIN_MIHOMO_TEMPLATE;
  const effectiveDefaultSingbox = data?.defaultTemplates?.singbox || BUILTIN_SINGBOX_TEMPLATE;
  const effectiveDefaultDae = data?.defaultTemplates?.dae || BUILTIN_DAE_TEMPLATE;
  const activeSingboxTemplate =
    fSingboxTemplate === INHERIT_TEMPLATE ? effectiveDefaultSingbox : fSingboxTemplate;
  const availableEndpoints = useMemo(
    () => singboxTemplates.find((t) => t.path === activeSingboxTemplate)?.endpoints ?? [],
    [singboxTemplates, activeSingboxTemplate],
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

  async function loadChecks() {
    try {
      const r = await checkApi.runs();
      if (mountedRef.current) setRuns(r.runs);
    } catch {
      // ignore if check history is unavailable
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    load();
    loadChecks();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!qrState) return;
    let cancelled = false;
    const url =
      qrState.format === "auto"
        ? (qrState.links.auto ?? qrState.links.mihomo)
        : qrState.format === "mihomo"
          ? qrState.links.mihomo
          : qrState.format === "dae"
            ? (qrState.links.dae ?? qrState.links.mihomo)
            : qrState.links.singbox;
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
  }, [qrState?.name, qrState?.format, qrState?.links.auto, qrState?.links.mihomo, qrState?.links.singbox, qrState?.links.dae]);

  function findLatestRun(name: string): Run | undefined {
    const localTitle = `verify: ${name}`;
    const legacyTitle = `Check subscription: ${name}`;
    return runs.find((r) => r.name === localTitle || r.display_title === legacyTitle);
  }

  function subCheckState(name: string) {
    if (checkingSubs[name]) {
      return { label: "Checking…", variant: "info" as const, busy: true, run: undefined as Run | undefined };
    }
    const run = findLatestRun(name);
    if (!run) return undefined;
    if (run.status !== "completed") {
      return { label: `Checking (${run.status})…`, variant: "info" as const, busy: true, run };
    }
    if (run.conclusion === "success") {
      return { label: "Check ✓", variant: "success" as const, busy: false, run };
    }
    if (run.conclusion === "skipped") {
      return { label: "Check skipped", variant: "warning" as const, busy: false, run };
    }
    return { label: `Check ${run.conclusion ?? "failed"}`, variant: "destructive" as const, busy: false, run };
  }

  async function startCheck(name: string) {
    setError(undefined);
    setCheckingSubs((prev) => ({ ...prev, [name]: true }));
    try {
      const res = await checkApi.start("subscription", name);
      if (!mountedRef.current) return;
      if (res.run) {
        const run = res.run;
        setRuns((prev) => [run, ...prev.filter((x) => x.id !== run.id)].slice(0, 20));
        setCheckDetail((prev) => (prev?.name === name ? { name, run } : prev));
        if (run.conclusion === "success") {
          toast.success(`sing-box & mihomo check passed for "${name}"`);
        } else if (run.conclusion === "skipped") {
          toast.warning(`Check skipped for "${name}" (no local checker binaries available)`);
          setCheckDetail({ name, run });
        } else {
          toast.error(`Check failed for "${name}"`);
          setCheckDetail({ name, run });
        }
      } else {
        await loadChecks();
      }
    } catch (e) {
      if (mountedRef.current) {
        const msg = (e as Error).message;
        setError(msg);
        toast.error(`Check for "${name}" failed to start: ${msg}`);
      }
    } finally {
      if (mountedRef.current) {
        setCheckingSubs((prev) => ({ ...prev, [name]: false }));
      }
    }
  }

  function loadRoutingIntoForm(rawYaml?: string) {
    setFOrigRoutingYaml(rawYaml);
    if (!rawYaml) {
      setFRoutingDoc(starterRoutingDoc());
      setFRoutingUnsupported(undefined);
      return;
    }
    const parsed = parseRoutingDoc(rawYaml);
    if (parsed.ok) {
      setFRoutingDoc(parsed.doc);
      setFRoutingUnsupported(undefined);
    } else {
      setFRoutingDoc(starterRoutingDoc());
      setFRoutingUnsupported(parsed.error);
    }
  }

  function applySourceSub(src: SubscriptionView) {
    const hasFilter = !!(
      src.nodes?.tags?.length ||
      src.nodes?.names?.length ||
      src.nodes?.include ||
      src.nodes?.exclude
    );
    setFNodeMode(hasFilter ? "custom" : "all");
    setFTags([...(src.nodes?.tags ?? [])]);
    setFNames([...(src.nodes?.names ?? [])]);
    setFInclude(src.nodes?.include ?? "");
    setFExclude(src.nodes?.exclude ?? "");
    setFShowRegex(!!(src.nodes?.include || src.nodes?.exclude));
    setFMihomoTemplate(src.mihomoTemplate ?? INHERIT_TEMPLATE);
    setFSingboxTemplate(src.singboxTemplate ?? INHERIT_TEMPLATE);
    setFDaeTemplate(src.daeTemplate ?? INHERIT_TEMPLATE);
    loadRoutingIntoForm(src.routingYaml);
  }

  function openNew(duplicateFrom?: SubscriptionView) {
    setEditing("new");
    if (duplicateFrom) {
      setFName(`${duplicateFrom.name}-copy`);
      setFCopyFrom(duplicateFrom.name);
      applySourceSub(duplicateFrom);
    } else {
      setFName("");
      setFCopyFrom("__blank__");
      setFNodeMode("all");
      setFTags([]);
      setFNames([]);
      setFInclude("");
      setFExclude("");
      setFShowRegex(false);
      setFMihomoTemplate(INHERIT_TEMPLATE);
      setFSingboxTemplate(INHERIT_TEMPLATE);
      setFDaeTemplate(INHERIT_TEMPLATE);
      loadRoutingIntoForm(undefined);
    }
  }

  function openEdit(s: SubscriptionView) {
    setEditing(s);
    setFName(s.name);
    setFCopyFrom("__blank__");
    applySourceSub(s);
  }

  function onSelectCopyFrom(val: string) {
    setFCopyFrom(val);
    if (val === "__blank__") {
      setFNodeMode("all");
      setFTags([]);
      setFNames([]);
      setFInclude("");
      setFExclude("");
      setFShowRegex(false);
      setFMihomoTemplate(INHERIT_TEMPLATE);
      setFSingboxTemplate(INHERIT_TEMPLATE);
      setFDaeTemplate(INHERIT_TEMPLATE);
      loadRoutingIntoForm(undefined);
      return;
    }
    const src = data?.subscriptions.find((s) => s.name === val);
    if (src) applySourceSub(src);
  }

  async function updateGlobalDefault(client: "mihomo" | "singbox" | "dae", value: string) {
    const builtInPath =
      client === "mihomo"
        ? BUILTIN_MIHOMO_TEMPLATE
        : client === "singbox"
          ? BUILTIN_SINGBOX_TEMPLATE
          : BUILTIN_DAE_TEMPLATE;
    const nextVal = value === builtInPath ? null : value;
    setDefaultsBusy(client);
    setError(undefined);
    try {
      await templatesApi.updateDefaults(
        client === "mihomo" ? { mihomo: nextVal } : client === "singbox" ? { singbox: nextVal } : { dae: nextVal },
      );
      await load();
      toast.success(
        `Updated global default ${client === "mihomo" ? "Mihomo" : client === "singbox" ? "sing-box" : "dae"} template to ${shortTemplateLabel(value)}`,
      );
    } catch (e) {
      const msg = (e as Error).message;
      setError(msg);
      toast.error(msg);
    } finally {
      setDefaultsBusy(undefined);
    }
  }

  function toggleArr(arr: string[], setter: (next: string[]) => void, val: string) {
    setter(arr.includes(val) ? arr.filter((x) => x !== val) : [...arr, val]);
  }

  async function saveForm() {
    if (!editing || liveMatch.error) return;
    setFBusy(true);
    setError(undefined);
    try {
      const routingYaml = fRoutingUnsupported
        ? fOrigRoutingYaml
        : fOrigRoutingYaml
          ? applyRoutingDoc(fOrigRoutingYaml, fRoutingDoc)
          : serializeRoutingDoc(fRoutingDoc);
      const mihomoTemplate = fMihomoTemplate === INHERIT_TEMPLATE ? null : fMihomoTemplate;
      const singboxTemplate = fSingboxTemplate === INHERIT_TEMPLATE ? null : fSingboxTemplate;
      const daeTemplate = fDaeTemplate === INHERIT_TEMPLATE ? null : fDaeTemplate;
      if (editing === "new") {
        await subsApi.create(fName.trim(), {
          routingYaml,
          nodes: draftFilter,
          mihomoTemplate,
          singboxTemplate,
          daeTemplate,
        });
        toast.success(`Created subscription "${fName.trim()}"`);
      } else {
        await subsApi.update(editing.name, {
          rules: editing.rules,
          routingYaml,
          nodes: draftFilter,
          mihomoTemplate,
          singboxTemplate,
          daeTemplate,
          baseVersion: editing.version,
        });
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

  async function openPreview(name: string, format: "mihomo" | "singbox" | "dae") {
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
              Each subscription defines its own <strong>Nodes</strong>, <strong>Templates</strong>, and <strong>Routing</strong> rules, and serves live Mihomo, sing-box &amp; dae URLs and QR codes.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {onOpenTemplates && (
              <Button variant="outline" size="sm" onClick={() => onOpenTemplates()}>
                <FileCode2 className="h-3.5 w-3.5" />
                Manage Templates
              </Button>
            )}
            <Button size="sm" onClick={() => openNew()}>
              <Plus className="h-3.5 w-3.5" />
              New Subscription
            </Button>
          </div>
        </div>

        {/* Global Default Templates */}
        <div className="rounded-lg border bg-card px-3 py-3 sm:px-4">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold">Global Default Templates</h3>
              <p className="text-[11px] text-muted-foreground">
                Used by subscriptions that do not override a client template. Built-in base templates are read-only; duplicate them in{" "}
                <code className="rounded bg-muted px-1 py-0.5">templates/</code> to customize.
              </p>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-medium text-muted-foreground">Mihomo default (.yaml)</label>
              <div className="flex items-center gap-1.5">
                <Select
                  value={effectiveDefaultMihomo}
                  disabled={defaultsBusy === "mihomo"}
                  onValueChange={(v) => void updateGlobalDefault("mihomo", v)}
                >
                  <SelectTrigger className="h-8 flex-1 font-mono text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {mihomoTemplates.map((t) => (
                      <SelectItem key={t.path} value={t.path} className="font-mono text-xs">
                        {shortTemplateLabel(t.path)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {onOpenTemplates && (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-xs"
                    className="h-8 w-8 shrink-0"
                    title={`Open ${effectiveDefaultMihomo}`}
                    aria-label={`Open ${effectiveDefaultMihomo}`}
                    onClick={() => onOpenTemplates(effectiveDefaultMihomo)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-medium text-muted-foreground">sing-box default (.json)</label>
              <div className="flex items-center gap-1.5">
                <Select
                  value={effectiveDefaultSingbox}
                  disabled={defaultsBusy === "singbox"}
                  onValueChange={(v) => void updateGlobalDefault("singbox", v)}
                >
                  <SelectTrigger className="h-8 flex-1 font-mono text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {singboxTemplates.map((t) => (
                      <SelectItem key={t.path} value={t.path} className="font-mono text-xs">
                        {shortTemplateLabel(t.path)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {onOpenTemplates && (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-xs"
                    className="h-8 w-8 shrink-0"
                    title={`Open ${effectiveDefaultSingbox}`}
                    aria-label={`Open ${effectiveDefaultSingbox}`}
                    onClick={() => onOpenTemplates(effectiveDefaultSingbox)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-medium text-muted-foreground">dae / honk-core default (.dae)</label>
              <div className="flex items-center gap-1.5">
                <Select
                  value={effectiveDefaultDae}
                  disabled={defaultsBusy === "dae"}
                  onValueChange={(v) => void updateGlobalDefault("dae", v)}
                >
                  <SelectTrigger className="h-8 flex-1 font-mono text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {daeTemplates.map((t) => (
                      <SelectItem key={t.path} value={t.path} className="font-mono text-xs">
                        {shortTemplateLabel(t.path)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {onOpenTemplates && (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-xs"
                    className="h-8 w-8 shrink-0"
                    title={`Open ${effectiveDefaultDae}`}
                    aria-label={`Open ${effectiveDefaultDae}`}
                    onClick={() => onOpenTemplates(effectiveDefaultDae)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-2.5">
          {data?.subscriptions.map((s) => {
            const chk = subCheckState(s.name);
            const rs = s.routingSummary;
            const rsRuleSets = rs?.ruleSets ?? [];
            const rsGroups = rs?.groups ?? [];
            const missingRuleSets = rsRuleSets.filter((x) => x.kind === "missing");
            return (
              <div
                key={s.name}
                className={`flex flex-wrap items-start justify-between gap-3 rounded-lg border bg-card px-3 py-3 sm:px-4 ${s.error || rs?.error || missingRuleSets.length > 0 ? "border-destructive/60" : ""}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                    <strong className="text-sm">{s.name}</strong>
                    <Badge variant={s.matched.length > 0 ? "success" : "warning"}>{s.matched.length} nodes</Badge>
                    {rs && !rs.error && (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {rsGroups.length} groups · {rs.ruleCount} rules · {rsRuleSets.length} rule sets
                      </Badge>
                    )}
                    {rs?.final && (
                      <Badge variant="secondary" className="font-mono text-[10px]">
                        final → {rs.final}
                      </Badge>
                    )}
                    {missingRuleSets.length > 0 && (
                      <Badge variant="destructive" className="gap-1 text-[10px]">
                        <AlertTriangle className="h-2.5 w-2.5" />
                        {missingRuleSets.length} missing rule set
                      </Badge>
                    )}
                    {chk &&
                      (chk.run ? (
                        <button
                          type="button"
                          className="cursor-pointer"
                          title="Click to inspect sing-box & mihomo check output"
                          onClick={() => setCheckDetail({ name: s.name, run: chk.run! })}
                        >
                          <Badge variant={chk.variant}>{chk.label}</Badge>
                        </button>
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
                    {rs?.error && rs.error !== s.error && <span className="text-destructive"> · {rs.error}</span>}
                  </p>

                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span>Templates:</span>
                    <Badge
                      variant={s.mihomoTemplate ? "secondary" : "outline"}
                      className="font-mono text-[10px]"
                      title={
                        s.mihomoTemplate
                          ? `Per-subscription Mihomo template override: ${s.mihomoTemplate}`
                          : `Inheriting global default Mihomo template: ${s.effectiveTemplates?.mihomo ?? effectiveDefaultMihomo}`
                      }
                    >
                      M: {shortTemplateLabel(s.effectiveTemplates?.mihomo ?? effectiveDefaultMihomo)}
                      {s.mihomoTemplate ? " (custom)" : " (default)"}
                    </Badge>
                    <Badge
                      variant={s.singboxTemplate ? "secondary" : "outline"}
                      className="font-mono text-[10px]"
                      title={
                        s.singboxTemplate
                          ? `Per-subscription sing-box template override: ${s.singboxTemplate}`
                          : `Inheriting global default sing-box template: ${s.effectiveTemplates?.singbox ?? effectiveDefaultSingbox}`
                      }
                    >
                      S: {shortTemplateLabel(s.effectiveTemplates?.singbox ?? effectiveDefaultSingbox)}
                      {s.singboxTemplate ? " (custom)" : " (default)"}
                    </Badge>
                    <Badge
                      variant={s.daeTemplate ? "secondary" : "outline"}
                      className="font-mono text-[10px]"
                      title={
                        s.daeTemplate
                          ? `Per-subscription dae template override: ${s.daeTemplate}`
                          : `Inheriting global default dae template: ${s.effectiveTemplates?.dae ?? effectiveDefaultDae}`
                      }
                    >
                      D: {shortTemplateLabel(s.effectiveTemplates?.dae ?? effectiveDefaultDae)}
                      {s.daeTemplate ? " (custom)" : " (default)"}
                    </Badge>
                  </div>

                  {rs && rsRuleSets.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1">
                      {rsRuleSets.slice(0, 10).map((item) => (
                        <Badge
                          key={item.name}
                          variant={item.kind === "missing" ? "destructive" : "outline"}
                          className="gap-1 font-mono text-[10px]"
                        >
                          <span>{item.name}</span>
                          <span className="opacity-70">
                            {item.kind === "local" ? "L" : item.kind === "remote" ? "R" : item.kind === "inline" ? "in" : "missing"}
                          </span>
                        </Badge>
                      ))}
                      {rsRuleSets.length > 10 && (
                        <span className="text-[11px] text-muted-foreground">+{rsRuleSets.length - 10}</span>
                      )}
                    </div>
                  )}

                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {s.links && (
                      <>
                        {s.links.auto && (
                          <Button
                            variant="secondary"
                            size="xs"
                            title="Universal URL — auto-detects Mihomo / sing-box / dae from client User-Agent (or ?target=mihomo|singbox|dae)"
                            onClick={() => copy(s.links!.auto!, `${s.name} Auto URL`)}
                          >
                            <Link2 className="h-3 w-3" />
                            Auto URL
                          </Button>
                        )}
                        <Button variant="outline" size="xs" onClick={() => copy(s.links!.mihomo, `${s.name} Mihomo URL`)}>
                          <Copy className="h-3 w-3" />
                          Mihomo URL
                        </Button>
                        <Button variant="outline" size="xs" onClick={() => copy(s.links!.singbox, `${s.name} sing-box URL`)}>
                          <Copy className="h-3 w-3" />
                          sing-box URL
                        </Button>
                        {s.links.dae && (
                          <Button variant="outline" size="xs" onClick={() => copy(s.links!.dae!, `${s.name} dae URL`)}>
                            <Copy className="h-3 w-3" />
                            dae URL
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="xs"
                          asChild
                          title="One-click import into Clash Verge / Mihomo Party / FlClash / Stash"
                        >
                          <a href={clashDeepLink(s.links.mihomo, s.name)}>
                            <Download className="h-3 w-3" />
                            Import Clash
                          </a>
                        </Button>
                        <Button
                          variant="outline"
                          size="xs"
                          asChild
                          title="One-click import into sing-box (SFI / SFM / SFA / SFT)"
                        >
                          <a href={singboxDeepLink(s.links.singbox, s.name)}>
                            <Download className="h-3 w-3" />
                            Import sing-box
                          </a>
                        </Button>
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() =>
                            setQrState({
                              name: s.name,
                              format: s.links!.auto ? "auto" : "mihomo",
                              links: s.links!,
                            })
                          }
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
                    <Button variant="ghost" size="xs" onClick={() => openPreview(s.name, "dae")}>
                      <Eye className="h-3 w-3" />
                      Preview dae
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
                    title="Duplicate subscription"
                    aria-label={`Duplicate ${s.name}`}
                    onClick={() => openNew(s)}
                  >
                    <CopyPlus className="h-3.5 w-3.5" />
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
                Click <strong>New Subscription</strong> to pick your nodes, configure routing rules, and get a ready-to-scan link.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Unified Visual Subscription + Routing Editor */}
      <Dialog open={!!editing} onOpenChange={(open) => !open && setEditing(undefined)}>
        <DialogContent className="max-h-[92dvh] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing === "new" ? "New Subscription" : `Edit Subscription · ${fName}`}</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-5">
            {editing === "new" && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label className="text-xs font-semibold">1. Subscription name</label>
                  <Input value={fName} onChange={(e) => setFName(e.target.value)} placeholder="e.g. phone, mac, home" autoFocus />
                </div>
                {(data?.subscriptions.length ?? 0) > 0 && (
                  <div className="flex flex-col gap-1.5">
                    <label className="text-xs font-semibold">Start from (optional)</label>
                    <Select value={fCopyFrom} onValueChange={onSelectCopyFrom}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__blank__">Blank starter (Proxy + Auto)</SelectItem>
                        {data!.subscriptions.map((s) => (
                          <SelectItem key={s.name} value={s.name}>
                            Copy from "{s.name}"
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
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

            <div className="flex flex-col gap-2 border-t pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-semibold">
                  {editing === "new" ? "3. Templates" : "2. Templates"}
                </label>
                {onOpenTemplates && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setEditing(undefined);
                      onOpenTemplates();
                    }}
                  >
                    <FileCode2 className="h-3 w-3" />
                    Manage Templates
                  </Button>
                )}
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-medium text-muted-foreground">Mihomo template (.yaml)</label>
                  <Select value={fMihomoTemplate} onValueChange={setFMihomoTemplate}>
                    <SelectTrigger className="h-8 font-mono text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={INHERIT_TEMPLATE} className="text-xs">
                        Inherit global default ({shortTemplateLabel(effectiveDefaultMihomo)})
                      </SelectItem>
                      {mihomoTemplates.map((t) => (
                        <SelectItem key={t.path} value={t.path} className="font-mono text-xs">
                          {shortTemplateLabel(t.path)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-medium text-muted-foreground">sing-box template (.json)</label>
                  <Select value={fSingboxTemplate} onValueChange={setFSingboxTemplate}>
                    <SelectTrigger className="h-8 font-mono text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={INHERIT_TEMPLATE} className="text-xs">
                        Inherit global default ({shortTemplateLabel(effectiveDefaultSingbox)})
                      </SelectItem>
                      {singboxTemplates.map((t) => (
                        <SelectItem key={t.path} value={t.path} className="font-mono text-xs">
                          {shortTemplateLabel(t.path)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-medium text-muted-foreground">dae / honk-core template (.dae)</label>
                  <Select value={fDaeTemplate} onValueChange={setFDaeTemplate}>
                    <SelectTrigger className="h-8 font-mono text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={INHERIT_TEMPLATE} className="text-xs">
                        Inherit global default ({shortTemplateLabel(effectiveDefaultDae)})
                      </SelectItem>
                      {daeTemplates.map((t) => (
                        <SelectItem key={t.path} value={t.path} className="font-mono text-xs">
                          {shortTemplateLabel(t.path)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Leave on <strong>Inherit global default</strong> to track the global setting, or pick a specific template (including pinning the built-in base) for this subscription alone.
              </p>
            </div>

            <div className="flex flex-col gap-2 border-t pt-4">
              <label className="text-xs font-semibold">
                {editing === "new" ? "4. Routing" : "3. Routing"}
              </label>
              {fRoutingUnsupported ? (
                <div className="flex items-start justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
                  <div className="space-y-1">
                    <div className="font-medium text-amber-800 dark:text-amber-300">
                      Existing routing uses unsupported syntax
                    </div>
                    <div className="text-muted-foreground">{fRoutingUnsupported}</div>
                    <div className="text-muted-foreground">
                      Saving keeps the existing routing untouched, or reset to the visual starter below.
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      setFRoutingUnsupported(undefined);
                      setFOrigRoutingYaml(undefined);
                      setFRoutingDoc(starterRoutingDoc());
                    }}
                  >
                    Reset to starter
                  </Button>
                </div>
              ) : (
                <RoutingEditor
                  doc={fRoutingDoc}
                  availableRuleSets={availableRuleSets}
                  availableEndpoints={availableEndpoints}
                  onChange={setFRoutingDoc}
                />
              )}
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
                {qrState.links.auto && (
                  <button
                    type="button"
                    onClick={() => setQrState((prev) => (prev ? { ...prev, format: "auto" } : prev))}
                    className={cn(
                      "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
                      qrState.format === "auto" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Auto (UA)
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setQrState((prev) => (prev ? { ...prev, format: "mihomo" } : prev))}
                  className={cn(
                    "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
                    qrState.format === "mihomo" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Mihomo / Clash
                </button>
                <button
                  type="button"
                  onClick={() => setQrState((prev) => (prev ? { ...prev, format: "singbox" } : prev))}
                  className={cn(
                    "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
                    qrState.format === "singbox" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  sing-box
                </button>
                {qrState.links.dae && (
                  <button
                    type="button"
                    onClick={() => setQrState((prev) => (prev ? { ...prev, format: "dae" } : prev))}
                    className={cn(
                      "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
                      qrState.format === "dae" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    dae
                  </button>
                )}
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
                {qrState.format === "auto"
                  ? (qrState.links.auto ?? qrState.links.mihomo)
                  : qrState.format === "mihomo"
                    ? qrState.links.mihomo
                    : qrState.format === "dae"
                      ? (qrState.links.dae ?? qrState.links.mihomo)
                      : qrState.links.singbox}
              </p>
            </div>
          )}
          <DialogFooter>
            {qrState && qrState.format !== "auto" && qrState.format !== "dae" && (
              <Button variant="outline" size="sm" asChild>
                <a
                  href={
                    qrState.format === "mihomo"
                      ? clashDeepLink(qrState.links.mihomo, qrState.name)
                      : singboxDeepLink(qrState.links.singbox, qrState.name)
                  }
                >
                  <Download className="h-3.5 w-3.5" />
                  Open in App
                </a>
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                qrState &&
                copy(
                  qrState.format === "auto"
                    ? (qrState.links.auto ?? qrState.links.mihomo)
                    : qrState.format === "mihomo"
                      ? qrState.links.mihomo
                      : qrState.format === "dae"
                        ? (qrState.links.dae ?? qrState.links.mihomo)
                        : qrState.links.singbox,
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

      <Dialog open={!!checkDetail} onOpenChange={(open) => !open && setCheckDetail(undefined)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <span>Check Results · {checkDetail?.name}</span>
              {checkDetail?.run.conclusion && (
                <Badge
                  variant={
                    checkDetail.run.conclusion === "success"
                      ? "success"
                      : checkDetail.run.conclusion === "skipped"
                        ? "warning"
                        : "destructive"
                  }
                >
                  {checkDetail.run.conclusion}
                </Badge>
              )}
            </DialogTitle>
          </DialogHeader>
          {checkDetail && (
            <div className="flex flex-col gap-3">
              <div className="text-[11px] text-muted-foreground">
                Ran at {new Date(checkDetail.run.updated_at || checkDetail.run.created_at).toLocaleString()}
              </div>
              {checkDetail.run.results && checkDetail.run.results.length > 0 ? (
                checkDetail.run.results.map((item) => (
                  <div key={item.tool} className="flex flex-col gap-1.5 rounded-md border p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-semibold">{item.tool}</span>
                      <Badge variant={!item.available ? "warning" : item.ok ? "success" : "destructive"}>
                        {!item.available ? "not installed" : item.ok ? "passed" : "failed"}
                      </Badge>
                    </div>
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-zinc-950 p-2.5 font-mono text-[11px] text-zinc-100">
                      {item.output || "(no output)"}
                    </pre>
                  </div>
                ))
              ) : (
                <p className="text-xs text-muted-foreground">No per-tool output recorded for this run.</p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              disabled={!checkDetail || !!checkingSubs[checkDetail.name]}
              onClick={() => checkDetail && startCheck(checkDetail.name)}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {checkDetail && checkingSubs[checkDetail.name] ? "Checking…" : "Re-run"}
            </Button>
            <Button size="sm" onClick={() => setCheckDetail(undefined)}>
              Close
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
