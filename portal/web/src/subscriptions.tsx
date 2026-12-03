import { useEffect, useMemo, useState } from "preact/hooks";
import { checkApi, subsApi, type Run, type SubNodeRef, type SubSelection, type SubscriptionView } from "./api.js";

/** Same rule as the server: names, tags and include add up, exclude removes; nothing = all enabled nodes. */
function previewSelection(all: SubNodeRef[], sel: SubSelection): { matched: string[]; error?: string } {
  try {
    const inc = sel.include ? new RegExp(sel.include) : undefined;
    const exc = sel.exclude ? new RegExp(sel.exclude) : undefined;
    const names = new Set(sel.names ?? []);
    const tags = new Set(sel.tags ?? []);
    const everything = !names.size && !tags.size && !inc;
    return {
      matched: all
        .filter((n) => n.enabled)
        .filter((n) => (everything || names.has(n.name) || n.tags.some((t) => tags.has(t)) || inc?.test(n.name)) && !exc?.test(n.name))
        .map((n) => n.name),
    };
  } catch (e) {
    return { matched: [], error: (e as Error).message };
  }
}

function PreviewSheet({ name, close }: { name: string; close: () => void }) {
  const [format, setFormat] = useState<"mihomo" | "singbox">("mihomo");
  const [content, setContent] = useState<string>();
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let stop = false;
    setContent(undefined);
    setError(undefined);
    subsApi.preview(name, format).then(
      (r) => {
        if (!stop) setContent(r.content);
      },
      (e) => {
        if (!stop) setError((e as Error).message);
      },
    );
    return () => {
      stop = true;
    };
  }, [name, format]);

  const copy = () => {
    if (!content) return;
    navigator.clipboard.writeText(content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div class="sheet-backdrop" onClick={close}>
      <div class="sheet wide" onClick={(e) => e.stopPropagation()}>
        <h2>Live preview: {name}</h2>
        <div class="tabs">
          <button type="button" class={format === "mihomo" ? "tab on" : "tab"} onClick={() => setFormat("mihomo")}>
            Mihomo / Clash (YAML)
          </button>
          <button type="button" class={format === "singbox" ? "tab on" : "tab"} onClick={() => setFormat("singbox")}>
            sing-box (JSON)
          </button>
        </div>
        {error ? (
          <p class="error-text">{error}</p>
        ) : content === undefined ? (
          <p class="hint">Rendering live from D1…</p>
        ) : (
          <pre class="preview-code">{content}</pre>
        )}
        <div class="actions">
          {content && (
            <button type="button" onClick={copy}>
              {copied ? "Copied ✓" : "Copy output"}
            </button>
          )}
          <button type="button" class="primary" onClick={close}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function Editor({
  rules,
  nodes,
  tags,
  existing,
  close,
  done,
}: {
  rules: string[];
  nodes: SubNodeRef[];
  tags: string[];
  existing?: SubscriptionView;
  close: () => void;
  done: (msg: string) => void;
}) {
  const [name, setName] = useState(existing?.name ?? "");
  const [ruleSet, setRuleSet] = useState(existing?.rules ?? rules[0] ?? "default");
  const [picked, setPicked] = useState<Set<string>>(new Set(existing?.nodes?.names ?? []));
  const [pickedTags, setPickedTags] = useState<Set<string>>(new Set(existing?.nodes?.tags ?? []));
  const [include, setInclude] = useState(existing?.nodes?.include ?? "");
  const [exclude, setExclude] = useState(existing?.nodes?.exclude ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const sel: SubSelection = {
    names: picked.size ? [...picked] : undefined,
    tags: pickedTags.size ? [...pickedTags] : undefined,
    include: include || undefined,
    exclude: exclude || undefined,
  };
  const live = useMemo(() => previewSelection(nodes, sel), [nodes, picked, pickedTags, include, exclude]);
  const toggle = (n: string) =>
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });
  const toggleTag = (t: string) =>
    setPickedTags((p) => {
      const next = new Set(p);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });

  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const empty = !sel.names && !sel.tags && !sel.include && !sel.exclude;
      if (existing) {
        await subsApi.update(existing.name, ruleSet, empty ? undefined : sel, existing.version);
      } else {
        await subsApi.create(name.trim().toLowerCase(), ruleSet, empty ? undefined : sel);
      }
      done(`${existing ? "Updated" : "Created"} ${existing?.name ?? name} (live)`);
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
          Routing profile
          <select value={ruleSet} onChange={(e) => setRuleSet((e.target as HTMLSelectElement).value)}>
            {rules.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        {tags.length > 0 && (
          <fieldset class="nodes">
            <legend>Tags <span class="hint">(include any enabled node with these tags)</span></legend>
            {tags.map((t) => (
              <label key={t} class="check">
                <input type="checkbox" checked={pickedTags.has(t)} onChange={() => toggleTag(t)} /> {t}
              </label>
            ))}
          </fieldset>
        )}
        <fieldset class="nodes">
          <legend>Nodes <span class="hint">(none ticked and no tag/pattern = all enabled nodes)</span></legend>
          {nodes.length ? (
            nodes.map((n) => (
              <label key={n.name} class="check">
                <input type="checkbox" checked={picked.has(n.name)} onChange={() => toggle(n.name)} />{" "}
                {n.name}
                {!n.enabled && <span class="hint"> (disabled)</span>}
              </label>
            ))
          ) : (
            <p class="hint">No nodes yet: add them on the Nodes page.</p>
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
        {!existing && <p class="hint">A token is generated for the new subscription; its links work immediately.</p>}
      </form>
    </div>
  );
}

export function Subscriptions() {
  const [data, setData] = useState<{ rules: string[]; nodes: SubNodeRef[]; tags: string[]; subscriptions: SubscriptionView[] }>();
  const [editing, setEditing] = useState<SubscriptionView | "new">();
  const [previewing, setPreviewing] = useState<string>();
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

  const changed = (msg: string) => {
    setEditing(undefined);
    setNote(msg);
    load();
  };
  const copy = (text: string, what: string) => navigator.clipboard.writeText(text).then(() => setNote(`Copied ${what}`));
  const act = (fn: () => Promise<unknown>, msg: string) =>
    fn().then(
      () => changed(`${msg} (live)`),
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
      {error && <div class="error" role="alert">{error}</div>}
      {note && (
        <div class="note" role="status">
          {note} <button onClick={() => setNote(undefined)}>×</button>
        </div>
      )}
      <section>
        <h2>
          Subscriptions <button class="small primary" onClick={() => setEditing("new")} disabled={!data}>+ New</button>
        </h2>
        <p class="hint">
          Rendered live on every client refresh from D1. Use Preview to inspect the output immediately, or Check to validate with real sing-box &amp; mihomo.
        </p>
        {!data ? (
          <p class="hint">Loading…</p>
        ) : !data.subscriptions.length ? (
          <p class="hint">No subscriptions yet. Create one: pick a routing profile and nodes, and it gets its own link.</p>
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
                    {s.links && (
                      <div class="link-buttons">
                        <button class="small" onClick={() => copy(s.links!.mihomo, `${s.name} (mihomo/Clash)`)}>Copy Clash link</button>
                        <button class="small" onClick={() => copy(s.links!.singbox, `${s.name} (sing-box)`)}>Copy sing-box link</button>
                      </div>
                    )}
                  </div>
                  <div class="sub-actions">
                    <button class="small" onClick={() => setPreviewing(s.name)} title="Inspect live rendered Mihomo / sing-box config">
                      Preview
                    </button>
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
        <Editor
          rules={data.rules}
          nodes={data.nodes}
          tags={data.tags}
          existing={editing === "new" ? undefined : editing}
          close={() => setEditing(undefined)}
          done={changed}
        />
      )}
      {previewing && <PreviewSheet name={previewing} close={() => setPreviewing(undefined)} />}
    </div>
  );
}
