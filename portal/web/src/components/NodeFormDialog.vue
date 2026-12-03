<script setup lang="ts">
import Button from "primevue/button";
import Checkbox from "primevue/checkbox";
import Dialog from "primevue/dialog";
import InputText from "primevue/inputtext";
import Message from "primevue/message";
import Select from "primevue/select";
import SelectButton from "primevue/selectbutton";
import Textarea from "primevue/textarea";
import { computed, onMounted, reactive, ref } from "vue";
import { parsePasted } from "../../../../src/clash.js";
import { nodeSchema } from "../../../../src/schema.js";
import { nodesApi } from "../api.js";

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

const TYPES = [
  { value: "ss", label: "Shadowsocks" },
  { value: "trojan", label: "Trojan" },
  { value: "vless", label: "VLESS" },
  { value: "vmess", label: "VMess" },
  { value: "hysteria2", label: "Hysteria2" },
  { value: "tuic", label: "TUIC v5" },
];
const SS_METHODS = [
  "2022-blake3-aes-128-gcm",
  "2022-blake3-aes-256-gcm",
  "2022-blake3-chacha20-poly1305",
  "aes-128-gcm",
  "aes-256-gcm",
  "chacha20-ietf-poly1305",
];
const FINGERPRINTS = ["", "chrome", "firefox", "safari", "edge", "ios", "android", "random"];
const DEFAULT_PORT: Record<F["type"], string> = { ss: "8388", trojan: "443", vless: "443", vmess: "443", hysteria2: "443", tuic: "443" };

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const genUuid = () => crypto.randomUUID();

function emptyForm(): F {
  return {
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
}

function toNode(f: F): Record<string, unknown> {
  const tls = (on: boolean) =>
    on
      ? {
          sni: f.sni || undefined,
          insecure: f.insecure || undefined,
          alpn: f.alpn
            ? f.alpn
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined,
          fingerprint: f.fingerprint || undefined,
        }
      : undefined;
  const transport =
    f.transport === "ws"
      ? { type: "ws", path: f.wsPath || undefined, host: f.wsHost || undefined }
      : f.transport === "grpc"
        ? { type: "grpc", service_name: f.grpcService }
        : undefined;
  const udpSwitch = f.type === "ss" || f.type === "vmess" || f.type === "vless" || f.type === "trojan";
  const base = {
    name: f.name.trim(),
    server: f.server.trim(),
    port: Number(f.port || DEFAULT_PORT[f.type]),
    udp: udpSwitch && !f.udp ? false : undefined,
  };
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

function fromNode(n: Record<string, any>): F {
  const t = n.tls ?? {};
  return {
    ...emptyForm(),
    type: n.type,
    name: n.name ?? "",
    server: n.server ?? "",
    port: String(n.port ?? ""),
    udp: n.udp !== false,
    method: n.method ?? SS_METHODS[0]!,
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
    congestion: n.congestion_control ?? "",
  };
}

const props = defineProps<{
  id?: string;
}>();

const emit = defineEmits<{
  close: [];
  done: [msg: string];
}>();

const editing = computed(() => !!props.id);
const mode = ref<"form" | "import">("form");
const modeOptions = [
  { label: "Form", value: "form" },
  { label: "Import links / Clash / sing-box", value: "import" },
];
const f = reactive<F>(emptyForm());
const tagsText = ref("");
const enabled = ref(true);
const importText = ref("");
const importName = ref("");
const busy = ref(false);
const loading = ref(!!props.id);
const error = ref<string>();
const broken = ref(false);
const original = ref<Record<string, any>>();

const parsedTags = computed(() =>
  [
    ...new Set(
      tagsText.value
        .split(/[,\s]+/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean),
    ),
  ],
);

const ssMethodOptions = computed(() => {
  const base = SS_METHODS.map((m) => ({ label: m, value: m }));
  return base.some((o) => o.value === f.method) ? base : [{ label: `${f.method} (current)`, value: f.method }, ...base];
});

const fingerprintOptions = computed(() => {
  const base = FINGERPRINTS.map((x) => ({ label: x || "default", value: x }));
  return base.some((o) => o.value === f.fingerprint) ? base : [{ label: `${f.fingerprint} (current)`, value: f.fingerprint }, ...base];
});

const flowOptions = [
  { label: "none", value: "" },
  { label: "xtls-rprx-vision", value: "xtls-rprx-vision" },
];
const securityOptions = [
  { label: "None", value: "none" },
  { label: "TLS", value: "tls" },
  { label: "Reality", value: "reality" },
];
const cipherOptions = [
  { label: "auto", value: "auto" },
  { label: "aes-128-gcm", value: "aes-128-gcm" },
  { label: "chacha20-poly1305", value: "chacha20-poly1305" },
  { label: "none", value: "none" },
];
const transportOptions = [
  { label: "TCP", value: "tcp" },
  { label: "WebSocket", value: "ws" },
  { label: "gRPC", value: "grpc" },
];
const congestionOptions = [
  { label: "client default", value: "" },
  { label: "bbr", value: "bbr" },
  { label: "cubic", value: "cubic" },
  { label: "new_reno", value: "new_reno" },
];

const showTls = computed(
  () =>
    f.type === "trojan" ||
    f.type === "hysteria2" ||
    f.type === "tuic" ||
    (f.type === "vless" && f.security !== "none") ||
    (f.type === "vmess" && f.security === "tls"),
);

const showTransport = computed(() => f.type === "vless" || f.type === "vmess" || f.type === "trojan");
const keepHint = computed(() => (editing.value && !broken.value ? "empty = keep current" : undefined));

onMounted(() => {
  if (!props.id) return;
  nodesApi.get(props.id).then(
    (r) => {
      original.value = r.node as Record<string, any>;
      Object.assign(f, fromNode(r.node as Record<string, unknown>));
      tagsText.value = (r.tags ?? []).join(", ");
      enabled.value = r.enabled ?? true;
      loading.value = false;
    },
    (e) => {
      error.value = `The stored node cannot be read (${(e as Error).message}). Enter it again; saving replaces it.`;
      broken.value = true;
      loading.value = false;
    },
  );
});

const formIssues = computed(() => {
  if (mode.value !== "form" || loading.value) return [];
  const node = toNode(f) as Record<string, any>;
  if (editing.value && !broken.value && original.value) {
    if (node.type === original.value.type) {
      for (const k of ["password", "uuid"]) {
        if (k in node && !node[k] && k in original.value) node[k] = "kept";
      }
    }
    if (node.obfs && !node.obfs.password && original.value.obfs && node.type === original.value.type) {
      node.obfs = { ...node.obfs, password: "kept" };
    }
  }
  const r = nodeSchema.safeParse(node);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".") || "node"}: ${i.message}`);
});

const preview = computed(() =>
  mode.value === "import" && importText.value.trim() ? parsePasted(importText.value, importName.value.trim() || undefined) : undefined,
);

function onProtocolChange(nextType: F["type"]) {
  f.type = nextType;
  f.security = nextType === "vmess" ? "none" : "tls";
}

function genSsPassword() {
  f.password = f.method.startsWith("2022-") ? b64(rand(f.method.includes("128") ? 16 : 32)) : b64(rand(24));
}

async function submit() {
  busy.value = true;
  error.value = undefined;
  try {
    if (mode.value === "import") {
      const r = await nodesApi.import(importText.value, importName.value.trim() || undefined, parsedTags.value);
      emit(
        "done",
        `Added ${r.added.map((a) => a.name).join(", ")}${r.errors.length ? ` · skipped: ${r.errors.join("; ")}` : ""} (live)`,
      );
    } else if (editing.value) {
      const r = await nodesApi.update(props.id!, toNode(f), parsedTags.value, enabled.value);
      emit("done", `Updated ${r.node.name} (live)`);
    } else {
      const r = await nodesApi.add(toNode(f), parsedTags.value, enabled.value);
      emit("done", `Added ${r.added[0]!.name} (${r.added[0]!.type}, ${r.added[0]!.server}:${r.added[0]!.port}) (live)`);
    }
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog
    visible
    modal
    :header="editing ? `Edit ${f.name || id}` : 'Add node'"
    :style="{ width: 'min(760px, 95vw)' }"
    @update:visible="(v) => !v && emit('close')"
  >
    <form class="dlg-stack" @submit.prevent="submit">
      <SelectButton
        v-if="!editing"
        v-model="mode"
        :options="modeOptions"
        option-label="label"
        option-value="value"
        :allow-empty="false"
      />

      <p v-if="loading" class="hint">Loading…</p>

      <template v-else-if="mode === 'import'">
        <div class="field">
          <label>Share links (one per line), Clash YAML or sing-box JSON (one entry, a list, or a whole config)</label>
          <Textarea v-model="importText" rows="8" fluid class="mono-input" spellcheck="false" />
        </div>
        <div class="form-grid">
          <div class="field">
            <label>Name <span class="hint">(for a single link without #name)</span></label>
            <InputText v-model="importName" fluid />
          </div>
          <div class="field">
            <label>Tags <span class="hint">(comma separated, optional)</span></label>
            <InputText v-model="tagsText" placeholder="e.g. jp, home" fluid />
          </div>
        </div>
      </template>

      <div v-else class="form-grid">
        <div class="field">
          <label>Protocol</label>
          <Select
            :model-value="f.type"
            :options="TYPES"
            option-label="label"
            option-value="value"
            fluid
            @update:model-value="onProtocolChange"
          />
        </div>
        <div class="field">
          <label>Name</label>
          <InputText v-model="f.name" placeholder="e.g. HK-1" fluid />
        </div>
        <div class="field">
          <label>Server</label>
          <InputText v-model="f.server" placeholder="host or IP" fluid />
        </div>
        <div class="field">
          <label>Port</label>
          <InputText v-model="f.port" type="number" :placeholder="DEFAULT_PORT[f.type]" fluid />
        </div>
        <div class="field">
          <label>Tags <span class="hint">(comma separated, optional)</span></label>
          <InputText v-model="tagsText" placeholder="e.g. jp, home" fluid />
        </div>
        <div class="field check-field">
          <Checkbox v-model="enabled" input-id="nf-enabled" binary />
          <label for="nf-enabled">Enabled (included in subscriptions)</label>
        </div>

        <template v-if="f.type === 'ss'">
          <div class="field">
            <label>Method</label>
            <Select v-model="f.method" :options="ssMethodOptions" option-label="label" option-value="value" fluid />
          </div>
          <div class="field">
            <label>Password <span v-if="keepHint" class="hint">({{ keepHint }})</span></label>
            <div class="with-btn">
              <InputText v-model="f.password" type="password" autocomplete="new-password" fluid />
              <Button type="button" label="Generate" size="small" severity="secondary" outlined @click="genSsPassword" />
            </div>
          </div>
        </template>

        <div v-if="f.type === 'trojan' || f.type === 'hysteria2'" class="field">
          <label>Password <span v-if="keepHint" class="hint">({{ keepHint }})</span></label>
          <div class="with-btn">
            <InputText v-model="f.password" type="password" autocomplete="new-password" fluid />
            <Button type="button" label="Generate" size="small" severity="secondary" outlined @click="f.password = b64(rand(24))" />
          </div>
        </div>

        <div v-if="f.type === 'vless' || f.type === 'vmess' || f.type === 'tuic'" class="field">
          <label>UUID <span v-if="keepHint" class="hint">({{ keepHint }})</span></label>
          <div class="with-btn">
            <InputText v-model="f.uuid" type="password" autocomplete="new-password" fluid />
            <Button type="button" label="Generate" size="small" severity="secondary" outlined @click="f.uuid = genUuid()" />
          </div>
        </div>

        <div v-if="f.type === 'tuic'" class="field">
          <label>Password <span v-if="keepHint" class="hint">({{ keepHint }})</span></label>
          <div class="with-btn">
            <InputText v-model="f.password" type="password" autocomplete="new-password" fluid />
            <Button type="button" label="Generate" size="small" severity="secondary" outlined @click="f.password = b64(rand(24))" />
          </div>
        </div>

        <template v-if="f.type === 'vless'">
          <div class="field">
            <label>Flow</label>
            <Select v-model="f.flow" :options="flowOptions" option-label="label" option-value="value" fluid />
          </div>
          <div class="field">
            <label>Security</label>
            <Select v-model="f.security" :options="securityOptions" option-label="label" option-value="value" fluid />
          </div>
        </template>

        <template v-if="f.type === 'vmess'">
          <div class="field">
            <label>Cipher</label>
            <Select v-model="f.vmessCipher" :options="cipherOptions" option-label="label" option-value="value" fluid />
          </div>
          <div class="field check-field">
            <Checkbox
              :model-value="f.security === 'tls'"
              input-id="nf-vmess-tls"
              binary
              @update:model-value="(on) => (f.security = on ? 'tls' : 'none')"
            />
            <label for="nf-vmess-tls">TLS</label>
          </div>
        </template>

        <div v-if="f.type === 'tuic'" class="field">
          <label>Congestion control</label>
          <Select v-model="f.congestion" :options="congestionOptions" option-label="label" option-value="value" fluid />
        </div>

        <template v-if="showTls">
          <div class="field">
            <label>SNI <span class="hint">(empty = server)</span></label>
            <InputText v-model="f.sni" :placeholder="f.server || 'server name'" fluid />
          </div>
          <div class="field">
            <label>ALPN <span class="hint">(comma separated, optional)</span></label>
            <InputText
              v-model="f.alpn"
              :placeholder="f.type === 'tuic' || f.type === 'hysteria2' ? 'h3' : 'h2,http/1.1'"
              fluid
            />
          </div>
          <div class="field">
            <label>TLS fingerprint</label>
            <Select v-model="f.fingerprint" :options="fingerprintOptions" option-label="label" option-value="value" fluid />
          </div>
          <div class="field check-field">
            <Checkbox v-model="f.insecure" input-id="nf-insecure" binary />
            <label for="nf-insecure">Skip certificate verification (insecure)</label>
          </div>
        </template>

        <template v-if="f.type === 'vless' && f.security === 'reality'">
          <div class="field">
            <label>Reality public key</label>
            <InputText v-model="f.publicKey" fluid />
          </div>
          <div class="field">
            <label>Reality short id <span class="hint">(optional)</span></label>
            <InputText v-model="f.shortId" fluid />
          </div>
        </template>

        <template v-if="showTransport">
          <div class="field">
            <label>Transport</label>
            <Select v-model="f.transport" :options="transportOptions" option-label="label" option-value="value" fluid />
          </div>
          <template v-if="f.transport === 'ws'">
            <div class="field">
              <label>WS path</label>
              <InputText v-model="f.wsPath" placeholder="/" fluid />
            </div>
            <div class="field">
              <label>WS host header <span class="hint">(optional)</span></label>
              <InputText v-model="f.wsHost" fluid />
            </div>
          </template>
          <div v-if="f.transport === 'grpc'" class="field">
            <label>gRPC service name</label>
            <InputText v-model="f.grpcService" fluid />
          </div>
        </template>

        <template v-if="f.type === 'hysteria2'">
          <div class="field check-field">
            <Checkbox v-model="f.obfs" input-id="nf-obfs" binary />
            <label for="nf-obfs">Obfuscation (salamander)</label>
          </div>
          <div v-if="f.obfs" class="field">
            <label>Obfuscation password <span v-if="keepHint" class="hint">({{ keepHint }})</span></label>
            <div class="with-btn">
              <InputText v-model="f.obfsPassword" type="password" autocomplete="new-password" fluid />
              <Button type="button" label="Generate" size="small" severity="secondary" outlined @click="f.obfsPassword = b64(rand(16))" />
            </div>
          </div>
          <div class="field">
            <label>Up (Mbps) <span class="hint">(optional)</span></label>
            <InputText v-model="f.up" type="number" fluid />
          </div>
          <div class="field">
            <label>Down (Mbps) <span class="hint">(optional)</span></label>
            <InputText v-model="f.down" type="number" fluid />
          </div>
        </template>

        <div
          v-if="f.type === 'ss' || f.type === 'vmess' || f.type === 'vless' || f.type === 'trojan'"
          class="field check-field"
        >
          <Checkbox v-model="f.udp" input-id="nf-udp" binary />
          <label for="nf-udp">UDP relay</label>
        </div>
      </div>

      <ul v-if="mode === 'form' && formIssues.length > 0 && (editing || f.name || f.server)" class="issues">
        <li v-for="m in formIssues" :key="m">{{ m }}</li>
      </ul>

      <div v-if="preview" class="preview">
        <p v-if="preview.nodes.length > 0" class="hint">
          Will add {{ preview.nodes.length }}:
          {{ preview.nodes.map((p) => `${p.node.name} (${p.node.type}, ${p.node.server}:${p.node.port})`).join(" · ") }}
        </p>
        <ul v-if="preview.errors.length > 0" class="issues">
          <li v-for="m in preview.errors" :key="m">{{ m }}</li>
        </ul>
      </div>

      <Message v-if="error" severity="error" :closable="false">{{ error }}</Message>

      <p class="hint">
        Stored encrypted (AES-256-GCM) in D1; passwords and UUIDs are never shown again. Subscriptions update immediately.
      </p>

      <div class="dlg-actions">
        <Button type="button" label="Cancel" severity="secondary" text @click="emit('close')" />
        <Button
          type="submit"
          :label="busy ? 'Saving…' : editing ? 'Save' : 'Add'"
          icon="pi pi-check"
          :loading="busy"
          :disabled="loading || (mode === 'import' ? !preview?.nodes.length : formIssues.length > 0)"
        />
      </div>
    </form>
  </Dialog>
</template>
