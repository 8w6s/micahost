import { isIP } from 'node:net';

/** Customer-facing DNS recipes for pointing their own domain at Micahost.
 *  The Micahost address stays the default; a custom domain is only an
 *  alias the customer maintains at their registrar. Pure + testable. */
export type DomainGuideMode = 'minecraft' | 'game' | 'web';

export interface DomainGuideRecord {
  type: 'A' | 'AAAA' | 'CNAME' | 'SRV' | 'TXT';
  /** Host/name field as typed at the registrar (relative to their zone). */
  name: string;
  value: string;
  ttl: number;
  note: 'address' | 'srv' | 'alias' | 'verify';
}

export interface DomainGuide {
  records: DomainGuideRecord[];
  /** Address the customer ends up sharing, e.g. play.example.vn. */
  joinAddress: string;
  /** True when the node address is a shared/NAT host: the assigned port
   *  is part of the address and an A record alone reaches only the node. */
  sharedHost: boolean;
}

const cleanHost = (raw?: string | null) =>
  (raw ?? '').trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');

/**
 * Build the records for `label.<customer-domain>` (default label `play`
 * for games, `app` for web/API).
 *
 * - Minecraft Java: A/AAAA (or CNAME to the claimed Micahost subdomain)
 *   plus `_minecraft._tcp` SRV carrying the assigned/wake port, so
 *   players type the bare domain. SRV target is a hostname with its own
 *   address record, never a CNAME alias.
 * - Other games: address record only; players keep `:port` (no SRV).
 * - Web/API: CNAME to the Micahost subdomain when one exists, else A to
 *   the node IP. Ownership TXT + TLS are separate steps (domains.ts):
 *   a CNAME alone neither verifies ownership nor issues a certificate.
 */
export function buildDomainGuide(input: {
  mode: DomainGuideMode;
  /** Public node host/IP the service is reachable at. */
  host?: string | null;
  /** Assigned public port (NAT/shared host) or wake port. */
  port?: number | null;
  /** Claimed free Micahost subdomain fqdn, when synced. */
  micahostFqdn?: string | null;
  label?: string;
}): DomainGuide {
  const label = (input.label ?? (input.mode === 'web' ? 'app' : 'play'))
    .trim().toLowerCase() || (input.mode === 'web' ? 'app' : 'play');
  const host = cleanHost(input.host);
  const fqdn = cleanHost(input.micahostFqdn);
  const port = Number.isInteger(input.port) && (input.port as number) > 0
    && (input.port as number) <= 65535 ? (input.port as number) : null;
  const records: DomainGuideRecord[] = [];
  const ttl = 300;

  if (input.mode === 'web') {
    if (fqdn) {
      records.push({ type: 'CNAME', name: label, value: fqdn, ttl, note: 'alias' });
    } else if (host && isIP(host) === 4) {
      records.push({ type: 'A', name: label, value: host, ttl, note: 'address' });
    } else if (host && isIP(host) === 6) {
      records.push({ type: 'AAAA', name: label, value: host, ttl, note: 'address' });
    } else if (host) {
      records.push({ type: 'CNAME', name: label, value: host, ttl, note: 'alias' });
    }
    records.push({
      type: 'TXT', name: `_micahost-verify.${label}`,
      value: 'micahost-verify=<mã trong panel>', ttl, note: 'verify',
    });
    return { records, joinAddress: `${label}.<tên-miền-của-bạn>`, sharedHost: Boolean(port) };
  }

  // Games: prefer aliasing the claimed Micahost subdomain (it follows
  // node moves); fall back to the raw node address.
  const srvTarget = fqdn || (host && !isIP(host) ? host : `${label}.<tên-miền-của-bạn>`);
  if (fqdn) {
    records.push({ type: 'CNAME', name: label, value: fqdn, ttl, note: 'alias' });
  } else if (host && isIP(host) === 4) {
    records.push({ type: 'A', name: label, value: host, ttl, note: 'address' });
  } else if (host && isIP(host) === 6) {
    records.push({ type: 'AAAA', name: label, value: host, ttl, note: 'address' });
  } else if (host) {
    records.push({ type: 'CNAME', name: label, value: host, ttl, note: 'alias' });
  }
  if (input.mode === 'minecraft' && port) {
    records.push({
      type: 'SRV', name: `_minecraft._tcp.${label}`,
      value: `0 5 ${port} ${srvTarget}`, ttl, note: 'srv',
    });
  }
  const joinAddress = input.mode === 'minecraft'
    ? `${label}.<tên-miền-của-bạn>`
    : port ? `${label}.<tên-miền-của-bạn>:${port}` : `${label}.<tên-miền-của-bạn>`;
  return { records, joinAddress, sharedHost: Boolean(port) };
}
