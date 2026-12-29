/**
 * Origin-IP rule (2026-12-29): customer/public surfaces show only a
 * Micahost-side hostname, never the provider/node IP literal. Admin
 * surfaces keep publicDisplayHost (support needs the real endpoint).
 * A hostname still resolves in DNS — truly hiding the endpoint needs
 * a proxy in front (panel wake proxy / L4 proxy); this rule stops the
 * raw provider IP appearing in URLs, panel, API and DNS recipes.
 *
 * Bughunt58: one public-address rule for every surface that shows a
 * game/code allocation. The address customers connect to is the node
 * shared public host plus the assigned published port — never the
 * container's private bridge IP, never the internal `*.local`
 * hostname, and never a bare shared IP with no port (that reads as a
 * dedicated IP / default port, which Micahost does not sell).
 */

/** Private/loopback/link-local IPv4, IPv6 loopback/ULA/link-local, and
 *  internal hostnames are not connectable from a player's network.
 *  Documentation ranges (203.0.113.0/24 etc.) stay displayable so demo
 *  and seed data keep rendering. */
export function isPrivateDisplayHost(raw: string | null | undefined): boolean {
  const host = (raw ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || /\.(local|internal|lan|home|localhost)$/.test(host)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || a === 0
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 169 && b === 254)
      || a >= 224;
  }
  if (host.includes(':')) {
    return host === '::1' || host === '::'
      || /^fe[89ab]/i.test(host) || /^f[cd]/i.test(host);
  }
  return false;
}

/** First candidate that is a plausible public host, else null. */
export function publicDisplayHost(
  ...candidates: Array<string | null | undefined>
): string | null {
  for (const candidate of candidates) {
    const host = (candidate ?? '').trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .replace(/\.$/, '');
    if (!host || /[\s@]/.test(host)) continue;
    if (host === '0.0.0.0' || host === '::' || host === '[::]') continue;
    if (isPrivateDisplayHost(host)) continue;
    return host;
  }
  return null;
}

/** `host:port` (bracketed IPv6), or null when either half is unknown.
 *  A game/code address without its assigned port is never shown. */
export function formatHostPort(
  host: string | null | undefined,
  port: number | null | undefined,
): string | null {
  const clean = publicDisplayHost(host);
  if (!clean) return null;
  if (!port || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const bare = clean.replace(/^\[|\]$/g, '');
  return bare.includes(':') ? `[${bare}]:${port}` : `${bare}:${port}`;
}

/** True for IPv4/IPv6 literals (bracketed or not, optional :port). */
export function isIpLiteralHost(raw: string | null | undefined): boolean {
  const host = (raw ?? '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (/^\[[0-9a-f:]+\](:\d{1,5})?$/.test(host)) return true;
  const bare = host.replace(/:\d{1,5}$/, '');
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare)) return true;
  return bare.includes(':') && /^[0-9a-f:]+$/.test(bare);
}

/** Customer/public host: first plausible public *hostname*; IP
 *  literals (provider origin) are skipped, never displayed. */
export function customerDisplayHost(
  ...candidates: Array<string | null | undefined>
): string | null {
  for (const candidate of candidates) {
    const host = publicDisplayHost(candidate);
    if (host && !isIpLiteralHost(host)) return host;
  }
  return null;
}

/** Customer `hostname:port`, or null when only an IP is known. */
export function formatCustomerHostPort(
  host: string | null | undefined,
  port: number | null | undefined,
): string | null {
  const clean = customerDisplayHost(host);
  return clean ? formatHostPort(clean, port) : null;
}

/** Customer-visible panel/app URL: https + hostname only. Legacy
 *  http://<node-IP>:<port> management URLs are origin leaks. */
export function customerPanelUrl(raw: string | null | undefined): string {
  const url = (raw ?? '').trim();
  if (!/^https:\/\//i.test(url)) return '';
  try {
    const parsed = new URL(url);
    if (isIpLiteralHost(parsed.hostname)) return '';
    if (/\.(local|internal|lan|home|localhost)$/i.test(parsed.hostname)) return '';
    return url;
  } catch { return ''; }
}

/** Redact origin endpoints from customer-visible error text. */
export function redactOriginText(raw: string): string {
  return raw
    .replace(/https?:\/\/[^\s)'"]+/gi, '[micahost]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, '[micahost]')
    .replace(/\[[0-9a-f:]+\](?::\d{1,5})?/gi, '[micahost]');
}
