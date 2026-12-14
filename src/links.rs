//! Parse standard proxy share links into `ProxyNode`:
//!   ss:// (SIP002 & legacy), trojan://, vless://, vmess:// (v2 JSON), hysteria2:// (hy2://), tuic://, anytls://

use crate::schema::{ObfsConfig, ProxyNode, RealityConfig, TlsConfig, Transport};
use anyhow::{anyhow, bail, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use percent_encoding::percent_decode_str;
use std::collections::HashMap;
use url::Url;

fn b64_decode_str(s: &str) -> Result<String> {
    let cleaned: String = s
        .chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .collect();
    let pad = (4 - (cleaned.len() % 4)) % 4;
    let padded = format!("{cleaned}{}", "=".repeat(pad));
    let bytes = STANDARD.decode(padded).map_err(|_| anyhow!("invalid base64"))?;
    String::from_utf8(bytes).map_err(|_| anyhow!("invalid utf-8 in base64"))
}

fn dec(s: &str) -> String {
    percent_decode_str(s).decode_utf8_lossy().into_owned()
}

fn host_clean(u: &Url) -> String {
    u.host_str()
        .unwrap_or("")
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string()
}

fn parse_port(u: &Url, fallback: Option<u16>) -> Result<u16> {
    u.port().or(fallback).ok_or_else(|| anyhow!("link has no port"))
}

fn query_map(u: &Url) -> HashMap<String, String> {
    u.query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

fn parse_tls(q: &HashMap<String, String>, default_sni: Option<String>) -> Result<TlsConfig> {
    if q.get("pinSHA256").is_some_and(|v| !v.is_empty()) || q.get("pcs").is_some_and(|v| !v.is_empty()) {
        bail!("certificate pinning is not supported");
    }
    let sni = q
        .get("sni")
        .filter(|v| !v.is_empty())
        .cloned()
        .or_else(|| q.get("peer").filter(|v| !v.is_empty()).cloned())
        .or(default_sni);
    let insecure_raw = q.get("allowInsecure").or_else(|| q.get("insecure")).map(String::as_str);
    let insecure = matches!(insecure_raw, Some("1" | "true"))
        .then_some(true);
    let alpn = q
        .get("alpn")
        .map(|v| {
            v.split(',')
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty());
    let fingerprint = q.get("fp").filter(|v| !v.is_empty()).cloned();
    Ok(TlsConfig {
        sni,
        insecure,
        alpn,
        fingerprint,
    })
}

fn parse_transport(q: &HashMap<String, String>) -> Result<Option<Transport>> {
    let kind = q
        .get("type")
        .or_else(|| q.get("net"))
        .map(String::as_str)
        .unwrap_or("tcp");
    match kind {
        "ws" => Ok(Some(Transport::Ws {
            path: q.get("path").filter(|v| !v.is_empty()).map(|v| dec(v)),
            host: q.get("host").filter(|v| !v.is_empty()).cloned(),
        })),
        "grpc" => Ok(Some(Transport::Grpc {
            service_name: q
                .get("serviceName")
                .or_else(|| q.get("service_name"))
                .cloned()
                .unwrap_or_default(),
        })),
        "tcp" | "" => Ok(None),
        other => bail!("transport \"{other}\" is not supported"),
    }
}

pub fn parse_share_link(link: &str, fallback_name: Option<&str>) -> Result<ProxyNode> {
    let trimmed = link.trim();
    let Some((scheme_raw, rest)) = trimmed.split_once("://") else {
        bail!("not a share link (expected scheme://…)");
    };
    let scheme = scheme_raw.to_ascii_lowercase();
    let fallback = fallback_name.map(str::trim).filter(|s| !s.is_empty());
    let pick_name = |frag: Option<&str>| -> String {
        let f = frag.map(dec).unwrap_or_default();
        let f = f.trim();
        if !f.is_empty() {
            f.to_string()
        } else {
            fallback.unwrap_or("").to_string()
        }
    };

    let node = match scheme.as_str() {
        "vmess" => {
            let body = rest.split('#').next().unwrap_or("");
            let decoded = b64_decode_str(body)?;
            let j: serde_json::Map<String, serde_json::Value> =
                serde_json::from_str(&decoded).map_err(|_| anyhow!("malformed vmess JSON"))?;
            let val_str = |k: &str| -> String {
                match j.get(k) {
                    Some(serde_json::Value::String(s)) => s.clone(),
                    Some(serde_json::Value::Number(n)) => n.to_string(),
                    _ => String::new(),
                }
            };
            let aid: i64 = val_str("aid").parse().unwrap_or(0);
            if aid != 0 {
                bail!("VMess alterId other than 0 is not supported");
            }
            let mut q = HashMap::new();
            for (k, v) in &j {
                let sv = match v {
                    serde_json::Value::String(s) => s.clone(),
                    serde_json::Value::Number(n) => n.to_string(),
                    serde_json::Value::Bool(b) => b.to_string(),
                    _ => continue,
                };
                if !sv.is_empty() {
                    q.insert(k.clone(), sv);
                }
            }
            let use_tls = val_str("tls") == "tls";
            let default_sni = {
                let sni = val_str("sni");
                let h = val_str("host");
                if !sni.is_empty() {
                    Some(sni)
                } else if !h.is_empty() {
                    Some(h)
                } else {
                    None
                }
            };
            let mut tq = HashMap::new();
            tq.insert("type".to_string(), val_str("net"));
            tq.insert("path".to_string(), val_str("path"));
            tq.insert("host".to_string(), val_str("host"));
            tq.insert("serviceName".to_string(), val_str("path"));
            let name = {
                let ps = val_str("ps");
                if !ps.trim().is_empty() {
                    ps.trim().to_string()
                } else {
                    fallback.unwrap_or("").to_string()
                }
            };
            let port: u16 = val_str("port")
                .parse()
                .map_err(|_| anyhow!("invalid vmess port"))?;
            let scy = val_str("scy");
            ProxyNode::Vmess {
                name,
                server: val_str("add"),
                port,
                udp: None,
                uuid: val_str("id"),
                security: (!scy.is_empty()).then_some(scy),
                tls: if use_tls {
                    Some(parse_tls(&q, default_sni)?)
                } else {
                    None
                },
                transport: parse_transport(&tq)?,
            }
        }
        "ss" => {
            let (body, frag) = match rest.split_once('#') {
                Some((b, f)) => (b, Some(f)),
                None => (rest, None),
            };
            let (method, password, server, port) = if body.contains('@') {
                let u = Url::parse(&format!("http://{body}")).map_err(|_| anyhow!("malformed ss link"))?;
                let q = query_map(&u);
                if q.get("plugin").is_some_and(|v| !v.is_empty()) {
                    bail!("ss plugins are not supported");
                }
                let info = if let Some(p) = u.password() {
                    format!("{}:{}", dec(u.username()), dec(p))
                } else {
                    dec(u.username())
                };
                let plain = if info.contains(':') { info } else { b64_decode_str(&info)? };
                let (m, p) = plain.split_once(':').ok_or_else(|| anyhow!("malformed ss userinfo"))?;
                (m.to_string(), p.to_string(), host_clean(&u), parse_port(&u, None)?)
            } else {
                let b64_part = body.split('?').next().unwrap_or("");
                let plain = b64_decode_str(b64_part)?;
                let (creds, hostport) = plain
                    .rsplit_once('@')
                    .ok_or_else(|| anyhow!("malformed ss link"))?;
                let (m, p) = creds.split_once(':').ok_or_else(|| anyhow!("malformed ss link"))?;
                let (h, port_str) = hostport
                    .rsplit_once(':')
                    .ok_or_else(|| anyhow!("malformed ss link"))?;
                let port: u16 = port_str.parse().map_err(|_| anyhow!("malformed ss port"))?;
                (
                    m.to_string(),
                    p.to_string(),
                    h.trim_start_matches('[').trim_end_matches(']').to_string(),
                    port,
                )
            };
            ProxyNode::Ss {
                name: pick_name(frag),
                server,
                port,
                udp: None,
                method,
                password,
            }
        }
        "trojan" | "vless" | "hysteria2" | "hy2" | "tuic" | "anytls" => {
            let u = Url::parse(&format!("http://{rest}")).map_err(|_| anyhow!("malformed {scheme} link"))?;
            let q = query_map(&u);
            let name = pick_name(u.fragment());
            let user = dec(u.username());
            let server = host_clean(&u);
            let port = parse_port(&u, Some(443))?;
            match scheme.as_str() {
                "trojan" => ProxyNode::Trojan {
                    name,
                    server: server.clone(),
                    port,
                    udp: None,
                    password: user,
                    tls: Some(parse_tls(&q, Some(server))?),
                    transport: parse_transport(&q)?,
                },
                "vless" => {
                    let security = q.get("security").map(String::as_str).unwrap_or("none");
                    let tls = if security == "tls" || security == "reality" {
                        Some(parse_tls(&q, None)?)
                    } else {
                        None
                    };
                    let reality = if security == "reality" {
                        Some(RealityConfig {
                            public_key: q.get("pbk").cloned().unwrap_or_default(),
                            short_id: q.get("sid").filter(|v| !v.is_empty()).cloned(),
                        })
                    } else {
                        None
                    };
                    ProxyNode::Vless {
                        name,
                        server,
                        port,
                        udp: None,
                        uuid: user,
                        flow: q.get("flow").filter(|v| !v.is_empty()).cloned(),
                        tls,
                        reality,
                        transport: parse_transport(&q)?,
                    }
                }
                "hysteria2" | "hy2" => {
                    let password = if let Some(p) = u.password() {
                        format!("{user}:{}", dec(p))
                    } else {
                        user
                    };
                    let obfs = q.get("obfs").filter(|v| !v.is_empty()).map(|kind| ObfsConfig {
                        kind: kind.clone(),
                        password: q.get("obfs-password").cloned().unwrap_or_default(),
                    });
                    let up_mbps = q.get("upmbps").and_then(|v| v.parse::<f64>().ok());
                    let down_mbps = q.get("downmbps").and_then(|v| v.parse::<f64>().ok());
                    ProxyNode::Hysteria2 {
                        name,
                        server,
                        port,
                        udp: None,
                        password,
                        up_mbps,
                        down_mbps,
                        obfs,
                        tls: Some(parse_tls(&q, None)?),
                    }
                }
                "tuic" => ProxyNode::Tuic {
                    name,
                    server,
                    port,
                    udp: None,
                    uuid: user,
                    password: u.password().map(dec).filter(|s| !s.is_empty()),
                    congestion_control: q.get("congestion_control").filter(|v| !v.is_empty()).cloned(),
                    tls: Some(parse_tls(&q, None)?),
                },
                "anytls" => {
                    let password = if let Some(p) = u.password() {
                        format!("{user}:{}", dec(p))
                    } else {
                        user
                    };
                    ProxyNode::Anytls {
                        name,
                        server,
                        port,
                        udp: None,
                        password,
                        tls: Some(parse_tls(&q, None)?),
                    }
                }
                _ => unreachable!(),
            }
        }
        other => bail!("unsupported link type \"{other}\""),
    };

    if node.name().trim().is_empty() {
        bail!("{scheme} link has no name: add \"#Name\" to it or fill in the Name field");
    }
    node.validate().map_err(|e| anyhow!("invalid {scheme} link: {e}"))?;
    Ok(node)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_vless_reality_and_hy2_and_ss() {
        let vless = parse_share_link(
            "vless://11111111-2222-3333-4444-555555555555@example.com:443?security=reality&sni=www.apple.com&fp=chrome&pbk=pub123&sid=ab&flow=xtls-rprx-vision#JP-01",
            None,
        )
        .unwrap();
        assert_eq!(vless.name(), "JP-01");
        assert_eq!(vless.kind(), "vless");

        let hy2 = parse_share_link("hy2://secret@hy.example.com:8443?sni=hy.example.com&insecure=1#HY2", None).unwrap();
        assert_eq!(hy2.name(), "HY2");
        assert_eq!(hy2.kind(), "hysteria2");

        let ss = parse_share_link("ss://YWVzLTI1Ni1nY206cGFzc3dvcmQ=@ss.example.com:8388#SS", None).unwrap();
        assert_eq!(ss.name(), "SS");
        assert_eq!(ss.kind(), "ss");

        let anytls = parse_share_link(
            "anytls://secret:pw@any.example.com:443/?sni=any.example.com&insecure=1&fp=chrome&alpn=h2,http/1.1#ANYTLS",
            None,
        )
        .unwrap();
        assert_eq!(anytls.name(), "ANYTLS");
        assert_eq!(anytls.kind(), "anytls");
        match anytls {
            ProxyNode::Anytls { server, port, password, tls, .. } => {
                assert_eq!(server, "any.example.com");
                assert_eq!(port, 443);
                assert_eq!(password, "secret:pw");
                let tls = tls.unwrap();
                assert_eq!(tls.sni.as_deref(), Some("any.example.com"));
                assert_eq!(tls.insecure, Some(true));
                assert_eq!(tls.fingerprint.as_deref(), Some("chrome"));
                assert_eq!(tls.alpn, Some(vec!["h2".to_string(), "http/1.1".to_string()]));
            }
            other => panic!("expected anytls, got {other:?}"),
        }
    }
}
