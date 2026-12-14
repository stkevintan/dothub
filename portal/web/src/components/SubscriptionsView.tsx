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
  Lock,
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
  type SubClient,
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
const ALL_CLIENTS: SubClient[] = ["mihomo", "singbox", "dae"];

const CLIENT_META: Record<SubClient, { label: string; short: string; ext: string; note: string }> = {
  mihomo: { label: "Mihomo", short: "M", ext: ".yaml", note: "Clash Verge / FlClash / Stash" },
  singbox: { label: "sing-box", short: "S", ext: ".json", note: "SFI / SFM / SFA / Tailscale endpoints" },
  dae: { label: "dae", short: "D", ext: ".dae", note: "dae / honk-core transparent proxy" },
};

const CAPABILITY_PRESETS: Array<{ id: string; label: string; clients: SubClient[] }> = [
  { id: "dual", label: "Mihomo + sing-box", clients: ["mihomo", "singbox"] },
  { id: "all", label: "All Clients", clients: ["mihomo", "singbox", "dae"] },
  { id: "singbox", label: "sing-box Only", clients: ["singbox"] },
  { id: "dae", label: "dae Only", clients: ["dae"] },
];

function effectiveClients(sub?: { clients?: SubClient[] }): SubClient[] {
  if (!sub?.clients?.length) return ALL_CLIENTS;
  return ALL_CLIENTS.filter((c) => sub.clients!.includes(c));
}

function sameClientSet(a: SubClient[], b: SubClient[]): boolean {
  return a.length === b.length && a.every((c, i) => c === b[i]);
}

function formatClientsBadge(clients: SubClient[]): string {
  if (clients.length === ALL_CLIENTS.length) return "All clients";
  if (clients.length === 1 && clients[0]) return `${CLIENT_META[clients[0]].label} only`;
  return clients.map((c) => CLIENT_META[c].label).join(" · ");
}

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
  const [preview, setPreview] = useState<{
    name: string;
    clients: SubClient[];
    format: SubClient;
    cache: Partial<Record<SubClient, string>>;
    loading: boolean;
  }>();
  const [subscribeState, setSubscribeState] = useState<{
    name: string;
    clients: SubClient[];
    format: "auto" | SubClient;
    links: { auto?: string; mihomo?: string; singbox?: string; dae?: string };
    dataUrl?: string;
  }>();
  const [editing, setEditing] = useState<SubscriptionView | "new">();
  const [confirmAction, setConfirmAction] = useState<{ kind: "rotate" | "delete"; name: string }>();
  const [defaultsOpen, setDefaultsOpen] = useState(false);
  const [defaultsTab, setDefaultsTab] = useState<SubClient>("mihomo");
  const [defaultsBusy, setDefaultsBusy] = useState<SubClient | undefined>();

  const [runs, setRuns] = useState<Run[]>([]);
  const [checkingSubs, setCheckingSubs] = useState<Record<string, boolean>>({});
  const [checkDetail, setCheckDetail] = useState<{ name: string; run: Run }>();
  const mountedRef = useRef(true);

  const [fName, setFName] = useState("");
  const [fCopyFrom, setFCopyFrom] = useState<string>("__blank__");
  const [fClients, setFClients] = useState<SubClient[]>(["mihomo", "singbox"]);
  const [fTemplateTab, setFTemplateTab] = useState<SubClient>("mihomo");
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
  const customDefaultCount = [
    data?.defaultTemplates?.mihomo,
    data?.defaultTemplates?.singbox,
    data?.defaultTemplates?.dae,
  ].filter(Boolean).length;
  const activeSingboxTemplate =
    fSingboxTemplate === INHERIT_TEMPLATE ? effectiveDefaultSingbox : fSingboxTemplate;
  const availableEndpoints = useMemo(
    () =>
      fClients.includes("singbox")
        ? (singboxTemplates.find((t) => t.path === activeSingboxTemplate)?.endpoints ?? [])
        : [],
    [fClients, singboxTemplates, activeSingboxTemplate],
  );

  // Keep fTemplateTab pointed at an enabled client
  useEffect(() => {
    const first = fClients[0];
    if (first && !fClients.includes(fTemplateTab)) {
      setFTemplateTab(first);
    }
  }, [fClients, fTemplateTab]);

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

  function activeSubscribeUrl(st: NonNullable<typeof subscribeState>): string {
    const fallback = st.clients[0];
    if (st.format === "auto") {
      return st.links.auto ?? (fallback ? st.links[fallback] : undefined) ?? "";
    }
    return st.links[st.format] ?? st.links.auto ?? "";
  }

  useEffect(() => {
    if (!subscribeState) return;
    let cancelled = false;
    const url = activeSubscribeUrl(subscribeState);
    if (!url) return;
    QRCode.toDataURL(url, { width: 240, margin: 2 })
      .then((dataUrl) => {
        if (!cancelled) {
          setSubscribeState((prev) => (prev ? { ...prev, dataUrl } : prev));
        }
      })
      .catch(() => {
        // ignore QR generation failure
      });
    return () => {
      cancelled = true;
    };
  }, [
    subscribeState?.name,
    subscribeState?.format,
    subscribeState?.links.auto,
    subscribeState?.links.mihomo,
    subscribeState?.links.singbox,
    subscribeState?.links.dae,
  ]);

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
    const clients = effectiveClients(src);
    setFClients(clients);
    setFTemplateTab(clients[0] ?? "mihomo");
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
      setFClients(["mihomo", "singbox"]);
      setFTemplateTab("mihomo");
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

  function toggleClient(c: SubClient) {
    setFClients((prev) => {
      const next = prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c];
      return ALL_CLIENTS.filter((item) => next.includes(item));
    });
  }

  function onSelectCopyFrom(val: string) {
    setFCopyFrom(val);
    if (val === "__blank__") {
      setFClients(["mihomo", "singbox"]);
      setFTemplateTab("mihomo");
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
    if (editing === "new" && fClients.length === 0) return;
    setFBusy(true);
    setError(undefined);
    try {
      const routingYaml = fRoutingUnsupported
        ? fOrigRoutingYaml
        : fOrigRoutingYaml
          ? applyRoutingDoc(fOrigRoutingYaml, fRoutingDoc)
          : serializeRoutingDoc(fRoutingDoc);
      const activeClients = editing === "new" ? fClients : effectiveClients(editing);
      const mihomoTemplate =
        activeClients.includes("mihomo") && fMihomoTemplate !== INHERIT_TEMPLATE ? fMihomoTemplate : null;
      const singboxTemplate =
        activeClients.includes("singbox") && fSingboxTemplate !== INHERIT_TEMPLATE ? fSingboxTemplate : null;
      const daeTemplate =
        activeClients.includes("dae") && fDaeTemplate !== INHERIT_TEMPLATE ? fDaeTemplate : null;
      if (editing === "new") {
        await subsApi.create(fName.trim(), {
          routingYaml,
          nodes: draftFilter,
          clients: fClients,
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

  async function openPreview(sub: SubscriptionView, initialFormat?: SubClient) {
    const clients = effectiveClients(sub);
    const format: SubClient =
      initialFormat && clients.includes(initialFormat) ? initialFormat : (clients[0] ?? "mihomo");
    setError(undefined);
    setPreview({ name: sub.name, clients, format, cache: {}, loading: true });
    try {
      const r = await subsApi.preview(sub.name, format);
      setPreview((prev) =>
        prev && prev.name === sub.name
          ? {
              ...prev,
              cache: { ...prev.cache, [format]: r.content },
              loading: prev.format === format ? false : prev.loading,
            }
          : prev,
      );
    } catch (e) {
      setPreview((prev) => (prev && prev.name === sub.name && prev.format === format ? undefined : prev));
      setError((e as Error).message);
    }
  }

  async function switchPreviewFormat(format: SubClient) {
    if (!preview || preview.format === format) return;
    if (preview.cache[format] !== undefined) {
      setPreview({ ...preview, format, loading: false });
      return;
    }
    const name = preview.name;
    setPreview({ ...preview, format, loading: true });
    try {
      const r = await subsApi.preview(name, format);
      setPreview((prev) =>
        prev && prev.name === name
          ? {
              ...prev,
              cache: { ...prev.cache, [format]: r.content },
              loading: prev.format === format ? false : prev.loading,
            }
          : prev,
      );
    } catch (e) {
      setError((e as Error).message);
      setPreview((prev) =>
        prev && prev.name === name
          ? { ...prev, loading: prev.format === format ? false : prev.loading }
          : prev,
      );
    }
  }

  function openSubscribeDialog(sub: SubscriptionView) {
    if (!sub.links) return;
    const clients = effectiveClients(sub);
    const initialFormat: "auto" | SubClient =
      clients.length > 1 && sub.links.auto ? "auto" : (clients[0] ?? "mihomo");
    setSubscribeState({
      name: sub.name,
      clients,
      format: initialFormat,
      links: sub.links,
    });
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

        {/* Global Default Templates (collapsible + tabbed) */}
        <div className="rounded-lg border bg-card px-3 py-2.5 sm:px-4">
          <button
            type="button"
            onClick={() => setDefaultsOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 text-left cursor-pointer"
          >
            <div className="flex flex-wrap items-center gap-2">
              {defaultsOpen ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
              <h3 className="text-xs font-semibold">Global Default Templates</h3>
              <Badge variant={customDefaultCount > 0 ? "secondary" : "outline"} className="text-[10px]">
                {customDefaultCount > 0 ? `${customDefaultCount} custom` : "All built-in"}
              </Badge>
            </div>
            <span className="text-[11px] text-muted-foreground">
              {defaultsOpen ? "Hide" : "Configure"}
            </span>
          </button>

          {defaultsOpen && (
            <div className="mt-3 flex flex-col gap-2.5 border-t pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex rounded-md border bg-muted/40 p-0.5">
                  {ALL_CLIENTS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setDefaultsTab(c)}
                      className={cn(
                        "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
                        defaultsTab === c
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {CLIENT_META[c].label}
                    </button>
                  ))}
                </div>
                <span className="text-[11px] text-muted-foreground">
                  Used when a subscription does not override its {CLIENT_META[defaultsTab].label} template.
                </span>
              </div>

              {(() => {
                const value =
                  defaultsTab === "mihomo"
                    ? effectiveDefaultMihomo
                    : defaultsTab === "singbox"
                      ? effectiveDefaultSingbox
                      : effectiveDefaultDae;
                const list =
                  defaultsTab === "mihomo"
                    ? mihomoTemplates
                    : defaultsTab === "singbox"
                      ? singboxTemplates
                      : daeTemplates;
                return (
                  <div className="flex items-center gap-1.5">
                    <Select
                      value={value}
                      disabled={defaultsBusy === defaultsTab}
                      onValueChange={(v) => void updateGlobalDefault(defaultsTab, v)}
                    >
                      <SelectTrigger className="h-8 flex-1 font-mono text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {list.map((t) => (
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
                        title={`Open ${value}`}
                        aria-label={`Open ${value}`}
                        onClick={() => onOpenTemplates(value)}
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                );
              })()}
            </div>
          )}
        </div>

        <div className="flex flex-col gap-2.5">
          {data?.subscriptions.map((s) => {
            const chk = subCheckState(s.name);
            const rs = s.routingSummary;
            const rsRuleSets = rs?.ruleSets ?? [];
            const rsGroups = rs?.groups ?? [];
            const missingRuleSets = rsRuleSets.filter((x) => x.kind === "missing");
            const clients = effectiveClients(s);
            const customTemplates: Array<{ client: SubClient; path: string }> = [];
            if (clients.includes("mihomo") && s.mihomoTemplate) {
              customTemplates.push({ client: "mihomo", path: s.mihomoTemplate });
            }
            if (clients.includes("singbox") && s.singboxTemplate) {
              customTemplates.push({ client: "singbox", path: s.singboxTemplate });
            }
            if (clients.includes("dae") && s.daeTemplate) {
              customTemplates.push({ client: "dae", path: s.daeTemplate });
            }
            return (
              <div
                key={s.name}
                className={`flex flex-wrap items-start justify-between gap-3 rounded-lg border bg-card px-3 py-3 sm:px-4 ${s.error || rs?.error || missingRuleSets.length > 0 ? "border-destructive/60" : ""}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                    <strong className="text-sm">{s.name}</strong>
                    <Badge variant={s.matched.length > 0 ? "success" : "warning"}>{s.matched.length} nodes</Badge>
                    <Badge variant="secondary" className="text-[10px]">
                      {formatClientsBadge(clients)}
                    </Badge>
                    {rs && !rs.error && (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {rsGroups.length} groups · {rs.ruleCount} rules · {rsRuleSets.length} rule sets
                      </Badge>
                    )}
                    {rs?.final && (
                      <Badge variant="outline" className="font-mono text-[10px]">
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
                          title="Click to inspect check output"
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

                  {customTemplates.length > 0 && (
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span>Templates:</span>
                      {customTemplates.map(({ client, path }) => (
                        <Badge
                          key={client}
                          variant="secondary"
                          className="font-mono text-[10px]"
                          title={`Per-subscription ${CLIENT_META[client].label} template override: ${path}`}
                        >
                          {CLIENT_META[client].short}: {shortTemplateLabel(path)}
                        </Badge>
                      ))}
                    </div>
                  )}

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

                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    {s.links && (
                      <Button variant="secondary" size="xs" onClick={() => openSubscribeDialog(s)}>
                        <QrCode className="h-3 w-3" />
                        Subscribe
                      </Button>
                    )}
                    <Button variant="outline" size="xs" onClick={() => void openPreview(s)}>
                      <Eye className="h-3 w-3" />
                      Preview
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

            {/* Target Client Capabilities (locked after creation) */}
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-semibold">
                  {editing === "new" ? "2. Target clients (Capability)" : "Target clients (Capability)"}
                </label>
                {editing !== "new" && editing && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => openNew(editing)}
                    title="Create a new subscription copied from this one so you can choose different target clients"
                  >
                    <CopyPlus className="h-3 w-3" />
                    Duplicate to change clients
                  </Button>
                )}
              </div>

              {editing === "new" ? (
                <div className="flex flex-col gap-2.5 rounded-md border bg-muted/15 p-3">
                  <div className="flex flex-wrap gap-1.5">
                    {CAPABILITY_PRESETS.map((preset) => {
                      const active = sameClientSet(fClients, preset.clients);
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => {
                            setFClients([...preset.clients]);
                            const firstPreset = preset.clients[0];
                            if (firstPreset && !preset.clients.includes(fTemplateTab)) {
                              setFTemplateTab(firstPreset);
                            }
                          }}
                          className={cn(
                            "rounded-md border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
                            active
                              ? "border-primary bg-primary/10 text-primary"
                              : "bg-background text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center gap-4 pt-0.5">
                    {ALL_CLIENTS.map((c) => {
                      const checked = fClients.includes(c);
                      return (
                        <label key={c} className="flex items-center gap-1.5 text-xs cursor-pointer">
                          <Checkbox
                            checked={checked}
                            onCheckedChange={() => {
                              toggleClient(c);
                            }}
                          />
                          <span>{CLIENT_META[c].label}</span>
                        </label>
                      );
                    })}
                  </div>

                  {fClients.length === 0 ? (
                    <p className="text-[11px] text-destructive">Select at least one target client.</p>
                  ) : (
                    <p className="text-[11px] text-muted-foreground">
                      Locked after creation to avoid syntax migration conflicts. Only enabled clients get URLs, templates, previews, and checks.
                      {fClients.length === 1 && fClients[0] === "singbox" && (
                        <> sing-box endpoints (e.g. Tailscale <code className="rounded bg-muted px-1">ts-ep</code>) are available in Routing.</>
                      )}
                    </p>
                  )}
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Lock className="h-3.5 w-3.5 text-muted-foreground" />
                    {fClients.map((c) => (
                      <Badge key={c} variant="secondary" className="text-[10px]">
                        {CLIENT_META[c].label}
                      </Badge>
                    ))}
                  </div>
                  <span className="text-[11px] text-muted-foreground">
                    Locked at creation · duplicate subscription to change
                  </span>
                </div>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-semibold">
                  {editing === "new" ? "3. Pick nodes" : "1. Pick nodes"}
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
                  {editing === "new" ? "4. Templates" : "2. Templates"}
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

              {fClients.length > 0 && (() => {
                const activeTab: SubClient = fClients.includes(fTemplateTab) ? fTemplateTab : (fClients[0] ?? "mihomo");
                const value =
                  activeTab === "mihomo"
                    ? fMihomoTemplate
                    : activeTab === "singbox"
                      ? fSingboxTemplate
                      : fDaeTemplate;
                const setValue =
                  activeTab === "mihomo"
                    ? setFMihomoTemplate
                    : activeTab === "singbox"
                      ? setFSingboxTemplate
                      : setFDaeTemplate;
                const defaultPath =
                  activeTab === "mihomo"
                    ? effectiveDefaultMihomo
                    : activeTab === "singbox"
                      ? effectiveDefaultSingbox
                      : effectiveDefaultDae;
                const list =
                  activeTab === "mihomo"
                    ? mihomoTemplates
                    : activeTab === "singbox"
                      ? singboxTemplates
                      : daeTemplates;
                return (
                  <div className="flex flex-col gap-2">
                    {fClients.length > 1 && (
                      <div className="inline-flex w-fit rounded-md border bg-muted/40 p-0.5">
                        {fClients.map((c) => {
                          const hasCustom =
                            (c === "mihomo" && fMihomoTemplate !== INHERIT_TEMPLATE) ||
                            (c === "singbox" && fSingboxTemplate !== INHERIT_TEMPLATE) ||
                            (c === "dae" && fDaeTemplate !== INHERIT_TEMPLATE);
                          return (
                            <button
                              key={c}
                              type="button"
                              onClick={() => setFTemplateTab(c)}
                              className={cn(
                                "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
                                activeTab === c
                                  ? "bg-background text-foreground shadow-xs"
                                  : "text-muted-foreground hover:text-foreground",
                              )}
                            >
                              {CLIENT_META[c].label}
                              {hasCustom && <span className="ml-1 text-[10px] text-primary">•</span>}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <div className="flex flex-col gap-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        {CLIENT_META[activeTab].label} template ({CLIENT_META[activeTab].ext})
                      </label>
                      <Select value={value} onValueChange={setValue}>
                        <SelectTrigger className="h-8 font-mono text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={INHERIT_TEMPLATE} className="text-xs">
                            Inherit global default ({shortTemplateLabel(defaultPath)})
                          </SelectItem>
                          {list.map((t) => (
                            <SelectItem key={t.path} value={t.path} className="font-mono text-xs">
                              {shortTemplateLabel(t.path)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                );
              })()}
              <p className="text-[11px] text-muted-foreground">
                Leave on <strong>Inherit global default</strong> to track the global setting, or pick a specific template for this subscription alone.
              </p>
            </div>

            <div className="flex flex-col gap-2 border-t pt-4">
              <label className="text-xs font-semibold">
                {editing === "new" ? "5. Routing" : "3. Routing"}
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
              disabled={fBusy || !!liveMatch.error || (editing === "new" && (!fName.trim() || fClients.length === 0))}
              onClick={saveForm}
            >
              {fBusy ? "Saving…" : editing === "new" ? "Create Subscription" : "Save Changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Unified Subscribe Dialog (Auto URL, client tabs, QR code, one-click app import) */}
      <Dialog open={!!subscribeState} onOpenChange={(open) => !open && setSubscribeState(undefined)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <span>Subscribe · {subscribeState?.name}</span>
              {subscribeState && (
                <Badge variant="secondary" className="text-[10px]">
                  {formatClientsBadge(subscribeState.clients)}
                </Badge>
              )}
            </DialogTitle>
          </DialogHeader>
          {subscribeState && (() => {
            const url = activeSubscribeUrl(subscribeState);
            const showTabs = subscribeState.clients.length > 1;
            const deepLink =
              subscribeState.format === "mihomo" && subscribeState.links.mihomo
                ? { href: clashDeepLink(subscribeState.links.mihomo, subscribeState.name), label: "Open in Clash / Mihomo" }
                : subscribeState.format === "singbox" && subscribeState.links.singbox
                  ? { href: singboxDeepLink(subscribeState.links.singbox, subscribeState.name), label: "Open in sing-box" }
                  : null;
            return (
              <div className="flex flex-col items-center gap-3">
                {showTabs && (
                  <div className="inline-flex flex-wrap justify-center rounded-md border bg-muted/40 p-0.5">
                    {subscribeState.links.auto && (
                      <button
                        type="button"
                        onClick={() => setSubscribeState((prev) => (prev ? { ...prev, format: "auto" } : prev))}
                        className={cn(
                          "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
                          subscribeState.format === "auto"
                            ? "bg-background text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        Auto (UA)
                      </button>
                    )}
                    {subscribeState.clients.map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() => setSubscribeState((prev) => (prev ? { ...prev, format: c } : prev))}
                        className={cn(
                          "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
                          subscribeState.format === c
                            ? "bg-background text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {CLIENT_META[c].label}
                      </button>
                    ))}
                  </div>
                )}

                <div className="flex h-56 w-56 items-center justify-center rounded-lg border bg-white p-2">
                  {subscribeState.dataUrl ? (
                    <img
                      src={subscribeState.dataUrl}
                      alt={`${subscribeState.name} ${subscribeState.format} QR code`}
                      className="h-full w-full"
                    />
                  ) : (
                    <span className="text-xs text-muted-foreground">Generating…</span>
                  )}
                </div>

                <p className="w-full break-all rounded-md border bg-muted/30 p-2 font-mono text-[10px] text-muted-foreground">
                  {url}
                </p>

                {subscribeState.format === "auto" && (
                  <p className="w-full text-[11px] text-muted-foreground">
                    Auto-detects {subscribeState.clients.map((c) => CLIENT_META[c].label).join(" / ")} from the client User-Agent.
                  </p>
                )}

                {subscribeState.format === "auto" && (subscribeState.links.mihomo || subscribeState.links.singbox) && (
                  <div className="flex w-full flex-wrap items-center gap-1.5">
                    {subscribeState.links.mihomo && (
                      <Button variant="outline" size="xs" asChild className="flex-1">
                        <a href={clashDeepLink(subscribeState.links.mihomo, subscribeState.name)}>
                          <Download className="h-3 w-3" />
                          Import Clash
                        </a>
                      </Button>
                    )}
                    {subscribeState.links.singbox && (
                      <Button variant="outline" size="xs" asChild className="flex-1">
                        <a href={singboxDeepLink(subscribeState.links.singbox, subscribeState.name)}>
                          <Download className="h-3 w-3" />
                          Import sing-box
                        </a>
                      </Button>
                    )}
                  </div>
                )}

                {deepLink && (
                  <Button variant="outline" size="sm" asChild className="w-full">
                    <a href={deepLink.href}>
                      <Download className="h-3.5 w-3.5" />
                      {deepLink.label}
                    </a>
                  </Button>
                )}
              </div>
            );
          })()}
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                subscribeState &&
                copy(activeSubscribeUrl(subscribeState), `${subscribeState.name} ${subscribeState.format} URL`)
              }
            >
              <Copy className="h-3.5 w-3.5" />
              Copy URL
            </Button>
            <Button size="sm" onClick={() => setSubscribeState(undefined)}>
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
            <DialogTitle className="flex flex-wrap items-center justify-between gap-2 pr-6">
              <span>Preview · {preview?.name}</span>
              {preview && preview.clients.length > 1 && (
                <div className="inline-flex rounded-md border bg-muted/40 p-0.5 font-normal">
                  {preview.clients.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => void switchPreviewFormat(c)}
                      className={cn(
                        "rounded-sm px-2.5 py-0.5 text-xs font-medium transition-colors cursor-pointer",
                        preview.format === c
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {CLIENT_META[c].label}
                    </button>
                  ))}
                </div>
              )}
            </DialogTitle>
          </DialogHeader>
          <pre className="max-h-[60vh] overflow-auto rounded-md bg-zinc-950 p-3 font-mono text-xs text-zinc-100">
            {preview?.loading
              ? "Rendering…"
              : (preview ? (preview.cache[preview.format] ?? "") : "")}
          </pre>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              disabled={!preview || preview.loading || !preview.cache[preview.format]}
              onClick={() =>
                preview &&
                preview.cache[preview.format] &&
                copy(preview.cache[preview.format]!, `${preview.name} ${preview.format} config`)
              }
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
