export interface Space {
  name: string;
  paths: string[];
}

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

/** An API error that keeps the HTTP status (409 = changed meanwhile, 422 = invalid). */
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public body: Record<string, unknown>,
  ) {
    super(message);
  }
}

async function get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const qs = new URLSearchParams(params).toString();
  const r = await fetch(`/ui/api${path}${qs ? "?" + qs : ""}`, { headers: { accept: "application/json" }, credentials: "same-origin" });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new ApiError((j.error as string) ?? String(r.status), r.status, j);
  return j as T;
}

export const api = {
  me: () => get<{ email: string }>("/me"),
  spaces: () => get<Space[]>("/spaces"),
  files: (space: string) => get<{ files: StoredFile[] }>("/files", { space }),
  save: (space: string, path: string, content: string, baseVersion: number) =>
    send<{ ok: true; version: number; publish: string }>("PUT", `/files?${new URLSearchParams({ space, path })}`, { content, baseVersion }),
  remove: (space: string, path: string, baseVersion: number) =>
    send<{ ok: true; publish: string }>("DELETE", `/files?${new URLSearchParams({ space, path })}`, { baseVersion }),
  rename: (space: string, from: string, to: string, baseVersion: number) =>
    send<{ ok: true; version: number; publish: string }>("POST", `/files/rename?${new URLSearchParams({ space })}`, { from, to, baseVersion }),
  history: (space: string, path: string) => get<{ versions: Version[] }>("/history", { space, path }),
  version: (space: string, path: string, version: number) => get<{ content: string }>("/history", { space, path, version: String(version) }),
};

export interface SecretItem {
  id: string;
  name: string;
  hasPassword: boolean;
  fieldNames: string[];
  revisionDate?: string;
  /** Managed by the portal/CI: shown but not editable here. */
  protected?: boolean;
}

export interface Need {
  ref: string;
  item: string;
  field?: string;
  present: boolean;
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/ui/api${path}`, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json", "x-portal": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new ApiError(j.error ?? String(r.status), r.status, j as Record<string, unknown>);
  return j;
}

export const secretsApi = {
  list: () => get<{ items: SecretItem[]; needs: Need[] }>("/secrets"),
  set: (name: string, body: { field?: string; value?: string; generate?: { length: number } }) =>
    send<{ ok: true; created: boolean; publish?: string }>("PUT", `/secrets/${encodeURIComponent(name)}`, body),
  remove: (name: string) => send<{ ok: true; publish?: string }>("DELETE", `/secrets/${encodeURIComponent(name)}`),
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
  get: (item: string) => get<{ item: string; node: unknown }>(`/nodes/${encodeURIComponent(item)}`),
  add: (node: unknown) => send<{ ok: true; added: Required<Pick<NodeSummary, "item" | "name" | "type" | "server" | "port">>[]; errors: string[]; publish?: string }>("POST", "/nodes", { node }),
  import: (text: string, name?: string) => send<{ ok: true; added: Required<Pick<NodeSummary, "item" | "name" | "type" | "server" | "port">>[]; errors: string[]; publish?: string }>("POST", "/nodes", { text, name }),
  update: (item: string, node: unknown) => send<{ ok: true; node: { name: string }; publish?: string }>("PUT", `/nodes/${encodeURIComponent(item)}`, { node }),
};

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

export const publishApi = {
  runs: () => get<{ runs: Run[] }>("/publish"),
  start: () => send<{ ok: true }>("POST", "/publish"),
};

export const checkApi = {
  runs: () => get<{ runs: Run[] }>("/check"),
  start: (kind: "subscription" | "rules", name: string) =>
    send<{ ok: true; kind: string; name: string }>("POST", "/check", { kind, name }),
};

export interface SubSelection {
  names?: string[];
  include?: string;
  exclude?: string;
}

export interface SubscriptionView {
  name: string;
  version: number;
  rules: string;
  nodes?: SubSelection;
  matched: string[];
  unknown: string[];
  links?: { mihomo: string; singbox: string };
  error?: string;
}

export const subsApi = {
  list: () => get<{ rules: string[]; nodes: string[]; subscriptions: SubscriptionView[] }>("/subscriptions"),
  create: (name: string, rules: string, nodes?: SubSelection) => send<{ ok: true; publish?: string }>("POST", "/subscriptions", { name, rules, nodes }),
  update: (name: string, rules: string, nodes: SubSelection | undefined, baseVersion: number) =>
    send<{ ok: true; publish?: string }>("PUT", `/subscriptions/${encodeURIComponent(name)}`, { rules, nodes, baseVersion }),
  regenerate: (name: string) => send<{ ok: true; publish?: string }>("POST", `/subscriptions/${encodeURIComponent(name)}/token`),
  remove: (name: string) => send<{ ok: true; publish?: string }>("DELETE", `/subscriptions/${encodeURIComponent(name)}`),
};
