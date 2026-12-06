//! AES-256-GCM encryption + SHA-256 hashing, wire-compatible with the original Cloudflare D1 format:
//!   key = SHA-256(utf8(secret))
//!   ciphertext = "v1:<base64(12-byte iv)>:<base64(ciphertext || 16-byte tag)>"

use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use anyhow::{anyhow, bail, Result};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use rand::RngCore;
use sha2::{Digest, Sha256};

fn derive_key(secret: &str) -> Result<[u8; 32]> {
    if secret.len() < 16 {
        bail!("ENCRYPTION_KEY must be at least 16 characters");
    }
    let hash = Sha256::digest(secret.as_bytes());
    let mut key = [0u8; 32];
    key.copy_from_slice(&hash);
    Ok(key)
}

pub fn encrypt_text(secret: &str, plaintext: &str) -> Result<String> {
    let key = derive_key(secret)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| anyhow!("cipher init failed: {e}"))?;
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let nonce = Nonce::from_slice(&iv);
    let ct = cipher
        .encrypt(nonce, plaintext.as_bytes())
        .map_err(|e| anyhow!("encrypt failed: {e}"))?;
    Ok(format!("v1:{}:{}", STANDARD.encode(iv), STANDARD.encode(ct)))
}

pub fn decrypt_text(secret: &str, payload: &str) -> Result<String> {
    let mut parts = payload.split(':');
    let ver = parts.next().unwrap_or("");
    let iv_b64 = parts.next().ok_or_else(|| anyhow!("unsupported ciphertext format"))?;
    let ct_b64 = parts.next().ok_or_else(|| anyhow!("unsupported ciphertext format"))?;
    if ver != "v1" || parts.next().is_some() {
        bail!("unsupported ciphertext format");
    }
    let iv = STANDARD.decode(iv_b64).map_err(|e| anyhow!("invalid iv base64: {e}"))?;
    if iv.len() != 12 {
        bail!("invalid iv length");
    }
    let ct = STANDARD.decode(ct_b64).map_err(|e| anyhow!("invalid ciphertext base64: {e}"))?;
    let key = derive_key(secret)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| anyhow!("cipher init failed: {e}"))?;
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), ct.as_slice())
        .map_err(|_| anyhow!("decryption failed (wrong ENCRYPTION_KEY or corrupted data)"))?;
    String::from_utf8(plain).map_err(|e| anyhow!("decrypted text is not utf-8: {e}"))
}

pub fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

pub fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_format() {
        let secret = "0123456789abcdef-super-secret";
        let enc = encrypt_text(secret, "hello world 你好").unwrap();
        assert!(enc.starts_with("v1:"));
        assert_eq!(enc.split(':').count(), 3);
        let dec = decrypt_text(secret, &enc).unwrap();
        assert_eq!(dec, "hello world 你好");
        assert!(decrypt_text("wrong-key-0123456789", &enc).is_err());
    }

    #[test]
    fn sha256_hex_matches_standard() {
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
