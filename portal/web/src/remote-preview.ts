import { parse, stringify } from "yaml";
import { ruleSetKind } from "./explorer.js";

export type RemoteTarget = "mihomo" | "singbox";
export type RemoteBehavior = "domain" | "ipcidr" | "classical";
export type RemoteFormat = "mrs" | "yaml" | "text";

export interface RemoteRuleSetConfig {
  behavior?: RemoteBehavior;
  format?: RemoteFormat;
  mihomo?: string;
  singbox?: string;
}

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
  if (p.endsWith(".srs")) return "Binary .srs rule sets cannot be previewed as text.";
  if (p.endsWith(".mrs")) return "Binary .mrs rule sets cannot be previewed as text.";
  return undefined;
}

export function describeRemoteFormat(url: string, explicit?: RemoteFormat): string {
  const p = pathnameOf(url);
  if (p.endsWith(".srs")) return "sing-box binary (.srs)";
  if (p.endsWith(".mrs") || explicit === "mrs") return "mihomo binary (.mrs)";
  if (p.endsWith(".json")) return "sing-box source JSON (.json)";
  if (explicit === "yaml" || p.endsWith(".yaml") || p.endsWith(".yml")) return "Clash YAML";
  if (p.endsWith(".txt") && /(?:^|\/)loyalsoldier\/clash-rules(?:\/|@)/.test(p)) return "Clash YAML (.txt)";
  if (explicit === "text") return "Plain text";
  return "Plain text / list";
}

export function isMirroredUpstreamUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.hostname !== "raw.githubusercontent.com") return false;
    return /^\/(?:MetaCubeX\/meta-rules-dat|SagerNet\/sing-geosite|SagerNet\/sing-geoip|Loyalsoldier\/clash-rules)\//i.test(u.pathname);
  } catch {
    return false;
  }
}

export function parseRemoteRuleSetConfig(path: string, content: string): RemoteRuleSetConfig | null {
  if (ruleSetKind(path, content) !== "remote") return null;
  let parsed: unknown;
  try {
    parsed = path.endsWith(".json") ? JSON.parse(content) : parse(content);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const obj = parsed as Record<string, unknown>;
  const cfg: RemoteRuleSetConfig = {};
  if (obj.behavior === "domain" || obj.behavior === "ipcidr" || obj.behavior === "classical") {
    cfg.behavior = obj.behavior;
  }
  if (obj.format === "mrs" || obj.format === "yaml" || obj.format === "text") {
    cfg.format = obj.format;
  }
  if (typeof obj.mihomo === "string" && obj.mihomo.trim()) cfg.mihomo = obj.mihomo.trim();
  if (typeof obj.singbox === "string" && obj.singbox.trim()) cfg.singbox = obj.singbox.trim();
  return cfg;
}

export function serializeRemoteRuleSetConfig(cfg: RemoteRuleSetConfig, path?: string): string {
  const doc: Record<string, string> = { type: "remote" };
  if (cfg.behavior) doc.behavior = cfg.behavior;
  if (cfg.format) doc.format = cfg.format;
  if (cfg.mihomo?.trim()) doc.mihomo = cfg.mihomo.trim();
  if (cfg.singbox?.trim()) doc.singbox = cfg.singbox.trim();
  if (path?.endsWith(".json")) return `${JSON.stringify(doc, null, 2)}\n`;
  return stringify(doc);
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
