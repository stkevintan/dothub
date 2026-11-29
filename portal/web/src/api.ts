export interface Repo {
  repo: string;
  paths: string[];
  branch: string;
}

export interface FileEntry {
  path: string;
  sha: string;
  size: number;
}

export interface FileContent {
  path: string;
  ref: string;
  sha: string;
  content: string;
}

async function get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const qs = new URLSearchParams(params).toString();
  const r = await fetch(`/ui/api${path}${qs ? "?" + qs : ""}`, { headers: { accept: "application/json" }, credentials: "same-origin" });
  if (!r.ok) {
    let msg = `${r.status}`;
    try {
      msg = ((await r.json()) as { error?: string }).error ?? msg;
    } catch {
      /* not JSON */
    }
    throw new Error(msg);
  }
  return (await r.json()) as T;
}

export const api = {
  me: () => get<{ email: string }>("/me"),
  repos: () => get<Repo[]>("/repos"),
  tree: (repo: string) => get<{ ref: string; files: FileEntry[] }>("/tree", { repo }),
  file: (repo: string, path: string) => get<FileContent>("/file", { repo, path }),
  files: (repo: string) => get<{ ref: string; files: { path: string; sha: string; content: string }[] }>("/files", { repo }),
};

export interface SecretItem {
  id: string;
  name: string;
  hasPassword: boolean;
  fieldNames: string[];
  updated?: string;
}

export interface Need {
  ref: string;
  item: string;
  field?: string;
  present: boolean;
}

export interface Link {
  label: string;
  mihomo: string;
  singbox: string;
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/ui/api${path}`, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json", "x-portal": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(j.error ?? String(r.status));
  return j;
}

export const secretsApi = {
  list: () => get<{ items: SecretItem[]; needs: Need[] }>("/secrets"),
  set: (name: string, body: { field?: string; value?: string; generate?: { length: number } }) =>
    send<{ ok: true; created: boolean }>("PUT", `/secrets/${encodeURIComponent(name)}`, body),
  remove: (name: string) => send<{ ok: true }>("DELETE", `/secrets/${encodeURIComponent(name)}`),
  links: () => get<{ links: Link[] }>("/links"),
};

export interface NodeSummary {
  item: string;
  name?: string;
  type?: string;
  server?: string;
  port?: number;
  error?: string;
}

export const nodesApi = {
  list: () => get<{ prefix: string; nodes: NodeSummary[] }>("/nodes"),
  add: (link: string, name?: string) => send<{ ok: true; created: boolean; item: string; node: NodeSummary }>("POST", "/nodes", { link, name }),
};

export interface Run {
  id: number;
  status: string;
  conclusion: string | null;
  event: string;
  created_at: string;
  updated_at: string;
  html_url: string;
}

export const publishApi = {
  runs: () => get<{ runs: Run[] }>("/publish"),
  start: () => send<{ ok: true }>("POST", "/publish"),
};
