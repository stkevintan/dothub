<script setup lang="ts">
import Button from "primevue/button";
import Message from "primevue/message";
import Tag from "primevue/tag";
import { useConfirm } from "primevue/useconfirm";
import { useToast } from "primevue/usetoast";
import { computed, onMounted, ref } from "vue";
import { nodesApi, type NodeSummary } from "../api.js";
import NodeFormDialog from "./NodeFormDialog.vue";

const confirm = useConfirm();
const toast = useToast();

const nodes = ref<NodeSummary[]>();
const tagFilter = ref("");
const sheet = ref<"new" | string>();
const error = ref<string>();

function load() {
  nodesApi.list().then(
    (r) => {
      nodes.value = r.nodes;
      error.value = undefined;
    },
    (e) => {
      error.value = (e as Error).message;
    },
  );
}

onMounted(load);

const allTags = computed(() => {
  const s = new Set<string>();
  for (const n of nodes.value ?? []) {
    for (const t of n.tags) s.add(t);
  }
  return [...s].sort();
});

const visible = computed(() => {
  if (!nodes.value) return [];
  if (!tagFilter.value) return nodes.value;
  return nodes.value.filter((n) => n.tags.includes(tagFilter.value));
});

function done(msg: string) {
  sheet.value = undefined;
  toast.add({ severity: "success", summary: msg, life: 3000 });
  load();
}

function toggleEnabled(n: NodeSummary) {
  nodesApi.patch(n.id, { enabled: !n.enabled }).then(
    () => {
      toast.add({ severity: "success", summary: `${n.name} ${n.enabled ? "disabled" : "enabled"} (live)`, life: 2500 });
      load();
    },
    (e) => {
      error.value = (e as Error).message;
    },
  );
}

function remove(n: NodeSummary) {
  confirm.require({
    header: "Delete node",
    message: `Delete node "${n.name}"?`,
    icon: "pi pi-exclamation-triangle",
    acceptProps: { label: "Delete", severity: "danger" },
    rejectProps: { label: "Cancel", severity: "secondary", text: true },
    accept: () => {
      nodesApi.remove(n.id).then(
        () => {
          toast.add({ severity: "info", summary: `Deleted ${n.name}`, life: 2500 });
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
          <h2>Proxy nodes</h2>
          <p class="hint">
            Stored encrypted (AES-256-GCM) in D1. Subscriptions render live from enabled nodes on every client refresh.
          </p>
        </div>
        <Button label="Add / Import" icon="pi pi-plus" size="small" @click="sheet = 'new'" />
      </div>

      <div v-if="allTags.length > 0" class="tag-filter" role="tablist" aria-label="Filter by tag">
        <Button
          :label="`All (${nodes?.length ?? 0})`"
          size="small"
          :severity="!tagFilter ? 'primary' : 'secondary'"
          :outlined="!!tagFilter"
          rounded
          @click="tagFilter = ''"
        />
        <Button
          v-for="t in allTags"
          :key="t"
          :label="t"
          size="small"
          :severity="tagFilter === t ? 'primary' : 'secondary'"
          :outlined="tagFilter !== t"
          rounded
          @click="tagFilter = tagFilter === t ? '' : t"
        />
      </div>

      <p v-if="!nodes" class="hint">Loading…</p>
      <p v-else-if="!visible.length" class="hint">
        {{
          nodes.length
            ? `No nodes with tag "${tagFilter}".`
            : "No nodes yet. Click + Add / Import to paste share links, Clash YAML, or sing-box JSON."
        }}
      </p>

      <div v-else class="card-list">
        <div v-for="n in visible" :key="n.id" class="list-card" :class="{ disabled: !n.enabled }">
          <div class="grow">
            <div class="row-title">
              <strong>{{ n.name }}</strong>
              <Tag v-if="!n.enabled" value="disabled" severity="secondary" />
              <Tag v-for="t in n.tags" :key="t" :value="t" severity="info" />
            </div>
            <div class="hint">{{ n.type }} · {{ n.server }}:{{ n.port }}</div>
          </div>
          <div class="row-actions">
            <Button
              :label="n.enabled ? 'Disable' : 'Enable'"
              size="small"
              severity="secondary"
              outlined
              @click="toggleEnabled(n)"
            />
            <Button label="Edit" icon="pi pi-pencil" size="small" severity="secondary" outlined @click="sheet = n.id" />
            <Button
              icon="pi pi-trash"
              size="small"
              severity="danger"
              text
              aria-label="Delete node"
              @click="remove(n)"
            />
          </div>
        </div>
      </div>
    </section>

    <NodeFormDialog v-if="sheet" :id="sheet === 'new' ? undefined : sheet" @close="sheet = undefined" @done="done" />
  </div>
</template>
