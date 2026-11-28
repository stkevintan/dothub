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
};
