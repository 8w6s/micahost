import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { authBindingFor, cleanDisplayName, database, dashboard, hashPassword, isReservedDisplayName, normalizeEmail, revokeAllAuthArtifacts, validMailboxEmail, type Role } from './accounts';
import { resolveClientIp } from './client-ip';
import { RateLimiter } from './rate-limit';

export type OAuthProvider = 'google' | 'discord';

/* OAuth initiate/callback had no rate limit while password login is
 * capped per IP: a callback with a self-issued state + junk code forced
 * two outbound provider fetches, and first-time OAuth sign-ins bypassed
 * the registration cap. Same per-IP budget shape as [action].ts. */
const oauthAttempts = new RateLimiter();
const OAUTH_WINDOW_MS = 15 * 60 * 1000;

export function oauthClientIp(clientAddress: string, request: Request): string {
  /* Shared resolution (cf / x-real-ip from the trusted local proxy):
     cf-only collapsed every Caddy visitor into one global bucket, so
     30 OAuth attempts by anyone locked out everyone for 15 minutes. */
  return resolveClientIp(clientAddress, request.headers);
}

export function allowOAuthAttempt(flow: 'initiate' | 'callback', ip: string): boolean {
  return oauthAttempts.allow(`oauth-${flow}-ip:${ip}`, 30, OAUTH_WINDOW_MS);
}

/** Sec-auth round2: __Host- prefix on secure origins, like the
 *  session cookie. The plain names could be tossed by a sibling
 *  customer subdomain (Domain=parent cookie), planting a known
 *  state in the victim's browser and defeating the login-CSRF
 *  state check; browsers reject Domain= on __Host- cookies.
 *  Plain names remain only for http dev origins.
 *  Plain names remain only for http dev origins where __Host-
 *  would be rejected by the browser (Secure + Path=/ + no Domain
 *  on https, mirroring the session cookie). */
export function oauthCookieNames(secure: boolean): { state: string; next: string } {
  return secure
    ? { state: '__Host-micahost_oauth_state', next: '__Host-micahost_oauth_next' }
    : { state: 'micahost_oauth_state', next: 'micahost_oauth_next' };
}

/** PKCE (RFC 7636) S256 pair for Google. Discord is left without
 *  PKCE: nothing in this repo/docs confirms Discord's token endpoint
 *  accepts code_verifier for confidential clients, and sending an
 *  unsupported parameter risks breaking sign-in. */
export function generateOAuthPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: oauthCodeChallenge(verifier) };
}

export function oauthCodeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

/** State cookie value binds the state to its provider (mix-up guard)
 *  and, for Google, carries the PKCE verifier in the same HttpOnly
 *  cookie: `provider.state[.verifier]` (state/verifier contain no
 *  dots, so the split is unambiguous). */
export function oauthStateCookieValue(
  provider: OAuthProvider,
  state: string,
  codeVerifier?: string,
): string {
  return codeVerifier ? `${provider}.${state}.${codeVerifier}` : `${provider}.${state}`;
}

function parseOAuthStateCookie(
  provider: OAuthProvider,
  cookieValue: string,
): { state: string; codeVerifier: string | null } | null {
  const parts = cookieValue.split('.');
  if (parts.length < 2 || parts.length > 3 || parts[0] !== provider || !parts[1]) return null;
  const codeVerifier = parts.length === 3 ? parts[2] : null;
  if (codeVerifier !== null && !PKCE_VERIFIER_RE.test(codeVerifier)) return null;
  return { state: parts[1], codeVerifier };
}

export function oauthStateMatches(provider: OAuthProvider, state: string, cookieValue: string): boolean {
  const parsed = parseOAuthStateCookie(provider, cookieValue);
  if (!parsed) return false;
  const expected = Buffer.from(parsed.state);
  const actual = Buffer.from(state);
  return expected.length > 0 && expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** PKCE verifier bound to this exact provider+state cookie, or null. */
export function oauthPkceVerifier(
  provider: OAuthProvider,
  state: string,
  cookieValue: string,
): string | null {
  if (!oauthStateMatches(provider, state, cookieValue)) return null;
  return parseOAuthStateCookie(provider, cookieValue)?.codeVerifier ?? null;
}

export function getOAuthProviders() {
  const googleReady = Boolean((process.env.GOOGLE_CLIENT_ID ?? '').trim() && (process.env.GOOGLE_CLIENT_SECRET ?? '').trim());
  const discordReady = Boolean((process.env.DISCORD_CLIENT_ID ?? '').trim() && (process.env.DISCORD_CLIENT_SECRET ?? '').trim());
  return { google: googleReady, discord: discordReady };
}

function providerConfig(provider: OAuthProvider) {
  if (provider === 'google') {
    return {
      clientId: (process.env.GOOGLE_CLIENT_ID ?? '').trim(),
      clientSecret: (process.env.GOOGLE_CLIENT_SECRET ?? '').trim(),
    };
  }
  return {
    clientId: (process.env.DISCORD_CLIENT_ID ?? '').trim(),
    clientSecret: (process.env.DISCORD_CLIENT_SECRET ?? '').trim(),
  };
}

export function buildOAuthAuthorizeUrl(
  provider: OAuthProvider,
  origin: string,
  state: string,
  codeChallenge?: string,
): string | null {
  const { clientId, clientSecret } = providerConfig(provider);
  if (!clientId || !clientSecret) return null;
  const redirectUri = `${origin}/api/auth/oauth/${provider}/callback`;
  if (provider === 'google') {
    const qs = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
      ...(codeChallenge
        ? { code_challenge: codeChallenge, code_challenge_method: 'S256' }
        : {}),
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${qs.toString()}`;
  }
  const qs = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'identify email',
    state,
  });
  return `https://discord.com/api/oauth2/authorize?${qs.toString()}`;
}

export async function exchangeOAuthCode(
  provider: OAuthProvider,
  code: string,
  origin: string,
  codeVerifier?: string,
): Promise<{ email: string; name: string } | null> {
  const { clientId, clientSecret } = providerConfig(provider);
  if (!clientId || !clientSecret || !code) return null;
  // Google flows are PKCE-bound at authorize time; an exchange
  // without the matching verifier must fail closed, not downgrade.
  if (provider === 'google' && !(codeVerifier && PKCE_VERIFIER_RE.test(codeVerifier))) {
    return null;
  }
  const redirectUri = `${origin}/api/auth/oauth/${provider}/callback`;
  const tokenUrl = provider === 'google'
    ? 'https://oauth2.googleapis.com/token'
    : 'https://discord.com/api/oauth2/token';

  const tokenRes = await fetch(tokenUrl, {
    signal: AbortSignal.timeout(10_000),
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
      ...(provider === 'google' && codeVerifier
        ? { code_verifier: codeVerifier }
        : {}),
    }),
  });
  if (!tokenRes.ok) return null;
  const tokenData = (await tokenRes.json()) as { access_token?: string };
  if (!tokenData.access_token) return null;

  const userUrl = provider === 'google'
    ? 'https://openidconnect.googleapis.com/v1/userinfo'
    : 'https://discord.com/api/users/@me';
  const userRes = await fetch(userUrl, {
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });
  if (!userRes.ok) return null;

  const profile = (await userRes.json()) as {
    email?: string;
    name?: string;
    global_name?: string;
    username?: string;
    verified?: boolean;
    email_verified?: boolean;
  };
  const email = normalizeEmail(profile.email ?? '');
  if (!validMailboxEmail(email)) return null;
  if (provider === 'google' ? profile.email_verified !== true : profile.verified !== true) return null;
  /* Round8: never fall back to the email local-part as the stored
     display name — it surfaces as the public author/host name. */
  const name = (profile.global_name || profile.username || profile.name || '')
    .replace(/[\r\n\0]/g, ' ')
    .trim()
    .slice(0, 80);
  return { email, name };
}

type OAuthAccountRow = {
  id: number; email: string; role: Role; banned_at: number | null;
  email_verified_at: number | null; password_set: number; password_hash: string;
};

export async function findOrCreateOAuthAccount(email: string, fullName: string): Promise<{ id: number; role: Role; home: string; email: string; passwordInvalidated: boolean; authBinding: string }> {
  const db = database();
  const normalized = normalizeEmail(email);
  if (!validMailboxEmail(normalized)) throw new Error('invalid email');
  // Caller (exchangeOAuthCode) only returns provider-verified emails.
  const selectExisting = () => db.query<OAuthAccountRow, [string]>(
    'SELECT id, email, role, banned_at, email_verified_at, password_set, password_hash FROM accounts WHERE lower(email) = ? ORDER BY id LIMIT 1',
  ).get(normalized);
  const selectById = (id: number) => db.query<OAuthAccountRow, [number]>(
    'SELECT id, email, role, banned_at, email_verified_at, password_set, password_hash FROM accounts WHERE id = ?',
  ).get(id);

  const linkExisting = async (existing: OAuthAccountRow) => {
    if (existing.banned_at !== null && existing.banned_at > 0) throw new Error('suspended');
    // Đợt 17: admin/staff rows are operator-created (admin:create /
    // break-glass OTP reset set email_verified_at NULL to force OTP
    // enrollment, not because the mailbox is unproven). Invalidating
    // their password on first OAuth sign-in silently locks the
    // operator out of the credential they just set; the mandatory
    // admin OTP still gates access. Pre-hijack guard is for
    // self-registered customers only.
    const needsInvalidation = (row: OAuthAccountRow) =>
      !row.email_verified_at && row.password_set && row.role !== 'admin';
    let passwordInvalidated = false;
    if (needsInvalidation(existing)) {
      // Pre-hijacking guard: the account was registered with a password but
      // the mailbox was never proven, so the password may belong to someone
      // who pre-registered the victim's email. The OAuth login proves mailbox
      // ownership, so it wins: invalidate the unproven password and revoke
      // existing sessions instead of silently linking into the account.
      // Hash through the bounded Argon2 semaphore (hashSync blocked the
      // event loop and bypassed the RAM cap), then mutate + revoke in one
      // transaction: a crash between the UPDATE and the revoke used to
      // leave the pre-registrant's sessions alive forever, because the
      // next login saw email_verified_at set and skipped the guard.
      const hash = await hashPassword(randomBytes(24).toString('hex'));
      const run = db.transaction((): OAuthAccountRow => {
        // Round7 CAS: re-read inside the write transaction. While the
        // hash ran, the owner may have reset the password (proving
        // the mailbox), an admin may have changed the email/role, or
        // a ban may have landed — the stale snapshot must not
        // overwrite the newer credential or link into a moved account.
        const current = selectById(existing.id);
        if (!current || normalizeEmail(current.email) !== normalized) {
          throw new Error('oauth account changed');
        }
        if (current.banned_at !== null && current.banned_at > 0) {
          throw new Error('suspended');
        }
        if (!needsInvalidation(current)) {
          // Mailbox already proven meanwhile: that credential wins.
          if (!current.email_verified_at) {
            db.query('UPDATE accounts SET email_verified_at = ? WHERE id = ?')
              .run(Date.now(), current.id);
            return { ...current, email_verified_at: Date.now() };
          }
          return current;
        }
        db.query('UPDATE accounts SET password_hash = ?, password_set = 0, email_verified_at = ? WHERE id = ?')
          .run(hash, Date.now(), current.id);
        // Hunt55: sessions alone are not enough — a pending reset link or
        // OTP challenge from the pre-registered password era must die too.
        revokeAllAuthArtifacts(current.id);
        passwordInvalidated = true;
        return { ...current, password_hash: hash, password_set: 0, email_verified_at: Date.now() };
      });
      const linked = run.immediate();
      return {
        id: linked.id, role: linked.role, home: dashboard(linked.role),
        email: normalized, passwordInvalidated, authBinding: authBindingFor(linked),
      };
    }
    // No invalidation: still recheck identity/ban in a transaction —
    // the row was read before this async boundary, and an admin email
    // change in between must not link this mailbox proof into the
    // account's new owner.
    const run = db.transaction((): OAuthAccountRow => {
      const current = selectById(existing.id);
      if (!current || normalizeEmail(current.email) !== normalized) {
        throw new Error('oauth account changed');
      }
      if (current.banned_at !== null && current.banned_at > 0) {
        throw new Error('suspended');
      }
      if (!current.email_verified_at) {
        db.query('UPDATE accounts SET email_verified_at = ? WHERE id = ?')
          .run(Date.now(), current.id);
        return { ...current, email_verified_at: Date.now() };
      }
      return current;
    });
    const linked = run.immediate();
    return {
      id: linked.id, role: linked.role, home: dashboard(linked.role),
      email: normalized, passwordInvalidated, authBinding: authBindingFor(linked),
    };
  };

  const existing = selectExisting();
  if (existing) return linkExisting(existing);

  const hash = await hashPassword(randomBytes(24).toString('hex'));
  const now = Date.now();
  // Hunt63: provider profile names get the same anti-impersonation
  // rule as self-chosen display names.
  const rawName = cleanDisplayName(fullName).slice(0, 80);
  const cleanName = isReservedDisplayName(rawName) ? '' : rawName;
  // Concurrent first logins (two tabs, Google+Discord same email, or a
  // race with password registration) used to throw UNIQUE and surface as
  // a bogus "suspended" error. Loser of the race links to the winner row.
  const inserted = db.query<{ id: number }, [string, string, string, number, number]>(`
    INSERT INTO accounts (email, password_hash, role, full_name, created_at, email_verified_at, password_set)
    VALUES (?, ?, 'customer', ?, ?, ?, 0)
    ON CONFLICT(email) DO NOTHING
    RETURNING id
  `).get(normalized, hash, cleanName, now, now);
  if (inserted) {
    return {
      id: inserted.id, role: 'customer', home: dashboard('customer'), email: normalized,
      passwordInvalidated: false,
      authBinding: authBindingFor({ email: normalized, role: 'customer', password_hash: hash }),
    };
  }
  const winner = selectExisting();
  if (!winner) throw new Error('oauth account creation conflict');
  return linkExisting(winner);
}
