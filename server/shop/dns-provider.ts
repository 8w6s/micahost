/**
 * DNS provider adapter for free game subdomains (server/shop/subdomain.ts).
 *
 * One narrow interface — list-by-name / upsert / delete — so the reconcile
 * loop never speaks a vendor API directly:
 *   - Cloudflare implementation, gated on env token + zone id. The token
 *     only ever travels in the Authorization header to api.cloudflare.com;
 *     it is never logged, stored in the DB, or included in error messages.
 *   - In-memory mock for tests and local demo (MICAHOST_DNS_PROVIDER=mock,
 *     refused in production by env-validation and by the factory below).
 *
 * Records are always DNS-only (proxied=false): game traffic (Minecraft
 * TCP/UDP, Terraria, Rust…) cannot go through the Cloudflare HTTP proxy,
 * and SRV records are never proxyable anyway.
 *
 * Ownership marker: every record we create carries the comment
 * `micahost-game-subdomain service=<id>`. Reconcile only deletes/reuses
 * records whose comment names exactly this service (or, inside the
 * dedicated game-domain namespace, unmarked records at exactly the
 * current claimed name — see subdomain.ts). Another service's records
 * and foreign comments are never touched.
 */
import { isProductionEnv } from '../env-validation';

export type DnsRecordType = 'A' | 'AAAA' | 'CNAME' | 'SRV';

export interface DnsSrvData {
  priority: number;
  weight: number;
  port: number;
  target: string;
}

export interface DesiredDnsRecord {
  type: DnsRecordType;
  /** Full record name, e.g. `smp.play.example.com` or `_minecraft._tcp.smp.play.example.com`. */
  name: string;
  /** A/AAAA/CNAME content. Empty for SRV (see `srv`). */
  content: string;
  srv?: DnsSrvData;
  ttl: number;
  comment: string;
}

export interface ExistingDnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  srv?: DnsSrvData | null;
  ttl: number;
  comment: string;
  /** Cloudflare proxy flag when known. Game records must be DNS-only:
   *  a proxied A/CNAME sends Minecraft TCP at the HTTP proxy. */
  proxied?: boolean;
}

export interface DnsProvider {
  readonly kind: 'cloudflare' | 'mock';
  /** All records at exactly `name` (any type). */
  listByName(name: string): Promise<ExistingDnsRecord[]>;
  /** Create or update the record identified by (type, name). Returns its id. */
  upsert(record: DesiredDnsRecord, existingId?: string): Promise<string>;
  deleteRecord(id: string): Promise<void>;
}

export class DnsProviderError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = 'DnsProviderError';
    this.status = status;
  }
}

export const DNS_RECORD_COMMENT_PREFIX = 'micahost-game-subdomain';
export function dnsRecordComment(serviceId: string): string {
  return `${DNS_RECORD_COMMENT_PREFIX} service=${serviceId}`;
}
/** Exact owner service id from a record comment, or null. Ownership is
 *  per-service (M2 bughunt7): a prefix match alone must never authorize
 *  deleting/reusing a record — after a hold expires and another account
 *  reclaims the name, the old owner's reconcile would otherwise delete
 *  the new owner's live records. */
export function dnsCommentServiceId(comment: string | null | undefined): string | null {
  if (typeof comment !== 'string') return null;
  const match = /^micahost-game-subdomain service=([A-Za-z0-9][A-Za-z0-9_.-]{0,127})$/
    .exec(comment.trim());
  return match ? match[1] : null;
}
export function isOurDnsComment(
  comment: string | null | undefined,
  serviceId?: string,
): boolean {
  const owner = dnsCommentServiceId(comment);
  if (owner === null) return false;
  return serviceId === undefined || owner === serviceId;
}

/* ------------------------------------------------------------------ */
/* Cloudflare                                                          */
/* ------------------------------------------------------------------ */

const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';
const CF_TIMEOUT_MS = 10_000;
const CF_RESPONSE_CAP = 256 * 1024;

interface CloudflareRecord {
  id?: unknown;
  type?: unknown;
  name?: unknown;
  content?: unknown;
  ttl?: unknown;
  comment?: unknown;
  proxied?: unknown;
  data?: { priority?: unknown; weight?: unknown; port?: unknown; target?: unknown } | null;
}

function cfRecordToExisting(raw: CloudflareRecord): ExistingDnsRecord | null {
  if (typeof raw.id !== 'string' || typeof raw.type !== 'string' || typeof raw.name !== 'string') {
    return null;
  }
  const data = raw.data && typeof raw.data === 'object' ? raw.data : null;
  return {
    id: raw.id,
    type: raw.type.toUpperCase(),
    name: raw.name.toLowerCase().replace(/\.$/, ''),
    content: typeof raw.content === 'string' ? raw.content : '',
    srv: data && typeof data.target === 'string'
      ? {
          priority: Number(data.priority) || 0,
          weight: Number(data.weight) || 0,
          port: Number(data.port) || 0,
          target: data.target.toLowerCase().replace(/\.$/, ''),
        }
      : null,
    ttl: Number(raw.ttl) || 0,
    comment: typeof raw.comment === 'string' ? raw.comment : '',
    proxied: raw.proxied === true,
  };
}

export class CloudflareDnsProvider implements DnsProvider {
  readonly kind = 'cloudflare' as const;
  private readonly zoneId: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;

  constructor(opts: { zoneId: string; token: string; fetchFn?: typeof fetch }) {
    this.zoneId = opts.zoneId;
    this.token = opts.token;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private async request(
    path: string, init: RequestInit = {},
  ): Promise<{ result: unknown; totalPages: number }> {
    let response: Response;
    try {
      response = await this.fetchFn(`${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(this.zoneId)}/dns_records${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          ...(init.headers ?? {}),
        },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(CF_TIMEOUT_MS),
      });
    } catch (error) {
      // Network/timeout: never echo the request (it carries the token).
      throw new DnsProviderError(
        `Cloudflare DNS không liên lạc được (${error instanceof Error ? error.name : 'network error'}).`,
        502,
      );
    }
    /* Stream with a hard cap: response.text() buffered the ENTIRE
       body before the slice, so the 256KiB "cap" bounded nothing —
       a compromised/misdirected endpoint (or a zone with a huge
       record list) could stream unbounded bytes into panel memory
       inside the 10s timeout. Cancel as soon as the cap is crossed;
       a truncated body then fails JSON parsing as a generic error. */
    let text = '';
    try {
      const reader = response.body?.getReader();
      if (reader) {
        const decoder = new TextDecoder();
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > CF_RESPONSE_CAP) {
            await reader.cancel().catch(() => {});
            text = '';
            break;
          }
          text += decoder.decode(value, { stream: true });
        }
        if (text) text += decoder.decode();
      }
    } catch { text = ''; }
    let parsed: {
      success?: unknown; result?: unknown;
      result_info?: { total_pages?: unknown };
      errors?: Array<{ code?: unknown; message?: unknown }>;
    } = {};
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch { /* handled below as a generic failure */ }
    if (!response.ok || parsed.success !== true) {
      const first = Array.isArray(parsed.errors) ? parsed.errors[0] : undefined;
      const detail = first && typeof first.message === 'string'
        ? ` [${typeof first.code === 'number' ? first.code : '?'}] ${first.message.slice(0, 200)}`
        : '';
      throw new DnsProviderError(
        `Cloudflare DNS trả lỗi ${response.status}.${detail}`,
        response.status >= 400 && response.status < 500 ? response.status : 502,
      );
    }
    const totalPages = Number(parsed.result_info?.total_pages);
    return {
      result: parsed.result,
      totalPages: Number.isInteger(totalPages) && totalPages >= 1 ? totalPages : 1,
    };
  }

  async listByName(name: string): Promise<ExistingDnsRecord[]> {
    /* Round5: reconcile decisions (conflict guard, stale deletes,
       exact-match adoption) are only sound on the COMPLETE record set
       at a name. per_page=100 without pagination silently hid record
       101+: a foreign/stale SRV beyond the page kept routing players
       while sync reported success. Follow pages, and fail closed past
       a sane cap instead of reconciling from a partial view. */
    const MAX_PAGES = 10;
    const records: ExistingDnsRecord[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const query = new URLSearchParams({ name, per_page: '100', page: String(page) });
      const { result, totalPages } = await this.request(`?${query.toString()}`);
      if (totalPages > MAX_PAGES) {
        throw new DnsProviderError(
          `Cloudflare DNS có quá nhiều bản ghi tại ${name} (${totalPages} trang); từ chối đồng bộ từ danh sách một phần.`,
        );
      }
      if (!Array.isArray(result)) return records;
      records.push(...result
        .map((raw) => cfRecordToExisting(raw as CloudflareRecord))
        .filter((record): record is ExistingDnsRecord => record !== null));
      if (page >= totalPages) return records;
    }
    return records;
  }

  async upsert(record: DesiredDnsRecord, existingId?: string): Promise<string> {
    const body: Record<string, unknown> = {
      type: record.type,
      name: record.name,
      ttl: record.ttl,
      proxied: false,
      comment: record.comment,
    };
    if (record.type === 'SRV' && record.srv) {
      body.data = {
        priority: record.srv.priority,
        weight: record.srv.weight,
        port: record.srv.port,
        target: record.srv.target,
      };
    } else {
      body.content = record.content;
    }
    const { result } = existingId
      ? await this.request(`/${encodeURIComponent(existingId)}`, { method: 'PUT', body: JSON.stringify(body) })
      : await this.request('', { method: 'POST', body: JSON.stringify(body) });
    const created = cfRecordToExisting((result ?? {}) as CloudflareRecord);
    if (!created) throw new DnsProviderError('Cloudflare DNS không trả về bản ghi vừa tạo.');
    /* Round5: never persist a provider-record ref for a different
       record than requested (misdirected/compromised endpoint): the
       stored id drives later deletes. Fields the response omits are
       re-verified by the next list; fields it carries must match. */
    const nameMismatch = created.name !== record.name.toLowerCase().replace(/\.$/, '');
    const contentMismatch = record.type === 'SRV'
      ? Boolean(created.srv && record.srv
        && (created.srv.port !== record.srv.port
          || created.srv.target !== record.srv.target.toLowerCase().replace(/\.$/, '')))
      : Boolean(created.content
        && created.content.toLowerCase().replace(/\.$/, '')
          !== record.content.toLowerCase().replace(/\.$/, ''));
    if (created.type !== record.type || nameMismatch || contentMismatch) {
      throw new DnsProviderError('Cloudflare DNS trả về bản ghi không khớp yêu cầu; từ chối lưu tham chiếu.');
    }
    return created.id;
  }

  async deleteRecord(id: string): Promise<void> {
    try {
      await this.request(`/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (error) {
      // Already gone (manual cleanup / earlier partial reconcile) is success.
      if (error instanceof DnsProviderError && error.status === 404) return;
      throw error;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Mock (tests + local demo; never production)                         */
/* ------------------------------------------------------------------ */

export class MockDnsProvider implements DnsProvider {
  readonly kind = 'mock' as const;
  readonly records = new Map<string, ExistingDnsRecord>();
  /** Test hook: next N operations throw, simulating a provider outage. */
  failNext = 0;
  private seq = 0;

  private maybeFail() {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new DnsProviderError('Mock DNS provider outage (test).', 503);
    }
  }

  async listByName(name: string): Promise<ExistingDnsRecord[]> {
    this.maybeFail();
    const wanted = name.toLowerCase();
    return [...this.records.values()].filter((record) => record.name === wanted);
  }

  async upsert(record: DesiredDnsRecord, existingId?: string): Promise<string> {
    this.maybeFail();
    const id = existingId && this.records.has(existingId)
      ? existingId
      : `mock-${++this.seq}`;
    this.records.set(id, {
      id,
      type: record.type,
      name: record.name.toLowerCase(),
      content: record.content,
      srv: record.srv ? { ...record.srv } : null,
      ttl: record.ttl,
      comment: record.comment,
      proxied: false,
    });
    return id;
  }

  async deleteRecord(id: string): Promise<void> {
    this.maybeFail();
    this.records.delete(id);
  }

  /** Test/demo helper: seed a record as if a human created it in the zone. */
  seed(record: Omit<ExistingDnsRecord, 'id'>): string {
    const id = `mock-seed-${++this.seq}`;
    this.records.set(id, { ...record, id, name: record.name.toLowerCase() });
    return id;
  }
}

/* ------------------------------------------------------------------ */
/* Env factory                                                         */
/* ------------------------------------------------------------------ */

export type DnsProviderConfigState =
  | { state: 'ready'; kind: 'cloudflare' | 'mock' }
  | { state: 'unconfigured' }
  | { state: 'partial'; missing: string[] }
  | { state: 'invalid'; reason: string };

const ZONE_ID_RE = /^[0-9a-f]{32}$/i;

/**
 * Describe the DNS provider configuration without constructing it (panel /
 * env-check surfacing). Never includes secret values.
 */
export function dnsProviderConfigState(
  env: Record<string, string | undefined> = process.env,
): DnsProviderConfigState {
  const provider = (env.MICAHOST_DNS_PROVIDER ?? '').trim().toLowerCase();
  if (provider === 'off' || provider === 'none') return { state: 'unconfigured' };
  if (provider === 'mock') {
    const production = isProductionEnv(env);
    return production
      ? { state: 'invalid', reason: 'MICAHOST_DNS_PROVIDER=mock is not allowed in production.' }
      : { state: 'ready', kind: 'mock' };
  }
  if (provider && provider !== 'cloudflare') {
    return { state: 'invalid', reason: 'MICAHOST_DNS_PROVIDER must be cloudflare, mock or off.' };
  }
  const token = (env.MICAHOST_CLOUDFLARE_API_TOKEN ?? '').trim();
  const zoneId = (env.MICAHOST_CLOUDFLARE_ZONE_ID ?? '').trim();
  if (!token && !zoneId) {
    return provider === 'cloudflare'
      ? { state: 'partial', missing: ['MICAHOST_CLOUDFLARE_API_TOKEN', 'MICAHOST_CLOUDFLARE_ZONE_ID'] }
      : { state: 'unconfigured' };
  }
  const missing: string[] = [];
  if (!token) missing.push('MICAHOST_CLOUDFLARE_API_TOKEN');
  if (!zoneId) missing.push('MICAHOST_CLOUDFLARE_ZONE_ID');
  if (missing.length) return { state: 'partial', missing };
  if (!ZONE_ID_RE.test(zoneId)) {
    return { state: 'invalid', reason: 'MICAHOST_CLOUDFLARE_ZONE_ID must be the 32-hex Cloudflare zone id.' };
  }
  if (token.length < 20 || /\s/.test(token)) {
    return { state: 'invalid', reason: 'MICAHOST_CLOUDFLARE_API_TOKEN looks malformed (too short or contains whitespace).' };
  }
  return { state: 'ready', kind: 'cloudflare' };
}

/* L10: the mock is a process-wide singleton — re-instantiating it per
   sync made dev/demo "synced" records vanish between calls. */
let sharedMockProvider: MockDnsProvider | null = null;

/** Construct the configured provider, or null when unconfigured/invalid. */
export function dnsProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchFn: typeof fetch = fetch,
): DnsProvider | null {
  const config = dnsProviderConfigState(env);
  if (config.state !== 'ready') return null;
  if (config.kind === 'mock') {
    sharedMockProvider ??= new MockDnsProvider();
    return sharedMockProvider;
  }
  return new CloudflareDnsProvider({
    zoneId: (env.MICAHOST_CLOUDFLARE_ZONE_ID ?? '').trim(),
    token: (env.MICAHOST_CLOUDFLARE_API_TOKEN ?? '').trim(),
    fetchFn,
  });
}
