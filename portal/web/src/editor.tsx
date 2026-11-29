import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, indentOnInput, syntaxHighlighting, defaultHighlightStyle } from "@codemirror/language";
import { unifiedMergeView } from "@codemirror/merge";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Transaction, type Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, drawSelection, highlightActiveLine, keymap, lineNumbers } from "@codemirror/view";
import { useEffect, useRef } from "preact/hooks";
import { languageFor } from "./languages.js";

const darkQuery = () => window.matchMedia("(prefers-color-scheme: dark)");

/** Theme compartment that follows the system light/dark setting. */
function useTheme(view: { current?: EditorView }, theme: Compartment) {
  useEffect(() => {
    const mq = darkQuery();
    const on = () => view.current?.dispatch({ effects: theme.reconfigure(mq.matches ? oneDark : []) });
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
}

interface Props {
  path: string;
  content: string;
  /** Replaces the document when it changes (e.g. path + stored version), not on every keystroke. */
  docKey: string;
  readOnly?: boolean;
  onChange?: (text: string) => void;
}

export function Editor({ path, content, docKey, readOnly = false, onChange }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | undefined>(undefined);
  const lang = useRef(new Compartment());
  const theme = useRef(new Compartment());
  const ro = useRef(new Compartment());
  const changed = useRef(onChange);
  changed.current = onChange;

  useEffect(() => {
    const v = new EditorView({
      parent: host.current!,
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
          ro.current.of(EditorState.readOnly.of(readOnly)),
          lang.current.of([]),
          theme.current.of(darkQuery().matches ? oneDark : []),
          EditorView.contentAttributes.of({ autocapitalize: "off", autocorrect: "off", spellcheck: "false" }),
          EditorView.updateListener.of((u) => {
            // Only user edits (typing, paste, undo…) count; loading a document does not.
            if (u.docChanged && u.transactions.some((t) => t.annotation(Transaction.userEvent) !== undefined)) changed.current?.(u.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = v;
    return () => v.destroy();
  }, []);
  useTheme(view, theme.current);

  useEffect(() => {
    view.current?.dispatch({ effects: ro.current.reconfigure(EditorState.readOnly.of(readOnly)) });
  }, [readOnly]);

  useEffect(() => {
    const v = view.current;
    if (!v) return;
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: content }, selection: { anchor: 0 }, scrollIntoView: true });
    let cancelled = false;
    languageFor(path).then((ext) => {
      if (!cancelled) v.dispatch({ effects: lang.current.reconfigure(ext) });
    });
    return () => {
      cancelled = true;
    };
  }, [docKey]);

  return <div class="editor" ref={host} />;
}

/** Read-only unified diff of `original` → `modified`. */
export function Diff({ path, original, modified }: { path: string; original: string; modified: string }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | undefined>(undefined);
  const theme = useRef(new Compartment());
  useEffect(() => {
    let v: EditorView | undefined;
    let cancelled = false;
    languageFor(path).then((language: Extension) => {
      if (cancelled) return;
      v = new EditorView({
        parent: host.current!,
        state: EditorState.create({
          doc: modified,
          extensions: [
            lineNumbers(),
            EditorView.lineWrapping,
            EditorState.readOnly.of(true),
            EditorView.editable.of(false),
            syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
            language,
            theme.current.of(darkQuery().matches ? oneDark : []),
            unifiedMergeView({ original, mergeControls: false, highlightChanges: true }),
          ],
        }),
      });
      view.current = v;
    });
    return () => {
      cancelled = true;
      v?.destroy();
    };
  }, [original, modified, path]);
  useTheme(view, theme.current);
  return <div class="diff" ref={host} />;
}
