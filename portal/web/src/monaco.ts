import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import CssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import JsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import TsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";
import { configureMonacoYaml } from "monaco-yaml";
import { JSON_SCHEMAS, YAML_SCHEMAS } from "./schemas.js";
import YamlWorker from "./yaml.worker?worker";

let initialized = false;

export function ensureMonaco(): typeof monaco {
  if (initialized) return monaco;
  initialized = true;

  (self as unknown as { MonacoEnvironment?: monaco.Environment }).MonacoEnvironment = {
    getWorker(_moduleId: string, label: string) {
      if (label === "json") return new JsonWorker();
      if (label === "yaml") return new YamlWorker();
      if (label === "css" || label === "scss" || label === "less") return new CssWorker();
      if (label === "html" || label === "handlebars" || label === "razor") return new HtmlWorker();
      if (label === "typescript" || label === "javascript") return new TsWorker();
      return new EditorWorker();
    },
  };

  // Register lightweight TOML syntax highlighting for dotfiles (starship.toml, mise.toml, etc.).
  if (!monaco.languages.getLanguages().some((l) => l.id === "toml")) {
    monaco.languages.register({ id: "toml", extensions: [".toml"] });
    monaco.languages.setLanguageConfiguration("toml", {
      comments: { lineComment: "#" },
      brackets: [
        ["{", "}"],
        ["[", "]"],
      ],
      autoClosingPairs: [
        { open: "{", close: "}" },
        { open: "[", close: "]" },
        { open: '"', close: '"' },
        { open: "'", close: "'" },
      ],
    });
    monaco.languages.setMonarchTokensProvider("toml", {
      tokenizer: {
        root: [
          [/#.*$/, "comment"],
          [/^\s*\[\[[^\]]+\]\]/, "type.identifier"],
          [/^\s*\[[^\]]+\]/, "type.identifier"],
          [/"""/, "string", "@mlString"],
          [/'''/, "string", "@mlLiteral"],
          [/"([^"\\]|\\.)*"/, "string"],
          [/'[^']*'/, "string"],
          [/\b(true|false)\b/, "keyword"],
          [/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?\b/, "number"],
          [/[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/, "number"],
          [/[A-Za-z0-9_-]+(?=\s*=)/, "key"],
          [/[=,.[\]{}]/, "delimiter"],
        ],
        mlString: [
          [/"""/, "string", "@pop"],
          [/\\./, "string.escape"],
          [/[^"\\]+/, "string"],
          [/"/, "string"],
        ],
        mlLiteral: [
          [/'''/, "string", "@pop"],
          [/[^']+/, "string"],
          [/'/, "string"],
        ],
      },
    });
  }

  // Register a non-validating Go-template highlighter for chezmoi `.tmpl` files
  // wrapping JSON/YAML/TS/CSS/HTML so `{{ ... }}` directives highlight cleanly without worker syntax errors.
  if (!monaco.languages.getLanguages().some((l) => l.id === "gotemplate")) {
    monaco.languages.register({ id: "gotemplate", extensions: [".tmpl"] });
    monaco.languages.setLanguageConfiguration("gotemplate", {
      brackets: [
        ["{{", "}}"],
        ["{", "}"],
        ["[", "]"],
        ["(", ")"],
      ],
      autoClosingPairs: [
        { open: "{", close: "}" },
        { open: "[", close: "]" },
        { open: "(", close: ")" },
        { open: '"', close: '"' },
        { open: "'", close: "'" },
      ],
    });
    monaco.languages.setMonarchTokensProvider("gotemplate", {
      tokenizer: {
        root: [
          [/\{\{-?\s*\/\*/, "comment", "@tmplComment"],
          [/\{\{-?/, "keyword", "@tmplExpr"],
          [/#.*$/, "comment"],
          [/\/\/.*$/, "comment"],
          [/"([^"\\]|\\.)*"/, "string"],
          [/'[^']*'/, "string"],
          [/\b(true|false|null)\b/, "keyword"],
          [/[+-]?\d+(?:\.\d+)?/, "number"],
          [/[A-Za-z0-9_.-]+(?=\s*:)/, "key"],
          [/[{}\[\],:]/, "delimiter"],
        ],
        tmplComment: [
          [/\*\/\s*-?\}\}/, "comment", "@pop"],
          [/./, "comment"],
        ],
        tmplExpr: [
          [/-?\}\}/, "keyword", "@pop"],
          [/"([^"\\]|\\.)*"/, "string"],
          [/\b(if|else|end|range|with|define|template|block|and|or|not|eq|ne|lt|le|gt|ge)\b/, "keyword"],
          [/\.[A-Za-z0-9_.-]+/, "variable"],
          [/\$[A-Za-z0-9_]+/, "variable"],
          [/./, "identifier"],
        ],
      },
    });
  }

  monaco.json.jsonDefaults.setDiagnosticsOptions({
    validate: true,
    allowComments: true,
    trailingCommas: "ignore",
    enableSchemaRequest: false,
    schemas: JSON_SCHEMAS.map((s) => ({
      uri: s.uri,
      fileMatch: s.fileMatch,
      schema: s.schema,
    })),
  });

  // monaco-editor >=0.53 changed `monaco.editor.createWebWorker` to expect
  // `{ worker }` instead of the legacy `{ label, moduleId, createData }` shape
  // still used by `monaco-yaml` / `monaco-worker-manager`. Adapt legacy calls
  // the same way monaco-editor's built-in language workers do.
  type CreateWorkerOpts = Parameters<typeof monaco.editor.createWebWorker>[0];
  const editorForYaml = new Proxy(monaco.editor, {
    get(target, prop, receiver) {
      if (prop === "createWebWorker") {
        return (opts: Record<string, unknown>) => {
          if (opts && "worker" in opts && opts.worker) {
            return target.createWebWorker(opts as unknown as CreateWorkerOpts);
          }
          const label = typeof opts?.label === "string" ? opts.label : "yaml";
          const moduleId = typeof opts?.moduleId === "string" ? opts.moduleId : "workerMain.js";
          const env = (self as unknown as { MonacoEnvironment?: monaco.Environment }).MonacoEnvironment;
          const workerPromise = Promise.resolve(
            env?.getWorker ? env.getWorker(moduleId, label) : new YamlWorker(),
          ).then((w) => {
            w.postMessage("ignore");
            w.postMessage(opts?.createData);
            return w;
          });
          return target.createWebWorker({
            worker: workerPromise,
            host: opts?.host,
            keepIdleModels: opts?.keepIdleModels as boolean | undefined,
          } as CreateWorkerOpts);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const monacoForYaml = new Proxy(monaco, {
    get(target, prop, receiver) {
      if (prop === "editor") return editorForYaml;
      return Reflect.get(target, prop, receiver);
    },
  });

  configureMonacoYaml(monacoForYaml, {
    enableSchemaRequest: false,
    validate: true,
    hover: true,
    completion: true,
    format: { enable: true },
    schemas: YAML_SCHEMAS.map((s) => ({
      uri: s.uri,
      fileMatch: s.fileMatch,
      schema: s.schema,
    })),
  });

  return monaco;
}
