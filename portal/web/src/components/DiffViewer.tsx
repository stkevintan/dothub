import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { unifiedMergeView } from "@codemirror/merge";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, lineNumbers } from "@codemirror/view";
import { useEffect, useRef } from "react";
import { languageFor } from "../languages.js";

export interface DiffViewerProps {
  path: string;
  original: string;
  modified: string;
}

export function DiffViewer({ path, original, modified }: DiffViewerProps) {
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let stale = false;
    let view: EditorView | undefined;
    const isDark = () => document.documentElement.classList.contains("dark");
    const theme = new Compartment();
    const obs = new MutationObserver(() => {
      view?.dispatch({ effects: theme.reconfigure(isDark() ? oneDark : []) });
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    languageFor(path).then((language: Extension) => {
      if (stale || !hostRef.current) return;
      view = new EditorView({
        parent: hostRef.current,
        state: EditorState.create({
          doc: modified,
          extensions: [
            lineNumbers(),
            EditorView.lineWrapping,
            EditorState.readOnly.of(true),
            EditorView.editable.of(false),
            syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
            language,
            theme.of(isDark() ? oneDark : []),
            unifiedMergeView({ original, mergeControls: false, highlightChanges: true }),
          ],
        }),
      });
    });

    return () => {
      stale = true;
      obs.disconnect();
      view?.destroy();
    };
  }, [path, original, modified]);

  return <div ref={hostRef} className="cm-diff-host max-h-[54vh] overflow-auto rounded-md border" />;
}
