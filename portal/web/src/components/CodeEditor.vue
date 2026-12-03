<script setup lang="ts">
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, defaultHighlightStyle, foldGutter, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, drawSelection, highlightActiveLine, keymap, lineNumbers } from "@codemirror/view";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { languageFor } from "../languages.js";

const props = withDefaults(
  defineProps<{
    path: string;
    content: string;
    docKey: string;
    readOnly?: boolean;
  }>(),
  { readOnly: false },
);

const emit = defineEmits<{
  change: [text: string];
}>();

const host = ref<HTMLDivElement>();
let view: EditorView | undefined;
const lang = new Compartment();
const theme = new Compartment();
const ro = new Compartment();
let mq: MediaQueryList | undefined;
let onMqChange: (() => void) | undefined;
let langReq = 0;

function loadDoc() {
  if (!view) return;
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: props.content },
    selection: { anchor: 0 },
    scrollIntoView: true,
  });
  const req = ++langReq;
  languageFor(props.path).then((ext) => {
    if (view && req === langReq) {
      view.dispatch({ effects: lang.reconfigure(ext) });
    }
  });
}

onMounted(() => {
  mq = window.matchMedia("(prefers-color-scheme: dark)");
  view = new EditorView({
    parent: host.value!,
    state: EditorState.create({
      doc: "",
      extensions: [
        lineNumbers(),
        foldGutter(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
        EditorView.lineWrapping,
        ro.of(EditorState.readOnly.of(props.readOnly)),
        lang.of([]),
        theme.of(mq.matches ? oneDark : []),
        EditorView.contentAttributes.of({ autocapitalize: "off", autocorrect: "off", spellcheck: "false" }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged && u.transactions.some((t) => t.annotation(Transaction.userEvent) !== undefined)) {
            emit("change", u.state.doc.toString());
          }
        }),
      ],
    }),
  });
  onMqChange = () => view?.dispatch({ effects: theme.reconfigure(mq!.matches ? oneDark : []) });
  mq.addEventListener("change", onMqChange);
  loadDoc();
});

watch(
  () => props.readOnly,
  (val) => {
    view?.dispatch({ effects: ro.reconfigure(EditorState.readOnly.of(val)) });
  },
);

watch(
  () => props.docKey,
  () => {
    loadDoc();
  },
);

onBeforeUnmount(() => {
  if (mq && onMqChange) mq.removeEventListener("change", onMqChange);
  view?.destroy();
  view = undefined;
});
</script>

<template>
  <div ref="host" class="editor" />
</template>
