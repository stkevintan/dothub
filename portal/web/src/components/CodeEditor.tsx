import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { useEffect, useRef } from "react";
import { languageFor } from "../languages.js";

export interface CodeEditorProps {
  path: string;
  content: string;
  docKey: string;
  onChange: (value: string) => void;
  onSave?: () => void;
}

export function CodeEditor({ path, content, docKey, onChange, onSave }: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompRef = useRef(new Compartment());
  const themeCompRef = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const isDark = () => document.documentElement.classList.contains("dark");
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: content,
        extensions: [
          lineNumbers(),
          history(),
          search(),
          EditorView.lineWrapping,
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          langCompRef.current.of([]),
          themeCompRef.current.of(isDark() ? oneDark : []),
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                onSaveRef.current?.();
                return true;
              },
            },
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
          ]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) onChangeRef.current(u.state.doc.toString());
          }),
        ],
      }),
    });
    viewRef.current = view;
    const obs = new MutationObserver(() => {
      view.dispatch({ effects: themeCompRef.current.reconfigure(isDark() ? oneDark : []) });
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => {
      obs.disconnect();
      view.destroy();
      viewRef.current = null;
    };
  }, [docKey]);

  useEffect(() => {
    let stale = false;
    languageFor(path).then((ext: Extension) => {
      if (!stale && viewRef.current) {
        viewRef.current.dispatch({ effects: langCompRef.current.reconfigure(ext) });
      }
    });
    return () => {
      stale = true;
    };
  }, [path, docKey]);

  return <div ref={hostRef} className="cm-editor-host flex-1 min-h-0 overflow-hidden" />;
}
