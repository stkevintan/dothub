/**
 * Rule-file mirror: the subscription Worker serves raw.githubusercontent.com files of a few rule
 * repositories at <domain>/gh/<owner>/<repo>/<ref>/<path>, cached by Cloudflare. Clients then
 * download rule files directly from the subscription domain (reachable wherever the subscription
 * is) instead of through a proxy node, which may not work yet when the client starts.
 */

/** Repositories the mirror serves (owner/repo, as in raw.githubusercontent.com URLs). */
export const MIRROR_REPOS = ["MetaCubeX/meta-rules-dat", "SagerNet/sing-geosite", "SagerNet/sing-geoip", "Loyalsoldier/clash-rules"];

/** Rule file extensions the mirror serves. */
export const MIRROR_EXTENSIONS = [".srs", ".mrs", ".json", ".yaml", ".yml", ".txt", ".list"];

const RAW = /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/(.+)$/;
const JSDELIVR = /^https:\/\/(?:cdn|fastly|gcore)\.jsdelivr\.net\/gh\/([^/]+\/[^/@]+)@([^/]+)\/(.+)$/;
// jsDelivr-only version aliases (@latest, partial semver @3 / @v3.2, ranges @^1.0) are not valid raw.githubusercontent.com git refs.
const JSDELIVR_ALIAS = /^(?:latest|v?\d{1,3}(?:\.\d{1,3})?|[\^~<>].*)$/;

/** Extract "<owner>/<repo>/<ref>/<path>" from a supported GitHub raw or jsDelivr URL, or undefined. */
function githubFilePath(url: string): string | undefined {
  const raw = url.match(RAW);
  if (raw) return `${raw[1]}/${raw[2]}`;
  const jsd = url.match(JSDELIVR);
  if (jsd && !JSDELIVR_ALIAS.test(jsd[2]!)) return `${jsd[1]}/${jsd[2]}/${jsd[3]}`;
  return undefined;
}

/** The upstream URL for a mirror path "owner/repo/ref/path", or undefined if it is not served. */
export function mirrorUpstream(path: string): string | undefined {
  const parts = path.split("/");
  if (parts.length < 4 || parts.some((p) => !p || p === "." || p === "..")) return undefined;
  const repo = `${parts[0]}/${parts[1]}`;
  if (!MIRROR_REPOS.includes(repo)) return undefined;
  if (!MIRROR_EXTENSIONS.some((e) => path.toLowerCase().endsWith(e))) return undefined;
  return `https://raw.githubusercontent.com/${path}`;
}

/** The mirrored URL for a rule-file URL, or undefined when the mirror does not serve it. */
export function mirrored(url: string, mirror: string): string | undefined {
  const path = githubFilePath(url);
  if (!path) return undefined;
  return mirrorUpstream(path) ? `${mirror.replace(/\/+$/, "")}/${path}` : undefined;
}

/**
 * Loyalsoldier/clash-rules files pre-compiled to sing-box binary `.srs` by GitHub Actions
 * (`build-srs.yml`) and deployed as Cloudflare Workers static assets under `/srs/loyalsoldier/`.
 */
export const PRECOMPILED_LOYALSOLDIER_SRS = new Set([
  "applications",
  "apple",
  "cncidr",
  "direct",
  "gfw",
  "google",
  "icloud",
  "lancidr",
  "private",
  "proxy",
  "reject",
  "telegramcidr",
  "tld-not-cn",
]);

const LOYALSOLDIER_PATH = /^Loyalsoldier\/clash-rules\/release\/([a-z0-9-]+)\.txt$/;

/** Pre-compiled `.srs` asset path (e.g. "/srs/loyalsoldier/reject.srs") for a known Clash rule URL, or undefined. */
export function precompiledSrsPath(mihomoUrl: string): string | undefined {
  const path = githubFilePath(mihomoUrl);
  if (!path) return undefined;
  const m = path.match(LOYALSOLDIER_PATH);
  if (!m || !PRECOMPILED_LOYALSOLDIER_SRS.has(m[1]!)) return undefined;
  return `/srs/loyalsoldier/${m[1]}.srs`;
}
