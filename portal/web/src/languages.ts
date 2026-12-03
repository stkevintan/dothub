/**
 * Map a repository file path to a Monaco language ID and normalized schema path.
 * Handles chezmoi `*.tmpl` suffixes and `dot_` filename prefixes.
 */

const SHELL_NAMES = new Set([
  "zshrc",
  "bashrc",
  "profile",
  "zprofile",
  "zshenv",
  "bash_profile",
  "bash_logout",
  "envrc",
  "aliases",
  "kshrc",
]);

const INI_NAMES = new Set([
  "gitconfig",
  "npmrc",
  "editorconfig",
  "tmux.conf",
  "ssh_config",
]);

/** Strip chezmoi `.tmpl` suffix and convert `dot_` path segments to leading `.`. */
export function normalizeSchemaPath(path: string): string {
  const clean = path.replace(/^\/+/, "");
  const parts = clean.split("/").map((seg) => (seg.startsWith("dot_") ? `.${seg.slice(4)}` : seg));
  const last = parts[parts.length - 1];
  if (last && last.endsWith(".tmpl")) {
    parts[parts.length - 1] = last.slice(0, -5);
  }
  return parts.join("/");
}

/** Build a virtual Monaco model URI that preserves the normalized path for schema `fileMatch`. */
export function modelUriFor(path: string, scope: string): string {
  const norm = normalizeSchemaPath(path);
  const encoded = norm
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
  return `inmemory://portal/${encodeURIComponent(scope)}/${encoded}`;
}

/** Pick a Monaco language ID for a file path. */
export function languageIdFor(path: string): string {
  const norm = normalizeSchemaPath(path);
  const name = norm.split("/").pop() ?? norm;
  const lower = name.toLowerCase();
  const bare = lower.startsWith(".") ? lower.slice(1) : lower;

  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) return "dockerfile";
  if (lower === ".prettierrc" || lower === ".eslintrc" || lower === ".babelrc") return "json";
  if (SHELL_NAMES.has(bare)) return "shell";
  if (INI_NAMES.has(bare)) return "ini";

  const dot = lower.lastIndexOf(".");
  const ext = dot > 0 ? lower.slice(dot + 1) : "";

  switch (ext) {
    case "yaml":
    case "yml":
      return "yaml";
    case "json":
    case "jsonc":
      return "json";
    case "toml":
      return "toml";
    case "sh":
    case "bash":
    case "zsh":
    case "fish":
      return "shell";
    case "ps1":
    case "psm1":
    case "psd1":
      return "powershell";
    case "lua":
      return "lua";
    case "md":
    case "markdown":
      return "markdown";
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
      return "typescript";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return "javascript";
    case "py":
      return "python";
    case "rs":
      return "rust";
    case "go":
      return "go";
    case "css":
      return "css";
    case "scss":
      return "scss";
    case "html":
    case "htm":
      return "html";
    case "xml":
    case "svg":
      return "xml";
    case "sql":
      return "sql";
    case "ini":
    case "conf":
    case "cfg":
    case "properties":
      return "ini";
    default:
      return "plaintext";
  }
}
