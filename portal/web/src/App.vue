<script setup lang="ts">
import Button from "primevue/button";
import ConfirmDialog from "primevue/confirmdialog";
import Message from "primevue/message";
import Tag from "primevue/tag";
import Toast from "primevue/toast";
import Tree, { type TreeExpandedKeys, type TreeSelectionKeys } from "primevue/tree";
import type { TreeNode as PrimeTreeNode } from "primevue/treenode";
import { useConfirm } from "primevue/useconfirm";
import { useToast } from "primevue/usetoast";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { api, checkApi, type Run, type Space, type StoredFile } from "./api.js";
import CodeEditor from "./components/CodeEditor.vue";
import DotfilesView from "./components/DotfilesView.vue";
import HistoryDialog from "./components/HistoryDialog.vue";
import InlineRenameInput from "./components/InlineRenameInput.vue";
import NewFileDialog, { type FilePresetId } from "./components/NewFileDialog.vue";
import NodesView from "./components/NodesView.vue";
import SaveDialog from "./components/SaveDialog.vue";
import SubscriptionsView from "./components/SubscriptionsView.vue";
import { buildGenericTreeNodes, buildProxyTreeNodes, type ExplorerNodeData } from "./explorer.js";

const LAST = "cfg-portal:last";
const VIEWS = ["subscriptions", "nodes", "files", "dotfiles"] as const;
type View = (typeof VIEWS)[number];

const confirm = useConfirm();
const toast = useToast();

const me = ref<string>();
const spaces = ref<Space[]>([]);
const space = ref<string>();
const stored = ref<Map<string, StoredFile>>(new Map());
const drafts = ref<Map<string, string>>(new Map());
const path = ref<string>();
const docKey = ref("");
const sheet = ref<"save" | "history">();
const newFileModal = ref<{ dir?: string; preset?: FilePresetId } | null>(null);
const renaming = ref<StoredFile | null>(null);
const renameBusy = ref(false);
const drawer = ref(false);
const loading = ref(false);
const error = ref<string>();

const checkRuns = ref<Run[]>([]);
const checkRequestedAt = ref<Record<string, number>>({});
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let destroyed = false;

const expandedKeys = ref<TreeExpandedKeys>({
  "sec:routing": true,
  "sec:ruleSets": true,
  "sec:templates": false,
});

const initialView = VIEWS.includes(location.hash.slice(1) as View) ? (location.hash.slice(1) as View) : "subscriptions";
const view = ref<View>(initialView);

function show(v: View) {
  view.value = v;
  history.replaceState(null, "", `#${v}`);
  drawer.value = false;
}

function selectSpace(name: string) {
  space.value = name;
  view.value = "files";
  history.replaceState(null, "", "#files");
}

function spaceTitle(name?: string): string {
  if (name === "proxy") return "PROXY RULES";
  if (name === "dotfiles") return "DOTFILES";
  return (name ?? "FILES").toUpperCase();
}

function fail(e: unknown) {
  error.value = (e as Error).message;
}

const hasProxy = computed(() => spaces.value.some((s) => s.name === "proxy"));
const hasDotfiles = computed(() => spaces.value.some((s) => s.name === "dotfiles"));
const otherSpaces = computed(() => spaces.value.filter((s) => s.name !== "proxy" && s.name !== "dotfiles"));
const showSide = computed(() => view.value === "files");
const initials = computed(() => (me.value ? me.value[0]!.toUpperCase() : "?"));

const file = computed(() => (path.value ? stored.value.get(path.value) : undefined));
const text = computed(() => (path.value ? (drafts.value.get(path.value) ?? file.value?.content ?? "") : ""));
const dirty = computed(() => !!file.value && drafts.value.has(file.value.path) && drafts.value.get(file.value.path) !== file.value.content);

const dirtyPaths = computed(
  () => new Set([...drafts.value].filter(([p, t]) => stored.value.get(p)?.content !== t).map(([p]) => p)),
);

const currentRuleProfile = computed(() =>
  view.value === "files" && space.value === "proxy" && file.value?.path.startsWith("rules/") && file.value.path.endsWith(".yaml")
    ? file.value.path.slice(6, -5)
    : undefined,
);

const treeNodes = computed<PrimeTreeNode[]>(() => {
  if (space.value === "proxy") return buildProxyTreeNodes(stored.value.values());
  return buildGenericTreeNodes(stored.value);
});

const selectionKeys = computed<TreeSelectionKeys>(() => (path.value ? { [path.value]: true } : {}));

// Auto-expand folders in generic spaces
watch(treeNodes, (list) => {
  if (space.value === "proxy") return;
  const next: TreeExpandedKeys = { ...expandedKeys.value };
  const walk = (arr: PrimeTreeNode[]) => {
    for (const n of arr) {
      if (n.key && n.children && !(n.key in next)) next[n.key] = true;
      if (n.children) walk(n.children);
    }
  };
  walk(list);
  expandedKeys.value = next;
});

async function reload(keepPath?: string) {
  const sp = space.value;
  if (!sp) return;
  loading.value = true;
  try {
    const r = await api.files(sp);
    const map = new Map(r.files.map((f) => [f.path, f]));
    stored.value = map;
    const last = JSON.parse(localStorage.getItem(LAST) ?? "null") as { space: string; path: string } | null;
    const p = keepPath ?? (last?.space === sp ? last.path : undefined);
    if (p && map.has(p) && !(sp === "proxy" && p.startsWith("subscriptions/"))) {
      path.value = p;
      docKey.value = `${p}@${map.get(p)!.version}@${Date.now()}`;
      if (sp === "proxy" && !p.startsWith("rules/") && !p.startsWith("rule-sets/") && !p.startsWith("lists/")) {
        expandedKeys.value = { ...expandedKeys.value, "sec:templates": true };
      }
    }
  } catch (e) {
    fail(e);
  } finally {
    loading.value = false;
  }
}

watch(space, () => {
  stored.value = new Map();
  drafts.value = new Map();
  path.value = undefined;
  reload();
});

async function pollChecks(delay = 0) {
  clearTimeout(pollTimer);
  if (!currentRuleProfile.value) return;
  pollTimer = setTimeout(async () => {
    if (destroyed || !currentRuleProfile.value) return;
    try {
      const r = await checkApi.runs();
      if (destroyed) return;
      checkRuns.value = r.runs;
      const now = Date.now();
      const pendingReq = Object.values(checkRequestedAt.value).some((t) => now - t < 30_000);
      if (r.runs.some((x) => x.status !== "completed") || pendingReq) {
        pollChecks(5000);
      }
    } catch {
      // verify workflow may not be configured
    }
  }, delay);
}

watch(currentRuleProfile, (val) => {
  if (val) pollChecks(0);
  else clearTimeout(pollTimer);
});

const ruleCheck = computed(() => {
  const prof = currentRuleProfile.value;
  if (!prof) return undefined;
  const title = `Check rules: ${prof}`;
  const run = checkRuns.value.find((r) => r.display_title === title);
  const reqAt = checkRequestedAt.value[prof] ?? 0;
  const runAt = run ? new Date(run.created_at).getTime() : 0;
  if (reqAt && (!run || runAt < reqAt - 5000)) {
    return { label: "Checking…", severity: "info" as const, busy: true as const, url: undefined as string | undefined };
  }
  if (!run) return undefined;
  if (run.status !== "completed") return { label: `Checking (${run.status})…`, severity: "info" as const, busy: true as const, url: run.html_url };
  if (run.conclusion === "success") return { label: "Check ✓", severity: "success" as const, busy: false as const, url: run.html_url };
  return { label: `Check ${run.conclusion ?? "failed"}`, severity: "danger" as const, busy: false as const, url: run.html_url };
});

function runRuleCheck() {
  const prof = currentRuleProfile.value;
  if (!prof) return;
  checkApi.start("rules", prof).then(
    () => {
      checkRequestedAt.value = { ...checkRequestedAt.value, [prof]: Date.now() };
      pollChecks(2500);
      toast.add({ severity: "info", summary: `Started sing-box & mihomo check for rules/${prof}.yaml`, life: 3000 });
    },
    (e) => {
      error.value = (e as Error).message;
    },
  );
}

onMounted(() => {
  api.me().then((m) => (me.value = m.email), fail);
  api.spaces().then((ss) => {
    spaces.value = ss;
    const last = JSON.parse(localStorage.getItem(LAST) ?? "null") as { space: string; path: string } | null;
    const start = ss.find((x) => x.name === last?.space) ?? ss[0];
    if (start) space.value = start.name;
    if (view.value === "files" && (!last?.path || start?.name !== last.space)) drawer.value = true;
  }, fail);
});

onBeforeUnmount(() => {
  destroyed = true;
  clearTimeout(pollTimer);
});

function open(p: string) {
  if (!stored.value.has(p)) return;
  error.value = undefined;
  path.value = p;
  docKey.value = `${p}@${stored.value.get(p)!.version}@${Date.now()}`;
  view.value = "files";
  drawer.value = false;
  localStorage.setItem(LAST, JSON.stringify({ space: space.value, path: p }));
}

function onNodeSelect(node: PrimeTreeNode) {
  const d = node.data as ExplorerNodeData | undefined;
  if (d?.kind === "file") {
    open(d.file.path);
  }
}

function onEdit(t: string) {
  if (!path.value) return;
  const next = new Map(drafts.value);
  next.set(path.value, t);
  drafts.value = next;
}

function openNewFile(opts: { dir?: string; preset?: FilePresetId } = {}) {
  error.value = undefined;
  view.value = "files";
  newFileModal.value = opts;
}

async function commitRename(target: StoredFile, prefix: string, nextLabel: string) {
  const sp = space.value;
  if (!sp) {
    renaming.value = null;
    return;
  }
  const to = prefix && !nextLabel.startsWith(prefix) ? `${prefix}${nextLabel}` : nextLabel;
  if (!to || to === target.path) {
    renaming.value = null;
    return;
  }
  if (stored.value.has(to)) {
    error.value = `${to} already exists`;
    renaming.value = null;
    return;
  }
  renameBusy.value = true;
  error.value = undefined;
  try {
    const r = await api.rename(sp, target.path, to, target.version);
    renaming.value = null;
    if (drafts.value.has(target.path)) {
      const next = new Map(drafts.value);
      next.set(to, next.get(target.path)!);
      next.delete(target.path);
      drafts.value = next;
    }
    toast.add({ severity: "success", summary: `Renamed ${target.path} → ${to} (v${r.version})`, life: 2500 });
    const nextOpen = path.value === target.path ? to : path.value;
    await reload(nextOpen);
    if (path.value === target.path) {
      path.value = to;
      localStorage.setItem(LAST, JSON.stringify({ space: sp, path: to }));
    }
  } catch (e) {
    error.value = (e as Error).message;
    renaming.value = null;
  } finally {
    renameBusy.value = false;
  }
}

function deleteFile(target: StoredFile) {
  const sp = space.value;
  if (!sp) return;
  confirm.require({
    header: "Delete file",
    message: `Delete ${target.path}? It stays in History.`,
    icon: "pi pi-exclamation-triangle",
    acceptProps: { label: "Delete", severity: "danger" },
    rejectProps: { label: "Cancel", severity: "secondary", text: true },
    accept: async () => {
      try {
        await api.remove(sp, target.path, target.version);
        toast.add({ severity: "info", summary: `Deleted ${target.path}`, life: 2500 });
        const next = new Map(drafts.value);
        next.delete(target.path);
        drafts.value = next;
        const wasOpen = target.path === path.value;
        if (wasOpen) path.value = undefined;
        await reload(wasOpen ? undefined : path.value);
      } catch (e) {
        error.value = (e as Error).message;
      }
    },
  });
}

async function onSaved(version: number) {
  const f = file.value;
  sheet.value = undefined;
  if (!f) return;
  const next = new Map(drafts.value);
  next.delete(f.path);
  drafts.value = next;
  toast.add({ severity: "success", summary: `Saved ${f.path} (v${version})`, life: 2500 });
  await reload(f.path);
}

function onLoadHistory(content: string, version: number) {
  const f = file.value;
  sheet.value = undefined;
  if (!f) return;
  const next = new Map(drafts.value);
  next.set(f.path, content);
  drafts.value = next;
  docKey.value = `${f.path}@hist-${version}@${Date.now()}`;
  toast.add({ severity: "info", summary: `Loaded v${version} into editor (not saved yet)`, life: 2500 });
}

async function onCreated(newPath: string, version: number) {
  newFileModal.value = null;
  toast.add({ severity: "success", summary: `Created ${newPath} (v${version})`, life: 2500 });
  await reload(newPath);
  open(newPath);
}

const statusText = computed(() => {
  if (view.value === "nodes") return "D1 encrypted (AES-256-GCM) · live on save";
  if (view.value === "subscriptions") return "rendered live from D1 on every client refresh";
  if (view.value === "dotfiles") return "per-system dotfiles · ETag background sync";
  if (file.value) return `${space.value} · v${file.value.version} · ${new Date(file.value.updated_at).toLocaleString()} · ${file.value.updated_by}`;
  return space.value ?? "";
});
</script>

<template>
  <Toast position="bottom-right" />
  <ConfirmDialog />

  <div class="app" :class="{ 'drawer-open': drawer, 'no-side': !showSide }">
    <nav class="actbar" aria-label="Workspace">
      <button
        type="button"
        class="act-btn"
        :class="{ on: view === 'subscriptions' }"
        v-tooltip.right="'Subscriptions'"
        aria-label="Subscriptions"
        @click="show('subscriptions')"
      >
        <i class="pi pi-wifi" />
      </button>
      <button
        type="button"
        class="act-btn"
        :class="{ on: view === 'nodes' }"
        v-tooltip.right="'Proxy Nodes'"
        aria-label="Proxy Nodes"
        @click="show('nodes')"
      >
        <i class="pi pi-server" />
      </button>
      <button
        v-if="hasProxy"
        type="button"
        class="act-btn"
        :class="{ on: view === 'files' && space === 'proxy' }"
        v-tooltip.right="'Proxy Rules'"
        aria-label="Proxy Rules"
        @click="selectSpace('proxy')"
      >
        <i class="pi pi-folder" />
      </button>
      <button
        v-if="hasDotfiles"
        type="button"
        class="act-btn"
        :class="{ on: view === 'dotfiles' }"
        v-tooltip.right="'Dotfiles'"
        aria-label="Dotfiles"
        @click="show('dotfiles')"
      >
        <i class="pi pi-desktop" />
      </button>
      <button
        v-for="s in otherSpaces"
        :key="s.name"
        type="button"
        class="act-btn"
        :class="{ on: view === 'files' && space === s.name }"
        v-tooltip.right="spaceTitle(s.name)"
        :aria-label="spaceTitle(s.name)"
        @click="selectSpace(s.name)"
      >
        <i class="pi pi-file" />
      </button>
      <div class="act-spacer" />
      <span v-if="me" class="act-avatar" v-tooltip.right="me" :aria-label="me">{{ initials }}</span>
    </nav>

    <header class="bar">
      <Button icon="pi pi-bars" text severity="secondary" class="mobile-menu-btn" aria-label="Navigation" @click="drawer = !drawer" />
      <span v-if="view === 'files' && file" class="edtab" :title="file.path">
        <span class="edtab-name">{{ file.path }}</span>
        <span v-if="dirty" class="dirty-dot" title="Unsaved changes">●</span>
      </span>
      <span v-else class="title">
        {{
          view === "nodes"
            ? "Proxy Nodes"
            : view === "subscriptions"
              ? "Subscriptions"
              : view === "dotfiles"
                ? "Dotfiles"
                : spaceTitle(space)
        }}
      </span>

      <span class="bar-spacer" />
      <i v-if="loading" class="pi pi-spin pi-spinner" aria-label="Loading" />

      <template v-if="view === 'files' && file">
        <template v-if="ruleCheck">
          <a v-if="ruleCheck.url" :href="ruleCheck.url" target="_blank" rel="noopener noreferrer" class="no-underline">
            <Tag :value="ruleCheck.label" :severity="ruleCheck.severity" />
          </a>
          <Tag v-else :value="ruleCheck.label" :severity="ruleCheck.severity" />
        </template>
        <Button
          v-if="currentRuleProfile"
          :label="ruleCheck?.busy ? 'Checking…' : 'Check'"
          icon="pi pi-check-circle"
          size="small"
          severity="secondary"
          outlined
          :disabled="dirty || ruleCheck?.busy"
          v-tooltip.bottom="dirty ? 'Save changes before checking' : `Verify rules/${currentRuleProfile}.yaml with real sing-box and mihomo`"
          @click="runRuleCheck"
        />
        <Button label="History" icon="pi pi-history" size="small" severity="secondary" outlined @click="sheet = 'history'" />
        <Button label="Save" icon="pi pi-save" size="small" :disabled="!dirty" @click="sheet = 'save'" />
      </template>
    </header>

    <nav class="side" aria-label="Explorer">
      <div class="mobile-nav" role="tablist" aria-label="Workspace">
        <Button label="Subs" size="small" :severity="view === 'subscriptions' ? 'primary' : 'secondary'" text @click="show('subscriptions')" />
        <Button label="Nodes" size="small" :severity="view === 'nodes' ? 'primary' : 'secondary'" text @click="show('nodes')" />
        <Button
          v-if="hasProxy"
          label="Rules"
          size="small"
          :severity="view === 'files' && space === 'proxy' ? 'primary' : 'secondary'"
          text
          @click="selectSpace('proxy')"
        />
        <Button
          v-if="hasDotfiles"
          label="Dotfiles"
          size="small"
          :severity="view === 'dotfiles' ? 'primary' : 'secondary'"
          text
          @click="show('dotfiles')"
        />
      </div>

      <div class="side-top">
        <span class="side-title">{{ spaceTitle(space) }}</span>
        <div class="side-top-acts">
          <Button
            v-if="space !== 'proxy'"
            icon="pi pi-plus"
            size="small"
            text
            rounded
            v-tooltip.bottom="`New file in ${space ?? 'space'}`"
            @click="openNewFile({ dir: '', preset: 'custom' })"
          />
          <Button icon="pi pi-refresh" size="small" text rounded v-tooltip.bottom="'Refresh files'" @click="reload(path)" />
        </div>
      </div>

      <div class="side-tree-wrap">
        <Tree
          v-model:expanded-keys="expandedKeys"
          :value="treeNodes"
          :selection-keys="selectionKeys"
          selection-mode="single"
          :filter="true"
          filter-mode="lenient"
          filter-placeholder="Filter files…"
          class="explorer-tree"
          @node-select="onNodeSelect"
        >
          <template #default="{ node }">
            <div v-if="(node.data as ExplorerNodeData)?.kind === 'section'" class="ptree-section">
              <span class="ptree-sec-label">{{ node.label }}</span>
              <span class="ptree-count">{{ (node.data as Extract<ExplorerNodeData, { kind: 'section' }>).count }}</span>
              <span class="ptree-sec-acts" @click.stop>
                <Button
                  v-if="(node.data as Extract<ExplorerNodeData, { kind: 'section' }>).section === 'routing'"
                  label="+ Route"
                  size="small"
                  text
                  class="ptree-pill"
                  @click="openNewFile({ dir: 'rules/', preset: 'routing' })"
                />
                <template v-else-if="(node.data as Extract<ExplorerNodeData, { kind: 'section' }>).section === 'ruleSets'">
                  <Button
                    label="+L"
                    size="small"
                    severity="success"
                    text
                    class="ptree-pill"
                    v-tooltip.top="'New local rule list'"
                    @click="openNewFile({ dir: 'rule-sets/', preset: 'rule-local' })"
                  />
                  <Button
                    label="+R"
                    size="small"
                    severity="info"
                    text
                    class="ptree-pill"
                    v-tooltip.top="'New remote rule set'"
                    @click="openNewFile({ dir: 'rule-sets/', preset: 'rule-remote' })"
                  />
                </template>
                <Button
                  v-else
                  icon="pi pi-plus"
                  size="small"
                  text
                  rounded
                  class="ptree-btn"
                  v-tooltip.top="'New template or config file'"
                  @click="openNewFile({ dir: 'base/', preset: 'custom' })"
                />
              </span>
            </div>

            <div v-else-if="(node.data as ExplorerNodeData)?.kind === 'folder'" class="ptree-folder">
              <span class="ptree-label">{{ node.label }}</span>
              <span class="ptree-acts" @click.stop>
                <Button
                  icon="pi pi-plus"
                  size="small"
                  text
                  rounded
                  class="ptree-btn"
                  v-tooltip.top="`New file in ${(node.data as Extract<ExplorerNodeData, { kind: 'folder' }>).dir}`"
                  @click="openNewFile({ dir: (node.data as Extract<ExplorerNodeData, { kind: 'folder' }>).dir, preset: 'custom' })"
                />
              </span>
            </div>

            <div v-else-if="(node.data as ExplorerNodeData)?.kind === 'file'" class="ptree-file">
              <InlineRenameInput
                v-if="renaming?.path === (node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file.path"
                :initial="(node.data as Extract<ExplorerNodeData, { kind: 'file' }>).label"
                :busy="renameBusy"
                @commit="
                  (next) => {
                    const d = node.data as Extract<ExplorerNodeData, { kind: 'file' }>;
                    commitRename(d.file, d.prefix, next);
                  }
                "
                @cancel="renaming = null"
              />
              <template v-else>
                <span class="ptree-label" :title="(node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file.path">
                  {{ node.label }}
                </span>
                <Tag
                  v-if="(node.data as Extract<ExplorerNodeData, { kind: 'file' }>).tag"
                  :value="(node.data as Extract<ExplorerNodeData, { kind: 'file' }>).tag"
                  :severity="(node.data as Extract<ExplorerNodeData, { kind: 'file' }>).tag === 'local' ? 'success' : 'info'"
                  class="ptree-tag"
                />
                <span
                  v-if="dirtyPaths.has((node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file.path)"
                  class="dirty-dot"
                  title="Unsaved changes"
                >
                  ●
                </span>
                <span class="ptree-acts" @click.stop>
                  <Button
                    icon="pi pi-pencil"
                    size="small"
                    text
                    rounded
                    class="ptree-btn"
                    v-tooltip.top="`Rename ${(node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file.path}`"
                    @click="renaming = (node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file"
                  />
                  <Button
                    icon="pi pi-trash"
                    size="small"
                    severity="danger"
                    text
                    rounded
                    class="ptree-btn"
                    v-tooltip.top="`Delete ${(node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file.path}`"
                    @click="deleteFile((node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file)"
                  />
                </span>
              </template>
            </div>
          </template>
        </Tree>
      </div>
      <footer class="who">{{ me ?? "" }}</footer>
    </nav>
    <div class="scrim" @click="drawer = false" />

    <main class="main">
      <Message v-if="error" severity="error" closable class="banner-msg" @close="error = undefined">{{ error }}</Message>

      <NodesView v-if="view === 'nodes'" />
      <SubscriptionsView v-else-if="view === 'subscriptions'" />
      <DotfilesView v-else-if="view === 'dotfiles'" />
      <CodeEditor v-else-if="file" :path="file.path" :content="text" :doc-key="docKey" @change="onEdit" />
      <p v-else class="empty">Choose a file from the explorer on the left.</p>
    </main>

    <footer class="status">{{ statusText }}</footer>

    <SaveDialog
      v-if="sheet === 'save' && space && file"
      :space="space"
      :file="file"
      :text="text"
      @close="sheet = undefined"
      @saved="onSaved"
    />
    <HistoryDialog
      v-if="sheet === 'history' && space && file"
      :space="space"
      :path="file.path"
      :current="text"
      @close="sheet = undefined"
      @load="onLoadHistory"
    />
    <NewFileDialog
      v-if="newFileModal && space"
      :space="space"
      :initial-dir="newFileModal.dir"
      :locked-preset="newFileModal.preset"
      :existing="stored"
      @close="newFileModal = null"
      @created="onCreated"
    />
  </div>
</template>
