import { useEffect, useMemo, useState } from "preact/hooks";
import { parsePasted } from "../../../src/clash.js";
import { nodeSchema } from "../../../src/schema.js";
import { nodesApi } from "./api.js";

/** Form state; empty strings mean "not set". Mirrors src/schema.ts nodeSchema. */
interface F {
  type: "ss" | "trojan" | "vless" | "vmess" | "hysteria2" | "tuic";
  name: string;
  server: string;
  port: string;
  udp: boolean;
  method: string;
  password: string;
  uuid: string;
  flow: string;
  security: "none" | "tls" | "reality";
  vmessCipher: string;
  sni: string;
  insecure: boolean;
  alpn: string;
  fingerprint: string;
  publicKey: string;
  shortId: string;
  transport: "tcp" | "ws" | "grpc";
  wsPath: string;
  wsHost: string;
  grpcService: string;
  obfs: boolean;
  obfsPassword: string;
  up: string;
  down: string;
  congestion: string;
}

const TYPES: { id: F["type"]; label: string }[] = [
  { id: "ss", label: "Shadowsocks" },
  { id: "trojan", label: "Trojan" },
  { id: "vless", label: "VLESS" },
  { id: "vmess", label: "VMess" },
  { id: "hysteria2", label: "Hysteria2" },
  { id: "tuic", label: "TUIC v5" },
];
const SS_METHODS = ["2022-blake3-aes-128-gcm", "2022-blake3-aes-256-gcm", "2022-blake3-chacha20-poly1305", "aes-128-gcm", "aes-256-gcm", "chacha20-ietf-poly1305"];
const FINGERPRINTS = ["", "chrome", "firefox", "safari", "edge", "ios", "android", "random"];

const empty: F = {
  type: "ss",
  name: "",
  server: "",
  port: "",
  udp: true,
  method: SS_METHODS[0]!,
  password: "",
  uuid: "",
  flow: "",
  security: "tls",
  vmessCipher: "auto",
  sni: "",
  insecure: false,
  alpn: "",
  fingerprint: "",
  publicKey: "",
  shortId: "",
  transport: "tcp",
  wsPath: "",
  wsHost: "",
  grpcService: "",
  obfs: false,
  obfsPassword: "",
  up: "",
  down: "",
  congestion: "bbr",
};

const DEFAULT_PORT: Record<F["type"], string> = { ss: "8388", trojan: "443", vless: "443", vmess: "443", hysteria2: "443", tuic: "443" };

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const uuid = () => crypto.randomUUID();

/** Form → node (src/schema.ts shape). */
function toNode(f: F): Record<string, unknown> {
  const tls = (on: boolean) =>
    on
      ? {
          sni: f.sni || undefined,
          insecure: f.insecure || undefined,
          alpn: f.alpn ? f.alpn.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
          fingerprint: f.fingerprint || undefined,
        }
      : undefined;
  const transport = f.transport === "ws" ? { type: "ws", path: f.wsPath || undefined, host: f.wsHost || undefined } : f.transport === "grpc" ? { type: "grpc", service_name: f.grpcService } : undefined;
  const udpSwitch = f.type === "ss" || f.type === "vmess" || f.type === "vless" || f.type === "trojan";
  const base = { name: f.name.trim(), server: f.server.trim(), port: Number(f.port || DEFAULT_PORT[f.type]), udp: udpSwitch && !f.udp ? false : undefined };
  switch (f.type) {
    case "ss":
      return { ...base, type: "ss", method: f.method, password: f.password };
    case "trojan":
      return { ...base, type: "trojan", password: f.password, tls: tls(true), transport };
    case "vless":
      return {
        ...base,
        type: "vless",
        uuid: f.uuid,
        flow: f.flow || undefined,
        tls: tls(f.security !== "none"),
        reality: f.security === "reality" ? { public_key: f.publicKey.trim(), short_id: f.shortId.trim() || undefined } : undefined,
        transport,
      };
    case "vmess":
      return { ...base, type: "vmess", uuid: f.uuid, security: f.vmessCipher || undefined, tls: tls(f.security === "tls"), transport };
    case "hysteria2":
      return {
        ...base,
        type: "hysteria2",
        password: f.password,
        obfs: f.obfs ? { type: "salamander", password: f.obfsPassword } : undefined,
        up_mbps: f.up ? Number(f.up) : undefined,
        down_mbps: f.down ? Number(f.down) : undefined,
        tls: tls(true),
      };
    case "tuic":
      return { ...base, type: "tuic", uuid: f.uuid, password: f.password, congestion_control: f.congestion || undefined, tls: tls(true) };
  }
}

/** Node (redacted, from the server) → form. */
function fromNode(n: Record<string, any>): F {
  const t = n.tls ?? {};
  return {
    ...empty,
    type: n.type,
    name: n.name ?? "",
    server: n.server ?? "",
    port: String(n.port ?? ""),
    udp: n.udp !== false,
    method: n.method ?? empty.method,
    flow: n.flow ?? "",
    security: n.reality ? "reality" : n.tls ? "tls" : "none",
    vmessCipher: n.security ?? "auto",
    sni: t.sni ?? "",
    insecure: !!t.insecure,
    alpn: (t.alpn ?? []).join(","),
    fingerprint: t.fingerprint ?? "",
    publicKey: n.reality?.public_key ?? "",
    shortId: n.reality?.short_id ?? "",
    transport: n.transport?.type ?? "tcp",
    wsPath: n.transport?.path ?? "",
    wsHost: n.transport?.host ?? "",
    grpcService: n.transport?.service_name ?? "",
    obfs: !!n.obfs,
    up: n.up_mbps ? String(n.up_mbps) : "",
    down: n.down_mbps ? String(n.down_mbps) : "",
    congestion: n.congestion_control ?? "", // unset = the client's default; only new nodes start at bbr
  };
}

function Text({ label, value, set, hint, type = "text", secret, placeholder, gen }: {
  label: string; value: string; set: (v: string) => void; hint?: string; type?: "text" | "number"; secret?: boolean; placeholder?: string; gen?: () => string;
}) {
  return (
    <label>
      {label} {hint && <span class="hint">({hint})</span>}
      <span class="with-btn">
        <input
          type={(secret ? "password" : type) as "text"}
          value={value}
          placeholder={placeholder}
          onInput={(e) => set((e.target as HTMLInputElement).value)}
          autocomplete={secret ? "new-password" : "off"}
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
        />
        {gen && (
          <button type="button" class="small" onClick={() => set(gen())}>
            Generate
          </button>
        )}
      </span>
    </label>
  );
}

function Select({ label, value, set, options }: { label: string; value: string; set: (v: string) => void; options: [string, string][] }) {
  // A stored value the list does not offer (e.g. imported "aes-192-gcm") stays visible and selected.
  const all: [string, string][] = options.some(([v]) => v === value) ? options : [[value, `${value} (current)`], ...options];
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => set((e.target as HTMLSelectElement).value)}>
        {all.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </label>
  );
}

function Check({ label, value, set }: { label: string; value: boolean; set: (v: boolean) => void }) {
  return (
    <label class="check">
      <input type="checkbox" checked={value} onChange={(e) => set((e.target as HTMLInputElement).checked)} /> {label}
    </label>
  );
}

/** Add (id undefined) or edit a node. Credentials are never shown; empty = keep on edit. */
export function NodeSheet({ id, close, done }: { id?: string; close: () => void; done: (msg: string) => void }) {
  const [mode, setMode] = useState<"form" | "import">("form");
  const [f, setF] = useState<F>(empty);
  const [tagsText, setTagsText] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [text, setText] = useState("");
  const [importName, setImportName] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(!!id);
  const [error, setError] = useState<string>();
  const [broken, setBroken] = useState(false);
  // The stored node (credentials blanked), to know which empty fields the server will keep.
  const [original, setOriginal] = useState<Record<string, any>>();
  const set = <K extends keyof F>(k: K) => (v: F[K]) => setF((x) => ({ ...x, [k]: v }));
  const editing = !!id;

  const parsedTags = useMemo(
    () =>
      [...new Set(tagsText.split(/[,\s]+/).map((t) => t.trim().toLowerCase()).filter(Boolean))],
    [tagsText],
  );

  useEffect(() => {
    if (!id) return;
    nodesApi.get(id).then(
      (r) => {
        setOriginal(r.node as Record<string, any>);
        setF(fromNode(r.node as Record<string, unknown>));
        setTagsText((r.tags ?? []).join(", "));
        setEnabled(r.enabled ?? true);
        setLoading(false);
      },
      (e) => {
        // The stored value no longer parses: enter the node again in full.
        setError(`The stored node cannot be read (${(e as Error).message}). Enter it again; saving replaces it.`);
        setBroken(true);
        setLoading(false);
      },
    );
  }, [id]);

  // Checked here as you type, with the same code the server runs on save.
  const formIssues = useMemo(() => {
    if (mode !== "form" || loading) return [];
    const node = toNode(f) as Record<string, any>;
    if (editing && !broken && original) {
      // Empty credentials keep the stored value, as the server does it: only for the same
      // protocol, and an obfs password only if the node already had obfuscation.
      if (node.type === original.type) for (const k of ["password", "uuid"]) if (k in node && !node[k] && k in original) node[k] = "kept";
      if (node.obfs && !node.obfs.password && original.obfs && node.type === original.type) node.obfs = { ...node.obfs, password: "kept" };
    }
    const r = nodeSchema.safeParse(node);
    return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".") || "node"}: ${i.message}`);
  }, [f, mode, loading, editing, broken, original]);
  const preview = useMemo(() => (mode === "import" && text.trim() ? parsePasted(text, importName.trim() || undefined) : undefined), [mode, text, importName]);

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (mode === "import") {
        const r = await nodesApi.import(text, importName.trim() || undefined, parsedTags);
        done(`Added ${r.added.map((a) => a.name).join(", ")}${r.errors.length ? ` · skipped: ${r.errors.join("; ")}` : ""} (live)`);
      } else if (editing) {
        const r = await nodesApi.update(id!, toNode(f), parsedTags, enabled);
        done(`Updated ${r.node.name} (live)`);
      } else {
        const r = await nodesApi.add(toNode(f), parsedTags, enabled);
        done(`Added ${r.added[0]!.name} (${r.added[0]!.type}, ${r.added[0]!.server}:${r.added[0]!.port}) (live)`);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const keepHint = editing && !broken ? "empty = keep current" : undefined;
  const tlsFields = (
    <>
      <Text label="SNI" value={f.sni} set={set("sni")} placeholder={f.server || "server name"} hint="empty = server" />
      <Text label="ALPN" value={f.alpn} set={set("alpn")} placeholder={f.type === "tuic" || f.type === "hysteria2" ? "h3" : "h2,http/1.1"} hint="comma separated, optional" />
      <Select label="TLS fingerprint" value={f.fingerprint} set={set("fingerprint")} options={FINGERPRINTS.map((x) => [x, x || "default"])} />
      <Check label="Skip certificate verification (insecure)" value={f.insecure} set={set("insecure")} />
    </>
  );
  const transportFields = (
    <>
      <Select label="Transport" value={f.transport} set={(v) => set("transport")(v as F["transport"])} options={[["tcp", "TCP"], ["ws", "WebSocket"], ["grpc", "gRPC"]]} />
      {f.transport === "ws" && (
        <>
          <Text label="WS path" value={f.wsPath} set={set("wsPath")} placeholder="/" />
          <Text label="WS host header" value={f.wsHost} set={set("wsHost")} hint="optional" />
        </>
      )}
      {f.transport === "grpc" && <Text label="gRPC service name" value={f.grpcService} set={set("grpcService")} />}
    </>
  );

  return (
    <div class="sheet-backdrop" onClick={close}>
      <form class="sheet wide" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <h2>{editing ? `Edit ${f.name || id}` : "Add node"}</h2>
        {!editing && (
          <div class="tabs">
            <button type="button" class={mode === "form" ? "tab on" : "tab"} onClick={() => setMode("form")}>Form</button>
            <button type="button" class={mode === "import" ? "tab on" : "tab"} onClick={() => setMode("import")}>Import links / Clash / sing-box</button>
          </div>
        )}
        {loading ? (
          <p class="hint">Loading…</p>
        ) : mode === "import" ? (
          <>
            <label>
              Share links (one per line), Clash YAML or sing-box JSON (one entry, a list, or a whole config)
              <textarea class="link-input" rows={8} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} autocapitalize="off" autocorrect="off" spellcheck={false} />
            </label>
            <Text label="Name" value={importName} set={setImportName} hint="for a single link without #name" />
            <Text label="Tags" value={tagsText} set={setTagsText} placeholder="e.g. jp, home" hint="comma separated, optional" />
          </>
        ) : (
          <div class="form-grid">
            <Select label="Protocol" value={f.type} set={(v) => setF((x) => ({ ...x, type: v as F["type"], security: v === "vmess" ? "none" : "tls" }))} options={TYPES.map((t) => [t.id, t.label])} />
            <Text label="Name" value={f.name} set={set("name")} placeholder="e.g. HK-1" />
            <Text label="Server" value={f.server} set={set("server")} placeholder="host or IP" />
            <Text label="Port" value={f.port} set={set("port")} type="number" placeholder={DEFAULT_PORT[f.type]} />
            <Text label="Tags" value={tagsText} set={setTagsText} placeholder="e.g. jp, home" hint="comma separated, optional" />
            <Check label="Enabled (included in subscriptions)" value={enabled} set={setEnabled} />

            {f.type === "ss" && (
              <>
                <Select label="Method" value={f.method} set={set("method")} options={SS_METHODS.map((m) => [m, m])} />
                <Text
                  label="Password"
                  value={f.password}
                  set={set("password")}
                  secret
                  hint={keepHint}
                  gen={() => (f.method.startsWith("2022-") ? b64(rand(f.method.includes("128") ? 16 : 32)) : b64(rand(24)))}
                />
              </>
            )}

            {(f.type === "trojan" || f.type === "hysteria2") && <Text label="Password" value={f.password} set={set("password")} secret hint={keepHint} gen={() => b64(rand(24))} />}

            {(f.type === "vless" || f.type === "vmess" || f.type === "tuic") && <Text label="UUID" value={f.uuid} set={set("uuid")} secret hint={keepHint} gen={uuid} />}
            {f.type === "tuic" && <Text label="Password" value={f.password} set={set("password")} secret hint={keepHint} gen={() => b64(rand(24))} />}

            {f.type === "vless" && (
              <>
                <Select label="Flow" value={f.flow} set={set("flow")} options={[["", "none"], ["xtls-rprx-vision", "xtls-rprx-vision"]]} />
                <Select label="Security" value={f.security} set={(v) => set("security")(v as F["security"])} options={[["none", "None"], ["tls", "TLS"], ["reality", "Reality"]]} />
                {f.security !== "none" && tlsFields}
                {f.security === "reality" && (
                  <>
                    <Text label="Reality public key" value={f.publicKey} set={set("publicKey")} />
                    <Text label="Reality short id" value={f.shortId} set={set("shortId")} hint="optional" />
                  </>
                )}
                {transportFields}
              </>
            )}

            {f.type === "vmess" && (
              <>
                <Select label="Cipher" value={f.vmessCipher} set={set("vmessCipher")} options={[["auto", "auto"], ["aes-128-gcm", "aes-128-gcm"], ["chacha20-poly1305", "chacha20-poly1305"], ["none", "none"]]} />
                <Check label="TLS" value={f.security === "tls"} set={(on) => set("security")(on ? "tls" : "none")} />
                {f.security === "tls" && tlsFields}
                {transportFields}
              </>
            )}

            {f.type === "trojan" && (
              <>
                {tlsFields}
                {transportFields}
              </>
            )}

            {f.type === "hysteria2" && (
              <>
                {tlsFields}
                <Check label="Obfuscation (salamander)" value={f.obfs} set={set("obfs")} />
                {f.obfs && <Text label="Obfuscation password" value={f.obfsPassword} set={set("obfsPassword")} secret hint={keepHint} gen={() => b64(rand(16))} />}
                <Text label="Up (Mbps)" value={f.up} set={set("up")} type="number" hint="optional" />
                <Text label="Down (Mbps)" value={f.down} set={set("down")} type="number" hint="optional" />
              </>
            )}

            {f.type === "tuic" && (
              <>
                <Select label="Congestion control" value={f.congestion} set={set("congestion")} options={[["", "client default"], ["bbr", "bbr"], ["cubic", "cubic"], ["new_reno", "new_reno"]]} />
                {tlsFields}
              </>
            )}
            {(f.type === "ss" || f.type === "vmess" || f.type === "vless" || f.type === "trojan") && <Check label="UDP relay" value={f.udp} set={set("udp")} />}
          </div>
        )}
        {mode === "form" && formIssues.length > 0 && (editing || f.name || f.server) && (
          <ul class="issues">
            {formIssues.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        )}
        {preview && (
          <div class="preview">
            {preview.nodes.length > 0 && (
              <p class="hint">
                Will add {preview.nodes.length}: {preview.nodes.map((p) => `${p.node.name} (${p.node.type}, ${p.node.server}:${p.node.port})`).join(" · ")}
              </p>
            )}
            {preview.errors.length > 0 && (
              <ul class="issues">
                {preview.errors.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {error && <p class="error-text">{error}</p>}
        <div class="actions">
          <button type="button" onClick={close}>Cancel</button>
          <button type="submit" class="primary" disabled={busy || loading || (mode === "import" ? !preview?.nodes.length : formIssues.length > 0)}>
            {busy ? "Saving…" : editing ? "Save" : "Add"}
          </button>
        </div>
        <p class="hint">Stored encrypted (AES-256-GCM) in D1; passwords and UUIDs are never shown again. Subscriptions update immediately.</p>
      </form>
    </div>
  );
}
