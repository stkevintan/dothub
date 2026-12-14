import { useState } from "react";
import { nodesApi } from "../api.js";
import {
  DEFAULT_PORT,
  FINGERPRINTS,
  NODE_PROTOCOLS,
  SS_METHODS,
  TUIC_CONGESTIONS,
  VLESS_FLOWS,
  VMESS_CIPHERS,
  emptyNodeForm,
  fromNode,
  toNode,
  type NodeFormState,
  type NodeProtocol,
  type NodeSecurity,
  type NodeTransport,
} from "../node-form.js";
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

export interface NodeFormDialogProps {
  edit?: NodeEditPayload;
  onClose: () => void;
  onSaved: (msg: string) => void;
}

const TRANSPORTS: NodeTransport[] = ["tcp", "ws", "grpc"];

export function NodeFormDialog({ edit, onClose, onSaved }: NodeFormDialogProps) {
  const isEdit = !!edit;
  const [f, setF] = useState<NodeFormState>(() => (edit ? fromNode(edit.node) : emptyNodeForm("vless")));
  const [tagsText, setTagsText] = useState(() => (edit ? edit.tags.join(", ") : ""));
  const [enabled, setEnabled] = useState(() => (edit ? edit.enabled : true));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const set = <K extends keyof NodeFormState>(k: K, v: NodeFormState[K]) =>
    setF((prev) => ({ ...prev, [k]: v }));

  const isStream = f.type === "vless" || f.type === "vmess" || f.type === "trojan";
  const tlsAlwaysOn = f.type === "trojan" || f.type === "hysteria2" || f.type === "tuic" || f.type === "anytls";
  const showTlsFields =
    tlsAlwaysOn ||
    (f.type === "vless" && f.security !== "none") ||
    (f.type === "vmess" && f.security === "tls");
  const showUdp =
    f.type === "ss" || f.type === "vmess" || f.type === "vless" || f.type === "trojan" || f.type === "anytls";

  const ssMethods = SS_METHODS.includes(f.method) ? SS_METHODS : [f.method, ...SS_METHODS];
  const fingerprints = FINGERPRINTS.includes(f.fingerprint) ? FINGERPRINTS : [f.fingerprint, ...FINGERPRINTS];

  function changeProtocol(nextType: NodeProtocol) {
    setF((prev) => ({
      ...emptyNodeForm(nextType),
      name: prev.name,
      server: prev.server,
      port: prev.port === DEFAULT_PORT[prev.type] ? DEFAULT_PORT[nextType] : prev.port,
    }));
  }

  async function submit() {
    setBusy(true);
    setError(undefined);
    const node = toNode(f);
    const tags = [
      ...new Set(
        tagsText
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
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
          <DialogTitle>{isEdit ? `Edit ${f.name}` : "New Proxy Node"}</DialogTitle>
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
                value={f.type}
                onValueChange={(v) => changeProtocol(v as NodeProtocol)}
                disabled={isEdit}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {NODE_PROTOCOLS.map((p) => (
                    <SelectItem key={p.value} value={p.value}>
                      {p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">Name</label>
              <Input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="hk-01" />
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">Server</label>
              <Input value={f.server} onChange={(e) => set("server", e.target.value)} placeholder="example.com" />
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">Port</label>
              <Input
                type="number"
                value={f.port}
                onChange={(e) => set("port", e.target.value)}
                min={1}
                max={65535}
              />
            </div>

            {(f.type === "vless" || f.type === "vmess" || f.type === "tuic") && (
              <div className="flex flex-col gap-1 sm:col-span-2">
                <label className="text-xs font-medium">
                  UUID {isEdit && <span className="text-muted-foreground">(leave blank to keep existing)</span>}
                </label>
                <Input
                  value={f.uuid}
                  onChange={(e) => set("uuid", e.target.value)}
                  placeholder={isEdit ? "••••••••" : "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"}
                />
              </div>
            )}

            {(f.type === "trojan" || f.type === "ss" || f.type === "hysteria2" || f.type === "tuic" || f.type === "anytls") && (
              <div className="flex flex-col gap-1 sm:col-span-2">
                <label className="text-xs font-medium">
                  Password {isEdit && <span className="text-muted-foreground">(leave blank to keep existing)</span>}
                </label>
                <Input
                  type="password"
                  value={f.password}
                  onChange={(e) => set("password", e.target.value)}
                  placeholder={isEdit ? "••••••••" : ""}
                />
              </div>
            )}

            {f.type === "ss" && (
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Method</label>
                <Select value={f.method} onValueChange={(v) => set("method", v)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ssMethods.map((m) => (
                      <SelectItem key={m} value={m}>
                        {m}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {f.type === "vmess" && (
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Cipher</label>
                <Select value={f.vmessCipher} onValueChange={(v) => set("vmessCipher", v)}>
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
            )}

            {f.type === "vless" && (
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Flow</label>
                <Select value={f.flow || "none"} onValueChange={(v) => set("flow", v === "none" ? "" : v)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {VLESS_FLOWS.map((fl) => (
                      <SelectItem key={fl || "none"} value={fl || "none"}>
                        {fl || "none"}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {(f.type === "vless" || f.type === "vmess") && (
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Security</label>
                <Select value={f.security} onValueChange={(v) => set("security", v as NodeSecurity)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">None</SelectItem>
                    <SelectItem value="tls">TLS</SelectItem>
                    {f.type === "vless" && <SelectItem value="reality">REALITY</SelectItem>}
                  </SelectContent>
                </Select>
              </div>
            )}

            {f.type === "vless" && f.security === "reality" && (
              <>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">REALITY Public Key</label>
                  <Input
                    value={f.publicKey}
                    onChange={(e) => set("publicKey", e.target.value)}
                    placeholder="base64 public key"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">REALITY Short ID</label>
                  <Input
                    value={f.shortId}
                    onChange={(e) => set("shortId", e.target.value)}
                    placeholder="optional hex"
                  />
                </div>
              </>
            )}

            {f.type === "hysteria2" && (
              <>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">Up (Mbps)</label>
                  <Input
                    type="number"
                    value={f.up}
                    onChange={(e) => set("up", e.target.value)}
                    placeholder="optional"
                    min={1}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">Down (Mbps)</label>
                  <Input
                    type="number"
                    value={f.down}
                    onChange={(e) => set("down", e.target.value)}
                    placeholder="optional"
                    min={1}
                  />
                </div>
                <div className="flex items-center gap-2 sm:col-span-2">
                  <Checkbox id="hy2-obfs" checked={f.obfs} onCheckedChange={(c) => set("obfs", Boolean(c))} />
                  <label htmlFor="hy2-obfs" className="text-xs font-medium cursor-pointer">
                    Salamander obfuscation
                  </label>
                </div>
                {f.obfs && (
                  <div className="flex flex-col gap-1 sm:col-span-2">
                    <label className="text-xs font-medium">
                      Obfs password{" "}
                      {isEdit && <span className="text-muted-foreground">(leave blank to keep existing)</span>}
                    </label>
                    <Input
                      type="password"
                      value={f.obfsPassword}
                      onChange={(e) => set("obfsPassword", e.target.value)}
                      placeholder={isEdit ? "••••••••" : ""}
                    />
                  </div>
                )}
              </>
            )}

            {f.type === "tuic" && (
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">Congestion control</label>
                <Select value={f.congestion} onValueChange={(v) => set("congestion", v)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {TUIC_CONGESTIONS.map((c) => (
                      <SelectItem key={c} value={c}>
                        {c}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {isStream && (
              <>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">Transport</label>
                  <Select value={f.transport} onValueChange={(v) => set("transport", v as NodeTransport)}>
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
                {f.transport === "ws" && (
                  <>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-medium">WebSocket path</label>
                      <Input value={f.wsPath} onChange={(e) => set("wsPath", e.target.value)} placeholder="/ws" />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-medium">WebSocket host</label>
                      <Input value={f.wsHost} onChange={(e) => set("wsHost", e.target.value)} placeholder="optional" />
                    </div>
                  </>
                )}
                {f.transport === "grpc" && (
                  <div className="flex flex-col gap-1">
                    <label className="text-xs font-medium">gRPC service name</label>
                    <Input
                      value={f.grpcService}
                      onChange={(e) => set("grpcService", e.target.value)}
                      placeholder="grpc"
                    />
                  </div>
                )}
              </>
            )}

            {showTlsFields && (
              <>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">SNI</label>
                  <Input value={f.sni} onChange={(e) => set("sni", e.target.value)} placeholder="optional" />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">ALPN (comma-separated)</label>
                  <Input value={f.alpn} onChange={(e) => set("alpn", e.target.value)} placeholder="h2, http/1.1" />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-medium">uTLS fingerprint</label>
                  <Select
                    value={f.fingerprint || "none"}
                    onValueChange={(v) => set("fingerprint", v === "none" ? "" : v)}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {fingerprints.map((fp) => (
                        <SelectItem key={fp || "none"} value={fp || "none"}>
                          {fp || "default"}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </>
            )}

            <div className="flex flex-wrap items-center gap-4 pt-1 sm:col-span-2">
              {showTlsFields && (
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <Checkbox checked={f.insecure} onCheckedChange={(c) => set("insecure", Boolean(c))} />
                  Skip cert verify
                </label>
              )}
              {showUdp && (
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <Checkbox checked={f.udp} onCheckedChange={(c) => set("udp", Boolean(c))} />
                  UDP
                </label>
              )}
            </div>

            <div className="flex flex-col gap-1 sm:col-span-2">
              <label className="text-xs font-medium">Tags (comma-separated)</label>
              <Input
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder="hk, residential, fast"
              />
            </div>

            <div className="flex items-center gap-2 sm:col-span-2">
              <Switch id="node-enabled" checked={enabled} onCheckedChange={setEnabled} />
              <label htmlFor="node-enabled" className="text-xs font-medium cursor-pointer">
                Enabled
              </label>
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy || !f.name.trim() || !f.server.trim()} onClick={submit}>
            {busy ? "Saving…" : isEdit ? "Save Changes" : "Add Node"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
