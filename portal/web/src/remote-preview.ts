import { parse } from "yaml";
import { ruleSetKind } from "./explorer.js";

export type RemoteTarget = "mihomo" | "singbox";

export interface RemoteSource {
  target: RemoteTarget;
  url: string;
  unsupportedReason?: string;
  language: string;
}

function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname.toLowerCase();
  } catch {
    return "";
  }
}

export function previewLanguageForUrl(url: string): string {
  const p = pathnameOf(url);
  if (p.endsWith(".json")) return "json";
  if (p.endsWith(".yaml") || p.endsWith(".yml")) return "yaml";
  if (p.endsWith(".txt") && /(?:^|\/)loyalsoldier\/clash-rules(?:\/|@)/.test(p)) return "yaml";
  return "plaintext";
}

export function unsupportedReasonForUrl(url: string): string | undefined {
  const p = pathnameOf(url);
  if (p.endsWith(".srs")) return "Binary .srs rule sets are not supported for preview.";
  if (p.endsWith(".mrs")) return "Binary .mrs rule sets are not supported for preview.";
  return undefined;
}

/**
 * Extract remote upstream URL(s) from a `rule-sets/*.yaml` or `rule-sets/*.json` file.
 * Returns `null` when the file is not a remote rule set.
 */
export function extractRemoteSources(path: string, content: string): RemoteSource[] | null {
  if (ruleSetKind(path, content) !== "remote") return null;
  let parsed: unknown;
  try {
    parsed = path.endsWith(".json") ? JSON.parse(content) : parse(content);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const obj = parsed as Record<string, unknown>;
  const out: RemoteSource[] = [];
  for (const target of ["mihomo", "singbox"] as const) {
    const val = obj[target];
    if (typeof val === "string" && val.trim()) {
      const url = val.trim();
      out.push({
        target,
        url,
        unsupportedReason: unsupportedReasonForUrl(url),
        language: previewLanguageForUrl(url),
      });
    }
  }
  return out;
}

/** Pick the first previewable source, falling back to the first declared source. */
export function pickDefaultRemoteTarget(sources: RemoteSource[]): RemoteTarget | undefined {
  return sources.find((s) => !s.unsupportedReason)?.target ?? sources[0]?.target;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
