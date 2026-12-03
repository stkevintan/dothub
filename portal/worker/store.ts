/**
 * Config files in D1 (design section 13): one row per file plus an append-only history.
 * Saves use optimistic locking on `version`.
 */
export interface StoredFile {
  path: string;
  content: string;
  version: number;
  updated_at: string;
  updated_by: string;
}

export interface Version {
  version: number;
  deleted: boolean;
  updated_at: string;
  updated_by: string;
}

export class ConflictError extends Error {
  constructor(
    public current: number,
    message?: string,
  ) {
    super(message ?? `the file changed since you opened it (now version ${current}); reload and try again`);
  }
}

/** History kept per file. */
const KEEP = 100;

export class FileStore {
  constructor(
    private db: D1Database,
    private now: () => string = () => new Date().toISOString(),
  ) {}

  async list(space: string): Promise<StoredFile[]> {
    const r = await this.db
      .prepare("SELECT path, content, version, updated_at, updated_by FROM files WHERE space = ?1 ORDER BY path")
      .bind(space)
      .all<StoredFile>();
    return r.results;
  }

  async get(space: string, path: string): Promise<StoredFile | null> {
    return this.db
      .prepare("SELECT path, content, version, updated_at, updated_by FROM files WHERE space = ?1 AND path = ?2")
      .bind(space, path)
      .first<StoredFile>();
  }

  /** Latest version number including deletions, so a recreated file continues the history. */
  private async lastVersion(space: string, path: string): Promise<number> {
    const r = await this.db
      .prepare("SELECT MAX(version) AS v FROM file_versions WHERE space = ?1 AND path = ?2")
      .bind(space, path)
      .first<{ v: number | null }>();
    return r?.v ?? 0;
  }

  /**
   * Save `content` if the stored version is still `baseVersion` (0 = the file must not exist).
   * Returns the new version.
   */
  async put(space: string, path: string, content: string, baseVersion: number, by: string): Promise<number> {
    const cur = await this.get(space, path);
    if ((cur?.version ?? 0) !== baseVersion) throw new ConflictError(cur?.version ?? 0);
    const next = Math.max(baseVersion, await this.lastVersion(space, path)) + 1;
    const at = this.now();
    const upd = cur
      ? this.db
          .prepare("UPDATE files SET content = ?3, version = ?4, updated_at = ?5, updated_by = ?6 WHERE space = ?1 AND path = ?2 AND version = ?7")
          .bind(space, path, content, next, at, by, baseVersion)
      : this.db
          .prepare("INSERT INTO files (space, path, content, version, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
          .bind(space, path, content, next, at, by);
    const [res] = await this.db.batch([
      upd,
      this.db
        .prepare("INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6)")
        .bind(space, path, next, content, at, by),
      this.prune(space, path),
    ]);
    // A concurrent save between our read and the batch: the UPDATE matched nothing.
    if (cur && res!.meta.changes === 0) {
      await this.db.prepare("DELETE FROM file_versions WHERE space = ?1 AND path = ?2 AND version = ?3").bind(space, path, next).run();
      throw new ConflictError((await this.get(space, path))?.version ?? 0);
    }
    return next;
  }

  async delete(space: string, path: string, baseVersion: number, by: string): Promise<void> {
    const cur = await this.get(space, path);
    if (!cur) throw new ConflictError(0);
    if (cur.version !== baseVersion) throw new ConflictError(cur.version);
    const at = this.now();
    await this.db.batch([
      this.db.prepare("DELETE FROM files WHERE space = ?1 AND path = ?2 AND version = ?3").bind(space, path, baseVersion),
      this.db
        .prepare("INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by) VALUES (?1, ?2, ?3, NULL, 1, ?4, ?5)")
        .bind(space, path, cur.version + 1, at, by),
    ]);
  }

  /** Rename `from` to `to` when `from` is still at `baseVersion` and `to` does not exist. */
  async rename(space: string, from: string, to: string, baseVersion: number, by: string): Promise<number> {
    const cur = await this.get(space, from);
    if (!cur) throw new ConflictError(0);
    if (cur.version !== baseVersion) throw new ConflictError(cur.version);
    const dest = await this.get(space, to);
    if (dest) throw new ConflictError(dest.version, `${to} already exists`);
    const nextDest = (await this.lastVersion(space, to)) + 1;
    const at = this.now();
    const [del] = await this.db.batch([
      this.db.prepare("DELETE FROM files WHERE space = ?1 AND path = ?2 AND version = ?3").bind(space, from, baseVersion),
      this.db
        .prepare("INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by) VALUES (?1, ?2, ?3, NULL, 1, ?4, ?5)")
        .bind(space, from, cur.version + 1, at, by),
      this.db
        .prepare("INSERT INTO files (space, path, content, version, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
        .bind(space, to, cur.content, nextDest, at, by),
      this.db
        .prepare("INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6)")
        .bind(space, to, nextDest, cur.content, at, by),
      this.prune(space, to),
    ]);
    if (del!.meta.changes === 0) {
      await this.db.batch([
        this.db.prepare("DELETE FROM files WHERE space = ?1 AND path = ?2 AND version = ?3").bind(space, to, nextDest),
        this.db.prepare("DELETE FROM file_versions WHERE space = ?1 AND path = ?2 AND version = ?3").bind(space, to, nextDest),
        this.db.prepare("DELETE FROM file_versions WHERE space = ?1 AND path = ?2 AND version = ?3").bind(space, from, cur.version + 1),
      ]);
      throw new ConflictError((await this.get(space, from))?.version ?? 0);
    }
    return nextDest;
  }

  /** Atomically rename a batch of files (used for folder renames). */
  async renameMany(space: string, moves: { from: string; to: string; version: number; content: string }[], by: string): Promise<number> {
    if (!moves.length) return 0;
    const at = this.now();
    const deleteStmts: D1PreparedStatement[] = [];
    const insertStmts: D1PreparedStatement[] = [];
    for (const m of moves) {
      const nextDest = (await this.lastVersion(space, m.to)) + 1;
      deleteStmts.push(
        this.db.prepare("DELETE FROM files WHERE space = ?1 AND path = ?2 AND version = ?3").bind(space, m.from, m.version),
        this.db
          .prepare("INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by) VALUES (?1, ?2, ?3, NULL, 1, ?4, ?5)")
          .bind(space, m.from, m.version + 1, at, by),
      );
      insertStmts.push(
        this.db
          .prepare("INSERT INTO files (space, path, content, version, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
          .bind(space, m.to, m.content, nextDest, at, by),
        this.db
          .prepare("INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6)")
          .bind(space, m.to, nextDest, m.content, at, by),
        this.prune(space, m.to),
      );
    }
    await this.db.batch([...deleteStmts, ...insertStmts]);
    return moves.length;
  }

  /** Atomically delete a batch of files (used for folder deletes), keeping history. */
  async deleteMany(space: string, targets: { path: string; version: number }[], by: string): Promise<number> {
    if (!targets.length) return 0;
    const at = this.now();
    const stmts: D1PreparedStatement[] = [];
    for (const t of targets) {
      stmts.push(
        this.db.prepare("DELETE FROM files WHERE space = ?1 AND path = ?2 AND version = ?3").bind(space, t.path, t.version),
        this.db
          .prepare("INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by) VALUES (?1, ?2, ?3, NULL, 1, ?4, ?5)")
          .bind(space, t.path, t.version + 1, at, by),
      );
    }
    await this.db.batch(stmts);
    return targets.length;
  }

  async history(space: string, path: string): Promise<Version[]> {
    const r = await this.db
      .prepare("SELECT version, deleted, updated_at, updated_by FROM file_versions WHERE space = ?1 AND path = ?2 ORDER BY version DESC")
      .bind(space, path)
      .all<{ version: number; deleted: number; updated_at: string; updated_by: string }>();
    return r.results.map((v) => ({ ...v, deleted: !!v.deleted }));
  }

  async version(space: string, path: string, version: number): Promise<string | null> {
    const r = await this.db
      .prepare("SELECT content FROM file_versions WHERE space = ?1 AND path = ?2 AND version = ?3 AND deleted = 0")
      .bind(space, path, version)
      .first<{ content: string }>();
    return r?.content ?? null;
  }

  private prune(space: string, path: string) {
    return this.db
      .prepare(
        `DELETE FROM file_versions WHERE space = ?1 AND path = ?2 AND version NOT IN
           (SELECT version FROM file_versions WHERE space = ?1 AND path = ?2 ORDER BY version DESC LIMIT ${KEEP})`,
      )
      .bind(space, path);
  }
}
