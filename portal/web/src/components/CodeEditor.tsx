import type * as Monaco from "monaco-editor";
import { useEffect, useRef } from "react";
import { languageIdFor, modelUriFor } from "../languages.js";
import { ensureMonaco } from "../monaco.js";

export interface CodeEditorProps {
  path: string;
  content: string;
  docKey: string;
  onChange?: (value: string) => void;
  onSave?: () => void;
  readOnly?: boolean;
  language?: string;
  disableSchema?: boolean;
}

let modelSeq = 0;

function currentTheme(): "vs-dark" | "vs" {
  return document.documentElement.classList.contains("dark") ? "vs-dark" : "vs";
}

function compactOptions(compact: boolean): Monaco.editor.IEditorOptions {
  return compact
    ? {
        fontSize: 12.5,
        lineNumbersMinChars: 3,
        lineDecorationsWidth: 4,
        glyphMargin: false,
        folding: false,
      }
    : {
        fontSize: 13,
        lineNumbersMinChars: 5,
        lineDecorationsWidth: 10,
        glyphMargin: true,
        folding: true,
      };
}

export function CodeEditor({ path, content, docKey, onChange, onSave, readOnly = false, language, disableSchema = false }: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const contentRef = useRef(content);
  contentRef.current = content;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  // Create the Monaco editor instance once and keep it mounted across file switches.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const monaco = ensureMonaco();
    const mq = window.matchMedia?.("(max-width: 767px)");

    const editor = monaco.editor.create(host, {
      model: null,
      theme: currentTheme(),
      readOnly: readOnlyRef.current,
      automaticLayout: true,
      minimap: { enabled: false },
      wordWrap: "on",
      tabSize: 2,
      insertSpaces: true,
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      renderLineHighlight: "line",
      quickSuggestions: { other: true, comments: false, strings: true },
      suggestOnTriggerCharacters: true,
      padding: { top: 8, bottom: 8 },
      ...compactOptions(mq?.matches ?? false),
    });
    editorRef.current = editor;

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      if (!readOnlyRef.current) onSaveRef.current?.();
    });

    const onMediaChange = (e: MediaQueryListEvent) => {
      editor.updateOptions(compactOptions(e.matches));
    };
    mq?.addEventListener("change", onMediaChange);

    const obs = new MutationObserver(() => {
      monaco.editor.setTheme(currentTheme());
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    return () => {
      mq?.removeEventListener("change", onMediaChange);
      obs.disconnect();
      editor.setModel(null);
      editor.dispose();
      editorRef.current = null;
    };
  }, []);

  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly });
  }, [readOnly]);

  // Swap the text model whenever the active document or its path changes so
  // both language highlighting and URI-based JSON/YAML schema matching stay accurate.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const monaco = ensureMonaco();

    const seq = ++modelSeq;
    const uri = monaco.Uri.parse(
      disableSchema ? `inmemory://portal-preview/${seq}/preview` : modelUriFor(path, `edit-${seq}`),
    );
    monaco.editor.getModel(uri)?.dispose();
    const model = monaco.editor.createModel(contentRef.current, language ?? languageIdFor(path), uri);
    editor.setModel(model);

    const changeSub = model.onDidChangeContent(() => {
      if (!readOnlyRef.current) onChangeRef.current?.(model.getValue());
    });

    return () => {
      changeSub.dispose();
      if (editorRef.current?.getModel() === model) {
        editorRef.current.setModel(null);
      }
      model.dispose();
    };
  }, [docKey, path, language, disableSchema]);

  return <div ref={hostRef} className="monaco-editor-host flex-1 min-h-0 overflow-hidden" />;
}
