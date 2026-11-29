import { useEffect, useMemo, useState } from "preact/hooks";
import { subsApi, type SubSelection, type SubscriptionView } from "./api.js";
import { PublishStatus } from "./secrets.js";

/** Same rule as the server: names and include add up, exclude removes; nothing = all. */
function preview(all: string[], sel: SubSelection): { matched: string[]; error?: string } {
  try {
    const inc = sel.include ? new RegExp(sel.include) : undefined;
    const exc = sel.exclude ? new RegExp(sel.exclude) : undefined;
    const names = new Set(sel.names ?? []);
    const everything = !names.size && !inc;
    return { matched: all.filter((n) => (everything || names.has(n) || inc?.test(n)) && !exc?.test(n)) };
  } catch (e) {
    return { matched: [], error: (e as Error).message };
  }
}

function Editor({
  rules,
  nodes,
  existing,
  close,
  done,
}: {
  rules: string[];
  nodes: string[];
  existing?: SubscriptionView;
  close: () => void;
  done: (msg: string) => void;
}) {
  const [name, setName] = useState(existing?.name ?? "");
  const [ruleSet, setRuleSet] = useState(existing?.rules ?? rules[0] ?? "default");
  const [picked, setPicked] = useState<Set<string>>(new Set(existing?.nodes?.names ?? []));
  const [include, setInclude] = useState(existing?.nodes?.include ?? "");
  const [exclude, setExclude] = useState(existing?.nodes?.exclude ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const sel: SubSelection = { names: picked.size ? [...picked] : undefined, include: include || undefined, exclude: exclude || undefined };
  const live = useMemo(() => preview(nodes, sel), [nodes, picked, include, exclude]);
  const toggle = (n: string) =>
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });

  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const empty = !sel.names && !sel.include && !sel.exclude;
      if (existing) await subsApi.update(existing.name, ruleSet, empty ? undefined : sel, existing.version);
      else await subsApi.create(name.trim().toLowerCase(), ruleSet, empty ? undefined : sel);
      done(`${existing ? "Updated" : "Created"} ${existing?.name ?? name}; publishing`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="sheet-backdrop" onClick={close}>
      <form class="sheet wide" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); save(); }}>
        <h2>{existing ? `Edit ${existing.name}` : "New subscription"}</h2>
        {!existing && (
          <label>
            Name <span class="hint">(lower-case letters, digits, -)</span>
            <input value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} required pattern="[a-z0-9][a-z0-9\-]{0,39}" autocapitalize="off" autocorrect="off" spellcheck={false} />
          </label>
        )}
        <label>
          Rule set
          <select value={ruleSet} onChange={(e) => setRuleSet((e.target as HTMLSelectElement).value)}>
            {rules.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <fieldset class="nodes">
          <legend>Nodes <span class="hint">(none ticked and no pattern = all nodes)</span></legend>
          {nodes.length ? (
            nodes.map((n) => (
              <label key={n} class="check">
                <input type="checkbox" checked={picked.has(n)} onChange={() => toggle(n)} /> {n}
              </label>
            ))
          ) : (
            <p class="hint">No nodes yet: add them on the Secrets page.</p>
          )}
        </fieldset>
        <label>
          Also include (regex)
          <input value={include} onInput={(e) => setInclude((e.target as HTMLInputElement).value)} placeholder="e.g. HK|JP" autocapitalize="off" autocorrect="off" spellcheck={false} />
        </label>
        <label>
          Exclude (regex)
          <input value={exclude} onInput={(e) => setExclude((e.target as HTMLInputElement).value)} placeholder="e.g. test" autocapitalize="off" autocorrect="off" spellcheck={false} />
        </label>
        <p class={live.error ? "error-text" : "hint"}>
          {live.error ? live.error : `Will contain ${live.matched.length} node(s): ${live.matched.join(", ") || "none"}`}
        </p>
        {error && <p class="error-text">{error}</p>}
        <div class="actions">
          <button type="button" onClick={close}>Cancel</button>
          <button type="submit" class="primary" disabled={busy || !!live.error || (!existing && !name)}>
            {busy ? "Saving…" : existing ? "Save" : "Create"}
          </button>
        </div>
        {!existing && <p class="hint">A token is generated for the new subscription; its links appear in the list.</p>}
      </form>
    </div>
  );
}

export function Subscriptions() {
  const [data, setData] = useState<{ rules: string[]; nodes: string[]; subscriptions: SubscriptionView[] }>();
  const [editing, setEditing] = useState<SubscriptionView | "new">();
  const [bump, setBump] = useState(0);
  const [note, setNote] = useState<string>();
  const [error, setError] = useState<string>();
  const load = () => subsApi.list().then(setData, (e) => setError((e as Error).message));
  useEffect(() => {
    load();
  }, []);
  const changed = (msg: string) => {
    setEditing(undefined);
    setNote(msg);
    setBump((b) => b + 1);
    load();
  };
  const copy = (text: string, what: string) => navigator.clipboard.writeText(text).then(() => setNote(`Copied ${what}`));
  const act = (fn: () => Promise<unknown>, msg: string) =>
    fn().then(
      () => changed(msg),
      (e) => setError((e as Error).message),
    );

  return (
    <div class="secrets">
      <PublishStatus bump={bump} />
      {error && <div class="error" role="alert">{error}</div>}
      {note && (
        <div class="note" role="status">
          {note} <button onClick={() => setNote(undefined)}>×</button>
        </div>
      )}
      <section>
        <h2>
          Subscriptions <button class="small" onClick={() => setEditing("new")} disabled={!data}>+ New</button>
        </h2>
        {!data ? (
          <p class="hint">Loading…</p>
        ) : !data.subscriptions.length ? (
          <p class="hint">No subscriptions yet. Create one: pick a rule set and nodes, and it gets its own link.</p>
        ) : (
          <ul class="rows">
            {data.subscriptions.map((s) => (
              <li key={s.name} class={s.error ? "row missing sub" : "row sub"}>
                <div class="grow">
                  <strong>{s.name}</strong>
                  <div class="hint">
                    {s.error ??
                      `rules: ${s.rules} · ${s.matched.length} node(s): ${s.matched.join(", ") || "none"}${s.unknown.length ? ` · missing: ${s.unknown.join(", ")}` : ""}`}
                  </div>
                  {s.links ? (
                    <div class="link-buttons">
                      <button class="small" onClick={() => copy(s.links!.mihomo, `${s.name} (mihomo/Clash)`)}>Copy Clash link</button>
                      <button class="small" onClick={() => copy(s.links!.singbox, `${s.name} (sing-box)`)}>Copy sing-box link</button>
                    </div>
                  ) : (
                    <div class="hint">No token: open Edit and Save to create one.</div>
                  )}
                </div>
                <div class="sub-actions">
                  <button class="small" onClick={() => setEditing(s)}>Edit</button>
                  <button
                    class="small"
                    onClick={() => confirm(`New link for "${s.name}"? The current link stops working after the next publish.`) && act(() => subsApi.regenerate(s.name), `New token for ${s.name}; publishing`)}
                  >
                    New link
                  </button>
                  <button class="small danger" onClick={() => confirm(`Delete subscription "${s.name}"? Its link stops working.`) && act(() => subsApi.remove(s.name), `Deleted ${s.name}`)}>
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      {editing && data && (
        <Editor rules={data.rules} nodes={data.nodes} existing={editing === "new" ? undefined : editing} close={() => setEditing(undefined)} done={changed} />
      )}
    </div>
  );
}
