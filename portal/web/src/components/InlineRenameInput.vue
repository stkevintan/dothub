<script setup lang="ts">
import { nextTick, onMounted, ref } from "vue";

const props = defineProps<{
  initial: string;
  busy?: boolean;
}>();

const emit = defineEmits<{
  commit: [next: string];
  cancel: [];
}>();

const val = ref(props.initial);
const inputRef = ref<HTMLInputElement>();
let done = false;

onMounted(() => {
  nextTick(() => {
    const el = inputRef.value;
    if (!el) return;
    el.focus();
    const slash = props.initial.lastIndexOf("/");
    const dot = props.initial.lastIndexOf(".");
    const start = slash + 1;
    const end = dot > start ? dot : props.initial.length;
    el.setSelectionRange(start, end);
  });
});

function finish(commit: boolean) {
  if (done) return;
  done = true;
  const trimmed = val.value.trim().replace(/^\/+/, "");
  if (!commit || !trimmed || trimmed === props.initial) {
    emit("cancel");
  } else {
    emit("commit", trimmed);
  }
}

function onKeydown(e: KeyboardEvent) {
  e.stopPropagation();
  if (e.key === "Enter") {
    e.preventDefault();
    finish(true);
  } else if (e.key === "Escape") {
    e.preventDefault();
    finish(false);
  }
}
</script>

<template>
  <input
    ref="inputRef"
    v-model="val"
    type="text"
    class="tree-rename-input"
    :disabled="busy"
    aria-label="Rename file"
    @click.stop
    @dblclick.stop
    @keydown="onKeydown"
    @blur="finish(true)"
  />
</template>
