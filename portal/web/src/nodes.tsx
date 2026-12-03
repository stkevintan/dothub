import { useEffect, useMemo, useState } from "preact/hooks";
import { nodesApi, type NodeSummary } from "./api.js";
import { NodeSheet } from "./nodeform.js";

/** Proxy nodes stored encrypted in D1: filter by tag, toggle enabled, paste-import, add/edit/delete. */
export function Nodes() {
  const [nodes, setNodes] = useState<NodeSummary[]>();
  const [tagFilter, setTagFilter] = useState<string>("");
  const [sheet, setSheet] = useState<"new" | string>();
  const [note, setNote] = useState<string>();
  const [error, setError] = useState<string>();

  const load = () => nodesApi.list().then((r) => setNodes(r.nodes), (e) => setError((e as Error).message));
  useEffect(() => {
    load();
  }, []);

  const allTags = useMemo(() => {
    const s = new Set<string>();
    for (const n of nodes ?? []) for (const t of n.tags) s.add(t);
    return [...s].sort();
  }, [nodes]);

  const visible = useMemo(() => {
    if (!nodes) return [];
    if (!tagFilter) return nodes;
    return nodes.filter((n) => n.tags.includes(tagFilter));
  }, [nodes, tagFilter]);

  const done = (msg: string) => {
    setSheet(undefined);
    setNote(msg);
    load();
  };

  const toggleEnabled = (n: NodeSummary) => {
    nodesApi.patch(n.id, { enabled: !n.enabled }).then(
      () => {
        setNote(`${n.name} ${n.enabled ? "disabled" : "enabled"} (live)`);
        load();
      },
      (e) => setError((e as Error).message),
    );
  };

  const remove = (n: NodeSummary) => {
    if (!confirm(`Delete node "${n.name}"?`)) return;
    nodesApi.remove(n.id).then(
      () => {
        setNote(`Deleted ${n.name}`);
        load();
      },
      (e) => setError((e as Error).message),
    );
  };

  return (
    <div class="secrets">
      {error && <div class="error" role="alert">{error}</div>}
      {note && (
        <div class="note" role="status">
          {note} <button onClick={() => setNote(undefined)}>×</button>
        </div>
      )}
      <section>
        <h2>
          Proxy nodes{" "}
          <button class="small primary" onClick={() => setSheet("new")}>
            + Add / Import
          </button>
        </h2>
        <p class="hint">
          Stored encrypted (AES-256-GCM) in D1. Subscriptions render live from enabled nodes on every client refresh.
        </p>

        {allTags.length > 0 && (
          <div class="tag-filter" role="tablist" aria-label="Filter by tag">
            <button type="button" class={!tagFilter ? "tag-pill on" : "tag-pill"} onClick={() => setTagFilter("")}>
              All ({nodes?.length ?? 0})
            </button>
            {allTags.map((t) => (
              <button
                key={t}
                type="button"
                class={tagFilter === t ? "tag-pill on" : "tag-pill"}
                onClick={() => setTagFilter(tagFilter === t ? "" : t)}
              >
                {t}
              </button>
            ))}
          </div>
        )}

        {!nodes ? (
          <p class="hint">Loading…</p>
        ) : !visible.length ? (
          <p class="hint">
            {nodes.length ? `No nodes with tag "${tagFilter}".` : "No nodes yet. Click + Add / Import to paste share links, Clash YAML, or sing-box JSON."}
          </p>
        ) : (
          <ul class="rows">
            {visible.map((n) => (
              <li key={n.id} class={n.enabled ? "row" : "row disabled-row"}>
                <div class="grow">
                  <strong>{n.name}</strong>
                  {!n.enabled && <span class="badge-muted">disabled</span>}
                  {n.tags.map((t) => (
                    <span key={t} class="badge-tag">
                      {t}
                    </span>
                  ))}
                  <div class="hint">
                    {n.type} · {n.server}:{n.port}
                  </div>
                </div>
                <button type="button" onClick={() => toggleEnabled(n)}>
                  {n.enabled ? "Disable" : "Enable"}
                </button>
                <button type="button" onClick={() => setSheet(n.id)}>
                  Edit
                </button>
                <button type="button" class="danger" onClick={() => remove(n)}>
                  Delete
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {sheet && (
        <NodeSheet
          id={sheet === "new" ? undefined : sheet}
          close={() => setSheet(undefined)}
          done={done}
        />
      )}
    </div>
  );
}
