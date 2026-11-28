/** Minimal read-only GitHub client for the portal (M1). */
export interface RepoConfig {
  /** owner/name */
  repo: string;
  /** Editable path prefixes; "" means the whole repo. */
  paths: string[];
  branch?: string;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Fetch = typeof fetch;

export class GitHub {
  constructor(
    private token: string,
    private fetchImpl: Fetch = fetch,
  ) {}

  private async get<T>(path: string): Promise<T> {
    const r = await this.fetchImpl(`https://api.github.com${path}`, {
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "cfg-portal",
      },
    });
    if (r.status === 404) throw new HttpError(404, "not found");
    if (!r.ok) throw new HttpError(502, `GitHub answered ${r.status}`);
    return (await r.json()) as T;
  }

  async tree(repo: string, ref: string): Promise<{ path: string; sha: string; size: number }[]> {
    const t = await this.get<{ tree: { path: string; type: string; sha: string; size?: number }[]; truncated: boolean }>(
      `/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    );
    return t.tree.filter((e) => e.type === "blob").map((e) => ({ path: e.path, sha: e.sha, size: e.size ?? 0 }));
  }

  async file(repo: string, path: string, ref: string): Promise<{ content: string; sha: string }> {
    const f = await this.get<{ type: string; content?: string; encoding?: string; sha: string }>(
      `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`,
    );
    if (f.type !== "file" || f.encoding !== "base64" || f.content === undefined) throw new HttpError(400, "not a text file");
    const bytes = Uint8Array.from(atob(f.content.replace(/\n/g, "")), (c) => c.charCodeAt(0));
    return { content: new TextDecoder("utf-8", { fatal: false }).decode(bytes), sha: f.sha };
  }
}

/** True when `path` is a normal relative path inside one of the editable prefixes. */
export function editable(cfg: RepoConfig, path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\") || path.split("/").some((s) => s === "" || s === "." || s === ".."))
    return false;
  return cfg.paths.some((p) => p === "" || path.startsWith(p.endsWith("/") ? p : p + "/") || path === p);
}
