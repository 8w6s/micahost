import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed public wake links + Discord wake notifications (auto-sleep round 2).
 *
 * A wake link lets friends wake a sleeping server without a Micahost
 * account: `/wake/<token>` where token = `v1.<serviceId>.<expMs>.<sig>` and
 * sig is HMAC-SHA256(secret, "v1.<serviceId>.<expMs>") in base64url. The
 * secret comes from MICAHOST_WAKE_LINK_SECRET (never stored in the DB);
 * without it no links are issued and verification always fails closed.
 * The link only *requests* a wake — every billing/suspension guard in
 * requestWakeOnJoin still applies, so a leaked link cannot spend more than
 * the owner's wallet balance / 30-day cap allow.
 */

export const WAKE_LINK_DEFAULT_TTL_MS = 30 * 86_400_000; // 30 days

export function wakeLinkSecret(env: Record<string, string | undefined> = process.env): string | null {
  const secret = env.MICAHOST_WAKE_LINK_SECRET?.trim();
  return secret && secret.length >= 16 ? secret : null;
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function createWakeToken(
  serviceId: string,
  secret: string,
  now = Date.now(),
  ttlMs = WAKE_LINK_DEFAULT_TTL_MS,
): string {
  const payload = `v1.${serviceId}.${now + ttlMs}`;
  return `${payload}.${sign(payload, secret)}`;
}

/** Returns the service id for a valid, unexpired token, else null. */
export function verifyWakeToken(
  token: string,
  secret: string | null,
  now = Date.now(),
): { serviceId: string; expiresAt: number } | null {
  if (!secret || typeof token !== 'string' || token.length > 300) return null;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  const [, serviceId, expRaw, sig] = parts;
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) return null;
  const expiresAt = Number(expRaw);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return null;
  const expected = Buffer.from(sign(`v1.${serviceId}.${expRaw}`, secret));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return { serviceId, expiresAt };
}

/** Panel-facing path for the owner's shareable wake link, or null when the
 *  secret is not configured (feature off, fail closed). */
export function wakeLinkPath(
  serviceId: string,
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
): string | null {
  const secret = wakeLinkSecret(env);
  if (!secret) return null;
  return `/wake/${createWakeToken(serviceId, secret, now)}/`;
}

/* ------------------------------------------------------------------ */
/* Discord webhook notification hook                                   */
/* ------------------------------------------------------------------ */

export interface DiscordWakeInfo {
  serviceId: string;
  productName: string;
  source: 'proxy' | 'public_page' | 'api' | 'panel';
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
  const sourceLabel = info.source === 'proxy'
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
