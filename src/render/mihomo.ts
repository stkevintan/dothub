import type { Config, Node, ResolvedGroup, Rule } from "../schema.js";
import { downloadGroup } from "../schema.js";

type Obj = Record<string, unknown>;

/** Drop undefined values so the YAML stays clean. */
const clean = (o: Obj): Obj => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

function tlsFields(n: Node): Obj {
  if (!("tls" in n) || !n.tls) return {};
  const t = n.tls;
  return {
    [n.type === "trojan" || n.type === "hysteria2" || n.type === "tuic" ? "sni" : "servername"]: t.sni,
    "skip-cert-verify": t.insecure,
    alpn: t.alpn,
    "client-fingerprint": t.fingerprint,
  };
}

function transportFields(n: Node): Obj {
  if (!("transport" in n) || !n.transport) return {};
  const t = n.transport;
  if (t.type === "ws")
    return { network: "ws", "ws-opts": clean({ path: t.path, headers: t.host ? { Host: t.host } : undefined }) };
  return { network: "grpc", "grpc-opts": { "grpc-service-name": t.service_name } };
}

export function proxy(n: Node): Obj {
  // hysteria2 and tuic are UDP protocols: UDP relay stays on (sing-box has no switch for them either).
  const udpSwitch = n.type === "ss" || n.type === "vmess" || n.type === "vless" || n.type === "trojan";
  const common = { name: n.name, server: n.server, port: n.port, udp: udpSwitch ? (n.udp ?? true) : true };
  switch (n.type) {
    case "ss":
      return clean({ ...common, type: "ss", cipher: n.method, password: n.password });
    case "vmess":
      return clean({
        ...common,
        type: "vmess",
        uuid: n.uuid,
        alterId: 0,
        cipher: n.security ?? "auto",
        tls: n.tls ? true : undefined,
        ...tlsFields(n),
        ...transportFields(n),
      });
    case "vless":
      return clean({
        ...common,
        type: "vless",
        uuid: n.uuid,
        flow: n.flow,
        tls: n.tls || n.reality ? true : undefined,
        ...tlsFields(n),
        "reality-opts": n.reality ? clean({ "public-key": n.reality.public_key, "short-id": n.reality.short_id }) : undefined,
        ...transportFields(n),
      });
    case "trojan":
      return clean({ ...common, type: "trojan", password: n.password, ...tlsFields(n), ...transportFields(n) });
    case "hysteria2":
      return clean({
        ...common,
        type: "hysteria2",
        password: n.password,
        up: n.up_mbps !== undefined ? `${n.up_mbps} Mbps` : undefined,
        down: n.down_mbps !== undefined ? `${n.down_mbps} Mbps` : undefined,
        obfs: n.obfs?.type,
        "obfs-password": n.obfs?.password,
        ...tlsFields(n),
      });
    case "tuic":
      return clean({
        ...common,
        type: "tuic",
        uuid: n.uuid,
        password: n.password,
        "congestion-controller": n.congestion_control,
        ...tlsFields(n),
      });
  }
}

function group(g: ResolvedGroup): Obj {
  return clean({
    name: g.name,
    type: g.type,
    proxies: g.resolved.length ? g.resolved : undefined,
    use: g.providers?.length ? g.providers : undefined,
    url: g.type === "select" ? undefined : (g.url ?? "https://www.gstatic.com/generate_204"),
    interval: g.type === "select" ? undefined : (g.interval ?? 300),
  });
}

function ruleLines(r: Rule): string[] {
  const t = r.target;
  if (r.domain) return r.domain.map((v) => `DOMAIN,${v},${t}`);
  if (r.domain_suffix) return r.domain_suffix.map((v) => `DOMAIN-SUFFIX,${v},${t}`);
  if (r.domain_keyword) return r.domain_keyword.map((v) => `DOMAIN-KEYWORD,${v},${t}`);
  if (r.ip_cidr) return r.ip_cidr.map((v) => `${v.includes(":") ? "IP-CIDR6" : "IP-CIDR"},${v},${t},no-resolve`);
  if (r.rule_set) return r.rule_set.map((v) => `RULE-SET,${v},${t}`);
  return [];
}

function formatOf(url: string): string {
  const path = new URL(url).pathname;
  if (path.endsWith(".mrs")) return "mrs";
  if (path.endsWith(".yaml") || path.endsWith(".yml")) return "yaml";
  return "text";
}

/**
 * Merge generated sections into the base config. Base `rules` (if any) are kept in
 * front of the generated rules; everything else in the base is left untouched.
 */
/** `direct`: rule sets downloaded directly (served by the rule-file mirror). */
export function renderMihomo(cfg: Config, groups: ResolvedGroup[], baseCfg: Obj, direct: ReadonlySet<string> = new Set()): Obj {
  const usedSets = new Set(cfg.rules.flatMap((r) => r.rule_set ?? []));
  const ruleProviders = Object.fromEntries(
    Object.entries(cfg.rule_sets)
      .filter(([name]) => usedSets.has(name))
      .map(([name, rs]) => [
        name,
        clean({
          type: "http",
          // Own lists are served as classical text (domains and IP ranges in one file).
          behavior: rs.list ? "classical" : rs.behavior,
          format: formatOf(rs.mihomo),
          url: rs.mihomo,
          interval: 86400,
          proxy: direct.has(name) ? undefined : downloadGroup(cfg),
        }),
      ]),
  );
  const proxyProviders = Object.fromEntries(
    cfg.providers.map((p) => [
      p.name,
      {
        type: "http",
        url: p.url,
        interval: p.interval ?? 3600,
        "health-check": { enable: true, url: "https://www.gstatic.com/generate_204", interval: 300 },
      },
    ]),
  );
  const baseRules = Array.isArray(baseCfg.rules) ? (baseCfg.rules as string[]) : [];
  return clean({
    ...baseCfg,
    proxies: cfg.nodes.map(proxy),
    "proxy-providers": cfg.providers.length ? proxyProviders : undefined,
    "proxy-groups": groups.map(group),
    "rule-providers": Object.keys(ruleProviders).length ? ruleProviders : undefined,
    rules: [...baseRules, ...cfg.rules.flatMap(ruleLines), `MATCH,${cfg.final}`],
  });
}
