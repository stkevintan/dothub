<script setup lang="ts">
import Button from "primevue/button";
import Dialog from "primevue/dialog";
import Message from "primevue/message";
import Tag from "primevue/tag";
import { onMounted, ref } from "vue";
import { api, type Version } from "../api.js";
import DiffViewer from "./DiffViewer.vue";

const props = defineProps<{
  space: string;
  path: string;
  current: string;
}>();

const emit = defineEmits<{
  close: [];
  load: [content: string, version: number];
}>();

const versions = ref<Version[]>();
const picked = ref<{ version: number; content: string }>();
const error = ref<string>();

const when = (iso: string) => new Date(iso).toLocaleString();

onMounted(() => {
  api
    .history(props.space, props.path)
    .then(
      (r) => {
        versions.value = r.versions;
      },
      (e) => {
        error.value = (e as Error).message;
      },
    );
});

function pick(v: Version) {
  api
    .version(props.space, props.path, v.version)
    .then(
      (r) => {
        picked.value = { version: v.version, content: r.content };
      },
      (e) => {
        error.value = (e as Error).message;
      },
    );
}
</script>

<template>
  <Dialog
    visible
    modal
    :header="`History of ${path}`"
    :style="{ width: 'min(960px, 94vw)' }"
    @update:visible="(v) => !v && emit('close')"
  >
    <div class="dlg-stack">
      <Message v-if="error" severity="error" :closable="false">{{ error }}</Message>

      <template v-if="picked">
        <p class="hint">
          Version {{ picked.version }} compared with the editor (green = in the editor, red = in version {{ picked.version }}).
        </p>
        <DiffViewer :path="path" :original="picked.content" :modified="current" />
      </template>

      <p v-else-if="!versions" class="hint">Loading…</p>

      <div v-else class="history-list">
        <div v-for="v in versions" :key="v.version" class="history-row">
          <div class="grow">
            <div class="row-title">
              <strong>v{{ v.version }}</strong>
              <Tag v-if="v.deleted" value="deleted" severity="danger" />
            </div>
            <div class="hint">{{ when(v.updated_at) }} · {{ v.updated_by }}</div>
          </div>
          <Button v-if="!v.deleted" label="View" size="small" severity="secondary" outlined @click="pick(v)" />
        </div>
      </div>
    </div>

    <template #footer>
      <template v-if="picked">
        <Button label="Back" severity="secondary" text @click="picked = undefined" />
        <Button
          :label="`Load version ${picked.version} into editor`"
          icon="pi pi-history"
          @click="emit('load', picked.content, picked.version)"
        />
      </template>
      <Button v-else label="Close" severity="secondary" text @click="emit('close')" />
    </template>
  </Dialog>
</template>
