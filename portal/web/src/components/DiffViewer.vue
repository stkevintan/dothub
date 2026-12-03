<script setup lang="ts">
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { unifiedMergeView } from "@codemirror/merge";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, lineNumbers } from "@codemirror/view";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { languageFor } from "../languages.js";

const props = defineProps<{
  path: string;
  original: string;
  modified: string;
}>();

const host = ref<HTMLDivElement>();
let view: EditorView | undefined;
const theme = new Compartment();
let mq: MediaQueryList | undefined;
let onMqChange: (() => void) | undefined;
let reqId = 0;

function mountDiff() {
  view?.destroy();
  view = undefined;
  const req = ++reqId;
  languageFor(props.path).then((language: Extension) => {
    if (req !== reqId || !host.value) return;
    const isDark = mq?.matches ?? window.matchMedia("(prefers-color-scheme: dark)").matches;
    view = new EditorView({
      parent: host.value,
      state: EditorState.create({
        doc: props.modified,
        extensions: [
          lineNumbers(),
          EditorView.lineWrapping,
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          language,
          theme.of(isDark ? oneDark : []),
          unifiedMergeView({ original: props.original, mergeControls: false, highlightChanges: true }),
        ],
      }),
    });
  });
}

onMounted(() => {
  mq = window.matchMedia("(prefers-color-scheme: dark)");
  onMqChange = () => view?.dispatch({ effects: theme.reconfigure(mq!.matches ? oneDark : []) });
  mq.addEventListener("change", onMqChange);
  mountDiff();
});

watch(
  () => [props.path, props.original, props.modified],
  () => mountDiff(),
);

onBeforeUnmount(() => {
  if (mq && onMqChange) mq.removeEventListener("change", onMqChange);
  reqId++;
  view?.destroy();
  view = undefined;
});
</script>

<template>
  <div ref="host" class="diff" />
</template>
