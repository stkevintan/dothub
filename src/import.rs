//! Importers for Clash / mihomo YAML proxies and sing-box JSON outbounds, plus `parse_pasted`.

use crate::links::parse_share_link;
use crate::schema::{ObfsConfig, ProxyNode, RealityConfig, TlsConfig, Transport, NODE_FORMAT};
use anyhow::{anyhow, bail, Result};
use serde_json::{Map, Value};
use std::collections::HashSet;

fn val_str(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn is_true(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(true)) => true,
        Some(Value::String(s)) => s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn is_false(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(false)) => true,
        Some(Value::String(s)) => s.eq_ignore_ascii_case("false"),
        _ => false,
    }
}

fn parse_port_val(v: Option<&Value>) -> u16 {
    match v {
        Some(Value::Number(n)) => n.as_u64().and_then(|u| u16::try_from(u).ok()).unwrap_or(0),
        Some(Value::String(s)) => s.trim().parse::<u16>().unwrap_or(0),
        _ => 0,
    }
}

fn parse_mbps(v: Option<&Value>) -> Result<Option<f64>> {
    let Some(raw) = val_str(v) else {
        return Ok(None);
    };
    let s = raw.trim();
    let idx = s
        .find(|c: char| !c.is_ascii_digit() && c != '.')
        .unwrap_or(s.len());
    let (num_str, unit) = s.split_at(idx);
    let num: f64 = num_str
        .parse()
        .map_err(|_| anyhow!("bandwidth \"{raw}\" is not understood"))?;
    let unit = unit.trim();
    if unit.is_empty() {
        return Ok(Some(num));
    }
    if unit.len() < 3 {
        bail!("bandwidth unit \"{unit}\" is not supported");
    }
    let (prefix, tail) = unit.split_at(unit.len() - 3);
    if tail != "bps" && tail != "Bps" {
        bail!("bandwidth unit \"{unit}\" is not supported");
    }
    let factor = match prefix.to_ascii_lowercase().as_str() {
        "" => 1e-6,
        "k" => 1e-3,
        "m" => 1.0,
        "g" => 1e3,
        "t" => 1e6,
        _ => bail!("bandwidth unit \"{unit}\" is not supported"),
    };
    let mult = if tail == "Bps" { 8.0 } else { 1.0 };
    Ok(Some((num * factor * mult * 1000.0).round() / 1000.0))
}

fn clash_tls(p: &Map<String, Value>, sni_key: &str) -> Result<TlsConfig> {
    for k in ["fingerprint", "certificate", "private-key"] {
        if val_str(p.get(k)).is_some() {
            bail!("TLS \"{k}\" (certificate pinning / client certificates) is not supported");
        }
    }
    let alpn = p
        .get("alpn")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| val_str(Some(x))).collect::<Vec<_>>())
        .filter(|v| !v.is_empty());
    Ok(TlsConfig {
        sni: val_str(p.get(sni_key))
            .or_else(|| val_str(p.get("sni")))
            .or_else(|| val_str(p.get("servername"))),
        insecure: is_true(p.get("skip-cert-verify")).then_some(true),
        alpn,
        fingerprint: val_str(p.get("client-fingerprint")),
    })
}

fn clash_transport(p: &Map<String, Value>) -> Result<Option<Transport>> {
    let net = val_str(p.get("network")).unwrap_or_else(|| "tcp".to_string());
    match net.as_str() {
        "ws" => {
            let empty = Map::new();
            let o = p.get("ws-opts").and_then(|v| v.as_object()).unwrap_or(&empty);
            let headers = o.get("headers").and_then(|v| v.as_object()).unwrap_or(&empty);
            let extra: Vec<&str> = headers
                .keys()
                .filter(|h| !h.eq_ignore_ascii_case("host"))
                .map(String::as_str)
                .collect();
            if !extra.is_empty() {
                bail!("WebSocket header(s) {} are not supported (only Host)", extra.join(", "));
            }
            for k in ["max-early-data", "early-data-header-name", "v2ray-http-upgrade"] {
                if let Some(v) = o.get(k) {
                    if !is_false(Some(v)) && val_str(Some(v)).as_deref() != Some("0") && val_str(Some(v)).is_some() {
                        bail!("ws-opts.{k} is not supported");
                    }
                }
            }
            Ok(Some(Transport::Ws {
                path: val_str(o.get("path")),
                host: val_str(headers.get("Host")).or_else(|| val_str(headers.get("host"))),
            }))
        }
        "grpc" => {
            let empty = Map::new();
            let o = p.get("grpc-opts").and_then(|v| v.as_object()).unwrap_or(&empty);
            Ok(Some(Transport::Grpc {
                service_name: val_str(o.get("grpc-service-name")).unwrap_or_default(),
            }))
        }
        "tcp" => Ok(None),
        other => bail!("network \"{other}\" is not supported"),
    }
}

pub fn from_clash(p: &Map<String, Value>) -> Result<ProxyNode> {
    const ALLOWED: &[&str] = &[
        "name", "type", "server", "port", "udp", "cipher", "password", "uuid", "alterId", "flow", "tls", "servername", "sni",
        "skip-cert-verify", "alpn", "client-fingerprint", "reality-opts", "network", "ws-opts", "grpc-opts", "up", "down",
        "obfs", "obfs-password", "congestion-controller",
        "plugin", "smux", "dialer-proxy", "ports", "hop-interval", "fingerprint", "certificate", "private-key",
    ];
    let allowed: HashSet<&str> = ALLOWED.iter().copied().collect();
    let unknown: Vec<&str> = p.keys().filter(|k| !allowed.contains(k.as_str())).map(String::as_str).collect();
    if !unknown.is_empty() {
        bail!("unsupported setting(s): {}", unknown.join(", "));
    }
    if val_str(p.get("dialer-proxy")).is_some() {
        bail!("dialer-proxy (chained proxies) is not supported");
    }
    if p.get("smux").and_then(|v| v.as_object()).is_some_and(|m| is_true(m.get("enabled"))) {
        bail!("smux (multiplexing) is not supported");
    }
    if val_str(p.get("ports")).is_some() || val_str(p.get("hop-interval")).is_some() {
        bail!("port hopping (ports / hop-interval) is not supported");
    }

    let kind = val_str(p.get("type")).unwrap_or_default();
    let udp_default_off = matches!(kind.as_str(), "ss" | "vmess" | "vless" | "trojan" | "anytls");
    let udp = if udp_default_off {
        if is_true(p.get("udp")) { None } else { Some(false) }
    } else {
        None
    };
    let name = val_str(p.get("name")).unwrap_or_default().trim().to_string();
    let server = val_str(p.get("server")).unwrap_or_default();
    let port = parse_port_val(p.get("port"));

    let node = match kind.as_str() {
        "ss" => {
            if p.get("plugin").is_some_and(|v| !v.is_null()) {
                bail!("ss plugins are not supported");
            }
            let method = val_str(p.get("cipher")).unwrap_or_default();
            let password = val_str(p.get("password")).unwrap_or_default();
            ProxyNode::Ss { name, server, port, udp, method, password }
        }
        "vmess" => {
            let aid: i64 = val_str(p.get("alterId")).and_then(|s| s.parse().ok()).unwrap_or(0);
            if aid != 0 {
                bail!("VMess alterId other than 0 is not supported");
            }
            ProxyNode::Vmess {
                name,
                server,
                port,
                udp,
                uuid: val_str(p.get("uuid")).unwrap_or_default(),
                security: val_str(p.get("cipher")),
                tls: if is_true(p.get("tls")) { Some(clash_tls(p, "servername")?) } else { None },
                transport: clash_transport(p)?,
            }
        }
        "vless" => {
            let reality_obj = p.get("reality-opts").and_then(|v| v.as_object());
            ProxyNode::Vless {
                name,
                server,
                port,
                udp,
                uuid: val_str(p.get("uuid")).unwrap_or_default(),
                flow: val_str(p.get("flow")),
                tls: if is_true(p.get("tls")) || reality_obj.is_some() {
                    Some(clash_tls(p, "servername")?)
                } else {
                    None
                },
                reality: reality_obj.map(|r| RealityConfig {
                    public_key: val_str(r.get("public-key")).unwrap_or_default(),
                    short_id: val_str(r.get("short-id")),
                }),
                transport: clash_transport(p)?,
            }
        }
        "trojan" => ProxyNode::Trojan {
            name,
            server,
            port,
            udp,
            password: val_str(p.get("password")).unwrap_or_default(),
            tls: Some(clash_tls(p, "sni")?),
            transport: clash_transport(p)?,
        },
        "hysteria2" => ProxyNode::Hysteria2 {
            name,
            server,
            port,
            udp: None,
            password: val_str(p.get("password")).unwrap_or_default(),
            up_mbps: parse_mbps(p.get("up"))?,
            down_mbps: parse_mbps(p.get("down"))?,
            obfs: val_str(p.get("obfs")).map(|k| ObfsConfig {
                kind: k,
                password: val_str(p.get("obfs-password")).unwrap_or_default(),
            }),
            tls: Some(clash_tls(p, "sni")?),
        },
        "tuic" => ProxyNode::Tuic {
            name,
            server,
            port,
            udp: None,
            uuid: val_str(p.get("uuid")).unwrap_or_default(),
            password: val_str(p.get("password")),
            congestion_control: val_str(p.get("congestion-controller")),
            tls: Some(clash_tls(p, "sni")?),
        },
        "anytls" => ProxyNode::Anytls {
            name,
            server,
            port,
            udp,
            password: val_str(p.get("password")).unwrap_or_default(),
            tls: Some(clash_tls(p, "sni")?),
        },
        other => bail!("proxy type \"{other}\" is not supported"),
    };

    node.validate().map_err(|e| anyhow!("invalid {kind} proxy \"{}\": {e}", node.name()))?;
    Ok(node)
}

const NON_PROXY: &[&str] = &["selector", "urltest", "direct", "block", "dns"];

fn is_singbox_doc(doc: &Value) -> bool {
    let looks = |x: &Value| {
        x.as_object().is_some_and(|o| {
            o.contains_key("server_port")
                || (o.contains_key("tag")
                    && val_str(o.get("type")).is_some_and(|t| NON_PROXY.contains(&t.as_str())))
        })
    };
    if let Some(arr) = doc.as_array() {
        arr.iter().any(looks)
    } else if let Some(obj) = doc.as_object() {
        obj.get("outbounds").is_some_and(|v| v.is_array()) || looks(doc)
    } else {
        false
    }
}

fn sb_tls(o: &Map<String, Value>) -> Result<(Option<TlsConfig>, Option<RealityConfig>)> {
    let Some(t) = o.get("tls").and_then(|v| v.as_object()) else {
        return Ok((None, None));
    };
    if !is_true(t.get("enabled")) {
        return Ok((None, None));
    }
    const ALLOWED: &[&str] = &[
        "enabled", "server_name", "insecure", "alpn", "utls", "reality",
        "certificate", "certificate_path", "certificate_public_key_sha256", "client_certificate", "client_key", "ech",
    ];
    let allowed: HashSet<&str> = ALLOWED.iter().copied().collect();
    let unknown: Vec<&str> = t.keys().filter(|k| !allowed.contains(k.as_str())).map(String::as_str).collect();
    if !unknown.is_empty() {
        bail!("unsupported tls setting(s): {}", unknown.join(", "));
    }
    for k in ["certificate", "certificate_path", "certificate_public_key_sha256", "client_certificate", "client_key", "ech"] {
        if t.get(k).is_some_and(|v| !v.is_null() && v != &Value::Bool(false)) {
            bail!("tls.{k} (certificate pinning / client certificates / ECH) is not supported");
        }
    }
    let utls = t.get("utls").and_then(|v| v.as_object());
    let reality = t.get("reality").and_then(|v| v.as_object());
    let tls_cfg = TlsConfig {
        sni: val_str(t.get("server_name")),
        insecure: is_true(t.get("insecure")).then_some(true),
        alpn: t
            .get("alpn")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| val_str(Some(x))).collect::<Vec<_>>())
            .filter(|v| !v.is_empty()),
        fingerprint: utls
            .filter(|u| is_true(u.get("enabled")))
            .and_then(|u| val_str(u.get("fingerprint"))),
    };
    let reality_cfg = reality
        .filter(|r| is_true(r.get("enabled")))
        .map(|r| RealityConfig {
            public_key: val_str(r.get("public_key")).unwrap_or_default(),
            short_id: val_str(r.get("short_id")),
        });
    Ok((Some(tls_cfg), reality_cfg))
}

fn sb_transport(o: &Map<String, Value>) -> Result<Option<Transport>> {
    let Some(t) = o.get("transport").and_then(|v| v.as_object()) else {
        return Ok(None);
    };
    match val_str(t.get("type")).as_deref() {
        Some("ws") => {
            let empty = Map::new();
            let headers = t.get("headers").and_then(|v| v.as_object()).unwrap_or(&empty);
            let extra: Vec<&str> = headers
                .keys()
                .filter(|h| !h.eq_ignore_ascii_case("host"))
                .map(String::as_str)
                .collect();
            if !extra.is_empty() {
                bail!("transport header(s) {} are not supported (only Host)", extra.join(", "));
            }
            if t.get("max_early_data").is_some_and(|v| !v.is_null() && v != &Value::from(0))
                || val_str(t.get("early_data_header_name")).is_some()
            {
                bail!("ws early data is not supported");
            }
            Ok(Some(Transport::Ws {
                path: val_str(t.get("path")),
                host: val_str(headers.get("Host")).or_else(|| val_str(headers.get("host"))),
            }))
        }
        Some("grpc") => Ok(Some(Transport::Grpc {
            service_name: val_str(t.get("service_name")).unwrap_or_default(),
        })),
        other => bail!("transport \"{}\" is not supported", other.unwrap_or("?")),
    }
}

pub fn from_singbox(o: &Map<String, Value>) -> Result<ProxyNode> {
    const ALLOWED: &[&str] = &[
        "type", "tag", "server", "server_port", "method", "password", "uuid", "security", "alter_id", "flow", "tls", "transport",
        "network", "up_mbps", "down_mbps", "obfs", "congestion_control",
        "plugin", "multiplex", "detour", "server_ports", "hop_interval",
    ];
    let allowed: HashSet<&str> = ALLOWED.iter().copied().collect();
    let unknown: Vec<&str> = o.keys().filter(|k| !allowed.contains(k.as_str())).map(String::as_str).collect();
    if !unknown.is_empty() {
        bail!("unsupported setting(s): {}", unknown.join(", "));
    }
    if o.get("multiplex").and_then(|v| v.as_object()).is_some_and(|m| is_true(m.get("enabled"))) {
        bail!("multiplex is not supported");
    }
    if val_str(o.get("detour")).is_some() {
        bail!("detour is not supported");
    }
    let net = val_str(o.get("network"));
    let tcp_only = net.as_deref() == Some("tcp");
    if let Some(ref n) = net {
        if !tcp_only {
            bail!("network \"{n}\" is not supported");
        }
    }
    let kind = val_str(o.get("type")).unwrap_or_default();
    let name = val_str(o.get("tag")).unwrap_or_default().trim().to_string();
    let server = val_str(o.get("server")).unwrap_or_default();
    let port = parse_port_val(o.get("server_port"));
    let udp = if tcp_only { Some(false) } else { None };

    let node = match kind.as_str() {
        "shadowsocks" => {
            if o.get("plugin").is_some_and(|v| !v.is_null()) {
                bail!("shadowsocks plugins are not supported");
            }
            ProxyNode::Ss {
                name,
                server,
                port,
                udp,
                method: val_str(o.get("method")).unwrap_or_default(),
                password: val_str(o.get("password")).unwrap_or_default(),
            }
        }
        "vmess" => {
            let aid: i64 = val_str(o.get("alter_id")).and_then(|s| s.parse().ok()).unwrap_or(0);
            if aid != 0 {
                bail!("VMess alter_id other than 0 is not supported");
            }
            let (tls, _) = sb_tls(o)?;
            ProxyNode::Vmess {
                name,
                server,
                port,
                udp,
                uuid: val_str(o.get("uuid")).unwrap_or_default(),
                security: val_str(o.get("security")),
                tls,
                transport: sb_transport(o)?,
            }
        }
        "vless" => {
            let (tls, reality) = sb_tls(o)?;
            ProxyNode::Vless {
                name,
                server,
                port,
                udp,
                uuid: val_str(o.get("uuid")).unwrap_or_default(),
                flow: val_str(o.get("flow")),
                tls,
                reality,
                transport: sb_transport(o)?,
            }
        }
        "trojan" => {
            let (tls, _) = sb_tls(o)?;
            ProxyNode::Trojan {
                name,
                server,
                port,
                udp,
                password: val_str(o.get("password")).unwrap_or_default(),
                tls,
                transport: sb_transport(o)?,
            }
        }
        "hysteria2" => {
            if o.get("server_ports").is_some() || o.get("hop_interval").is_some() {
                bail!("port hopping is not supported");
            }
            let (tls, _) = sb_tls(o)?;
            let obfs = o.get("obfs").and_then(|v| v.as_object()).map(|ob| ObfsConfig {
                kind: val_str(ob.get("type")).unwrap_or_default(),
                password: val_str(ob.get("password")).unwrap_or_default(),
            });
            ProxyNode::Hysteria2 {
                name,
                server,
                port,
                udp: None,
                password: val_str(o.get("password")).unwrap_or_default(),
                up_mbps: o.get("up_mbps").and_then(|v| v.as_f64()),
                down_mbps: o.get("down_mbps").and_then(|v| v.as_f64()),
                obfs,
                tls,
            }
        }
        "tuic" => {
            let (tls, _) = sb_tls(o)?;
            ProxyNode::Tuic {
                name,
                server,
                port,
                udp: None,
                uuid: val_str(o.get("uuid")).unwrap_or_default(),
                password: val_str(o.get("password")),
                congestion_control: val_str(o.get("congestion_control")),
                tls,
            }
        }
        "anytls" => {
            let (tls, _) = sb_tls(o)?;
            ProxyNode::Anytls {
                name,
                server,
                port,
                udp: None,
                password: val_str(o.get("password")).unwrap_or_default(),
                tls,
            }
        }
        other => bail!("outbound type \"{other}\" is not supported"),
    };
    node.validate().map_err(|e| anyhow!("invalid {kind} outbound \"{}\": {e}", node.name()))?;
    Ok(node)
}

pub fn parse_pasted(text: &str, fallback_name: Option<&str>) -> (Vec<ProxyNode>, Vec<String>) {
    let t = text.trim();
    let mut nodes = Vec::new();
    let mut errors = Vec::new();
    let lines: Vec<&str> = t.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if !lines.is_empty() && lines.iter().all(|l| l.contains("://") && l.split("://").next().unwrap_or("").chars().all(|c| c.is_ascii_alphanumeric())) {
        for (i, line) in lines.iter().enumerate() {
            let fb = if lines.len() == 1 { fallback_name } else { None };
            match parse_share_link(line, fb) {
                Ok(n) => nodes.push(n),
                Err(e) => errors.push(format!("line {}: {e}", i + 1)),
            }
        }
        return (nodes, errors);
    }

    let doc: Value = match serde_json::from_str(t) {
        Ok(v) => v,
        Err(_) => match serde_yaml::from_str::<Value>(t) {
            Ok(v) => v,
            Err(e) => {
                errors.push(format!("not share links and not valid YAML: {}", e.to_string().lines().next().unwrap_or("")));
                return (nodes, errors);
            }
        },
    };

    // Native sub-worker node format
    if let Some(obj) = doc.as_object() {
        if obj.get("format").and_then(|v| v.as_str()) == Some(NODE_FORMAT) {
            let mut stripped = obj.clone();
            stripped.remove("format");
            match serde_json::from_value::<ProxyNode>(Value::Object(stripped)) {
                Ok(n) => match n.validate() {
                    Ok(()) => nodes.push(n),
                    Err(e) => errors.push(format!("invalid node: {e}")),
                },
                Err(e) => errors.push(format!("invalid node: {e}")),
            }
            return (nodes, errors);
        }
    }

    if is_singbox_doc(&doc) {
        let outs: Vec<&Value> = if let Some(arr) = doc.as_array() {
            arr.iter().collect()
        } else if let Some(arr) = doc.get("outbounds").and_then(|v| v.as_array()) {
            arr.iter().collect()
        } else {
            vec![&doc]
        };
        for (i, item) in outs.iter().enumerate() {
            let Some(obj) = item.as_object() else {
                errors.push(format!("outbound {}: not an object", i + 1));
                continue;
            };
            if val_str(obj.get("type")).is_some_and(|k| NON_PROXY.contains(&k.as_str())) {
                continue;
            }
            match from_singbox(obj) {
                Ok(n) => nodes.push(n),
                Err(e) => errors.push(format!("outbound {}: {e}", i + 1)),
            }
        }
        if nodes.is_empty() && errors.is_empty() {
            errors.push("no proxy outbounds found".to_string());
        }
        return (nodes, errors);
    }

    let list: Vec<&Value> = if let Some(arr) = doc.as_array() {
        arr.iter().collect()
    } else if let Some(arr) = doc.get("proxies").and_then(|v| v.as_array()) {
        arr.iter().collect()
    } else if doc.is_object() {
        vec![&doc]
    } else {
        vec![]
    };
    if list.is_empty() {
        errors.push("no proxies found (expected share links, Clash YAML or sing-box JSON)".to_string());
        return (nodes, errors);
    }
    for (i, item) in list.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            errors.push(format!("proxy {}: not a mapping", i + 1));
            continue;
        };
        match from_clash(obj) {
            Ok(n) => nodes.push(n),
            Err(e) => errors.push(format!("proxy {}: {e}", i + 1)),
        }
    }
    (nodes, errors)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_anytls_from_clash_singbox_and_link() {
        let (clash_nodes, clash_errs) = parse_pasted(
            r#"
proxies:
  - name: JP-AnyTLS
    type: anytls
    server: jp.example.com
    port: 443
    password: secret
    udp: true
    sni: jp.example.com
    client-fingerprint: chrome
"#,
            None,
        );
        assert!(clash_errs.is_empty(), "{clash_errs:?}");
        assert_eq!(clash_nodes.len(), 1);
        assert_eq!(clash_nodes[0].kind(), "anytls");

        let (sb_nodes, sb_errs) = parse_pasted(
            r#"{
  "type": "anytls",
  "tag": "JP-AnyTLS",
  "server": "jp.example.com",
  "server_port": 443,
  "password": "secret",
  "tls": { "enabled": true, "server_name": "jp.example.com" }
}"#,
            None,
        );
        assert!(sb_errs.is_empty(), "{sb_errs:?}");
        assert_eq!(sb_nodes.len(), 1);
        assert_eq!(sb_nodes[0].kind(), "anytls");

        let (link_nodes, link_errs) = parse_pasted(
            "anytls://secret@jp.example.com:443/?sni=jp.example.com#JP-AnyTLS",
            None,
        );
        assert!(link_errs.is_empty(), "{link_errs:?}");
        assert_eq!(link_nodes.len(), 1);
        assert_eq!(link_nodes[0].name(), "JP-AnyTLS");
    }
}
