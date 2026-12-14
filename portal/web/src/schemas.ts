/**
 * Built-in JSON & YAML Schemas for Monaco Editor (proxy configs + common dotfiles).
 * Self-contained with zero external network fetches so completions, hover docs, and
 * diagnostics work instantaneously offline and behind restrictive networks.
 */
import type { JSONSchema } from "monaco-yaml";
import { isTemplatePath, normalizeSchemaPath } from "./languages.js";

export interface SchemaEntry {
  uri: string;
  title: string;
  fileMatch: string[];
  schema: JSONSchema;
}

const DOMAIN_LIST: JSONSchema = {
  type: "array",
  items: { type: "string", minLength: 1 },
};

const RULE_SET_REMOTE_PROPS: Record<string, JSONSchema> = {
  behavior: {
    type: "string",
    enum: ["domain", "ipcidr", "classical"],
    description: "Mihomo rule-provider behavior (required when mihomo URL is set).",
  },
  format: {
    type: "string",
    enum: ["mrs", "yaml", "text"],
    description: "Optional mihomo rule-provider format override (auto-inferred from URL when omitted).",
  },
  mihomo: {
    type: "string",
    format: "uri",
    pattern: "^https://",
    description: "Public HTTPS URL for mihomo rule-provider (.mrs / .yaml / .txt / .list).",
  },
  singbox: {
    type: "string",
    format: "uri",
    pattern: "^https://",
    description: "Public HTTPS URL for sing-box remote rule-set (.srs / .json).",
  },
};

const LOCAL_RULE_PROPS: Record<string, JSONSchema> = {
  domain: { ...DOMAIN_LIST, description: "Exact domain matches (e.g. example.com)." },
  domain_suffix: { ...DOMAIN_LIST, description: "Domain suffix matches (e.g. github.com or .github.com)." },
  domain_keyword: { ...DOMAIN_LIST, description: "Domain substring matches (e.g. google)." },
  domain_regex: { ...DOMAIN_LIST, description: "Regular expressions matched against domains." },
  ip_cidr: { ...DOMAIN_LIST, description: "IPv4/IPv6 CIDR ranges (e.g. 203.0.113.0/24)." },
  process_name: { ...DOMAIN_LIST, description: "Exact process names (e.g. curl, ssh)." },
};

const LOCAL_RULE_SET_BRANCH: JSONSchema = {
  title: "Local rule set",
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "local", description: "Local rule list served by the Worker." },
    ...LOCAL_RULE_PROPS,
  },
};

const REMOTE_RULE_SET_BRANCH: JSONSchema = {
  title: "Remote rule set",
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "remote", description: "Remote upstream rule set." },
    ...RULE_SET_REMOTE_PROPS,
  },
  anyOf: [{ required: ["mihomo"] }, { required: ["singbox"] }],
};

const CLASH_PAYLOAD_BRANCH: JSONSchema = {
  title: "Clash payload rule set",
  type: "object",
  additionalProperties: false,
  required: ["payload"],
  properties: {
    type: { const: "local", description: "Optional explicit local marker." },
    behavior: {
      type: "string",
      enum: ["domain", "ipcidr", "classical"],
      description: "Optional Clash rule-provider behavior hint for payload entries.",
    },
    payload: {
      type: "array",
      minItems: 1,
      items: { type: "string" },
      description: "Clash rule-provider payload entries (e.g. '+.example.com' or 'DOMAIN-SUFFIX,example.com').",
    },
  },
};

const SINGBOX_RULES_BRANCH: JSONSchema = {
  title: "sing-box source rule-set",
  type: "object",
  additionalProperties: false,
  required: ["rules"],
  properties: {
    type: { const: "local", description: "Optional explicit local marker." },
    version: { type: "integer", enum: [1, 2, 3], default: 3, description: "sing-box rule-set format version." },
    rules: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: true,
        properties: {
          ...LOCAL_RULE_PROPS,
          invert: { type: "boolean" },
          type: { type: "string", enum: ["logical"] },
          mode: { type: "string", enum: ["and", "or"] },
        },
      },
    },
  },
};

const PLAIN_TEXT_CLASH_BRANCH: JSONSchema = {
  title: "Plain-text Clash rules",
  type: "string",
  description: "Newline-separated Clash rule lines (e.g. 'DOMAIN-SUFFIX,example.com' or '+.example.com').",
};

const PRETTIER_SCHEMA: JSONSchema = {
  title: "Prettier Configuration",
  type: "object",
  additionalProperties: true,
  properties: {
    printWidth: { type: "integer", default: 80, description: "Line length that the printer will wrap on." },
    tabWidth: { type: "integer", default: 2, description: "Number of spaces per indentation level." },
    useTabs: { type: "boolean", default: false, description: "Indent lines with tabs instead of spaces." },
    semi: { type: "boolean", default: true, description: "Print semicolons at the ends of statements." },
    singleQuote: { type: "boolean", default: false, description: "Use single quotes instead of double quotes." },
    quoteProps: { type: "string", enum: ["as-needed", "consistent", "preserve"], default: "as-needed" },
    jsxSingleQuote: { type: "boolean", default: false },
    trailingComma: { type: "string", enum: ["all", "es5", "none"], default: "all" },
    bracketSpacing: { type: "boolean", default: true, description: "Print spaces between brackets in object literals." },
    bracketSameLine: { type: "boolean", default: false },
    arrowParens: { type: "string", enum: ["always", "avoid"], default: "always" },
    proseWrap: { type: "string", enum: ["always", "never", "preserve"], default: "preserve" },
    htmlWhitespaceSensitivity: { type: "string", enum: ["css", "strict", "ignore"], default: "css" },
    endOfLine: { type: "string", enum: ["lf", "crlf", "cr", "auto"], default: "lf" },
    singleAttributePerLine: { type: "boolean", default: false },
    plugins: { type: "array", items: { type: "string" } },
    overrides: {
      type: "array",
      items: {
        type: "object",
        required: ["files"],
        properties: {
          files: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
          excludeFiles: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
          options: { type: "object", additionalProperties: true },
        },
      },
    },
  },
};

export const YAML_SCHEMAS: SchemaEntry[] = [
  {
    uri: "https://sub-worker.local/schemas/rules-profile.json",
    title: "Proxy Routing Profile",
    fileMatch: ["**/rules/*.yaml", "**/rules/**/*.yaml", "**/rules/*.yml", "**/rules/**/*.yml"],
    schema: {
      title: "Proxy Routing Profile",
      description: "sub-worker routing profile defining proxy groups, rule sets, rules, and final fallback.",
      type: "object",
      additionalProperties: false,
      required: ["groups", "final"],
      properties: {
        groups: {
          type: "array",
          minItems: 1,
          description: "Proxy groups rendered to both mihomo and sing-box.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "type"],
            properties: {
              name: { type: "string", minLength: 1, description: "Unique group name." },
              type: {
                type: "string",
                enum: ["select", "url-test", "fallback"],
                description: "Group selection strategy.",
              },
              members: {
                type: "array",
                items: { type: "string" },
                description: "Explicit node names, group names, DIRECT, or REJECT.",
              },
              include: { type: "string", description: "Regex matching node names to append to members." },
              exclude: { type: "string", description: "Regex excluding nodes matched by include." },
              providers: {
                type: "array",
                items: { type: "string" },
                description: "Upstream subscription provider names (mihomo only).",
              },
              url: { type: "string", format: "uri", description: "Health check URL for url-test / fallback groups." },
              interval: { type: "integer", minimum: 1, description: "Health check interval in seconds." },
            },
          },
        },
        chains: {
          type: "array",
          description: "Optional chained/nested proxy definitions (Mihomo dialer-proxy / sing-box detour).",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "node", "via"],
            properties: {
              name: { type: "string", minLength: 1, description: "Derived chained proxy name usable as a rule target or group member." },
              node: { type: "string", minLength: 1, description: "Base proxy node name to clone." },
              via: { type: "string", minLength: 1, description: "Upstream dialer proxy node, chain, or group name." },
            },
          },
        },
        rule_sets: {
          type: "object",
          description: "Optional inline rule-set declarations (shared rule-sets/*.yaml files can be referenced directly by name).",
          additionalProperties: {
            oneOf: [
              {
                type: "object",
                additionalProperties: false,
                required: ["behavior", "mihomo", "singbox"],
                properties: RULE_SET_REMOTE_PROPS,
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["list"],
                properties: {
                  list: {
                    type: "string",
                    pattern: '^[^\\x00-\\x1f/\\\\,<>:"|?*]{1,64}(\\/[^\\x00-\\x1f/\\\\,<>:"|?*]{1,64}){0,5}$',
                    description: "Name of a rule-sets/<name>.yaml or lists/<name>.yaml file.",
                  },
                },
              },
            ],
          },
        },
        rules: {
          type: "array",
          description: "Ordered routing rules. Each rule must specify exactly one matcher and a target.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["target"],
            properties: {
              domain: { ...DOMAIN_LIST, description: "Exact domains to match." },
              domain_suffix: { ...DOMAIN_LIST, description: "Domain suffixes to match." },
              domain_keyword: { ...DOMAIN_LIST, description: "Domain keywords to match." },
              ip_cidr: { ...DOMAIN_LIST, description: "IPv4/IPv6 CIDRs to match." },
              ip_is_private: {
                type: "boolean",
                description: "Match private, LAN, and loopback IP ranges (RFC 1918, CGNAT, ULA, link-local).",
              },
              rule_set: { ...DOMAIN_LIST, description: "Rule-set names from rule-sets/ or inline rule_sets." },
              target: { type: "string", minLength: 1, description: "Target group, node name, DIRECT, or REJECT." },
            },
          },
        },
        final: {
          type: "string",
          minLength: 1,
          description: "Fallback target when no rule matches (e.g. Proxy, DIRECT, REJECT).",
        },
        default_proxy: {
          type: "string",
          minLength: 1,
          description:
            "Optional default proxy group for sing-box remote DNS detour, clash_mode Global, and remote rule-set downloads.",
        },
      },
    },
  },
  {
    uri: "https://sub-worker.local/schemas/rule-set-yaml.json",
    title: "Proxy Rule Set (YAML)",
    fileMatch: ["**/rule-sets/*.yaml", "**/rule-sets/**/*.yaml", "**/rule-sets/*.yml", "**/rule-sets/**/*.yml"],
    schema: {
      title: "Proxy Rule Set (YAML)",
      description: "Local rule list, remote rule-set URLs, Clash payload, sing-box source rules, or plain-text Clash lines.",
      oneOf: [
        LOCAL_RULE_SET_BRANCH,
        REMOTE_RULE_SET_BRANCH,
        CLASH_PAYLOAD_BRANCH,
        SINGBOX_RULES_BRANCH,
        PLAIN_TEXT_CLASH_BRANCH,
      ],
    },
  },
  {
    uri: "https://sub-worker.local/schemas/legacy-list.json",
    title: "Legacy Local Rule List",
    fileMatch: ["**/lists/*.yaml", "**/lists/**/*.yaml", "**/lists/*.yml", "**/lists/**/*.yml"],
    schema: {
      title: "Legacy Local Rule List",
      description: "Local rule list (structured fields, Clash payload, sing-box rules, or plain-text Clash lines).",
      oneOf: [
        LOCAL_RULE_SET_BRANCH,
        CLASH_PAYLOAD_BRANCH,
        SINGBOX_RULES_BRANCH,
        PLAIN_TEXT_CLASH_BRANCH,
      ],
    },
  },
  {
    uri: "https://sub-worker.local/schemas/nodes.json",
    title: "Proxy Nodes File",
    fileMatch: ["**/nodes.yaml", "**/nodes.yml"],
    schema: {
      title: "Proxy Nodes File",
      type: "object",
      additionalProperties: false,
      properties: {
        nodes: {
          type: "array",
          description: "Outbound proxy node definitions.",
          items: {
            type: "object",
            required: ["name", "type", "server", "port"],
            properties: {
              name: { type: "string", minLength: 1 },
              type: { type: "string", enum: ["ss", "vmess", "vless", "trojan", "hysteria2", "tuic", "anytls"] },
              server: { type: "string", minLength: 1 },
              port: { type: "integer", minimum: 1, maximum: 65535 },
              udp: { type: "boolean" },
              method: { type: "string", description: "Shadowsocks cipher method." },
              password: { type: "string" },
              uuid: { type: "string" },
              security: { type: "string", description: "VMess cipher (default auto)." },
              flow: { type: "string", description: "VLESS flow (e.g. xtls-rprx-vision)." },
              up_mbps: { type: "number" },
              down_mbps: { type: "number" },
              congestion_control: { type: "string", enum: ["bbr", "cubic", "new_reno"] },
              tls: {
                type: "object",
                additionalProperties: false,
                properties: {
                  sni: { type: "string" },
                  insecure: { type: "boolean" },
                  alpn: { type: "array", items: { type: "string" } },
                  fingerprint: { type: "string", description: "uTLS client fingerprint (e.g. chrome)." },
                },
              },
              reality: {
                type: "object",
                additionalProperties: false,
                required: ["public_key"],
                properties: {
                  public_key: { type: "string", minLength: 1 },
                  short_id: { type: "string" },
                },
              },
              obfs: {
                type: "object",
                additionalProperties: false,
                required: ["type", "password"],
                properties: {
                  type: { const: "salamander" },
                  password: { type: "string", minLength: 1 },
                },
              },
              transport: {
                oneOf: [
                  {
                    type: "object",
                    additionalProperties: false,
                    required: ["type"],
                    properties: {
                      type: { const: "ws" },
                      path: { type: "string" },
                      host: { type: "string" },
                    },
                  },
                  {
                    type: "object",
                    additionalProperties: false,
                    required: ["type", "service_name"],
                    properties: {
                      type: { const: "grpc" },
                      service_name: { type: "string" },
                    },
                  },
                ],
              },
            },
          },
        },
        vault_nodes: {
          type: "object",
          additionalProperties: false,
          required: ["prefix"],
          properties: { prefix: { type: "string", minLength: 1 } },
        },
        providers: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "url"],
            properties: {
              name: { type: "string", minLength: 1 },
              url: { type: "string" },
              interval: { type: "integer", minimum: 1 },
            },
          },
        },
      },
    },
  },
  {
    uri: "https://sub-worker.local/schemas/mihomo-config.json",
    title: "Mihomo (Clash.Meta) Config",
    fileMatch: [
      "**/templates/*.yaml",
      "**/templates/**/*.yaml",
      "**/templates/*.yml",
      "**/templates/**/*.yml",
      "**/base/mihomo.yaml",
      "**/base/mihomo.yml",
      "**/mihomo/config.yaml",
      "**/mihomo/config.yml",
      "**/clash/config.yaml",
      "**/clash/config.yml",
    ],
    schema: {
      title: "Mihomo (Clash.Meta) Configuration",
      type: "object",
      additionalProperties: true,
      properties: {
        port: { type: "integer", minimum: 0, maximum: 65535, description: "HTTP proxy port." },
        "socks-port": { type: "integer", minimum: 0, maximum: 65535, description: "SOCKS5 proxy port." },
        "mixed-port": { type: "integer", minimum: 0, maximum: 65535, description: "Combined HTTP/SOCKS5 proxy port." },
        "redir-port": { type: "integer", minimum: 0, maximum: 65535 },
        "tproxy-port": { type: "integer", minimum: 0, maximum: 65535 },
        "allow-lan": { type: "boolean", description: "Allow connections from LAN." },
        "bind-address": { type: "string", description: "Bind address when allow-lan is true (e.g. *)." },
        mode: { type: "string", enum: ["rule", "global", "direct"], description: "Routing mode." },
        "log-level": { type: "string", enum: ["silent", "error", "warning", "info", "debug"] },
        ipv6: { type: "boolean" },
        "unified-delay": { type: "boolean", description: "Remove handshake latency differences in delay tests." },
        "tcp-concurrent": { type: "boolean", description: "Connect to all resolved IPs concurrently." },
        "find-process-mode": { type: "string", enum: ["always", "strict", "off"] },
        "external-controller": { type: "string", description: "RESTful API listen address (e.g. 127.0.0.1:9090)." },
        secret: { type: "string", description: "RESTful API bearer secret." },
        "geodata-mode": { type: "boolean" },
        "geo-auto-update": { type: "boolean" },
        "geo-update-interval": { type: "integer", minimum: 1 },
        profile: {
          type: "object",
          additionalProperties: true,
          properties: {
            "store-selected": { type: "boolean" },
            "store-fake-ip": { type: "boolean" },
          },
        },
        sniffer: {
          type: "object",
          additionalProperties: true,
          properties: {
            enable: { type: "boolean" },
            "force-dns-mapping": { type: "boolean" },
            "parse-pure-ip": { type: "boolean" },
            "override-destination": { type: "boolean" },
            sniff: {
              type: "object",
              additionalProperties: true,
              properties: {
                HTTP: { type: "object", additionalProperties: true },
                TLS: { type: "object", additionalProperties: true },
                QUIC: { type: "object", additionalProperties: true },
              },
            },
            "force-domain": { type: "array", items: { type: "string" } },
            "skip-domain": { type: "array", items: { type: "string" } },
          },
        },
        tun: {
          type: "object",
          additionalProperties: true,
          properties: {
            enable: { type: "boolean" },
            stack: { type: "string", enum: ["system", "gvisor", "mixed"] },
            "auto-route": { type: "boolean" },
            "auto-redirect": { type: "boolean" },
            "auto-detect-interface": { type: "boolean" },
            "strict-route": { type: "boolean" },
            mtu: { type: "integer" },
            "dns-hijack": { type: "array", items: { type: "string" } },
          },
        },
        dns: {
          type: "object",
          additionalProperties: true,
          properties: {
            enable: { type: "boolean" },
            listen: { type: "string" },
            ipv6: { type: "boolean" },
            "enhanced-mode": { type: "string", enum: ["fake-ip", "redir-host"] },
            "fake-ip-range": { type: "string" },
            "fake-ip-filter": { type: "array", items: { type: "string" } },
            "default-nameserver": { type: "array", items: { type: "string" } },
            nameserver: { type: "array", items: { type: "string" } },
            "proxy-server-nameserver": { type: "array", items: { type: "string" } },
            "direct-nameserver": { type: "array", items: { type: "string" } },
            fallback: { type: "array", items: { type: "string" } },
            "nameserver-policy": { type: "object", additionalProperties: true },
          },
        },
        hosts: { type: "object", additionalProperties: true },
        proxies: { type: "array", items: { type: "object", additionalProperties: true } },
        "proxy-groups": { type: "array", items: { type: "object", additionalProperties: true } },
        "proxy-providers": { type: "object", additionalProperties: true },
        "rule-providers": { type: "object", additionalProperties: true },
        rules: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    uri: "https://sub-worker.local/schemas/docker-compose.json",
    title: "Docker Compose",
    fileMatch: [
      "**/docker-compose.yml",
      "**/docker-compose.yaml",
      "**/docker-compose.*.yml",
      "**/docker-compose.*.yaml",
      "**/compose.yml",
      "**/compose.yaml",
    ],
    schema: {
      title: "Docker Compose Specification",
      type: "object",
      additionalProperties: true,
      properties: {
        name: { type: "string", description: "Compose project name." },
        services: {
          type: "object",
          additionalProperties: {
            type: "object",
            additionalProperties: true,
            properties: {
              image: { type: "string" },
              build: { oneOf: [{ type: "string" }, { type: "object", additionalProperties: true }] },
              container_name: { type: "string" },
              command: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
              entrypoint: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
              ports: { type: "array", items: { oneOf: [{ type: "string" }, { type: "integer" }, { type: "object", additionalProperties: true }] } },
              expose: { type: "array", items: { oneOf: [{ type: "string" }, { type: "integer" }] } },
              volumes: { type: "array", items: { oneOf: [{ type: "string" }, { type: "object", additionalProperties: true }] } },
              environment: { oneOf: [{ type: "array", items: { type: "string" } }, { type: "object", additionalProperties: true }] },
              env_file: { oneOf: [{ type: "string" }, { type: "array", items: { oneOf: [{ type: "string" }, { type: "object", additionalProperties: true }] } }] },
              depends_on: { oneOf: [{ type: "array", items: { type: "string" } }, { type: "object", additionalProperties: true }] },
              restart: { type: "string", enum: ["no", "always", "on-failure", "unless-stopped"] },
              network_mode: { type: "string" },
              networks: { oneOf: [{ type: "array", items: { type: "string" } }, { type: "object", additionalProperties: true }] },
              healthcheck: {
                type: "object",
                additionalProperties: true,
                properties: {
                  test: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
                  interval: { type: "string" },
                  timeout: { type: "string" },
                  retries: { type: "integer" },
                  start_period: { type: "string" },
                },
              },
              labels: { oneOf: [{ type: "array", items: { type: "string" } }, { type: "object", additionalProperties: true }] },
              deploy: { type: "object", additionalProperties: true },
              logging: { type: "object", additionalProperties: true },
            },
          },
        },
        networks: { type: "object", additionalProperties: true },
        volumes: { type: "object", additionalProperties: true },
        configs: { type: "object", additionalProperties: true },
        secrets: { type: "object", additionalProperties: true },
      },
    },
  },
  {
    uri: "https://sub-worker.local/schemas/github-workflow.json",
    title: "GitHub Actions Workflow",
    fileMatch: ["**/.github/workflows/*.yml", "**/.github/workflows/*.yaml"],
    schema: {
      title: "GitHub Actions Workflow",
      type: "object",
      additionalProperties: true,
      required: ["on", "jobs"],
      properties: {
        name: { type: "string" },
        "run-name": { type: "string" },
        on: {
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
            {
              type: "object",
              additionalProperties: true,
              properties: {
                push: { type: ["object", "null"], additionalProperties: true },
                pull_request: { type: ["object", "null"], additionalProperties: true },
                workflow_dispatch: { type: ["object", "null"], additionalProperties: true },
                workflow_call: { type: ["object", "null"], additionalProperties: true },
                schedule: { type: "array", items: { type: "object", properties: { cron: { type: "string" } } } },
                release: { type: ["object", "null"], additionalProperties: true },
              },
            },
          ],
        },
        permissions: { oneOf: [{ type: "string", enum: ["read-all", "write-all"] }, { type: "object", additionalProperties: true }] },
        env: { type: "object", additionalProperties: true },
        concurrency: {
          oneOf: [
            { type: "string" },
            {
              type: "object",
              required: ["group"],
              properties: {
                group: { type: "string" },
                "cancel-in-progress": { type: ["boolean", "string"] },
              },
            },
          ],
        },
        defaults: { type: "object", additionalProperties: true },
        jobs: {
          type: "object",
          additionalProperties: {
            type: "object",
            additionalProperties: true,
            properties: {
              name: { type: "string" },
              "runs-on": { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }, { type: "object", additionalProperties: true }] },
              needs: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
              if: { type: "string" },
              permissions: { oneOf: [{ type: "string" }, { type: "object", additionalProperties: true }] },
              environment: { oneOf: [{ type: "string" }, { type: "object", additionalProperties: true }] },
              env: { type: "object", additionalProperties: true },
              strategy: { type: "object", additionalProperties: true },
              "timeout-minutes": { type: "number" },
              steps: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: true,
                  properties: {
                    id: { type: "string" },
                    name: { type: "string" },
                    if: { type: "string" },
                    uses: { type: "string" },
                    run: { type: "string" },
                    shell: { type: "string" },
                    "working-directory": { type: "string" },
                    with: { type: "object", additionalProperties: true },
                    env: { type: "object", additionalProperties: true },
                    "continue-on-error": { type: ["boolean", "string"] },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  {
    uri: "https://sub-worker.local/schemas/prettier-yaml.json",
    title: "Prettier Configuration",
    fileMatch: ["**/.prettierrc.yaml", "**/.prettierrc.yml"],
    schema: PRETTIER_SCHEMA,
  },
  {
    uri: "https://sub-worker.local/schemas/pre-commit.json",
    title: "pre-commit Configuration",
    fileMatch: ["**/.pre-commit-config.yaml", "**/.pre-commit-config.yml"],
    schema: {
      title: "pre-commit Configuration",
      type: "object",
      additionalProperties: true,
      required: ["repos"],
      properties: {
        default_language_version: { type: "object", additionalProperties: { type: "string" } },
        default_stages: { type: "array", items: { type: "string" } },
        fail_fast: { type: "boolean" },
        repos: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: true,
            required: ["repo", "hooks"],
            properties: {
              repo: { type: "string" },
              rev: { type: "string" },
              hooks: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: true,
                  required: ["id"],
                  properties: {
                    id: { type: "string" },
                    name: { type: "string" },
                    entry: { type: "string" },
                    language: { type: "string" },
                    args: { type: "array", items: { type: "string" } },
                    files: { type: "string" },
                    exclude: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
];

export const JSON_SCHEMAS: SchemaEntry[] = [
  {
    uri: "https://sub-worker.local/schemas/rule-set-json.json",
    title: "Proxy Rule Set (JSON)",
    fileMatch: ["**/rule-sets/*.json", "**/rule-sets/**/*.json"],
    schema: {
      title: "Proxy Rule Set (JSON)",
      description: "sing-box source rule-set JSON (version + rules), Clash payload, or sub-worker local/remote JSON rule-set.",
      oneOf: [
        SINGBOX_RULES_BRANCH,
        LOCAL_RULE_SET_BRANCH,
        REMOTE_RULE_SET_BRANCH,
        CLASH_PAYLOAD_BRANCH,
      ],
    },
  },
  {
    uri: "https://sub-worker.local/schemas/singbox-config.json",
    title: "sing-box Configuration",
    fileMatch: [
      "**/templates/*.json",
      "**/templates/**/*.json",
      "**/base/singbox.json",
      "**/sing-box/config.json",
      "**/singbox/config.json",
    ],
    schema: {
      title: "sing-box Configuration",
      type: "object",
      additionalProperties: true,
      properties: {
        log: {
          type: "object",
          additionalProperties: true,
          properties: {
            disabled: { type: "boolean" },
            level: { type: "string", enum: ["trace", "debug", "info", "warn", "error", "fatal", "panic"] },
            output: { type: "string" },
            timestamp: { type: "boolean" },
          },
        },
        dns: {
          type: "object",
          additionalProperties: true,
          properties: {
            servers: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: true,
                properties: {
                  tag: { type: "string" },
                  type: { type: "string", enum: ["local", "hosts", "tcp", "udp", "tls", "https", "quic", "h3", "dhcp", "fakeip", "tailscale", "resolved"] },
                  server: { type: "string" },
                  server_port: { type: "integer" },
                  detour: { type: "string" },
                  inet4_range: { type: "string" },
                  inet6_range: { type: "string" },
                },
              },
            },
            rules: { type: "array", items: { type: "object", additionalProperties: true } },
            final: { type: "string" },
            strategy: { type: "string", enum: ["prefer_ipv4", "prefer_ipv6", "ipv4_only", "ipv6_only"] },
            disable_cache: { type: "boolean" },
            disable_expire: { type: "boolean" },
            independent_cache: { type: "boolean" },
            reverse_mapping: { type: "boolean" },
          },
        },
        ntp: { type: "object", additionalProperties: true },
        inbounds: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: true,
            required: ["type"],
            properties: {
              type: { type: "string", enum: ["tun", "mixed", "socks", "http", "direct", "redirect", "tproxy"] },
              tag: { type: "string" },
              listen: { type: "string" },
              listen_port: { type: "integer", minimum: 1, maximum: 65535 },
              address: { type: "array", items: { type: "string" } },
              mtu: { type: "integer" },
              auto_route: { type: "boolean" },
              strict_route: { type: "boolean" },
              stack: { type: "string", enum: ["system", "gvisor", "mixed"] },
            },
          },
        },
        outbounds: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: true,
            required: ["type", "tag"],
            properties: {
              type: { type: "string" },
              tag: { type: "string" },
            },
          },
        },
        route: {
          type: "object",
          additionalProperties: true,
          properties: {
            rules: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: true,
                properties: {
                  action: { type: "string", enum: ["route", "route-options", "reject", "hijack-dns", "sniff", "resolve"] },
                  outbound: { type: "string" },
                  protocol: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
                  rule_set: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
                  ip_is_private: { type: "boolean" },
                  ...LOCAL_RULE_PROPS,
                },
              },
            },
            rule_set: { type: "array", items: { type: "object", additionalProperties: true } },
            final: { type: "string" },
            auto_detect_interface: { type: "boolean" },
            default_domain_resolver: { oneOf: [{ type: "string" }, { type: "object", additionalProperties: true }] },
            default_mark: { type: "integer" },
          },
        },
        experimental: {
          type: "object",
          additionalProperties: true,
          properties: {
            cache_file: {
              type: "object",
              additionalProperties: true,
              properties: {
                enabled: { type: "boolean" },
                path: { type: "string" },
                cache_id: { type: "string" },
                store_fakeip: { type: "boolean" },
                store_rdrc: { type: "boolean" },
              },
            },
            clash_api: {
              type: "object",
              additionalProperties: true,
              properties: {
                external_controller: { type: "string" },
                external_ui: { type: "string" },
                secret: { type: "string" },
                default_mode: { type: "string" },
              },
            },
          },
        },
      },
    },
  },
  {
    uri: "https://sub-worker.local/schemas/vscode-settings.json",
    title: "VS Code Settings",
    fileMatch: [
      "**/.vscode/settings.json",
      "**/Code/User/settings.json",
      "**/Code - Insiders/User/settings.json",
      "**/Cursor/User/settings.json",
    ],
    schema: {
      title: "VS Code / Cursor Settings",
      type: "object",
      additionalProperties: true,
      properties: {
        "editor.fontFamily": { type: "string" },
        "editor.fontSize": { type: "number" },
        "editor.fontLigatures": { type: ["boolean", "string"] },
        "editor.tabSize": { type: "integer" },
        "editor.insertSpaces": { type: "boolean" },
        "editor.wordWrap": { type: "string", enum: ["off", "on", "wordWrapColumn", "bounded"] },
        "editor.formatOnSave": { type: "boolean" },
        "editor.defaultFormatter": { type: "string" },
        "editor.minimap.enabled": { type: "boolean" },
        "editor.lineNumbers": { type: "string", enum: ["on", "off", "relative", "interval"] },
        "editor.cursorStyle": { type: "string", enum: ["line", "block", "underline", "line-thin", "block-outline", "underline-thin"] },
        "editor.renderWhitespace": { type: "string", enum: ["none", "boundary", "selection", "trailing", "all"] },
        "files.autoSave": { type: "string", enum: ["off", "afterDelay", "onFocusChange", "onWindowChange"] },
        "files.eol": { type: "string", enum: ["\n", "\r\n", "auto"] },
        "files.trimTrailingWhitespace": { type: "boolean" },
        "files.insertFinalNewline": { type: "boolean" },
        "files.exclude": { type: "object", additionalProperties: { type: "boolean" } },
        "workbench.colorTheme": { type: "string" },
        "workbench.iconTheme": { type: "string" },
        "terminal.integrated.fontFamily": { type: "string" },
        "terminal.integrated.fontSize": { type: "number" },
        "terminal.integrated.defaultProfile.osx": { type: "string" },
        "terminal.integrated.defaultProfile.linux": { type: "string" },
        "terminal.integrated.defaultProfile.windows": { type: "string" },
        "git.autofetch": { type: ["boolean", "string"] },
        "git.confirmSync": { type: "boolean" },
      },
    },
  },
  {
    uri: "https://sub-worker.local/schemas/claude-settings.json",
    title: "Claude Code Settings",
    fileMatch: ["**/.claude/settings.json", "**/.claude/settings.local.json"],
    schema: {
      title: "Claude Code Settings",
      type: "object",
      additionalProperties: true,
      properties: {
        model: { type: "string", description: "Default Claude model ID." },
        env: { type: "object", additionalProperties: { type: "string" }, description: "Environment variables applied to sessions." },
        includeCoAuthoredBy: { type: "boolean" },
        cleanupPeriodDays: { type: "integer", minimum: 1 },
        permissions: {
          type: "object",
          additionalProperties: true,
          properties: {
            allow: { type: "array", items: { type: "string" } },
            deny: { type: "array", items: { type: "string" } },
            ask: { type: "array", items: { type: "string" } },
            defaultMode: { type: "string", enum: ["default", "acceptEdits", "plan", "bypassPermissions"] },
          },
        },
        hooks: { type: "object", additionalProperties: true },
        enabledPlugins: { type: "object", additionalProperties: { type: "boolean" } },
      },
    },
  },
  {
    uri: "https://sub-worker.local/schemas/zed-settings.json",
    title: "Zed Settings",
    fileMatch: ["**/zed/settings.json"],
    schema: {
      title: "Zed Editor Settings",
      type: "object",
      additionalProperties: true,
      properties: {
        theme: { oneOf: [{ type: "string" }, { type: "object", additionalProperties: true }] },
        ui_font_size: { type: "number" },
        ui_font_family: { type: "string" },
        buffer_font_size: { type: "number" },
        buffer_font_family: { type: "string" },
        tab_size: { type: "integer" },
        soft_wrap: { type: "string", enum: ["none", "editor_width", "preferred_line_length", "bounded"] },
        vim_mode: { type: "boolean" },
        format_on_save: { type: "string", enum: ["on", "off", "language_server", "prettier"] },
        autosave: { oneOf: [{ type: "string", enum: ["off", "on_focus_change", "on_window_change"] }, { type: "object", additionalProperties: true }] },
        terminal: { type: "object", additionalProperties: true },
        lsp: { type: "object", additionalProperties: true },
        languages: { type: "object", additionalProperties: true },
      },
    },
  },
  {
    uri: "https://sub-worker.local/schemas/tsconfig.json",
    title: "TypeScript Config",
    fileMatch: ["**/tsconfig.json", "**/tsconfig.*.json"],
    schema: {
      title: "TypeScript Configuration",
      type: "object",
      additionalProperties: true,
      properties: {
        extends: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
        files: { type: "array", items: { type: "string" } },
        include: { type: "array", items: { type: "string" } },
        exclude: { type: "array", items: { type: "string" } },
        references: { type: "array", items: { type: "object", required: ["path"], properties: { path: { type: "string" } } } },
        compilerOptions: {
          type: "object",
          additionalProperties: true,
          properties: {
            target: { type: "string", enum: ["ES2020", "ES2021", "ES2022", "ES2023", "ES2024", "ESNext"] },
            module: { type: "string", enum: ["CommonJS", "ES2020", "ES2022", "ESNext", "Node16", "NodeNext", "Preserve"] },
            moduleResolution: { type: "string", enum: ["node", "node16", "nodenext", "bundler"] },
            jsx: { type: "string", enum: ["preserve", "react", "react-jsx", "react-jsxdev", "react-native"] },
            strict: { type: "boolean" },
            noUncheckedIndexedAccess: { type: "boolean" },
            skipLibCheck: { type: "boolean" },
            noEmit: { type: "boolean" },
            declaration: { type: "boolean" },
            sourceMap: { type: "boolean" },
            esModuleInterop: { type: "boolean" },
            isolatedModules: { type: "boolean" },
            verbatimModuleSyntax: { type: "boolean" },
            rootDir: { type: "string" },
            outDir: { type: "string" },
            baseUrl: { type: "string" },
            paths: { type: "object", additionalProperties: { type: "array", items: { type: "string" } } },
            lib: { type: "array", items: { type: "string" } },
            types: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  },
  {
    uri: "https://sub-worker.local/schemas/package.json",
    title: "package.json",
    fileMatch: ["**/package.json"],
    schema: {
      title: "npm package.json",
      type: "object",
      additionalProperties: true,
      properties: {
        name: { type: "string" },
        version: { type: "string" },
        description: { type: "string" },
        private: { type: "boolean" },
        license: { type: "string" },
        type: { type: "string", enum: ["module", "commonjs"] },
        main: { type: "string" },
        module: { type: "string" },
        types: { type: "string" },
        exports: { type: ["string", "object"] },
        bin: { type: ["string", "object"] },
        scripts: { type: "object", additionalProperties: { type: "string" } },
        dependencies: { type: "object", additionalProperties: { type: "string" } },
        devDependencies: { type: "object", additionalProperties: { type: "string" } },
        peerDependencies: { type: "object", additionalProperties: { type: "string" } },
        optionalDependencies: { type: "object", additionalProperties: { type: "string" } },
        engines: { type: "object", additionalProperties: { type: "string" } },
        workspaces: { oneOf: [{ type: "array", items: { type: "string" } }, { type: "object", additionalProperties: true }] },
        packageManager: { type: "string" },
      },
    },
  },
  {
    uri: "https://sub-worker.local/schemas/prettier-json.json",
    title: "Prettier Configuration",
    fileMatch: ["**/.prettierrc", "**/.prettierrc.json"],
    schema: PRETTIER_SCHEMA,
  },
  {
    uri: "https://sub-worker.local/schemas/biome.json",
    title: "Biome Configuration",
    fileMatch: ["**/biome.json", "**/biome.jsonc"],
    schema: {
      title: "Biome Configuration",
      type: "object",
      additionalProperties: true,
      properties: {
        $schema: { type: "string" },
        vcs: { type: "object", additionalProperties: true },
        files: { type: "object", additionalProperties: true },
        formatter: {
          type: "object",
          additionalProperties: true,
          properties: {
            enabled: { type: "boolean" },
            indentStyle: { type: "string", enum: ["tab", "space"] },
            indentWidth: { type: "integer" },
            lineWidth: { type: "integer" },
            lineEnding: { type: "string", enum: ["lf", "crlf", "cr"] },
          },
        },
        linter: {
          type: "object",
          additionalProperties: true,
          properties: {
            enabled: { type: "boolean" },
            rules: { type: "object", additionalProperties: true },
          },
        },
        javascript: { type: "object", additionalProperties: true },
        json: { type: "object", additionalProperties: true },
      },
    },
  },
];

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*\*|\*/g, (tok) => (tok === "**/" ? "(?:.*/)?" : tok === "**" ? ".*" : "[^/]*"));
  return new RegExp(`^${escaped}$`, "i");
}

const ALL_SCHEMAS = [...YAML_SCHEMAS, ...JSON_SCHEMAS].map((entry) => ({
  entry,
  matchers: entry.fileMatch.map(globToRegExp),
}));

/** Return the built-in schema metadata matched by a repository file path, if any. */
export function schemaForPath(path: string): { uri: string; title: string } | undefined {
  if (isTemplatePath(path)) return undefined;
  const norm = normalizeSchemaPath(path);
  for (const { entry, matchers } of ALL_SCHEMAS) {
    if (matchers.some((re) => re.test(norm))) {
      return { uri: entry.uri, title: entry.title };
    }
  }
  return undefined;
}
