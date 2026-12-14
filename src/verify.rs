//! Local instant configuration verification (`sing-box check` and `mihomo -t`),
//! replacing the old GitHub Actions `verify-profile.yml` workflow.

use chrono::Utc;
use serde::Serialize;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::process::Command;

const CHECK_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize)]
pub struct CheckToolResult {
    pub tool: String,
    pub available: bool,
    pub ok: bool,
    pub output: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CheckRun {
    pub id: u64,
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub url: String,
    pub actor: String,
    pub results: Vec<CheckToolResult>,
}

#[derive(Clone)]
pub struct Verifier {
    singbox_bin: PathBuf,
    mihomo_bin: PathBuf,
    history: Arc<Mutex<VecDeque<CheckRun>>>,
    next_id: Arc<Mutex<u64>>,
}

impl Verifier {
    pub fn new(singbox_bin: &str, mihomo_bin: &str) -> Self {
        Self {
            singbox_bin: PathBuf::from(singbox_bin),
            mihomo_bin: PathBuf::from(mihomo_bin),
            history: Arc::new(Mutex::new(VecDeque::with_capacity(20))),
            next_id: Arc::new(Mutex::new(1)),
        }
    }

    pub fn list_runs(&self) -> Vec<CheckRun> {
        self.history.lock().unwrap().iter().cloned().collect()
    }

    pub async fn verify_configs(
        &self,
        label: &str,
        actor: &str,
        singbox_json: Option<&str>,
        mihomo_yaml: Option<&str>,
        extra_results: Vec<CheckToolResult>,
    ) -> CheckRun {
        let created_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let mut results = Vec::new();

        if let Some(sb) = singbox_json {
            results.push(self.run_singbox_check(sb).await);
        }
        if let Some(mh) = mihomo_yaml {
            results.push(self.run_mihomo_check(mh).await);
        }
        results.extend(extra_results);

        let all_ok = results.iter().all(|r| !r.available || r.ok);
        let any_ran = results.iter().any(|r| r.available);
        let conclusion = if !any_ran {
            "skipped".to_string()
        } else if all_ok {
            "success".to_string()
        } else {
            "failure".to_string()
        };
        let updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);

        let id = {
            let mut n = self.next_id.lock().unwrap();
            let cur = *n;
            *n += 1;
            cur
        };
        let run = CheckRun {
            id,
            name: format!("verify: {label}"),
            status: "completed".to_string(),
            conclusion: Some(conclusion),
            created_at,
            updated_at,
            url: String::new(),
            actor: actor.to_string(),
            results,
        };
        let mut hist = self.history.lock().unwrap();
        hist.push_front(run.clone());
        while hist.len() > 20 {
            hist.pop_back();
        }
        run
    }

    async fn run_singbox_check(&self, cfg_json: &str) -> CheckToolResult {
        let Ok(tmp) = tempfile::tempdir() else {
            return CheckToolResult {
                tool: "sing-box".into(),
                available: false,
                ok: false,
                output: "failed to create temp dir".into(),
            };
        };
        let cfg_path = tmp.path().join("config.json");
        if let Err(e) = tokio::fs::write(&cfg_path, cfg_json.as_bytes()).await {
            return CheckToolResult {
                tool: "sing-box".into(),
                available: false,
                ok: false,
                output: format!("write failed: {e}"),
            };
        }
        let mut cmd = Command::new(&self.singbox_bin);
        cmd.arg("check").arg("-c").arg(&cfg_path).kill_on_drop(true);
        match tokio::time::timeout(CHECK_TIMEOUT, cmd.output()).await {
            Ok(Ok(out)) => {
                let text = format!(
                    "{}{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                )
                .trim()
                .to_string();
                CheckToolResult {
                    tool: "sing-box".into(),
                    available: true,
                    ok: out.status.success(),
                    output: if text.is_empty() && out.status.success() {
                        "sing-box check passed".into()
                    } else {
                        text
                    },
                }
            }
            Ok(Err(_)) => CheckToolResult {
                tool: "sing-box".into(),
                available: false,
                ok: true,
                output: "sing-box binary not installed".into(),
            },
            Err(_) => CheckToolResult {
                tool: "sing-box".into(),
                available: true,
                ok: false,
                output: format!("sing-box check timed out after {}s", CHECK_TIMEOUT.as_secs()),
            },
        }
    }

    async fn run_mihomo_check(&self, cfg_yaml: &str) -> CheckToolResult {
        let Ok(tmp) = tempfile::tempdir() else {
            return CheckToolResult {
                tool: "mihomo".into(),
                available: false,
                ok: false,
                output: "failed to create temp dir".into(),
            };
        };
        let cfg_path = tmp.path().join("config.yaml");
        if let Err(e) = tokio::fs::write(&cfg_path, cfg_yaml.as_bytes()).await {
            return CheckToolResult {
                tool: "mihomo".into(),
                available: false,
                ok: false,
                output: format!("write failed: {e}"),
            };
        }
        let mut cmd = Command::new(&self.mihomo_bin);
        cmd.arg("-t")
            .arg("-d")
            .arg(tmp.path())
            .arg("-f")
            .arg(&cfg_path)
            .kill_on_drop(true);
        match tokio::time::timeout(CHECK_TIMEOUT, cmd.output()).await {
            Ok(Ok(out)) => {
                let text = format!(
                    "{}{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                )
                .trim()
                .to_string();
                CheckToolResult {
                    tool: "mihomo".into(),
                    available: true,
                    ok: out.status.success(),
                    output: if text.is_empty() && out.status.success() {
                        "mihomo -t passed".into()
                    } else {
                        text
                    },
                }
            }
            Ok(Err(_)) => CheckToolResult {
                tool: "mihomo".into(),
                available: false,
                ok: true,
                output: "mihomo binary not installed".into(),
            },
            Err(_) => CheckToolResult {
                tool: "mihomo".into(),
                available: true,
                ok: false,
                output: format!("mihomo -t timed out after {}s", CHECK_TIMEOUT.as_secs()),
            },
        }
    }
}
