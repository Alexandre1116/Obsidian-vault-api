/**
 * Browser-facing request checks for the local HTTP server.
 *
 * The server binds to 127.0.0.1, but a web page in the user's browser can still
 * send requests to it. Two things stop that:
 * - DNS rebinding: an attacker's domain resolves to 127.0.0.1, so the browser
 *   sends `Host: attacker.example`. Rejecting any Host that is not loopback
 *   closes it.
 * - Cross-origin pages: a page on another origin sends an `Origin` header. Only
 *   loopback origins are accepted. Clients that are not browsers (the bridge,
 *   curl, MCP SDKs) send no Origin and are unaffected.
 *
 * Pure and free of the `obsidian` import, so the unit tests import it directly.
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Hostname of a `Host` header value, without the port. Empty when malformed. */
function hostnameOf(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end === -1 ? "" : h.slice(0, end + 1);
  }
  return h.split(":")[0];
}

/** True when the `Host` header names a loopback address on the server's port. */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const name = hostnameOf(host);
  if (!LOOPBACK_HOSTS.has(name)) return false;
  const rest = host.trim().slice(name.length);
  if (rest === "") return port === 80;
  return rest === `:${port}`;
}

/** True when an `Origin` header is absent (non-browser client) or loopback. */
export function isAllowedOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  let url: URL;
  try { url = new URL(origin); } catch { return false; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}
