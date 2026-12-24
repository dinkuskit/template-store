/*
 * Two things the store never takes a request's own word for: the store's address, which comes from its settings, and
 * the visitor's, which comes from Cloudflare.
 */

const LOCAL_PROOF_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The store's own origin (`EMDASH_SITE_URL`), or null when it is absent or not a bare origin. It needs https; a
 * loopback http origin is accepted only for a local proof (`DINKUS_LOCAL_PROOF=1`). A payment comes back to this
 * origin and Commerce is sent it, so it is read from the settings alone, never from a request's Host, Origin, Referer
 * or X-Forwarded-Host.
 */
export function readTrustedReturnOrigin(env: object = process.env): string | null {
  const { EMDASH_SITE_URL: raw, DINKUS_LOCAL_PROOF: localProof } = env as Record<string, unknown>;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    if (url.protocol === "https:") return url.origin;
    if (url.protocol === "http:" && localProof === "1" && LOCAL_PROOF_HOSTS.has(url.hostname)) return url.origin;
    return null;
  } catch {
    return null;
  }
}

const CLIENT_IP = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}|[0-9A-Fa-f:]{2,39})$/u;

/**
 * The visitor's IP from CF-Connecting-IP, or null when absent or malformed. Cloudflare sets that header itself; on
 * another server a visitor can send one, so there it is a hint and no proof of who is asking.
 */
export function visitorIp(request: Request | null): string | null {
  const ip = request?.headers.get("cf-connecting-ip")?.trim() ?? "";
  return CLIENT_IP.test(ip) && (ip.includes(".") || ip.includes(":")) ? ip : null;
}
