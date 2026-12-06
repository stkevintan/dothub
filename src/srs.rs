//! On-demand binary `.srs` rule-set compilation using `sing-box rule-set compile` with SHA-256 disk caching.

use crate::crypto::sha256_hex;
use anyhow::{anyhow, bail, Context, Result};
use std::path::{Path, PathBuf};
use tokio::process::Command;

#[derive(Clone)]
pub struct SrsCompiler {
    singbox_bin: PathBuf,
    cache_dir: PathBuf,
    available: bool,
}

impl SrsCompiler {
    pub fn new(singbox_bin: &str, cache_dir: &Path) -> Self {
        let bin = PathBuf::from(singbox_bin);
        let srs_dir = cache_dir.join("srs");
        let _ = std::fs::create_dir_all(&srs_dir);
        let available = check_bin(&bin);
        Self {
            singbox_bin: bin,
            cache_dir: srs_dir,
            available,
        }
    }

    pub fn is_available(&self) -> bool {
        self.available
    }

    /// Compile a sing-box source rule-set JSON into binary `.srs`, using disk cache keyed by SHA-256.
    pub async fn compile_json(&self, source_json: &str) -> Result<Vec<u8>> {
        if !self.available {
            bail!("sing-box binary is not available for .srs compilation");
        }
        let hash = sha256_hex(source_json);
        let cached = self.cache_dir.join(format!("{hash}.srs"));
        if let Ok(bytes) = tokio::fs::read(&cached).await {
            if !bytes.is_empty() {
                return Ok(bytes);
            }
        }

        let tmp_dir = tempfile::Builder::new()
            .prefix("srs-")
            .tempdir_in(&self.cache_dir)
            .context("creating temp dir for srs compile")?;
        let src_path = tmp_dir.path().join("rule-set.json");
        let out_path = tmp_dir.path().join("rule-set.srs");
        tokio::fs::write(&src_path, source_json.as_bytes()).await?;

        let output = Command::new(&self.singbox_bin)
            .arg("rule-set")
            .arg("compile")
            .arg(&src_path)
            .arg("-o")
            .arg(&out_path)
            .output()
            .await
            .with_context(|| format!("running {} rule-set compile", self.singbox_bin.display()))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            bail!(
                "sing-box rule-set compile failed ({}): {}{}",
                output.status,
                stderr.trim(),
                stdout.trim()
            );
        }

        let bytes = tokio::fs::read(&out_path)
            .await
            .map_err(|e| anyhow!("reading compiled srs: {e}"))?;
        let tmp_dest = self
            .cache_dir
            .join(format!("{hash}.{}.tmp", std::process::id()));
        if tokio::fs::write(&tmp_dest, &bytes).await.is_ok() {
            let _ = tokio::fs::rename(&tmp_dest, &cached).await;
        }
        Ok(bytes)
    }
}

fn check_bin(bin: &Path) -> bool {
    std::process::Command::new(bin)
        .arg("version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn compiles_srs_when_singbox_installed() {
        let bin = std::env::var("SINGBOX_BIN").unwrap_or_else(|_| "sing-box".to_string());
        let dir = tempfile::tempdir().unwrap();
        let compiler = SrsCompiler::new(&bin, dir.path());
        if !compiler.is_available() {
            return;
        }
        let src = r#"{"version":3,"rules":[{"domain_suffix":["example.com"]}]}"#;
        let bytes = compiler.compile_json(src).await.unwrap();
        assert!(!bytes.is_empty());
        // Second call should hit disk cache
        let bytes2 = compiler.compile_json(src).await.unwrap();
        assert_eq!(bytes, bytes2);
    }
}
