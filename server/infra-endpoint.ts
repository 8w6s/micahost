/**
 * Shared validation for infra node endpoints (shop save path, Docker
 * driver fetch, Mica Agent fetch, wake-config push). Kept in its own
 * module so docker.ts / mica-agent.ts / shop/wake-node.ts can enforce
 * the exact same rules as saveInfraNode without an import cycle
 * through shop.ts.
 *
 * Rules: endpoints carry a bearer token with full control of customer
 * containers, so userinfo, paths, query and cloud metadata addresses
 * are never valid; plain http is only for private / loopback /
 * internal names (.local/.internal/.lan/.home.arpa); https may use a
 * normal hostname. Docker additionally allows unix:/// and npipe://
 * sockets. Returns the normalized endpoint (trimmed, no trailing
 * slash for http(s)); throws Error with the historical messages.
 */
import { isMetadataOrLinkLocalHost, isPlainHttpPrivateHost } from './ip-ranges';

export function validateInfraEndpoint(driver: string, endpointRaw: string): string {
  const endpoint = endpointRaw.trim();
  if (driver === 'docker' && /^(?:unix:\/\/|npipe:\/\/)/i.test(endpoint)) {
    if (!/^(?:unix:\/\/\/[^\s?#]+|npipe:\/\/\/\.\/pipe\/[^\s?#]+)$/i.test(endpoint)) {
      throw new Error('Docker endpoint requires http://, https://, unix:/// or npipe://');
    }
    return endpoint;
  }
  let url: URL | null = null;
  try { url = new URL(endpoint); } catch { /* reported below */ }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')
    || url.username || url.password || url.search || url.hash
    || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error(driver === 'proxmox'
      ? 'Proxmox endpoint requires https://host:port'
      : driver === 'mica-agent'
        ? 'Mica Agent endpoint requires http(s)://host:port'
        : 'Docker endpoint requires http://, https://, unix:/// or npipe://');
  }
  // URL parsing already normalizes alternate IPv4 spellings
  // (decimal/hex/octal) to dotted quad; strip a trailing dot so
  // "metadata.google.internal." cannot slip past the literal check.
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isMetadataOrLinkLocalHost(host)) {
    throw new Error('Infra endpoint must not point at a cloud metadata address');
  }
  if (driver === 'proxmox' && url.protocol !== 'https:') {
    throw new Error('Proxmox endpoint requires https://host:port');
  }
  if (url.protocol === 'http:' && !isPlainHttpPrivateHost(host)) {
    // Link-local is metadata territory, never a plain-http private
    // node — rejected above for both schemes. The shared guard
    // (server/ip-ranges.ts) judges ULA on parsed IPv6 bytes; the old
    // /^f[cd]/ name test also matched public DNS names (fc.* / fd*).
    throw new Error('Infra endpoint requires https:// (http only for private/loopback addresses)');
  }
  return endpoint.replace(/\/+$/, '');
}
