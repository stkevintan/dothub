import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { handle as handlePortal, type Env } from "../portal/worker/index.js";
import { tar } from "../portal/worker/tar.js";
import { validateSpace } from "../portal/worker/validate.js";
import {
  computeManifest,
  discoverSystems,
  renderPosixInstallScript,
  renderWindowsInstallScript,
  resolveSystemFiles,
} from "../src/dotfiles.js";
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
});

const TEAM = "https://team.cloudflareaccess.com";
const AUD = "aud";
const NOW = 1_800_000_000_000;
const TEST_KEY = "test-encryption-key-that-is-at-least-32-chars-long";

const b64url = (b: ArrayBuffer | Uint8Array) =>
  Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64url");

const kp = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const jwk = { ...((await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey), kid: "df-k1" };

async function makeJwt() {
  const h = b64url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", kid: "df-k1" })));
  const p = b64url(
    new TextEncoder().encode(
      JSON.stringify({ iss: TEAM, aud: [AUD], email: "owner@example.com", exp: NOW / 1000 + 300, iat: NOW / 1000 }),
    ),
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(sig)}`;
}

const JWT = await makeJwt();

function makeEnv(): Env {
  return {
    DB: memoryD1(),
    ENCRYPTION_KEY: TEST_KEY,
    SUB_BASE_URL: "https://sub.divcat.net",
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ALLOWED_EMAILS: "owner@example.com",
    SPACES: JSON.stringify([{ name: "dotfiles", paths: [""], validate: "syntax" }]),
    ASSETS: {
      fetch: async () => new Response("asset", { status: 200 }),
    } as unknown as Fetcher,
  };
}

const req = (path: string, init?: RequestInit) =>
  new Request(`https://sub.divcat.net${path}`, init);

const portalDeps = {
  fetchCerts: async () => ({ keys: [jwk] }),
  fetch: async () => new Response("{}", { status: 404 }),
  now: NOW,
};
const portalFetch = (env: Env, path: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("cf-access-jwt-assertion", JWT);
  if (init?.method && init.method !== "GET") headers.set("x-portal", "1");
  return handlePortal(req(path, { ...init, headers }), env, portalDeps);
};

async function putFile(env: Env, path: string, content: string) {
  const r = await portalFetch(env, `/ui/api/files?space=dotfiles&path=${encodeURIComponent(path)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content, baseVersion: 0 }),
  });
  expect(r.status).toBe(200);
}

describe("dotfiles layering & manifest", () => {
  it("merges common/ and <system>/ with system winning on conflict", () => {
    const files = resolveSystemFiles(
      [
        { path: "common/.gitconfig", content: "[user]\nname = Common\n" },
        { path: "common/.zshrc", content: "# common zshrc\n" },
        { path: "macos/.zshrc", content: "# macos zshrc\n" },
        { path: "linux/.bashrc", content: "# linux bashrc\n" },
        { path: "windows/AppData/test.txt", content: "win" },
      ],
      "macos",
    );
    expect(files.map((f) => `${f.path}:${f.source}`)).toEqual([
      ".gitconfig:common",
      ".zshrc:macos",
    ]);
    expect(files.find((f) => f.path === ".zshrc")?.content).toBe("# macos zshrc\n");
  });

  it("ignores unsafe paths and internal state dir", () => {
    const files = resolveSystemFiles(
      [
        { path: "common/../etc/passwd", content: "bad" },
        { path: "common/.config/dotfiles-sync/state", content: "bad" },
        { path: "macos/a\\b", content: "bad" },
        { path: "common/.tmux.conf", content: "set -g mouse on\n" },
      ],
      "macos",
    );
    expect(files.map((f) => f.path)).toEqual([".tmux.conf"]);
  });

  it("discovers builtin + custom systems", () => {
    const systems = discoverSystems([
      { path: "common/.gitconfig" },
      { path: "macos/.zshrc" },
      { path: "wsl/.bashrc" },
      { path: "nixos/.bashrc" },
    ]);
    expect(systems).toEqual(["macos", "linux", "windows", "nixos", "wsl"]);
  });

  it("computes deterministic ETag and changes when content changes", async () => {
    const a = await computeManifest("macos", [{ path: ".zshrc", content: "v1", source: "macos", storagePath: "macos/.zshrc" }]);
    const b = await computeManifest("macos", [{ path: ".zshrc", content: "v1", source: "macos", storagePath: "macos/.zshrc" }]);
    const c = await computeManifest("macos", [{ path: ".zshrc", content: "v2", source: "macos", storagePath: "macos/.zshrc" }]);
    expect(a.etag).toBe(b.etag);
    expect(a.etag).not.toBe(c.etag);
    expect(a.files[0]?.sha256).toHaveLength(64);
  });

  it("renders POSIX and Windows install scripts with endpoint and system", () => {
    const sh = renderPosixInstallScript("https://sub.divcat.net", "tok123", "macos", "macbook-pro");
    expect(sh).toContain("BUNDLE_URL='https://sub.divcat.net/d/tok123/macos/bundle.tar'");
    expect(sh).toContain("LABEL='macbook-pro'");
    expect(sh).toContain("net.divcat.dotfiles-sync");
    expect(sh).toContain("dotfiles-sync.timer");

    const ps = renderWindowsInstallScript("https://sub.divcat.net", "tok123", "windows", "devbox1");
    expect(ps).toContain("$BundleUrl = 'https://sub.divcat.net/d/tok123/windows/bundle.tar'");
    expect(ps).toContain("Register-ScheduledTask");
    expect(ps).toContain("$LASTEXITCODE -ne 0");
  });
});

describe("dotfiles token API and public sync endpoints", () => {
  it("creates token, serves layered manifest + tar + ETag 304, enforces system scope, rotates and revokes", async () => {
    const env = makeEnv();

    await putFile(env, "common/.gitconfig", "[user]\nname = Alice\n");
    await putFile(env, "common/.zshrc", "export EDITOR=vim\n");
    await putFile(env, "macos/.zshrc", "export EDITOR=nvim\n");
    await putFile(env, "windows/.gitconfig", "[core]\nautocrlf = true\n");

    const createRes = await portalFetch(env, "/ui/api/dotfiles/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "macbook-pro", system: "macos" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { ok: boolean; name: string; system: string };
    expect(created).toEqual({ ok: true, name: "macbook-pro", system: "macos" });

    // List tokens to get the generated sync URLs
    const listRes = await portalFetch(env, "/ui/api/dotfiles/tokens");
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as {
      systems: string[];
      tokens: { name: string; system: string; manifestUrl: string; bundleUrl: string; installSh: string; installPs1: string }[];
    };
    expect(listData.tokens).toHaveLength(1);
    const item = listData.tokens[0]!;
    const tokenMatch = item.manifestUrl.match(/\/d\/([^/]+)\/macos\/manifest\.json$/);
    expect(tokenMatch).toBeTruthy();
    const token = tokenMatch![1]!;
    expect(item.installSh).toContain(`/d/${token}/macos/install.sh`);
    expect(item.installPs1).toContain(`/d/${token}/macos/install.ps1`);

    const badSys = await portalFetch(env, "/ui/api/dotfiles/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "bad", system: "common" }),
    });
    expect(badSys.status).toBe(400);

    const wrongSys = await worker.fetch(
      req(`/d/${token}/windows/manifest.json`),
      env,
    );
    expect(wrongSys.status).toBe(404);

    const manRes = await worker.fetch(
      req(`/d/${token}/macos/manifest.json`),
      env,
    );
    expect(manRes.status).toBe(200);
    const etag = manRes.headers.get("etag");
    expect(etag).toBeTruthy();
    const manifest = (await manRes.json()) as {
      system: string;
      etag: string;
      files: { path: string; source: string }[];
    };
    expect(manifest.system).toBe("macos");
    expect(manifest.files.map((f) => `${f.path}:${f.source}`)).toEqual([
      ".gitconfig:common",
      ".zshrc:macos",
    ]);

    const notMod = await worker.fetch(
      req(`/d/${token}/macos/manifest.json`, {
        headers: { "if-none-match": etag! },
      }),
      env,
    );
    expect(notMod.status).toBe(304);

    const tarRes = await worker.fetch(
      req(`/d/${token}/macos/bundle.tar`),
      env,
    );
    expect(tarRes.status).toBe(200);
    expect(tarRes.headers.get("content-type")).toBe("application/x-tar");
    const tarText = new TextDecoder().decode(await tarRes.arrayBuffer());
    expect(tarText).toContain(".gitconfig");
    expect(tarText).toContain("export EDITOR=nvim");
    expect(tarText).not.toContain("autocrlf = true");

    const tarNotMod = await worker.fetch(
      req(`/d/${token}/macos/bundle.tar`, {
        headers: { "if-none-match": etag! },
      }),
      env,
    );
    expect(tarNotMod.status).toBe(304);

    const shRes = await worker.fetch(req(`/d/${token}/macos/install.sh`), env);
    expect(shRes.status).toBe(200);
    expect(await shRes.text()).toContain(`/d/${token}/macos`);

    const psRes = await worker.fetch(req(`/d/${token}/macos/install.ps1`), env);
    expect(psRes.status).toBe(200);
    expect(await psRes.text()).toContain(`/d/${token}/macos`);

    const rotRes = await portalFetch(env, `/ui/api/dotfiles/tokens/macbook-pro/rotate`, { method: "POST" });
    expect(rotRes.status).toBe(200);

    const listAfterRot = (await (await portalFetch(env, "/ui/api/dotfiles/tokens")).json()) as {
      tokens: { manifestUrl: string }[];
    };
    const newToken = listAfterRot.tokens[0]!.manifestUrl.match(/\/d\/([^/]+)\/macos\/manifest\.json$/)![1]!;
    expect(newToken).not.toBe(token);

    const oldAfterRot = await worker.fetch(
      req(`/d/${token}/macos/manifest.json`),
      env,
    );
    expect(oldAfterRot.status).toBe(404);

    const newAfterRot = await worker.fetch(
      req(`/d/${newToken}/macos/manifest.json`),
      env,
    );
    expect(newAfterRot.status).toBe(200);

    const delRes = await portalFetch(env, `/ui/api/dotfiles/tokens/macbook-pro`, { method: "DELETE" });
    expect(delRes.status).toBe(200);

    const afterDel = await worker.fetch(
      req(`/d/${newToken}/macos/manifest.json`),
      env,
    );
    expect(afterDel.status).toBe(404);
  });
});
