import { useState } from "react";
import { nodesApi } from "../api.js";
import { Button } from "./ui/button.js";
import { Checkbox } from "./ui/checkbox.js";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Input } from "./ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import { Switch } from "./ui/switch.js";

export interface NodeEditPayload {
  id: string;
  tags: string[];
  enabled: boolean;
  node: Record<string, unknown>;
}

const TYPES = ["vless", "vmess", "trojan", "ss", "hysteria2", "tuic", "socks5", "http"] as const;
const TRANSPORTS = ["tcp", "ws", "grpc", "httpupgrade"] as const;
const FLOWS = ["none", "xtls-rprx-vision"] as const;
const FINGERPRINTS = ["chrome", "firefox", "safari", "ios", "android", "edge", "random", "none"] as const;
const SS_CIPHERS = [
  "aes-256-gcm",
  "aes-128-gcm",
  "chacha20-ietf-poly1305",
  "2022-blake3-aes-128-gcm",
  "2022-blake3-aes-256-gcm",
  "2022-blake3-chacha20-poly1305",
];
const VMESS_CIPHERS = ["auto", "aes-128-gcm", "chacha20-poly1305", "zero", "none"];
const CONGESTION = ["bbr", "cubic", "new_reno"];
const UDP_MODES = ["native", "quic"];

type Draft = Record<string, unknown>;

function emptyDraft(type: string): Draft {
  const base: Draft = { type, name: "", server: "", port: 443 };
  if (type === "vless") return { ...base, uuid: "", tls: true, flow: "xtls-rprx-vision", fingerprint: "chrome" };
  if (type === "vmess") return { ...base, uuid: "", cipher: "auto", alterId: 0 };
  if (type === "trojan") return { ...base, password: "", tls: true };
  if (type === "ss") return { ...base, cipher: "aes-256-gcm", password: "", udp: true };
  if (type === "hysteria2") return { ...base, password: "" };
  if (type === "tuic") return { ...base, uuid: "", password: "", congestion: "bbr", udp_relay_mode: "native" };
  return base;
}

function fromEdit(edit: NodeEditPayload): Draft {
  const n = edit.node;
  const tr = (n.transport as Draft | undefined) ?? {};
  const re = (n.reality as Draft | undefined) ?? {};
  return {
    ...n,
    transport_type: (tr.type as string | undefined) ?? "tcp",
    transport_path: (tr.path as string | undefined) ?? "",
    transport_host: (tr.host as string | undefined) ?? "",
    transport_service: (tr.service as string | undefined) ?? "",
    reality_enabled: Boolean(n.reality),
    reality_public_key: (re.public_key as string | undefined) ?? "",
    reality_short_id: (re.short_id as string | undefined) ?? "",
    alpn_text: Array.isArray(n.alpn) ? (n.alpn as string[]).join(", ") : "",
  };
}

function toNode(d: Draft, isEdit: boolean): Draft {
  const type = String(d.type ?? "vless");
  const out: Draft = {
    type,
    name: String(d.name ?? "").trim(),
    server: String(d.server ?? "").trim(),
    port: Number(d.port),
  };
  const str = (k: string, dest = k) => {
    const v = String(d[k] ?? "").trim();
    if (v) out[dest] = v;
  };
  const secret = (k: string) => {
    const v = String(d[k] ?? "").trim();
    if (v) out[k] = v;
    else if (isEdit) out[k] = "";
  };
  const num = (k: string) => {
    const v = d[k];
    if (v !== "" && v !== undefined && v !== null) out[k] = Number(v);
  };
  const alpn = String(d.alpn_text ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (type === "vless" || type === "vmess" || type === "trojan") {
    if (type === "trojan") secret("password");
    else secret("uuid");
    if (type === "vless" && d.flow && d.flow !== "none") out.flow = d.flow;
    if (type === "vmess") {
      str("cipher");
      num("alterId");
    }
    const tls = Boolean(d.tls) || type === "trojan" || Boolean(d.reality_enabled);
    if (tls) out.tls = true;
    str("sni");
    if (d.insecure) out.insecure = true;
    if (d.fingerprint && d.fingerprint !== "none") out.fingerprint = d.fingerprint;
    if (alpn.length) out.alpn = alpn;
    if (type === "vless" && d.reality_enabled) {
      out.reality = {
        public_key: String(d.reality_public_key ?? "").trim(),
        ...(String(d.reality_short_id ?? "").trim() ? { short_id: String(d.reality_short_id).trim() } : {}),
      };
    }
    const tt = String(d.transport_type ?? "tcp");
    if (tt !== "tcp") {
      out.transport =
        tt === "grpc"
          ? { type: "grpc", service: String(d.transport_service ?? "").trim() }
          : {
              type: tt,
              ...(String(d.transport_path ?? "").trim() ? { path: String(d.transport_path).trim() } : {}),
              ...(String(d.transport_host ?? "").trim() ? { host: String(d.transport_host).trim() } : {}),
            };
    }
  } else if (type === "ss") {
    str("cipher");
    secret("password");
    if (d.udp === false) out.udp = false;
  } else if (type === "hysteria2") {
    secret("password");
    str("sni");
    if (d.insecure) out.insecure = true;
    if (alpn.length) out.alpn = alpn;
    str("obfs_password");
    num("up_mbps");
    num("down_mbps");
  } else if (type === "tuic") {
    secret("uuid");
    secret("password");
    str("sni");
    if (d.insecure) out.insecure = true;
    if (alpn.length) out.alpn = alpn;
    str("congestion");
    str("udp_relay_mode");
  } else if (type === "socks5" || type === "http") {
    str("username");
    secret("password");
    if (d.tls) out.tls = true;
    str("sni");
    if (d.insecure) out.insecure = true;
  }
  return out;
}

export interface NodeFormDialogProps {
  edit?: NodeEditPayload;
  onClose: () => void;
  onSaved: (msg: string) => void;
}

export function NodeFormDialog({ edit, onClose, onSaved }: NodeFormDialogProps) {
  const isEdit = !!edit;
  const [d, setD] = useState<Draft>(() => (edit ? fromEdit(edit) : emptyDraft("vless")));
  const [tagsText, setTagsText] = useState(() => (edit ? edit.tags.join(", ") : ""));
  const [enabled, setEnabled] = useState(() => (edit ? edit.enabled : true));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const set = (k: string, v: unknown) => setD((prev) => ({ ...prev, [k]: v }));
  const type = String(d.type ?? "vless");
  const isStream = type === "vless" || type === "vmess" || type === "trojan";
  const hasTls = isStream || type === "hysteria2" || type === "tuic" || type === "socks5" || type === "http";

  async function submit() {
    setBusy(true);
    setError(undefined);
    const node = toNode(d, isEdit);
    const tags = tagsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      if (edit) {
        await nodesApi.update(edit.id, node, tags, enabled);
        onSaved(`Updated ${String(node.name)}`);
      } else {
        const r = await nodesApi.add(node, tags, enabled);
        onSaved(`Added ${r.added[0]?.name ?? String(node.name)}`);
      }
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{isEdit ? `Edit ${String(d.name ?? "")}` : "New Proxy Node"}</DialogTitle>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">Protocol</label>
              <Select
                value={type}
                disabled={isEdit}
                onValueChange={(v) => setD({ ...emptyDraft(v), name: d.name, server: d.server, port: d.port })}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TYPES.map((t) => (
                    <SelectItem key={t} value={t}>
                      {t}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">Name</label>
              <Input value={String(d.name ?? "")} onChange={(e) => set("name", e.target.value)} placeholder="e.g. JP-Tokyo-01" />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">Server</label>
              <Input value={String(d.server ?? "")} onChange={(e) => set("server", e.target.value)} placeholder="host or IP" />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">Port</label>
              <Input
                type="number"
                min={1}
                max={65535}
                value={String(d.port ?? 443)}
                onChange={(e) => set("port", Number(e.target.value))}
              />
            </div>

            {(type === "vless" || type === "vmess" || type === "tuic") && (
              <div className="flex flex-col gap-1 sm:col-span-2">
                <label className="text-xs font-medium">UUID</label>
                <div className="flex gap-1.5">
                  <Input
                    value={String(d.uuid ?? "")}
                    onChange={(e) => set("uuid", e.target.value)}
                    placeholder={isEdit ? "(leave blank to keep stored)" : "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"}
                    className="font-mono"
                  />
                  <Button type="button" variant="outline" size="sm" onClick={() => set("uuid", crypto.randomUUID())}>
                    Generate
                  </Button>
                </div>
              </div>
            )}

            {(type === "trojan" || type === "ss" || type === "hysteria2" || type === "tuic" || type === "socks5" || type === "http") && (
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Password</label>
                <Input
                  type="password"
                  value={String(d.password ?? "")}
                  onChange={(e) => set("password", e.target.value)}
                  placeholder={isEdit ? "(leave blank to keep stored)" : ""}
                />
              </div>
            )}

            {(type === "socks5" || type === "http") && (
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Username</label>
                <Input value={String(d.username ?? "")} onChange={(e) => set("username", e.target.value)} placeholder="optional" />
              </div>
            )}

            {type === "ss" && (
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Cipher</label>
                <Select value={String(d.cipher ?? "aes-256-gcm")} onValueChange={(v) => set("cipher", v)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SS_CIPHERS.map((c) => (
                      <SelectItem key={c} value={c}>
                        {c}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {type === "vmess" && (
              <>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">Cipher</label>
                  <Select value={String(d.cipher ?? "auto")} onValueChange={(v) => set("cipher", v)}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {VMESS_CIPHERS.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">AlterId</label>
                  <Input type="number" value={String(d.alterId ?? 0)} onChange={(e) => set("alterId", Number(e.target.value))} />
                </div>
              </>
            )}

            {type === "vless" && (
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Flow</label>
                <Select value={String(d.flow || "none")} onValueChange={(v) => set("flow", v === "none" ? "" : v)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FLOWS.map((f) => (
                      <SelectItem key={f} value={f}>
                        {f === "none" ? "(none)" : f}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {type === "hysteria2" && (
              <>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">Obfs password</label>
                  <Input value={String(d.obfs_password ?? "")} onChange={(e) => set("obfs_password", e.target.value)} placeholder="optional salamander" />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">Up Mbps</label>
                  <Input type="number" value={String(d.up_mbps ?? "")} onChange={(e) => set("up_mbps", e.target.value)} />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">Down Mbps</label>
                  <Input type="number" value={String(d.down_mbps ?? "")} onChange={(e) => set("down_mbps", e.target.value)} />
                </div>
              </>
            )}

            {type === "tuic" && (
              <>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">Congestion</label>
                  <Select value={String(d.congestion ?? "bbr")} onValueChange={(v) => set("congestion", v)}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {CONGESTION.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">UDP relay</label>
                  <Select value={String(d.udp_relay_mode ?? "native")} onValueChange={(v) => set("udp_relay_mode", v)}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {UDP_MODES.map((m) => (
                        <SelectItem key={m} value={m}>
                          {m}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </>
            )}

            {isStream && (
              <>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">Transport</label>
                  <Select value={String(d.transport_type ?? "tcp")} onValueChange={(v) => set("transport_type", v)}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TRANSPORTS.map((t) => (
                        <SelectItem key={t} value={t}>
                          {t}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {(d.transport_type === "ws" || d.transport_type === "httpupgrade") && (
                  <>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-medium">Transport path</label>
                      <Input value={String(d.transport_path ?? "")} onChange={(e) => set("transport_path", e.target.value)} placeholder="/ws" />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-medium">Transport host</label>
                      <Input value={String(d.transport_host ?? "")} onChange={(e) => set("transport_host", e.target.value)} placeholder="optional" />
                    </div>
                  </>
                )}
                {d.transport_type === "grpc" && (
                  <div className="flex flex-col gap-1">
                    <label className="text-xs font-medium">gRPC service</label>
                    <Input value={String(d.transport_service ?? "")} onChange={(e) => set("transport_service", e.target.value)} />
                  </div>
                )}
              </>
            )}

            {hasTls && (
              <>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">SNI</label>
                  <Input value={String(d.sni ?? "")} onChange={(e) => set("sni", e.target.value)} placeholder="optional" />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">ALPN (comma-separated)</label>
                  <Input value={String(d.alpn_text ?? "")} onChange={(e) => set("alpn_text", e.target.value)} placeholder="h2, http/1.1" />
                </div>
              </>
            )}

            {isStream && (
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">uTLS fingerprint</label>
                <Select value={String(d.fingerprint || "none")} onValueChange={(v) => set("fingerprint", v === "none" ? "" : v)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FINGERPRINTS.map((f) => (
                      <SelectItem key={f} value={f}>
                        {f === "none" ? "(none)" : f}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="flex flex-col gap-1 sm:col-span-2">
              <label className="text-xs font-medium">Tags (comma-separated)</label>
              <Input value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="hk, fast, residential" />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-1">
            {hasTls && type !== "trojan" && type !== "hysteria2" && type !== "tuic" && (
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <Checkbox checked={Boolean(d.tls)} onCheckedChange={(v) => set("tls", v === true)} />
                <span>TLS</span>
              </label>
            )}
            {hasTls && (
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <Checkbox checked={Boolean(d.insecure)} onCheckedChange={(v) => set("insecure", v === true)} />
                <span>Skip cert verify</span>
              </label>
            )}
            {type === "ss" && (
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <Checkbox checked={d.udp !== false} onCheckedChange={(v) => set("udp", v === true)} />
                <span>UDP relay</span>
              </label>
            )}
            {type === "vless" && (
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <Checkbox checked={Boolean(d.reality_enabled)} onCheckedChange={(v) => set("reality_enabled", v === true)} />
                <span>REALITY</span>
              </label>
            )}
            {isEdit && (
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <Switch checked={enabled} onCheckedChange={setEnabled} />
                <span>Enabled</span>
              </label>
            )}
          </div>

          {type === "vless" && Boolean(d.reality_enabled) && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 rounded-md border p-3">
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">REALITY public key</label>
                <Input
                  value={String(d.reality_public_key ?? "")}
                  onChange={(e) => set("reality_public_key", e.target.value)}
                  className="font-mono"
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">REALITY short ID</label>
                <Input
                  value={String(d.reality_short_id ?? "")}
                  onChange={(e) => set("reality_short_id", e.target.value)}
                  className="font-mono"
                />
              </div>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy} onClick={submit}>
            {busy ? "Saving…" : isEdit ? "Save Changes" : "Add Node"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
