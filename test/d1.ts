/** A small D1Database stand-in over node:sqlite, with the real migrations applied. */
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

class Stmt {
  constructor(
    private db: DatabaseSync,
    private sql: string,
    private args: unknown[] = [],
  ) {}
  bind(...args: unknown[]) {
    return new Stmt(this.db, this.sql, args);
  }
  // D1 numbers parameters ?1, ?2…; node:sqlite accepts the same.
  private s() {
    return this.db.prepare(this.sql);
  }
  async all<T>() {
    return { results: this.s().all(...(this.args as never[])) as T[], success: true, meta: {} };
  }
  async first<T>() {
    return (this.s().get(...(this.args as never[])) as T | undefined) ?? null;
  }
  async run() {
    const r = this.s().run(...(this.args as never[]));
    return { success: true, meta: { changes: Number(r.changes) }, results: [] };
  }
}

export function memoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../portal/migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  const d1 = {
    prepare: (sql: string) => new Stmt(db, sql),
    batch: async (stmts: Stmt[]) => {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return d1 as unknown as D1Database;
}
