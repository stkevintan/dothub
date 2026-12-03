import { describe, expect, it } from "vitest";
import { decryptJson, decryptText, encryptJson, encryptText, randomToken, sha256Hex } from "../src/crypto.js";

const KEY = "test-encryption-key-at-least-16-chars";

describe("crypto (AES-256-GCM)", () => {
  it("encrypts and decrypts text with fresh random IVs", async () => {
    const a = await encryptText(KEY, "super-secret-password");
    const b = await encryptText(KEY, "super-secret-password");
    expect(a).toMatch(/^v1:/);
    expect(a).not.toBe(b);
    expect(a).not.toContain("super-secret-password");
    expect(await decryptText(KEY, a)).toBe("super-secret-password");
    expect(await decryptText(KEY, b)).toBe("super-secret-password");
  });

  it("encrypts and decrypts structured JSON", async () => {
    const payload = { name: "HK-1", type: "ss", server: "1.2.3.4", port: 8388, password: "p@ss" };
    const enc = await encryptJson(KEY, payload);
    expect(await decryptJson(KEY, enc)).toEqual(payload);
  });

  it("rejects wrong key or tampered ciphertext", async () => {
    const enc = await encryptText(KEY, "hello");
    await expect(decryptText("different-key-that-is-long-enough", enc)).rejects.toThrow();
    await expect(decryptText(KEY, enc.slice(0, -2) + "AA")).rejects.toThrow();
  });

  it("rejects short encryption keys", async () => {
    await expect(encryptText("short", "hello")).rejects.toThrow(/at least 16/);
  });

  it("produces deterministic sha256 hex and URL-safe random tokens", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const t = randomToken(24);
    expect(t).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(t.length).toBeGreaterThanOrEqual(32);
  });
});
