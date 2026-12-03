import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tar } from "../portal/worker/tar.js";
import { validateSpace } from "../portal/worker/validate.js";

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
});
