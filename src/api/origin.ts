/** Exact hostname match only — a substring check is bypassable
 * (`https://localhost.evil.com`, `https://evil.com/localhost`). */
export function isLocalhost(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

/** An https:// base URL a path can be appended to: no userinfo, query or fragment. */
export function isHttpsBase(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash && !raw.includes("?") && !raw.includes("#");
  } catch {
    return false;
  }
}

/** `https://host/` → `https://host` (paths are appended as `/api/...`). */
export function withoutTrailingSlash(raw: string): string {
  return raw.replace(/\/+$/, "");
}
