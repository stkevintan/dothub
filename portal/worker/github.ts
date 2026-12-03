/** Minimal GitHub client for the portal: start and watch the publish workflow. */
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
  display_title?: string;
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
  async dispatch(repo: string, workflow: string, ref: string, inputs?: Record<string, string>): Promise<void> {
    await this.get(`/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
      method: "POST",
      body: inputs && Object.keys(inputs).length ? { ref, inputs } : { ref },
    });
  }

  /** Most recent runs of a workflow on a branch. */
  async runs(repo: string, workflow: string, branch: string, n = 5): Promise<Run[]> {
    const r = await this.get<{ workflow_runs: Run[] }>(
      `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(branch)}&per_page=${n}`,
    );
    return r.workflow_runs.map(({ id, status, conclusion, event, display_title, created_at, updated_at, html_url }) => ({
      id,
      status,
      conclusion,
      event,
      ...(display_title !== undefined ? { display_title } : {}),
      created_at,
      updated_at,
      html_url,
    }));
  }

}

/** True when `path` is a normal relative path inside one of the editable prefixes. */
export function editable(cfg: RepoConfig, path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\") || path.split("/").some((s) => s === "" || s === "." || s === ".."))
    return false;
  return cfg.paths.some((p) => p === "" || path.startsWith(p.endsWith("/") ? p : p + "/") || path === p);
}
