import { createHmac, pbkdf2Sync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Vault } from "../src/bitwarden/client.js";
import {
  b64,
  decryptString,
  encryptBytes,
  encryptString,
  keyBytes,
  masterPasswordHash,
  pbkdf2MasterKey,
  randomKey,
  randomToken,
  stretch,
} from "../src/bitwarden/crypto.js";

describe("bitwarden crypto", () => {
  it("derives master key, login hash and stretched key like Node's primitives", async () => {
    const mk = await pbkdf2MasterKey("hunter2", " Bot@Example.com ", 1000);
    expect(Buffer.from(mk)).toEqual(pbkdf2Sync("hunter2", "bot@example.com", 1000, 32, "sha256"));
    expect(await masterPasswordHash(mk, "hunter2")).toBe(pbkdf2Sync(Buffer.from(mk), "hunter2", 1, 32, "sha256").toString("base64"));
    const s = await stretch(mk);
    const expand = (info: string) => createHmac("sha256", Buffer.from(mk)).update(Buffer.concat([Buffer.from(info), Buffer.from([1])])).digest();
    expect(Buffer.from(s.enc)).toEqual(expand("enc"));
    expect(Buffer.from(s.mac)).toEqual(expand("mac"));
  });

  it("round-trips type-2 strings and rejects tampering or the wrong key", async () => {
    const k = randomKey();
    const enc = await encryptString("päss✓", k);
    expect(enc).toMatch(/^2\.[A-Za-z0-9+/=]+\|[A-Za-z0-9+/=]+\|[A-Za-z0-9+/=]+$/);
    expect(await decryptString(enc, k)).toBe("päss✓");
    const [iv, ct, mac] = enc.slice(2).split("|");
    const flipped = Buffer.from(ct!, "base64");
    flipped[0]! ^= 1;
    await expect(decryptString(`2.${iv}|${flipped.toString("base64")}|${mac}`, k)).rejects.toThrow(/MAC/);
    await expect(decryptString(enc, randomKey())).rejects.toThrow(/MAC/);
    await expect(decryptString("0.abc", k)).rejects.toThrow(/unsupported/);
  });

  it("generates tokens of letters and digits", () => {
    const t = randomToken(40);
    expect(t).toMatch(/^[A-Za-z0-9]{40}$/);
    expect(randomToken(40)).not.toBe(t);
  });
});

/** In-memory stand-in for Warden's endpoints the client uses. */
function fakeServer() {
  const ciphers = new Map<string, Record<string, unknown>>();
  let n = 0;
  const logins: string[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.pathname === "/identity/connect/token") {
      const p = new URLSearchParams(String(init!.body));
      logins.push(p.get("password")!);
      if (p.get("password") !== "HASH" || p.get("grant_type") !== "password") return new Response("{}", { status: 400 });
      return Response.json({ access_token: "AT", expires_in: 3600 });
    }
    if ((init?.headers as Record<string, string>).authorization !== "Bearer AT") return new Response("", { status: 401 });
    if (url.pathname === "/api/sync") return Response.json({ Ciphers: [...ciphers.values()] });
    if (url.pathname === "/api/ciphers" && method === "POST") {
      const id = `c${++n}`;
      const c = { ...JSON.parse(String(init!.body)), id, revisionDate: `r${n}`, deletedDate: null };
      ciphers.set(id, c);
      return Response.json(c);
    }
    const m = url.pathname.match(/^\/api\/ciphers\/([^/]+)(\/delete)?$/);
    if (m && method === "PUT") {
      const old = ciphers.get(m[1]!)!;
      if (m[2]) ciphers.set(m[1]!, { ...old, deletedDate: "now" });
      else {
        const body = JSON.parse(String(init!.body));
        expect(body.lastKnownRevisionDate).toBe(old.revisionDate);
        ciphers.set(m[1]!, { ...old, ...body, id: m[1], revisionDate: `r${++n}` });
      }
      return new Response("", { status: 200 });
    }
    return new Response("", { status: 404 });
  };
  return { ciphers, logins, fetchImpl: fetchImpl as typeof fetch };
}

describe("Vault client", () => {
  const userKey = randomKey();
  const make = (srv: ReturnType<typeof fakeServer>) =>
    new Vault({ server: "https://vault.test/", email: "bot@x", loginHash: "HASH", userKey, deviceId: "d" }, srv.fetchImpl);

  it("creates, lists (names only) and updates items, logging in once", async () => {
    const srv = fakeServer();
    const v = make(srv);
    expect(await v.set("node-home", "pw1")).toEqual({ id: "c1", created: true });
    expect(await v.set("node-home", "aes-256-gcm", "method")).toEqual({ id: "c1", created: false });
    expect(await v.set("node-home", "pw2")).toEqual({ id: "c1", created: false });
    expect(await v.set("node-home", "chacha20-ietf-poly1305", "method")).toEqual({ id: "c1", created: false });
    await v.set("sub-tokens", "t1", "phone");

    const list = await v.list();
    expect(list.map((i) => [i.name, i.hasPassword, i.fields])).toEqual([
      ["node-home", true, ["method"]],
      ["sub-tokens", false, ["phone"]],
    ]);
    const c = srv.ciphers.get("c1") as { login: { password: string }; fields: { value: string; type: number }[] };
    expect(await decryptString(c.login.password, userKey)).toBe("pw2");
    expect(c.fields).toHaveLength(1);
    expect(c.fields[0]!.type).toBe(1);
    expect(await decryptString(c.fields[0]!.value, userKey)).toBe("chacha20-ietf-poly1305");
    expect(srv.logins).toEqual(["HASH"]);
  });

  it("uses an item's own key when it has one and leaves other values untouched", async () => {
    const srv = fakeServer();
    const itemKey = randomKey();
    const otherField = { name: await encryptString("keep", itemKey), value: await encryptString("kept", itemKey), type: 0 };
    srv.ciphers.set("x", {
      id: "x",
      type: 1,
      key: await encryptBytes(keyBytes(itemKey), userKey),
      name: await encryptString("made-in-app", itemKey),
      login: { username: await encryptString("u", itemKey), password: null, uris: null },
      fields: [otherField],
      revisionDate: "r0",
      deletedDate: null,
    });
    const v = make(srv);
    await v.set("made-in-app", "new-pass");
    const c = srv.ciphers.get("x") as { key: string; login: { username: string; password: string }; fields: unknown[] };
    expect(await decryptString(c.login.password, itemKey)).toBe("new-pass");
    expect(await decryptString(c.login.username, itemKey)).toBe("u");
    expect(c.fields).toEqual([otherField]);
  });

  it("skips deleted and unreadable items, refuses ambiguous names, soft-deletes", async () => {
    const srv = fakeServer();
    const v = make(srv);
    await v.set("a", "1");
    srv.ciphers.set("foreign", { id: "foreign", type: 1, name: await encryptString("a", randomKey()), deletedDate: null });
    expect((await v.list()).map((i) => i.name)).toEqual(["a"]);
    expect(await v.remove("a")).toBe(true);
    expect(await v.list()).toEqual([]);
    expect(await v.remove("a")).toBe(false);

    await v.set("dup", "1");
    srv.ciphers.set("dup2", { ...srv.ciphers.get("c2")!, id: "dup2" });
    await expect(v.set("dup", "2")).rejects.toThrow(/2 items are named "dup"/);
  });

  it("reports a failed login without details", async () => {
    const srv = fakeServer();
    const v = new Vault({ server: "https://vault.test", email: "bot@x", loginHash: "WRONG", userKey, deviceId: "d" }, srv.fetchImpl);
    await expect(v.list()).rejects.toThrow(/vault login failed \(400\)/);
  });

  it("b64 handles large inputs", () => {
    expect(b64(new Uint8Array(100_000)).length).toBe(133_336);
  });
});
