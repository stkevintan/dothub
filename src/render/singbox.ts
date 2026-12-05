import type { Config, Node, ResolvedGroup, Rule } from "../schema.js";
import { downloadGroup, MATCHER_KINDS } from "../schema.js";

type Obj = Record<string, unknown>;

const clean = (o: Obj): Obj => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** Targets for sing-box ≥ 1.11: DIRECT is a direct outbound, REJECT is the `reject` rule action. */
const DIRECT = "DIRECT";
const REJECT = "REJECT";

function tls(n: Node, force = false): Obj | undefined {
  const t = "tls" in n ? n.tls : undefined;
  const reality = n.type === "vless" ? n.reality : undefined;
  if (!t && !reality && !force) return undefined;
  const fp = t?.fingerprint ?? (reality ? "chrome" : undefined);
  return clean({
    enabled: true,
    server_name: t?.sni,
    insecure: t?.insecure,
    alpn: t?.alpn,
    utls: fp ? { enabled: true, fingerprint: fp } : undefined,
    reality: reality ? clean({ enabled: true, public_key: reality.public_key, short_id: reality.short_id }) : undefined,
  });
}

function transport(n: Node): Obj | undefined {
  if (!("transport" in n) || !n.transport) return undefined;
  const t = n.transport;
  if (t.type === "ws") return clean({ type: "ws", path: t.path, headers: t.host ? { Host: t.host } : undefined });
  return { type: "grpc", service_name: t.service_name };
}

export function outbound(n: Node): Obj {
  // udp: false = TCP only (sing-box "network"); hysteria2 and tuic are UDP-based and have no switch.
  const tcpOnly = n.udp === false && (n.type === "ss" || n.type === "vmess" || n.type === "vless" || n.type === "trojan");
  const common = { tag: n.name, server: n.server, server_port: n.port, ...(tcpOnly ? { network: "tcp" } : {}) };
  switch (n.type) {
    case "ss":
      return clean({ type: "shadowsocks", ...common, method: n.method, password: n.password });
    case "vmess":
      return clean({
        type: "vmess",
        ...common,
        uuid: n.uuid,
        security: n.security ?? "auto",
        alter_id: 0,
        tls: tls(n),
        transport: transport(n),
      });
    case "vless":
      return clean({ type: "vless", ...common, uuid: n.uuid, flow: n.flow, tls: tls(n), transport: transport(n) });
    case "trojan":
      return clean({ type: "trojan", ...common, password: n.password, tls: tls(n, true), transport: transport(n) });
    case "hysteria2":
      return clean({
        type: "hysteria2",
        ...common,
        password: n.password,
        up_mbps: n.up_mbps,
        down_mbps: n.down_mbps,
        obfs: n.obfs ? { type: n.obfs.type, password: n.obfs.password } : undefined,
        tls: tls(n, true),
      });
    case "tuic":
      return clean({
        type: "tuic",
        ...common,
        uuid: n.uuid,
        password: n.password,
        congestion_control: n.congestion_control,
        tls: tls(n, true),
      });
  }
}

function group(g: ResolvedGroup): Obj {
  // REJECT is not an outbound in sing-box ≥ 1.11; drop it from selectors.
  const members = g.resolved.filter((m) => m !== REJECT);
  if (g.type === "select") return { type: "selector", tag: g.name, outbounds: members };
  // sing-box has no fallback group; urltest is the closest equivalent.
  return clean({
    type: "urltest",
    tag: g.name,
    outbounds: members,
    url: g.url ?? "https://www.gstatic.com/generate_204",
    interval: `${g.interval ?? 300}s`,
  });
}

function rule(r: Rule): Obj {
  const kind = MATCHER_KINDS.find((k) => r[k]?.length)!;
  const match = { [kind]: r[kind] };
  return r.target === REJECT ? { ...match, action: "reject" } : { ...match, outbound: r.target };
}

/**
 * DNS for rule sets whose final is DIRECT ("blacklist" mode: only listed sites use a proxy).
 *
 * The base DNS is written for final = a proxy: domains outside geosite-cn resolve remotely,
 * through the proxy. With final DIRECT that would resolve sites that are reached directly
 * through the proxy (wrong CDN, and nothing works when the proxy is down). So the DNS rules
 * follow the route rules instead: proxied domains get fake IPs (remote server without a
 * fake-ip server), direct ones the local server, everything else the local server.
 * IP matchers have nothing to match in a query and are left out. Other finals keep the base DNS.
 */
function hasClashMode(r: Obj): boolean {
  return !!r && typeof r === "object" && ("clash_mode" in r || (Array.isArray(r.rules) && (r.rules as Obj[]).some(hasClashMode)));
}

function dnsServers(dns: Obj): { local?: string; remote?: string; fakeip?: string; fakeTypes: string[] } {
  const servers = (Array.isArray(dns.servers) ? dns.servers : []) as Obj[];
  const remote = typeof dns.final === "string" ? dns.final : undefined;
  const fake = servers.find((s) => s.type === "fakeip");
  const fakeip = fake?.tag as string | undefined;
  const local = servers.find((s) => s.type !== "fakeip" && !s.detour && s.tag !== remote)?.tag as string | undefined;
  const fakeTypes = fake?.inet6_range ? ["A", "AAAA"] : ["A"];
  return { local, remote, fakeip, fakeTypes };
}

function blacklistDns(cfg: Config, rules: Rule[], dns: Obj, warnings: string[]): Obj {
  const { local, remote, fakeip, fakeTypes } = dnsServers(dns);
  if (!local || !remote) {
    warnings.push("sing-box: final is DIRECT but base DNS has no local server (no detour) and remote final; DNS left as in base");
    return dns;
  }
  const out: Obj[] = [];
  for (const r of rules) {
    if (r.target === REJECT || r.ip_cidr?.length) continue;
    const kind = MATCHER_KINDS.find((k) => r[k]?.length)!;
    const values = kind === "rule_set" ? r.rule_set!.filter((n) => cfg.rule_sets[n]?.behavior === "domain") : r[kind]!;
    if (!values.length) continue;
    const match = { [kind]: values };
    if (r.target === DIRECT) out.push({ ...match, server: local });
    else {
      if (fakeip) out.push({ ...match, query_type: fakeTypes, server: fakeip });
      out.push({ ...match, server: remote });
    }
  }
  const baseClashMode = (Array.isArray(dns.rules) ? (dns.rules as Obj[]) : []).filter(hasClashMode);
  return { ...dns, rules: [...baseClashMode, ...out], final: local };
}

export interface SingboxWarnings {
  warnings: string[];
}

/**
 * Merge generated outbounds and route into the base config. Base outbounds and
 * route.rules (sniff, hijack-dns, ...) are kept in front of the generated ones.
 */
export function renderSingbox(
  cfg: Config,
  groups: ResolvedGroup[],
  baseCfg: Obj,
  /** Rule sets downloaded directly (served by the rule-file mirror). */
  direct: ReadonlySet<string> = new Set(),
): { config: Obj; warnings: string[] } {
  const warnings: string[] = [];
  if (cfg.providers.length)
    warnings.push(`sing-box: airport subscriptions (${cfg.providers.map((p) => p.name).join(", ")}) are mihomo-only and were skipped`);

  // Groups that only had providers are empty in sing-box; drop them and anything pointing at them.
  const empty = new Set<string>();
  let changed = true;
  const members = new Map(groups.map((g) => [g.name, g.resolved.filter((m) => m !== REJECT)]));
  while (changed) {
    changed = false;
    for (const [name, ms] of members) {
      if (empty.has(name)) continue;
      const live = ms.filter((m) => !empty.has(m));
      members.set(name, live);
      if (!live.length) {
        empty.add(name);
        changed = true;
      }
    }
  }
  for (const name of empty) warnings.push(`sing-box: group "${name}" has no usable members and was dropped`);
  const liveGroups = groups.filter((g) => !empty.has(g.name)).map((g) => ({ ...g, resolved: members.get(g.name)! }));

  const usedSets = new Set(cfg.rules.flatMap((r) => r.rule_set ?? []));
  const final = empty.has(cfg.final) ? DIRECT : cfg.final;
  if (final !== cfg.final) warnings.push(`sing-box: final "${cfg.final}" was dropped; using DIRECT`);
  const via = downloadGroup({ ...cfg, final });
  const detour = via && !empty.has(via) ? via : DIRECT;

  const base = baseCfg as { outbounds?: Obj[]; route?: Obj & { rules?: Obj[] }; dns?: Obj; experimental?: Obj };
  const baseOutbounds = (base.outbounds ?? []).filter((o) => o.tag !== DIRECT);
  const kept = cfg.rules.filter((r, i) => {
    if (!empty.has(r.target)) return true;
    warnings.push(`sing-box: rules[${i}] targets dropped group "${r.target}" and was skipped`);
    return false;
  });
  const rules = kept.map(rule);
  const globalTarget = detour !== DIRECT ? detour : (liveGroups[0]?.name ?? cfg.nodes[0]?.name);
  const baseRouteRules = base.route?.rules ?? [];
  const hasRouteClashMode = baseRouteRules.some(hasClashMode);
  // Enable Rule / Global / Direct switching in sing-box clients (SFI/SFM/SFA) unless base already defines clash_mode.
  const clashModeRouteRules: Obj[] =
    globalTarget && !hasRouteClashMode
      ? [
          { clash_mode: "Direct", outbound: DIRECT },
          { clash_mode: "Global", outbound: globalTarget },
        ]
      : [];

  const baseDnsServers = base.dns ? dnsServers(base.dns) : undefined;
  const rawDns = base.dns && final === DIRECT ? blacklistDns(cfg, kept, base.dns, warnings) : base.dns;
  // Keep DNS server `detour` valid when users rename or remove the default "Proxy" group.
  const validOutbounds = new Set<string>([
    DIRECT,
    ...liveGroups.map((g) => g.name),
    ...cfg.nodes.map((n) => n.name),
    ...baseOutbounds.map((o) => String(o.tag ?? "")).filter(Boolean),
  ]);
  const dnsDetour = detour !== DIRECT ? detour : liveGroups[0]?.name;
  const dnsWithDetour =
    rawDns && Array.isArray(rawDns.servers)
      ? {
          ...rawDns,
          servers: (rawDns.servers as Obj[]).map((s) => {
            if (typeof s.detour === "string" && !validOutbounds.has(s.detour)) {
              return !dnsDetour
                ? Object.fromEntries(Object.entries(s).filter(([k]) => k !== "detour"))
                : { ...s, detour: dnsDetour };
            }
            return s;
          }),
        }
      : rawDns;
  const dnsRules = Array.isArray(dnsWithDetour?.rules) ? (dnsWithDetour.rules as Obj[]) : undefined;
  const hasDnsClashMode = (Array.isArray(base.dns?.rules) ? (base.dns.rules as Obj[]) : []).some(hasClashMode);
  const clashModeDnsRules: Obj[] =
    globalTarget && !hasDnsClashMode && baseDnsServers?.local && baseDnsServers.remote
      ? [
          { clash_mode: "Direct", server: baseDnsServers.local },
          ...(baseDnsServers.fakeip ? [{ clash_mode: "Global", query_type: baseDnsServers.fakeTypes, server: baseDnsServers.fakeip }] : []),
          { clash_mode: "Global", server: baseDnsServers.remote },
        ]
      : [];
  const dns =
    dnsWithDetour && clashModeDnsRules.length
      ? { ...dnsWithDetour, rules: [...clashModeDnsRules, ...(dnsRules ?? [])] }
      : dnsWithDetour;
  // Rule sets the DNS rules refer to (geosite-cn in the base) must be declared even when no route rule uses them.
  for (const r of (Array.isArray(dns?.rules) ? dns.rules : []) as Obj[])
    for (const n of Array.isArray(r.rule_set) ? r.rule_set : typeof r.rule_set === "string" ? [r.rule_set] : [])
      if (cfg.rule_sets[n as string]) usedSets.add(n as string);

  const baseExp = base.experimental;
  const baseClashApi = (baseExp?.clash_api ?? {}) as Obj;
  const experimental =
    globalTarget && baseClashApi.default_mode === undefined
      ? { ...(baseExp ?? {}), clash_api: { ...baseClashApi, default_mode: "Rule" } }
      : baseExp;

  return {
    warnings,
    config: {
      ...baseCfg,
      ...(dns ? { dns } : {}),
      outbounds: [
        ...liveGroups.map(group),
        ...cfg.nodes.map(outbound),
        { type: "direct", tag: DIRECT },
        ...baseOutbounds,
      ],
      route: clean({
        ...(base.route ?? {}),
        rules: [...baseRouteRules, ...clashModeRouteRules, ...rules],
        rule_set: Object.entries(cfg.rule_sets)
          .filter(([name]) => usedSets.has(name))
          .map(([name, rs]) => ({
            tag: name,
            type: "remote",
            format: rs.singbox.endsWith(".json") ? "source" : "binary",
            url: rs.singbox,
            download_detour: rs.singboxDirect || direct.has(name) ? DIRECT : detour,
          })),
        final: final === REJECT ? undefined : final,
      }),
      ...(experimental ? { experimental } : {}),
    },
  };
}
