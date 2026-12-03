/**
 * Rule store (design section 16): files `rule-sets/<name>.yaml` in the proxy space.
 * Each file is either:
 *   - local  (`type: local` or domain/ip fields): own list served by the subscription Worker as
 *     sing-box source rule sets (.json) and mihomo classical text (.list).
 *   - remote (`type: remote` or behavior/mihomo/singbox URLs): upstream rule set shared across
 *     all `rules/*.yaml` files without repeating URLs.
 * Legacy `lists/<name>.yaml` files remain supported as local lists.
 */
import { parse } from "yaml";
import { z } from "zod";

export const LIST_NAME = /^(?!\.\.?(?:\/|$))[^\x00-\x1f/\\,<>:"|?*]{1,64}(\/(?!\.\.?(?:\/|$))[^\x00-\x1f/\\,<>:"|?*]{1,64}){0,5}$/;

const DOMAIN = /^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/i;
const KEYWORD = /^[a-z0-9_.-]{1,253}$/i;

function isCidr(v: string): boolean {
  const [ip, len, extra] = v.split("/");
  if (extra !== undefined || ip === undefined || len === undefined || !/^\d{1,3}$/.test(len)) return false;
  const n = Number(len);
  if (ip.includes(":")) {
    // IPv6: hex groups with at most one "::".
    if (n > 128 || (ip.match(/::/g) ?? []).length > 1) return false;
    const groups = ip.split(":");
    return groups.length <= 8 && groups.every((g, i) => (g === "" ? i === 0 || i === groups.length - 1 || ip.includes("::") : /^[0-9a-f]{1,4}$/i.test(g)));
  }
  const parts = ip.split(".");
  return n <= 32 && parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

const entries = (check: (v: string) => boolean, what: string) =>
  z.array(z.string().trim().refine(check, { message: `not a valid ${what}` })).optional();

export const listSchema = z
  .object({
    type: z.literal("local").optional(),
    domain: entries((v) => DOMAIN.test(v), "domain"),
    domain_suffix: entries((v) => DOMAIN.test(v.replace(/^\./, "")), "domain suffix"),
    domain_keyword: entries((v) => KEYWORD.test(v), "keyword"),
    domain_regex: entries((v) => v.length > 0 && !/[\r\n]/.test(v), "domain regex"),
    ip_cidr: entries(isCidr, "CIDR (e.g. 203.0.113.0/24)"),
    process_name: entries((v) => v.length > 0 && !/[\r\n,]/.test(v), "process name"),
  })
  .strict()
  .refine(
    (l) => !!(l.domain?.length || l.domain_suffix?.length || l.domain_keyword?.length || l.domain_regex?.length || l.ip_cidr?.length || l.process_name?.length),
    {
      message: "a list needs at least one entry (domain, domain_suffix, domain_keyword, domain_regex, ip_cidr or process_name)",
    },
  );

export type RuleBehavior = "domain" | "ipcidr" | "classical";
export type MihomoFormat = "mrs" | "yaml" | "text";

function urlPathname(u: string): string {
  try {
    return new URL(u).pathname.toLowerCase();
  } catch {
    return "";
  }
}

/** Basic SSRF guard for upstream URLs fetched by the Worker during on-the-fly conversion. */
export function isSafeUpstreamUrl(u: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  // Block IPv6 literals and private/loopback/link-local IPv4 literals.
  if (host.includes(":") || host.startsWith("[")) return false;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) {
      return false;
    }
  }
  return true;
}

/** Infer mihomo rule-provider format from URL. Loyalsoldier/clash-rules publishes Clash YAML under .txt. */
export function inferMihomoFormat(url: string): MihomoFormat {
  const p = urlPathname(url);
  if (p.endsWith(".mrs")) return "mrs";
  if (p.endsWith(".yaml") || p.endsWith(".yml")) return "yaml";
  if (p.endsWith(".txt") && /(?:^|\/)loyalsoldier\/clash-rules(?:\/|@)/.test(p)) return "yaml";
  return "text";
}

export const remoteRuleSetSchema = z
  .object({
    type: z.literal("remote").optional(),
    behavior: z.enum(["domain", "ipcidr", "classical"]).optional(),
    format: z.enum(["mrs", "yaml", "text"]).optional(),
    mihomo: z.string().url().optional(),
    singbox: z.string().url().optional(),
  })
  .strict()
  .superRefine((rs, ctx) => {
    if (!rs.mihomo && !rs.singbox) {
      ctx.addIssue({ code: "custom", path: [], message: "remote rule set needs at least one of mihomo or singbox URL" });
      return;
    }
    if (rs.mihomo && !isSafeUpstreamUrl(rs.mihomo)) {
      ctx.addIssue({ code: "custom", path: ["mihomo"], message: "must be a public https:// URL" });
    }
    if (rs.singbox && !isSafeUpstreamUrl(rs.singbox)) {
      ctx.addIssue({ code: "custom", path: ["singbox"], message: "must be a public https:// URL" });
    }
    if (rs.mihomo && !rs.behavior) {
      ctx.addIssue({ code: "custom", path: ["behavior"], message: "behavior (domain, ipcidr, or classical) is required when mihomo URL is set" });
    }
    if (rs.mihomo && !rs.singbox && urlPathname(rs.mihomo).endsWith(".mrs")) {
      ctx.addIssue({
        code: "custom",
        path: ["mihomo"],
        message: "binary .mrs rule sets cannot be auto-converted for sing-box; add a singbox URL or use a text/yaml Clash source",
      });
    }
    if (rs.singbox && !rs.mihomo && urlPathname(rs.singbox).endsWith(".srs")) {
      ctx.addIssue({
        code: "custom",
        path: ["singbox"],
        message: "binary .srs rule sets cannot be auto-converted for mihomo; add a mihomo URL or use a .json sing-box source",
      });
    }
  });

export type RuleList = z.infer<typeof listSchema>;
export type RemoteRuleSet = z.infer<typeof remoteRuleSetSchema>;
export type StoredRuleSet = ({ kind: "local" } & RuleList) | ({ kind: "remote" } & RemoteRuleSet);

function formatIssues(file: string, issues: z.ZodIssue[]): Error {
  return new Error(`${file} is invalid:\n` + issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n"));
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function dedupe(arr: string[]): string[] | undefined {
  if (!arr.length) return undefined;
  return [...new Set(arr)];
}

function buildRuleList(buckets: {
  domain: string[];
  domain_suffix: string[];
  domain_keyword: string[];
  domain_regex: string[];
  ip_cidr: string[];
  process_name: string[];
}, context: string): RuleList {
  const out: RuleList = {};
  const d = dedupe(buckets.domain);
  const ds = dedupe(buckets.domain_suffix);
  const dk = dedupe(buckets.domain_keyword);
  const dr = dedupe(buckets.domain_regex);
  const ip = dedupe(buckets.ip_cidr);
  const pn = dedupe(buckets.process_name);
  if (d) out.domain = d;
  if (ds) out.domain_suffix = ds;
  if (dk) out.domain_keyword = dk;
  if (dr) out.domain_regex = dr;
  if (ip) out.ip_cidr = ip;
  if (pn) out.process_name = pn;
  if (!d && !ds && !dk && !dr && !ip && !pn) {
    throw new Error(`${context}: no convertible rules found`);
  }
  return out;
}

const KNOWN_UNSUPPORTED_CLASH = new Set([
  "GEOIP",
  "GEOSITE",
  "DST-PORT",
  "SRC-PORT",
  "SRC-IP-CIDR",
  "SRC-IP-CIDR6",
  "IN-PORT",
  "IN-TYPE",
  "IN-USER",
  "IN-NAME",
  "PROCESS-PATH",
  "PROCESS-PATH-REGEX",
  "PROCESS-NAME-REGEX",
  "NETWORK",
  "UID",
  "DSCP",
  "RULE-SET",
  "AND",
  "OR",
  "NOT",
  "SUB-RULE",
  "MATCH",
]);

function stripQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function parseClashEntries(items: string[], behavior: RuleBehavior | undefined, strict: boolean, context: string): RuleList {
  const buckets = {
    domain: [] as string[],
    domain_suffix: [] as string[],
    domain_keyword: [] as string[],
    domain_regex: [] as string[],
    ip_cidr: [] as string[],
    process_name: [] as string[],
  };
  for (const raw of items) {
    const line = stripQuotes(raw);
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    // Classical rule line: TYPE,VALUE[,no-resolve]
    const comma = line.indexOf(",");
    if (comma !== -1 && (behavior === "classical" || behavior === undefined)) {
      const parts = line.split(",").map((p) => p.trim());
      const kind = parts[0]!.toUpperCase();
      const val = parts[1] ?? "";
      if (kind === "DOMAIN" && DOMAIN.test(val)) {
        buckets.domain.push(val);
        continue;
      }
      if (kind === "DOMAIN-SUFFIX" && DOMAIN.test(val.replace(/^\./, ""))) {
        buckets.domain_suffix.push(val.replace(/^\./, ""));
        continue;
      }
      if (kind === "DOMAIN-KEYWORD" && KEYWORD.test(val)) {
        buckets.domain_keyword.push(val);
        continue;
      }
      if (kind === "DOMAIN-REGEX" && val.length > 0 && !/[\r\n]/.test(val)) {
        buckets.domain_regex.push(val);
        continue;
      }
      if ((kind === "IP-CIDR" || kind === "IP-CIDR6") && isCidr(val)) {
        buckets.ip_cidr.push(val);
        continue;
      }
      if (kind === "PROCESS-NAME" && val.length > 0) {
        buckets.process_name.push(val);
        continue;
      }
      if (KNOWN_UNSUPPORTED_CLASH.has(kind)) continue;
      if (strict) throw new Error(`${context}: unsupported or invalid Clash rule "${line}"`);
      continue;
    }
    // IP-CIDR entry
    if (behavior === "ipcidr" || (behavior === undefined && isCidr(line))) {
      if (isCidr(line)) {
        buckets.ip_cidr.push(line);
        continue;
      }
      if (strict) throw new Error(`${context}: not a valid CIDR "${line}"`);
      continue;
    }
    // Domain entry (+., ., *., or exact domain)
    if (behavior === "domain" || behavior === undefined) {
      if (line.startsWith("+.") && DOMAIN.test(line.slice(2))) {
        buckets.domain_suffix.push(line.slice(2));
        continue;
      }
      if (line.startsWith(".") && DOMAIN.test(line.slice(1))) {
        buckets.domain_suffix.push(line);
        continue;
      }
      if (line.startsWith("*.") && DOMAIN.test(line.slice(2))) {
        buckets.domain_regex.push(`^[^.]+\\.${escapeRegex(line.slice(2))}$`);
        continue;
      }
      if (DOMAIN.test(line)) {
        buckets.domain.push(line);
        continue;
      }
      if (strict) throw new Error(`${context}: not a valid domain or rule "${line}"`);
      continue;
    }
    if (strict) throw new Error(`${context}: invalid entry "${line}"`);
  }
  return buildRuleList(buckets, context);
}

/**
 * Parse a Clash / mihomo rule set (YAML `payload:` list or plain text lines) into a RuleList.
 * Used both for on-the-fly remote conversion and for pasting native Clash rules into rule-sets/<name>.yaml.
 */
export function parseClashRuleSet(text: string, behavior?: RuleBehavior, opts: { strict?: boolean; context?: string } = {}): RuleList {
  const ctx = opts.context ?? "clash rule set";
  const strict = opts.strict ?? false;
  // Fast check for YAML `payload:` format (e.g. Loyalsoldier/clash-rules *.txt).
  if (/^\s*payload\s*:/m.test(text)) {
    let data: unknown;
    try {
      data = parse(text);
    } catch (e) {
      throw new Error(`${ctx}: ${(e as Error).message.split("\n")[0]}`);
    }
    if (data && typeof data === "object" && !Array.isArray(data) && Array.isArray((data as Record<string, unknown>).payload)) {
      const payload = (data as { payload: unknown[] }).payload.map((v) => String(v));
      return parseClashEntries(payload, behavior, strict, ctx);
    }
  }
  const lines = text.split(/\r?\n/);
  return parseClashEntries(lines, behavior, strict, ctx);
}

function asStrings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  return [];
}

const SINGBOX_DOMAIN_KEYS = new Set(["domain", "domain_suffix", "domain_keyword", "domain_regex"]);
const SINGBOX_SUPPORTED_KEYS = new Set([...SINGBOX_DOMAIN_KEYS, "ip_cidr", "process_name", "type", "invert"]);

/**
 * Parse a sing-box source rule-set JSON (or equivalent YAML object) into a RuleList.
 * Combined (AND) rules mixing multiple matcher groups or unsupported matchers are skipped
 * (or refused when `strict` is true) so conversion never broadens what a rule matches.
 */
export function parseSingboxRuleSet(input: string | Record<string, unknown>, opts: { strict?: boolean; context?: string } = {}): RuleList {
  const ctx = opts.context ?? "sing-box rule set";
  const strict = opts.strict ?? false;
  let data: unknown;
  if (typeof input === "string") {
    try {
      data = JSON.parse(input);
    } catch {
      try {
        data = parse(input);
      } catch (e) {
        throw new Error(`${ctx}: ${(e as Error).message.split("\n")[0]}`);
      }
    }
  } else {
    data = input;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${ctx}: expected a sing-box rule-set object`);
  const rules = (data as Record<string, unknown>).rules;
  if (!Array.isArray(rules)) throw new Error(`${ctx}: missing "rules" array`);
  const buckets = {
    domain: [] as string[],
    domain_suffix: [] as string[],
    domain_keyword: [] as string[],
    domain_regex: [] as string[],
    ip_cidr: [] as string[],
    process_name: [] as string[],
  };
  const visit = (rule: unknown) => {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) return;
    const r = rule as Record<string, unknown>;
    if (r.invert === true) {
      if (strict) throw new Error(`${ctx}: inverted sing-box rules cannot be converted to Clash`);
      return;
    }
    if (r.type === "logical") {
      if (r.mode === "or" && Array.isArray(r.rules)) {
        r.rules.forEach(visit);
        return;
      }
      if (strict) throw new Error(`${ctx}: logical "${String(r.mode ?? "")}" sing-box rules cannot be converted to Clash`);
      return;
    }
    const keys = Object.keys(r).filter((k) => r[k] !== undefined);
    const unsupported = keys.filter((k) => !SINGBOX_SUPPORTED_KEYS.has(k));
    if (unsupported.length) {
      if (strict) throw new Error(`${ctx}: unsupported sing-box matcher(s) "${unsupported.join(", ")}" cannot be converted safely`);
      return;
    }
    const hasDomain = keys.some((k) => SINGBOX_DOMAIN_KEYS.has(k) && asStrings(r[k]).length > 0);
    const hasIp = asStrings(r.ip_cidr).length > 0;
    const hasProcess = asStrings(r.process_name).length > 0;
    const groupCount = Number(hasDomain) + Number(hasIp) + Number(hasProcess);
    if (groupCount > 1) {
      if (strict) throw new Error(`${ctx}: combined sing-box rule (mixing domain, ip_cidr, or process_name) cannot be split into OR rules`);
      return;
    }
    if (hasDomain) {
      for (const v of asStrings(r.domain)) if (DOMAIN.test(v.trim())) buckets.domain.push(v.trim());
      for (const v of asStrings(r.domain_suffix)) if (DOMAIN.test(v.trim().replace(/^\./, ""))) buckets.domain_suffix.push(v.trim());
      for (const v of asStrings(r.domain_keyword)) if (KEYWORD.test(v.trim())) buckets.domain_keyword.push(v.trim());
      for (const v of asStrings(r.domain_regex)) if (v.trim() && !/[\r\n]/.test(v.trim())) buckets.domain_regex.push(v.trim());
    } else if (hasIp) {
      for (const v of asStrings(r.ip_cidr)) if (isCidr(v.trim())) buckets.ip_cidr.push(v.trim());
    } else if (hasProcess) {
      for (const v of asStrings(r.process_name)) if (v.trim() && !/[\r\n,]/.test(v.trim())) buckets.process_name.push(v.trim());
    }
  };
  rules.forEach(visit);
  return buildRuleList(buckets, ctx);
}

function parseLocalObject(file: string, obj: Record<string, unknown>): RuleList {
  // Native Clash YAML (`payload: [...]`), optionally with `type: local` and `behavior`.
  if ("payload" in obj) {
    const allowed = new Set(["type", "behavior", "payload"]);
    const extra = Object.keys(obj).filter((k) => !allowed.has(k));
    if (extra.length) throw new Error(`${file}: unexpected key(s) with payload: ${extra.join(", ")}`);
    if (!Array.isArray(obj.payload)) throw new Error(`${file}: payload must be a list`);
    const behavior = obj.behavior as RuleBehavior | undefined;
    if (behavior !== undefined && behavior !== "domain" && behavior !== "ipcidr" && behavior !== "classical") {
      throw new Error(`${file}: behavior must be "domain", "ipcidr", or "classical"`);
    }
    return parseClashEntries(obj.payload.map((v) => String(v)), behavior, true, file);
  }
  // Native sing-box source rule-set JSON/YAML (`rules: [...]`, optional `version` and `type: local`).
  if ("rules" in obj && Array.isArray(obj.rules)) {
    const allowed = new Set(["type", "version", "rules"]);
    const extra = Object.keys(obj).filter((k) => !allowed.has(k));
    if (extra.length) throw new Error(`${file}: unexpected key(s) with sing-box rules: ${extra.join(", ")}`);
    return parseSingboxRuleSet(obj, { strict: true, context: file });
  }
  const r = listSchema.safeParse(obj);
  if (!r.success) throw formatIssues(file, r.error.issues);
  return r.data;
}

export type RuleSetSource = string | { content: string; ext: "yaml" | "json" };

export function parseRuleSetPath(path: string): { name: string; ext: "yaml" | "json" } | null {
  const m = path.match(/^rule-sets\/(.+)\.(yaml|json)$/);
  if (!m) return null;
  const name = m[1]!;
  if (name.startsWith("/") || name.endsWith("/") || name.includes("//")) return null;
  if (name.split("/").some((s) => s === "." || s === "..")) return null;
  return { name, ext: m[2] as "yaml" | "json" };
}

/** Collect `rule-sets/<name>.(yaml|json)` from a path→content iterable, rejecting duplicate names. */
export function collectRuleSets(files: Iterable<[string, string]>): Record<string, { content: string; ext: "yaml" | "json" }> {
  const out: Record<string, { content: string; ext: "yaml" | "json" }> = {};
  const seen = new Map<string, string>();
  for (const [p, content] of files) {
    const m = parseRuleSetPath(p);
    if (!m) continue;
    const prev = seen.get(m.name);
    if (prev) throw new Error(`duplicate rule set "${m.name}" (${prev} and ${p}); keep only one`);
    seen.set(m.name, p);
    out[m.name] = { content, ext: m.ext };
  }
  return out;
}

/** Parse and check a rule-store file (`rule-sets/<name>.yaml`, `rule-sets/<name>.json`, or legacy `lists/<name>.yaml`). */
export function parseRuleSetFile(name: string, content: string, dir = "rule-sets", ext: "yaml" | "json" = "yaml"): StoredRuleSet {
  const file = `${dir}/${name}.${ext}`;
  if (!LIST_NAME.test(name)) {
    throw new Error(`${file}: invalid rule-set name (avoid ".", "..", commas, control or path characters; max 6 folders)`);
  }
  if (!content.trim()) {
    throw formatIssues(file, [{ code: "custom", path: [], message: "a list needs at least one entry (domain, domain_suffix, domain_keyword, domain_regex, ip_cidr or process_name)" }]);
  }
  let data: unknown;
  let yamlErr: Error | undefined;
  if (ext === "json") {
    try {
      data = JSON.parse(content);
    } catch (e) {
      throw new Error(`${file}: invalid JSON: ${(e as Error).message}`);
    }
  } else {
    try {
      data = parse(content);
    } catch (e) {
      yamlErr = e as Error;
    }
    // Plain-text Clash rules pasted directly (e.g. `DOMAIN-SUFFIX,example.com\n+.foo.org`).
    if (yamlErr || typeof data === "string") {
      try {
        const parsed = parseClashRuleSet(content, undefined, { strict: true, context: file });
        return { kind: "local", ...parsed };
      } catch {
        if (yamlErr) throw new Error(`${file}: ${yamlErr.message.split("\n")[0]}`);
        throw new Error(`${file}: expected a YAML mapping, Clash payload/lines, or sing-box rule-set JSON`);
      }
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${file}: expected a ${ext === "json" ? "JSON object" : "YAML mapping, Clash payload/lines, or sing-box rule-set JSON"}`);
  }
  const obj = data as Record<string, unknown>;
  if (obj.type !== undefined && obj.type !== "local" && obj.type !== "remote") {
    throw new Error(`${file}: type must be "local" or "remote"`);
  }
  const isRemote =
    obj.type === "remote" ||
    (obj.type === undefined && !("payload" in obj) && !("rules" in obj) && ("mihomo" in obj || "singbox" in obj));
  if (isRemote) {
    const r = remoteRuleSetSchema.safeParse(obj);
    if (!r.success) throw formatIssues(file, r.error.issues);
    return { kind: "remote", ...r.data };
  }
  return { kind: "local", ...parseLocalObject(file, obj) };
}

/** Parse and check a local list file. Throws an Error naming the file and the problem. */
export function parseList(name: string, yaml: string, dir = "lists"): RuleList {
  const parsed = parseRuleSetFile(name, yaml, dir);
  if (parsed.kind !== "local") throw new Error(`${dir}/${name}.yaml: expected a local list, not a remote rule set`);
  return parsed;
}

export const hasDomains = (l: RuleList) => !!(l.domain?.length || l.domain_suffix?.length || l.domain_keyword?.length || l.domain_regex?.length);
export const isDomainOnly = (l: RuleList) => hasDomains(l) && !l.ip_cidr?.length && !l.process_name?.length;

/** sing-box rule-set source format: domains, IP ranges and process names in separate OR'd rules. */
export function listToSingbox(l: RuleList): string {
  const rules: Record<string, string[]>[] = [];
  const domains = Object.fromEntries(
    (["domain", "domain_suffix", "domain_keyword", "domain_regex"] as const).filter((k) => l[k]?.length).map((k) => [k, l[k]!]),
  );
  if (Object.keys(domains).length) rules.push(domains);
  if (l.ip_cidr?.length) rules.push({ ip_cidr: l.ip_cidr });
  if (l.process_name?.length) rules.push({ process_name: l.process_name });
  return JSON.stringify({ version: 3, rules }, null, 2) + "\n";
}

/** mihomo rule-provider, behavior classical, format text. */
export function listToMihomo(l: RuleList): string {
  return (
    [
      ...(l.domain ?? []).map((v) => `DOMAIN,${v}`),
      ...(l.domain_suffix ?? []).map((v) => `DOMAIN-SUFFIX,${v.replace(/^\./, "")}`),
      ...(l.domain_keyword ?? []).map((v) => `DOMAIN-KEYWORD,${v}`),
      ...(l.domain_regex ?? []).map((v) => `DOMAIN-REGEX,${v}`),
      ...(l.ip_cidr ?? []).map((v) => `${v.includes(":") ? "IP-CIDR6" : "IP-CIDR"},${v},no-resolve`),
      ...(l.process_name ?? []).map((v) => `PROCESS-NAME,${v}`),
    ].join("\n") + "\n"
  );
}
