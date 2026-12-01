import { describe, expect, it } from "vitest";
import worker, { tokenHash, type Env } from "../worker/index.js";

const TOKEN = "t0ken-0123456789abcdef";
const OTHER = "other-token-0123456789";

async function env(): Promise<Env> {
  const data: Record<string, string> = {
    [`t:${await tokenHash(TOKEN)}`]: "phone",
    [`t:${await tokenHash(OTHER)}`]: "laptop",
    "s:phone:mihomo": "m: phone\n",
    "s:phone:singbox": '{"p":1}',
  };
  return { SUBS: { get: async (k: string) => data[k] ?? null } as unknown as KVNamespace };
}
const get = async (path: string, method = "GET", headers: Record<string, string> = {}) =>
  worker.fetch(new Request("https://sub.test" + path, { method, headers }), await env());

describe("subscription worker", () => {
  it("serves the subscription its token maps to", async () => {
    const r = await get(`/${TOKEN}/singbox`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(await r.text()).toBe('{"p":1}');
    const c = await get(`/${TOKEN}/clash`);
    expect(await c.text()).toBe("m: phone\n");
    expect(c.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''phone.yaml");
    expect(c.headers.get("content-type")).toContain("text/yaml");
  });

  it("shows the config as plain text in a browser instead of downloading it", async () => {
    const r = await get(`/${TOKEN}/mihomo`, "GET", { accept: "text/html,application/xhtml+xml,*/*;q=0.8" });
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(r.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(await r.text()).toBe("m: phone\n");
  });

  it("answers 404 for unknown tokens, short tokens, unknown formats and other paths", async () => {
    for (const p of ["/wrong-token-0123456789/mihomo", "/short/mihomo", `/${TOKEN}/nope`, "/", `/${TOKEN}`, `/${TOKEN}/mihomo/x`])
      expect((await get(p)).status, p).toBe(404);
  });

  it("answers 503 when a mapped subscription has no rendered config, 405 for writes", async () => {
    expect((await get(`/${OTHER}/mihomo`)).status).toBe(503);
    expect((await get(`/${TOKEN}/mihomo`, "POST")).status).toBe(405);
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
