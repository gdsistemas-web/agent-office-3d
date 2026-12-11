/**
 * Request hardening for the local service:
 *  - DNS-rebinding protection (Host header must be a loopback name + our port;
 *    with --allow-remote also IP literals and --allowed-host names),
 *  - Origin allow-list for /api and /ws (blocks drive-by requests from web pages),
 *  - constant-time token comparison,
 *  - security headers applied to every response.
 */
import crypto from 'node:crypto';
import type { ServerResponse } from 'node:http';

/** Vite dev server port (npm run dev proxies /api and /ws to the service; trusted only in dev mode). */
export const VITE_DEV_PORT = 5173;

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws://127.0.0.1:* ws://localhost:* ws://[::1]:*",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

export function applySecurityHeaders(res: ServerResponse): void {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
}

/** Hosts the service may bind to without --allow-remote. */
export function isLoopbackBindHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/** Host string as it should appear in a URL (IPv6 gets brackets; wildcard binds map to loopback). */
export function urlHost(host: string): string {
  const h = host.replace(/^\[|\]$/g, '');
  if (h === '0.0.0.0' || h === '::' || h === '') return '127.0.0.1';
  return h.includes(':') ? `[${h}]` : h;
}

interface ParsedHost {
  hostname: string;
  port: number | null;
}

export function parseHostHeader(value: string | undefined): ParsedHost | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) return null;
  const m = /^(\[[0-9a-f:.]+\]|[^\s:[\]/@]+)(?::(\d{1,5}))?$/i.exec(value.trim());
  if (!m) return null;
  return { hostname: m[1].toLowerCase(), port: m[2] === undefined ? null : Number(m[2]) };
}

export interface HostCheckOptions {
  /** `npm run dev` only: also accept the Vite dev server port (its proxy may forward the original Host). */
  devMode?: boolean;
  /**
   * --allow-remote: also accept IP-literal host names (the LAN address the service is
   * reached at) and the names listed in `allowedHosts`. Other DNS names stay rejected,
   * which keeps DNS rebinding blocked even when the service is exposed.
   */
  allowRemote?: boolean;
  /** Extra host names accepted with allowRemote (from --allowed-host). */
  allowedHosts?: readonly string[];
}

function isIpLiteralHostname(hostname: string): boolean {
  if (/^\[[0-9a-f:.]+\]$/i.test(hostname)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  return m !== null && m.slice(1).every((x) => Number(x) <= 255);
}

/** Normalize a host name given with --allowed-host (lower case, no port, no trailing dot). */
export function normalizeAllowedHost(name: string): string | null {
  const parsed = parseHostHeader(name.trim());
  if (!parsed) return null;
  return parsed.hostname.replace(/\.$/, '');
}

/**
 * DNS-rebinding guard: only loopback host names on the service port (or, in dev
 * mode, the Vite dev port, whose proxy may forward the original Host header).
 * With allowRemote, IP literals and explicitly allowed names are accepted on any port.
 */
export function isAllowedHost(value: string | undefined, port: number, opts: HostCheckOptions = {}): boolean {
  const parsed = parseHostHeader(value);
  if (!parsed) return false;
  if (LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
    if (opts.allowRemote) return true;
    return parsed.port === port || (Boolean(opts.devMode) && parsed.port === VITE_DEV_PORT);
  }
  if (!opts.allowRemote) return false;
  if (isIpLiteralHostname(parsed.hostname)) return true;
  const name = parsed.hostname.replace(/\.$/, '');
  return (opts.allowedHosts ?? []).some((h) => h === name);
}

export function allowedOrigins(port: number, opts: { devMode?: boolean } = {}): Set<string> {
  const origins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`];
  if (opts.devMode) origins.push(`http://127.0.0.1:${VITE_DEV_PORT}`, `http://localhost:${VITE_DEV_PORT}`);
  return new Set(origins);
}

/**
 * Origin check for /api and /ws. `undefined` (no Origin header) means a local
 * non-browser client such as the hook script, and is allowed. With
 * allowRemote, a same-origin request (Origin matches the Host header) is also allowed;
 * the Host header itself must already have passed isAllowedHost.
 */
export function isAllowedOrigin(
  origin: string | undefined,
  port: number,
  opts: { allowRemote?: boolean; hostHeader?: string; devMode?: boolean } = {},
): boolean {
  if (origin === undefined) return true;
  const o = origin.trim().toLowerCase();
  if (allowedOrigins(port, { devMode: opts.devMode }).has(o)) return true;
  if (opts.allowRemote && opts.hostHeader) {
    const h = opts.hostHeader.trim().toLowerCase();
    // https: the service sits behind a TLS-terminating reverse proxy (Host already validated).
    if (o === `http://${h}` || o === `https://${h}`) return true;
  }
  return false;
}

/** HTTP Basic credentials check for the viewer UI (constant time on both fields). */
export function basicAuthOk(header: string | undefined, user: string, password: string): boolean {
  if (typeof header !== 'string' || !/^basic /i.test(header)) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const i = decoded.indexOf(':');
  if (i < 0) return false;
  const userOk = tokensEqual(decoded.slice(0, i) || '\0', user);
  const passOk = tokensEqual(decoded.slice(i + 1) || '\0', password);
  return userOk && passOk;
}

/** Constant-time comparison of the ingest token. */
export function tokensEqual(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0 || expected.length === 0) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Single-value header access (Node joins duplicates for most headers). */
export function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}
