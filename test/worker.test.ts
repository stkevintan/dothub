import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { encryptJson, encryptText, sha256Hex } from "../src/crypto.js";
import worker, { tokenHash, type Env } from "../worker/index.js";
import { memoryD1 } from "./d1.js";

const KEY = "test-encryption-key-for-worker-tests";
const TOKEN = "t0ken-0123456789abcdef";
const BROKEN = "broken-token-0123456789";

const readDefault = (p: string) => readFileSync(new URL(`../defaults/${p}`, import.meta.url), "utf8");

async function makeEnv(): Promise<Env> {
  const db = memoryD1();
  const seedFile = (path: string, content: string) =>
    db.prepare("INSERT INTO files VALUES ('proxy', ?1, ?2, 1, 't', 'seed')").bind(path, content).run();
  await seedFile("base/mihomo.yaml", readDefault("base/mihomo.yaml"));
  await seedFile("base/singbox.json", readDefault("base/singbox.json"));
  await seedFile("rules/default.yaml", readDefault("rules/default.yaml"));
  for (const rs of ["private", "ads", "geosite-cn", "geoip-cn"]) {
    await seedFile(`rule-sets/${rs}.yaml`, readDefault(`rule-sets/${rs}.yaml`));
  }
  await seedFile("rule-sets/my-work.yaml", "type: local\ndomain_suffix:\n  - work.example\n");

  const nodeEnc = await encryptJson(KEY, {
    name: "HK-1",
    type: "trojan",
    server: "hk.example",
    port: 443,
    password: "secret-password",
    tls: { sni: "hk.example" },
  });
  await db
    .prepare(
      "INSERT INTO proxy_nodes (id, name, type, server, port, tags, enabled, config_enc, updated_at, updated_by) VALUES ('n1', 'HK-1', 'trojan', 'hk.example', 443, '[\"hk\"]', 1, ?1, 't', 'seed')",
    )
    .bind(nodeEnc)
    .run();

  await db
    .prepare(
      "INSERT INTO proxy_subscriptions (name, rules, nodes_json, token_hash, token_enc, version, updated_at, updated_by) VALUES ('phone', 'default', NULL, ?1, ?2, 1, 't', 'seed')",
    )
    .bind(await sha256Hex(TOKEN), await encryptText(KEY, TOKEN))
    .run();

  await db
    .prepare(
      "INSERT INTO proxy_subscriptions (name, rules, nodes_json, token_hash, token_enc, version, updated_at, updated_by) VALUES ('broken', 'missing-rules', NULL, ?1, ?2, 1, 't', 'seed')",
    )
    .bind(await sha256Hex(BROKEN), await encryptText(KEY, BROKEN))
    .run();

  return {
    DB: db,
    ENCRYPTION_KEY: KEY,
    SUB_BASE_URL: "https://sub.test",
    ASSETS: { fetch: async () => new Response("<html>") } as unknown as Fetcher,
    ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
    ACCESS_AUD: "aud",
    ALLOWED_EMAILS: "me@example.com",
    SPACES: "[]",
  };
}

const get = async (path: string, method = "GET", headers: Record<string, string> = {}) =>
  worker.fetch(new Request("https://sub.test" + path, { method, headers }), await makeEnv());

describe("unified subscription worker", () => {
  it("renders subscriptions live from D1 for sing-box and mihomo/clash", async () => {
    const r = await get(`/${TOKEN}/singbox`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
    const sb = JSON.parse(await r.text());
    expect(sb.outbounds.some((o: { tag?: string }) => o.tag === "HK-1")).toBe(true);

    const c = await get(`/${TOKEN}/clash`);
    expect(c.status).toBe(200);
    expect(c.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''phone.yaml");
    expect(c.headers.get("content-type")).toContain("text/yaml");
    expect(await c.text()).toContain("name: HK-1");
  });

  it("shows the config as plain text in a browser instead of downloading it", async () => {
    const r = await get(`/${TOKEN}/mihomo`, "GET", { accept: "text/html,application/xhtml+xml,*/*;q=0.8" });
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(r.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(await r.text()).toContain("name: HK-1");
  });

  it("serves local rule-set lists under /<token>/lists/<name>.json|.list", async () => {
    const j = await get(`/${TOKEN}/lists/my-work.json`);
    expect(j.status).toBe(200);
    expect(JSON.parse(await j.text())).toEqual({ version: 3, rules: [{ domain_suffix: ["work.example"] }] });
    const l = await get(`/${TOKEN}/lists/my-work.list`);
    expect(l.status).toBe(200);
    expect(await l.text()).toContain("DOMAIN-SUFFIX,work.example");
    expect((await get(`/wrong-token-0123456789/lists/my-work.json`)).status).toBe(404);
  });

  it("answers 404 for unknown tokens, short tokens, unknown formats and other paths", async () => {
    for (const p of ["/wrong-token-0123456789/mihomo", "/short/mihomo", `/${TOKEN}/nope`, "/", `/${TOKEN}`, `/${TOKEN}/mihomo/x`, "/keys/servers"])
      expect((await get(p)).status, p).toBe(404);
  });

  it("answers 500 when a subscription fails to render, 405 for writes", async () => {
    expect((await get(`/${BROKEN}/mihomo`)).status).toBe(500);
    expect((await get(`/${TOKEN}/mihomo`, "POST")).status).toBe(405);
  });

  it("routes /ui and /ui/* directly to the portal Access gate", async () => {
    for (const p of ["/ui", "/ui/", "/ui/api/spaces"]) {
      const r = await get(p);
      expect(r.status, p).toBe(403);
    }
    for (const p of ["/UI/", "/uix", "//ui/", "/x/ui/"]) {
      const r = await get(p);
      expect(r.status, p).toBe(404);
    }
  });

  it("hashes tokens with SHA-256 (hex)", async () => {
    expect(await tokenHash("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("rule-file mirror", () => {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  const fake = (status: number) => {
    globalThis.fetch = (async (u: string) => (calls.push(String(u)), new Response(status === 200 ? "SRS" : "x", { status }))) as typeof fetch;
  };

  it("serves allowed rule files from raw.githubusercontent.com", async () => {
    fake(200);
    try {
      const r = await get("/gh/MetaCubeX/meta-rules-dat/sing/geo/geosite/tld-!cn.srs");
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("SRS");
      expect(calls.at(-1)).toBe("https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/tld-!cn.srs");
      fake(404);
      expect((await get("/gh/MetaCubeX/meta-rules-dat/sing/geo/geosite/nope.srs")).status).toBe(404);
      fake(500);
      expect((await get("/gh/MetaCubeX/meta-rules-dat/sing/geo/geosite/cn.srs")).status).toBe(502);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("refuses other repositories, file types and path tricks without fetching", async () => {
    calls.length = 0;
    fake(200);
    try {
      for (const p of [
        "/gh/someone/else/main/x.srs",
        "/gh/MetaCubeX/meta-rules-dat/sing/geo/geosite/cn.exe",
        "/gh/MetaCubeX/meta-rules-dat/sing/../../../x.srs",
        "/gh/MetaCubeX/meta-rules-dat/x.srs",
        "/gh/",
      ])
        expect((await get(p)).status, p).toBe(404);
      expect(calls).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("pre-compiled /srs/ static assets", () => {
  it("serves GET and HEAD from ASSETS and rejects invalid paths", async () => {
    const seen: string[] = [];
    const baseEnv = await makeEnv();
    const envWithAssets = {
      ...baseEnv,
      ASSETS: {
        async fetch(req: Request) {
          seen.push(`${req.method} ${new URL(req.url).pathname}`);
          if (new URL(req.url).pathname === "/srs/loyalsoldier/reject.srs") {
            return new Response(req.method === "HEAD" ? null : new Uint8Array([0x53, 0x52, 0x53, 0x03]), { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
      },
    };
    const r = await worker.fetch(new Request("https://sub.test/srs/loyalsoldier/reject.srs"), envWithAssets as never);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/octet-stream");
    expect(r.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(new Uint8Array([0x53, 0x52, 0x53, 0x03]));

    const h = await worker.fetch(new Request("https://sub.test/srs/loyalsoldier/reject.srs", { method: "HEAD" }), envWithAssets as never);
    expect(h.status).toBe(200);
    expect(await h.text()).toBe("");

    expect((await worker.fetch(new Request("https://sub.test/srs/loyalsoldier/missing.srs"), envWithAssets as never)).status).toBe(404);
    for (const bad of ["/srs/loyalsoldier/reject.json", "/srs/../index.html", "/srs/loyalsoldier/../../x.srs", "/srs/"]) {
      expect((await worker.fetch(new Request(`https://sub.test${bad}`), envWithAssets as never)).status, bad).toBe(404);
    }
    expect(seen).toEqual([
      "GET /srs/loyalsoldier/reject.srs",
      "HEAD /srs/loyalsoldier/reject.srs",
      "GET /srs/loyalsoldier/missing.srs",
    ]);
  });
});
