import { useEffect, useRef } from "react";
import { languageIdFor, modelUriFor } from "../languages.js";
import { ensureMonaco } from "../monaco.js";

export interface DiffViewerProps {
  path: string;
  original: string;
  modified: string;
}

let diffSeq = 0;

function currentTheme(): "vs-dark" | "vs" {
  return document.documentElement.classList.contains("dark") ? "vs-dark" : "vs";
}

export function DiffViewer({ path, original, modified }: DiffViewerProps) {
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const monaco = ensureMonaco();
    const seq = ++diffSeq;
    const lang = languageIdFor(path);

    const origModel = monaco.editor.createModel(original, lang, monaco.Uri.parse(modelUriFor(path, `diff-orig-${seq}`)));
    const modModel = monaco.editor.createModel(modified, lang, monaco.Uri.parse(modelUriFor(path, `diff-mod-${seq}`)));

    const compact = window.matchMedia?.("(max-width: 767px)").matches ?? false;
    const diffEditor = monaco.editor.createDiffEditor(host, {
      theme: currentTheme(),
      readOnly: true,
      renderSideBySide: false,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: compact ? 12 : 12.5,
      lineNumbersMinChars: compact ? 3 : 5,
      lineDecorationsWidth: compact ? 4 : 10,
      glyphMargin: !compact,
      folding: !compact,
      wordWrap: "on",
      scrollBeyondLastLine: false,
      enableSplitViewResizing: false,
    });
    diffEditor.setModel({ original: origModel, modified: modModel });

    const obs = new MutationObserver(() => {
      monaco.editor.setTheme(currentTheme());
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    return () => {
      obs.disconnect();
      diffEditor.setModel(null);
      diffEditor.dispose();
      origModel.dispose();
      modModel.dispose();
    };
  }, [path, original, modified]);

  return <div ref={hostRef} className="h-[46dvh] sm:h-[54vh] w-full overflow-hidden rounded-md border" />;
}
