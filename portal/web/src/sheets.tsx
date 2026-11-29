import { useEffect, useState } from "preact/hooks";
import { ApiError, api, type StoredFile, type Version } from "./api.js";
import { Diff } from "./editor.js";

const when = (iso: string) => new Date(iso).toLocaleString();

/** Review the change, then save. Format errors (422) and conflicts (409) are shown here. */
export function SaveSheet({
  space,
  file,
  text,
  close,
  saved,
}: {
  space: string;
  file: StoredFile;
  text: string;
  close: () => void;
  saved: (version: number, publish: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const r = await api.save(space, file.path, text, file.version);
      saved(r.version, r.publish);
    } catch (e) {
      const err = e as ApiError;
      setError(err.status === 409 ? `${err.message}. Your edit is kept in the editor; reload the file to see the newer version.` : err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="sheet-backdrop" onClick={close}>
      <div class="sheet wide" onClick={(e) => e.stopPropagation()}>
        <h2>Save {file.path}</h2>
        <Diff path={file.path} original={file.content} modified={text} />
        {error && <p class="error-text">{error}</p>}
        <div class="actions">
          <button type="button" onClick={close}>Cancel</button>
          <button type="button" class="primary" disabled={busy} onClick={save}>
            {busy ? "Saving…" : `Save as version ${file.version + 1}`}
          </button>
        </div>
        <p class="hint">Checked now; published after CI checks it with real sing-box and mihomo.</p>
      </div>
    </div>
  );
}

/** Versions of a file; pick one to compare with the editor and load it back. */
export function HistorySheet({
  space,
  path,
  current,
  close,
  load,
}: {
  space: string;
  path: string;
  current: string;
  close: () => void;
  load: (content: string, version: number) => void;
}) {
  const [versions, setVersions] = useState<Version[]>();
  const [picked, setPicked] = useState<{ version: number; content: string }>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    api.history(space, path).then((r) => setVersions(r.versions), (e) => setError((e as Error).message));
  }, [space, path]);
  const pick = (v: Version) =>
    api.version(space, path, v.version).then((r) => setPicked({ version: v.version, content: r.content }), (e) => setError((e as Error).message));

  return (
    <div class="sheet-backdrop" onClick={close}>
      <div class="sheet wide" onClick={(e) => e.stopPropagation()}>
        <h2>History of {path}</h2>
        {error && <p class="error-text">{error}</p>}
        {picked ? (
          <>
            <p class="hint">Version {picked.version} compared with the editor (green = in the editor, red = in version {picked.version}).</p>
            <Diff path={path} original={picked.content} modified={current} />
            <div class="actions">
              <button type="button" onClick={() => setPicked(undefined)}>Back</button>
              <button type="button" class="primary" onClick={() => load(picked.content, picked.version)}>
                Load version {picked.version} into the editor
              </button>
            </div>
          </>
        ) : !versions ? (
          <p class="hint">Loading…</p>
        ) : (
          <ul class="rows">
            {versions.map((v) => (
              <li key={v.version} class="row">
                <div class="grow">
                  <strong>v{v.version}</strong> {v.deleted ? "· deleted" : ""}
                  <div class="hint">
                    {when(v.updated_at)} · {v.updated_by}
                  </div>
                </div>
                {!v.deleted && <button onClick={() => pick(v)}>View</button>}
              </li>
            ))}
          </ul>
        )}
        {!picked && (
          <div class="actions">
            <button type="button" onClick={close}>Close</button>
          </div>
        )}
      </div>
    </div>
  );
}
