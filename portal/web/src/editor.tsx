import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, indentOnInput, syntaxHighlighting, defaultHighlightStyle } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, drawSelection, highlightActiveLine, keymap, lineNumbers } from "@codemirror/view";
import { useEffect, useRef } from "preact/hooks";
import { languageFor } from "./languages.js";

const dark = () => window.matchMedia("(prefers-color-scheme: dark)").matches;

interface Props {
  path: string;
  content: string;
  /** M1 is read-only; editing arrives with saving in M3. */
  readOnly: boolean;
}

export function Editor({ path, content, readOnly }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | undefined>(undefined);
  const lang = useRef(new Compartment());
  const theme = useRef(new Compartment());

  // Create once.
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
          EditorState.readOnly.of(readOnly),
          lang.current.of([]),
          theme.current.of(dark() ? oneDark : []),
          EditorView.contentAttributes.of({ autocapitalize: "off", autocorrect: "off", spellcheck: "false" }),
        ],
      }),
    });
    view.current = v;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () => v.dispatch({ effects: theme.current.reconfigure(mq.matches ? oneDark : []) });
    mq.addEventListener("change", onScheme);
    return () => {
      mq.removeEventListener("change", onScheme);
      v.destroy();
    };
  }, []);

  // New file: replace the document and language.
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
  }, [path, content]);

  return <div class="editor" ref={host} />;
}
