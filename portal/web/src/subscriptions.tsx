import { useEffect, useMemo, useState } from "preact/hooks";
import { checkApi, subsApi, type Run, type SubSelection, type SubscriptionView } from "./api.js";
import { PublishStatus, syncSuffix } from "./secrets.js";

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
  done: (msg: string, publish?: string) => void;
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
      const r = existing
        ? await subsApi.update(existing.name, ruleSet, empty ? undefined : sel, existing.version)
        : await subsApi.create(name.trim().toLowerCase(), ruleSet, empty ? undefined : sel);
      done(`${existing ? "Updated" : "Created"} ${existing?.name ?? name}${syncSuffix(r.publish)}`, r.publish);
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
  const [syncStatus, setSyncStatus] = useState<string>();
  const [note, setNote] = useState<string>();
  const [error, setError] = useState<string>();
  const [checkRuns, setCheckRuns] = useState<Run[]>([]);
  const [checkRequestedAt, setCheckRequestedAt] = useState<Record<string, number>>({});
  const [checkPoll, setCheckPoll] = useState(0);

  const load = () => subsApi.list().then(setData, (e) => setError((e as Error).message));
  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const r = await checkApi.runs();
        if (stop) return;
        setCheckRuns(r.runs);
        const now = Date.now();
        const pendingReq = Object.values(checkRequestedAt).some((t) => now - t < 30_000);
        if (r.runs.some((x) => x.status !== "completed") || pendingReq) {
          timer = setTimeout(poll, 5000);
        }
      } catch {
        // verify workflow may not be configured in all environments
      }
    };
    timer = setTimeout(poll, checkPoll ? 2500 : 0);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [checkPoll]);

  const changed = (msg: string, publish?: string) => {
    setEditing(undefined);
    setNote(msg);
    setSyncStatus(publish);
    load();
  };
  const copy = (text: string, what: string) => navigator.clipboard.writeText(text).then(() => setNote(`Copied ${what}`));
  const act = (fn: () => Promise<{ publish?: string }>, msg: string) =>
    fn().then(
      (r) => changed(`${msg}${syncSuffix(r.publish)}`, r.publish),
      (e) => setError((e as Error).message),
    );
  const runCheck = (name: string) =>
    checkApi.start("subscription", name).then(
      () => {
        setCheckRequestedAt((m) => ({ ...m, [name]: Date.now() }));
        setCheckPoll((n) => n + 1);
        setNote(`Started sing-box & mihomo check for "${name}"`);
      },
      (e) => setError((e as Error).message),
    );

  const latestCheck = (name: string): { label: string; cls: string; url?: string; busy: boolean } | undefined => {
    const title = `Check subscription: ${name}`;
    const run = checkRuns.find((r) => r.display_title === title);
    const reqAt = checkRequestedAt[name] ?? 0;
    const runAt = run ? new Date(run.created_at).getTime() : 0;
    if (reqAt && (!run || runAt < reqAt - 5000)) {
      return { label: "Checking…", cls: "check-pill busy", busy: true };
    }
    if (!run) return undefined;
    if (run.status !== "completed") return { label: `Checking (${run.status})…`, cls: "check-pill busy", url: run.html_url, busy: true };
    if (run.conclusion === "success") return { label: "Check ✓", cls: "check-pill ok", url: run.html_url, busy: false };
    return { label: `Check ${run.conclusion ?? "failed"}`, cls: "check-pill bad", url: run.html_url, busy: false };
  };

  return (
    <div class="secrets">
      <PublishStatus syncStatus={syncStatus} />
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
            {data.subscriptions.map((s) => {
              const chk = latestCheck(s.name);
              return (
                <li key={s.name} class={s.error ? "row missing sub" : "row sub"}>
                  <div class="grow">
                    <strong>{s.name}</strong>
                    {chk && (
                      <span class={chk.cls}>
                        {chk.url ? (
                          <a href={chk.url} target="_blank" rel="noopener noreferrer">
                            {chk.label}
                          </a>
                        ) : (
                          chk.label
                        )}
                      </span>
                    )}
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
                    <button class="small" disabled={chk?.busy} onClick={() => runCheck(s.name)} title="Verify with real sing-box and mihomo">
                      {chk?.busy ? "Checking…" : "Check"}
                    </button>
                    <button class="small" onClick={() => setEditing(s)}>Edit</button>
                    <button
                      class="small"
                      onClick={() => confirm(`New link for "${s.name}"? The current link stops working immediately.`) && act(() => subsApi.regenerate(s.name), `New token for ${s.name}`)}
                    >
                      New link
                    </button>
                    <button class="small danger" onClick={() => confirm(`Delete subscription "${s.name}"? Its link stops working.`) && act(() => subsApi.remove(s.name), `Deleted ${s.name}`)}>
                      Delete
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      {editing && data && (
        <Editor rules={data.rules} nodes={data.nodes} existing={editing === "new" ? undefined : editing} close={() => setEditing(undefined)} done={changed} />
      )}
    </div>
  );
}
