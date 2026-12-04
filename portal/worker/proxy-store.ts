/**
 * D1 persistence for structured proxy nodes and subscriptions, plus live on-the-fly rendering.
 * Credentials (`config_enc`, `token_enc`) are encrypted at rest with AES-256-GCM (`ENCRYPTION_KEY`).
 */
import { decryptJson, decryptText, encryptJson, encryptText, randomToken, sha256Hex } from "../../src/crypto.js";
import { DEFAULT_MIHOMO_BASE_YAML, DEFAULT_SINGBOX_BASE_JSON } from "../../src/default-bases.js";
import { collectRuleSets } from "../../src/lists.js";
import { render, type Rendered, type TaggedNode } from "../../src/render/index.js";
import type { Node } from "../../src/schema.js";
import type { Selection } from "../../src/subscriptions.js";
import { ConflictError, FileStore } from "./store.js";

export interface NodeRow {
  id: string;
  name: string;
  type: string;
  server: string;
  port: number;
  tags: string;
  enabled: number;
  config_enc: string;
  updated_at: string;
  updated_by: string;
}

export interface NodeRecord {
  id: string;
  name: string;
  type: string;
  server: string;
  port: number;
  tags: string[];
  enabled: boolean;
  config_enc: string;
  updated_at: string;
  updated_by: string;
}

export interface SubRow {
  name: string;
  rules: string;
  routing_yaml?: string | null;
  nodes_json: string | null;
  token_hash: string;
  token_enc: string;
  version: number;
  updated_at: string;
  updated_by: string;
}

export interface SubRecord {
  name: string;
  rules: string;
  routing_yaml: string | null;
  nodes: Selection;
  token_hash: string;
  token_enc: string;
  version: number;
  updated_at: string;
  updated_by: string;
}

export function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tags) {
    if (typeof t !== "string") continue;
    const clean = t.trim().slice(0, 32);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function parseTags(raw: string): string[] {
  try {
    return normalizeTags(JSON.parse(raw));
  } catch {
    return [];
  }
}

function toNodeRecord(r: NodeRow): NodeRecord {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    server: r.server,
    port: r.port,
    tags: parseTags(r.tags),
    enabled: !!r.enabled,
    config_enc: r.config_enc,
    updated_at: r.updated_at,
    updated_by: r.updated_by,
  };
}

function toSubRecord(r: SubRow): SubRecord {
  let nodes: Selection;
  if (r.nodes_json) {
    try {
      nodes = JSON.parse(r.nodes_json) as Selection;
    } catch {
      nodes = undefined;
    }
  }
  return {
    name: r.name,
    rules: r.rules,
    routing_yaml: typeof r.routing_yaml === "string" && r.routing_yaml.trim() ? r.routing_yaml : null,
    nodes,
    token_hash: r.token_hash,
    token_enc: r.token_enc,
    version: r.version,
    updated_at: r.updated_at,
    updated_by: r.updated_by,
  };
}

function cleanSelection(sel: Selection): string | null {
  if (!sel) return null;
  const cleaned: Record<string, unknown> = {};
  if (sel.names?.length) cleaned.names = sel.names;
  if (sel.tags?.length) cleaned.tags = normalizeTags(sel.tags);
  if (sel.include) cleaned.include = sel.include;
  if (sel.exclude) cleaned.exclude = sel.exclude;
  return Object.keys(cleaned).length ? JSON.stringify(cleaned) : null;
}

export class ProxyStore {
  constructor(
    private db: D1Database,
    private now: () => string = () => new Date().toISOString(),
  ) {}

  async listNodes(): Promise<NodeRecord[]> {
    const r = await this.db
      .prepare("SELECT id, name, type, server, port, tags, enabled, config_enc, updated_at, updated_by FROM proxy_nodes ORDER BY name")
      .all<NodeRow>();
    return r.results.map(toNodeRecord);
  }

  async getNode(id: string): Promise<NodeRecord | null> {
    const r = await this.db
      .prepare("SELECT id, name, type, server, port, tags, enabled, config_enc, updated_at, updated_by FROM proxy_nodes WHERE id = ?1")
      .bind(id)
      .first<NodeRow>();
    return r ? toNodeRecord(r) : null;
  }

  async getNodeByName(name: string): Promise<NodeRecord | null> {
    const r = await this.db
      .prepare("SELECT id, name, type, server, port, tags, enabled, config_enc, updated_at, updated_by FROM proxy_nodes WHERE name = ?1")
      .bind(name)
      .first<NodeRow>();
    return r ? toNodeRecord(r) : null;
  }

  async decryptNode(secret: string, rec: NodeRecord): Promise<Node> {
    return decryptJson<Node>(secret, rec.config_enc);
  }

  async decryptEnabledNodes(secret: string): Promise<TaggedNode[]> {
    const rows = (await this.listNodes()).filter((n) => n.enabled);
    const out: TaggedNode[] = [];
    for (const r of rows) {
      const node = await decryptJson<Node>(secret, r.config_enc);
      out.push({ ...node, tags: r.tags });
    }
    return out;
  }

  async createNode(secret: string, node: Node, tags: string[], enabled: boolean, by: string, id?: string): Promise<NodeRecord> {
    const nodeId = id || randomToken(9);
    const enc = await encryptJson(secret, node);
    const at = this.now();
    const normTags = normalizeTags(tags);
    await this.db
      .prepare(
        "INSERT INTO proxy_nodes (id, name, type, server, port, tags, enabled, config_enc, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
      )
      .bind(nodeId, node.name, node.type, node.server, node.port, JSON.stringify(normTags), enabled ? 1 : 0, enc, at, by)
      .run();
    return {
      id: nodeId,
      name: node.name,
      type: node.type,
      server: node.server,
      port: node.port,
      tags: normTags,
      enabled,
      config_enc: enc,
      updated_at: at,
      updated_by: by,
    };
  }

  async updateNode(secret: string, id: string, node: Node, tags: string[], enabled: boolean, by: string): Promise<void> {
    const enc = await encryptJson(secret, node);
    const at = this.now();
    const normTags = normalizeTags(tags);
    const res = await this.db
      .prepare(
        "UPDATE proxy_nodes SET name = ?2, type = ?3, server = ?4, port = ?5, tags = ?6, enabled = ?7, config_enc = ?8, updated_at = ?9, updated_by = ?10 WHERE id = ?1",
      )
      .bind(id, node.name, node.type, node.server, node.port, JSON.stringify(normTags), enabled ? 1 : 0, enc, at, by)
      .run();
    if (res.meta.changes === 0) throw new ConflictError(0, "node not found");
  }

  async patchNode(id: string, patch: { tags?: string[]; enabled?: boolean }, by: string): Promise<NodeRecord | null> {
    const cur = await this.getNode(id);
    if (!cur) return null;
    const tags = patch.tags !== undefined ? normalizeTags(patch.tags) : cur.tags;
    const enabled = patch.enabled !== undefined ? patch.enabled : cur.enabled;
    const at = this.now();
    await this.db
      .prepare("UPDATE proxy_nodes SET tags = ?2, enabled = ?3, updated_at = ?4, updated_by = ?5 WHERE id = ?1")
      .bind(id, JSON.stringify(tags), enabled ? 1 : 0, at, by)
      .run();
    return { ...cur, tags, enabled, updated_at: at, updated_by: by };
  }

  async deleteNode(id: string): Promise<boolean> {
    const res = await this.db.prepare("DELETE FROM proxy_nodes WHERE id = ?1").bind(id).run();
    return res.meta.changes > 0;
  }

  async listSubs(): Promise<SubRecord[]> {
    const r = await this.db
      .prepare("SELECT name, rules, routing_yaml, nodes_json, token_hash, token_enc, version, updated_at, updated_by FROM proxy_subscriptions ORDER BY name")
      .all<SubRow>();
    return r.results.map(toSubRecord);
  }

  async getSub(name: string): Promise<SubRecord | null> {
    const r = await this.db
      .prepare("SELECT name, rules, routing_yaml, nodes_json, token_hash, token_enc, version, updated_at, updated_by FROM proxy_subscriptions WHERE name = ?1")
      .bind(name)
      .first<SubRow>();
    return r ? toSubRecord(r) : null;
  }

  async findSubByTokenHash(tokenHash: string): Promise<SubRecord | null> {
    const r = await this.db
      .prepare("SELECT name, rules, routing_yaml, nodes_json, token_hash, token_enc, version, updated_at, updated_by FROM proxy_subscriptions WHERE token_hash = ?1")
      .bind(tokenHash)
      .first<SubRow>();
    return r ? toSubRecord(r) : null;
  }

  async decryptToken(secret: string, sub: SubRecord): Promise<string> {
    return decryptText(secret, sub.token_enc);
  }

  async createSub(
    secret: string,
    name: string,
    rules: string,
    nodes: Selection,
    by: string,
    explicitToken?: string,
    routingYaml?: string | null,
  ): Promise<{ sub: SubRecord; token: string }> {
    const token = explicitToken || randomToken(32);
    const tokenHash = await sha256Hex(token);
    const tokenEnc = await encryptText(secret, token);
    const nodesJson = cleanSelection(nodes);
    const normRouting = typeof routingYaml === "string" && routingYaml.trim() ? routingYaml : null;
    const at = this.now();
    await this.db
      .prepare(
        "INSERT INTO proxy_subscriptions (name, rules, routing_yaml, nodes_json, token_hash, token_enc, version, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8)",
      )
      .bind(name, rules, normRouting, nodesJson, tokenHash, tokenEnc, at, by)
      .run();
    return {
      token,
      sub: {
        name,
        rules,
        routing_yaml: normRouting,
        nodes: nodesJson ? (JSON.parse(nodesJson) as Selection) : undefined,
        token_hash: tokenHash,
        token_enc: tokenEnc,
        version: 1,
        updated_at: at,
        updated_by: by,
      },
    };
  }

  async updateSub(
    name: string,
    rules: string,
    nodes: Selection,
    baseVersion: number,
    by: string,
    routingYaml?: string | null,
  ): Promise<number> {
    const cur = await this.getSub(name);
    if (!cur) throw new ConflictError(0, "no such subscription");
    if (cur.version !== baseVersion) throw new ConflictError(cur.version);
    const next = cur.version + 1;
    const nodesJson = cleanSelection(nodes);
    const normRouting = routingYaml === undefined ? cur.routing_yaml : typeof routingYaml === "string" && routingYaml.trim() ? routingYaml : null;
    const at = this.now();
    const res = await this.db
      .prepare(
        "UPDATE proxy_subscriptions SET rules = ?2, routing_yaml = ?3, nodes_json = ?4, version = ?5, updated_at = ?6, updated_by = ?7 WHERE name = ?1 AND version = ?8",
      )
      .bind(name, rules, normRouting, nodesJson, next, at, by, baseVersion)
      .run();
    if (res.meta.changes === 0) throw new ConflictError((await this.getSub(name))?.version ?? 0);
    return next;
  }

  async rotateSubToken(secret: string, name: string, by: string): Promise<string> {
    const cur = await this.getSub(name);
    if (!cur) throw new ConflictError(0, "no such subscription");
    const token = randomToken(32);
    const tokenHash = await sha256Hex(token);
    const tokenEnc = await encryptText(secret, token);
    const at = this.now();
    await this.db
      .prepare("UPDATE proxy_subscriptions SET token_hash = ?2, token_enc = ?3, updated_at = ?4, updated_by = ?5 WHERE name = ?1")
      .bind(name, tokenHash, tokenEnc, at, by)
      .run();
    return token;
  }

  async deleteSub(name: string): Promise<boolean> {
    const res = await this.db.prepare("DELETE FROM proxy_subscriptions WHERE name = ?1").bind(name).run();
    return res.meta.changes > 0;
  }
}

const emptyLookup = () => undefined;

const inDir = (files: Map<string, string>, dir: string) =>
  [...files.keys()]
    .filter((p) => p.startsWith(dir) && p.endsWith(".yaml"))
    .map((p) => p.slice(dir.length, -5))
    .sort();

/** Resolve the effective routing YAML for a subscription: inline routing_yaml first, then legacy rules/<name>.yaml. */
export function resolveSubscriptionRoutingYaml(sub: Pick<SubRecord, "rules" | "routing_yaml">, files: Map<string, string>): string | undefined {
  if (sub.routing_yaml && sub.routing_yaml.trim()) return sub.routing_yaml;
  return files.get(`rules/${sub.rules}.yaml`);
}

/** Render a single subscription live from D1 (files + decrypted enabled nodes). */
export async function renderSubscriptionLive(
  db: D1Database,
  secret: string,
  space: string,
  baseUrl: string,
  sub: SubRecord,
  token: string,
): Promise<Rendered> {
  const store = new FileStore(db);
  const proxy = new ProxyStore(db);
  const files = new Map((await store.list(space)).map((f) => [f.path, f.content]));
  const mihomoBaseYaml = files.get("base/mihomo.yaml") ?? DEFAULT_MIHOMO_BASE_YAML;
  const singboxBaseJson = files.get("base/singbox.json") ?? DEFAULT_SINGBOX_BASE_JSON;
  const rulesYaml = resolveSubscriptionRoutingYaml(sub, files);
  if (rulesYaml === undefined) {
    throw new Error(`routing config "${sub.rules}" does not exist`);
  }
  const ruleSets = collectRuleSets(files);
  const lists = Object.fromEntries(inDir(files, "lists/").map((n) => [n, files.get(`lists/${n}.yaml`)!]));
  const nodes = await proxy.decryptEnabledNodes(secret);
  const base = baseUrl.replace(/\/+$/, "");
  return render(
    { nodes, rulesYaml, mihomoBaseYaml, singboxBaseJson, ruleSets, lists },
    emptyLookup,
    [],
    sub.nodes,
    {
      ruleMirror: base ? `${base}/gh` : undefined,
      listBase: base ? `${base}/${token}/lists` : undefined,
    },
  );
}
