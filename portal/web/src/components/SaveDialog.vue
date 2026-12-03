<script setup lang="ts">
import Button from "primevue/button";
import Dialog from "primevue/dialog";
import Message from "primevue/message";
import { ref } from "vue";
import { ApiError, api, type StoredFile } from "../api.js";
import DiffViewer from "./DiffViewer.vue";

const props = defineProps<{
  space: string;
  file: StoredFile;
  text: string;
}>();

const emit = defineEmits<{
  close: [];
  saved: [version: number];
}>();

const busy = ref(false);
const error = ref<string>();

async function save() {
  busy.value = true;
  error.value = undefined;
  try {
    const r = await api.save(props.space, props.file.path, props.text, props.file.version);
    emit("saved", r.version);
  } catch (e) {
    const err = e as ApiError;
    error.value =
      err.status === 409
        ? `${err.message}. Your edit is kept in the editor; reload the file to see the newer version.`
        : err.message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog
    visible
    modal
    :header="`Save ${file.path}`"
    :style="{ width: 'min(960px, 94vw)' }"
    @update:visible="(v) => !v && emit('close')"
  >
    <div class="dlg-stack">
      <DiffViewer :path="file.path" :original="file.content" :modified="text" />
      <Message v-if="error" severity="error" :closable="false">{{ error }}</Message>
      <p class="hint">
        Syntax checked on save; proxy subscriptions update immediately. Use Check to verify with real sing-box and mihomo.
      </p>
    </div>
    <template #footer>
      <Button label="Cancel" severity="secondary" text @click="emit('close')" />
      <Button
        :label="busy ? 'Saving…' : `Save as version ${file.version + 1}`"
        icon="pi pi-save"
        :loading="busy"
        @click="save"
      />
    </template>
  </Dialog>
</template>
