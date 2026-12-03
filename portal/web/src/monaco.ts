import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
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

  configureMonacoYaml(monaco, {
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
