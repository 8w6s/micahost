import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { RateLimiter } from '../rate-limit';

/**
 * Signed, revocable public wake links + Discord wake notifications.
 *
 * Token = `v2.<serviceId>.<jti>.<expMs>.<sig>`; the jti must match an
 * unrevoked, unexpired row in wake_links (M3), so the owner can rotate /
 * revoke a leaked link and disabling auto-sleep kills existing links
 * permanently (old links stay dead after re-enabling; the owner mints a
 * fresh one explicitly with the panel's create/rotate button). The
 * panel always shows the SAME current link instead of minting a new valid
 * token on every view. Secret from MICAHOST_WAKE_LINK_SECRET; without it
 * no links are issued and verification fails closed. Legacy v1 stateless
 * tokens are rejected.
 */

export const WAKE_LINK_DEFAULT_TTL_MS = 30 * 86_400_000; // 30 days

export function wakeLinkSecret(env: Record<string, string | undefined> = process.env): string | null {
  const secret = env.MICAHOST_WAKE_LINK_SECRET?.trim();
  // Round11: 32-char floor like every sibling signing secret
  // (session/VNC/guest-link); 16 was the odd one out for a secret
  // that signs public, wallet-charging wake links. Shorter values
  // fail closed (feature off) and env-validation errors in prod.
  return secret && secret.length >= 32 ? secret : null;
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

const schemaReadyFor = new WeakSet<object>();
export function ensureWakeLinkSchema(db: Database): void {
  if (schemaReadyFor.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS wake_links (
    jti TEXT PRIMARY KEY,
    service_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL
  )`);
  db.run('CREATE INDEX IF NOT EXISTS wake_links_service ON wake_links(service_id, revoked_at, expires_at)');
  schemaReadyFor.add(db);
}

function tokenFor(serviceId: string, jti: string, expiresAt: number, secret: string): string {
  const payload = `v2.${serviceId}.${jti}.${expiresAt}`;
  return `${payload}.${sign(payload, secret)}`;
}

export function createWakeToken(
  serviceId: string,
  secret: string,
  now = Date.now(),
  ttlMs = WAKE_LINK_DEFAULT_TTL_MS,
  jti = randomUUID(),
): string {
  return tokenFor(serviceId, jti, now + ttlMs, secret);
}

/**
 * Returns the service id for a valid token, else null. When `db` is given
 * (all production callers) the jti must also exist unrevoked in wake_links.
 */
export function verifyWakeToken(
  token: string,
  secret: string | null,
  now = Date.now(),
  db?: Database,
): { serviceId: string; expiresAt: number; jti: string } | null {
  if (!secret || typeof token !== 'string' || token.length > 400) return null;
  const parts = token.split('.');
  if (parts.length !== 5 || parts[0] !== 'v2') return null;
  const [, serviceId, jti, expRaw, sig] = parts;
  if (!/^[0-9a-f-]{36}$/i.test(serviceId) || !/^[0-9a-f-]{36}$/i.test(jti)) return null;
  const expiresAt = Number(expRaw);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return null;
  const expected = Buffer.from(sign(`v2.${serviceId}.${jti}.${expRaw}`, secret));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (db) {
    ensureWakeLinkSchema(db);
    const row = db.query<{ service_id: string; expires_at: number; revoked_at: number | null }, [string]>(
      'SELECT service_id, expires_at, revoked_at FROM wake_links WHERE jti = ?',
    ).get(jti);
    if (!row || row.revoked_at || row.expires_at <= now || row.service_id !== serviceId) return null;
  }
  return { serviceId, expiresAt, jti };
}

function insertWakeLink(db: Database, serviceId: string, now: number): { jti: string; expiresAt: number } {
  ensureWakeLinkSchema(db);
  const jti = randomUUID();
  const expiresAt = now + WAKE_LINK_DEFAULT_TTL_MS;
  db.query('INSERT INTO wake_links (jti, service_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(jti, serviceId, expiresAt, now);
  return { jti, expiresAt };
}

/** Current active wake-link path (stable across panel views), or null when
 *  the secret is not configured / no db (feature off, fail closed). */
export interface WakeLinkInfo {
  /** Secret configured on this deployment; false = feature off, panel must say so. */
  configured: boolean;
  path: string | null;
  expiresAt: number | null;
}

/**
 * Current wake-link state for the panel (bughunt42): configured/path/
 * expiry are separate facts. After revoke/expiry path is null but
 * configured stays true, so the panel keeps the row visible with a
 * create button instead of hiding the only way back.
 */
export function wakeLinkInfo(
  serviceId: string,
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
  db?: Database,
): WakeLinkInfo {
  const secret = wakeLinkSecret(env);
  if (!secret || !db) return { configured: Boolean(secret), path: null, expiresAt: null };
  ensureWakeLinkSchema(db);
  // L7: claim/mint inside an immediate transaction — concurrent first
  // views cannot mint two valid links; legacy duplicates are revoked
  // keeping the newest. After expiry/revoke, viewing the panel does NOT
  // silently mint a fresh link: the owner rotates explicitly.
  const run = db.transaction((): { jti: string; expiresAt: number } | null => {
    const active = db.query<{ jti: string; expires_at: number }, [string, number]>(
      `SELECT jti, expires_at FROM wake_links
       WHERE service_id = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY created_at DESC`,
    ).all(serviceId, now);
    if (active.length) {
      for (const extra of active.slice(1)) {
        db.query('UPDATE wake_links SET revoked_at = ? WHERE jti = ?').run(now, extra.jti);
      }
      return { jti: active[0].jti, expiresAt: active[0].expires_at };
    }
    const everExisted = db.query<{ jti: string }, [string]>(
      'SELECT jti FROM wake_links WHERE service_id = ? LIMIT 1',
    ).get(serviceId);
    if (everExisted) return null;
    return insertWakeLink(db, serviceId, now);
  });
  const link = run.immediate();
  if (!link) return { configured: true, path: null, expiresAt: null };
  return {
    configured: true,
    path: `/wake/${tokenFor(serviceId, link.jti, link.expiresAt, secret)}/`,
    expiresAt: link.expiresAt,
  };
}

export function wakeLinkPath(
  serviceId: string,
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
  db?: Database,
): string | null {
  return wakeLinkInfo(serviceId, env, now, db).path;
}

/** Rotate: revoke every existing link, mint a fresh one. */
export function rotateWakeLink(
  serviceId: string,
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
  db?: Database,
): string | null {
  const secret = wakeLinkSecret(env);
  if (!secret || !db) return null;
  ensureWakeLinkSchema(db);
  db.query('UPDATE wake_links SET revoked_at = ? WHERE service_id = ? AND revoked_at IS NULL')
    .run(now, serviceId);
  const link = insertWakeLink(db, serviceId, now);
  return `/wake/${tokenFor(serviceId, link.jti, link.expiresAt, secret)}/`;
}

/** Revoke all wake links for a service (disable auto-sleep, owner action). */
export function revokeWakeLinks(serviceId: string, now = Date.now(), db?: Database): void {
  if (!db) return;
  ensureWakeLinkSchema(db);
  db.query('UPDATE wake_links SET revoked_at = ? WHERE service_id = ? AND revoked_at IS NULL')
    .run(now, serviceId);
}

/* ------------------------------------------------------------------ */
/* Discord webhook notification hook                                   */
/* ------------------------------------------------------------------ */

export interface DiscordWakeInfo {
  serviceId: string;
  productName: string;
  source: 'proxy' | 'agent_proxy' | 'public_page' | 'api' | 'panel';
  state: string;
}

export function discordWakeWebhookUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const url = env.MICAHOST_DISCORD_WAKE_WEBHOOK_URL?.trim();
  if (!url) return null;
  try {
    const parsed = new URL(url);
    // Only ever POST to an https Discord webhook endpoint.
    if (parsed.protocol !== 'https:' || !/(^|\.)discord(app)?\.com$/.test(parsed.hostname)
      || !parsed.pathname.startsWith('/api/webhooks/')) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Fire-and-forget Discord notification when a server wakes via wake-on-join.
 * No-op (returns false) unless MICAHOST_DISCORD_WAKE_WEBHOOK_URL is set.
 * fetchFn is injectable so tests never send real requests.
 */
export async function sendDiscordWakeWebhook(
  info: DiscordWakeInfo,
  env: Record<string, string | undefined> = process.env,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  const url = discordWakeWebhookUrl(env);
  if (!url) return false;
  const sourceLabel = info.source === 'proxy' || info.source === 'agent_proxy'
    ? 'bạn bè vào game (wake-on-join)'
    : info.source === 'public_page'
      ? 'link đánh thức công khai'
      : 'panel Micahost';
  /* L8: product names are owner-controlled — escape Discord markdown and
     suppress mentions so a name like "@everyone" cannot ping a server. */
  const safeName = info.productName.replace(/([\\*_~`|>@])/g, '\\$1').slice(0, 100);
  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: `Server **${safeName}** vừa được đánh thức qua ${sourceLabel}. Vào game thôi!`,
        allowed_mentions: { parse: [] },
        embeds: [{
          title: `${safeName} đã thức`,
          description: 'Server tự ngủ Micahost đã khởi động lại và tính tiền theo giờ chơi.',
          color: 0x7c5cff,
          fields: [
            { name: 'Nguồn đánh thức', value: sourceLabel, inline: true },
            { name: 'Trạng thái', value: info.state, inline: true },
          ],
        }],
      }),
      signal: AbortSignal.timeout(5_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** L7: shared per-IP limiter for the public wake page (module-level so it
 *  survives across requests, unlike a limiter created in page frontmatter). */
const wakePageLimiter = new RateLimiter();
export function wakePageRateLimited(ip: string): boolean {
  /* Bughunt43: the waking page reloads itself every 6s (10/min per
     friend), so 60/min locked out a group behind one NAT IP and left
     them on the rate-limit dead end. 240/min still bounds scraping. */
  return !wakePageLimiter.allow(`wake-page:${ip || 'unknown'}`, 240, 60_000);
}

/**
 * UX M5: address shown on the public wake page. The invited friend must
 * get an address that actually resolves: the synced pretty subdomain
 * first (same resolution as the panel header), then a public
 * hostname/IP with the published port. Internal names
 * (*.local/*.internal/*.lan/*.home, localhost) and private IPs are
 * never rendered publicly — they only resolve inside the node network.
 */
export function selectPublicWakeAddress(input: {
  syncedAddress?: string | null;
  /** Bughunt58: node's current shared public host — wins over the
   *  host/IP recorded at provisioning, which goes stale when the
   *  node host changes (subdomain/wake-proxy already prefer it). */
  publicHost?: string | null;
  hostname?: string | null;
  ipAddress?: string | null;
  port?: number | null;
}): string | null {
  const synced = cleanPublicHost(input.syncedAddress);
  if (synced) return synced;
  for (const candidate of [input.publicHost, input.hostname, input.ipAddress]) {
    const host = cleanPublicHost(candidate);
    if (!host) continue;
    const hasPort = /:\d+$/.test(host) && !host.startsWith('[')
      || /^\[[^\]]+\]:\d+$/.test(host);
    if (hasPort) return host;
    const port = input.port;
    if (port && Number.isInteger(port) && port >= 1 && port <= 65_535) {
      return `${host}:${port}`;
    }
    /* Bughunt58: no assigned port known — a bare shared host reads
       as a dedicated IP/default port and cannot be joined. Show no
       address instead of a wrong one. */
    return null;
  }
  return null;
}

function cleanPublicHost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const host = raw.trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/\.$/, '');
  if (!host || /[\s@]/.test(host)) return null;
  const bare = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (bare === 'localhost'
    || /\.(local|internal|lan|home|localhost)$/.test(bare)) return null;
  if (isPrivateIpLiteral(bare)) return null;
  /* Origin-IP rule: public wake page shows Micahost hostname only,
     never the provider/node IP literal. */
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare)) return null;
  if (bare.includes(':')) return null;
  // Hostname or IP literal only — no free-form DB strings on a public page.
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/i.test(host)
    && !/^\[[0-9a-f:]+\](:\d{1,5})?$/i.test(host)) return null;
  return host;
}

function isPrivateIpLiteral(host: string): boolean {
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
