/**
 * Pre-compile Loyalsoldier/clash-rules text files into official sing-box binary `.srs` rule sets
 * using `sing-box rule-set compile`. Run daily by `.github/workflows/build-srs.yml`.
 *
 * Usage:
 *   npx tsx scripts/build-srs.ts --out <dir> [--singbox <path-to-sing-box>]
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listToSingbox, parseClashRuleSet, parseRuleSetFile, tryFastClashPayloadToSingbox } from "../src/lists.js";
import { PRECOMPILED_LOYALSOLDIER_SRS } from "../src/mirror.js";

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function fetchWithRetry(url: string, attempts = 3): Promise<Uint8Array<ArrayBuffer>> {
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      lastErr = e;
      if (i < attempts) await new Promise((r) => setTimeout(r, i * 2000));
    }
  }
  throw lastErr;
}

async function main() {
  const outArg = arg("--out");
  if (!outArg) {
    console.error("usage: npx tsx scripts/build-srs.ts --out <dir> [--singbox <path>]");
    process.exit(2);
  }
  const outDir = resolve(outArg);
  const singboxBin = arg("--singbox") ?? "sing-box";
  const srcDir = resolve("defaults/rule-sets/loyalsoldier");

  const entries = readdirSync(srcDir)
    .filter((f) => f.endsWith(".yaml"))
    .sort();
  const names = entries.map((f) => f.slice(0, -5));
  for (const expected of PRECOMPILED_LOYALSOLDIER_SRS) {
    if (!names.includes(expected)) {
      throw new Error(`PRECOMPILED_LOYALSOLDIER_SRS lists "${expected}" but ${srcDir}/${expected}.yaml is missing`);
    }
  }

  mkdirSync(outDir, { recursive: true });
  const workDir = mkdtempSync(join(tmpdir(), "build-srs-"));
  try {
    let totalBytes = 0;
    for (const file of entries) {
      const name = file.slice(0, -5);
      if (!PRECOMPILED_LOYALSOLDIER_SRS.has(name)) continue;
      const content = readFileSync(join(srcDir, file), "utf8");
      const parsed = parseRuleSetFile(`loyalsoldier/${name}`, content, "rule-sets", "yaml");
      if (parsed.kind !== "remote" || !parsed.mihomo) {
        throw new Error(`loyalsoldier/${name}.yaml must be a remote rule set with a mihomo URL`);
      }

      const buf = await fetchWithRetry(parsed.mihomo);
      const fast = tryFastClashPayloadToSingbox(buf, parsed.behavior);
      const jsonPath = join(workDir, `${name}.json`);
      if (fast) {
        writeFileSync(jsonPath, fast);
      } else {
        const text = new TextDecoder().decode(buf);
        const list = parseClashRuleSet(text, parsed.behavior);
        writeFileSync(jsonPath, listToSingbox(list, { compact: true }), "utf8");
      }

      const srsPath = join(outDir, `${name}.srs`);
      execFileSync(singboxBin, ["rule-set", "compile", "--output", srsPath, jsonPath], { stdio: "inherit" });

      const magic = readFileSync(srsPath).subarray(0, 3);
      if (magic[0] !== 0x53 || magic[1] !== 0x52 || magic[2] !== 0x53) {
        throw new Error(`compiled ${name}.srs does not start with SRS magic bytes`);
      }
      const size = statSync(srsPath).size;
      totalBytes += size;
      console.log(`compiled ${name}.srs (${(size / 1024).toFixed(1)} KB)`);
    }
    console.log(`done: ${PRECOMPILED_LOYALSOLDIER_SRS.size} files, ${(totalBytes / 1024 / 1024).toFixed(2)} MB total`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
