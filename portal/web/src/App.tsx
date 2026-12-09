import {
  Copy,
  CopyPlus,
  Download,
  ExternalLink,
  FileCode2,
  FolderPlus,
  History,
  Link2,
  Loader2,
  Lock,
  LogOut,
  Moon,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Shield,
  Sun,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast, Toaster } from "sonner";
import {
  ApiError,
  api,
  remotePreviewApi,
  templatesApi,
  type RemotePreviewResult,
  type Space,
  type StoredFile,
  type TemplateBuiltInItem,
  type TemplateDefaults,
} from "./api.js";
import {
  describeRemoteFormat,
  extractRemoteSources,
  formatBytes,
  isMirroredUpstreamUrl,
  parseRemoteRuleSetConfig,
  pickDefaultRemoteTarget,
  type RemoteSource,
  type RemoteTarget,
} from "./remote-preview.js";
import { schemaForPath } from "./schemas.js";
import { CodeEditor } from "./components/CodeEditor.js";
import { DotHubLogo } from "./components/DotHubLogo.js";
import { DotfilesView } from "./components/DotfilesView.js";
import { HistoryDialog } from "./components/HistoryDialog.js";
import { InlineRenameInput } from "./components/InlineRenameInput.js";
import { NewFileDialog, type DuplicateFileSource, type FilePresetId } from "./components/NewFileDialog.js";
import { NodesView } from "./components/NodesView.js";
import { RemoteConfigDialog } from "./components/RemoteConfigDialog.js";
import { SaveDialog } from "./components/SaveDialog.js";
import { SubscriptionsView } from "./components/SubscriptionsView.js";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./components/ui/alert-dialog.js";
import { Badge } from "./components/ui/badge.js";
import { Button } from "./components/ui/button.js";
import { FileTree } from "./components/ui/file-tree.js";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip.js";
import {
  BUILTIN_DAE_TEMPLATE,
  BUILTIN_MIHOMO_TEMPLATE,
  BUILTIN_SINGBOX_TEMPLATE,
  TEMPLATES_PREFIX,
  buildGenericTreeNodes,
  buildProxyTreeNodes,
  builtInTemplateToStoredFile,
  canMoveFileToDir,
  isBuiltinTemplatePath,
  templateClientForPath,
  validateFolderName,
  type ExplorerTreeNode,
} from "./explorer.js";
import { cn } from "./lib/utils.js";

const VIRTUAL_FOLDERS_KEY = "portal.virtualFolders.v1";
const NO_DIRS: string[] = [];

function readVirtualFolders(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(VIRTUAL_FOLDERS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

type Section = "proxy" | "nodes" | "subs" | "dotfiles" | string;

function collectExpandKeys(nodes: ExplorerTreeNode[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const walk = (list: ExplorerTreeNode[]) => {
    for (const n of list) {
      if (n.children) {
        out[n.key] = true;
        walk(n.children);
      }
    }
  };
  walk(nodes);
  return out;
}

export function App() {
  const [authState, setAuthState] = useState<"checking" | "authed" | "login">("checking");
  const [authRequired, setAuthRequired] = useState(false);
  const [setupRequired, setSetupRequired] = useState(false);
  const [passwordEnabled, setPasswordEnabled] = useState(true);
  const [oidcEnabled, setOidcEnabled] = useState(false);
  const [oidcLabel, setOidcLabel] = useState("Logto");
  const [loginPassword, setLoginPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [setupPassword, setSetupPassword] = useState("");
  const [setupPasswordConfirm, setSetupPasswordConfirm] = useState("");
  const [loginError, setLoginError] = useState<string | undefined>(() => {
    const params = new URLSearchParams(window.location.search);
    const err = params.get("auth_error");
    if (err) {
      params.delete("auth_error");
      const next = params.toString();
      window.history.replaceState(null, "", `${window.location.pathname}${next ? `?${next}` : ""}${window.location.hash}`);
      return err;
    }
    return undefined;
  });
  const [loginBusy, setLoginBusy] = useState(false);
  const [me, setMe] = useState("");
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [section, setSection] = useState<Section>("proxy");
  const [dark, setDark] = useState<boolean>(() => {
    const saved = localStorage.getItem("portal-theme");
    if (saved) return saved === "dark";
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  });

  const [files, setFiles] = useState<StoredFile[]>([]);
  const [builtInTemplates, setBuiltInTemplates] = useState<TemplateBuiltInItem[]>([]);
  const [templateDefaults, setTemplateDefaults] = useState<TemplateDefaults>({ mihomo: null, singbox: null, dae: null });
  const [selected, setSelected] = useState<string>();
  const pendingSelectPathRef = useRef<string | undefined>(undefined);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [dotfilesDirty, setDotfilesDirty] = useState(false);
  const [docEpoch, setDocEpoch] = useState(0);
  const [error, setError] = useState<string>();
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({
    "sec:ruleSets": true,
    "sec:templates": true,
  });

  const [saving, setSaving] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFilePreset, setNewFilePreset] = useState<FilePresetId | undefined>(undefined);
  const [newFileDir, setNewFileDir] = useState("");
  const [duplicateSource, setDuplicateSource] = useState<DuplicateFileSource | undefined>(undefined);
  const [virtualFolders, setVirtualFolders] = useState<Record<string, string[]>>(readVirtualFolders);
  const [creatingFolder, setCreatingFolder] = useState<{
    parentKey: string;
    parentDir: string;
    proxySection?: "routing" | "ruleSets" | "templates";
  }>();

  function openNewFile(preset?: FilePresetId, dir = "") {
    setDuplicateSource(undefined);
    setNewFilePreset(preset);
    setNewFileDir(dir);
    setNewFileOpen(true);
  }

  function openDuplicate(file: StoredFile) {
    const content = file.readOnly ? file.content : drafts[file.path] ?? file.content;
    setDuplicateSource({
      path: file.path,
      content,
      client: templateClientForPath(file.path),
    });
    setNewFilePreset(undefined);
    setNewFileDir("");
    setNewFileOpen(true);
  }

  function openProxyTemplate(templatePath?: string) {
    pendingSelectPathRef.current = templatePath ?? BUILTIN_MIHOMO_TEMPLATE;
    setExpandedKeys((prev) => ({ ...prev, "sec:templates": true }));
    if (section === "proxy") {
      const target = pendingSelectPathRef.current;
      pendingSelectPathRef.current = undefined;
      if (target) openFile(target);
      return;
    }
    switchSection("proxy");
  }

  function updateSpaceVirtualFolders(spaceName: string, updater: (prev: string[]) => string[]) {
    setVirtualFolders((prev) => {
      const nextList = [...new Set(updater(prev[spaceName] ?? []))].sort();
      const next = { ...prev, [spaceName]: nextList };
      try {
        localStorage.setItem(VIRTUAL_FOLDERS_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage quota / private-mode errors
      }
      return next;
    });
  }

  function startNewFolder(parentKey: string, parentDir: string, proxySection?: "routing" | "ruleSets" | "templates") {
    setRenamingPath(undefined);
    setError(undefined);
    if (parentKey !== "__root__") {
      setExpandedKeys((prev) => ({ ...prev, [parentKey]: true }));
    }
    setCreatingFolder({ parentKey, parentDir, proxySection });
  }

  function commitNewFolder(rawName: string) {
    const ctx = creatingFolder;
    setCreatingFolder(undefined);
    if (!ctx) return;
    const clean = rawName.trim().replace(/^\/+|\/+$/g, "");
    if (!clean) return;
    const fullDir = `${ctx.parentDir}${clean}`;
    const rel =
      ctx.proxySection === "routing"
        ? fullDir.replace(/^rules\//, "")
        : ctx.proxySection === "ruleSets"
          ? fullDir.replace(/^rule-sets\//, "")
          : ctx.proxySection === "templates"
            ? fullDir.replace(/^templates\//, "")
            : fullDir;
    const err = validateFolderName(rel, ctx.proxySection);
    if (err) {
      setError(err);
      toast.error(err);
      return;
    }
    updateSpaceVirtualFolders(section, (prev) => [...prev, fullDir]);
    const keyPrefix =
      section === "proxy"
        ? ctx.proxySection === "routing"
          ? "sec:routing:"
          : ctx.proxySection === "ruleSets"
            ? "sec:ruleSets:"
            : "sec:templates:"
        : "";
    setExpandedKeys((prev) => ({ ...prev, [`${keyPrefix}dir:${rel}`]: true }));
    toast.success(`Created folder ${fullDir}/`);
  }

  function removeVirtualFolder(dir: string) {
    const clean = dir.replace(/^\/+|\/+$/g, "");
    updateSpaceVirtualFolders(section, (prev) => prev.filter((d) => d !== clean && !d.startsWith(`${clean}/`)));
  }

  async function moveFileToDir(fromPath: string, targetDir: string) {
    if (!canMoveFileToDir(section, fromPath, targetDir)) return;
    const f = byPath.get(fromPath);
    if (!f || f.readOnly) return;
    const slash = fromPath.lastIndexOf("/");
    const baseName = slash >= 0 ? fromPath.slice(slash + 1) : fromPath;
    const oldDir = slash >= 0 ? fromPath.slice(0, slash) : "";
    const to = `${targetDir}${baseName}`;
    if (to === fromPath) return;
    if (byPath.has(to)) {
      const msg = `${to} already exists.`;
      setError(msg);
      toast.error(msg);
      return;
    }
    setRenameBusy(true);
    setError(undefined);
    try {
      const res = await api.rename(section, fromPath, to, f.version);
      if (oldDir && oldDir !== "rules" && oldDir !== "rule-sets" && oldDir !== "templates" && !isBuiltinTemplatePath(oldDir)) {
        updateSpaceVirtualFolders(section, (prev) => [...prev, oldDir]);
      }
      await loadSpaceFiles(section, selected === fromPath ? to : selected, { moveDraft: { from: fromPath, to } });
      const refNote = res.updatedReferences ? ` (updated ${res.updatedReferences} ref${res.updatedReferences === 1 ? "" : "s"})` : "";
      toast.success(`Moved ${fromPath} → ${to}${refNote}`);
    } catch (e) {
      const msg = (e as Error).message;
      setError(msg);
      toast.error(msg);
    } finally {
      setRenameBusy(false);
    }
  }

  const [renamingPath, setRenamingPath] = useState<string>();
  const [renamingFolder, setRenamingFolder] = useState<string>();
  const [renameBusy, setRenameBusy] = useState(false);
  const [deletingPath, setDeletingPath] = useState<string>();
  const [deletingFolder, setDeletingFolder] = useState<{ dir: string; fileCount: number }>();

  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false,
  );

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const onChange = (e: MediaQueryListEvent) => setIsMobileViewport(e.matches);
    setIsMobileViewport(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const mountedRef = useRef(true);

  const [remoteConfigOpen, setRemoteConfigOpen] = useState(false);
  const [previewTarget, setPreviewTarget] = useState<RemoteTarget | undefined>(undefined);
  const [remoteCache, setRemoteCache] = useState<
    Record<string, { loading: boolean; data?: RemotePreviewResult; error?: string; epoch: number }>
  >({});
  const remoteReqSeqRef = useRef<Record<string, number>>({});

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    localStorage.setItem("portal-theme", dark ? "dark" : "light");
  }, [dark]);

  const isFileSpace = section !== "nodes" && section !== "subs" && section !== "dotfiles";
  const byPath = useMemo(() => {
    const map = new Map(files.map((f) => [f.path, f]));
    if (section === "proxy") {
      for (const item of builtInTemplates) {
        if (!map.has(item.path)) {
          map.set(item.path, builtInTemplateToStoredFile(item));
        }
      }
    }
    return map;
  }, [section, files, builtInTemplates]);
  const current = selected ? byPath.get(selected) : undefined;
  const isReadOnlyFile = Boolean(current?.readOnly);
  const currentIsGlobalDefault = useMemo(() => {
    if (section !== "proxy" || !current) return false;
    const client = templateClientForPath(current.path);
    if (client === "mihomo") return current.path === (templateDefaults.mihomo || BUILTIN_MIHOMO_TEMPLATE);
    if (client === "singbox") return current.path === (templateDefaults.singbox || BUILTIN_SINGBOX_TEMPLATE);
    if (client === "dae") return current.path === (templateDefaults.dae || BUILTIN_DAE_TEMPLATE);
    return false;
  }, [section, current, templateDefaults]);
  const draft = current ? (isReadOnlyFile ? current.content : drafts[current.path] ?? current.content) : "";
  const dirty = !!current && !isReadOnlyFile && drafts[current.path] !== undefined && drafts[current.path] !== current.content;
  const anyDirty = useMemo(
    () => files.some((f) => drafts[f.path] !== undefined && drafts[f.path] !== f.content),
    [files, drafts],
  );

  const remoteConfig = useMemo(
    () => (section === "proxy" && current ? parseRemoteRuleSetConfig(current.path, draft) : null),
    [section, current, draft],
  );
  const remoteSources = useMemo(
    () => (section === "proxy" && current ? extractRemoteSources(current.path, draft) : null),
    [section, current, draft],
  );
  const isRemoteFile = remoteSources !== null;
  const activeRemoteSource = useMemo<RemoteSource | undefined>(() => {
    if (!remoteSources || remoteSources.length === 0) return undefined;
    if (previewTarget) {
      const exact = remoteSources.find((s) => s.target === previewTarget);
      if (exact) return exact;
    }
    const def = pickDefaultRemoteTarget(remoteSources);
    return remoteSources.find((s) => s.target === def) ?? remoteSources[0];
  }, [remoteSources, previewTarget]);
  const activeRemoteEntry = activeRemoteSource ? remoteCache[activeRemoteSource.url] : undefined;

  useEffect(() => {
    setRemoteConfigOpen(false);
    setPreviewTarget(undefined);
  }, [section, selected]);

  // Auto-load text-previewable remote files on selection.
  useEffect(() => {
    if (!isRemoteFile || !activeRemoteSource || activeRemoteSource.unsupportedReason) return;
    const entry = remoteCache[activeRemoteSource.url];
    if (!entry) {
      void loadRemoteSource(activeRemoteSource, false);
    }
  }, [isRemoteFile, activeRemoteSource, remoteCache]);

  async function loadRemoteSource(source: RemoteSource, force: boolean) {
    if (source.unsupportedReason) return;
    const seq = (remoteReqSeqRef.current[source.url] ?? 0) + 1;
    remoteReqSeqRef.current[source.url] = seq;
    setRemoteCache((prev) => ({
      ...prev,
      [source.url]: {
        ...(prev[source.url] ?? { epoch: 0 }),
        loading: true,
        error: undefined,
      },
    }));
    try {
      const data = await remotePreviewApi.fetch(source.url, force);
      if (!mountedRef.current || remoteReqSeqRef.current[source.url] !== seq) return;
      setRemoteCache((prev) => ({
        ...prev,
        [source.url]: {
          loading: false,
          data,
          error: undefined,
          epoch: (prev[source.url]?.epoch ?? 0) + 1,
        },
      }));
      if (force) toast.success(`Refreshed ${source.target} remote file`);
    } catch (e) {
      if (!mountedRef.current || remoteReqSeqRef.current[source.url] !== seq) return;
      const msg = (e as Error).message;
      setRemoteCache((prev) => ({
        ...prev,
        [source.url]: {
          ...(prev[source.url] ?? { epoch: 0 }),
          loading: false,
          error: msg,
        },
      }));
      toast.error(msg);
    }
  }

  function handleLoadRemoteClick() {
    if (!activeRemoteSource || activeRemoteSource.unsupportedReason) return;
    const force = !!activeRemoteEntry?.data;
    void loadRemoteSource(activeRemoteSource, force);
  }

  function handleSelectRemoteTarget(src: RemoteSource) {
    setPreviewTarget(src.target);
    const entry = remoteCache[src.url];
    if (!src.unsupportedReason && !entry?.data && !entry?.loading) {
      void loadRemoteSource(src, false);
    }
  }

  function setCurrentDraft(value: string) {
    if (!current) return;
    setDrafts((prev) => {
      if (value === current.content) {
        if (!(current.path in prev)) return prev;
        const next = { ...prev };
        delete next[current.path];
        return next;
      }
      return { ...prev, [current.path]: value };
    });
  }

  const spaceVirtualFolders = virtualFolders[section] ?? NO_DIRS;
  const treeNodes = useMemo<ExplorerTreeNode[]>(() => {
    if (section === "proxy") {
      return buildProxyTreeNodes(files, spaceVirtualFolders, {
        builtInTemplates,
        defaultTemplates: templateDefaults,
      });
    }
    return buildGenericTreeNodes(byPath, spaceVirtualFolders);
  }, [section, files, byPath, spaceVirtualFolders, builtInTemplates, templateDefaults]);

  useEffect(() => {
    setExpandedKeys((prev) => {
      const defaults = collectExpandKeys(treeNodes);
      let changed = false;
      for (const k of Object.keys(defaults)) {
        if (!(k in prev)) {
          changed = true;
          break;
        }
      }
      return changed ? { ...defaults, ...prev } : prev;
    });
  }, [treeNodes]);

  async function loadSpaceFiles(
    space: string,
    selectAfter?: string,
    opts?: { resetDrafts?: boolean; clearPath?: string; moveDraft?: { from: string; to: string } },
  ) {
    setError(undefined);
    try {
      const [r, tplRes] = await Promise.all([
        api.files(space),
        space === "proxy" ? templatesApi.list().catch(() => undefined) : Promise.resolve(undefined),
      ]);
      setFiles(r.files);
      const nextBuiltIn = space === "proxy" ? tplRes?.builtIn ?? builtInTemplates : [];
      if (space === "proxy" && tplRes) {
        setBuiltInTemplates(tplRes.builtIn);
        setTemplateDefaults(tplRes.defaults);
      }
      const builtInStored = space === "proxy" ? nextBuiltIn.map(builtInTemplateToStoredFile) : [];
      const visibleFiles =
        space === "proxy"
          ? [
              ...r.files.filter((f) => f.path.startsWith("rule-sets/") || f.path.startsWith(TEMPLATES_PREFIX)),
              ...builtInStored,
            ]
          : r.files;
      const validPaths = new Set([...r.files.map((f) => f.path), ...builtInStored.map((f) => f.path)]);
      setDrafts((prev) => {
        if (opts?.resetDrafts) return {};
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (k === opts?.clearPath) continue;
          if (opts?.moveDraft && k === opts.moveDraft.from) {
            if (validPaths.has(opts.moveDraft.to)) next[opts.moveDraft.to] = v;
            continue;
          }
          if (validPaths.has(k)) next[k] = v;
        }
        return next;
      });
      const pendingSel = space === "proxy" ? pendingSelectPathRef.current : undefined;
      if (pendingSel) pendingSelectPathRef.current = undefined;
      const preferred = selectAfter ?? pendingSel;
      const nextSel = preferred && validPaths.has(preferred) ? preferred : selected;
      const target =
        (nextSel ? visibleFiles.find((f) => f.path === nextSel) : undefined) ?? visibleFiles[0];
      if (target) {
        setSelected(target.path);
        if (opts?.resetDrafts || opts?.clearPath === target.path || target.path !== selected) {
          setDocEpoch((n) => n + 1);
        }
      } else {
        setSelected(undefined);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function bootstrapSession() {
    try {
      const m = await api.me();
      const sp = await api.spaces();
      if (!mountedRef.current) return;
      setMe(m.email);
      setAuthRequired(Boolean(m.auth_required));
      setSpaces(sp);
      setAuthState("authed");
      setError(undefined);
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof ApiError && e.status === 401) {
        setAuthRequired(true);
        setSetupRequired(Boolean(e.body.setup_required));
        setPasswordEnabled(e.body.password_enabled !== false);
        setOidcEnabled(Boolean(e.body.oidc_enabled));
        if (typeof e.body.oidc_label === "string" && e.body.oidc_label) {
          setOidcLabel(e.body.oidc_label);
        }
        setAuthState("login");
        return;
      }
      setAuthState("authed");
      setError((e as Error).message);
    }
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    if (!loginPassword || loginBusy) return;
    setLoginBusy(true);
    setLoginError(undefined);
    try {
      await api.login(loginPassword);
      setLoginPassword("");
      await bootstrapSession();
    } catch (err) {
      setLoginError((err as Error).message || "Invalid password");
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleSetup(e: React.FormEvent) {
    e.preventDefault();
    if (loginBusy) return;
    if (!setupToken.trim()) {
      setLoginError("Please enter the Setup Token from container logs.");
      return;
    }
    if (setupPassword.length < 8) {
      setLoginError("Password must be at least 8 characters.");
      return;
    }
    if (setupPassword !== setupPasswordConfirm) {
      setLoginError("Passwords do not match.");
      return;
    }
    setLoginBusy(true);
    setLoginError(undefined);
    try {
      await api.setup(setupToken.trim(), setupPassword);
      setSetupToken("");
      setSetupPassword("");
      setSetupPasswordConfirm("");
      setSetupRequired(false);
      await bootstrapSession();
    } catch (err) {
      setLoginError((err as Error).message || "Setup failed");
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleLogout() {
    try {
      await api.logout();
    } catch {
      // Ignore logout network error
    }
    setMe("");
    setSpaces([]);
    setFiles([]);
    setSelected(undefined);
    setDrafts({});
    setAuthState("login");
  }

  useEffect(() => {
    mountedRef.current = true;
    bootstrapSession();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (authState === "authed" && isFileSpace) {
      loadSpaceFiles(section, undefined, { resetDrafts: true });
    }
  }, [authState, section]);

  function switchSection(next: Section) {
    if (next === section) return;
    const hasUnsaved = section === "dotfiles" ? dotfilesDirty : isFileSpace && anyDirty;
    if (hasUnsaved && !confirm("Discard unsaved changes?")) return;
    if (section === "dotfiles") setDotfilesDirty(false);
    setExplorerOpen(false);
    setRenamingPath(undefined);
    setRenamingFolder(undefined);
    setCreatingFolder(undefined);
    setError(undefined);
    setSection(next);
  }

  function openFile(path: string) {
    setExplorerOpen(false);
    if (path === selected) return;
    const f = byPath.get(path);
    if (!f) return;
    setSelected(path);
    setDocEpoch((n) => n + 1);
    setError(undefined);
  }

  async function submitInlineRename(fromPath: string, prefix: string, newSuffix: string) {
    const clean = newSuffix.trim().replace(/^\/+/, "");
    setRenamingPath(undefined);
    if (!clean) return;
    const to = prefix + clean;
    if (to === fromPath) return;
    if (section === "proxy" && (isBuiltinTemplatePath(fromPath) || isBuiltinTemplatePath(to))) {
      const msg = "Built-in templates under templates/base/ are read-only.";
      setError(msg);
      toast.error(msg);
      return;
    }
    const f = byPath.get(fromPath);
    if (!f || f.readOnly) return;
    setRenameBusy(true);
    setError(undefined);
    try {
      const res = await api.rename(section, fromPath, to, f.version);
      await loadSpaceFiles(section, selected === fromPath ? to : selected, { moveDraft: { from: fromPath, to } });
      const refNote = res.updatedReferences ? ` (updated ${res.updatedReferences} ref${res.updatedReferences === 1 ? "" : "s"})` : "";
      toast.success(`Renamed ${fromPath} → ${to}${refNote}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRenameBusy(false);
    }
  }

  async function confirmDelete() {
    if (!deletingPath) return;
    const target = deletingPath;
    setDeletingPath(undefined);
    const f = byPath.get(target);
    if (!f || f.readOnly) return;
    setError(undefined);
    try {
      await api.remove(section, target, f.version);
      await loadSpaceFiles(section, undefined, { clearPath: target });
      toast.info(`Deleted ${target}`);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function submitFolderRename(fromDir: string, newLabel: string, proxySection?: "routing" | "ruleSets" | "templates") {
    const cleanName = newLabel.trim().replace(/^\/+|\/+$/g, "");
    setRenamingFolder(undefined);
    if (!cleanName) return;
    const fromClean = fromDir.replace(/^\/+|\/+$/g, "");
    const slash = fromClean.lastIndexOf("/");
    const parentClean = slash >= 0 ? fromClean.slice(0, slash) : "";
    const toClean = parentClean ? `${parentClean}/${cleanName}` : cleanName;
    if (toClean === fromClean) return;
    if (section === "proxy" && (isBuiltinTemplatePath(fromClean) || isBuiltinTemplatePath(toClean))) {
      const msg = "templates/base/ is reserved for read-only built-in templates.";
      setError(msg);
      toast.error(msg);
      return;
    }
    const rel =
      proxySection === "routing"
        ? toClean.replace(/^rules\//, "")
        : proxySection === "ruleSets"
          ? toClean.replace(/^rule-sets\//, "")
          : proxySection === "templates"
            ? toClean.replace(/^templates\//, "")
            : toClean;
    const err = validateFolderName(rel, proxySection);
    if (err) {
      setError(err);
      toast.error(err);
      return;
    }
    const toDir = `${toClean}/`;
    const affected = files.filter((f) => f.path.startsWith(fromDir));
    setRenameBusy(true);
    setError(undefined);
    try {
      let updatedReferences = 0;
      if (affected.length > 0) {
        const res = await api.renameFolder(section, fromDir, toDir);
        updatedReferences = res.updatedReferences ?? 0;
      }
      updateSpaceVirtualFolders(section, (prev) =>
        prev.map((d) => (d === fromClean ? toClean : d.startsWith(`${fromClean}/`) ? `${toClean}/${d.slice(fromClean.length + 1)}` : d)),
      );
      setDrafts((prev) => {
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(prev)) {
          next[k.startsWith(fromDir) ? `${toDir}${k.slice(fromDir.length)}` : k] = v;
        }
        return next;
      });
      const nextSel = selected?.startsWith(fromDir) ? `${toDir}${selected.slice(fromDir.length)}` : selected;
      if (affected.length > 0) {
        await loadSpaceFiles(section, nextSel);
      }
      const refNote = updatedReferences ? ` (updated ${updatedReferences} ref${updatedReferences === 1 ? "" : "s"})` : "";
      toast.success(`Renamed folder ${fromDir} → ${toDir}${refNote}`);
    } catch (e) {
      const msg = (e as Error).message;
      setError(msg);
      toast.error(msg);
    } finally {
      setRenameBusy(false);
    }
  }

  async function confirmDeleteFolder() {
    if (!deletingFolder) return;
    const target = deletingFolder;
    setDeletingFolder(undefined);
    setError(undefined);
    try {
      if (target.fileCount > 0) {
        await api.deleteFolder(section, target.dir);
      }
      removeVirtualFolder(target.dir);
      setDrafts((prev) => {
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (!k.startsWith(target.dir)) next[k] = v;
        }
        return next;
      });
      if (target.fileCount > 0) {
        await loadSpaceFiles(section);
      }
      toast.info(`Deleted folder ${target.dir}`);
    } catch (e) {
      const msg = (e as Error).message;
      setError(msg);
      toast.error(msg);
    }
  }

  const extraSpaces = spaces.filter((s) => s.name !== "proxy" && s.name !== "dotfiles");

  const navItems: { id: Section; label: string; shortLabel: string; icon: typeof Shield }[] = [
    { id: "proxy", label: "Rules & Templates", shortLabel: "Files", icon: Shield },
    { id: "nodes", label: "Proxy Nodes", shortLabel: "Nodes", icon: Server },
    { id: "subs", label: "Subscriptions", shortLabel: "Subs", icon: Link2 },
    { id: "dotfiles", label: "Dotfiles", shortLabel: "Dotfiles", icon: Terminal },
    ...extraSpaces.map((s) => ({ id: s.name, label: s.name, shortLabel: s.name, icon: FileCode2 })),
  ];

  if (authState === "checking") {
    return (
      <div className="flex h-dvh items-center justify-center bg-background text-foreground">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (authState === "login") {
    return (
      <div className="flex h-dvh items-center justify-center bg-background px-4 text-foreground">
        <div className="w-full max-w-sm space-y-4 rounded-xl border bg-card p-6 shadow-sm">
          <div className="flex items-center gap-2.5">
            <DotHubLogo className="h-9 w-9 shrink-0" />
            <div>
              <h1 className="text-base font-semibold tracking-tight">DotHub</h1>
              <p className="text-xs text-muted-foreground">
                {setupRequired
                  ? "Initial setup — set your admin password"
                  : oidcEnabled && !passwordEnabled
                    ? `Sign in with ${oidcLabel}`
                    : "Sign in to continue"}
              </p>
            </div>
          </div>
          {setupRequired ? (
            <form onSubmit={handleSetup} className="space-y-3.5">
              <div className="rounded-md border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                Copy the one-time <strong>Setup Token</strong> printed in your server logs (e.g.{" "}
                <code className="font-mono text-foreground">docker logs dothub</code>).
              </div>
              <div className="space-y-1.5">
                <label htmlFor="setup-token" className="text-xs font-medium text-muted-foreground">
                  Setup Token
                </label>
                <input
                  id="setup-token"
                  type="text"
                  autoFocus
                  autoComplete="off"
                  value={setupToken}
                  onChange={(e) => setSetupToken(e.target.value)}
                  placeholder="Paste one-time setup token"
                  className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 font-mono text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="setup-password" className="text-xs font-medium text-muted-foreground">
                  Admin Password
                </label>
                <input
                  id="setup-password"
                  type="password"
                  autoComplete="new-password"
                  value={setupPassword}
                  onChange={(e) => setSetupPassword(e.target.value)}
                  placeholder="At least 8 characters"
                  className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="setup-password-confirm" className="text-xs font-medium text-muted-foreground">
                  Confirm Password
                </label>
                <input
                  id="setup-password-confirm"
                  type="password"
                  autoComplete="new-password"
                  value={setupPasswordConfirm}
                  onChange={(e) => setSetupPasswordConfirm(e.target.value)}
                  placeholder="Re-enter admin password"
                  className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
              <Button
                type="submit"
                className="w-full"
                disabled={loginBusy || !setupToken.trim() || !setupPassword || !setupPasswordConfirm}
              >
                {loginBusy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Complete setup
              </Button>
            </form>
          ) : (
            <>
              {oidcEnabled && (
                <Button
                  type="button"
                  className="w-full"
                  onClick={() => {
                    window.location.href = "/auth/login";
                  }}
                >
                  Sign in with {oidcLabel}
                </Button>
              )}
              {oidcEnabled && passwordEnabled && (
                <div className="relative">
                  <div className="absolute inset-0 flex items-center">
                    <span className="w-full border-t" />
                  </div>
                  <div className="relative flex justify-center text-[10px] uppercase">
                    <span className="bg-card px-2 text-muted-foreground">or</span>
                  </div>
                </div>
              )}
              {passwordEnabled && (
                <form onSubmit={handleLogin} className="space-y-4">
                  <div className="space-y-1.5">
                    <label htmlFor="portal-password" className="text-xs font-medium text-muted-foreground">
                      Password
                    </label>
                    <input
                      id="portal-password"
                      type="password"
                      autoFocus={!oidcEnabled}
                      autoComplete="current-password"
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      placeholder="Enter admin password"
                      className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  </div>
                  <Button
                    type="submit"
                    variant={oidcEnabled ? "outline" : "default"}
                    className="w-full"
                    disabled={loginBusy || !loginPassword}
                  >
                    {loginBusy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    Sign in with password
                  </Button>
                </form>
              )}
            </>
          )}
          {loginError && (
            <p className="text-xs text-destructive" role="alert">
              {loginError}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
        <header className="flex min-h-11 shrink-0 items-center justify-between border-b bg-card px-2.5 pt-[env(safe-area-inset-top)] sm:px-3">
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            {isFileSpace && (
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 md:hidden"
                onClick={() => setExplorerOpen((o) => !o)}
                title="Toggle file explorer"
                aria-label="Toggle file explorer"
              >
                <PanelLeft className="h-4 w-4" />
              </Button>
            )}
            <DotHubLogo className="h-5 w-5 shrink-0" />
            <span className="truncate text-sm font-semibold tracking-tight">DotHub</span>
            <Badge variant="secondary" className="font-mono text-[10px]">
              {section}
            </Badge>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {me && <span className="hidden text-xs text-muted-foreground sm:inline">{me}</span>}
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setDark((d) => !d)}
              title={dark ? "Switch to light mode" : "Switch to dark mode"}
              aria-label="Toggle theme"
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </Button>
            {authRequired && (
              <Button
                variant="ghost"
                size="icon"
                onClick={handleLogout}
                title="Sign out"
                aria-label="Sign out"
              >
                <LogOut className="h-4 w-4" />
              </Button>
            )}
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <nav className="hidden w-12 shrink-0 flex-col items-center gap-1 border-r bg-sidebar py-2 md:flex" aria-label="Main navigation">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              return (
                <Tooltip key={item.id}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => switchSection(item.id)}
                      aria-label={item.label}
                      className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors cursor-pointer ${
                        active
                          ? "bg-sidebar-accent text-sidebar-accent-foreground font-medium"
                          : "text-muted-foreground hover:bg-sidebar-accent/50 hover:text-sidebar-foreground"
                      }`}
                    >
                      {active && <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-r bg-primary" />}
                      <Icon className="h-4 w-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="right">{item.label}</TooltipContent>
                </Tooltip>
              );
            })}
          </nav>

          {section === "nodes" ? (
            <NodesView />
          ) : section === "subs" ? (
            <SubscriptionsView onOpenTemplates={openProxyTemplate} />
          ) : section === "dotfiles" ? (
            <DotfilesView onDirtyChange={setDotfilesDirty} />
          ) : (
            <div className="relative flex min-h-0 min-w-0 flex-1">
              {explorerOpen && (
                <div
                  className="fixed inset-0 z-30 bg-black/40 md:hidden"
                  aria-hidden="true"
                  onClick={() => setExplorerOpen(false)}
                />
              )}
              <aside
                className={cn(
                  "flex min-h-0 w-[min(85vw,20rem)] shrink-0 flex-col overflow-hidden border-r bg-sidebar text-sidebar-foreground md:w-72",
                  "fixed inset-y-0 left-0 z-40 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] transition-transform duration-200 ease-out md:static md:z-auto md:translate-x-0 md:pt-0 md:pb-0",
                  explorerOpen ? "translate-x-0 shadow-xl" : "-translate-x-full",
                )}
              >
                <div className="flex items-center justify-between border-b px-3 py-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {section === "proxy" ? "Rules & Templates" : `${section} Explorer`}
                  </span>
                  <div className="flex items-center gap-0.5">
                    {section !== "proxy" && (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        title="New folder"
                        aria-label="New folder"
                        onClick={() => startNewFolder("__root__", "")}
                      >
                        <FolderPlus className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="New file"
                      aria-label="New file"
                      onClick={() => openNewFile(section === "proxy" ? undefined : "custom", "")}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="md:hidden"
                      title="Close explorer"
                      aria-label="Close explorer"
                      onClick={() => setExplorerOpen(false)}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                <FileTree
                  nodes={treeNodes}
                  selectedKey={selected}
                  expandedKeys={expandedKeys}
                  onToggleExpand={(key) => setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }))}
                  filterPlaceholder="Filter files…"
                  creatingFolderUnder={creatingFolder?.parentKey}
                  newFolderPlaceholder={
                    creatingFolder?.proxySection === "routing"
                      ? "e.g. work"
                      : creatingFolder?.proxySection === "ruleSets"
                        ? "e.g. cn"
                        : creatingFolder?.proxySection === "templates"
                          ? "e.g. singbox"
                          : "folder-name"
                  }
                  onCommitNewFolder={(_parentKey, name) => commitNewFolder(name)}
                  onCancelNewFolder={() => setCreatingFolder(undefined)}
                  canDrag={(node) =>
                    node.data.kind === "file" && !node.data.readOnly && renamingPath !== node.key && !renameBusy
                  }
                  canDrop={(sourceKey, target) => {
                    if (target.data.kind === "section") {
                      return canMoveFileToDir(section, sourceKey, target.data.dir);
                    }
                    if (target.data.kind === "folder") {
                      if (target.data.readOnly) return false;
                      return canMoveFileToDir(section, sourceKey, target.data.dir);
                    }
                    return false;
                  }}
                  onDropNode={(sourceKey, target) => {
                    if (target.data.kind === "section" || target.data.kind === "folder") {
                      moveFileToDir(sourceKey, target.data.dir);
                    }
                  }}
                  onSelect={(node) => {
                    if (node.data.kind === "file") openFile(node.data.file.path);
                  }}
                  renderNode={(node) => {
                    if (node.data.kind === "section") {
                      return (
                        <div className="flex min-w-0 flex-1 items-center justify-between gap-1">
                          <span className="truncate">{node.label}</span>
                          {section === "proxy" && node.data.section === "routing" && (
                            <div className="flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
                              <Button
                                variant="ghost"
                                size="xs"
                                className="h-5 px-1 text-[10px]"
                                onClick={() => openNewFile("routing", "rules/")}
                              >
                                + Route
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                className="h-5 w-5"
                                title="New folder in ROUTING"
                                aria-label="New folder in ROUTING"
                                onClick={() => startNewFolder("sec:routing", "rules/", "routing")}
                              >
                                <FolderPlus className="h-3 w-3" />
                              </Button>
                            </div>
                          )}
                          {section === "proxy" && node.data.section === "ruleSets" && (
                            <div className="flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
                              <Button
                                variant="ghost"
                                size="xs"
                                className="h-5 px-1 text-[10px]"
                                title="New local rule set"
                                onClick={() => openNewFile("rule-local", "rule-sets/")}
                              >
                                +L
                              </Button>
                              <Button
                                variant="ghost"
                                size="xs"
                                className="h-5 px-1 text-[10px]"
                                title="New remote rule set"
                                onClick={() => openNewFile("rule-remote", "rule-sets/")}
                              >
                                +R
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                className="h-5 w-5"
                                title="New folder in RULE SETS"
                                aria-label="New folder in RULE SETS"
                                onClick={() => startNewFolder("sec:ruleSets", "rule-sets/", "ruleSets")}
                              >
                                <FolderPlus className="h-3 w-3" />
                              </Button>
                            </div>
                          )}
                          {section === "proxy" && node.data.section === "templates" && (
                            <div className="flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
                              <Button
                                variant="ghost"
                                size="xs"
                                className="h-5 px-1 text-[10px]"
                                title="New Mihomo template (.yaml)"
                                onClick={() => openNewFile("template-mihomo", TEMPLATES_PREFIX)}
                              >
                                +M
                              </Button>
                              <Button
                                variant="ghost"
                                size="xs"
                                className="h-5 px-1 text-[10px]"
                                title="New sing-box template (.json)"
                                onClick={() => openNewFile("template-singbox", TEMPLATES_PREFIX)}
                              >
                                +S
                              </Button>
                              <Button
                                variant="ghost"
                                size="xs"
                                className="h-5 px-1 text-[10px]"
                                title="New dae / honk-core template (.dae)"
                                onClick={() => openNewFile("template-dae", TEMPLATES_PREFIX)}
                              >
                                +D
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                className="h-5 w-5"
                                title="New folder in TEMPLATES"
                                aria-label="New folder in TEMPLATES"
                                onClick={() => startNewFolder("sec:templates", TEMPLATES_PREFIX, "templates")}
                              >
                                <FolderPlus className="h-3 w-3" />
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    }

                    if (node.data.kind === "folder") {
                      const dir = node.data.dir;
                      const isReadOnlyFolder = Boolean(node.data.readOnly);
                      const isRuleSetDir = section === "proxy" && dir.startsWith("rule-sets/");
                      const isRoutingDir = section === "proxy" && dir.startsWith("rules/");
                      const isTemplateDir = section === "proxy" && dir.startsWith(TEMPLATES_PREFIX);
                      const proxySection: "routing" | "ruleSets" | "templates" | undefined =
                        section !== "proxy"
                          ? undefined
                          : isRoutingDir
                            ? "routing"
                            : isRuleSetDir
                              ? "ruleSets"
                              : "templates";
                      const fileCount = files.filter((f) => f.path.startsWith(dir)).length;
                      if (renamingFolder === dir && !isReadOnlyFolder) {
                        return (
                          <InlineRenameInput
                            initial={node.label}
                            busy={renameBusy}
                            onCommit={(val) => void submitFolderRename(dir, val, proxySection)}
                            onCancel={() => setRenamingFolder(undefined)}
                          />
                        );
                      }
                      return (
                        <div className="flex h-5 min-w-0 flex-1 items-center justify-between gap-1">
                          <span className="truncate text-xs">{node.label}</span>
                          {isReadOnlyFolder ? (
                            <span
                              className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-muted-foreground"
                              title="Built-in read-only base templates"
                            >
                              <Lock className="h-3 w-3" />
                            </span>
                          ) : (
                            <div
                              className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {isRuleSetDir ? (
                                <>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    className="h-5 px-1 text-[10px]"
                                    title={`New local rule set in ${dir}`}
                                    onClick={() => openNewFile("rule-local", dir)}
                                  >
                                    +L
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    className="h-5 px-1 text-[10px]"
                                    title={`New remote rule set in ${dir}`}
                                    onClick={() => openNewFile("rule-remote", dir)}
                                  >
                                    +R
                                  </Button>
                                </>
                              ) : isTemplateDir ? (
                                <>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    className="h-5 px-1 text-[10px]"
                                    title={`New Mihomo template in ${dir}`}
                                    onClick={() => openNewFile("template-mihomo", dir)}
                                  >
                                    +M
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    className="h-5 px-1 text-[10px]"
                                    title={`New sing-box template in ${dir}`}
                                    onClick={() => openNewFile("template-singbox", dir)}
                                  >
                                    +S
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    className="h-5 px-1 text-[10px]"
                                    title={`New dae / honk-core template in ${dir}`}
                                    onClick={() => openNewFile("template-dae", dir)}
                                  >
                                    +D
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  variant="ghost"
                                  size="icon-xs"
                                  className="h-5 w-5"
                                  title={`New file in ${dir}`}
                                  aria-label={`New file in ${dir}`}
                                  onClick={() => openNewFile(isRoutingDir ? "routing" : "custom", dir)}
                                >
                                  <Plus className="h-3 w-3" />
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                className="h-5 w-5"
                                title={`New subfolder in ${dir}`}
                                aria-label={`New subfolder in ${dir}`}
                                onClick={() => startNewFolder(node.key, dir, proxySection)}
                              >
                                <FolderPlus className="h-3 w-3" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                className="h-5 w-5"
                                title={`Rename folder ${dir}`}
                                aria-label={`Rename folder ${dir}`}
                                onClick={() => {
                                  setRenamingPath(undefined);
                                  setRenamingFolder(dir);
                                }}
                              >
                                <Pencil className="h-3 w-3" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                className="h-5 w-5 text-destructive hover:text-destructive"
                                title={`Delete folder ${dir}`}
                                aria-label={`Delete folder ${dir}`}
                                onClick={() => {
                                  if (fileCount === 0) {
                                    removeVirtualFolder(dir);
                                    toast.info(`Removed empty folder ${dir}`);
                                  } else {
                                    setDeletingFolder({ dir, fileCount });
                                  }
                                }}
                              >
                                <Trash2 className="h-3 w-3" />
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    }

                    const file = node.data.file;
                    const path = file.path;
                    const prefix = node.data.prefix;
                    const tag = node.data.tag;
                    const isReadOnly = Boolean(node.data.readOnly);
                    const isDefaultTpl = Boolean(node.data.isDefault);
                    if (renamingPath === path && !isReadOnly) {
                      return (
                        <InlineRenameInput
                          initial={node.label}
                          busy={renameBusy}
                          onCommit={(val) => submitInlineRename(path, prefix, val)}
                          onCancel={() => setRenamingPath(undefined)}
                        />
                      );
                    }

                    const isFileDirty = !isReadOnly && drafts[path] !== undefined && drafts[path] !== file.content;
                    const isSelected = selected === path;
                    return (
                      <div className="flex h-5 min-w-0 flex-1 items-center gap-1.5">
                        {isFileDirty && (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" title="Unsaved changes" />
                        )}
                        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={path}>
                          {node.label}
                        </span>
                        {isDefaultTpl && (
                          <span
                            className={cn(
                              "shrink-0 rounded bg-primary/15 px-1 py-0.2 font-mono text-[9px] font-semibold uppercase text-primary",
                              isSelected ? "hidden" : "group-hover:hidden",
                            )}
                            title="Global default template"
                          >
                            def
                          </span>
                        )}
                        {isReadOnly && (
                          <span
                            className={cn(
                              "shrink-0 text-muted-foreground",
                              isSelected ? "hidden" : "group-hover:hidden",
                            )}
                            title="Built-in read-only template"
                          >
                            <Lock className="h-3 w-3" />
                          </span>
                        )}
                        {(tag === "local" || tag === "remote" || tag === "mihomo" || tag === "singbox" || tag === "dae") && (
                          <span
                            className={cn(
                              "w-4 shrink-0 text-center font-mono text-[11px] font-semibold",
                              isSelected ? "hidden" : "group-hover:hidden",
                              tag === "local"
                                ? "text-emerald-600 dark:text-emerald-400"
                                : tag === "remote"
                                  ? "text-sky-600 dark:text-sky-400"
                                  : tag === "mihomo"
                                    ? "text-violet-600 dark:text-violet-400"
                                    : tag === "singbox"
                                      ? "text-amber-600 dark:text-amber-400"
                                      : "text-teal-600 dark:text-teal-400",
                            )}
                            title={
                              tag === "local"
                                ? "Local rule set"
                                : tag === "remote"
                                  ? "Remote rule set"
                                  : tag === "mihomo"
                                    ? "Mihomo template"
                                    : tag === "singbox"
                                      ? "sing-box template"
                                      : "dae / honk-core template"
                            }
                            aria-label={
                              tag === "local"
                                ? "Local rule set"
                                : tag === "remote"
                                  ? "Remote rule set"
                                  : tag === "mihomo"
                                    ? "Mihomo template"
                                    : tag === "singbox"
                                      ? "sing-box template"
                                      : "dae / honk-core template"
                            }
                          >
                            {tag === "local" ? "L" : tag === "remote" ? "R" : tag === "mihomo" ? "M" : tag === "singbox" ? "S" : "D"}
                          </span>
                        )}
                        <div
                          className={cn(
                            "shrink-0 items-center gap-0.5",
                            isSelected ? "flex" : "hidden group-hover:flex",
                          )}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            className="h-5 w-5"
                            title={isReadOnly ? "Duplicate to custom template" : "Duplicate"}
                            aria-label={`Duplicate ${path}`}
                            onClick={() => openDuplicate(file)}
                          >
                            <CopyPlus className="h-3 w-3" />
                          </Button>
                          {!isReadOnly && (
                            <>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                className="h-5 w-5"
                                title="Rename"
                                aria-label={`Rename ${path}`}
                                onClick={() => setRenamingPath(path)}
                              >
                                <Pencil className="h-3 w-3" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                className="h-5 w-5 text-destructive hover:text-destructive"
                                title="Delete"
                                aria-label={`Delete ${path}`}
                                onClick={() => setDeletingPath(path)}
                              >
                                <Trash2 className="h-3 w-3" />
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  }}
                />
              </aside>

              <main className="flex min-h-0 min-w-0 flex-1 flex-col">
                {error && (
                  <div className="mx-3 mt-2 flex items-center justify-between rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    <span>{error}</span>
                    <button type="button" className="ml-2 underline cursor-pointer" onClick={() => setError(undefined)}>
                      Dismiss
                    </button>
                  </div>
                )}

                {current ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-3 py-2 md:px-4">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
                        <span className="truncate font-mono text-xs font-medium">{current.path}</span>
                        {isReadOnlyFile ? (
                          <Badge variant="secondary" className="gap-1">
                            <Lock className="h-2.5 w-2.5" />
                            Built-in · Read-only
                          </Badge>
                        ) : (
                          <Badge variant="outline">v{current.version}</Badge>
                        )}
                        {currentIsGlobalDefault && (
                          <Badge variant="outline" className="border-primary/40 text-primary">
                            Global default
                          </Badge>
                        )}
                        {isRemoteFile ? (
                          <>
                            <Badge variant="secondary">Remote</Badge>
                            {remoteConfig?.behavior && (
                              <Badge variant="outline" className="font-mono text-[10px]">
                                {remoteConfig.behavior}
                              </Badge>
                            )}
                          </>
                        ) : (
                          (() => {
                            const schema = schemaForPath(current.path);
                            return schema ? (
                              <Badge variant="secondary" title={`Schema validation & completion: ${schema.title}`}>
                                {schema.title}
                              </Badge>
                            ) : null;
                          })()
                        )}
                        {!isRemoteFile && !isReadOnlyFile && dirty && <Badge variant="warning">unsaved</Badge>}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {isReadOnlyFile ? (
                          <Button variant="outline" size="xs" onClick={() => openDuplicate(current)}>
                            <CopyPlus className="h-3 w-3" />
                            Duplicate to custom template
                          </Button>
                        ) : (
                          <>
                            {isRemoteFile && (
                              <>
                                <Button
                                  variant="outline"
                                  size="xs"
                                  onClick={() => setRemoteConfigOpen(true)}
                                >
                                  <Pencil className="h-3 w-3" />
                                  Edit
                                </Button>
                                <Button
                                  variant="outline"
                                  size="xs"
                                  disabled={!activeRemoteSource || !!activeRemoteSource.unsupportedReason || !!activeRemoteEntry?.loading}
                                  title={
                                    !activeRemoteSource
                                      ? "Add a mihomo or singbox URL first"
                                      : activeRemoteSource.unsupportedReason
                                        ? activeRemoteSource.unsupportedReason
                                        : activeRemoteEntry?.data
                                          ? "Force refresh remote file"
                                          : "Load remote file"
                                  }
                                  onClick={handleLoadRemoteClick}
                                >
                                  {activeRemoteEntry?.loading ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : activeRemoteEntry?.data ? (
                                    <RefreshCw className="h-3 w-3" />
                                  ) : (
                                    <Download className="h-3 w-3" />
                                  )}
                                  {activeRemoteEntry?.loading ? "Loading…" : activeRemoteEntry?.data ? "Refresh" : "Load"}
                                </Button>
                              </>
                            )}
                            <Button variant="outline" size="xs" onClick={() => openDuplicate(current)}>
                              <CopyPlus className="h-3 w-3" />
                              Duplicate
                            </Button>
                            <Button variant="outline" size="xs" onClick={() => setHistoryOpen(true)}>
                              <History className="h-3 w-3" />
                              History
                            </Button>
                            {!isRemoteFile && dirty && (
                              <Button variant="ghost" size="xs" onClick={() => { setCurrentDraft(current.content); setDocEpoch((n) => n + 1); }}>
                                <RotateCcw className="h-3 w-3" />
                                Revert
                              </Button>
                            )}
                            {!isRemoteFile && (
                              <Button size="xs" disabled={!dirty} onClick={() => setSaving(true)}>
                                <Save className="h-3 w-3" />
                                Save
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {isRemoteFile ? (
                      <div className="flex min-h-0 flex-1 flex-col">
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/10 px-3 py-1.5 text-xs md:px-4">
                          <div className="flex min-w-0 items-center gap-2">
                            {remoteSources && remoteSources.length > 1 && (
                              <div className="inline-flex items-center rounded-md border bg-background p-0.5">
                                {remoteSources.map((src) => {
                                  const active = activeRemoteSource?.target === src.target;
                                  return (
                                    <button
                                      key={src.target}
                                      type="button"
                                      onClick={() => handleSelectRemoteTarget(src)}
                                      className={cn(
                                        "rounded px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer",
                                        active
                                          ? "bg-secondary font-medium text-secondary-foreground"
                                          : "text-muted-foreground hover:text-foreground",
                                      )}
                                    >
                                      {src.target}
                                      {src.unsupportedReason ? " (binary)" : ""}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                            {activeRemoteSource &&
                              (/^https?:\/\//i.test(activeRemoteSource.url) ? (
                                <a
                                  href={activeRemoteSource.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-[11px] text-muted-foreground hover:text-foreground hover:underline"
                                  title={activeRemoteSource.url}
                                >
                                  <span className="truncate">{activeRemoteSource.url}</span>
                                  <ExternalLink className="h-3 w-3 shrink-0" />
                                </a>
                              ) : (
                                <span
                                  className="min-w-0 truncate font-mono text-[11px] text-muted-foreground"
                                  title={activeRemoteSource.url}
                                >
                                  {activeRemoteSource.url}
                                </span>
                              ))}
                          </div>
                          {activeRemoteEntry?.data && (
                            <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
                              <span>{formatBytes(activeRemoteEntry.data.bytes)}</span>
                              <span>·</span>
                              <span>
                                {activeRemoteEntry.data.content
                                  ? activeRemoteEntry.data.content.replace(/\r?\n$/, "").split("\n").length
                                  : 0}{" "}
                                lines
                              </span>
                              {activeRemoteEntry.data.truncated && (
                                <Badge variant="warning">Truncated at 1 MB</Badge>
                              )}
                              <span>·</span>
                              <span>{new Date(activeRemoteEntry.data.fetchedAt).toLocaleTimeString()}</span>
                            </div>
                          )}
                        </div>

                        {!activeRemoteSource ? (
                          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-muted-foreground">
                            <p>No remote URL (`mihomo` or `singbox`) configured yet.</p>
                            <Button variant="outline" size="xs" onClick={() => setRemoteConfigOpen(true)}>
                              <Pencil className="h-3 w-3" />
                              Edit
                            </Button>
                          </div>
                        ) : activeRemoteSource.unsupportedReason ? (
                          <div className="flex flex-1 items-center justify-center overflow-y-auto p-3 sm:p-6">
                            <div className="w-full max-w-xl rounded-lg border bg-card p-4 text-xs shadow-xs sm:p-5">
                              <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0">
                                  <div className="truncate font-mono text-sm font-medium text-foreground">
                                    {current.path.replace(/^rule-sets\//, "").replace(/\.(?:yaml|json)$/, "")}
                                  </div>
                                  <p className="mt-0.5 text-muted-foreground">{activeRemoteSource.unsupportedReason}</p>
                                </div>
                                <Badge variant="secondary" className="shrink-0 font-mono text-[10px]">
                                  {activeRemoteSource.target}
                                </Badge>
                              </div>

                              <dl className="mt-4 grid grid-cols-1 gap-x-3 gap-y-1.5 border-t pt-4 sm:grid-cols-[110px_1fr] sm:gap-y-2">
                                <dt className="text-muted-foreground">Format</dt>
                                <dd className="font-mono text-foreground">
                                  {describeRemoteFormat(activeRemoteSource.url, remoteConfig?.format)}
                                </dd>
                                <dt className="text-muted-foreground">Behavior</dt>
                                <dd className="font-mono text-foreground">{remoteConfig?.behavior ?? "—"}</dd>
                                <dt className="text-muted-foreground">Delivery</dt>
                                <dd className="text-foreground">
                                  {isMirroredUpstreamUrl(activeRemoteSource.url) ? "Mirrored via Worker" : "Direct upstream"}
                                </dd>
                                <dt className="text-muted-foreground">Upstream URL</dt>
                                <dd className="break-all font-mono text-[11px] text-foreground">{activeRemoteSource.url}</dd>
                              </dl>

                              <div className="mt-4 flex flex-wrap items-center gap-2 border-t pt-4">
                                <Button variant="outline" size="xs" onClick={() => setRemoteConfigOpen(true)}>
                                  <Pencil className="h-3 w-3" />
                                  Edit
                                </Button>
                                <Button
                                  variant="outline"
                                  size="xs"
                                  onClick={() => {
                                    void navigator.clipboard.writeText(activeRemoteSource.url);
                                    toast.success("Copied URL");
                                  }}
                                >
                                  <Copy className="h-3 w-3" />
                                  Copy URL
                                </Button>
                                {/^https?:\/\//i.test(activeRemoteSource.url) && (
                                  <Button variant="outline" size="xs" asChild>
                                    <a href={activeRemoteSource.url} target="_blank" rel="noopener noreferrer">
                                      <ExternalLink className="h-3 w-3" />
                                      Open URL
                                    </a>
                                  </Button>
                                )}
                                {remoteSources &&
                                  remoteSources.find((s) => s.target !== activeRemoteSource.target && !s.unsupportedReason) && (
                                    <Button
                                      variant="secondary"
                                      size="xs"
                                      onClick={() => {
                                        const alt = remoteSources.find(
                                          (s) => s.target !== activeRemoteSource.target && !s.unsupportedReason,
                                        );
                                        if (alt) handleSelectRemoteTarget(alt);
                                      }}
                                    >
                                      Preview{" "}
                                      {
                                        remoteSources.find(
                                          (s) => s.target !== activeRemoteSource.target && !s.unsupportedReason,
                                        )?.target
                                      }{" "}
                                      instead
                                    </Button>
                                  )}
                              </div>
                            </div>
                          </div>
                        ) : activeRemoteEntry?.loading && !activeRemoteEntry.data ? (
                          <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                            <Loader2 className="h-4 w-4 animate-spin" />
                            <span>Loading remote file…</span>
                          </div>
                        ) : activeRemoteEntry?.error && !activeRemoteEntry.data ? (
                          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs">
                            <p className="max-w-lg text-destructive">{activeRemoteEntry.error}</p>
                            <div className="flex items-center gap-2">
                              <Button variant="outline" size="xs" onClick={() => void loadRemoteSource(activeRemoteSource, true)}>
                                <RefreshCw className="h-3 w-3" />
                                Retry
                              </Button>
                              <Button variant="outline" size="xs" onClick={() => setRemoteConfigOpen(true)}>
                                <Pencil className="h-3 w-3" />
                                Edit
                              </Button>
                            </div>
                          </div>
                        ) : activeRemoteEntry?.data ? (
                          <div className="flex min-h-0 flex-1">
                            <CodeEditor
                              content={activeRemoteEntry.data.content}
                              path={activeRemoteSource.url}
                              docKey={`remote-preview:${activeRemoteSource.url}:${activeRemoteEntry.epoch}`}
                              language={activeRemoteSource.language}
                              readOnly
                              disableSchema
                            />
                          </div>
                        ) : (
                          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
                            <p>Remote file has not been loaded yet.</p>
                            <Button variant="outline" size="xs" onClick={() => void loadRemoteSource(activeRemoteSource, false)}>
                              <Download className="h-3 w-3" />
                              Load remote file
                            </Button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex min-h-0 flex-1 flex-col">
                        {isReadOnlyFile && (
                          <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/15 px-3 py-1.5 text-xs text-muted-foreground md:px-4">
                            <span>
                              This is a built-in read-only base template. Duplicate it to create an editable custom template under{" "}
                              <code className="rounded bg-muted px-1 py-0.5 text-foreground">templates/</code>.
                            </span>
                          </div>
                        )}
                        <div className="flex min-h-0 flex-1">
                          <CodeEditor
                            content={draft}
                            path={current.path}
                            docKey={`${section}:${current.path}:${docEpoch}`}
                            readOnly={isReadOnlyFile}
                            onChange={isReadOnlyFile ? undefined : setCurrentDraft}
                            onSave={
                              isReadOnlyFile
                                ? undefined
                                : () => {
                                    if (dirty) setSaving(true);
                                  }
                            }
                          />
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-muted-foreground">
                    <span>Select a file from the explorer or click + to create one.</span>
                    <Button variant="outline" size="xs" className="md:hidden" onClick={() => setExplorerOpen(true)}>
                      <PanelLeft className="h-3.5 w-3.5" />
                      Open Explorer
                    </Button>
                  </div>
                )}
              </main>
            </div>
          )}
        </div>

        <nav
          className="flex shrink-0 items-center justify-around border-t bg-card px-1 pt-1 pb-[calc(0.25rem+env(safe-area-inset-bottom))] md:hidden"
          aria-label="Mobile navigation"
        >
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => switchSection(item.id)}
                aria-label={item.label}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-md py-1 text-[10px] transition-colors cursor-pointer",
                  active ? "text-foreground font-semibold" : "text-muted-foreground",
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="max-w-full truncate px-1">{item.shortLabel}</span>
              </button>
            );
          })}
        </nav>

        {saving && current && (
          <SaveDialog
            space={section}
            file={current}
            text={draft}
            onClose={() => {
              setSaving(false);
              if (isRemoteFile) setCurrentDraft(current.content);
            }}
            onSaved={async () => {
              setSaving(false);
              await loadSpaceFiles(section, current.path, { clearPath: current.path });
              toast.success(`Saved ${current.path}`);
            }}
          />
        )}

        {historyOpen && current && (
          <HistoryDialog
            space={section}
            path={current.path}
            current={draft}
            onClose={() => setHistoryOpen(false)}
            onLoad={(content) => {
              setHistoryOpen(false);
              setCurrentDraft(content);
              setDocEpoch((n) => n + 1);
              if (isRemoteFile) {
                setSaving(true);
              } else {
                toast.info("Loaded historical version into editor — click Save to apply.");
              }
            }}
          />
        )}

        {remoteConfigOpen && current && remoteConfig && (
          <RemoteConfigDialog
            space={section}
            file={current}
            initial={remoteConfig}
            onClose={() => setRemoteConfigOpen(false)}
            onSaved={async () => {
              setRemoteConfigOpen(false);
              await loadSpaceFiles(section, current.path, { clearPath: current.path });
              toast.success(`Updated ${current.path}`);
            }}
          />
        )}

        {newFileOpen && (
          <NewFileDialog
            space={section}
            initialDir={newFileDir}
            lockedPreset={newFilePreset}
            existing={byPath}
            builtInTemplates={section === "proxy" ? builtInTemplates : undefined}
            duplicateSource={duplicateSource}
            onClose={() => {
              setNewFileOpen(false);
              setDuplicateSource(undefined);
            }}
            onCreated={async (path) => {
              const wasDuplicate = !!duplicateSource;
              setNewFileOpen(false);
              setDuplicateSource(undefined);
              setExplorerOpen(false);
              await loadSpaceFiles(section, path);
              toast.success(wasDuplicate ? `Duplicated to ${path}` : `Created ${path}`);
            }}
          />
        )}

        <AlertDialog open={!!deletingPath} onOpenChange={(open) => !open && setDeletingPath(undefined)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete file</AlertDialogTitle>
              <AlertDialogDescription>
                Delete &quot;{deletingPath}&quot;? Previous versions stay in History.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel />
              <AlertDialogAction onClick={confirmDelete}>Delete</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog open={!!deletingFolder} onOpenChange={(open) => !open && setDeletingFolder(undefined)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete folder</AlertDialogTitle>
              <AlertDialogDescription>
                Delete folder &quot;{deletingFolder?.dir}&quot; and all {deletingFolder?.fileCount} file(s) inside? Previous versions stay in History.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel />
              <AlertDialogAction onClick={() => void confirmDeleteFolder()}>Delete folder</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <Toaster
          richColors
          position="bottom-right"
          offset={{ bottom: isMobileViewport ? 64 : 24 }}
          mobileOffset={{ bottom: 64 }}
          theme={dark ? "dark" : "light"}
        />
      </div>
    </TooltipProvider>
  );
}
