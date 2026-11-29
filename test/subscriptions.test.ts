import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseSubscription, selectNodes } from "../src/subscriptions.js";

const nodes = ["HK-1", "HK-2", "JP", "US-test"].map((name) => ({ name }));
const names = (sel: Parameters<typeof selectNodes>[1]) => selectNodes(nodes, sel).nodes.map((n) => n.name);

describe("selectNodes", () => {
  it("keeps all without a selection, adds names and include, removes exclude", () => {
    expect(names(undefined)).toEqual(["HK-1", "HK-2", "JP", "US-test"]);
    expect(names({ names: ["JP"] })).toEqual(["JP"]);
    expect(names({ include: "^HK" })).toEqual(["HK-1", "HK-2"]);
    expect(names({ names: ["JP"], include: "^HK", exclude: "2$" })).toEqual(["HK-1", "JP"]);
    expect(names({ exclude: "test" })).toEqual(["HK-1", "HK-2", "JP"]);
    expect(selectNodes(nodes, { names: ["Gone"] }).unknown).toEqual(["Gone"]);
    expect(() => selectNodes(nodes, { include: "(" })).toThrow(/nodes.include: invalid regex/);
  });

  it("parses subscription files strictly", () => {
    expect(parseSubscription("rules: default\nnodes: { names: [A] }\n")).toEqual({ rules: "default", nodes: { names: ["A"] } });
    expect(parseSubscription("")).toEqual({ rules: "default" });
    expect(() => parseSubscription("rules: default\ncolour: red\n")).toThrow();
    expect(() => parseSubscription("rules: ../x\n")).toThrow();
  });
});

describe("render-all", () => {
  const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
  const run = (root: string, out: string, vault: unknown[]) =>
    spawnSync(process.execPath, [tsx, "src/cli.ts", "render-all", "--out", out], {
      env: { ...process.env, CONFIG_ROOT: root },
      input: JSON.stringify(vault),
      encoding: "utf8",
    });
  const setup = (subs: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), "cfg-"));
    cpSync("defaults", root, { recursive: true });
    mkdirSync(join(root, "subscriptions"), { recursive: true });
    for (const [n, body] of Object.entries(subs)) writeFileSync(join(root, "subscriptions", `${n}.yaml`), body);
    return { root, out: mkdtempSync(join(tmpdir(), "out-")) };
  };
  const vault = [
    { name: "node-hk", login: { password: "trojan://pw@hk.example:443#HK" } },
    { name: "node-jp", login: { password: "trojan://pw@jp.example:443#JP" } },
    { name: "sub-phone", login: { password: "A".repeat(32) } },
    { name: "sub-broken", login: { password: "B".repeat(32) } },
  ];

  it("renders each subscription with its own nodes and reports failures and missing tokens", { timeout: 30_000 }, () => {
    const { root, out } = setup({
      phone: "rules: default\nnodes: { names: [HK] }\n",
      broken: "rules: nope\n",
      notoken: "rules: default\n",
    });
    const r = run(root, out, vault);
    expect(r.status, r.stderr).toBe(0);
    const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
    expect(report.subscriptions).toEqual(["broken", "notoken", "phone"]);
    expect(report.ok).toEqual(["phone"]);
    expect(report.failed).toEqual([{ name: "broken", error: 'no rule set "nope"' }]);
    expect(report.skipped).toEqual(["notoken"]);
    expect(Object.keys(report.tokens).sort()).toEqual(["broken", "phone"]);
    expect(report.tokens.phone).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(report)).not.toContain("A".repeat(32));
    const proxies = parse(readFileSync(join(out, "phone", "mihomo.yaml"), "utf8")).proxies.map((p: { name: string }) => p.name);
    expect(proxies).toEqual(["HK"]);
  });

  it("exits 3 when there is nothing to publish", { timeout: 30_000 }, () => {
    const empty = setup({});
    expect(run(empty.root, empty.out, vault).status).toBe(3);
    const noNodes = setup({ phone: "rules: default\n" });
    expect(run(noNodes.root, noNodes.out, [{ name: "sub-phone", login: { password: "A".repeat(32) } }]).status).toBe(3);
  });
});
