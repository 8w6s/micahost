import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { database } from '../accounts';
import { recordHeartbeat, recordHeartbeatError } from '../heartbeat';
import { isNonPublicIpAddress } from '../ip-ranges';
import { createLogger } from '../logger';
import { recordSchedulerRun } from '../metrics';
import { RateLimiter } from '../rate-limit';
import { recordAdminAudit } from './coupons-audit';
import {
  dnsProviderConfigState,
  dnsProviderFromEnv,
  dnsRecordComment,
  isOurDnsComment,
  type DesiredDnsRecord,
  type DnsProvider,
  type ExistingDnsRecord,
} from './dns-provider';

/**
 * Free game subdomain + SRV allocation.
 *
 * Every game service may claim ONE clean address `<name>.<base>` where
 * `<base>` is MICAHOST_GAME_DOMAIN (e.g. `play.micahost.vn`); the feature
 * is fully off when the env var is unset/invalid. DNS records are synced
 * through the provider adapter (Cloudflare, env-token gated, or the mock
 * in dev/tests) by a reconcile loop:
 *
 *   - A/AAAA `<name>.<base>` -> node public host (CNAME when the node host
 *     is a hostname), so every game gets a memorable address.
 *   - SRV `_minecraft._tcp.<name>.<base>` -> node host:wake-port for
 *     Minecraft Java services, so players type just the name (no port)
 *     and the wake proxy — which multiplexes by handshake hostname —
 *     routes/wakes by the claimed name (see wake-node.ts / wake-proxy.ts).
 *     In wakeMode=off the SRV target port is the container's published
 *     host port; in panel mode it is the panel wake-proxy port.
 *
 * Name lifecycle: claim -> (rename, 24h cooldown, old name held) ->
 * release/termination (DNS records deleted, name held for a grace period
 * so a just-released community address cannot be sniped immediately; the
 * same account may reclaim its own held name). Uniqueness is enforced by
 * partial unique indexes + immediate transactions, so concurrent claims
 * of the same name produce exactly one winner.
 *
 * The base domain must be a dedicated namespace (e.g. play.<domain>):
 * reconcile owns A/AAAA/CNAME/SRV records at exactly the claimed names
 * under it and refuses to overwrite records carrying a foreign comment.
 */

const log = createLogger({ component: 'game-subdomain' });

export const SUBDOMAIN_MIN_LENGTH = 3;
export const SUBDOMAIN_MAX_LENGTH = 32;
export const SUBDOMAIN_RENAME_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const SUBDOMAIN_GRACE_MS = 14 * 86_400_000;
export const SUBDOMAIN_DNS_TTL = 300;
/** M7 anti-squat: claim needs real remaining term (session/near-expiry
 *  services cannot park a name behind the 14-day hold), held (not live)
 *  names per account are capped, and total live+held is capped. */
export const SUBDOMAIN_MIN_REMAINING_MS = 7 * 86_400_000;
export const SUBDOMAIN_MAX_HELD_PER_ACCOUNT = 5;
export const SUBDOMAIN_MAX_NAMES_PER_ACCOUNT = 25;
/** M1: one sync lease per row; write-backs CAS on sync_version. */
const SYNC_CLAIM_MS = 120_000;
const SYNC_BATCH_LIMIT = 50;
const SYNC_RETRY_BASE_MS = 60_000;
const SYNC_RETRY_MAX_MS = 6 * 60 * 60 * 1000;

export type SubdomainErrorCode =
  | 'feature-off'
  | 'invalid-name'
  | 'reserved-name'
  | 'blocked-name'
  | 'name-taken'
  | 'name-held'
  | 'already-claimed'
  | 'cooldown'
  | 'not-found'
  | 'forbidden'
  | 'service-ineligible'
  | 'rate-limited';

export class SubdomainError extends Error {
  readonly code: SubdomainErrorCode;
  readonly status: number;
  constructor(code: SubdomainErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'SubdomainError';
    this.code = code;
    this.status = status;
  }
}

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED_BASE_SUFFIXES = ['local', 'internal', 'localhost', 'invalid', 'test', 'example'];

/**
 * Normalized base domain from MICAHOST_GAME_DOMAIN, or null when the
 * feature is off (unset or not a plausible public domain). Accepts a
 * leading `*.` or trailing dot so operators can paste a wildcard record.
 */
export function gameDomain(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = (env.MICAHOST_GAME_DOMAIN ?? '').trim().toLowerCase()
    .replace(/^\*\./, '').replace(/\.$/, '');
  if (!raw || raw.length > 200 || isIP(raw)) return null;
  const labels = raw.split('.');
  if (labels.length < 2) return null;
  if (!labels.every((label) => LABEL_RE.test(label) && !label.startsWith('xn--'))) return null;
  if (!/^[a-z]{2,63}$/.test(labels[labels.length - 1])) return null;
  if (RESERVED_BASE_SUFFIXES.includes(labels[labels.length - 1])) return null;
  /* Round5: the base must be a dedicated namespace BELOW the shop
     origin (play.<domain>), never the origin host itself or its
     parent. With base == origin (or a parent of it), a claim is a
     sibling of the panel/www/api hosts and reconcile adopts/deletes
     unmarked operator records at that name (app/web/sg1.<domain>) —
     a customer claim could overwrite operator DNS. */
  const originHost = (() => {
    try { return new URL(env.MICAHOST_ORIGIN ?? '').hostname.toLowerCase().replace(/\.$/, ''); }
    catch { return ''; }
  })();
  const shopDomain = (env.MICAHOST_DOMAIN ?? '').trim().toLowerCase().replace(/\.$/, '');
  for (const protectedHost of [originHost, shopDomain]) {
    if (protectedHost && (raw === protectedHost || protectedHost.endsWith(`.${raw}`))) {
      return null;
    }
  }
  return raw;
}

export function subdomainFeatureEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return gameDomain(env) !== null;
}

/* Wake-mode env parsing mirrored from wake-proxy.ts / wake-node.ts
   (importing them here would cycle shop -> subdomain -> wake -> shop).
   Keep the semantics identical: typo fails closed to off; unset means
   panel mode iff MICAHOST_WAKE_PROXY_PORT is set. */
export type SubdomainWakeMode = 'node' | 'panel' | 'off';
export function subdomainWakeMode(
  env: Record<string, string | undefined> = process.env,
): SubdomainWakeMode {
  const raw = env.MICAHOST_WAKE_MODE?.trim().toLowerCase();
  if (raw === 'node' || raw === 'panel' || raw === 'off') return raw;
  if (raw) return 'off';
  return env.MICAHOST_WAKE_PROXY_PORT?.trim() ? 'panel' : 'off';
}

function wakeNodePort(env: Record<string, string | undefined>): number {
  const port = Number(env.MICAHOST_WAKE_NODE_PORT ?? 25565);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : 25565;
}

function wakePanelPort(env: Record<string, string | undefined>): number | null {
  const port = Number(env.MICAHOST_WAKE_PROXY_PORT ?? '');
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
}

function panelOriginHost(env: Record<string, string | undefined>): string | null {
  const origin = env.MICAHOST_ORIGIN?.trim();
  if (!origin) return null;
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' ? url.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Name validation                                                     */
/* ------------------------------------------------------------------ */

/** Names that must never be claimable: infrastructure, brand, trust. */
export const RESERVED_SUBDOMAIN_NAMES = new Set([
  'www', 'api', 'panel', 'admin', 'administrator', 'mail', 'smtp', 'pop', 'pop3',
  'imap', 'ftp', 'sftp', 'ssh', 'vpn', 'ns', 'ns1', 'ns2', 'dns', 'mx', 'root',
  'system', 'sys', 'micahost', 'mica', 'support', 'help', 'billing', 'status',
  'play', 'game', 'games', 'server', 'servers', 'node', 'nodes', 'wake',
  'proxy', 'mc', 'minecraft', 'mojang', 'microsoft', 'official', 'staff',
  'mod', 'moderator', 'owner', 'test', 'demo', 'dev', 'staging', 'prod',
  'internal', 'private', 'public', 'login', 'auth', 'oauth', 'account',
  'accounts', 'customer', 'customers', 'shop', 'store', 'checkout',
  'payment', 'payments', 'pay', 'wallet', 'topup', 'sepay', 'vietqr',
  'discord', 'telegram', 'youtube', 'facebook', 'google', 'cloudflare',
  'ovh', 'pterodactyl', 'wings', 'agent', 'backup', 'backups', 'db',
  'database', 'mysql', 'redis', 'localhost', 'broadcast', 'anycast', 'cdn',
  'static', 'assets', 'media', 'files', 'download', 'upload', 'update',
  'updates', 'security', 'abuse', 'postmaster', 'webmaster', 'hostmaster',
  'noreply', 'no-reply', 'info', 'contact', 'sales', 'marketing', 'blog',
  'news', 'forum', 'community', 'wiki', 'docs', 'git', 'github', 'panel2',
  'cpanel', 'directadmin', 'proxmox', 'docker', 'kubernetes', 'k8s',
  // Round5: operator-surface names a claim must never adopt/overwrite
  // or impersonate under the trusted base.
  'app', 'web', 'dashboard', 'portal', 'gateway', 'origin', 'edge',
  'verify', 'verification', 'secure', 'checkout', 'account-recovery',
]);

/** Round5: trust-bearing segments anywhere in the name
 *  (admin-panel, support-team, secure-login, sepay-vietqr,
 *  official-micahost) impersonate the operator under the trusted base
 *  even though the exact name is not reserved. Curated only: generic
 *  segments (panel-smp, dns-off-smp, game-night) stay claimable. */
const RESERVED_TRUST_SEGMENTS = new Set([
  'admin', 'administrator', 'support', 'billing', 'login', 'auth',
  'oauth', 'account', 'accounts', 'payment', 'payments', 'wallet',
  'topup', 'sepay', 'vietqr', 'official', 'staff', 'moderator',
  'owner', 'security', 'abuse', 'postmaster', 'webmaster',
  'hostmaster', 'micahost', 'verify', 'verification', 'checkout',
]);
/** Infra names with a numeric suffix (api2, ns3, node1, panel-2) are
 *  operator hostnames, not community names. */
const RESERVED_INFRA_NUMBERED =
  /^(?:www|api|panel|mail|smtp|pop|imap|ftp|sftp|ssh|vpn|ns|mx|node|agent|db|cdn|proxy|wake|auth|login|admin|support|billing|status|backup|database|redis|mysql|docker|proxmox|cpanel|gateway|edge|origin)-?\d+$/;

/**
 * Profanity-lite blocklist. Matched per hyphen segment (after leetspeak
 * folding) plus a few unambiguous substrings, so innocent names that merely
 * contain a short bad substring (class, shiitake, assassin) stay claimable.
 * This is a speed bump against obvious abuse, not a moderation system;
 * admins can force-release via releaseGameSubdomain.
 */
const BLOCKED_SEGMENTS = new Set([
  // EN
  'fuck', 'fucker', 'fucking', 'shit', 'bitch', 'bastard', 'asshole',
  'dick', 'cock', 'pussy', 'cunt', 'whore', 'slut', 'nigger', 'nigga',
  'faggot', 'retard', 'porn', 'sex', 'xxx', 'hentai', 'rape', 'nazi',
  'hitler', 'kys',
  // VI (segment-exact only; short forms are too ambiguous as substrings)
  'dit', 'dich', 'cac', 'lon', 'buoi', 'dcm', 'dmm', 'vcl', 'ditme',
  'dume', 'cailon', 'concac', 'thangcho', 'concho', 'chodien',
]);
const BLOCKED_SUBSTRINGS = ['fuck', 'nigger', 'nigga', 'faggot', 'pornhub'];

function foldLeetspeak(value: string): string {
  return value.replace(/[013457]/g, (ch) => ({ '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't' }[ch] ?? ch));
}

export type SubdomainNameVerdict =
  | { ok: true; name: string }
  | { ok: false; code: 'invalid-name' | 'reserved-name' | 'blocked-name'; message: string };

/**
 * Validate a claim label. Accepts the bare label or the full
 * `<name>.<base>` form when `baseDomain` is given (paste-friendly).
 */
export function validateSubdomainName(raw: string, baseDomain?: string | null): SubdomainNameVerdict {
  let name = String(raw ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (baseDomain && name.endsWith(`.${baseDomain}`)) {
    name = name.slice(0, -(baseDomain.length + 1));
  }
  const invalid = (message: string): SubdomainNameVerdict => ({ ok: false, code: 'invalid-name', message });
  if (!name) return invalid('Hãy nhập tên subdomain.');
  if (name.includes('.')) return invalid('Chỉ nhập một tên duy nhất (không chứa dấu chấm), ví dụ: smp-cua-toi.');
  if (name.length < SUBDOMAIN_MIN_LENGTH || name.length > SUBDOMAIN_MAX_LENGTH) {
    return invalid(`Tên subdomain dài ${SUBDOMAIN_MIN_LENGTH}–${SUBDOMAIN_MAX_LENGTH} ký tự.`);
  }
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name) || name.includes('--')) {
    return invalid('Tên subdomain chỉ gồm chữ thường a-z, số 0-9 và dấu gạch ngang (không bắt đầu/kết thúc bằng gạch ngang, không hai gạch liền nhau).');
  }
  if (/^\d+$/.test(name)) return invalid('Tên subdomain không được chỉ gồm số.');
  if (name.startsWith('xn--')) return invalid('Tên subdomain không được bắt đầu bằng xn--.');
  if (RESERVED_SUBDOMAIN_NAMES.has(name) || name.includes('micahost')
    || RESERVED_INFRA_NUMBERED.test(name)
    || name.split('-').some((segment) => RESERVED_TRUST_SEGMENTS.has(segment))) {
    return { ok: false, code: 'reserved-name', message: 'Tên này thuộc danh sách dành riêng của hệ thống, hãy chọn tên khác.' };
  }
  const folded = foldLeetspeak(name);
  const segments = folded.split('-');
  if (segments.some((segment) => BLOCKED_SEGMENTS.has(segment))
    || BLOCKED_SUBSTRINGS.some((bad) => folded.replace(/-/g, '').includes(bad))) {
    return { ok: false, code: 'blocked-name', message: 'Tên này chứa từ không phù hợp, hãy chọn tên khác.' };
  }
  return { ok: true, name };
}

/** Minecraft Java (SRV-capable) vs other games, from product/image text.
 *  Bedrock is UDP and must NOT get a _minecraft._tcp SRV record. */
export function isMinecraftJavaService(
  productName: string,
  dockerImage?: string | null,
  selectedOs?: string | null,
): boolean {
  const text = `${productName} ${dockerImage ?? ''} ${selectedOs ?? ''}`.toLowerCase();
  if (/bedrock|pocketmine|nukkit|powernukkit/.test(text)) return false;
  return /minecraft|paper|purpur|spigot|bukkit|fabric|forge|neoforge|velocity|waterfall|bungeecord|folia|vanilla.*java|java.*vanilla/.test(text);
}

/* ------------------------------------------------------------------ */
/* Schema                                                              */
/* ------------------------------------------------------------------ */

const schemaReadyFor = new WeakSet<object>();
export function ensureSubdomainSchema(db: ReturnType<typeof database>): void {
  if (schemaReadyFor.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS game_subdomains (
    id TEXT PRIMARY KEY,
    service_id TEXT NOT NULL,
    account_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    fqdn TEXT NOT NULL,
    base_domain TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
    sync_status TEXT NOT NULL DEFAULT 'pending'
      CHECK (sync_status IN ('pending', 'synced', 'error', 'deleting', 'deleted')),
    target_host TEXT,
    target_port INTEGER,
    minecraft INTEGER NOT NULL DEFAULT 0,
    provider_records TEXT NOT NULL DEFAULT '[]',
    previous_fqdn TEXT,
    last_error TEXT,
    sync_attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER,
    last_synced_at INTEGER,
    claimed_at INTEGER NOT NULL,
    renamed_at INTEGER,
    released_at INTEGER,
    grace_until INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  /* One live claim per service, one live owner per name — the race
     backstop behind the immediate-transaction checks. Released rows keep
     blocking the name until their grace expires (checked in code; the
     partial index covers active rows). */
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS game_subdomains_service_live
    ON game_subdomains(service_id) WHERE status = 'active'`);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS game_subdomains_name_live
    ON game_subdomains(lower(name)) WHERE status = 'active'`);
  db.run(`CREATE INDEX IF NOT EXISTS game_subdomains_sync_due
    ON game_subdomains(sync_status, next_retry_at)`);
  const columns = new Set(
    db.query<{ name: string }, []>('PRAGMA table_info(game_subdomains)').all().map((r) => r.name),
  );
  const addColumn = (name: string, ddl: string) => {
    if (!columns.has(name)) db.run(`ALTER TABLE game_subdomains ADD COLUMN ${ddl}`);
  };
  addColumn('sync_version', 'sync_version INTEGER NOT NULL DEFAULT 0');
  addColumn('sync_claim_token', "sync_claim_token TEXT NOT NULL DEFAULT ''");
  addColumn('sync_claim_expires_at', 'sync_claim_expires_at INTEGER NOT NULL DEFAULT 0');
  db.run(`CREATE TABLE IF NOT EXISTS game_subdomain_holds (
    name TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL,
    service_id TEXT,
    reason TEXT NOT NULL CHECK (reason IN ('rename', 'released', 'terminated')),
    hold_until INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  schemaReadyFor.add(db);
}

interface SubdomainRow {
  id: string;
  service_id: string;
  account_id: number;
  name: string;
  fqdn: string;
  base_domain: string;
  status: 'active' | 'released';
  sync_status: 'pending' | 'synced' | 'error' | 'deleting' | 'deleted';
  target_host: string | null;
  target_port: number | null;
  minecraft: number;
  provider_records: string;
  previous_fqdn: string | null;
  last_error: string | null;
  sync_attempts: number;
  next_retry_at: number | null;
  last_synced_at: number | null;
  claimed_at: number;
  renamed_at: number | null;
  released_at: number | null;
  grace_until: number | null;
  created_at: number;
  updated_at: number;
  sync_version: number;
  sync_claim_token: string;
  sync_claim_expires_at: number;
}

export interface GameSubdomainView {
  enabled: boolean;
  baseDomain: string | null;
  providerConfigured: boolean;
  name: string | null;
  fqdn: string | null;
  /** Address players type: fqdn for Minecraft (SRV hides the port),
   *  fqdn:port for other games when the port is known. */
  address: string | null;
  minecraft: boolean;
  /** Wake-on-join exists only in node/panel mode; with wake off the
   *  SRV points at the container port and joining cannot wake a
   *  sleeping server, so copy must branch on this (bughunt36 H2). */
  wakeMode: SubdomainWakeMode;
  /** Claim eligibility up front (bughunt36 H4): hourly-session and
   *  short-term services are refused by claim, so the panel shows
   *  why instead of a live form that can only fail. */
  eligible: boolean;
  ineligibleReason: 'session' | 'term' | 'inactive' | 'not-game' | null;
  /** Effective SRV port for Minecraft (wake port in node/panel mode,
   *  published port when wake is off) once synced; the custom-domain
   *  guide must publish THIS port or joins bypass the wake proxy. */
  srvPort: number | null;
  syncStatus: 'pending' | 'synced' | 'error' | 'deleting' | 'deleted' | null;
  syncError: string | null;
  lastSyncedAt: number | null;
  claimedAt: number | null;
  /** Epoch ms when rename unlocks; null = rename allowed now. */
  renameAvailableAt: number | null;
}

interface SubdomainViewContext {
  minecraft: boolean;
  eligible: boolean;
  ineligibleReason: GameSubdomainView['ineligibleReason'];
}

function rowToView(
  row: SubdomainRow | null,
  env: Record<string, string | undefined>,
  now: number,
  context?: SubdomainViewContext,
): GameSubdomainView {
  const base = gameDomain(env);
  const providerConfigured = dnsProviderConfigState(env).state === 'ready';
  const wakeMode = subdomainWakeMode(env);
  if (!row || row.status !== 'active') {
    return {
      enabled: base !== null,
      baseDomain: base,
      providerConfigured,
      name: null,
      fqdn: null,
      address: null,
      /* Pre-claim the service itself decides Minecraft-ness; the old
         hardcoded false made the card promise "no port" to every
         game and hide the SRV note from Minecraft (bughunt36 H2). */
      minecraft: context?.minecraft ?? false,
      wakeMode,
      eligible: context?.eligible ?? true,
      ineligibleReason: context?.ineligibleReason ?? null,
      srvPort: null,
      syncStatus: null,
      syncError: null,
      lastSyncedAt: null,
      claimedAt: null,
      renameAvailableAt: null,
    };
  }
  const minecraft = row.minecraft === 1;
  /* Bughunt58: non-Minecraft games have no SRV, so a bare fqdn reads
     as the default port. Until the assigned port is known/synced
     there is no joinable subdomain address to show. */
  const address = minecraft
    ? row.fqdn
    : row.target_port
      ? `${row.fqdn}:${row.target_port}`
      : null;
  const renameAvailableAt = row.renamed_at && now - row.renamed_at < SUBDOMAIN_RENAME_COOLDOWN_MS
    ? row.renamed_at + SUBDOMAIN_RENAME_COOLDOWN_MS
    : null;
  return {
    enabled: base !== null,
    baseDomain: base,
    providerConfigured,
    name: row.name,
    fqdn: row.fqdn,
    address,
    minecraft,
    wakeMode,
    eligible: context?.eligible ?? true,
    ineligibleReason: context?.ineligibleReason ?? null,
    srvPort: minecraft && row.sync_status === 'synced' ? row.target_port : null,
    syncStatus: row.sync_status,
    syncError: row.last_error,
    lastSyncedAt: row.last_synced_at,
    claimedAt: row.claimed_at,
    renameAvailableAt,
  };
}

function getRowByService(db: ReturnType<typeof database>, serviceId: string): SubdomainRow | null {
  ensureSubdomainSchema(db);
  return db.query<SubdomainRow, [string]>(
    "SELECT * FROM game_subdomains WHERE service_id = ? AND status = 'active'",
  ).get(serviceId) ?? null;
}

/** Claimed fqdn for a service (wake routing / panel address), or null. */
export function claimedSubdomainFqdn(serviceId: string): string | null {
  const db = database();
  ensureSubdomainSchema(db);
  const row = db.query<{ fqdn: string }, [string]>(
    "SELECT fqdn FROM game_subdomains WHERE service_id = ? AND status = 'active'",
  ).get(serviceId);
  return row?.fqdn ?? null;
}

/** Mirror of loadEligibleService's gates, as view state (no throw):
 *  the panel must not offer a claim form to a session/short-term/
 *  inactive service that claim would refuse (bughunt36 H4). */
function subdomainViewContext(
  db: ReturnType<typeof database>, serviceId: string, now: number,
): SubdomainViewContext {
  const svc = db.query<{
    product_name: string; panel_type: string; status: string;
    docker_image: string | null; selected_os: string | null;
    expires_at: number;
  }, [string]>(
    'SELECT product_name, panel_type, status, docker_image, selected_os, expires_at FROM services WHERE id = ?',
  ).get(serviceId);
  if (!svc) return { minecraft: false, eligible: false, ineligibleReason: 'inactive' };
  const minecraft = isMinecraftJavaService(
    svc.product_name, svc.docker_image, svc.selected_os);
  const no = (ineligibleReason: SubdomainViewContext['ineligibleReason']) =>
    ({ minecraft, eligible: false, ineligibleReason });
  if (svc.panel_type !== 'game') return no('not-game');
  if (svc.status !== 'active') return no('inactive');
  if (tableExists(db, 'rental_sessions')
    && db.query<{ id: string }, [string]>(
      'SELECT id FROM rental_sessions WHERE service_id = ? LIMIT 1',
    ).get(serviceId)) return no('session');
  if (!isPayByPlayService(db, serviceId)
    && svc.expires_at <= now + SUBDOMAIN_MIN_REMAINING_MS) return no('term');
  return { minecraft, eligible: true, ineligibleReason: null };
}

/* Ux11: the raw provider error (zone/record/request id) is operator
   detail, not customer copy. Customer surfaces get syncStatus only;
   the DB row keeps last_error for admin/support. */
export function customerGameSubdomainView(
  view: GameSubdomainView,
): GameSubdomainView {
  return { ...view, syncError: null };
}

export function getGameSubdomain(
  serviceId: string,
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
): GameSubdomainView {
  const db = database();
  return rowToView(getRowByService(db, serviceId), env, now,
    subdomainViewContext(db, serviceId, now));
}

/* ------------------------------------------------------------------ */
/* Audit                                                               */
/* ------------------------------------------------------------------ */

function auditSubdomain(
  db: ReturnType<typeof database>,
  actorId: number,
  serviceId: string,
  fqdn: string,
  action: string,
  detail: string,
): void {
  try {
    recordAdminAudit(actorId, action, 'game-subdomain', fqdn, detail);
  } catch (error) {
    log.warn('subdomain.audit_failed', { serviceId, fqdn, err: error });
  }
  try {
    const svc = db.query<{ status: string }, [string]>(
      'SELECT status FROM services WHERE id = ?',
    ).get(serviceId);
    if (svc) {
      db.query(`INSERT INTO service_events
        (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
        VALUES (?, ?, 'status', ?, ?, ?, ?)`)
        .run(serviceId, actorId, svc.status, svc.status, detail.slice(0, 240), Date.now());
    }
  } catch (error) {
    log.warn('subdomain.event_failed', { serviceId, fqdn, err: error });
  }
}

/* ------------------------------------------------------------------ */
/* Claim / rename / release                                            */
/* ------------------------------------------------------------------ */

const claimLimiter = new RateLimiter();

interface ServiceForSubdomain {
  id: string;
  account_id: number;
  product_name: string;
  panel_type: string;
  status: string;
  docker_image: string | null;
  selected_os: string | null;
  expires_at: number;
}

function tableExists(db: ReturnType<typeof database>, name: string): boolean {
  return Boolean(db.query<{ name: string }, [string]>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name));
}

/** Pay-by-play services have no monthly expiry (expires_at is stale). */
function isPayByPlayService(db: ReturnType<typeof database>, serviceId: string): boolean {
  if (tableExists(db, 'service_sleep_settings')) {
    const row = db.query<{ billing_type: string }, [string]>(
      'SELECT billing_type FROM service_sleep_settings WHERE service_id = ?',
    ).get(serviceId);
    if (row?.billing_type === 'pay_by_play') return true;
  }
  const row = db.query<{ provision_config: string | null }, [string]>(`
    SELECT cp.provision_config FROM services s
    LEFT JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE s.id = ?`).get(serviceId);
  if (!row?.provision_config) return false;
  try {
    const parsed = JSON.parse(row.provision_config) as Record<string, unknown>;
    return parsed.billingType === 'pay_by_play' || parsed.billing_type === 'pay_by_play';
  } catch { return false; }
}

function loadEligibleService(
  db: ReturnType<typeof database>,
  serviceId: string,
  accountId: number,
  now: number,
  mode: 'claim' | 'rename',
): ServiceForSubdomain {
  const svc = db.query<ServiceForSubdomain, [string]>(
    'SELECT id, account_id, product_name, panel_type, status, docker_image, selected_os, expires_at FROM services WHERE id = ?',
  ).get(serviceId);
  if (!svc) throw new SubdomainError('not-found', 'Không tìm thấy dịch vụ.', 404);
  if (svc.account_id !== accountId) {
    throw new SubdomainError('forbidden', 'Subdomain này thuộc về tài khoản khác.', 403);
  }
  if (svc.panel_type !== 'game') {
    throw new SubdomainError('service-ineligible', 'Subdomain miễn phí chỉ dành cho máy chủ game.', 409);
  }
  if (svc.status !== 'active') {
    throw new SubdomainError('service-ineligible', 'Dịch vụ cần đang hoạt động mới nhận được subdomain.', 409);
  }
  // M7: ephemeral session services must not park names behind the
  // 14-day post-termination hold.
  if (tableExists(db, 'rental_sessions')
    && db.query<{ id: string }, [string]>(
      'SELECT id FROM rental_sessions WHERE service_id = ? LIMIT 1',
    ).get(serviceId)) {
    throw new SubdomainError('service-ineligible',
      'Subdomain miễn phí dành cho máy chủ game dài hạn, không áp dụng cho buổi chơi theo giờ.', 409);
  }
  if (!isPayByPlayService(db, serviceId)) {
    /* L6 (bughunt8): rename needs the same remaining term as claim —
       otherwise a dying service parks two names (new live name +
       14-day hold on the old) past expiry. */
    if (svc.expires_at <= now + SUBDOMAIN_MIN_REMAINING_MS) {
      throw new SubdomainError('service-ineligible',
        mode === 'claim'
          ? 'Dịch vụ cần còn hạn ít nhất 7 ngày mới nhận được subdomain. Hãy gia hạn trước rồi thử lại.'
          : 'Dịch vụ cần còn hạn ít nhất 7 ngày mới đổi tên subdomain được. Hãy gia hạn trước rồi thử lại.', 409);
    }
  }
  return svc;
}

/** L10/L6: an explicitly-off / invalid / partial DNS provider can
 *  never sync, so claims would only squat names. Fully unconfigured
 *  still allows the operator-staging pending flow. */
function assertDnsClaimable(env: Record<string, string | undefined>): void {
  const raw = (env.MICAHOST_DNS_PROVIDER ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === 'none') {
    throw new SubdomainError('feature-off',
      'Đồng bộ DNS subdomain đang tắt trên hệ thống nên chưa nhận tên được.', 409);
  }
  const config = dnsProviderConfigState(env);
  if (config.state === 'invalid') {
    throw new SubdomainError('feature-off',
      'Cấu hình DNS subdomain đang lỗi nên chưa nhận tên được; quản trị cần sửa cấu hình trước.', 409);
  }
  if (config.state === 'partial') {
    throw new SubdomainError('feature-off',
      `Cấu hình DNS subdomain chưa đủ (thiếu ${config.missing.join(', ')}) nên địa chỉ sẽ không đồng bộ được; quản trị cần bổ sung trước.`, 409);
  }
}

/** M7: per-account live+held caps + release/claim shared cooldown. */
function assertAntiSquat(
  db: ReturnType<typeof database>,
  input: { serviceId: string; accountId: number; name: string; renamingFrom?: string },
  now: number,
): void {
  const live = db.query<{ name: string }, [number]>(
    "SELECT name FROM game_subdomains WHERE account_id = ? AND status = 'active'",
  ).all(input.accountId).map((r) => r.name.toLowerCase());
  const held = new Set<string>();
  for (const row of db.query<{ name: string }, [number, number]>(
    'SELECT name FROM game_subdomain_holds WHERE account_id = ? AND hold_until > ?',
  ).all(input.accountId, now)) held.add(row.name.toLowerCase());
  for (const row of db.query<{ name: string }, [number, number]>(
    `SELECT name FROM game_subdomains WHERE account_id = ? AND status = 'released'
      AND grace_until IS NOT NULL AND grace_until > ?`,
  ).all(input.accountId, now)) held.add(row.name.toLowerCase());
  for (const name of live) held.delete(name);
  const reclaimingOwn = held.has(input.name) || live.includes(input.name);
  /* L7 (bughunt9): rename keeps the live count constant (old name
     becomes a hold, new name becomes live), so the total cap must
     not block an account already at cap from renaming. The held cap
     still applies to the projected hold count after the rename. */
  const projectedHeld = input.renamingFrom
    ? held.size + (held.has(input.name) ? 0 : 1)
    : held.size;
  if (input.renamingFrom
    ? projectedHeld > SUBDOMAIN_MAX_HELD_PER_ACCOUNT
    : !reclaimingOwn && held.size >= SUBDOMAIN_MAX_HELD_PER_ACCOUNT) {
    throw new SubdomainError('rate-limited',
      `Tài khoản đang giữ chỗ ${held.size} tên subdomain vừa giải phóng/đổi tên (tối đa ${SUBDOMAIN_MAX_HELD_PER_ACCOUNT}). `
      + 'Hãy nhận lại một tên đang giữ hoặc chờ hết thời gian giữ chỗ.', 429);
  }
  if (!input.renamingFrom && !reclaimingOwn
    && live.length + held.size >= SUBDOMAIN_MAX_NAMES_PER_ACCOUNT) {
    throw new SubdomainError('rate-limited',
      `Tài khoản đã đạt giới hạn ${SUBDOMAIN_MAX_NAMES_PER_ACCOUNT} tên subdomain (đang dùng + giữ chỗ).`, 429);
  }
  /* Release -> claim a *different* name on the same service shares the
     24h rename cooldown; reclaiming the same name (undo) is immediate. */
  const recentRelease = db.query<{ name: string; created_at: number }, [string, number]>(
    `SELECT name, created_at FROM game_subdomain_holds
     WHERE service_id = ? AND reason IN ('released', 'terminated') AND created_at > ?
     ORDER BY created_at DESC LIMIT 1`,
  ).get(input.serviceId, now - SUBDOMAIN_RENAME_COOLDOWN_MS);
  if (recentRelease && recentRelease.name.toLowerCase() !== input.name) {
    const hours = Math.ceil(
      (recentRelease.created_at + SUBDOMAIN_RENAME_COOLDOWN_MS - now) / 3_600_000);
    throw new SubdomainError('cooldown',
      `Vừa giải phóng subdomain ${recentRelease.name} gần đây, chờ khoảng ${hours} giờ nữa mới nhận tên khác được `
      + '(nhận lại đúng tên cũ thì được ngay).', 429);
  }
}

function sweepExpiredHolds(db: ReturnType<typeof database>, now: number): void {
  db.query('DELETE FROM game_subdomain_holds WHERE hold_until <= ?').run(now);
  /* Released rows past grace with DNS already deleted are history; the
     audit log keeps the trail. Rows still deleting stay until reconcile
     finishes the provider cleanup. */
  db.query(`DELETE FROM game_subdomains
    WHERE status = 'released' AND sync_status = 'deleted'
      AND grace_until IS NOT NULL AND grace_until <= ?`).run(now);
}

/** Throws name-taken / name-held when `name` is unavailable to `accountId`. */
function assertNameAvailable(
  db: ReturnType<typeof database>,
  name: string,
  accountId: number,
  exceptServiceId: string | null,
  now: number,
): void {
  const active = db.query<{ service_id: string }, [string]>(
    "SELECT service_id FROM game_subdomains WHERE lower(name) = ? AND status = 'active'",
  ).get(name);
  if (active && active.service_id !== exceptServiceId) {
    throw new SubdomainError('name-taken', 'Tên này đã có người dùng, hãy chọn tên khác.', 409);
  }
  const released = db.query<{ account_id: number; grace_until: number | null }, [string]>(
    "SELECT account_id, grace_until FROM game_subdomains WHERE lower(name) = ? AND status = 'released' ORDER BY grace_until DESC LIMIT 1",
  ).get(name);
  if (released && released.grace_until && released.grace_until > now && released.account_id !== accountId) {
    throw new SubdomainError('name-held', 'Tên này vừa được giải phóng và đang trong thời gian giữ chỗ cho chủ cũ. Hãy chọn tên khác hoặc thử lại sau.', 409);
  }
  const hold = db.query<{ account_id: number; hold_until: number }, [string]>(
    'SELECT account_id, hold_until FROM game_subdomain_holds WHERE name = ?',
  ).get(name);
  if (hold && hold.hold_until > now && hold.account_id !== accountId) {
    throw new SubdomainError('name-held', 'Tên này vừa được giải phóng và đang trong thời gian giữ chỗ cho chủ cũ. Hãy chọn tên khác hoặc thử lại sau.', 409);
  }
}

export interface SubdomainMutationOptions {
  env?: Record<string, string | undefined>;
  now?: number;
  /** Actor for audit when an admin acts for the owner. Defaults to owner. */
  actorId?: number;
}

export function claimGameSubdomain(
  input: { serviceId: string; accountId: number; name: string },
  opts: SubdomainMutationOptions = {},
): GameSubdomainView {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const base = gameDomain(env);
  if (!base) {
    throw new SubdomainError('feature-off', 'Subdomain miễn phí chưa được bật trên hệ thống.', 409);
  }
  const verdict = validateSubdomainName(input.name, base);
  if (!verdict.ok) throw new SubdomainError(verdict.code, verdict.message);
  assertDnsClaimable(env);
  if (!claimLimiter.allow(`subdomain-claim:${input.accountId}`, 10, 3_600_000, now)
    || !claimLimiter.allow(`subdomain-claim-svc:${input.serviceId}`, 5, 3_600_000, now)) {
    throw new SubdomainError('rate-limited', 'Thao tác subdomain quá nhanh, chờ một lúc rồi thử lại.', 429);
  }
  const db = database();
  ensureSubdomainSchema(db);
  const fqdn = `${verdict.name}.${base}`;
  let replayedClaim = false;
  const run = db.transaction((): SubdomainRow => {
    sweepExpiredHolds(db, now);
    const svc = loadEligibleService(db, input.serviceId, input.accountId, now, 'claim');
    assertAntiSquat(db, { serviceId: svc.id, accountId: input.accountId, name: verdict.name }, now);
    const existing = getRowByService(db, svc.id);
    if (existing) {
      // Round7 double-submit: claiming the name this service already
      // holds replays the claim instead of erroring its own success.
      if (existing.name === verdict.name && existing.account_id === input.accountId) {
        replayedClaim = true;
        return existing;
      }
      throw new SubdomainError('already-claimed', `Dịch vụ đã có subdomain ${existing.fqdn}. Hãy đổi tên thay vì nhận thêm.`, 409);
    }
    assertNameAvailable(db, verdict.name, input.accountId, null, now);
    /* M5 (bughunt8): reclaiming the same name on the same service
       while its released row is still deleting REVIVES that row
       instead of inserting a second one — otherwise the old row's
       sync deletes the new row's DNS records (same service comment,
       same knownRef ids) and the name goes dark until re-verify.
       provider_records are kept: sync reuses records still present
       and recreates any already deleted. */
    const releasedRow = db.query<SubdomainRow, [string, string]>(
      `SELECT * FROM game_subdomains
       WHERE service_id = ? AND lower(name) = ? AND status = 'released'
       ORDER BY updated_at DESC LIMIT 1`,
    ).get(svc.id, verdict.name);
    if (releasedRow && releasedRow.account_id === input.accountId) {
      db.query(`UPDATE game_subdomains
        SET status = 'active', sync_status = 'pending', sync_attempts = 0,
            next_retry_at = NULL, last_error = NULL, released_at = NULL,
            grace_until = NULL, previous_fqdn = ?, fqdn = ?, base_domain = ?,
            minecraft = ?, claimed_at = ?, updated_at = ?,
            sync_version = sync_version + 1
        WHERE id = ?`)
        .run(
          /* L7 (bughunt9): a base-domain change since release must
             not orphan the old-fqdn records — previous_fqdn keeps
             pointing at them so sync deletes/reuses them. The sync
             lease is deliberately NOT cleared: an in-flight
             released-row sync keeps its claim, the revived row's
             sync queues behind it (sync-in-progress -> reconcile),
             instead of both syncs racing provider deletes/creates. */
          releasedRow.base_domain !== base
            ? releasedRow.fqdn
            : releasedRow.previous_fqdn,
          fqdn, base,
          isMinecraftJavaService(svc.product_name, svc.docker_image, svc.selected_os) ? 1 : 0,
          now, now, releasedRow.id);
      db.query('DELETE FROM game_subdomain_holds WHERE name = ? AND account_id = ?')
        .run(verdict.name, input.accountId);
      return db.query<SubdomainRow, [string]>(
        'SELECT * FROM game_subdomains WHERE id = ?').get(releasedRow.id)!;
    }
    const id = randomUUID();
    try {
      db.query(`INSERT INTO game_subdomains
        (id, service_id, account_id, name, fqdn, base_domain, status, sync_status,
         minecraft, claimed_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', 'pending', ?, ?, ?, ?)`)
        .run(id, svc.id, input.accountId, verdict.name, fqdn, base,
          isMinecraftJavaService(svc.product_name, svc.docker_image, svc.selected_os) ? 1 : 0, now, now, now);
    } catch (error) {
      /* Unique-index race backstop: another process claimed first. */
      if (error instanceof Error && /UNIQUE constraint/i.test(error.message)) {
        throw new SubdomainError('name-taken', 'Tên này đã có người dùng, hãy chọn tên khác.', 409);
      }
      throw error;
    }
    /* Reclaiming our own held name clears the hold. */
    db.query('DELETE FROM game_subdomain_holds WHERE name = ? AND account_id = ?')
      .run(verdict.name, input.accountId);
    return db.query<SubdomainRow, [string]>('SELECT * FROM game_subdomains WHERE id = ?').get(id)!;
  });
  const row = run.immediate();
  if (!replayedClaim) {
    auditSubdomain(db, opts.actorId ?? input.accountId, input.serviceId, fqdn,
      'Nhận subdomain game miễn phí', `Nhận subdomain ${fqdn} cho dịch vụ game`);
    log.info('subdomain.claimed', { serviceId: input.serviceId, fqdn });
  }
  return rowToView(row, env, now);
}

export function renameGameSubdomain(
  input: { serviceId: string; accountId: number; name: string },
  opts: SubdomainMutationOptions = {},
): GameSubdomainView {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const base = gameDomain(env);
  if (!base) {
    throw new SubdomainError('feature-off', 'Subdomain miễn phí chưa được bật trên hệ thống.', 409);
  }
  const verdict = validateSubdomainName(input.name, base);
  if (!verdict.ok) throw new SubdomainError(verdict.code, verdict.message);
  if (!claimLimiter.allow(`subdomain-claim:${input.accountId}`, 10, 3_600_000, now)
    || !claimLimiter.allow(`subdomain-claim-svc:${input.serviceId}`, 5, 3_600_000, now)) {
    throw new SubdomainError('rate-limited', 'Thao tác subdomain quá nhanh, chờ một lúc rồi thử lại.', 429);
  }
  const db = database();
  ensureSubdomainSchema(db);
  const fqdn = `${verdict.name}.${base}`;
  let previousFqdn = '';
  assertDnsClaimable(env);
  const run = db.transaction((): SubdomainRow => {
    sweepExpiredHolds(db, now);
    const svc = loadEligibleService(db, input.serviceId, input.accountId, now, 'rename');
    const existing = getRowByService(db, svc.id);
    if (!existing) {
      throw new SubdomainError('not-found', 'Dịch vụ chưa có subdomain để đổi tên. Hãy nhận một tên trước.', 404);
    }
    if (existing.name === verdict.name) return existing;
    /* L6: rename creates a 14-day hold on the old name, so the
       held/total caps apply exactly like claim (24h cooldown alone
       allowed ~14 held names via renames vs the 5 cap). */
    assertAntiSquat(db, {
      serviceId: svc.id, accountId: input.accountId, name: verdict.name,
      renamingFrom: existing.name,
    }, now);
    if (existing.renamed_at && now - existing.renamed_at < SUBDOMAIN_RENAME_COOLDOWN_MS) {
      const hours = Math.ceil((existing.renamed_at + SUBDOMAIN_RENAME_COOLDOWN_MS - now) / 3_600_000);
      throw new SubdomainError('cooldown', `Vừa đổi tên gần đây, chờ khoảng ${hours} giờ nữa mới đổi tiếp được (mỗi lần đổi cách nhau 24 giờ).`, 429);
    }
    assertNameAvailable(db, verdict.name, input.accountId, svc.id, now);
    previousFqdn = existing.fqdn;
    try {
      db.query(`UPDATE game_subdomains
        SET name = ?, fqdn = ?, base_domain = ?, previous_fqdn = ?,
            sync_status = 'pending', sync_attempts = 0, next_retry_at = NULL,
            last_error = NULL, renamed_at = ?, updated_at = ?,
            sync_version = sync_version + 1
        WHERE id = ?`)
        .run(verdict.name, fqdn, base, existing.fqdn, now, now, existing.id);
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint/i.test(error.message)) {
        throw new SubdomainError('name-taken', 'Tên này đã có người dùng, hãy chọn tên khác.', 409);
      }
      throw error;
    }
    /* Old name is held so nobody snipes the address players still have
       saved / DNS caches still resolve. */
    db.query(`INSERT INTO game_subdomain_holds (name, account_id, service_id, reason, hold_until, created_at)
      VALUES (?, ?, ?, 'rename', ?, ?)
      ON CONFLICT(name) DO UPDATE SET account_id = excluded.account_id,
        service_id = excluded.service_id, reason = excluded.reason,
        hold_until = excluded.hold_until, created_at = excluded.created_at`)
      .run(existing.name, input.accountId, svc.id, now + SUBDOMAIN_GRACE_MS, now);
    db.query('DELETE FROM game_subdomain_holds WHERE name = ? AND account_id = ?')
      .run(verdict.name, input.accountId);
    return db.query<SubdomainRow, [string]>('SELECT * FROM game_subdomains WHERE id = ?').get(existing.id)!;
  });
  const row = run.immediate();
  if (previousFqdn) {
    auditSubdomain(db, opts.actorId ?? input.accountId, input.serviceId, fqdn,
      'Đổi tên subdomain game', `Đổi subdomain ${previousFqdn} thành ${fqdn} (tên cũ giữ chỗ 14 ngày)`);
    log.info('subdomain.renamed', { serviceId: input.serviceId, from: previousFqdn, to: fqdn });
  }
  return rowToView(row, env, now);
}

/**
 * Release a service's subdomain: DNS records are deleted by reconcile and
 * the name is held for the grace period. Used by the owner action, admin
 * force-release, and service termination.
 */
export function releaseGameSubdomain(
  input: { serviceId: string; accountId: number; reason: 'released' | 'terminated' },
  opts: SubdomainMutationOptions = {},
): boolean {
  const now = opts.now ?? Date.now();
  const db = database();
  ensureSubdomainSchema(db);
  let releasedFqdn: string | null = null;
  const run = db.transaction((): boolean => {
    const row = getRowByService(db, input.serviceId);
    if (!row) return false;
    if (row.account_id !== input.accountId) {
      throw new SubdomainError('forbidden', 'Subdomain này thuộc về tài khoản khác.', 403);
    }
    releasedFqdn = row.fqdn;
    db.query(`UPDATE game_subdomains
      SET status = 'released', sync_status = 'deleting', sync_attempts = 0,
          next_retry_at = NULL, released_at = ?, grace_until = ?, updated_at = ?,
          sync_version = sync_version + 1
      WHERE id = ?`)
      .run(now, now + SUBDOMAIN_GRACE_MS, now, row.id);
    db.query(`INSERT INTO game_subdomain_holds (name, account_id, service_id, reason, hold_until, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET account_id = excluded.account_id,
        service_id = excluded.service_id, reason = excluded.reason,
        hold_until = excluded.hold_until, created_at = excluded.created_at`)
      .run(row.name, row.account_id, row.service_id, input.reason, now + SUBDOMAIN_GRACE_MS, now);
    return true;
  });
  const released = run.immediate();
  if (released && releasedFqdn) {
    auditSubdomain(db, opts.actorId ?? input.accountId, input.serviceId, releasedFqdn,
      input.reason === 'terminated' ? 'Giải phóng subdomain (dịch vụ chấm dứt)' : 'Giải phóng subdomain game',
      `Giải phóng subdomain ${releasedFqdn} (giữ chỗ tên 14 ngày)`);
    log.info('subdomain.released', { serviceId: input.serviceId, fqdn: releasedFqdn, reason: input.reason });
  }
  return released;
}

/** Termination hook: release whatever subdomain the service held. */
export function releaseSubdomainForTerminatedService(serviceId: string, now = Date.now()): boolean {
  const db = database();
  ensureSubdomainSchema(db);
  const row = getRowByService(db, serviceId);
  if (!row) return false;
  return releaseGameSubdomain(
    { serviceId, accountId: row.account_id, reason: 'terminated' },
    { now, actorId: row.account_id },
  );
}

/** Availability probe for the panel (validation + taken/held), rate-limited. */
export function checkSubdomainAvailability(
  input: { accountId: number; serviceId: string; name: string },
  opts: SubdomainMutationOptions = {},
): { available: boolean; name: string | null; fqdn: string | null; reason: string | null } {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const base = gameDomain(env);
  if (!base) return { available: false, name: null, fqdn: null, reason: 'Subdomain miễn phí chưa được bật trên hệ thống.' };
  const verdict = validateSubdomainName(input.name, base);
  if (!verdict.ok) return { available: false, name: null, fqdn: null, reason: verdict.message };
  if (!claimLimiter.allow(`subdomain-check:${input.accountId}`, 120, 3_600_000, now)) {
    throw new SubdomainError('rate-limited', 'Kiểm tra tên quá nhanh, chờ một lúc rồi thử lại.', 429);
  }
  const db = database();
  ensureSubdomainSchema(db);
  sweepExpiredHolds(db, now);
  try {
    assertNameAvailable(db, verdict.name, input.accountId, input.serviceId, now);
  } catch (error) {
    if (error instanceof SubdomainError) {
      return { available: false, name: verdict.name, fqdn: `${verdict.name}.${base}`, reason: error.message };
    }
    throw error;
  }
  return { available: true, name: verdict.name, fqdn: `${verdict.name}.${base}`, reason: null };
}

/* ------------------------------------------------------------------ */
/* DNS target + desired records                                        */
/* ------------------------------------------------------------------ */

export interface SubdomainTarget {
  /** Public node/panel host the address resolves to. */
  host: string;
  /** Port players effectively reach (wake port in wake modes). */
  port: number | null;
  minecraft: boolean;
}

const PLAIN_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

function publicTargetHost(value: string | null | undefined): string | null {
  const host = (value ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host.includes('..')) return null;
  if (isIP(host)) return isNonPublicIpAddress(host) ? null : host;
  if (!PLAIN_HOST_RE.test(host) || !host.includes('.')) return null;
  if (/\.(local|internal|localhost|invalid|test)$/.test(host)) return null;
  return host;
}

interface TargetServiceRow {
  product_name: string;
  docker_image: string | null;
  selected_os: string | null;
  status: string;
  ip_address: string | null;
  nat_public_host: string | null;
  published_host_port: number | null;
  node_nat_public_host: string | null;
}

/**
 * Where the claimed address should point right now, or null when the
 * target is not knowable yet (node has no public host configured, or a
 * direct-mode Minecraft service has no published port yet). Null keeps
 * the row pending with a surfaced reason; reconcile retries each tick.
 */
export function resolveSubdomainTarget(
  serviceId: string,
  env: Record<string, string | undefined> = process.env,
): SubdomainTarget | null {
  const db = database();
  const svc = db.query<TargetServiceRow, [string]>(`
    SELECT s.product_name, s.docker_image, s.selected_os, s.status, s.ip_address,
      s.nat_public_host, s.published_host_port,
      n.nat_public_host AS node_nat_public_host
    FROM services s
    LEFT JOIN infra_nodes n ON n.id = s.infra_node_id
    WHERE s.id = ?`).get(serviceId);
  if (!svc) return null;
  const minecraft = isMinecraftJavaService(svc.product_name, svc.docker_image, svc.selected_os);
  const mode = subdomainWakeMode(env);
  const publishedPort = svc.published_host_port
    && svc.published_host_port >= 1 && svc.published_host_port <= 65_535
    ? svc.published_host_port
    : null;

  if (minecraft && mode === 'panel') {
    /* Wake proxy lives on the panel host: SRV points at the panel origin
       hostname + proxy port, and the fqdn CNAMEs there too. */
    const host = publicTargetHost(panelOriginHost(env));
    const port = wakePanelPort(env);
    if (!host || !port) return null;
    return { host, port, minecraft };
  }
  const host = publicTargetHost(svc.node_nat_public_host)
    ?? publicTargetHost(svc.nat_public_host)
    ?? publicTargetHost(svc.ip_address);
  if (!host) return null;
  if (minecraft && mode === 'node') {
    /* SRV -> node wake-proxy port; the proxy multiplexes by the claimed
       hostname and wakes/splices to the container. */
    return { host, port: wakeNodePort(env), minecraft };
  }
  /* Direct mode (wake off, or non-Minecraft): address reaches the
     container's published host port. Unknown port = not ready yet. */
  if (!publishedPort) return null;
  return { host, port: publishedPort, minecraft };
}

/** Pure desired-record builder (unit-tested without a provider). */
export function buildDesiredDnsRecords(input: {
  fqdn: string;
  serviceId: string;
  target: SubdomainTarget;
}): DesiredDnsRecord[] {
  const { fqdn, target } = input;
  const comment = dnsRecordComment(input.serviceId);
  const records: DesiredDnsRecord[] = [];
  const family = isIP(target.host);
  if (family === 4) {
    records.push({ type: 'A', name: fqdn, content: target.host, ttl: SUBDOMAIN_DNS_TTL, comment });
  } else if (family === 6) {
    records.push({ type: 'AAAA', name: fqdn, content: target.host, ttl: SUBDOMAIN_DNS_TTL, comment });
  } else {
    records.push({ type: 'CNAME', name: fqdn, content: target.host, ttl: SUBDOMAIN_DNS_TTL, comment });
  }
  if (target.minecraft && target.port) {
    records.push({
      type: 'SRV',
      name: `_minecraft._tcp.${fqdn}`,
      content: '',
      srv: {
        priority: 0,
        weight: 5,
        port: target.port,
        /* SRV target must not be a CNAME alias: point at the fqdn only
           when it has its own A/AAAA, else at the node hostname. */
        target: family ? fqdn : target.host,
      },
      ttl: SUBDOMAIN_DNS_TTL,
      comment,
    });
  }
  return records;
}

function recordMatchesDesired(existing: ExistingDnsRecord, desired: DesiredDnsRecord): boolean {
  if (existing.type !== desired.type || existing.name !== desired.name) return false;
  /* Round5: content equality is not adoption. An unmarked record with
     the right content but proxied=true / TTL 86400 / no ownership
     comment was kept as "exact": game traffic went at the Cloudflare
     HTTP proxy, TTL changes never propagated, and release could not
     delete it (delete requires our comment) so the released address
     kept resolving at the old node/port. Metadata mismatch forces an
     upsert that stamps comment + TTL + proxied=false. */
  if (existing.comment !== desired.comment
    || existing.ttl !== desired.ttl
    || existing.proxied === true) return false;
  if (desired.type === 'SRV') {
    return Boolean(existing.srv && desired.srv
      && existing.srv.priority === desired.srv.priority
      && existing.srv.weight === desired.srv.weight
      && existing.srv.port === desired.srv.port
      && existing.srv.target === desired.srv.target);
  }
  return existing.content.toLowerCase().replace(/\.$/, '')
    === desired.content.toLowerCase().replace(/\.$/, '');
}

interface ProviderRecordRef { id: string; type: string; name: string }

function parseProviderRecords(raw: string): ProviderRecordRef[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    /* Round5: bound the fan-out a crafted/restored provider_records
       blob can cause — sync lists every ref name against the provider
       each tick. We only ever write <=2 refs (address + SRV). */
    return parsed.slice(0, 8).filter((item): item is ProviderRecordRef => Boolean(
      item && typeof item === 'object'
      && typeof (item as ProviderRecordRef).id === 'string'
      && (item as ProviderRecordRef).id.length >= 1
      && (item as ProviderRecordRef).id.length <= 128
      && typeof (item as ProviderRecordRef).name === 'string'
      && (item as ProviderRecordRef).name.length <= 253
      && /^[a-z0-9_.-]+$/i.test((item as ProviderRecordRef).name)
      && ['A', 'AAAA', 'CNAME', 'SRV'].includes((item as ProviderRecordRef).type),
    ));
  } catch {
    return [];
  }
}

function sanitizeSyncError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  /* Provider errors are built without secrets; still strip anything that
     looks like a bearer token before persisting/showing it. */
  return message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 300);
}

/**
 * M1: a mutation (release/rename) that landed while this sync was in
 * flight wins. The stale sync must not write its result back; instead
 * re-queue the row in its *current* state so reconcile converges on
 * the new name / deletion (including records the stale sync may have
 * just created for a since-released name).
 */
function requeueSuperseded(
  db: ReturnType<typeof database>,
  row: SubdomainRow,
  now: number,
): void {
  db.query(`UPDATE game_subdomains
    SET next_retry_at = NULL, updated_at = ?,
        sync_status = CASE
          WHEN status = 'released' AND sync_status = 'deleted' THEN 'deleting'
          WHEN status = 'released' AND sync_status = 'synced' THEN 'deleting'
          ELSE sync_status END
    WHERE id = ? AND sync_version <> ?`)
    .run(now, row.id, row.sync_version);
  log.warn('subdomain.dns_sync_superseded', {
    serviceId: row.service_id, fqdn: row.fqdn,
  });
}

function markSyncFailure(
  db: ReturnType<typeof database>,
  row: SubdomainRow,
  message: string,
  now: number,
  keepPending = false,
  claimToken = '',
): boolean {
  const attempts = row.sync_attempts + 1;
  const backoff = Math.min(SYNC_RETRY_BASE_MS * 2 ** Math.min(attempts, 10), SYNC_RETRY_MAX_MS);
  /* L6: write-back CAS includes the lease token — an expired-lease
     sync must not overwrite a newer sync's state. */
  const changed = db.query(`UPDATE game_subdomains
    SET sync_status = ?, last_error = ?, sync_attempts = ?,
        next_retry_at = ?, updated_at = ?
    WHERE id = ? AND sync_version = ? AND status = ? AND sync_claim_token = ?`)
    .run(keepPending ? (row.status === 'released' ? 'deleting' : 'pending') : 'error',
      message.slice(0, 300), attempts, now + backoff, now, row.id,
      row.sync_version, row.status, claimToken).changes;
  if (changed !== 1) requeueSuperseded(db, row, now);
  return changed === 1;
}

/**
 * Reconcile one subdomain row against the provider: upsert desired
 * records, delete stale ours (rename leftovers, A<->CNAME switches,
 * released names). Never throws; failures land in sync_status/last_error
 * with backoff so the panel and scheduler surface them.
 *
 * M1: a per-row lease stops two processes syncing the same row at once
 * (duplicate provider records), and every write-back CASes on
 * (sync_version, status) so a release/rename landing mid-sync wins —
 * the stale sync re-queues instead of resurrecting released DNS or
 * marking a renamed row synced with no records for the new name.
 * M2: only records whose comment names exactly this service are
 * deleted/reused; another tenant's records are never touched.
 */
export async function syncGameSubdomain(
  rowId: string,
  opts: {
    env?: Record<string, string | undefined>;
    now?: number;
    provider?: DnsProvider | null;
  } = {},
): Promise<{ ok: boolean; error: string | null }> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const db = database();
  ensureSubdomainSchema(db);
  const claimToken = randomUUID();
  const claimed = db.query(`UPDATE game_subdomains
    SET sync_claim_token = ?, sync_claim_expires_at = ?
    WHERE id = ? AND sync_claim_expires_at <= ?`)
    .run(claimToken, now + SYNC_CLAIM_MS, rowId, now).changes;
  if (claimed !== 1) {
    const exists = db.query<{ id: string }, [string]>(
      'SELECT id FROM game_subdomains WHERE id = ?').get(rowId);
    return exists
      ? { ok: false, error: 'sync-in-progress' }
      : { ok: false, error: 'not-found' };
  }
  /* L6: renew the lease while provider calls run so a slow sync is
     not taken over mid-flight (write-back CAS also carries the
     token, so a takeover still cannot be overwritten by us). */
  const renew = setInterval(() => {
    try {
      db.query(`UPDATE game_subdomains SET sync_claim_expires_at = ?
        WHERE id = ? AND sync_claim_token = ?`)
        .run(Date.now() + SYNC_CLAIM_MS, rowId, claimToken);
    } catch { /* lease loss is handled by token CAS */ }
  }, Math.floor(SYNC_CLAIM_MS / 3));
  renew.unref?.();
  try {
    return await syncClaimedSubdomain(rowId, env, now, opts.provider, claimToken);
  } finally {
    clearInterval(renew);
    /* Round11: claim release is best-effort (lease expiry is the
       backstop); a DB failure here must not mask the sync result or
       abort the scheduler tick — "never throws" is the contract. */
    try {
    db.query(`UPDATE game_subdomains
      SET sync_claim_token = '', sync_claim_expires_at = 0
      WHERE id = ? AND sync_claim_token = ?`).run(rowId, claimToken);
    } catch { /* lease expiry releases the claim */ }
  }
}

async function syncClaimedSubdomain(
  rowId: string,
  env: Record<string, string | undefined>,
  now: number,
  providerOpt: DnsProvider | null | undefined,
  claimToken = '',
): Promise<{ ok: boolean; error: string | null }> {
  const db = database();
  const row = db.query<SubdomainRow, [string]>(
    'SELECT * FROM game_subdomains WHERE id = ?',
  ).get(rowId);
  if (!row) return { ok: false, error: 'not-found' };
  if (row.sync_status === 'deleted' && row.status === 'released') {
    return { ok: true, error: null };
  }
  const superseded = { ok: false, error: 'superseded-by-newer-change' } as const;

  const provider = providerOpt !== undefined ? providerOpt : dnsProviderFromEnv(env);
  if (!provider) {
    const config = dnsProviderConfigState(env);
    const message = config.state === 'partial'
      ? `DNS provider chưa cấu hình đủ (thiếu ${config.missing.join(', ')}); địa chỉ sẽ tự đồng bộ khi quản trị bổ sung.`
      : config.state === 'invalid'
        ? `Cấu hình DNS provider không hợp lệ: ${config.reason}`
        : 'DNS provider chưa được cấu hình (cần token Cloudflare); địa chỉ sẽ tự đồng bộ khi quản trị bật.';
    markSyncFailure(db, row, message, now, true, claimToken);
    return { ok: false, error: message };
  }

  try {
    const knownRefs = parseProviderRecords(row.provider_records);
    if (row.status === 'released') {
      /* M5 (bughunt8): if this name was reclaimed (revived row, or a
         pre-fix duplicate active row for the SAME service), the
         records at the name belong to the active claim — deleting
         them here is the release->reclaim DNS outage. A different
         service's records are protected by comment ownership below. */
      const activeSameService = db.query<{ id: string }, [string, string, string]>(
        `SELECT id FROM game_subdomains
         WHERE service_id = ? AND lower(name) = lower(?) AND status = 'active' AND id <> ?`,
      ).get(row.service_id, row.name, row.id);
      const stillReleased = () => {
        const current = db.query<{ status: string; sync_version: number }, [string]>(
          'SELECT status, sync_version FROM game_subdomains WHERE id = ?',
        ).get(row.id);
        return current?.status === 'released'
          && current.sync_version === row.sync_version;
      };
      if (!activeSameService) {
        /* Delete exactly the records we created, plus any of this
           service's still visible at the names (partial earlier
           sync). M5: knownRef ids are verified (name + ownership
           comment) before deletion — a record a human repurposed
           since creation is not ours to delete. */
        const names = [row.fqdn, `_minecraft._tcp.${row.fqdn}`];
        const seen = new Set<string>();
        const listed = new Map<string, ExistingDnsRecord[]>();
        for (const name of new Set([...names, ...knownRefs.map((r) => r.name)])) {
          listed.set(name, await provider.listByName(name));
        }
        for (const ref of knownRefs) {
          if (!stillReleased()) return superseded;
          const current = (listed.get(ref.name) ?? [])
            .find((existing) => existing.id === ref.id);
          seen.add(ref.id);
          if (!current) continue; // already gone
          if (current.name.toLowerCase() !== ref.name.toLowerCase()) continue;
          if (!isOurDnsComment(current.comment, row.service_id)) continue;
          await provider.deleteRecord(ref.id);
        }
        for (const name of names) {
          for (const existing of listed.get(name) ?? []) {
            if (seen.has(existing.id)) continue;
            if (!stillReleased()) return superseded;
            if (isOurDnsComment(existing.comment, row.service_id)) {
              await provider.deleteRecord(existing.id);
            }
          }
        }
      }
      const changed = db.query(`UPDATE game_subdomains
        SET sync_status = 'deleted', provider_records = '[]', previous_fqdn = NULL,
            last_error = NULL, sync_attempts = 0, next_retry_at = NULL,
            last_synced_at = ?, updated_at = ?
        WHERE id = ? AND sync_version = ? AND status = 'released'
          AND sync_claim_token = ?`)
        .run(now, now, row.id, row.sync_version, claimToken).changes;
      if (changed !== 1) { requeueSuperseded(db, row, now); return superseded; }
      log.info('subdomain.dns_deleted', { serviceId: row.service_id, fqdn: row.fqdn });
      return { ok: true, error: null };
    }

    /* L10: base domain changed since claim — never write the old fqdn
       into the new zone. Rename migrates the row to the new base. */
    const base = gameDomain(env);
    if (base && row.base_domain !== base) {
      const message = `Tên miền gốc subdomain đã đổi (${row.base_domain} → ${base}); hãy đổi tên subdomain để chuyển sang tên miền mới.`;
      markSyncFailure(db, row, message, now, true, claimToken);
      return { ok: false, error: message };
    }

    const target = resolveSubdomainTarget(row.service_id, env);
    if (!target) {
      const message = 'Chưa xác định được địa chỉ node công khai / cổng game để trỏ DNS; hệ thống sẽ tự thử lại.';
      markSyncFailure(db, row, message, now, true, claimToken);
      return { ok: false, error: message };
    }
    const desired = buildDesiredDnsRecords({ fqdn: row.fqdn, serviceId: row.service_id, target });
    const currentNames = new Set([row.fqdn, `_minecraft._tcp.${row.fqdn}`]);
    const namesToInspect = new Set<string>([
      ...currentNames,
      ...(row.previous_fqdn
        ? [row.previous_fqdn, `_minecraft._tcp.${row.previous_fqdn}`]
        : []),
      ...knownRefs.map((ref) => ref.name),
    ]);
    const existingByName = new Map<string, ExistingDnsRecord[]>();
    for (const name of namesToInspect) {
      existingByName.set(name, await provider.listByName(name));
    }
    /* Conflict guard at the *current* names only: a human-managed or
       another service's record there is surfaced, never overwritten.
       At previous/leftover names, foreign records simply are not ours
       to touch (the name may have been reclaimed — M2). */
    for (const name of currentNames) {
      for (const existing of existingByName.get(name) ?? []) {
        if (!['A', 'AAAA', 'CNAME', 'SRV'].includes(existing.type)) continue;
        if (!existing.comment) continue; // unmarked in dedicated namespace: reusable
        if (isOurDnsComment(existing.comment, row.service_id)) continue;
        throw new Error(`Bản ghi DNS ${existing.type} ${existing.name} đang được quản lý thủ công ngoài dịch vụ này; quản trị cần xử lý trước khi đồng bộ.`);
      }
    }
    const nextRefs: ProviderRecordRef[] = [];
    for (const record of desired) {
      const candidates = (existingByName.get(record.name) ?? [])
        .filter((existing) => existing.type === record.type
          && (isOurDnsComment(existing.comment, row.service_id) || !existing.comment));
      const exact = candidates.find((existing) => recordMatchesDesired(existing, record));
      if (exact) {
        nextRefs.push({ id: exact.id, type: exact.type, name: exact.name });
        continue;
      }
      const reusable = candidates[0];
      const id = await provider.upsert(record, reusable?.id);
      nextRefs.push({ id, type: record.type, name: record.name });
    }
    /* Delete stale records of *this service* that are no longer desired
       (old name after rename, address-family switch, SRV removed), plus
       unmarked records at the current names in the dedicated namespace.
       Another tenant's / foreign-comment records are never deleted. */
    const keepIds = new Set(nextRefs.map((ref) => ref.id));
    for (const [name, records] of existingByName) {
      for (const existing of records) {
        if (keepIds.has(existing.id)) continue;
        if (!['A', 'AAAA', 'CNAME', 'SRV'].includes(existing.type)) continue;
        const ours = isOurDnsComment(existing.comment, row.service_id);
        const unmarkedCurrent = !existing.comment && currentNames.has(name);
        if (!ours && !unmarkedCurrent) continue;
        await provider.deleteRecord(existing.id);
      }
    }
    const changed = db.query(`UPDATE game_subdomains
      SET sync_status = 'synced', target_host = ?, target_port = ?,
          minecraft = ?, provider_records = ?, previous_fqdn = NULL,
          last_error = NULL, sync_attempts = 0, next_retry_at = NULL,
          last_synced_at = ?, updated_at = ?
      WHERE id = ? AND sync_version = ? AND status = 'active' AND fqdn = ?
        AND sync_claim_token = ?`)
      .run(target.host, target.port, target.minecraft ? 1 : 0,
        JSON.stringify(nextRefs), now, now, row.id, row.sync_version, row.fqdn,
        claimToken).changes;
    if (changed !== 1) { requeueSuperseded(db, row, now); return superseded; }
    log.info('subdomain.dns_synced', {
      serviceId: row.service_id, fqdn: row.fqdn,
      targetHost: target.host, targetPort: target.port, records: nextRefs.length,
    });
    return { ok: true, error: null };
  } catch (error) {
    const message = sanitizeSyncError(error);
    markSyncFailure(db, row, message, now, false, claimToken);
    log.warn('subdomain.dns_sync_failed', { serviceId: row.service_id, fqdn: row.fqdn, error: message });
    return { ok: false, error: message };
  }
}

/** Sync a service's subdomain now (panel claim/rename path). */
export async function syncGameSubdomainForService(
  serviceId: string,
  opts: { env?: Record<string, string | undefined>; now?: number; provider?: DnsProvider | null } = {},
): Promise<GameSubdomainView> {
  const env = opts.env ?? process.env;
  const db = database();
  ensureSubdomainSchema(db);
  const row = getRowByService(db, serviceId)
    ?? db.query<SubdomainRow, [string]>(
      "SELECT * FROM game_subdomains WHERE service_id = ? AND status = 'released' AND sync_status = 'deleting' ORDER BY updated_at DESC LIMIT 1",
    ).get(serviceId)
    ?? null;
  if (row) await syncGameSubdomain(row.id, opts);
  return getGameSubdomain(serviceId, env, opts.now ?? Date.now());
}

export interface SubdomainSyncSummary {
  checked: number;
  synced: number;
  failed: number;
  released: number;
}

/**
 * Scheduler tick: release subdomains of terminated services (safety net
 * behind the setServiceStatus hook), sweep expired holds, and reconcile
 * every due row (pending/error/deleting past its retry time, plus a
 * periodic re-check of synced rows so node host/port changes propagate).
 */
export async function runSubdomainSyncTick(
  opts: {
    env?: Record<string, string | undefined>;
    now?: number;
    provider?: DnsProvider | null;
    limit?: number;
  } = {},
): Promise<SubdomainSyncSummary> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const db = database();
  ensureSubdomainSchema(db);
  /* Round11 phase/per-item isolation: a holds-sweep or one orphan
     release failure must not starve DNS reconciliation for every
     other subdomain on every tick. */
  try { sweepExpiredHolds(db, now); } catch (error) {
    log.error('subdomain.holds_sweep_failed', { err: error });
  }
  const orphaned = db.query<{ service_id: string }, []>(`
    SELECT g.service_id FROM game_subdomains g
    JOIN services s ON s.id = g.service_id
    WHERE g.status = 'active' AND s.status = 'terminated'`).all();
  let released = 0;
  for (const orphan of orphaned) {
    try {
      releaseSubdomainForTerminatedService(orphan.service_id, now);
      released += 1;
    } catch (error) {
      log.error('subdomain.orphan_release_failed', { serviceId: orphan.service_id, err: error });
    }
  }
  const due = db.query<{ id: string }, [number, number]>(`
    SELECT id FROM game_subdomains
    WHERE (sync_status IN ('pending', 'error', 'deleting')
        OR (status = 'released' AND sync_status <> 'deleted'))
      AND (next_retry_at IS NULL OR next_retry_at <= ?)
    ORDER BY updated_at ASC LIMIT ?`).all(now, Math.max(1, Math.min(200, opts.limit ?? SYNC_BATCH_LIMIT)));
  /* Synced rows re-verify hourly: node migration / port change / manual
     record deletion self-heals without waiting for a rename. */
  const stale = db.query<{ id: string }, [number, number]>(`
    SELECT id FROM game_subdomains
    WHERE status = 'active' AND sync_status = 'synced'
      AND (last_synced_at IS NULL OR last_synced_at < ?)
    ORDER BY last_synced_at ASC LIMIT ?`).all(now - 3_600_000, 20);
  const summary: SubdomainSyncSummary = {
    checked: 0, synced: 0, failed: 0, released,
  };
  const seen = new Set<string>();
  for (const { id } of [...due, ...stale]) {
    if (seen.has(id)) continue;
    seen.add(id);
    summary.checked += 1;
    try {
      const result = await syncGameSubdomain(id, { env, now, provider: opts.provider });
      if (result.ok) summary.synced += 1;
      else summary.failed += 1;
    } catch (error) {
      summary.failed += 1;
      log.error('subdomain.sync_threw', { rowId: id, err: error });
    }
  }
  return summary;
}

let subdomainScheduler: ReturnType<typeof setInterval> | undefined;

/** Minute reconcile loop; no-op when the feature is off. */
export function startSubdomainScheduler(): boolean {
  if (subdomainScheduler) return false;
  if (!subdomainFeatureEnabled()) return false;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    recordHeartbeat('game-subdomain', 60_000);
    const started = performance.now();
    try {
      const summary = await runSubdomainSyncTick();
      recordSchedulerRun('game-subdomain', summary.failed > 0 ? 'error' : 'ok',
        (performance.now() - started) / 1000);
      if (summary.checked || summary.released) {
        log.info('subdomain.tick', { ...summary });
      }
    } catch (error) {
      recordHeartbeatError('game-subdomain', 60_000);
      recordSchedulerRun('game-subdomain', 'error', (performance.now() - started) / 1000);
      log.error('subdomain.scheduler_failed', { err: error });
    } finally {
      running = false;
    }
  };
  void run();
  subdomainScheduler = setInterval(() => void run(), 60_000);
  log.info('subdomain.scheduler_started', { baseDomain: gameDomain() });
  return true;
}
