import { z } from "zod";
import { LIST_NAME } from "./lists.js";

/** Built-in targets every client understands. */
export const BUILTINS = ["DIRECT", "REJECT"] as const;

const tls = z
  .object({
    sni: z.string().optional(),
    insecure: z.boolean().optional(),
    alpn: z.array(z.string()).optional(),
    /** uTLS client fingerprint, e.g. chrome */
    fingerprint: z.string().optional(),
  })
  .strict();

const transport = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("ws"),
      path: z.string().optional(),
      host: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("grpc"),
      service_name: z.string(),
    })
    .strict(),
]);

const base = {
  name: z.string().trim().min(1),
  server: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  udp: z.boolean().optional(),
};

export const nodeSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...base,
      type: z.literal("ss"),
      method: z.string(),
      // Required, except for the "none"/"plain" methods, which have no password.
      password: z.string(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("vmess"),
      uuid: z.string().min(1, "is required"),
      security: z.string().optional(),
      tls: tls.optional(),
      transport: transport.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("vless"),
      uuid: z.string().min(1, "is required"),
      flow: z.string().optional(),
      tls: tls.optional(),
      reality: z
        .object({ public_key: z.string().min(1, "is required"), short_id: z.string().optional() })
        .strict()
        .optional(),
      transport: transport.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("trojan"),
      password: z.string().min(1, "is required"),
      tls: tls.optional(),
      transport: transport.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("hysteria2"),
      password: z.string().min(1, "is required"),
      up_mbps: z.number().optional(),
      down_mbps: z.number().optional(),
      obfs: z
        .object({ type: z.literal("salamander"), password: z.string().min(1, "is required") })
        .strict()
        .optional(),
      tls: tls.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("tuic"),
      uuid: z.string().min(1, "is required"),
      password: z.string().min(1, "is required"),
      congestion_control: z.string().optional(),
      tls: tls.optional(),
    })
    .strict(),
]).superRefine((n, ctx) => {
  if (n.type === "ss" && !n.password && !["none", "plain"].includes(n.method)) ctx.addIssue({ code: "custom", path: ["password"], message: "is required" });
});

export const providerSchema = z
  .object({
    name: z.string().min(1),
    /** Upstream subscription URL (usually a ${bw:...} reference). mihomo only. */
    url: z.string(),
    interval: z.number().int().positive().optional(),
  })
  .strict();

export const groupSchema = z
  .object({
    name: z.string().min(1),
    type: z.enum(["select", "url-test", "fallback"]),
    /** Explicit members: node names, group names, DIRECT or REJECT. */
    members: z.array(z.string()).optional(),
    /** Regex; every node whose name matches is appended to members. */
    include: z.string().optional(),
    /** Regex; nodes matching it are removed from the include result. */
    exclude: z.string().optional(),
    /** Airport subscriptions to pull into this group (mihomo only). */
    providers: z.array(z.string()).optional(),
    url: z.string().optional(),
    interval: z.number().int().positive().optional(),
  })
  .strict();

export const nodesFileSchema = z
  .object({
    nodes: z.array(nodeSchema).default([]),
    /** Also take every bot-vault item whose name starts with prefix: its password is a share link. */
    vault_nodes: z.object({ prefix: z.string().min(1) }).strict().optional(),
    providers: z.array(providerSchema).default([]),
  })
  .strict();

const urlRuleSetSchema = z
  .object({
    behavior: z.enum(["domain", "ipcidr", "classical"]),
    /** Optional mihomo rule-provider format override (.mrs / .yaml / .text). */
    format: z.enum(["mrs", "yaml", "text"]).optional(),
    /** mihomo rule-provider URL (.mrs / .yaml / .txt / .list) */
    mihomo: z.string().url(),
    /** sing-box remote rule-set URL (.srs / .json) */
    singbox: z.string().url(),
  })
  .strict();

/** One of your own lists (rule-sets/<name>.yaml or lists/<name>.yaml, design section 16), served by the subscription Worker. */
const listRuleSetSchema = z
  .object({ list: z.string().regex(LIST_NAME, 'list names are lowercase letters, digits, "-" and optional "/" folders') })
  .strict();

export const ruleSetSchema = z.union([urlRuleSetSchema, listRuleSetSchema]);

const matchers = {
  domain: z.array(z.string()).optional(),
  domain_suffix: z.array(z.string()).optional(),
  domain_keyword: z.array(z.string()).optional(),
  ip_cidr: z.array(z.string()).optional(),
  rule_set: z.array(z.string()).optional(),
};

export const ruleSchema = z
  .object({ ...matchers, target: z.string().min(1) })
  .strict()
  .refine(
    (r) => Object.keys(matchers).filter((k) => (r as any)[k]?.length).length === 1,
    { message: "each rule needs exactly one non-empty matcher (domain, domain_suffix, domain_keyword, ip_cidr or rule_set)" },
  );

export const rulesFileSchema = z
  .object({
    groups: z.array(groupSchema).min(1),
    rule_sets: z.record(z.string(), ruleSetSchema).default({}),
    rules: z.array(ruleSchema).default([]),
    final: z.string().min(1),
  })
  .strict();

export type Node = z.infer<typeof nodeSchema>;
export type Provider = z.infer<typeof providerSchema>;
export type Group = z.infer<typeof groupSchema>;
export type RuleSetSource = z.infer<typeof ruleSetSchema>;
/** A rule set with its download URLs; own/converted lists also carry per-client overrides. */
export type RuleSet = z.infer<typeof urlRuleSetSchema> & {
  list?: string;
  mihomoFormat?: "mrs" | "yaml" | "text";
  mihomoBehavior?: "domain" | "ipcidr" | "classical";
  mihomoDirect?: boolean;
  singboxDirect?: boolean;
};
export type Rule = z.infer<typeof ruleSchema>;
export type NodesFile = z.infer<typeof nodesFileSchema>;
export type RulesFile = z.infer<typeof rulesFileSchema>;

export type MatcherKind = keyof typeof matchers;
export const MATCHER_KINDS = Object.keys(matchers) as MatcherKind[];

/** Parsed config with own lists resolved to their URLs (render/index.ts). */
export interface Config extends NodesFile, Omit<RulesFile, "rule_sets"> {
  rule_sets: Record<string, RuleSet>;
}

/**
 * The group rule files are downloaded through, so they load where GitHub is blocked: the final
 * group, or with final DIRECT/REJECT ("blacklist" mode) the group "Proxy" when there is one.
 */
export function downloadGroup(cfg: Pick<Config, "final" | "groups">): string | undefined {
  if (cfg.final !== "DIRECT" && cfg.final !== "REJECT") return cfg.final;
  return cfg.groups.some((g) => g.name === "Proxy") ? "Proxy" : undefined;
}

/** Resolved group: explicit members plus regex matches, in order, de-duplicated. */
export interface ResolvedGroup extends Group {
  resolved: string[];
}

/**
 * Cross-reference checks the schema cannot express: unique names, references to
 * existing nodes/groups/rule-sets/providers, valid regexes. Throws one error listing
 * every problem so an agent can fix them in one pass.
 */
export function validate(cfg: Config): ResolvedGroup[] {
  const errors: string[] = [];
  const nodeNames = cfg.nodes.map((n) => n.name);
  const groupNames = cfg.groups.map((g) => g.name);
  const providerNames = cfg.providers.map((p) => p.name);

  const seen = new Set<string>();
  for (const n of [...nodeNames, ...groupNames, ...providerNames]) {
    if (seen.has(n)) errors.push(`duplicate name "${n}" (node, group and provider names share one namespace)`);
    if ((BUILTINS as readonly string[]).includes(n)) errors.push(`"${n}" is reserved`);
    seen.add(n);
  }

  const targets = new Set<string>([...nodeNames, ...groupNames, ...BUILTINS]);
  const regex = (src: string, where: string) => {
    try {
      return new RegExp(src);
    } catch (e) {
      errors.push(`${where}: invalid regex ${JSON.stringify(src)}: ${(e as Error).message}`);
      return undefined;
    }
  };

  const resolved: ResolvedGroup[] = cfg.groups.map((g) => {
    const out: string[] = [];
    for (const m of g.members ?? []) {
      if (!targets.has(m)) errors.push(`group "${g.name}": unknown member "${m}"`);
      if (m === g.name) errors.push(`group "${g.name}" lists itself`);
      out.push(m);
    }
    if (g.include) {
      const inc = regex(g.include, `group "${g.name}" include`);
      const exc = g.exclude ? regex(g.exclude, `group "${g.name}" exclude`) : undefined;
      if (inc) for (const n of nodeNames) if (inc.test(n) && !exc?.test(n)) out.push(n);
    }
    for (const p of g.providers ?? [])
      if (!providerNames.includes(p)) errors.push(`group "${g.name}": unknown provider "${p}"`);
    const uniq = [...new Set(out)];
    if (!uniq.length && !g.providers?.length)
      errors.push(`group "${g.name}" is empty (no members, include matched nothing, no providers)`);
    if (g.type !== "select" && uniq.some((m) => (BUILTINS as readonly string[]).includes(m)))
      errors.push(`group "${g.name}": ${g.type} groups cannot contain DIRECT/REJECT`);
    return { ...g, resolved: uniq };
  });

  // Groups may nest, but not in a cycle.
  const byName = new Map(resolved.map((g) => [g.name, g]));
  const state = new Map<string, "visiting" | "done">();
  const visit = (name: string, path: string[]) => {
    if (state.get(name) === "done") return;
    if (state.get(name) === "visiting") {
      errors.push(`group cycle: ${[...path, name].join(" -> ")}`);
      return;
    }
    state.set(name, "visiting");
    for (const m of byName.get(name)!.resolved) if (byName.has(m) && m !== name) visit(m, [...path, name]);
    state.set(name, "done");
  };
  for (const g of resolved) visit(g.name, []);

  for (const [i, r] of cfg.rules.entries()) {
    if (!targets.has(r.target)) errors.push(`rules[${i}]: unknown target "${r.target}"`);
    for (const rs of r.rule_set ?? [])
      if (!cfg.rule_sets[rs]) errors.push(`rules[${i}]: unknown rule_set "${rs}"`);
  }
  if (!targets.has(cfg.final)) errors.push(`final: unknown target "${cfg.final}"`);

  if (errors.length) throw new Error("config is invalid:\n  - " + errors.join("\n  - "));
  return resolved;
}
