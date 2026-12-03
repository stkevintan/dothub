<script setup lang="ts">
import Button from "primevue/button";
import Checkbox from "primevue/checkbox";
import Dialog from "primevue/dialog";
import InputText from "primevue/inputtext";
import Message from "primevue/message";
import Select from "primevue/select";
import SelectButton from "primevue/selectbutton";
import Tag from "primevue/tag";
import { useConfirm } from "primevue/useconfirm";
import { useToast } from "primevue/usetoast";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { checkApi, subsApi, type Run, type SubNodeRef, type SubSelection, type SubscriptionView } from "../api.js";

const confirm = useConfirm();
const toast = useToast();

const data = ref<{ rules: string[]; nodes: SubNodeRef[]; tags: string[]; subscriptions: SubscriptionView[] }>();
const editing = ref<SubscriptionView | "new">();
const previewing = ref<string>();
const previewFormat = ref<"mihomo" | "singbox">("mihomo");
const previewContent = ref<string>();
const previewError = ref<string>();
const error = ref<string>();

const checkRuns = ref<Run[]>([]);
const checkRequestedAt = ref<Record<string, number>>({});
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let destroyed = false;

// Editor form state
const formName = ref("");
const formRule = ref("default");
const formPickedNodes = ref<string[]>([]);
const formPickedTags = ref<string[]>([]);
const formInclude = ref("");
const formExclude = ref("");
const formBusy = ref(false);
const formError = ref<string>();

const previewFormatOptions = [
  { label: "Mihomo / Clash (YAML)", value: "mihomo" },
  { label: "sing-box (JSON)", value: "singbox" },
];

function previewSelection(all: SubNodeRef[], sel: SubSelection): { matched: string[]; error?: string } {
  try {
    const inc = sel.include ? new RegExp(sel.include) : undefined;
    const exc = sel.exclude ? new RegExp(sel.exclude) : undefined;
    const names = new Set(sel.names ?? []);
    const tags = new Set(sel.tags ?? []);
    const everything = !names.size && !tags.size && !inc;
    return {
      matched: all
        .filter((n) => n.enabled)
        .filter(
          (n) => (everything || names.has(n.name) || n.tags.some((t) => tags.has(t)) || inc?.test(n.name)) && !exc?.test(n.name),
        )
        .map((n) => n.name),
    };
  } catch (e) {
    return { matched: [], error: (e as Error).message };
  }
}

const currentSel = computed<SubSelection>(() => ({
  names: formPickedNodes.value.length ? formPickedNodes.value : undefined,
  tags: formPickedTags.value.length ? formPickedTags.value : undefined,
  include: formInclude.value || undefined,
  exclude: formExclude.value || undefined,
}));

const liveSelection = computed(() => previewSelection(data.value?.nodes ?? [], currentSel.value));

function load() {
  subsApi.list().then(
    (r) => {
      data.value = r;
      error.value = undefined;
    },
    (e) => {
      error.value = (e as Error).message;
    },
  );
}

async function pollChecks(delay = 0) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (destroyed) return;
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

onMounted(() => {
  load();
  pollChecks(0);
});

onBeforeUnmount(() => {
  destroyed = true;
  clearTimeout(pollTimer);
});

function openEditor(target: SubscriptionView | "new") {
  editing.value = target;
  formError.value = undefined;
  if (target === "new") {
    formName.value = "";
    formRule.value = data.value?.rules[0] ?? "default";
    formPickedNodes.value = [];
    formPickedTags.value = [];
    formInclude.value = "";
    formExclude.value = "";
  } else {
    formName.value = target.name;
    formRule.value = target.rules;
    formPickedNodes.value = [...(target.nodes?.names ?? [])];
    formPickedTags.value = [...(target.nodes?.tags ?? [])];
    formInclude.value = target.nodes?.include ?? "";
    formExclude.value = target.nodes?.exclude ?? "";
  }
}

async function saveSub() {
  formBusy.value = true;
  formError.value = undefined;
  try {
    const sel = currentSel.value;
    const empty = !sel.names && !sel.tags && !sel.include && !sel.exclude;
    if (editing.value && editing.value !== "new") {
      await subsApi.update(editing.value.name, formRule.value, empty ? undefined : sel, editing.value.version);
      toast.add({ severity: "success", summary: `Updated ${editing.value.name} (live)`, life: 3000 });
    } else {
      const name = formName.value.trim().toLowerCase();
      await subsApi.create(name, formRule.value, empty ? undefined : sel);
      toast.add({ severity: "success", summary: `Created ${name} (live)`, life: 3000 });
    }
    editing.value = undefined;
    load();
  } catch (e) {
    formError.value = (e as Error).message;
  } finally {
    formBusy.value = false;
  }
}

function loadPreview() {
  const name = previewing.value;
  if (!name) return;
  previewContent.value = undefined;
  previewError.value = undefined;
  const reqName = name;
  const reqFmt = previewFormat.value;
  subsApi.preview(reqName, reqFmt).then(
    (r) => {
      if (previewing.value === reqName && previewFormat.value === reqFmt) previewContent.value = r.content;
    },
    (e) => {
      if (previewing.value === reqName && previewFormat.value === reqFmt) previewError.value = (e as Error).message;
    },
  );
}

watch([previewing, previewFormat], () => {
  if (previewing.value) loadPreview();
});

function copyText(text: string, label: string) {
  navigator.clipboard.writeText(text).then(
    () => toast.add({ severity: "success", summary: `Copied ${label}`, life: 2000 }),
    () => toast.add({ severity: "error", summary: "Clipboard copy failed", life: 2500 }),
  );
}

function runCheck(name: string) {
  checkApi.start("subscription", name).then(
    () => {
      checkRequestedAt.value = { ...checkRequestedAt.value, [name]: Date.now() };
      pollChecks(2500);
      toast.add({ severity: "info", summary: `Started sing-box & mihomo check for "${name}"`, life: 3000 });
    },
    (e) => {
      error.value = (e as Error).message;
    },
  );
}

function latestCheck(name: string): { label: string; severity: "info" | "success" | "danger"; url?: string; busy: boolean } | undefined {
  const title = `Check subscription: ${name}`;
  const run = checkRuns.value.find((r) => r.display_title === title);
  const reqAt = checkRequestedAt.value[name] ?? 0;
  const runAt = run ? new Date(run.created_at).getTime() : 0;
  if (reqAt && (!run || runAt < reqAt - 5000)) {
    return { label: "Checking…", severity: "info", busy: true };
  }
  if (!run) return undefined;
  if (run.status !== "completed") return { label: `Checking (${run.status})…`, severity: "info", url: run.html_url, busy: true };
  if (run.conclusion === "success") return { label: "Check ✓", severity: "success", url: run.html_url, busy: false };
  return { label: `Check ${run.conclusion ?? "failed"}`, severity: "danger", url: run.html_url, busy: false };
}

function regenerate(name: string) {
  confirm.require({
    header: "Rotate subscription link",
    message: `New link for "${name}"? The current link stops working immediately.`,
    icon: "pi pi-refresh",
    acceptProps: { label: "Generate new link", severity: "warn" },
    rejectProps: { label: "Cancel", severity: "secondary", text: true },
    accept: () => {
      subsApi.regenerate(name).then(
        () => {
          toast.add({ severity: "success", summary: `New token for ${name} (live)`, life: 3000 });
          load();
        },
        (e) => {
          error.value = (e as Error).message;
        },
      );
    },
  });
}

function removeSub(name: string) {
  confirm.require({
    header: "Delete subscription",
    message: `Delete subscription "${name}"? Its link stops working immediately.`,
    icon: "pi pi-exclamation-triangle",
    acceptProps: { label: "Delete", severity: "danger" },
    rejectProps: { label: "Cancel", severity: "secondary", text: true },
    accept: () => {
      subsApi.remove(name).then(
        () => {
          toast.add({ severity: "info", summary: `Deleted ${name}`, life: 2500 });
          load();
        },
        (e) => {
          error.value = (e as Error).message;
        },
      );
    },
  });
}
</script>

<template>
  <div class="page-wrap">
    <Message v-if="error" severity="error" closable @close="error = undefined">{{ error }}</Message>

    <section class="page-section">
      <div class="page-hd">
        <div>
          <h2>Subscriptions</h2>
          <p class="hint">
            Rendered live on every client refresh from D1. Use Preview to inspect the output immediately, or Check to validate with real sing-box &amp; mihomo.
          </p>
        </div>
        <Button label="New" icon="pi pi-plus" size="small" :disabled="!data" @click="openEditor('new')" />
      </div>

      <p v-if="!data" class="hint">Loading…</p>
      <p v-else-if="!data.subscriptions.length" class="hint">
        No subscriptions yet. Create one: pick a routing profile and nodes, and it gets its own link.
      </p>

      <div v-else class="card-list">
        <div v-for="s in data.subscriptions" :key="s.name" class="list-card sub-card" :class="{ missing: !!s.error }">
          <div class="grow">
            <div class="row-title">
              <strong>{{ s.name }}</strong>
              <Tag :value="s.rules" severity="secondary" />
              <template v-if="latestCheck(s.name)">
                <a
                  v-if="latestCheck(s.name)!.url"
                  :href="latestCheck(s.name)!.url"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="no-underline"
                >
                  <Tag :value="latestCheck(s.name)!.label" :severity="latestCheck(s.name)!.severity" />
                </a>
                <Tag v-else :value="latestCheck(s.name)!.label" :severity="latestCheck(s.name)!.severity" />
              </template>
            </div>
            <div class="hint">
              {{
                s.error ??
                `${s.matched.length} node(s): ${s.matched.join(", ") || "none"}${s.unknown.length ? ` · missing: ${s.unknown.join(", ")}` : ""}`
              }}
            </div>
            <div v-if="s.links" class="link-buttons">
              <Button
                label="Copy Clash link"
                icon="pi pi-copy"
                size="small"
                severity="secondary"
                outlined
                @click="copyText(s.links!.mihomo, `${s.name} (mihomo/Clash)`)"
              />
              <Button
                label="Copy sing-box link"
                icon="pi pi-copy"
                size="small"
                severity="secondary"
                outlined
                @click="copyText(s.links!.singbox, `${s.name} (sing-box)`)"
              />
            </div>
          </div>

          <div class="row-actions">
            <Button
              label="Preview"
              icon="pi pi-eye"
              size="small"
              severity="secondary"
              outlined
              @click="
                previewFormat = 'mihomo';
                previewing = s.name;
              "
            />
            <Button
              :label="latestCheck(s.name)?.busy ? 'Checking…' : 'Check'"
              icon="pi pi-check-circle"
              size="small"
              severity="secondary"
              outlined
              :disabled="latestCheck(s.name)?.busy"
              @click="runCheck(s.name)"
            />
            <Button label="Edit" icon="pi pi-pencil" size="small" severity="secondary" outlined @click="openEditor(s)" />
            <Button label="New link" icon="pi pi-refresh" size="small" severity="secondary" outlined @click="regenerate(s.name)" />
            <Button icon="pi pi-trash" size="small" severity="danger" text aria-label="Delete" @click="removeSub(s.name)" />
          </div>
        </div>
      </div>
    </section>

    <Dialog
      v-if="editing && data"
      visible
      modal
      :header="editing === 'new' ? 'New subscription' : `Edit ${editing.name}`"
      :style="{ width: 'min(640px, 94vw)' }"
      @update:visible="(v) => !v && (editing = undefined)"
    >
      <form class="dlg-stack" @submit.prevent="saveSub">
        <div v-if="editing === 'new'" class="field">
          <label>Name <span class="hint">(lower-case letters, digits, -)</span></label>
          <InputText v-model="formName" required pattern="[a-z0-9][a-z0-9\-]{0,39}" fluid />
        </div>

        <div class="field">
          <label>Routing profile</label>
          <Select v-model="formRule" :options="data.rules" fluid />
        </div>

        <fieldset v-if="data.tags.length > 0" class="check-group">
          <legend>Tags <span class="hint">(include any enabled node with these tags)</span></legend>
          <div class="check-grid">
            <div v-for="t in data.tags" :key="t" class="check-field">
              <Checkbox v-model="formPickedTags" :input-id="`sub-tag-${t}`" :value="t" />
              <label :for="`sub-tag-${t}`">{{ t }}</label>
            </div>
          </div>
        </fieldset>

        <fieldset class="check-group">
          <legend>Nodes <span class="hint">(none ticked and no tag/pattern = all enabled nodes)</span></legend>
          <div v-if="data.nodes.length" class="check-grid">
            <div v-for="n in data.nodes" :key="n.name" class="check-field">
              <Checkbox v-model="formPickedNodes" :input-id="`sub-node-${n.name}`" :value="n.name" />
              <label :for="`sub-node-${n.name}`">
                {{ n.name }} <span v-if="!n.enabled" class="hint">(disabled)</span>
              </label>
            </div>
          </div>
          <p v-else class="hint">No nodes yet: add them on the Nodes page.</p>
        </fieldset>

        <div class="form-grid">
          <div class="field">
            <label>Also include (regex)</label>
            <InputText v-model="formInclude" placeholder="e.g. HK|JP" fluid />
          </div>
          <div class="field">
            <label>Exclude (regex)</label>
            <InputText v-model="formExclude" placeholder="e.g. test" fluid />
          </div>
        </div>

        <Message v-if="liveSelection.error" severity="error" :closable="false">{{ liveSelection.error }}</Message>
        <p v-else class="hint">
          Will contain {{ liveSelection.matched.length }} node(s): {{ liveSelection.matched.join(", ") || "none" }}
        </p>

        <Message v-if="formError" severity="error" :closable="false">{{ formError }}</Message>

        <p v-if="editing === 'new'" class="hint">A token is generated for the new subscription; its links work immediately.</p>

        <div class="dlg-actions">
          <Button type="button" label="Cancel" severity="secondary" text @click="editing = undefined" />
          <Button
            type="submit"
            :label="formBusy ? 'Saving…' : editing === 'new' ? 'Create' : 'Save'"
            icon="pi pi-check"
            :loading="formBusy"
            :disabled="!!liveSelection.error || (editing === 'new' && !formName.trim())"
          />
        </div>
      </form>
    </Dialog>

    <Dialog
      v-if="previewing"
      visible
      modal
      :header="`Live preview: ${previewing}`"
      :style="{ width: 'min(960px, 94vw)' }"
      @update:visible="(v) => !v && (previewing = undefined)"
    >
      <div class="dlg-stack">
        <SelectButton
          v-model="previewFormat"
          :options="previewFormatOptions"
          option-label="label"
          option-value="value"
          :allow-empty="false"
        />
        <Message v-if="previewError" severity="error" :closable="false">{{ previewError }}</Message>
        <p v-else-if="previewContent === undefined" class="hint">Rendering live from D1…</p>
        <pre v-else class="preview-code">{{ previewContent }}</pre>
      </div>
      <template #footer>
        <Button
          v-if="previewContent"
          label="Copy output"
          icon="pi pi-copy"
          severity="secondary"
          outlined
          @click="copyText(previewContent, `${previewing} (${previewFormat})`)"
        />
        <Button label="Close" @click="previewing = undefined" />
      </template>
    </Dialog>
  </div>
</template>
