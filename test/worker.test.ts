import { describe, expect, it } from "vitest";
import worker, { tokenOk, type Env } from "../worker/index.js";

const TOKEN = "t0ken-0123456789abcdef";
const kv = (data: Record<string, string>) => ({ get: async (k: string) => data[k] ?? null }) as unknown as KVNamespace;
const env = (data: Record<string, string> = { mihomo: "m: 1\n", singbox: "{}" }): Env => ({
  SUBS: kv(data),
  SUB_TOKENS: `short, ${TOKEN} ,other-token-0123456789`,
  PROFILE_NAME: "my sub",
});
const get = (path: string, e = env(), method = "GET") =>
  worker.fetch(new Request("https://sub.test" + path, { method }), e);

describe("worker", () => {
  it("serves each format with a valid token", async () => {
    const r = await get(`/${TOKEN}/singbox`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(await r.text()).toBe("{}");
    const c = await get(`/${TOKEN}/clash`);
    expect(await c.text()).toBe("m: 1\n");
    expect(c.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''my%20sub.yaml");
  });

  it("answers 404 for bad tokens, short tokens, unknown formats and other paths", async () => {
    for (const p of ["/wrong-token-0123456789/mihomo", "/short/mihomo", `/${TOKEN}/nope`, "/", `/${TOKEN}`, `/${TOKEN}/mihomo/x`])
      expect((await get(p)).status, p).toBe(404);
  });

  it("answers 503 before the first render and 405 for writes", async () => {
    expect((await get(`/${TOKEN}/mihomo`, env({}))).status).toBe(503);
    expect((await get(`/${TOKEN}/mihomo`, env(), "POST")).status).toBe(405);
  });

  it("rejects everything when no token is configured", async () => {
    expect(await tokenOk(TOKEN, undefined)).toBe(false);
    expect(await tokenOk("", "")).toBe(false);
  });
});
