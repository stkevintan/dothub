import { useEffect, useState } from "preact/hooks";
import { NodeSheet } from "./nodeform.js";
import { nodesApi, publishApi, secretsApi, type Need, type NodeSummary, type Run, type SecretItem } from "./api.js";

const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};

export function syncSuffix(publish?: string): string {
  if (publish === "synced") return " (live)";
  if (publish === "partial") return " (partial sync — some subscriptions failed to render)";
  if (publish === "skipped") return " (saved; live KV sync skipped)";
  if (publish?.startsWith("failed:")) return ` (live sync ${publish})`;
  return "";
}

/** Optional CI publish bar: changes sync directly to KV on save; this lets you manually run deploy.yml. */
export function PublishStatus({ syncStatus }: { syncStatus?: string }) {
  const [run, setRun] = useState<Run | null>();
  const [manual, setManual] = useState(0);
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
        if (r.runs[0]?.status !== "completed" || (manual > 0 && Date.now() - new Date(r.runs[0].created_at).getTime() < 20_000)) {
          timer = setTimeout(poll, 5000);
        }
      } catch (e) {
        if (!stop) setError((e as Error).message);
      }
    };
    timer = setTimeout(poll, manual ? 3000 : 0);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [manual]);

  const start = () =>
    publishApi.start().then(
      () => {
        setRun((r) => (r ? { ...r, status: "queued", conclusion: null, created_at: new Date().toISOString() } : { id: 0, status: "queued", conclusion: null, event: "workflow_dispatch", created_at: new Date().toISOString(), updated_at: new Date().toISOString(), html_url: "" }));
        setManual((m) => m + 1);
      },
      (e) => setError((e as Error).message),
    );
  let text = "Changes sync to KV on save · CI publish is optional";
  let cls = "publish";
  if (error) text = error;
  else if (run && run.status !== "completed") [text, cls] = [`CI publishing… (${run.status}, started ${ago(run.created_at)})`, "publish busy"];
  else if (syncStatus === "partial") [text, cls] = ["Live sync partial: some subscriptions failed to render", "publish bad"];
  else if (syncStatus?.startsWith("failed:")) [text, cls] = [`Live sync ${syncStatus}`, "publish bad"];
  else if (syncStatus === "skipped") [text, cls] = ["Saved; live KV sync skipped (SUBS not configured)", "publish"];
  else if (syncStatus === "synced") [text, cls] = ["Changes synced live ✓ · CI publish is optional", "publish ok"];
  else if (run?.conclusion === "success") [text, cls] = [`Live on save · last CI publish ${ago(run.updated_at)} ✓`, "publish ok"];
  else if (run) [text, cls] = [`Live on save · last CI publish ${run.conclusion} ${ago(run.updated_at)}`, "publish bad"];
  return (
    <div class={cls} role="status">
      <span class="grow">{text}</span>
      {run?.html_url && (
        <a href={run.html_url} target="_blank" rel="noopener noreferrer">
          details
        </a>
      )}
      <button class="small" onClick={start} title="Optional: run full GitHub Actions deploy & publish">
        Publish (CI)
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
function SetSheet({ target, close, done }: { target: Target; close: () => void; done: (msg: string, publish?: string) => void }) {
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
      done(`${r.created ? "Created" : "Updated"} ${item}${field ? ` · ${field}` : ""}${generate ? " (generated)" : ""}${syncSuffix(r.publish)}`, r.publish);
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

export function Secrets() {
  const [items, setItems] = useState<SecretItem[]>();
  const [nodes, setNodes] = useState<NodeSummary[]>();
  const [prefix, setPrefix] = useState("node-");
  // undefined = closed, "" = add, item name = edit
  const [nodeSheet, setNodeSheet] = useState<string>();
  const [syncStatus, setSyncStatus] = useState<string>();
  const [needs, setNeeds] = useState<Need[]>([]);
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
      const r = await secretsApi.remove(name);
      setNote(`Deleted ${name}${syncSuffix(r.publish)}`);
      setSyncStatus(r.publish);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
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
          Nodes <button class="small" onClick={() => setNodeSheet("")}>+ Add node</button>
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
                <button class="small" onClick={() => setNodeSheet(n.item)}>Edit</button>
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
            {items.filter((i) => !i.name.startsWith(prefix) && !i.name.startsWith("sub-")).map((i) => (
              <li key={i.id} class="row">
                <div class="grow">
                  <code>{i.name}</code>
                  <div class="hint">
                    {[i.hasPassword ? "password" : null, ...i.fieldNames].filter(Boolean).join(" · ") || "empty"}
                    {i.revisionDate ? ` · ${new Date(i.revisionDate).toLocaleDateString()}` : ""}
                  </div>
                </div>
                {i.protected ? (
                  <span class="badge" title="Managed by the portal and CI">managed</span>
                ) : (
                  <>
                    <button onClick={() => setTarget({ item: i.name, isNew: false })}>Set</button>
                    <button class="danger" onClick={() => remove(i.name)} aria-label={`Delete ${i.name}`}>
                      ✕
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {nodeSheet !== undefined && (
        <NodeSheet
          item={nodeSheet || undefined}
          close={() => setNodeSheet(undefined)}
          done={(msg, publish) => {
            setNodeSheet(undefined);
            setNote(`${msg}${syncSuffix(publish)}`);
            setSyncStatus(publish);
            load();
          }}
        />
      )}

      {target && (
        <SetSheet
          target={target}
          close={() => setTarget(undefined)}
          done={(msg, publish) => {
            setTarget(undefined);
            setNote(msg);
            setSyncStatus(publish);
            load();
          }}
        />
      )}
    </div>
  );
}
