/**
 * Verifies the Cloudflare Access JWT (header Cf-Access-Jwt-Assertion): RS256 signature
 * against the team's certs, audience, expiry and issuer. Access already blocks requests
 * without a login; this check makes the portal safe even if Access were misconfigured.
 */
export interface AccessConfig {
  /** e.g. https://divcat.cloudflareaccess.com */
  teamDomain: string;
  /** Application Audience (AUD) tag */
  aud: string;
  /** Lower-case emails allowed in */
  allowed: string[];
}

export interface Identity {
  /** A person (identity provider login), or "" for a machine. */
  email: string;
  /** Set for a machine: the Access service token's client id. */
  service?: string;
}

interface Jwk extends JsonWebKey {
  kid?: string;
}

export type FetchCerts = (url: string) => Promise<{ keys: Jwk[] }>;

const b64urlDecode = (s: string): Uint8Array<ArrayBuffer> => {
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

const json = (s: string) => JSON.parse(new TextDecoder().decode(b64urlDecode(s)));

/** Per-isolate cache of the team's public keys, refreshed when an unknown kid shows up. */
let cache: { url: string; keys: Map<string, CryptoKey>; at: number } | undefined;

async function keyFor(kid: string, certsUrl: string, fetchCerts: FetchCerts, now: number): Promise<CryptoKey | undefined> {
  const age = cache && cache.url === certsUrl ? now - cache.at : Infinity;
  if (age < 3600_000 && cache!.keys.has(kid)) return cache!.keys.get(kid);
  // Unknown kid (keys rotate) or stale cache: refetch, but at most once a minute.
  if (age < 60_000) return undefined;
  const { keys } = await fetchCerts(certsUrl);
  const map = new Map<string, CryptoKey>();
  for (const k of keys) {
    if (!k.kid || k.kty !== "RSA") continue;
    map.set(k.kid, await crypto.subtle.importKey("jwk", k, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  cache = { url: certsUrl, keys: map, at: now };
  return map.get(kid);
}

/** For tests. */
export function resetCertCache() {
  cache = undefined;
}

export class AccessError extends Error {}

export async function verifyAccess(
  token: string | null,
  cfg: AccessConfig,
  fetchCerts: FetchCerts,
  now = Date.now(),
): Promise<Identity> {
  if (!cfg.teamDomain || !cfg.aud || !cfg.allowed.length) throw new AccessError("portal is not configured");
  if (!token) throw new AccessError("missing Access token");
  const parts = token.split(".");
  if (parts.length !== 3) throw new AccessError("malformed token");
  const [h, p, sig] = parts as [string, string, string];

  let header: { alg?: string; kid?: string };
  let payload: { aud?: string | string[]; exp?: number; nbf?: number; iss?: string; email?: string; common_name?: string };
  try {
    header = json(h);
    payload = json(p);
  } catch {
    throw new AccessError("malformed token");
  }
  if (header.alg !== "RS256" || !header.kid) throw new AccessError("unsupported token");

  const team = cfg.teamDomain.replace(/\/+$/, "");
  const key = await keyFor(header.kid, `${team}/cdn-cgi/access/certs`, fetchCerts, now);
  if (!key) throw new AccessError("unknown signing key");
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(sig), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new AccessError("bad signature");

  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(cfg.aud)) throw new AccessError("wrong audience");
  const sec = now / 1000;
  if (typeof payload.exp !== "number" || payload.exp < sec) throw new AccessError("token expired");
  if (typeof payload.nbf === "number" && payload.nbf > sec + 60) throw new AccessError("token not yet valid");
  if (payload.iss !== team) throw new AccessError("wrong issuer");
  const email = payload.email?.toLowerCase();
  // Service tokens (machines) carry common_name = client id and no email. Access already
  // checked the token against the application's Service Auth policy; callers decide which
  // routes a machine may use.
  if (!email && payload.common_name) return { email: "", service: payload.common_name };
  if (!email || !cfg.allowed.includes(email)) throw new AccessError("email not allowed");
  return { email };
}
