/** Minimal read-only GitHub client for the portal (M1). */
export interface RepoConfig {
  /** owner/name */
  repo: string;
  /** Editable path prefixes; "" means the whole repo. */
  paths: string[];
  branch?: string;
}

export interface Run {
  id: number;
  status: string;
  conclusion: string | null;
  event: string;
  created_at: string;
  updated_at: string;
  html_url: string;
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

  private async get<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const r = await this.fetchImpl(`https://api.github.com${path}`, {
      method: init.method ?? "GET",
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "cfg-portal",
      },
    });
    if (r.status === 404) throw new HttpError(404, "not found");
    if (!r.ok) throw new HttpError(502, `GitHub answered ${r.status}`);
    const text = await r.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Start a workflow run (workflow_dispatch). Needs Actions: write. */
  async dispatch(repo: string, workflow: string, ref: string): Promise<void> {
    await this.get(`/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, { method: "POST", body: { ref } });
  }

  /** Most recent runs of a workflow on a branch. */
  async runs(repo: string, workflow: string, branch: string, n = 5): Promise<Run[]> {
    const r = await this.get<{ workflow_runs: Run[] }>(
      `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(branch)}&per_page=${n}`,
    );
    return r.workflow_runs.map(({ id, status, conclusion, event, created_at, updated_at, html_url }) => ({ id, status, conclusion, event, created_at, updated_at, html_url }));
  }

  async tree(repo: string, ref: string): Promise<{ path: string; sha: string; size: number }[]> {
    const t = await this.get<{ tree: { path: string; type: string; sha: string; size?: number }[]; truncated: boolean }>(
      `/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    );
    return t.tree.filter((e) => e.type === "blob").map((e) => ({ path: e.path, sha: e.sha, size: e.size ?? 0 }));
  }

  /**
   * A blob by sha. Blobs never change, so they are kept in the edge cache (where available)
   * and served from there afterwards without calling GitHub.
   */
  async blob(repo: string, sha: string): Promise<string> {
    const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    const key = new Request(`https://blob-cache.invalid/${repo}/${sha}`);
    const hit = cache && (await cache.match(key));
    if (hit) return hit.text();
    const b = await this.get<{ content: string; encoding: string }>(`/repos/${repo}/git/blobs/${sha}`);
    if (b.encoding !== "base64") throw new HttpError(400, "unexpected blob encoding");
    const bytes = Uint8Array.from(atob(b.content.replace(/\n/g, "")), (c) => c.charCodeAt(0));
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (cache) await cache.put(key, new Response(text, { headers: { "cache-control": "public, max-age=31536000, immutable" } }));
    return text;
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
