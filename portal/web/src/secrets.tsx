import { useEffect, useState } from "preact/hooks";
import { nodesApi, publishApi, secretsApi, type Link, type Need, type NodeSummary, type Run, type SecretItem } from "./api.js";

const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};

/** Latest publish run: CI renders, checks with real sing-box/mihomo, then publishes. */
function PublishStatus({ bump }: { bump: number }) {
  const [run, setRun] = useState<Run | null>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const r = await publishApi.runs();
        if (stop) return;
        setRun(r.runs[0] ?? null);
        setError(undefined);
        // Poll while a run is queued or running (and briefly after a change, until it shows up).
        if (r.runs[0]?.status !== "completed" || Date.now() - new Date(r.runs[0].created_at).getTime() < 20_000) timer = setTimeout(poll, 5000);
      } catch (e) {
        if (!stop) setError((e as Error).message);
      }
    };
    timer = setTimeout(poll, bump ? 3000 : 0);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [bump]);

  const start = () => publishApi.start().then(() => setRun((r) => (r ? { ...r, status: "queued", conclusion: null, created_at: new Date().toISOString() } : r)), (e) => setError((e as Error).message));
  let text = "No publish yet";
  let cls = "publish";
  if (error) text = error;
  else if (run === undefined) text = "Checking…";
  else if (run && run.status !== "completed") [text, cls] = [`Publishing… (${run.status}, started ${ago(run.created_at)})`, "publish busy"];
  else if (run?.conclusion === "success") [text, cls] = [`Published ${ago(run.updated_at)} ✓`, "publish ok"];
  else if (run) [text, cls] = [`Last publish failed (${run.conclusion}) ${ago(run.updated_at)}`, "publish bad"];
  return (
    <div class={cls} role="status">
      <span class="grow">{text}</span>
      {run?.html_url && (
        <a href={run.html_url} target="_blank" rel="noopener noreferrer">
          details
        </a>
      )}
      <button class="small" onClick={start}>
        Publish now
      </button>
    </div>
  );
}

interface Target {
  item: string;
  field?: string;
  isNew: boolean;
}

/** Bottom sheet to set one value. The value is sent once and never shown again. */
function SetSheet({ target, close, done }: { target: Target; close: () => void; done: (msg: string) => void }) {
  const [item, setItem] = useState(target.item);
  const [field, setField] = useState(target.field ?? "");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (generate: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      const r = await secretsApi.set(item.trim(), generate ? { field: field.trim() || undefined, generate: { length: 32 } } : { field: field.trim() || undefined, value });
      setValue("");
      done(`${r.created ? "Created" : "Updated"} ${item}${field ? ` · ${field}` : ""}${generate ? " (generated)" : ""}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="sheet-backdrop" onClick={close}>
      <form
        class="sheet"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (value) submit(false);
        }}
      >
        <h2>Set secret</h2>
        <label>
          Item
          <input value={item} disabled={!target.isNew} onInput={(e) => setItem((e.target as HTMLInputElement).value)} autocapitalize="off" autocorrect="off" spellcheck={false} required pattern="[A-Za-z0-9._\-]{1,64}" />
        </label>
        <label>
          Field <span class="hint">(empty = the item's password)</span>
          <input value={field} onInput={(e) => setField((e.target as HTMLInputElement).value)} autocapitalize="off" autocorrect="off" spellcheck={false} pattern="[A-Za-z0-9._\-]{0,64}" />
        </label>
        <label>
          Value
          <input type="password" value={value} onInput={(e) => setValue((e.target as HTMLInputElement).value)} autocomplete="new-password" autocapitalize="off" autocorrect="off" spellcheck={false} />
        </label>
        {error && <p class="error-text">{error}</p>}
        <div class="actions">
          <button type="button" onClick={close}>Cancel</button>
          <button type="button" disabled={busy || !item} onClick={() => submit(true)} title="32 random letters and digits">Generate</button>
          <button type="submit" class="primary" disabled={busy || !item || !value}>Save</button>
        </div>
        <p class="hint">Stored encrypted in the bot vault. The portal never shows it again.</p>
      </form>
    </div>
  );
}

/** Bottom sheet to paste a share link. The link is sent once and never shown again. */
function AddNodeSheet({ close, done }: { close: () => void; done: (msg: string) => void }) {
  const [link, setLink] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const r = await nodesApi.add(link.trim(), name.trim() || undefined);
      setLink("");
      done(`${r.created ? "Added" : "Updated"} ${r.node.name} (${r.node.type}, ${r.node.server}:${r.node.port}) as ${r.item}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="sheet-backdrop" onClick={close}>
      <form class="sheet" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); if (link.trim()) submit(); }}>
        <h2>Add node</h2>
        <label>
          Share link <span class="hint">(ss://, trojan://, vless://, vmess://, hysteria2://, tuic://)</span>
          <textarea class="link-input" value={link} onInput={(e) => setLink((e.target as HTMLTextAreaElement).value)} rows={4} autocapitalize="off" autocorrect="off" spellcheck={false} />
        </label>
        <label>
          Name <span class="hint">(used if the link has no #name)</span>
          <input value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} autocapitalize="off" autocorrect="off" spellcheck={false} />
        </label>
        {error && <p class="error-text">{error}</p>}
        <div class="actions">
          <button type="button" onClick={close}>Cancel</button>
          <button type="submit" class="primary" disabled={busy || !link.trim()}>Save</button>
        </div>
        <p class="hint">Checked here, then stored encrypted in the bot vault. Takes effect on the next deploy.</p>
      </form>
    </div>
  );
}

export function Secrets() {
  const [items, setItems] = useState<SecretItem[]>();
  const [nodes, setNodes] = useState<NodeSummary[]>();
  const [prefix, setPrefix] = useState("node-");
  const [adding, setAdding] = useState(false);
  const [bump, setBump] = useState(0);
  const [needs, setNeeds] = useState<Need[]>([]);
  const [links, setLinks] = useState<Link[]>();
  const [target, setTarget] = useState<Target>();
  const [note, setNote] = useState<string>();
  const [error, setError] = useState<string>();

  const load = () => {
    nodesApi.list().then(
      (r) => {
        setNodes(r.nodes);
        setPrefix(r.prefix);
      },
      (e) => setError((e as Error).message),
    );
    return secretsApi.list().then(
      (r) => {
        setItems(r.items);
        setNeeds(r.needs);
        setError(undefined);
      },
      (e) => setError((e as Error).message),
    );
  };
  useEffect(() => {
    load();
  }, []);

  const missing = needs.filter((n) => !n.present);
  const remove = async (name: string) => {
    if (!confirm(`Move "${name}" to the vault's trash?`)) return;
    try {
      await secretsApi.remove(name);
      setNote(`Deleted ${name}`);
      setBump((b) => b + 1);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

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
        <h2>Subscription links</h2>
        {links ? (
          links.length ? (
            <ul class="links">
              {links.map((l) => (
                <li key={l.mihomo}>
                  <span class="label">{l.label}</span>
                  <button onClick={() => navigator.clipboard.writeText(l.mihomo).then(() => setNote("Copied mihomo link"))}>Copy mihomo</button>
                  <button onClick={() => navigator.clipboard.writeText(l.singbox).then(() => setNote("Copied sing-box link"))}>Copy sing-box</button>
                </li>
              ))}
            </ul>
          ) : (
            <p class="hint">No tokens yet: set <code>sub-tokens</code> below (Generate).</p>
          )
        ) : (
          <button onClick={() => secretsApi.links().then((r) => setLinks(r.links), (e) => setError((e as Error).message))}>Show links</button>
        )}
      </section>

      <section>
        <h2>
          Nodes <button class="small" onClick={() => setAdding(true)}>+ Add node</button>
        </h2>
        {!nodes ? (
          <p class="hint">Loading…</p>
        ) : nodes.length ? (
          <ul class="rows">
            {nodes.map((n) => (
              <li key={n.item} class={n.error ? "row missing" : "row"}>
                <div class="grow">
                  <strong>{n.name ?? n.item}</strong>
                  <div class="hint">{n.error ? n.error : `${n.type} · ${n.server}:${n.port} · ${n.item}`}</div>
                </div>
                <button class="danger" onClick={() => remove(n.item)} aria-label={`Delete ${n.item}`}>✕</button>
              </li>
            ))}
          </ul>
        ) : (
          <p class="hint">No nodes yet. Add one by pasting its share link.</p>
        )}
      </section>

      {missing.length > 0 && (
        <section>
          <h2>Missing ({missing.length})</h2>
          <ul class="rows">
            {missing.map((n) => (
              <li key={n.ref} class="row missing">
                <code>{n.item}{n.field ? ` · ${n.field}` : ""}</code>
                <button class="primary" onClick={() => setTarget({ item: n.item, field: n.field, isNew: false })}>Set</button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2>
          Items <button class="small" onClick={() => setTarget({ item: "", isNew: true })}>+ New</button>
        </h2>
        {!items ? (
          <p class="hint">Loading…</p>
        ) : (
          <ul class="rows">
            {items.filter((i) => !i.name.startsWith(prefix)).map((i) => (
              <li key={i.id} class="row">
                <div class="grow">
                  <code>{i.name}</code>
                  <div class="hint">
                    {[i.hasPassword ? "password" : null, ...i.fieldNames].filter(Boolean).join(" · ") || "empty"}
                    {i.updated ? ` · ${new Date(i.updated).toLocaleDateString()}` : ""}
                  </div>
                </div>
                <button onClick={() => setTarget({ item: i.name, isNew: false })}>Set</button>
                <button class="danger" onClick={() => remove(i.name)} aria-label={`Delete ${i.name}`}>
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {adding && (
        <AddNodeSheet
          close={() => setAdding(false)}
          done={(msg) => {
            setAdding(false);
            setNote(msg);
            setBump((b) => b + 1);
            load();
          }}
        />
      )}

      {target && (
        <SetSheet
          target={target}
          close={() => setTarget(undefined)}
          done={(msg) => {
            setTarget(undefined);
            setNote(msg);
            setLinks(undefined);
            setBump((b) => b + 1);
            load();
          }}
        />
      )}
    </div>
  );
}
