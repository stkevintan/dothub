/**
 * /ui/api/subscriptions: structured subscriptions in D1 (proxy_subscriptions).
 * Subscriptions are rendered on the fly when clients fetch /<token>/mihomo or /<token>/singbox;
 * no KV cache or CI publish step is needed.
 */
import { parse } from "yaml";
import { DEFAULT_MIHOMO_BASE_YAML, DEFAULT_SINGBOX_BASE_JSON } from "../../src/default-bases.js";
import { collectRuleSets, parseRuleSetPath } from "../../src/lists.js";
import { NoNodesError, render } from "../../src/render/index.js";
import { fakeLookup } from "../../src/secrets.js";
import { SUB_NAME, rulesPath, selectNodes, subscriptionSchema, type Subscription } from "../../src/subscriptions.js";
import { ProxyStore, renderSubscriptionLive, resolveSubscriptionRoutingYaml, type SubRecord } from "./proxy-store.js";
import { ConflictError, type FileStore } from "./store.js";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export interface RuleProfileSummary {
  name: string;
  groups: { name: string; type: string }[];
  ruleSets: { name: string; kind: "local" | "remote" | "inline" | "missing" }[];
  ruleCount: number;
  final?: string;
  error?: string;
}

export interface AvailableRuleSet {
  name: string;
  path: string;
  kind: "local" | "remote";
}

export interface SubscriptionView {
  name: string;
  version: number;
  rules: string;
  routingYaml?: string;
  routingSource?: "inline" | "profile";
  routingSummary?: RuleProfileSummary;
  nodes: Subscription["nodes"];
  matched: string[];
  unknown: string[];
  links?: { mihomo: string; singbox: string };
  error?: string;
}

function detectRuleSetKind(path: string, content: string): "local" | "remote" {
  if (path.startsWith("lists/")) return "local";
  if (path.endsWith(".json")) {
    if (/"type"\s*:\s*"remote"/.test(content)) return "remote";
    if (/"type"\s*:\s*"local"/.test(content) || /"rules"\s*:/.test(content)) return "local";
    return /"(mihomo|singbox)"\s*:/.test(content) ? "remote" : "local";
  }
  if (/^\s*type:\s*remote\b/m.test(content)) return "remote";
  if (/^\s*type:\s*local\b/m.test(content)) return "local";
  if (/^\s*payload:/m.test(content)) return "local";
  return /^\s*(mihomo|singbox):/m.test(content) ? "remote" : "local";
}

function buildRuleProfileSummary(
  name: string,
  content: string,
  storeRuleSets: Map<string, "local" | "remote">,
): RuleProfileSummary {
  try {
    const raw = parse(content);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { name, groups: [], ruleSets: [], ruleCount: 0, error: "Routing file must be a YAML mapping" };
    }
    const doc = raw as Record<string, unknown>;
    if (doc.groups !== undefined && !Array.isArray(doc.groups)) {
      return { name, groups: [], ruleSets: [], ruleCount: 0, error: "groups must be a list" };
    }
    if (doc.rules !== undefined && !Array.isArray(doc.rules)) {
      return { name, groups: [], ruleSets: [], ruleCount: 0, error: "rules must be a list" };
    }
    const rawGroups = Array.isArray(doc.groups) ? doc.groups : [];
    const groups = rawGroups
      .filter((g): g is Record<string, unknown> => !!g && typeof g === "object" && typeof (g as Record<string, unknown>).name === "string")
      .map((g) => ({ name: String(g.name), type: typeof g.type === "string" ? g.type : "select" }));
    const inlineSets =
      doc.rule_sets && typeof doc.rule_sets === "object" && !Array.isArray(doc.rule_sets)
        ? (doc.rule_sets as Record<string, unknown>)
        : {};
    const rawRules = Array.isArray(doc.rules) ? doc.rules : [];
    const seen = new Set<string>();
    const ruleSets: RuleProfileSummary["ruleSets"] = [];
    for (const r of rawRules) {
      if (!r || typeof r !== "object") continue;
      const rs = (r as Record<string, unknown>).rule_set;
      if (!Array.isArray(rs)) continue;
      for (const item of rs) {
        if (typeof item !== "string" || !item || seen.has(item)) continue;
        seen.add(item);
        const inlineDef = inlineSets[item];
        if (inlineDef && typeof inlineDef === "object") {
          const listRef = (inlineDef as Record<string, unknown>).list;
          if (typeof listRef === "string") {
            ruleSets.push({ name: item, kind: storeRuleSets.get(listRef) ?? "missing" });
          } else {
            ruleSets.push({ name: item, kind: "inline" });
          }
        } else {
          ruleSets.push({ name: item, kind: storeRuleSets.get(item) ?? "missing" });
        }
      }
    }
    return {
      name,
      groups,
      ruleSets,
      ruleCount: rawRules.length,
      final: typeof doc.final === "string" ? doc.final : undefined,
    };
  } catch (e) {
    return { name, groups: [], ruleSets: [], ruleCount: 0, error: (e as Error).message.split("\n")[0] };
  }
}

export async function subscriptionsApi(
  req: Request,
  url: URL,
  route: string,
  db: D1Database,
  secret: string,
  space: string,
  baseUrl: string,
  store: FileStore,
  proxy: ProxyStore,
  who: string,
): Promise<Response> {
  const base = baseUrl.replace(/\/+$/, "");
  const files = await store.list(space);
  const byPath = new Map(files.map((f) => [f.path, f]));
  const contentByPath = new Map(files.map((f) => [f.path, f.content]));
  const rules = files
    .filter((f) => f.path.startsWith("rules/") && f.path.endsWith(".yaml"))
    .map((f) => f.path.slice(6, -5))
    .sort();

  const storeRuleSets = new Map<string, { path: string; kind: "local" | "remote" }>();
  for (const f of files) {
    if (f.path.startsWith("lists/") && f.path.endsWith(".yaml")) {
      const rsName = f.path.slice(6, -5);
      if (!storeRuleSets.has(rsName)) storeRuleSets.set(rsName, { path: f.path, kind: "local" });
    }
  }
  for (const f of files) {
    const parsed = parseRuleSetPath(f.path);
    if (parsed) {
      storeRuleSets.set(parsed.name, { path: f.path, kind: detectRuleSetKind(f.path, f.content) });
    }
  }
  const storeRuleSetKinds = new Map([...storeRuleSets.entries()].map(([k, v]) => [k, v.kind]));

  if (route === "/subscriptions" && req.method === "GET") {
    const allNodes = await proxy.listNodes();
    const enabledNodes = allNodes.filter((n) => n.enabled);
    const allTags = [...new Set(allNodes.flatMap((n) => n.tags))].sort();
    const subs: SubscriptionView[] = [];
    for (const s of await proxy.listSubs()) {
      try {
        const sel = selectNodes(enabledNodes, s.nodes);
        const token = await proxy.decryptToken(secret, s);
        const routingYaml = resolveSubscriptionRoutingYaml(s, contentByPath);
        const routingSource: "inline" | "profile" = s.routing_yaml ? "inline" : "profile";
        const routingSummary = routingYaml
          ? buildRuleProfileSummary(s.name, routingYaml, storeRuleSetKinds)
          : undefined;
        subs.push({
          name: s.name,
          version: s.version,
          rules: s.rules,
          routingYaml,
          routingSource,
          routingSummary,
          nodes: s.nodes,
          matched: sel.nodes.map((n) => n.name),
          unknown: sel.unknown,
          links: { mihomo: `${base}/${token}/mihomo`, singbox: `${base}/${token}/singbox` },
          error: routingYaml === undefined ? `rule set "${s.rules}" does not exist` : routingSummary?.error,
        });
      } catch (e) {
        subs.push({ name: s.name, version: s.version, rules: s.rules, nodes: s.nodes, matched: [], unknown: [], error: (e as Error).message });
      }
    }
    const ruleSummaries: RuleProfileSummary[] = rules.map((rName) => {
      const f = byPath.get(rulesPath(rName));
      return f
        ? buildRuleProfileSummary(rName, f.content, storeRuleSetKinds)
        : { name: rName, groups: [], ruleSets: [], ruleCount: 0, error: "file missing" };
    });
    const ruleSets: AvailableRuleSet[] = [...storeRuleSets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, info]) => ({ name, path: info.path, kind: info.kind }));
    return json({
      rules,
      ruleSummaries,
      ruleSets,
      nodes: allNodes.map(({ name, tags, enabled }) => ({ name, tags, enabled })),
      tags: allTags,
      subscriptions: subs,
    });
  }

  const m = route.match(/^\/subscriptions(?:\/([^/]+))?(\/token|\/preview)?$/);
  if (!m) return json({ error: "not found" }, 404);

  if (m[1] && m[2] === "/preview" && req.method === "GET") {
    const name = decodeURIComponent(m[1]);
    const sub = await proxy.getSub(name);
    if (!sub) return json({ error: "no such subscription" }, 404);
    const fmt = url.searchParams.get("format") === "singbox" ? "singbox" : "mihomo";
    try {
      const token = await proxy.decryptToken(secret, sub);
      const rendered = await renderSubscriptionLive(db, secret, space, base, sub, token);
      return json({
        name: sub.name,
        format: fmt,
        content: fmt === "singbox" ? rendered.singbox : rendered.mihomo,
        warnings: rendered.warnings,
      });
    } catch (e) {
      return json({ error: (e as Error).message }, 422);
    }
  }

  const input = (await req.json().catch(() => ({}))) as {
    name?: unknown;
    rules?: unknown;
    routingYaml?: unknown;
    nodes?: unknown;
    baseVersion?: unknown;
  };
  const name = m[1] ? decodeURIComponent(m[1]) : typeof input.name === "string" ? input.name.trim() : "";
  if (!SUB_NAME.test(name)) {
    return json({ error: 'name: 1–64 characters, not "." or "..", and cannot contain / \\ < > : " | ? * or control characters' }, 400);
  }

  const validateInlineRouting = async (routingYaml: string, nodesSel: Subscription["nodes"]) => {
    const ruleSets = collectRuleSets(contentByPath);
    const lists = Object.fromEntries(
      files.filter((f) => f.path.startsWith("lists/") && f.path.endsWith(".yaml")).map((f) => [f.path.slice(6, -5), f.content]),
    );
    const mihomoBaseYaml = contentByPath.get("base/mihomo.yaml") ?? DEFAULT_MIHOMO_BASE_YAML;
    const singboxBaseJson = contentByPath.get("base/singbox.json") ?? DEFAULT_SINGBOX_BASE_JSON;
    const enabledRows = (await proxy.listNodes()).filter((n) => n.enabled);
    const decrypted = await Promise.all(
      enabledRows.map(async (row) => ({ ...(await proxy.decryptNode(secret, row)), tags: row.tags })),
    );
    try {
      render({ nodes: decrypted, rulesYaml: routingYaml, mihomoBaseYaml, singboxBaseJson, ruleSets, lists }, fakeLookup, [], nodesSel);
    } catch (e) {
      if (!(e instanceof NoNodesError)) throw e;
    }
  };

  const parseInput = async (
    existing?: SubRecord,
  ): Promise<{ rules: string; routingYaml: string | null | undefined; nodes: Subscription["nodes"] }> => {
    const routingAbsent = input.routingYaml === undefined;
    const hasInline = typeof input.routingYaml === "string" && input.routingYaml.trim().length > 0;
    const preserveInline = routingAbsent && !!existing?.routing_yaml;
    const rulesName =
      typeof input.rules === "string" && input.rules.trim()
        ? input.rules.trim()
        : hasInline
          ? "inline"
          : preserveInline
            ? existing!.rules
            : "default";
    const r = subscriptionSchema.safeParse({ rules: rulesName, nodes: input.nodes ?? undefined });
    if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    if (hasInline) {
      const routingYaml = input.routingYaml as string;
      if (routingYaml.length > 256 * 1024) throw new Error("routingYaml exceeds 256 KB");
      selectNodes([], r.data.nodes);
      await validateInlineRouting(routingYaml, r.data.nodes);
      return { rules: r.data.rules, routingYaml, nodes: r.data.nodes };
    }
    if (preserveInline) {
      selectNodes([], r.data.nodes);
      await validateInlineRouting(existing!.routing_yaml!, r.data.nodes);
      return { rules: r.data.rules, routingYaml: undefined, nodes: r.data.nodes };
    }
    if (!byPath.has(rulesPath(r.data.rules))) throw new Error(`rule set "${r.data.rules}" does not exist`);
    // Validate regexes eagerly.
    selectNodes([], r.data.nodes);
    return { rules: r.data.rules, routingYaml: null, nodes: r.data.nodes };
  };

  try {
    if (!m[1] && req.method === "POST") {
      if (await proxy.getSub(name)) return json({ error: `subscription "${name}" already exists` }, 409);
      const sub = await parseInput();
      const created = await proxy.createSub(secret, name, sub.rules, sub.nodes, who, undefined, sub.routingYaml ?? null);
      return json({ ok: true, name, version: created.sub.version }, 201);
    }
    if (m[1] && !m[2] && req.method === "PUT") {
      const cur = await proxy.getSub(name);
      if (!cur) return json({ error: "no such subscription" }, 404);
      const sub = await parseInput(cur);
      const version = await proxy.updateSub(name, sub.rules, sub.nodes, Number(input.baseVersion ?? cur.version), who, sub.routingYaml);
      return json({ ok: true, name, version });
    }
    if (m[1] && m[2] === "/token" && req.method === "POST") {
      await proxy.rotateSubToken(secret, name, who);
      return json({ ok: true, name });
    }
    if (m[1] && !m[2] && req.method === "DELETE") {
      const deleted = await proxy.deleteSub(name);
      if (!deleted) return json({ error: "no such subscription" }, 404);
      return json({ ok: true });
    }
  } catch (e) {
    if (e instanceof ConflictError) return json({ error: e.message, version: e.current }, e.current === 0 ? 404 : 409);
    if (e instanceof Error && !("status" in e)) return json({ error: e.message }, 422);
    throw e;
  }
  return json({ error: "method not allowed" }, 405);
}
