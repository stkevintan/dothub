import type { Config, Node, ResolvedGroup, Rule } from "../schema.js";
import { MATCHER_KINDS } from "../schema.js";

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

export interface SingboxWarnings {
  warnings: string[];
}

/**
 * Merge generated outbounds and route into the base config. Base outbounds and
 * route.rules (sniff, hijack-dns, ...) are kept in front of the generated ones.
 */
export function renderSingbox(cfg: Config, groups: ResolvedGroup[], baseCfg: Obj): { config: Obj; warnings: string[] } {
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
  const detour = final === REJECT ? DIRECT : final;

  const base = baseCfg as { outbounds?: Obj[]; route?: Obj & { rules?: Obj[] } };
  const baseOutbounds = (base.outbounds ?? []).filter((o) => o.tag !== DIRECT);
  const rules = cfg.rules
    .filter((r, i) => {
      if (!empty.has(r.target)) return true;
      warnings.push(`sing-box: rules[${i}] targets dropped group "${r.target}" and was skipped`);
      return false;
    })
    .map(rule);

  return {
    warnings,
    config: {
      ...baseCfg,
      outbounds: [
        ...liveGroups.map(group),
        ...cfg.nodes.map(outbound),
        { type: "direct", tag: DIRECT },
        ...baseOutbounds,
      ],
      route: clean({
        ...(base.route ?? {}),
        rules: [...(base.route?.rules ?? []), ...rules],
        rule_set: Object.entries(cfg.rule_sets)
          .filter(([name]) => usedSets.has(name))
          .map(([name, rs]) => ({
            tag: name,
            type: "remote",
            format: rs.singbox.endsWith(".json") ? "source" : "binary",
            url: rs.singbox,
            download_detour: detour,
          })),
        final: final === REJECT ? undefined : final,
      }),
    },
  };
}
