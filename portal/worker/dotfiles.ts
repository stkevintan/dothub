/**
 * D1 store + Portal API + public sync handler for per-system dotfiles.
 *
 * Portal API (Access-protected, under /ui/api/dotfiles):
 *   GET    /ui/api/dotfiles/tokens              List sync tokens + discovered systems + install cmds
 *   POST   /ui/api/dotfiles/tokens              Create sync token { name, system }
 *   POST   /ui/api/dotfiles/tokens/:name/rotate Rotate sync token secret
 *   DELETE /ui/api/dotfiles/tokens/:name        Revoke sync token
 *
 * Public sync endpoints (token-authenticated, under /d/<token>/<system>/...):
 *   GET /d/<token>/<system>/manifest.json       Merged file list + SHA-256 + ETag (304 supported)
 *   GET /d/<token>/<system>/bundle.tar          Merged tar archive + ETag (304 supported)
 *   GET /d/<token>/<system>/install.sh          One-line macOS / Linux silent-sync installer
 *   GET /d/<token>/<system>/install.ps1         One-line Windows silent-sync installer
 */
import { decryptText, encryptText, randomToken, sha256Hex } from "../../src/crypto.js";
import {
  computeManifest,
  discoverSystems,
  isValidSystem,
  renderPosixInstallScript,
  renderWindowsInstallScript,
  resolveSystemFiles,
  TOKEN_NAME,
} from "../../src/dotfiles.js";
import { FileStore } from "./store.js";
import { tar } from "./tar.js";

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS } });

export interface DotfilesTokenRow {
  name: string;
  system: string;
  token_hash: string;
  token_enc: string;
  updated_at: string;
  updated_by: string;
}

export class DotfilesTokenStore {
  constructor(private db: D1Database) {}

  async list(): Promise<DotfilesTokenRow[]> {
    const r = await this.db
      .prepare("SELECT name, system, token_hash, token_enc, updated_at, updated_by FROM dotfiles_tokens ORDER BY name")
      .all<DotfilesTokenRow>();
    return r.results;
  }

  async get(name: string): Promise<DotfilesTokenRow | null> {
    return (
      (await this.db
        .prepare("SELECT name, system, token_hash, token_enc, updated_at, updated_by FROM dotfiles_tokens WHERE name = ?1")
        .bind(name)
        .first<DotfilesTokenRow>()) ?? null
    );
  }

  async findByTokenHash(hash: string): Promise<DotfilesTokenRow | null> {
    return (
      (await this.db
        .prepare("SELECT name, system, token_hash, token_enc, updated_at, updated_by FROM dotfiles_tokens WHERE token_hash = ?1")
        .bind(hash)
        .first<DotfilesTokenRow>()) ?? null
    );
  }

  async create(secret: string, name: string, system: string, by: string): Promise<string> {
    const token = randomToken(32);
    const hash = await sha256Hex(token);
    const enc = await encryptText(secret, token);
    const at = new Date().toISOString();
    const r = await this.db
      .prepare(
        "INSERT OR IGNORE INTO dotfiles_tokens (name, system, token_hash, token_enc, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
      )
      .bind(name, system, hash, enc, at, by)
      .run();
    if (!r.meta.changes) throw new Error(`token "${name}" already exists`);
    return token;
  }

  async rotate(secret: string, name: string, by: string): Promise<string | null> {
    const token = randomToken(32);
    const hash = await sha256Hex(token);
    const enc = await encryptText(secret, token);
    const at = new Date().toISOString();
    const r = await this.db
      .prepare("UPDATE dotfiles_tokens SET token_hash = ?1, token_enc = ?2, updated_at = ?3, updated_by = ?4 WHERE name = ?5")
      .bind(hash, enc, at, by, name)
      .run();
    return r.meta.changes ? token : null;
  }

  async remove(name: string): Promise<boolean> {
    const r = await this.db.prepare("DELETE FROM dotfiles_tokens WHERE name = ?1").bind(name).run();
    return Boolean(r.meta.changes);
  }
}

export async function dotfilesTokensApi(
  req: Request,
  route: string,
  secret: string,
  baseUrl: string,
  store: FileStore,
  tokens: DotfilesTokenStore,
  who: string,
): Promise<Response> {
  const base = baseUrl.replace(/\/+$/, "");

  if (route === "/dotfiles/tokens" && req.method === "GET") {
    const [files, rows] = await Promise.all([store.list("dotfiles"), tokens.list()]);
    const systems = discoverSystems(files);
    const items = await Promise.all(
      rows.map(async (r) => {
        const tok = await decryptText(secret, r.token_enc);
        const prefix = `${base}/d/${encodeURIComponent(tok)}/${encodeURIComponent(r.system)}`;
        return {
          name: r.name,
          system: r.system,
          updated_at: r.updated_at,
          updated_by: r.updated_by,
          installSh: `curl -fsSL ${prefix}/install.sh | sh`,
          installPs1: `irm ${prefix}/install.ps1 | iex`,
          bundleUrl: `${prefix}/bundle.tar`,
          manifestUrl: `${prefix}/manifest.json`,
        };
      }),
    );
    return json({ systems, tokens: items });
  }

  if (route === "/dotfiles/tokens" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as { name?: unknown; system?: unknown } | null;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const system = typeof body?.system === "string" ? body.system.trim().toLowerCase() : "";
    if (!TOKEN_NAME.test(name)) return json({ error: "token name must match [a-zA-Z0-9._-] (1-64 chars)" }, 400);
    if (!isValidSystem(system)) return json({ error: "system must be a lowercase slug (e.g. macos, linux, windows; not common)" }, 400);
    try {
      await tokens.create(secret, name, system, who);
      return json({ ok: true, name, system }, 201);
    } catch (e) {
      const msg = (e as Error).message;
      return json({ error: msg }, msg.includes("already exists") ? 409 : 400);
    }
  }

  const m = route.match(/^\/dotfiles\/tokens\/([^/]+)(\/rotate)?$/);
  if (!m) return json({ error: "not found" }, 404);
  const name = decodeURIComponent(m[1]!);

  if (m[2] === "/rotate" && req.method === "POST") {
    const rotated = await tokens.rotate(secret, name, who);
    return rotated ? json({ ok: true }) : json({ error: "token not found" }, 404);
  }
  if (!m[2] && req.method === "DELETE") {
    const ok = await tokens.remove(name);
    return ok ? json({ ok: true }) : json({ error: "token not found" }, 404);
  }
  return json({ error: "method not allowed" }, 405);
}

/** Public token-authenticated dotfiles sync handler: /d/<token>/<system>/<artifact> */
export async function handleDotfilesSync(req: Request, url: URL, db: D1Database, baseUrl: string): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 4 || parts[0] !== "d") return new Response("not found", { status: 404 });
  const [, rawToken, rawSystem, artifact] = parts as [string, string, string, string];
  const token = decodeURIComponent(rawToken);
  const system = decodeURIComponent(rawSystem);
  if (token.length < 16 || token.length > 128 || !isValidSystem(system)) return new Response("not found", { status: 404 });

  const row = await new DotfilesTokenStore(db).findByTokenHash(await sha256Hex(token));
  if (!row || row.system !== system) return new Response("not found", { status: 404 });

  const baseHeaders = { "x-robots-tag": "noindex", "cache-control": "no-cache" };

  if (artifact === "install.sh") {
    const body = renderPosixInstallScript(baseUrl || url.origin, token, system, row.name);
    return new Response(req.method === "HEAD" ? null : body, {
      headers: { "content-type": "text/x-shellscript; charset=utf-8", ...baseHeaders },
    });
  }
  if (artifact === "install.ps1") {
    const body = renderWindowsInstallScript(baseUrl || url.origin, token, system, row.name);
    return new Response(req.method === "HEAD" ? null : body, {
      headers: { "content-type": "text/plain; charset=utf-8", ...baseHeaders },
    });
  }

  if (artifact !== "manifest.json" && artifact !== "bundle.tar") return new Response("not found", { status: 404 });

  const allFiles = await new FileStore(db).list("dotfiles");
  const resolved = resolveSystemFiles(allFiles, system);
  const manifest = await computeManifest(system, resolved);

  const inm = req.headers.get("if-none-match");
  if (inm && inm.split(",").map((s) => s.trim()).some((t) => t === manifest.etag || t === `W/${manifest.etag}`)) {
    return new Response(null, { status: 304, headers: { etag: manifest.etag, ...baseHeaders } });
  }

  if (artifact === "manifest.json") {
    return new Response(req.method === "HEAD" ? null : JSON.stringify(manifest, null, 2), {
      headers: { "content-type": "application/json; charset=utf-8", etag: manifest.etag, ...baseHeaders },
    });
  }

  const archive = tar(resolved.map((f) => ({ path: f.path, content: f.content })));
  return new Response(req.method === "HEAD" ? null : archive, {
    headers: {
      "content-type": "application/x-tar",
      "content-disposition": `attachment; filename="dotfiles-${system}.tar"`,
      etag: manifest.etag,
      ...baseHeaders,
    },
  });
}
