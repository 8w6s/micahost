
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
 * - Origin-IP rule: only the claimed Micahost subdomain is ever a
 *   target (CNAME, plus `_minecraft._tcp` SRV for Minecraft Java).
 *   Raw node IP/host is never emitted; without a Micahost subdomain
 *   there are no address records yet.
 * - Other games: CNAME only; players keep `:port` (no SRV).
 * - Web/API: CNAME to the Micahost subdomain + ownership TXT. A CNAME
 *   alone neither verifies ownership nor issues a certificate.
 */
export function buildDomainGuide(input: {
  mode: DomainGuideMode;
  /** @deprecated Origin-IP rule: raw node host/IP is never handed to
   *  customers as a DNS target. Kept in the signature so callers do
   *  not break; ignored. */
  host?: string | null;
  /** Assigned public port (NAT/shared host) or wake port. */
  port?: number | null;
  /** Claimed free Micahost subdomain fqdn, when synced. */
  micahostFqdn?: string | null;
  label?: string;
}): DomainGuide {
  const label = (input.label ?? (input.mode === 'web' ? 'app' : 'play'))
    .trim().toLowerCase() || (input.mode === 'web' ? 'app' : 'play');
  const fqdn = cleanHost(input.micahostFqdn);
  const port = Number.isInteger(input.port) && (input.port as number) > 0
    && (input.port as number) <= 65535 ? (input.port as number) : null;
  const records: DomainGuideRecord[] = [];
  const ttl = 300;

  /* Origin-IP rule: the only target ever shown is the Micahost
     subdomain. Without one there is no address record to give —
     claim the free Micahost subdomain first, then CNAME/SRV to it.
     An A/AAAA to the node would publish the provider origin IP in
     the customer's own zone forever. */
  if (fqdn) {
    records.push({ type: 'CNAME', name: label, value: fqdn, ttl, note: 'alias' });
  }
  if (input.mode === 'web') {
    records.push({
      type: 'TXT', name: `_micahost-verify.${label}`,
      value: 'micahost-verify=<mã trong panel>', ttl, note: 'verify',
    });
    return { records, joinAddress: `${label}.<tên-miền-của-bạn>`, sharedHost: Boolean(port) };
  }
  if (input.mode === 'minecraft' && port && fqdn) {
    records.push({
      type: 'SRV', name: `_minecraft._tcp.${label}`,
      value: `0 5 ${port} ${fqdn}`, ttl, note: 'srv',
    });
  }
  const joinAddress = input.mode === 'minecraft'
    ? `${label}.<tên-miền-của-bạn>`
    : port ? `${label}.<tên-miền-của-bạn>:${port}` : `${label}.<tên-miền-của-bạn>`;
  return { records, joinAddress, sharedHost: Boolean(port) };
}
