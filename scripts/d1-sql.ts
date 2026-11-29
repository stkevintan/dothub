/** SQL for seeding/restoring config files into D1 (see d1-config.ts). */
export const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** SQL that stores `content` as a new version unless it equals the current one. */
export function upsertSql(space: string, path: string, content: string, at: string, by: string): string {
  const key = `space = ${q(space)} AND path = ${q(path)}`;
  return [
    `INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by)`,
    `  SELECT ${q(space)}, ${q(path)}, COALESCE((SELECT MAX(version) FROM file_versions WHERE ${key}), 0) + 1, ${q(content)}, 0, ${q(at)}, ${q(by)}`,
    `  WHERE NOT EXISTS (SELECT 1 FROM files WHERE ${key} AND content = ${q(content)});`,
    `INSERT INTO files (space, path, content, version, updated_at, updated_by)`,
    `  SELECT ${q(space)}, ${q(path)}, ${q(content)}, (SELECT MAX(version) FROM file_versions WHERE ${key}), ${q(at)}, ${q(by)}`,
    `  WHERE NOT EXISTS (SELECT 1 FROM files WHERE ${key} AND content = ${q(content)})`,
    `  ON CONFLICT (space, path) DO UPDATE SET content = excluded.content, version = excluded.version, updated_at = excluded.updated_at, updated_by = excluded.updated_by;`,
  ].join("\n");
}
