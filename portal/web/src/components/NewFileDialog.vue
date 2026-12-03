<script setup lang="ts">
import Button from "primevue/button";
import Dialog from "primevue/dialog";
import InputText from "primevue/inputtext";
import Message from "primevue/message";
import Select from "primevue/select";
import SelectButton from "primevue/selectbutton";
import { computed, ref } from "vue";
import { api, type StoredFile } from "../api.js";

export type FilePresetId = "rule-local" | "rule-remote" | "routing" | "custom";

interface FilePreset {
  id: FilePresetId;
  label: string;
  title: string;
  desc: string;
  dir?: string;
  ext?: string;
  placeholder: string;
  template: string;
}

const RULE_LOCAL_TEMPLATE = `# Local rule list: referenced by name in rules/*.yaml (e.g. rule_set: [my-list]).
# Supports structured YAML below, or paste Clash (payload: / DOMAIN-SUFFIX,...) directly.
type: local
domain_suffix:
  - example.com
# domain: [api.example.com]
# domain_keyword: [example]
# domain_regex: ["^ads\\\\."]
# ip_cidr: [203.0.113.0/24]
# process_name: [curl]
`;

const RULE_LOCAL_JSON_TEMPLATE = `{
  "version": 3,
  "rules": [
    {
      "domain_suffix": [
        "example.com"
      ]
    }
  ]
}
`;

const RULE_REMOTE_TEMPLATE = `# Remote rule set: provide mihomo, singbox, or both.
# Single-source text/yaml Clash or .json sing-box URLs are auto-converted for the other client.
type: remote
behavior: domain # domain | ipcidr | classical
mihomo: https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/proxy.txt
# singbox: https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs
`;

const ROUTING_TEMPLATE = `groups:
  - name: Proxy
    type: select
    members: [Auto, DIRECT]
    include: ".*"

  - name: Auto
    type: url-test
    include: ".*"
    interval: 300

rules:
  - { rule_set: [private], target: DIRECT }
  - { rule_set: [ads], target: REJECT }
  - { rule_set: [geosite-cn], target: DIRECT }
  - { rule_set: [geoip-cn], target: DIRECT }

final: Proxy
`;

const props = defineProps<{
  space: string;
  initialDir?: string;
  lockedPreset?: FilePresetId;
  existing: Map<string, StoredFile>;
}>();

const emit = defineEmits<{
  close: [];
  created: [path: string, version: number];
}>();

const presets = computed<FilePreset[]>(() => {
  if (props.space === "proxy") {
    return [
      {
        id: "rule-local",
        label: "rule-local",
        title: "New local rule list",
        desc: "YAML / Clash rules (.yaml) or sing-box source (.json) → rule-sets/<name>.{yaml,json}",
        dir: "rule-sets/",
        ext: ".yaml",
        placeholder: "my-work",
        template: RULE_LOCAL_TEMPLATE,
      },
      {
        id: "rule-remote",
        label: "rule-remote",
        title: "New remote rule set",
        desc: "Upstream Clash and/or sing-box URL (auto-converted when single-source) → rule-sets/<name>.yaml",
        dir: "rule-sets/",
        ext: ".yaml",
        placeholder: "proxy",
        template: RULE_REMOTE_TEMPLATE,
      },
      {
        id: "routing",
        label: "routing",
        title: "New routing profile",
        desc: "Proxy groups, rules and final action → rules/<name>.yaml",
        dir: "rules/",
        ext: ".yaml",
        placeholder: "global",
        template: ROUTING_TEMPLATE,
      },
      {
        id: "custom",
        label: "custom",
        title: "New template or config file",
        desc: "Base client template or custom file (e.g. base/custom.yaml)",
        placeholder: "base/custom.yaml",
        template: "",
      },
    ];
  }
  return [
    {
      id: "custom",
      label: "custom",
      title: `New file in ${props.space}`,
      desc: "Relative file path in this space",
      placeholder: "dot_zshrc",
      template: "",
    },
  ];
});

function defaultPreset(): FilePresetId {
  if (props.lockedPreset) return props.lockedPreset;
  if (props.space === "proxy") {
    if (props.initialDir === "rule-sets/") return "rule-local";
    if (props.initialDir === "rules/") return "routing";
    if (props.initialDir) return "custom";
    return "rule-local";
  }
  return "custom";
}

const presetId = ref<FilePresetId>(defaultPreset());
const preset = computed(() => presets.value.find((p) => p.id === presetId.value) ?? presets.value[0]!);
const name = ref(preset.value.id === "custom" && props.initialDir ? props.initialDir : "");
const localExt = ref<".yaml" | ".json">(".yaml");
const copyFrom = ref("");
const busy = ref(false);
const error = ref<string>();

const formatOptions = [
  { label: "YAML / Clash (.yaml)", value: ".yaml" },
  { label: "sing-box source (.json)", value: ".json" },
];

const routingOptions = computed(() => [
  { label: "Default template", value: "" },
  ...[...props.existing.keys()]
    .filter((p) => p.startsWith("rules/") && p.endsWith(".yaml"))
    .sort()
    .map((p) => ({ label: `Copy of ${p}`, value: p })),
]);

const fullPath = computed(() => {
  const raw = name.value.trim().replace(/^\/+/, "");
  if (!raw || raw.endsWith("/")) return "";
  const p = preset.value;
  if (!p.dir) return raw;
  const effectiveExt = p.id === "rule-local" ? localExt.value : p.ext;
  const base0 = raw.startsWith(p.dir) ? raw.slice(p.dir.length) : raw;
  const stripped =
    p.id === "rule-local"
      ? base0.replace(/\.(yaml|json)$/, "")
      : effectiveExt && base0.endsWith(effectiveExt)
        ? base0.slice(0, -effectiveExt.length)
        : base0;
  return stripped ? `${p.dir}${stripped}${effectiveExt ?? ""}` : "";
});

function onNameUpdate(val: string | undefined) {
  const v = val ?? "";
  name.value = v;
  if (preset.value.id === "rule-local") {
    const trimmed = v.trim();
    if (trimmed.endsWith(".json")) localExt.value = ".json";
    else if (trimmed.endsWith(".yaml")) localExt.value = ".yaml";
  }
}

function pickPreset(id: FilePresetId) {
  presetId.value = id;
  error.value = undefined;
  if (id === "custom" && props.initialDir && !name.value) name.value = props.initialDir;
  if (id !== "custom" && name.value === props.initialDir) name.value = "";
}

async function submit() {
  const target = fullPath.value;
  if (!target) {
    error.value = "Enter a file name";
    return;
  }
  if (props.existing.has(target)) {
    error.value = `${target} already exists`;
    return;
  }
  if (preset.value.dir === "rule-sets/") {
    const alt = target.endsWith(".json") ? target.replace(/\.json$/, ".yaml") : target.replace(/\.yaml$/, ".json");
    if (props.existing.has(alt)) {
      error.value = `Rule set already exists as ${alt}`;
      return;
    }
  }
  const content =
    preset.value.id === "routing" && copyFrom.value && props.existing.has(copyFrom.value)
      ? props.existing.get(copyFrom.value)!.content
      : preset.value.id === "rule-local" && localExt.value === ".json"
        ? RULE_LOCAL_JSON_TEMPLATE
        : preset.value.template;
  busy.value = true;
  error.value = undefined;
  try {
    const r = await api.save(props.space, target, content, 0);
    emit("created", target, r.version);
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog
    visible
    modal
    :header="lockedPreset || presets.length === 1 ? preset.title : `New file in ${space}`"
    :style="{ width: 'min(520px, 94vw)' }"
    @update:visible="(v) => !v && emit('close')"
  >
    <form class="dlg-stack" @submit.prevent="submit">
      <p v-if="lockedPreset || presets.length === 1" class="hint">{{ preset.desc }}</p>

      <div v-if="!lockedPreset && presets.length > 1" class="field">
        <label>Type</label>
        <SelectButton
          :model-value="presetId"
          :options="presets"
          option-label="label"
          option-value="id"
          :allow-empty="false"
          @update:model-value="(v) => v && pickPreset(v)"
        />
        <small class="hint">{{ preset.desc }}</small>
      </div>

      <div class="field">
        <label :for="'nf-name'">{{ preset.dir ? "Name" : "Path" }}</label>
        <InputText
          id="nf-name"
          :model-value="name"
          :placeholder="preset.placeholder"
          autofocus
          fluid
          @update:model-value="onNameUpdate"
        />
      </div>

      <div v-if="preset.id === 'rule-local'" class="field">
        <label>Format</label>
        <Select
          v-model="localExt"
          :options="formatOptions"
          option-label="label"
          option-value="value"
          fluid
        />
      </div>

      <div v-if="preset.id === 'routing' && routingOptions.length > 1" class="field">
        <label>Start from</label>
        <Select
          v-model="copyFrom"
          :options="routingOptions"
          option-label="label"
          option-value="value"
          fluid
        />
      </div>

      <p v-if="fullPath" class="hint">
        Path: <code>{{ fullPath }}</code>
      </p>

      <Message v-if="error" severity="error" :closable="false">{{ error }}</Message>

      <div class="dlg-actions">
        <Button type="button" label="Cancel" severity="secondary" text @click="emit('close')" />
        <Button type="submit" :label="busy ? 'Creating…' : 'Create'" icon="pi pi-plus" :loading="busy" :disabled="!fullPath" />
      </div>
    </form>
  </Dialog>
</template>
