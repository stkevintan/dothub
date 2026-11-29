import { describe, expect, it } from "vitest";
import { upsertSql } from "../scripts/d1-sql.js";
import { memoryD1 } from "./d1.js";
import { FileStore } from "../portal/worker/store.js";

describe("restore/seed SQL", () => {
  it("adds a version only when content changes, continuing the numbering", async () => {
    const db = memoryD1();
    const exec = async (sql: string) => {
      for (const stmt of sql.split(";\n").map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt.replace(/;$/, "")).run();
    };
    const store = new FileStore(db);
    await exec(upsertSql("proxy", "config/rules.yaml", "a: 1\n", "t1", "ci"));
    await exec(upsertSql("proxy", "config/rules.yaml", "a: 1\n", "t2", "ci"));
    expect((await store.get("proxy", "config/rules.yaml"))).toMatchObject({ content: "a: 1\n", version: 1, updated_at: "t1" });

    await store.put("proxy", "config/rules.yaml", "a: 2\n", 1, "me");
    await exec(upsertSql("proxy", "config/rules.yaml", "it's: 'quoted'\n", "t3", "restore"));
    expect(await store.get("proxy", "config/rules.yaml")).toMatchObject({ content: "it's: 'quoted'\n", version: 3, updated_by: "restore" });
    expect((await store.history("proxy", "config/rules.yaml")).map((v) => v.version)).toEqual([3, 2, 1]);
  });
});
