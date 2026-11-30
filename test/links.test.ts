import { describe, expect, it } from "vitest";
import { parseShareLink } from "../src/links.js";
import { NoNodesError, render, vaultNodes } from "../src/render/index.js";
import { fakeLookup, vaultLookup } from "../src/secrets.js";
import { parse } from "yaml";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const b64url = (s: string) => Buffer.from(s).toString("base64url");

describe("parseShareLink", () => {
  it("ss: SIP002 base64url, percent-encoded SS2022, legacy, IPv6", () => {
    expect(parseShareLink(`ss://${b64url("aes-256-gcm:p@ss:w")}@home.example.com:33851#Home%20SS`)).toEqual({
      name: "Home SS", type: "ss", server: "home.example.com", port: 33851, method: "aes-256-gcm", password: "p@ss:w",
    });
    expect(parseShareLink(`ss://2022-blake3-aes-128-gcm:${encodeURIComponent("AAAA/+==")}@1.2.3.4:443#x`)).toMatchObject({
      method: "2022-blake3-aes-128-gcm", password: "AAAA/+==",
    });
    expect(parseShareLink(`ss://${b64("chacha20-ietf-poly1305:pw@h.example:8388")}`, "fallback")).toMatchObject({
      name: "fallback", server: "h.example", port: 8388, method: "chacha20-ietf-poly1305", password: "pw",
    });
    expect(parseShareLink(`ss://${b64url("aes-128-gcm:pw")}@[2001:db8::1]:8388#v6`).server).toBe("2001:db8::1");
    expect(() => parseShareLink(`ss://${b64url("aes-128-gcm:pw")}@h:1?plugin=obfs-local#p`)).toThrow(/plugins/);
  });

  it("trojan with defaults and ws", () => {
    expect(parseShareLink("trojan://se%23cret@azure.example.com:443#Azure")).toEqual({
      name: "Azure", type: "trojan", server: "azure.example.com", port: 443, password: "se#cret", tls: { sni: "azure.example.com" },
    });
    expect(parseShareLink("trojan://pw@h.example:8443?sni=s.example&allowInsecure=1&type=ws&path=%2Fws&host=w.example#t")).toMatchObject({
      port: 8443, tls: { sni: "s.example", insecure: true }, transport: { type: "ws", path: "/ws", host: "w.example" },
    });
  });

  it("vless reality and grpc", () => {
    expect(
      parseShareLink("vless://11111111-2222-4333-8444-555555555555@hk.example:443?security=reality&sni=www.microsoft.com&fp=chrome&pbk=PUB&sid=ab12&flow=xtls-rprx-vision&type=tcp#HK"),
    ).toEqual({
      name: "HK", type: "vless", server: "hk.example", port: 443, uuid: "11111111-2222-4333-8444-555555555555", flow: "xtls-rprx-vision",
      tls: { sni: "www.microsoft.com", fingerprint: "chrome" }, reality: { public_key: "PUB", short_id: "ab12" },
    });
    expect((parseShareLink("vless://u@h.example:443?security=tls&type=grpc&serviceName=svc#g") as { transport?: unknown }).transport).toEqual({ type: "grpc", service_name: "svc" });
  });

  it("vmess v2 JSON", () => {
    const j = { v: "2", ps: "VM", add: "v.example", port: "443", id: "uuid-1", net: "ws", path: "/p", host: "h.example", tls: "tls", sni: "s.example" };
    expect(parseShareLink(`vmess://${b64(JSON.stringify(j))}`)).toEqual({
      name: "VM", type: "vmess", server: "v.example", port: 443, uuid: "uuid-1", tls: { sni: "s.example" }, transport: { type: "ws", path: "/p", host: "h.example" },
    });
  });

  it("hysteria2 / hy2 and tuic", () => {
    expect(parseShareLink("hy2://pw@jp.example:8443?sni=jp.example&obfs=salamander&obfs-password=op&insecure=1#JP")).toEqual({
      name: "JP", type: "hysteria2", server: "jp.example", port: 8443, password: "pw", obfs: { type: "salamander", password: "op" }, tls: { sni: "jp.example", insecure: true },
    });
    expect(parseShareLink("tuic://uuid:pw@t.example:443?congestion_control=bbr&alpn=h3&sni=t.example#T")).toEqual({
      name: "T", type: "tuic", server: "t.example", port: 443, uuid: "uuid", password: "pw", congestion_control: "bbr", tls: { sni: "t.example", alpn: ["h3"] },
    });
  });

  it("errors never echo the link", () => {
    for (const bad of ["nope", "wireguard://secret@h:1#x", "trojan://secret@h:99999#x", "ss://%%%secret", "vmess://secret"]) {
      let msg = "";
      try {
        parseShareLink(bad);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg, bad).not.toBe("");
      expect(msg).not.toContain("secret");
    }
  });
});

describe("vault nodes in render", () => {
  const sources = (nodesYaml: string) => ({
    nodesYaml,
    rulesYaml: "groups: [{ name: Proxy, type: select, include: '.*' }]\nfinal: Proxy\n",
    mihomoBaseYaml: "",
    singboxBaseJson: "{}",
  });

  it("collects prefixed items, names them, and reports bad ones by item", () => {
    const links = [
      { item: "node-home", link: `ss://${b64url("aes-256-gcm:pw")}@home.example:1#Home` },
      { item: "node-azure", link: "trojan://pw@azure.example:443" },
      { item: "sub-tokens", link: "not a link" },
    ];
    const out = render(sources("vault_nodes: { prefix: node- }\n"), vaultLookup([]), links);
    expect(parse(out.mihomo).proxies.map((p: { name: string }) => p.name)).toEqual(["azure", "Home"]);
    const warnings: string[] = [];
    expect(vaultNodes("node-", [{ item: "node-bad", link: "wireguard://secret@h:1" }, { item: "node-ok", link: "trojan://p@o.example:443#OK" }], warnings).map((n) => n.name)).toEqual(["OK"]);
    expect(warnings).toEqual(['vault item "node-bad" skipped: unsupported link type "wireguard"']);
    expect(warnings.join()).not.toContain("secret");
  });

  it("says clearly when the vault has no nodes yet", () => {
    expect(() => render(sources("vault_nodes: { prefix: node- }\n"), vaultLookup([]), [])).toThrow(NoNodesError);
  });

  it("defaults to vault nodes with prefix node- when there is no nodes.yaml", () => {
    const out = render(sources(""), vaultLookup([]), [{ item: "node-azure", link: "trojan://pw@azure.example:443" }]);
    expect(parse(out.mihomo).proxies.map((p: { name: string }) => p.name)).toEqual(["azure"]);
  });

  it("uses a placeholder node with fake secrets", () => {
    const out = render(sources("vault_nodes: { prefix: node- }\n"), fakeLookup);
    expect(parse(out.mihomo).proxies.map((p: { name: string }) => p.name)).toEqual(["vault-node"]);
  });
});
