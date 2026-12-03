<script setup lang="ts">
import Button from "primevue/button";
import InputText from "primevue/inputtext";
import Message from "primevue/message";
import Select from "primevue/select";
import SelectButton from "primevue/selectbutton";
import Tag from "primevue/tag";
import Tree, { type TreeExpandedKeys, type TreeSelectionKeys } from "primevue/tree";
import type { TreeNode as PrimeTreeNode } from "primevue/treenode";
import { useConfirm } from "primevue/useconfirm";
import { useToast } from "primevue/usetoast";
import { computed, onMounted, ref, watch } from "vue";
import { api, dotfilesApi, type DotfilesTokenView, type StoredFile } from "../api.js";
import { buildRelativeTreeNodes, type ExplorerNodeData } from "../explorer.js";
import CodeEditor from "./CodeEditor.vue";
import HistoryDialog from "./HistoryDialog.vue";
import InlineRenameInput from "./InlineRenameInput.vue";
import SaveDialog from "./SaveDialog.vue";

const BUILTIN_SYSTEMS = ["macos", "linux", "windows"] as const;
const SYSTEM_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const TEMPLATES = [
  { id: "zshrc", label: ".zshrc", path: ".zshrc", content: "# Zsh configuration\nexport EDITOR=vim\nalias ll='ls -la'\n" },
  { id: "bashrc", label: ".bashrc", path: ".bashrc", content: "# Bash configuration\nexport EDITOR=vim\nalias ll='ls -la'\n" },
  {
    id: "gitconfig",
    label: ".gitconfig",
    path: ".gitconfig",
    content: "[init]\n\tdefaultBranch = main\n[pull]\n\trebase = true\n",
  },
  { id: "vimrc", label: ".vimrc", path: ".vimrc", content: "set number\nset expandtab\nset shiftwidth=2\n" },
  {
    id: "ps1",
    label: "PowerShell Profile",
    path: "Documents/PowerShell/Microsoft.PowerShell_profile.ps1",
    content: "# PowerShell profile\nSet-Alias ll Get-ChildItem\n",
  },
  { id: "custom", label: "Custom path…", path: "", content: "" },
];

function stripLayer(path: string, layer: string): string {
  const prefix = `${layer}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

const confirm = useConfirm();
const toast = useToast();

const files = ref<Map<string, StoredFile>>(new Map());
const tokens = ref<DotfilesTokenView[]>([]);
const customSystems = ref<string[]>([]);
const layer = ref("common");
const tab = ref<"files" | "sync">("files");
const selected = ref<string>();
const drafts = ref<Map<string, string>>(new Map());
const docKey = ref("");
const sheet = ref<"save" | "history">();
const renaming = ref<StoredFile | null>(null);
const renameBusy = ref(false);
const creating = ref(false);
const tpl = ref("zshrc");
const newRelPath = ref(".zshrc");
const addingSys = ref(false);
const newSys = ref("");
const tokName = ref("");
const tokSys = ref("macos");
const busy = ref(false);
const error = ref<string>();

const expandedKeys = ref<TreeExpandedKeys>({
  "sec:layer": true,
  "sec:inherited": true,
  "sec:unlayered": true,
});

const tabOptions = computed(() => [
  { label: "Files", value: "files" },
  { label: `Sync (${tokens.value.length})`, value: "sync" },
]);

const allSystems = computed(() => [...BUILTIN_SYSTEMS, ...customSystems.value]);
const allLayers = computed(() => ["common", ...allSystems.value]);

const layerFiles = computed(() => {
  const prefix = `${layer.value}/`;
  return [...files.value.values()]
    .filter((f) => f.path.startsWith(prefix))
    .sort((a, b) => a.path.localeCompare(b.path));
});

const inheritedFiles = computed(() => {
  if (layer.value === "common") return [];
  const ownRels = new Set(layerFiles.value.map((f) => stripLayer(f.path, layer.value)));
  return [...files.value.values()]
    .filter((f) => f.path.startsWith("common/") && !ownRels.has(stripLayer(f.path, "common")))
    .sort((a, b) => a.path.localeCompare(b.path));
});

const unlayeredFiles = computed(() => {
  const known = new Set(allLayers.value);
  return [...files.value.values()]
    .filter((f) => {
      const slash = f.path.indexOf("/");
      return slash <= 0 || !known.has(f.path.slice(0, slash));
    })
    .sort((a, b) => a.path.localeCompare(b.path));
});

const treeNodes = computed<PrimeTreeNode[]>(() => {
  const nodes: PrimeTreeNode[] = [
    {
      key: "sec:layer",
      label: layer.value === "common" ? "COMMON (ALL SYSTEMS)" : `${layer.value.toUpperCase()} FILES`,
      icon: "pi pi-folder-open",
      selectable: false,
      data: { kind: "section", section: "routing", dir: `${layer.value}/`, count: layerFiles.value.length } satisfies ExplorerNodeData,
      children: buildRelativeTreeNodes(
        layerFiles.value.map((f) => {
          const rel = stripLayer(f.path, layer.value);
          const overridesCommon = layer.value !== "common" && files.value.has(`common/${rel}`);
          return { file: f, rel, prefix: `${layer.value}/`, tag: overridesCommon ? "override" : undefined };
        }),
        `layer:${layer.value}:`,
      ),
    },
  ];

  if (layer.value !== "common" && inheritedFiles.value.length > 0) {
    nodes.push({
      key: "sec:inherited",
      label: `INHERITED FROM COMMON (${inheritedFiles.value.length})`,
      icon: "pi pi-share-alt",
      selectable: false,
      data: { kind: "section", section: "ruleSets", dir: "common/", count: inheritedFiles.value.length } satisfies ExplorerNodeData,
      children: buildRelativeTreeNodes(
        inheritedFiles.value.map((cf) => ({
          file: cf,
          rel: stripLayer(cf.path, "common"),
          prefix: "common/",
          tag: "common",
          inherited: true,
        })),
        "inherited:",
      ),
    });
  }

  if (unlayeredFiles.value.length > 0) {
    nodes.push({
      key: "sec:unlayered",
      label: `UNLAYERED / LEGACY (${unlayeredFiles.value.length})`,
      icon: "pi pi-exclamation-circle",
      selectable: false,
      data: { kind: "section", section: "templates", dir: "", count: unlayeredFiles.value.length } satisfies ExplorerNodeData,
      children: buildRelativeTreeNodes(
        unlayeredFiles.value.map((uf) => ({
          file: uf,
          rel: uf.path,
          prefix: "",
          unlayered: true,
        })),
        "unlayered:",
      ),
    });
  }
  return nodes;
});

// Auto-expand nested folder keys when tree changes
watch(
  treeNodes,
  (list) => {
    const next: TreeExpandedKeys = { ...expandedKeys.value };
    const walk = (arr: PrimeTreeNode[]) => {
      for (const n of arr) {
        if (n.key && n.children && !(n.key in next)) next[n.key] = true;
        if (n.children) walk(n.children);
      }
    };
    walk(list);
    expandedKeys.value = next;
  },
  { immediate: true },
);

const selectionKeys = computed<TreeSelectionKeys>(() => (selected.value ? { [selected.value]: true } : {}));
const file = computed(() => (selected.value ? files.value.get(selected.value) : undefined));
const text = computed(() => (selected.value ? (drafts.value.get(selected.value) ?? file.value?.content ?? "") : ""));
const dirty = computed(() => !!file.value && drafts.value.has(file.value.path) && drafts.value.get(file.value.path) !== file.value.content);

function isDirty(path: string): boolean {
  const f = files.value.get(path);
  return !!f && drafts.value.has(path) && drafts.value.get(path) !== f.content;
}

async function reload(keepPath?: string) {
  busy.value = true;
  try {
    const [fr, tr] = await Promise.all([api.files("dotfiles"), dotfilesApi.tokens()]);
    const map = new Map(fr.files.map((f) => [f.path, f]));
    files.value = map;
    tokens.value = tr.tokens;
    const discovered = new Set<string>(tr.systems);
    for (const f of fr.files) {
      const i = f.path.indexOf("/");
      if (i > 0) {
        const top = f.path.slice(0, i);
        if (top !== "common" && SYSTEM_RE.test(top)) discovered.add(top);
      }
    }
    customSystems.value = [...discovered].filter((s) => !(BUILTIN_SYSTEMS as readonly string[]).includes(s)).sort();
    if (keepPath && map.has(keepPath)) {
      selected.value = keepPath;
      docKey.value = `${keepPath}@${map.get(keepPath)!.version}@${Date.now()}`;
    }
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}

onMounted(() => reload());

function openFile(p: string) {
  const f = files.value.get(p);
  if (!f) return;
  error.value = undefined;
  selected.value = p;
  docKey.value = `${p}@${f.version}@${Date.now()}`;
}

function onNodeSelect(node: PrimeTreeNode) {
  const d = node.data as ExplorerNodeData | undefined;
  if (!d || d.kind !== "file") return;
  if (d.inherited) {
    layer.value = "common";
  }
  openFile(d.file.path);
}

function switchLayer(next: string) {
  layer.value = next;
  error.value = undefined;
  const prefix = `${next}/`;
  if (selected.value && !selected.value.startsWith(prefix)) {
    const first = [...files.value.values()]
      .filter((f) => f.path.startsWith(prefix))
      .sort((a, b) => a.path.localeCompare(b.path))[0];
    if (first) openFile(first.path);
    else selected.value = undefined;
  }
}

function startCreate() {
  creating.value = true;
  tpl.value = layer.value === "windows" ? "ps1" : "zshrc";
  newRelPath.value = layer.value === "windows" ? "Documents/PowerShell/Microsoft.PowerShell_profile.ps1" : ".zshrc";
}

function onTplChange(id: string) {
  tpl.value = id;
  const found = TEMPLATES.find((t) => t.id === id);
  if (found && found.path) newRelPath.value = found.path;
}

async function createFile() {
  const rel = newRelPath.value.trim().replace(/^\/+/, "");
  if (!rel || rel.includes("..") || rel.includes("\\")) {
    error.value = "Enter a valid relative path (e.g. .zshrc or .config/starship.toml)";
    return;
  }
  const full = `${layer.value}/${rel}`;
  if (files.value.has(full)) {
    error.value = `${full} already exists`;
    return;
  }
  const preset = TEMPLATES.find((t) => t.id === tpl.value);
  const initial = preset && preset.id !== "custom" ? preset.content : "";
  try {
    await api.save("dotfiles", full, initial, 0);
    creating.value = false;
    toast.add({ severity: "success", summary: `Created ${full}`, life: 2500 });
    await reload(full);
  } catch (err) {
    error.value = (err as Error).message;
  }
}

async function overrideInherited(commonFile: StoredFile) {
  if (layer.value === "common") return;
  const rel = stripLayer(commonFile.path, "common");
  const target = `${layer.value}/${rel}`;
  try {
    await api.save("dotfiles", target, commonFile.content, 0);
    toast.add({ severity: "success", summary: `Created ${layer.value} override: ${rel}`, life: 2500 });
    await reload(target);
  } catch (err) {
    error.value = (err as Error).message;
  }
}

function deleteFile(target: StoredFile) {
  confirm.require({
    header: "Delete dotfile",
    message: `Delete ${target.path}? Machines syncing this system will remove it on next sync.`,
    icon: "pi pi-exclamation-triangle",
    acceptProps: { label: "Delete", severity: "danger" },
    rejectProps: { label: "Cancel", severity: "secondary", text: true },
    accept: async () => {
      try {
        await api.remove("dotfiles", target.path, target.version);
        toast.add({ severity: "info", summary: `Deleted ${target.path}`, life: 2500 });
        const nextDrafts = new Map(drafts.value);
        nextDrafts.delete(target.path);
        drafts.value = nextDrafts;
        const wasSelected = target.path === selected.value;
        if (wasSelected) selected.value = undefined;
        await reload(wasSelected ? undefined : selected.value);
      } catch (err) {
        error.value = (err as Error).message;
      }
    },
  });
}

async function moveUnlayeredToCommon(f: StoredFile) {
  const target = `common/${f.path.replace(/^\/+/, "")}`;
  if (files.value.has(target)) {
    error.value = `${target} already exists`;
    return;
  }
  try {
    await api.rename("dotfiles", f.path, target, f.version);
    layer.value = "common";
    toast.add({ severity: "success", summary: `Moved ${f.path} → ${target}`, life: 2500 });
    await reload(target);
  } catch (err) {
    error.value = (err as Error).message;
  }
}

async function commitRename(f: StoredFile, prefix: string, nextRel: string) {
  const to = prefix && !nextRel.startsWith(prefix) ? `${prefix}${nextRel}` : nextRel;
  if (!to || to === f.path) {
    renaming.value = null;
    return;
  }
  if (files.value.has(to)) {
    error.value = `${to} already exists`;
    renaming.value = null;
    return;
  }
  renameBusy.value = true;
  error.value = undefined;
  try {
    await api.rename("dotfiles", f.path, to, f.version);
    const wasSelected = f.path === selected.value;
    renaming.value = null;
    if (drafts.value.has(f.path)) {
      const nextDrafts = new Map(drafts.value);
      nextDrafts.set(to, nextDrafts.get(f.path)!);
      nextDrafts.delete(f.path);
      drafts.value = nextDrafts;
    }
    toast.add({ severity: "success", summary: `Renamed ${f.path} → ${to}`, life: 2500 });
    await reload(wasSelected ? to : selected.value);
  } catch (err) {
    error.value = (err as Error).message;
    renaming.value = null;
  } finally {
    renameBusy.value = false;
  }
}

function addCustomSystem() {
  const s = newSys.value.trim().toLowerCase();
  if (!SYSTEM_RE.test(s) || s === "common") {
    error.value = "System name must be lowercase letters, digits, or hyphens (not 'common').";
    return;
  }
  if (!allSystems.value.includes(s)) customSystems.value = [...customSystems.value, s].sort();
  addingSys.value = false;
  newSys.value = "";
  switchLayer(s);
  tokSys.value = s;
}

async function createToken() {
  const name = tokName.value.trim();
  if (!name) {
    error.value = "Enter a machine/token name (e.g. macbook-pro).";
    return;
  }
  try {
    await dotfilesApi.createToken(name, tokSys.value);
    tokName.value = "";
    toast.add({ severity: "success", summary: `Created sync token "${name}" for ${tokSys.value}`, life: 2500 });
    await reload(selected.value);
  } catch (err) {
    error.value = (err as Error).message;
  }
}

function rotateToken(name: string) {
  confirm.require({
    header: "Rotate sync token",
    message: `Rotate token "${name}"? Existing machines using it must re-run the install command.`,
    icon: "pi pi-refresh",
    acceptProps: { label: "Rotate", severity: "warn" },
    rejectProps: { label: "Cancel", severity: "secondary", text: true },
    accept: async () => {
      try {
        await dotfilesApi.rotateToken(name);
        toast.add({ severity: "success", summary: `Rotated token "${name}"`, life: 2500 });
        await reload(selected.value);
      } catch (err) {
        error.value = (err as Error).message;
      }
    },
  });
}

function removeToken(name: string) {
  confirm.require({
    header: "Revoke sync token",
    message: `Revoke sync token "${name}"?`,
    icon: "pi pi-exclamation-triangle",
    acceptProps: { label: "Revoke", severity: "danger" },
    rejectProps: { label: "Cancel", severity: "secondary", text: true },
    accept: async () => {
      try {
        await dotfilesApi.removeToken(name);
        toast.add({ severity: "info", summary: `Revoked token "${name}"`, life: 2500 });
        await reload(selected.value);
      } catch (err) {
        error.value = (err as Error).message;
      }
    },
  });
}

async function copyCmd(val: string) {
  try {
    await navigator.clipboard.writeText(val);
    toast.add({ severity: "success", summary: "Copied command", life: 2000 });
  } catch {
    error.value = "Clipboard copy failed";
  }
}

function onEdit(v: string) {
  if (!file.value) return;
  const next = new Map(drafts.value);
  next.set(file.value.path, v);
  drafts.value = next;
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
</script>

<template>
  <div class="df-wrap">
    <div class="df-bar">
      <div class="df-systems" role="tablist" aria-label="Dotfiles systems">
        <Button
          v-for="l in allLayers"
          :key="l"
          :label="l"
          size="small"
          :severity="layer === l ? 'primary' : 'secondary'"
          :outlined="layer !== l"
          rounded
          @click="switchLayer(l)"
        />
        <form v-if="addingSys" class="df-add-sys" @submit.prevent="addCustomSystem">
          <InputText v-model="newSys" placeholder="e.g. wsl" size="small" autofocus />
          <Button type="submit" label="Add" size="small" />
          <Button type="button" icon="pi pi-times" size="small" severity="secondary" text @click="addingSys = false" />
        </form>
        <Button
          v-else
          label="System"
          icon="pi pi-plus"
          size="small"
          severity="secondary"
          outlined
          rounded
          @click="addingSys = true"
        />
      </div>
      <SelectButton v-model="tab" :options="tabOptions" option-label="label" option-value="value" :allow-empty="false" />
    </div>

    <Message v-if="error" severity="error" closable class="banner-msg" @close="error = undefined">{{ error }}</Message>

    <div v-if="tab === 'files'" class="df-body">
      <aside class="df-side">
        <div class="df-side-hd">
          <span>{{ layer === "common" ? "COMMON" : layer.toUpperCase() }}</span>
          <Button label="New" icon="pi pi-plus" size="small" text @click="startCreate" />
        </div>

        <form v-if="creating" class="df-new-form" @submit.prevent="createFile">
          <Select
            :model-value="tpl"
            :options="TEMPLATES"
            option-label="label"
            option-value="id"
            size="small"
            fluid
            @update:model-value="onTplChange"
          />
          <InputText v-model="newRelPath" placeholder="Relative to $HOME, e.g. .zshrc" size="small" fluid />
          <div class="df-new-acts">
            <Button type="submit" label="Create" size="small" />
            <Button type="button" label="Cancel" size="small" severity="secondary" text @click="creating = false" />
          </div>
        </form>

        <Tree
          v-model:expanded-keys="expandedKeys"
          :value="treeNodes"
          :selection-keys="selectionKeys"
          selection-mode="single"
          :filter="true"
          filter-mode="lenient"
          filter-placeholder="Filter dotfiles…"
          class="explorer-tree"
          @node-select="onNodeSelect"
        >
          <template #default="{ node }">
            <div v-if="(node.data as ExplorerNodeData)?.kind === 'section'" class="ptree-section">
              <span class="ptree-sec-label">{{ node.label }}</span>
            </div>

            <div v-else-if="(node.data as ExplorerNodeData)?.kind === 'folder'" class="ptree-folder">
              <span class="ptree-label">{{ node.label }}</span>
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
                  :severity="(node.data as Extract<ExplorerNodeData, { kind: 'file' }>).tag === 'override' ? 'success' : 'secondary'"
                  class="ptree-tag"
                />
                <span
                  v-if="isDirty((node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file.path)"
                  class="dirty-dot"
                  title="Unsaved changes"
                >
                  ●
                </span>
                <span class="ptree-acts" @click.stop>
                  <Button
                    v-if="(node.data as Extract<ExplorerNodeData, { kind: 'file' }>).inherited"
                    icon="pi pi-clone"
                    size="small"
                    text
                    rounded
                    class="ptree-btn"
                    v-tooltip.top="`Create ${layer} override`"
                    @click="overrideInherited((node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file)"
                  />
                  <template v-else>
                    <Button
                      v-if="(node.data as Extract<ExplorerNodeData, { kind: 'file' }>).unlayered"
                      icon="pi pi-arrow-right"
                      size="small"
                      text
                      rounded
                      class="ptree-btn"
                      v-tooltip.top="'Move to common/'"
                      @click="moveUnlayeredToCommon((node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file)"
                    />
                    <Button
                      icon="pi pi-pencil"
                      size="small"
                      text
                      rounded
                      class="ptree-btn"
                      v-tooltip.top="'Rename'"
                      @click="renaming = (node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file"
                    />
                    <Button
                      icon="pi pi-trash"
                      size="small"
                      severity="danger"
                      text
                      rounded
                      class="ptree-btn"
                      v-tooltip.top="'Delete'"
                      @click="deleteFile((node.data as Extract<ExplorerNodeData, { kind: 'file' }>).file)"
                    />
                  </template>
                </span>
              </template>
            </div>
          </template>
        </Tree>
      </aside>

      <section class="df-editor">
        <template v-if="file">
          <div class="df-ed-bar">
            <span class="edtab-name">{{ file.path }}</span>
            <span v-if="dirty" class="dirty-dot" title="Unsaved changes">●</span>
            <span class="bar-spacer" />
            <Button label="History" icon="pi pi-history" size="small" severity="secondary" outlined @click="sheet = 'history'" />
            <Button label="Save" icon="pi pi-save" size="small" :disabled="!dirty" @click="sheet = 'save'" />
          </div>
          <div class="df-ed-pane">
            <CodeEditor :path="file.path" :content="text" :doc-key="docKey" @change="onEdit" />
          </div>
        </template>
        <div v-else class="df-empty">
          <p>
            Select a dotfile on the left, or click <strong>+ New</strong> to create one in <code>{{ layer }}/</code>.
          </p>
          <p class="hint">
            Files in <code>common/</code> sync to every machine; files in <code>macos/</code>, <code>linux/</code>, or
            <code>windows/</code> extend or override them.
          </p>
        </div>
      </section>
    </div>

    <div v-else class="df-sync">
      <form class="df-tok-form" @submit.prevent="createToken">
        <InputText v-model="tokName" placeholder="Machine name (e.g. macbook-pro, devbox-win)" class="grow" />
        <Select v-model="tokSys" :options="allSystems" />
        <Button type="submit" label="Create Sync Token" icon="pi pi-plus" :loading="busy" />
      </form>

      <p class="hint">
        Run the one-line command once on each machine. It backs up existing files to <code>~/.dotfiles-backup/</code>, applies
        <code>common/ + &lt;system&gt;/</code>, and installs a silent background job (launchd / systemd / Windows Task Scheduler)
        that polls with ETag every 5 minutes.
      </p>

      <div class="card-list">
        <article v-for="t in tokens" :key="t.name" class="list-card df-tok-card">
          <div class="df-tok-hd">
            <div class="row-title">
              <strong>{{ t.name }}</strong>
              <Tag :value="t.system" severity="info" />
            </div>
            <div class="row-actions">
              <Button label="Rotate" icon="pi pi-refresh" size="small" severity="secondary" outlined @click="rotateToken(t.name)" />
              <Button label="Revoke" icon="pi pi-trash" size="small" severity="danger" text @click="removeToken(t.name)" />
            </div>
          </div>
          <div class="df-cmd-row">
            <code>{{ t.system === "windows" ? t.installPs1 : t.installSh }}</code>
            <Button
              label="Copy"
              icon="pi pi-copy"
              size="small"
              @click="copyCmd(t.system === 'windows' ? t.installPs1 : t.installSh)"
            />
          </div>
          <details class="df-alt">
            <summary>{{ t.system === "windows" ? "POSIX / WSL command" : "Windows PowerShell command" }}</summary>
            <div class="df-cmd-row">
              <code>{{ t.system === "windows" ? t.installSh : t.installPs1 }}</code>
              <Button
                label="Copy"
                icon="pi pi-copy"
                size="small"
                severity="secondary"
                outlined
                @click="copyCmd(t.system === 'windows' ? t.installSh : t.installPs1)"
              />
            </div>
          </details>
        </article>
        <p v-if="tokens.length === 0" class="hint">No sync tokens yet. Create one above to connect a machine.</p>
      </div>
    </div>

    <SaveDialog
      v-if="sheet === 'save' && file"
      space="dotfiles"
      :file="file"
      :text="text"
      @close="sheet = undefined"
      @saved="onSaved"
    />
    <HistoryDialog
      v-if="sheet === 'history' && file"
      space="dotfiles"
      :path="file.path"
      :current="text"
      @close="sheet = undefined"
      @load="onLoadHistory"
    />
  </div>
</template>
