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

export const LIST_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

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
    ip_cidr: entries(isCidr, "CIDR (e.g. 203.0.113.0/24)"),
  })
  .strict()
  .refine((l) => !!(l.domain?.length || l.domain_suffix?.length || l.domain_keyword?.length || l.ip_cidr?.length), {
    message: "a list needs at least one entry (domain, domain_suffix, domain_keyword or ip_cidr)",
  });

export const remoteRuleSetSchema = z
  .object({
    type: z.literal("remote").optional(),
    behavior: z.enum(["domain", "ipcidr"]),
    mihomo: z.string().url(),
    singbox: z.string().url(),
  })
  .strict();

export type RuleList = z.infer<typeof listSchema>;
export type RemoteRuleSet = z.infer<typeof remoteRuleSetSchema>;
export type StoredRuleSet = ({ kind: "local" } & RuleList) | ({ kind: "remote" } & RemoteRuleSet);

function formatIssues(file: string, issues: z.ZodIssue[]): Error {
  return new Error(`${file} is invalid:\n` + issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n"));
}

/** Parse and check a rule-store file (`rule-sets/<name>.yaml`, or legacy `lists/<name>.yaml`). */
export function parseRuleSetFile(name: string, yaml: string, dir = "rule-sets"): StoredRuleSet {
  const file = `${dir}/${name}.yaml`;
  if (!LIST_NAME.test(name)) throw new Error(`${file}: list names are lowercase letters, digits and "-"`);
  let data: unknown;
  try {
    data = parse(yaml) ?? {};
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message.split("\n")[0]}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${file}: expected a YAML mapping`);
  const obj = data as Record<string, unknown>;
  if (obj.type !== undefined && obj.type !== "local" && obj.type !== "remote") {
    throw new Error(`${file}: type must be "local" or "remote"`);
  }
  const isRemote =
    obj.type === "remote" || (obj.type === undefined && ("behavior" in obj || "mihomo" in obj || "singbox" in obj));
  if (isRemote) {
    const r = remoteRuleSetSchema.safeParse(obj);
    if (!r.success) throw formatIssues(file, r.error.issues);
    return { kind: "remote", ...r.data };
  }
  const r = listSchema.safeParse(obj);
  if (!r.success) throw formatIssues(file, r.error.issues);
  return { kind: "local", ...r.data };
}

/** Parse and check a local list file. Throws an Error naming the file and the problem. */
export function parseList(name: string, yaml: string, dir = "lists"): RuleList {
  const file = `${dir}/${name}.yaml`;
  if (!LIST_NAME.test(name)) throw new Error(`${file}: list names are lowercase letters, digits and "-"`);
  let data: unknown;
  try {
    data = parse(yaml) ?? {};
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message.split("\n")[0]}`);
  }
  const r = listSchema.safeParse(data);
  if (!r.success) throw formatIssues(file, r.error.issues);
  return r.data;
}

export const hasDomains = (l: RuleList) => !!(l.domain?.length || l.domain_suffix?.length || l.domain_keyword?.length);

/** sing-box rule-set source format: domains in one rule, IP ranges in another (rules are OR'd). */
export function listToSingbox(l: RuleList): string {
  const rules: Record<string, string[]>[] = [];
  const domains = Object.fromEntries((["domain", "domain_suffix", "domain_keyword"] as const).filter((k) => l[k]?.length).map((k) => [k, l[k]!]));
  if (Object.keys(domains).length) rules.push(domains);
  if (l.ip_cidr?.length) rules.push({ ip_cidr: l.ip_cidr });
  return JSON.stringify({ version: 3, rules }, null, 2) + "\n";
}

/** mihomo rule-provider, behavior classical, format text. */
export function listToMihomo(l: RuleList): string {
  return (
    [
      ...(l.domain ?? []).map((v) => `DOMAIN,${v}`),
      ...(l.domain_suffix ?? []).map((v) => `DOMAIN-SUFFIX,${v.replace(/^\./, "")}`),
      ...(l.domain_keyword ?? []).map((v) => `DOMAIN-KEYWORD,${v}`),
      ...(l.ip_cidr ?? []).map((v) => `${v.includes(":") ? "IP-CIDR6" : "IP-CIDR"},${v},no-resolve`),
    ].join("\n") + "\n"
  );
}
