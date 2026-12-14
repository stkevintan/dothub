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
  readOnly?: boolean;
  builtIn?: boolean;
}

export type TemplateClient = "mihomo" | "singbox" | "dae";

export interface TemplateBuiltInItem {
  path: string;
  client: TemplateClient;
  readOnly: true;
  content: string;
}

export interface TemplateDefaults {
  mihomo: string | null;
  singbox: string | null;
  dae?: string | null;
}

export interface TemplateSummary {
  path: string;
  client: TemplateClient;
  builtIn: boolean;
  readOnly: boolean;
  endpoints?: string[];
  version?: number;
  updated_at?: string;
  updated_by?: string;
}

export interface TemplatesListResponse {
  builtIn: TemplateBuiltInItem[];
  defaults: TemplateDefaults;
  templates: TemplateSummary[];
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
  const r = await fetch(`/v1${path}${qs ? "?" + qs : ""}`, { headers: { accept: "application/json" }, credentials: "same-origin" });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new ApiError((j.error as string) ?? String(r.status), r.status, j);
  return j as T;
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/v1${path}`, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json", "x-portal": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new ApiError(j.error ?? String(r.status), r.status, j as Record<string, unknown>);
  return j;
}

export const api = {
  me: () =>
    get<{
      email: string;
      auth_required?: boolean;
      setup_required?: boolean;
      password_enabled?: boolean;
      oidc_enabled?: boolean;
      oidc_label?: string | null;
    }>("/me"),
  login: (password: string) => send<{ ok: true; user: string }>("POST", "/login", { password }),
  setup: (setupToken: string, password: string) =>
    send<{ ok: true; user: string }>("POST", "/setup", { setup_token: setupToken, password }),
  logout: () => send<{ ok: true }>("POST", "/logout"),
  spaces: () => get<Space[]>("/spaces"),
  files: (space: string) => get<{ files: StoredFile[] }>("/files", { space }),
  save: (space: string, path: string, content: string, baseVersion: number) =>
    send<{ ok: true; version: number }>("PUT", `/files?${new URLSearchParams({ space, path })}`, { content, baseVersion }),
  remove: (space: string, path: string, baseVersion: number) =>
    send<{ ok: true }>("DELETE", `/files?${new URLSearchParams({ space, path })}`, { baseVersion }),
  rename: (space: string, from: string, to: string, baseVersion: number) =>
    send<{ ok: true; version: number; updatedReferences?: number }>(
      "POST",
      `/files/rename?${new URLSearchParams({ space })}`,
      { from, to, baseVersion },
    ),
  renameFolder: (space: string, fromDir: string, toDir: string) =>
    send<{ ok: true; count: number; updatedReferences?: number }>(
      "POST",
      `/folders/rename?${new URLSearchParams({ space })}`,
      { fromDir, toDir },
    ),
  deleteFolder: (space: string, dir: string) =>
    send<{ ok: true; count: number }>("POST", `/folders/delete?${new URLSearchParams({ space })}`, { dir }),
  history: (space: string, path: string) => get<{ versions: Version[] }>("/history", { space, path }),
  version: (space: string, path: string, version: number) => get<{ content: string }>("/history", { space, path, version: String(version) }),
};

export interface NodeSummary {
  id: string;
  name: string;
  type: string;
  server: string;
  port: number;
  tags: string[];
  enabled: boolean;
  updated_at: string;
  updated_by: string;
}

export const nodesApi = {
  list: () => get<{ nodes: NodeSummary[] }>("/nodes"),
  get: (id: string) => get<{ id: string; tags: string[]; enabled: boolean; node: unknown }>(`/nodes/${encodeURIComponent(id)}`),
  add: (node: unknown, tags?: string[], enabled?: boolean) =>
    send<{ ok: true; added: Pick<NodeSummary, "id" | "name" | "type" | "server" | "port" | "tags" | "enabled">[]; errors: string[] }>("POST", "/nodes", {
      node,
      tags,
      enabled,
    }),
  import: (text: string, name?: string, tags?: string[]) =>
    send<{ ok: true; added: Pick<NodeSummary, "id" | "name" | "type" | "server" | "port" | "tags" | "enabled">[]; errors: string[] }>("POST", "/nodes", {
      text,
      name,
      tags,
    }),
  update: (id: string, node: unknown, tags?: string[], enabled?: boolean) =>
    send<{ ok: true; node: { id: string; name: string; tags: string[]; enabled: boolean } }>("PUT", `/nodes/${encodeURIComponent(id)}`, {
      node,
      tags,
      enabled,
    }),
  patch: (id: string, body: { enabled?: boolean; tags?: string[] }) =>
    send<{ ok: true; node: { id: string; name: string; tags: string[]; enabled: boolean } }>("PATCH", `/nodes/${encodeURIComponent(id)}`, body),
  remove: (id: string) => send<{ ok: true }>("DELETE", `/nodes/${encodeURIComponent(id)}`),
};

export interface RemoteSubUserinfo {
  upload: number;
  download: number;
  total: number;
  expire: number;
}

export interface RemoteSubNodeSummary {
  name: string;
  type: string;
  server: string;
  port: number;
}

export interface RemoteSubView {
  id: string;
  name: string;
  url: string;
  tags: string[];
  enabled: boolean;
  refreshIntervalSecs: number;
  userAgent?: string | null;
  filterInvalid: boolean;
  includePattern?: string | null;
  excludePattern?: string | null;
  renamePrefix?: string | null;
  renamePattern?: string | null;
  renameReplacement?: string | null;
  nodeCount: number;
  nodes: RemoteSubNodeSummary[];
  userinfo?: string | null;
  userinfoParsed?: RemoteSubUserinfo | null;
  profileUpdateInterval?: number | null;
  lastFetchedAt?: string | null;
  lastError?: string | null;
  updatedAt: string;
  updatedBy: string;
}

export interface RemoteSubFetchSummary {
  ok: boolean;
  rawCount?: number;
  filteredCount?: number;
  nodeCount?: number;
  warnings?: string[];
  error?: string;
}

export interface RemoteSubCreatePayload {
  name: string;
  url: string;
  tags?: string[];
  enabled?: boolean;
  refreshIntervalSecs?: number;
  userAgent?: string;
  filterInvalid?: boolean;
  includePattern?: string;
  excludePattern?: string;
  renamePrefix?: string;
  renamePattern?: string;
  renameReplacement?: string;
  fetchNow?: boolean;
}

export interface RemoteSubPatchPayload {
  name?: string;
  url?: string;
  tags?: string[];
  enabled?: boolean;
  refreshIntervalSecs?: number;
  userAgent?: string | null;
  filterInvalid?: boolean;
  includePattern?: string | null;
  excludePattern?: string | null;
  renamePrefix?: string | null;
  renamePattern?: string | null;
  renameReplacement?: string | null;
  refetch?: boolean;
}

export const remoteSubsApi = {
  list: () => get<{ remoteSubs: RemoteSubView[] }>("/remote-subs"),
  create: (body: RemoteSubCreatePayload) =>
    send<{ remoteSub: RemoteSubView; fetch?: RemoteSubFetchSummary }>("POST", "/remote-subs", body),
  patch: (id: string, body: RemoteSubPatchPayload) =>
    send<{ remoteSub: RemoteSubView }>("PATCH", `/remote-subs/${encodeURIComponent(id)}`, body),
  remove: (id: string) => send<{ ok: true }>("DELETE", `/remote-subs/${encodeURIComponent(id)}`),
  refresh: (id: string) =>
    send<{ remoteSub: RemoteSubView; fetch: RemoteSubFetchSummary }>("POST", `/remote-subs/${encodeURIComponent(id)}/refresh`),
  refreshAll: () =>
    send<{ results: { id: string; name: string; ok: boolean; nodeCount?: number; error?: string }[]; remoteSubs: RemoteSubView[] }>(
      "POST",
      "/remote-subs/refresh-all",
    ),
};

export interface CheckToolResult {
  tool: string;
  available: boolean;
  ok: boolean;
  output: string;
}

export interface Run {
  id: number;
  name?: string;
  status: string;
  conclusion: string | null;
  event?: string;
  display_title?: string;
  created_at: string;
  updated_at: string;
  url?: string;
  html_url?: string;
  actor?: string;
  results?: CheckToolResult[];
}

export const checkApi = {
  runs: () => get<{ runs: Run[] }>("/check"),
  start: (kind: "subscription" | "rules", name: string) =>
    send<{ ok: true; kind: string; name: string; run?: Run }>("POST", "/check", { kind, name }),
};

export interface SubSelection {
  names?: string[];
  tags?: string[];
  include?: string;
  exclude?: string;
}

export interface SubNodeRef {
  name: string;
  tags: string[];
  enabled: boolean;
  source?: "local" | "remote";
}

export interface RuleProfileSummary {
  name: string;
  groups: { name: string; type: string }[];
  ruleSets: { name: string; kind: "local" | "remote" | "inline" | "missing" }[];
  ruleCount: number;
  final?: string;
  error?: string;
}

export interface AvailableRuleSet {
  name: string;
  path: string;
  kind: "local" | "remote";
}

export type SubClient = "mihomo" | "singbox" | "dae";

export interface SubscriptionView {
  name: string;
  version: number;
  rules: string;
  routingYaml?: string;
  routingSource?: "inline" | "profile";
  routingSummary?: RuleProfileSummary;
  nodes?: SubSelection;
  clients?: SubClient[];
  mihomoTemplate?: string | null;
  singboxTemplate?: string | null;
  daeTemplate?: string | null;
  effectiveTemplates?: { mihomo?: string; singbox?: string; dae?: string };
  matched: string[];
  unknown: string[];
  links?: { auto?: string; mihomo?: string; singbox?: string; dae?: string };
  error?: string;
}

export const templatesApi = {
  list: () => get<TemplatesListResponse>("/templates"),
  updateDefaults: (body: { mihomo?: string | null; singbox?: string | null; dae?: string | null }) =>
    send<{ ok: true; defaults: TemplateDefaults }>("PUT", "/templates/defaults", body),
};

export const subsApi = {
  list: () =>
    get<{
      rules: string[];
      ruleSummaries?: RuleProfileSummary[];
      ruleSets?: AvailableRuleSet[];
      templates?: TemplateSummary[];
      defaultTemplates?: TemplateDefaults;
      nodes: SubNodeRef[];
      tags: string[];
      subscriptions: SubscriptionView[];
    }>("/subscriptions"),
  create: (
    name: string,
    opts: {
      rules?: string;
      routingYaml?: string;
      nodes?: SubSelection;
      clients?: SubClient[];
      mihomoTemplate?: string | null;
      singboxTemplate?: string | null;
      daeTemplate?: string | null;
    },
  ) => send<{ ok: true; version: number }>("POST", "/subscriptions", { name, ...opts }),
  update: (
    name: string,
    opts: {
      rules?: string;
      routingYaml?: string;
      nodes?: SubSelection;
      mihomoTemplate?: string | null;
      singboxTemplate?: string | null;
      daeTemplate?: string | null;
      baseVersion: number;
    },
  ) => send<{ ok: true; version: number }>("PUT", `/subscriptions/${encodeURIComponent(name)}`, opts),
  regenerate: (name: string) => send<{ ok: true }>("POST", `/subscriptions/${encodeURIComponent(name)}/token`),
  remove: (name: string) => send<{ ok: true }>("DELETE", `/subscriptions/${encodeURIComponent(name)}`),
  preview: (name: string, format: SubClient) =>
    get<{ name: string; format: string; content: string }>(`/subscriptions/${encodeURIComponent(name)}/preview`, { format }),
};

export interface RemotePreviewResult {
  url: string;
  status: number;
  contentType: string;
  content: string;
  bytes: number;
  truncated: boolean;
  fetchedAt: string;
}

export const remotePreviewApi = {
  fetch: (url: string, force = false) =>
    send<RemotePreviewResult>("POST", "/remote-preview", { url, force }),
};

export interface DotfilesTokenView {
  name: string;
  system: string;
  updated_at: string;
  updated_by: string;
  installSh: string;
  installPs1: string;
  syncSh: string;
  bundleUrl: string;
  manifestUrl: string;
}

export const dotfilesApi = {
  tokens: () => get<{ systems: string[]; tokens: DotfilesTokenView[] }>("/dotfiles/tokens"),
  createToken: (name: string, system: string) => send<{ ok: true; name: string; system: string }>("POST", "/dotfiles/tokens", { name, system }),
  rotateToken: (name: string) => send<{ ok: true }>("POST", `/dotfiles/tokens/${encodeURIComponent(name)}/rotate`),
  removeToken: (name: string) => send<{ ok: true }>("DELETE", `/dotfiles/tokens/${encodeURIComponent(name)}`),
};

