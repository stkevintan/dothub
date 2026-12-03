import { describe, expect, it } from "vitest";
import { parseSubscription, selectNodes } from "../src/subscriptions.js";

const nodes = [
  { name: "HK-1", tags: ["hk", "fast"] },
  { name: "HK-2", tags: ["hk"] },
  { name: "JP", tags: ["jp", "fast"] },
  { name: "US-test", tags: ["us"] },
];
const names = (sel: Parameters<typeof selectNodes>[1]) => selectNodes(nodes, sel).nodes.map((n) => n.name);

describe("selectNodes", () => {
  it("keeps all without a selection, adds names/tags/include, removes exclude", () => {
    expect(names(undefined)).toEqual(["HK-1", "HK-2", "JP", "US-test"]);
    expect(names({ names: ["JP"] })).toEqual(["JP"]);
    expect(names({ tags: ["fast"] })).toEqual(["HK-1", "JP"]);
    expect(names({ tags: ["hk"], exclude: "2$" })).toEqual(["HK-1"]);
    expect(names({ include: "^HK" })).toEqual(["HK-1", "HK-2"]);
    expect(names({ names: ["JP"], include: "^HK", exclude: "2$" })).toEqual(["HK-1", "JP"]);
    expect(names({ exclude: "test" })).toEqual(["HK-1", "HK-2", "JP"]);
    expect(selectNodes(nodes, { names: ["Gone"] }).unknown).toEqual(["Gone"]);
    expect(() => selectNodes(nodes, { include: "(" })).toThrow(/nodes.include: invalid regex/);
  });

  it("parses subscription files strictly", () => {
    expect(parseSubscription("rules: default\nnodes: { names: [A], tags: [hk] }\n")).toEqual({
      rules: "default",
      nodes: { names: ["A"], tags: ["hk"] },
    });
    expect(parseSubscription("")).toEqual({ rules: "default" });
    expect(() => parseSubscription("rules: default\ncolour: red\n")).toThrow();
    expect(() => parseSubscription("rules: ../x\n")).toThrow();
  });
});
