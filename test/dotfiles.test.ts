import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tar } from "../portal/worker/tar.js";
import { validateSpace } from "../portal/worker/validate.js";
import worker from "../worker/index.js";
import { memoryD1 } from "./d1.js";

describe("tar export", () => {
  it("round-trips through the system tar, long paths and UTF-8 included", () => {
    const long = `private_dot_config/${"x".repeat(60)}/${"y".repeat(60)}/config.toml`;
    const files = [
      { path: "dot_zshrc", content: "alias ll='ls -l'\n# ✓\n" },
      { path: long, content: "a = 1\n" },
      { path: "empty", content: "" },
    ];
    const dir = mkdtempSync(join(tmpdir(), "tar-"));
    writeFileSync(join(dir, "a.tar"), tar(files));
    execFileSync("tar", ["-xf", "a.tar"], { cwd: dir });
    for (const f of files) expect(readFileSync(join(dir, f.path), "utf8")).toBe(f.content);
  });
});

describe("validation of other spaces", () => {
  it("dotfiles: YAML/JSON syntax, templates left alone", () => {
    expect(() => validateSpace("syntax", new Map([["x.yaml", "a: ["]]), "x.yaml")).toThrow(/x.yaml/);
    expect(() => validateSpace("syntax", new Map([["x.yaml.tmpl", "a: {{ .chezmoi.os }}"]]), "x.yaml.tmpl")).not.toThrow();
    expect(() => validateSpace("syntax", new Map([["dot_zshrc", "anything"]]), "dot_zshrc")).not.toThrow();
  });

  it("ssh: public keys only, one per line", () => {
    const ok = "# laptop\nssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKey me@laptop\n\necdsa-sha2-nistp256 AAAAE2Vj= ci\n";
    expect(() => validateSpace("keys", new Map([["keys/servers.keys", ok]]), "keys/servers.keys")).not.toThrow();
    expect(() => validateSpace("keys", new Map([["keys/a.keys", "-----BEGIN OPENSSH PRIVATE KEY-----"]]), "keys/a.keys")).toThrow(/a.keys:1: not a public key/);
    expect(() => validateSpace("keys", new Map([["keys/a.txt", ok]]), "keys/a.txt")).toThrow(/must end in .keys/);
  });
});

describe("/keys/<group>", () => {
  it("serves public keys from the ssh space without comments", async () => {
    const DB = memoryD1();
    await DB.prepare("INSERT INTO files VALUES ('ssh', 'keys/servers.keys', ?1, 1, 't', 'me')")
      .bind("# laptop\nssh-ed25519 AAAA me@laptop\n\nssh-ed25519 BBBB ci\n")
      .run();
    const env = { SUBS: { get: async () => null } as unknown as KVNamespace, DB };
    const r = await worker.fetch(new Request("https://sub.test/keys/servers"), env);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("ssh-ed25519 AAAA me@laptop\nssh-ed25519 BBBB ci\n");
    expect((await worker.fetch(new Request("https://sub.test/keys/nope"), env)).status).toBe(404);
    expect((await worker.fetch(new Request("https://sub.test/keys/../x"), env)).status).toBe(404);
  });
});
