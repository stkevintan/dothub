/**
 * /ui/api/nodes: manage structured proxy nodes in D1 (encrypted at rest).
 * Passwords/UUIDs are never returned to the browser; edits merge redacted fields with the stored node.
 */
import { parse } from "yaml";
import { mergeSecrets, parsePasted, redact } from "../../src/clash.js";
import { nodeSchema } from "../../src/schema.js";
import { normalizeTags, ProxyStore } from "./proxy-store.js";
import type { FileStore } from "./store.js";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

const nodeErr = (r: { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } }) =>
  r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");

async function reservedNames(store: FileStore, space: string): Promise<Set<string>> {
  const out = new Set(["DIRECT", "REJECT"]);
  for (const f of await store.list(space)) {
    if (!f.path.startsWith("rules/") || !f.path.endsWith(".yaml")) continue;
    try {
      for (const g of ((parse(f.content) ?? {}) as { groups?: { name?: string }[] }).groups ?? []) if (g.name) out.add(g.name);
    } catch {
      // invalid rule files are surfaced in the editor
    }
  }
  return out;
}

export async function nodesApi(
  req: Request,
  route: string,
  secret: string,
  space: string,
  store: FileStore,
  proxy: ProxyStore,
  who: string,
): Promise<Response> {
  if (route === "/nodes" && req.method === "GET") {
    const rows = await proxy.listNodes();
    const nodes = rows.map(({ id, name, type, server, port, tags, enabled, updated_at }) => ({
      id,
      name,
      type,
      server,
      port,
      tags,
      enabled,
      updated_at,
    }));
    const allTags = [...new Set(nodes.flatMap((n) => n.tags))].sort();
    return json({ nodes, tags: allTags });
  }

  if (route === "/nodes" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as {
      node?: unknown;
      text?: unknown;
      link?: unknown;
      name?: unknown;
      tags?: unknown;
      enabled?: unknown;
      dryRun?: unknown;
    } | null;
    if (!body) return json({ error: "invalid JSON body" }, 400);
    const tags = normalizeTags(body.tags);
    const enabled = body.enabled !== false;

    const existing = new Set((await proxy.listNodes()).map((n) => n.name));
    const reserved = await reservedNames(store, space);
    const added: { id: string; name: string; type: string; server: string; port: number; tags: string[]; enabled: boolean }[] = [];
    const errors: string[] = [];
    let hasDuplicate = false;

    const checkAndSave = async (rawNode: unknown) => {
      const r = nodeSchema.safeParse(rawNode);
      if (!r.success) {
        errors.push(nodeErr(r));
        return;
      }
      const n = r.data;
      if (reserved.has(n.name)) {
        errors.push(`"${n.name}" is a rule-group or built-in name; pick another name`);
        return;
      }
      if (existing.has(n.name)) {
        hasDuplicate = true;
        errors.push(`a node named "${n.name}" already exists`);
        return;
      }
      existing.add(n.name);
      if (body.dryRun) {
        added.push({ id: "", name: n.name, type: n.type, server: n.server, port: n.port, tags, enabled });
        return;
      }
      const created = await proxy.createNode(secret, n, tags, enabled, who);
      added.push({ id: created.id, name: created.name, type: created.type, server: created.server, port: created.port, tags: created.tags, enabled: created.enabled });
    };

    const pasted = typeof body.text === "string" ? body.text : typeof body.link === "string" ? body.link : "";
    if (body.node !== undefined) {
      await checkAndSave(body.node);
    } else if (pasted.trim()) {
      const parsed = parsePasted(pasted, typeof body.name === "string" ? body.name.trim() || undefined : undefined);
      errors.push(...parsed.errors);
      for (const p of parsed.nodes) await checkAndSave(p.node);
    } else {
      return json({ error: "node or text is required" }, 400);
    }

    if (!added.length && errors.length) {
      const status = hasDuplicate && errors.length === 1 ? 409 : 400;
      return json({ error: errors.join("; "), errors }, status);
    }
    return json({ ok: true, added, errors }, 200);
  }

  const m = route.match(/^\/nodes\/([^/]+)$/);
  if (!m) return json({ error: "not found" }, 404);
  const id = decodeURIComponent(m[1]!);

  if (req.method === "GET") {
    const rec = await proxy.getNode(id);
    if (!rec) return json({ error: "node not found" }, 404);
    const decrypted = await proxy.decryptNode(secret, rec);
    return json({ id: rec.id, node: redact(decrypted), tags: rec.tags, enabled: rec.enabled });
  }

  if (req.method === "PUT") {
    const rec = await proxy.getNode(id);
    if (!rec) return json({ error: "node not found" }, 404);
    const body = (await req.json().catch(() => null)) as { node?: unknown; tags?: unknown; enabled?: unknown } | null;
    if (!body?.node) return json({ error: "node is required" }, 400);
    const current = await proxy.decryptNode(secret, rec);
    const merged = mergeSecrets(current, body.node as Record<string, unknown>);
    const r = nodeSchema.safeParse(merged);
    if (!r.success) return json({ error: nodeErr(r) }, 422);
    const next = r.data;
    const reserved = await reservedNames(store, space);
    if (reserved.has(next.name)) return json({ error: `"${next.name}" is a rule-group or built-in name; pick another name` }, 422);
    if (next.name !== rec.name && (await proxy.getNodeByName(next.name))) {
      return json({ error: `a node named "${next.name}" already exists` }, 409);
    }
    const tags = body.tags !== undefined ? normalizeTags(body.tags) : rec.tags;
    const enabled = body.enabled !== undefined ? !!body.enabled : rec.enabled;
    await proxy.updateNode(secret, id, next, tags, enabled, who);
    return json({ ok: true, id, node: { name: next.name, type: next.type, server: next.server, port: next.port }, tags, enabled });
  }

  if (req.method === "PATCH") {
    const body = (await req.json().catch(() => null)) as { tags?: unknown; enabled?: unknown } | null;
    if (!body) return json({ error: "invalid JSON body" }, 400);
    const updated = await proxy.patchNode(
      id,
      {
        tags: body.tags !== undefined ? normalizeTags(body.tags) : undefined,
        enabled: body.enabled !== undefined ? !!body.enabled : undefined,
      },
      who,
    );
    if (!updated) return json({ error: "node not found" }, 404);
    return json({ ok: true, id: updated.id, tags: updated.tags, enabled: updated.enabled });
  }

  if (req.method === "DELETE") {
    const deleted = await proxy.deleteNode(id);
    if (!deleted) return json({ error: "node not found" }, 404);
    return json({ ok: true });
  }

  return json({ error: "method not allowed" }, 405);
}
