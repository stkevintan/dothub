import { StreamLanguage, type LanguageSupport } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

/** Pick a language by file name. chezmoi `*.tmpl` files use the type underneath. */
export async function languageFor(path: string): Promise<Extension> {
  let name = path.split("/").pop() ?? path;
  if (name.endsWith(".tmpl")) name = name.slice(0, -5);
  const lower = name.toLowerCase();
  const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";

  if (ext === "yaml" || ext === "yml") return ((await import("@codemirror/lang-yaml")).yaml() as LanguageSupport);
  if (ext === "json" || ext === "jsonc") return (await import("@codemirror/lang-json")).json();
  if (ext === "toml") return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/toml")).toml);
  const shellNames = ["zshrc", "bashrc", "profile", "zprofile", "zshenv", "bash_profile", "envrc", "aliases"];
  if (["sh", "bash", "zsh", "fish"].includes(ext) || shellNames.some((n) => lower === n || lower === "." + n || lower === "dot_" + n))
    return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/shell")).shell);
  return [];
}
