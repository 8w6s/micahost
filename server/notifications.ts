import { createTransport, type Transporter } from 'nodemailer';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { RateLimiter } from './rate-limit';
import { database, recordEmailLog } from './accounts';
import { decryptSettingSecrets, encryptSettingSecrets } from './secret-box';
import { isNonPublicIpAddress } from './ip-ranges';
import { isValidEmailAddressSpec } from './email-address';

export interface SmtpPanelSettings {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  passwordMasked: string;
  hasPassword: boolean;
  from: string;
  source: 'panel' | 'env' | 'none';
}

export interface SmtpConnectionResult {
  ok: boolean;
  source: 'panel' | 'env' | 'none';
  host?: string;
  port?: number;
  latencyMs?: number;
  error?: string;
}

interface StoredSmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  from: string;
}

type EffectiveSmtpConfig =
  | { source: 'panel'; host: string; port: number; secure: boolean; username: string; password: string; from: string }
  | { source: 'env'; smtpUrl: string; host: string; port: number; secure: boolean; username: string; hasPassword: boolean; from: string };

const SMTP_PANEL_SETTING_KEY = 'smtp_config';
const SMTP_TIMEOUT_MS = 10_000;

let transport: Transporter | undefined;
let transportSignature = '';
let transportResolvedAt = 0;
/** M9: the vetted IP is re-resolved periodically instead of cached
 *  forever, so DNS rotation does not break mail until config changes. */
export const SMTP_TRANSPORT_TTL_MS = 5 * 60_000;

function resetMailTransport() {
  transport = undefined;
  transportSignature = '';
  transportResolvedAt = 0;
}

/** M9: plaintext SMTP with credentials must upgrade via STARTTLS —
 *  without requireTLS nodemailer sends AUTH in cleartext when the
 *  server does not advertise STARTTLS. */
export function smtpRequireTls(secure: boolean, hasAuth: boolean): boolean {
  // No-auth relays still carry OTP/reset links: require STARTTLS unless
  // the operator explicitly opted into a private/local relay.
  return !secure && (hasAuth || !allowPrivateSmtp());
}

export function maskSmtpPassword(secret: string): string {
  // Fixed mask, reveals no characters of the secret (admin M1).
  return secret.trim() ? '••••••••' : '';
}

/* --- SMTP SSRF guard (admin M2) -------------------------------------------
   Staff with the settings bit could point SMTP at 169.254.169.254 or
   127.0.0.1:<port> and use verify latency/errors as an internal port-scan
   oracle. Private/loopback/link-local targets are refused unless the
   operator explicitly opts in with MICAHOST_ALLOW_PRIVATE_SMTP=1 (e.g. a
   local relay on the same host). */
export function allowPrivateSmtp(): boolean {
  return process.env.MICAHOST_ALLOW_PRIVATE_SMTP === '1';
}

export function isPrivateIpAddress(ip: string): boolean {
  // M9: full non-public range check (CGNAT, multicast, documentation,
  // expanded/hex-mapped IPv6) lives in server/ip-ranges.ts.
  return isNonPublicIpAddress(ip);
}

/** Synchronous check for IP literals and obviously-internal names. */
export function smtpHostBlocked(host: string): boolean {
  if (allowPrivateSmtp()) return false;
  const clean = host.trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (isIP(clean)) return isPrivateIpAddress(clean);
  if (clean === 'localhost' || !clean.includes('.')) return true;
  return ['.local', '.internal', '.lan', '.home', '.corp', '.intranet']
    .some((suffix) => clean.endsWith(suffix));
}

/** Resolve the host and refuse if ANY answer is private (DNS-rebinding
 *  safe: callers connect to the returned IP, not the hostname). */
async function resolveSmtpHost(host: string): Promise<string> {
  if (allowPrivateSmtp()) return host;
  if (smtpHostBlocked(host)) throw new Error('Máy chủ SMTP thuộc mạng nội bộ/riêng tư bị chặn. Đặt MICAHOST_ALLOW_PRIVATE_SMTP=1 trên máy chủ nếu đây là relay nội bộ có chủ đích.');
  const clean = host.trim().replace(/^\[|\]$/g, '');
  if (isIP(clean)) return clean;
  const answers = await lookup(clean, { all: true, verbatim: true });
  if (!answers.length || answers.some((answer) => isPrivateIpAddress(answer.address))) {
    throw new Error('Máy chủ SMTP phân giải tới địa chỉ mạng nội bộ/riêng tư nên bị chặn.');
  }
  // M9: prefer IPv4 — an IPv6-first answer breaks mail on IPv4-only hosts.
  return (answers.find((answer) => answer.family === 4) ?? answers[0]).address;
}

const adminMailLimiter = new RateLimiter();
const ADMIN_MAIL_WINDOW_MS = 15 * 60 * 1000;
/** Rate limit for staff-triggered mail actions (verify/test/direct send). */
export function allowAdminMailAction(kind: 'verify' | 'test' | 'send', actorKey: string): boolean {
  return adminMailLimiter.allow(`smtp-${kind}:${actorKey}`, kind === 'send' ? 20 : 5, ADMIN_MAIL_WINDOW_MS);
}

function validateSmtpFields(input: {
  host?: string;
  port?: number | string;
  secure?: boolean;
  username?: string;
  password?: string;
  from?: string;
}): StoredSmtpConfig | null {
  const host = String(input.host ?? '').trim();
  if (!host || host.length > 255 || /[\s\r\n]/.test(host)) return null;
  if (smtpHostBlocked(host)) return null;

  const portNum = Math.trunc(Number(input.port ?? 587));
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;

  const username = String(input.username ?? '').trim();
  if (username.length > 255 || /[\r\n]/.test(username)) return null;

  const password = String(input.password ?? '');
  if (password.length > 512 || /[\r\n]/.test(password)) return null;

  const from = String(input.from ?? '').trim();
  if (!isValidEmailAddressSpec(from)) return null;

  return {
    host,
    port: portNum,
    secure: Boolean(input.secure),
    username,
    password,
    from,
  };
}

/* Round11: present-but-corrupt/invalid panel SMTP is not "not
 * configured" — falling through to env SMTP would send OTP/reset
 * mail through a server the admin replaced in the panel. Only a
 * missing row (never saved, or explicitly cleared) may use env. */
const SMTP_PANEL_CORRUPT = Symbol('smtp-panel-corrupt');
function readSmtpPanelConfigRaw(): StoredSmtpConfig | typeof SMTP_PANEL_CORRUPT | null {
  let row: { value: string } | null;
  try {
    row = database().query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(SMTP_PANEL_SETTING_KEY);
  } catch {
    return SMTP_PANEL_CORRUPT;
  }
  if (!row?.value) return null;
  try {
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return SMTP_PANEL_CORRUPT;
    }
    // M11: mật khẩu SMTP mã hoá at-rest.
    const { value } = decryptSettingSecrets(SMTP_PANEL_SETTING_KEY, parsed, ['password']);
    return validateSmtpFields({
      host: typeof value.host === 'string' ? value.host : '',
      port: typeof value.port === 'number' || typeof value.port === 'string' ? value.port : 587,
      secure: Boolean(value.secure),
      username: typeof value.username === 'string' ? value.username : '',
      password: typeof value.password === 'string' ? value.password : '',
      from: typeof value.from === 'string' ? value.from : '',
    }) ?? SMTP_PANEL_CORRUPT;
  } catch {
    return SMTP_PANEL_CORRUPT;
  }
}

function getEffectiveSmtpConfig(): EffectiveSmtpConfig | null {
  const panelCfg = readSmtpPanelConfigRaw();
  if (panelCfg === SMTP_PANEL_CORRUPT) return null;
  if (panelCfg) {
    return {
      source: 'panel',
      ...panelCfg,
    };
  }

  const smtpUrl = (process.env.MICAHOST_SMTP_URL ?? '').trim();
  const from = (process.env.MICAHOST_EMAIL_FROM ?? '').trim();
  // Bughunt41: the env sender bypassed the panel validation, so a
  // From nodemailer 11 refuses still read as configured/ready and
  // verify passed while every send failed with EENVELOPE.
  if (!smtpUrl || !isValidEmailAddressSpec(from)) return null;

  try {
    const url = new URL(smtpUrl);
    if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') return null;
    const secure = url.protocol === 'smtps:';
    const port = url.port ? Number(url.port) : (secure ? 465 : 587);
    return {
      source: 'env',
      smtpUrl,
      host: url.hostname,
      port: Number.isInteger(port) && port > 0 ? port : 587,
      secure,
      username: decodeURIComponent(url.username || ''),
      hasPassword: Boolean(url.password),
      from,
    };
  } catch {
    return null;
  }
}

export function getSmtpPanelSettings(): SmtpPanelSettings {
  const effective = getEffectiveSmtpConfig();
  if (effective?.source === 'panel') {
    return {
      host: effective.host,
      port: effective.port,
      secure: effective.secure,
      username: effective.username,
      passwordMasked: maskSmtpPassword(effective.password),
      hasPassword: Boolean(effective.password),
      from: effective.from,
      source: 'panel',
    };
  }
  if (effective?.source === 'env') {
    return {
      host: effective.host,
      port: effective.port,
      secure: effective.secure,
      username: effective.username,
      passwordMasked: effective.hasPassword ? '••••••••' : '',
      hasPassword: effective.hasPassword,
      from: effective.from,
      source: 'env',
    };
  }
  return {
    host: '',
    port: 587,
    secure: false,
    username: '',
    passwordMasked: '',
    hasPassword: false,
    from: '',
    source: 'none',
  };
}

export function saveSmtpPanelSettings(input: {
  host: string;
  port: number | string;
  secure: boolean;
  username: string;
  password: string;
  from: string;
}): SmtpPanelSettings {
  const prevRaw = readSmtpPanelConfigRaw();
  const prev = prevRaw === SMTP_PANEL_CORRUPT ? null : prevRaw;
  const rawPass = String(input.password ?? '');
  const keepStoredPassword = !rawPass.trim() || rawPass.includes('••••');
  if (keepStoredPassword && prev?.password) {
    // Never carry the stored secret to a different endpoint/identity:
    // changing host/port/security/username with a blank/masked
    // password would hand the real SMTP credential to whoever
    // controls the new host on the next send. Require re-entry
    // (or clear the panel config first to drop auth entirely).
    const normHost = (h: string) => h.trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    const identityChanged = normHost(String(input.host ?? '')) !== normHost(prev.host)
      || Math.trunc(Number(input.port ?? 587)) !== prev.port
      || Boolean(input.secure) !== prev.secure
      || String(input.username ?? '').trim() !== prev.username;
    if (identityChanged) {
      throw new Error('Đổi host/cổng/bảo mật/username SMTP thì phải nhập lại mật khẩu SMTP (mật khẩu đã lưu không được mang sang cấu hình mới).');
    }
  }
  const resolvedPassword = keepStoredPassword ? (prev?.password ?? '') : rawPass;

  const validated = validateSmtpFields({
    host: input.host,
    port: input.port,
    secure: input.secure,
    username: input.username,
    password: resolvedPassword,
    from: input.from,
  });

  if (!validated) {
    throw new Error('Cấu hình SMTP chưa hợp lệ. Kiểm tra Host, Cổng (1–65535) và Địa chỉ gửi (From).');
  }

  database().query(
    'INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(SMTP_PANEL_SETTING_KEY, JSON.stringify(
    encryptSettingSecrets(SMTP_PANEL_SETTING_KEY, { ...validated }, ['password']),
  ), Date.now());

  resetMailTransport();
  return getSmtpPanelSettings();
}

export function clearSmtpPanelSettings(): SmtpPanelSettings {
  database().query('DELETE FROM shop_settings WHERE key = ?').run(SMTP_PANEL_SETTING_KEY);
  resetMailTransport();
  return getSmtpPanelSettings();
}

/* --- Email budget / Resend cap (round12 launch blocker) -------------------
   Resend Free (the approved limited-beta provider) allows 100 emails/day
   and 3,000/month for ALL mail. Before round12 only ticket mail had a
   budget: a billing/renewal sweep backlog, waitlist/interest notices or
   Sybil forgot-password requests could drain the whole cap, after which
   admin OTP enrollment/sign-in (fail-closed) and password resets simply
   stopped working, and queued mail was claim-deleted then dropped on
   the provider's quota error instead of waiting for the window.
   Now every send claims from one DB-counted rolling budget (atomic
   across web/API processes, survives restarts):
   - critical mail (login/admin OTP after a password/OAuth proof,
     security notices) may use the full cap;
   - 'reset' mail (password reset, register OTP) is triggerable
     without any proof, so it stops halfway into the reserve — a
     Sybil forgot-password fleet cannot drain the admin OTP room;
   - normal/bulk mail stops at cap minus a critical reserve, so a
     sweep can never starve OTP/reset;
   - queued bulk mail is not claimed from the outbox while its budget
     is spent, and a provider quota error requeues it instead of
     dropping it;
   - a failed send refunds its claim (the provider did not count it).
   Defaults apply only to a Resend host (smtp.resend.com); other SMTP
   is unlimited unless the operator sets MICAHOST_EMAIL_DAILY_LIMIT /
   MICAHOST_EMAIL_MONTHLY_LIMIT (0 = unlimited). Windows are rolling
   24h/30d — conservative against the provider's calendar reset. */
export type EmailPriority = 'critical' | 'reset' | 'normal' | 'bulk';
export const EMAIL_BUDGET_EXHAUSTED = 'email-budget-exhausted';
export const RESEND_FREE_DAILY_LIMIT = 100;
export const RESEND_FREE_MONTHLY_LIMIT = 3_000;
const EMAIL_BUDGET_DAY_MS = 24 * 60 * 60 * 1000;
const EMAIL_BUDGET_MONTH_MS = 30 * EMAIL_BUDGET_DAY_MS;

export interface EmailBudgetConfig {
  dailyLimit: number;
  monthlyLimit: number;
  criticalReserveDaily: number;
  criticalReserveMonthly: number;
  /** Where the limits came from, for the launch checklist readout. */
  source: 'resend-free-default' | 'env' | 'unlimited';
}

function parseEmailLimit(raw: string | undefined, fallback: number, invalidFallback: number): number {
  const clean = (raw ?? '').trim();
  if (!clean) return fallback;
  // Typo: cap conservatively at the provider default for this window;
  // env:check names the bad variable so it gets fixed, not lived with.
  if (!/^\d{1,7}$/.test(clean)) return invalidFallback;
  return Number(clean);
}

export function readEmailBudgetConfig(
  env: Record<string, string | undefined> = process.env,
  host?: string,
): EmailBudgetConfig {
  const effectiveHost = (host ?? getEffectiveSmtpConfig()?.host ?? '').trim().toLowerCase();
  const isResend = effectiveHost === 'smtp.resend.com' || effectiveHost.endsWith('.resend.com');
  const envSet = Boolean((env.MICAHOST_EMAIL_DAILY_LIMIT ?? '').trim()
    || (env.MICAHOST_EMAIL_MONTHLY_LIMIT ?? '').trim());
  const dailyLimit = parseEmailLimit(env.MICAHOST_EMAIL_DAILY_LIMIT,
    isResend ? RESEND_FREE_DAILY_LIMIT : 0, RESEND_FREE_DAILY_LIMIT);
  const monthlyLimit = parseEmailLimit(env.MICAHOST_EMAIL_MONTHLY_LIMIT,
    isResend ? RESEND_FREE_MONTHLY_LIMIT : 0, RESEND_FREE_MONTHLY_LIMIT);
  const reserve = (raw: string | undefined, limit: number, fraction: number) => {
    if (limit <= 0) return 0;
    const clean = (raw ?? '').trim();
    const wanted = /^\d{1,7}$/.test(clean) ? Number(clean) : Math.round(limit * fraction);
    return Math.max(0, Math.min(limit, wanted));
  };
  return {
    dailyLimit,
    monthlyLimit,
    criticalReserveDaily: reserve(env.MICAHOST_EMAIL_CRITICAL_RESERVE_DAILY, dailyLimit, 0.2),
    criticalReserveMonthly: reserve(env.MICAHOST_EMAIL_CRITICAL_RESERVE_MONTHLY, monthlyLimit, 0.1),
    source: envSet ? 'env' : isResend ? 'resend-free-default' : 'unlimited',
  };
}

const emailBudgetEnsured = new WeakSet<object>();
export function ensureEmailBudgetSchema() {
  const db = database();
  if (!emailBudgetEnsured.has(db)) {
    db.run(`CREATE TABLE IF NOT EXISTS email_budget_claims (
      id INTEGER PRIMARY KEY,
      priority TEXT NOT NULL CHECK (priority IN ('critical', 'reset', 'normal', 'bulk')),
      created_at INTEGER NOT NULL
    )`);
    db.run('CREATE INDEX IF NOT EXISTS email_budget_claims_created ON email_budget_claims(created_at)');
    emailBudgetEnsured.add(db);
  }
  return db;
}

export interface EmailBudgetUsage {
  config: EmailBudgetConfig;
  sentToday: number;
  sentThisMonth: number;
  /** Remaining before non-critical mail must stop (reserve held back). */
  nonCriticalRemainingToday: number;
  criticalRemainingToday: number;
  criticalExhausted: boolean;
  resetExhausted: boolean;
  nonCriticalExhausted: boolean;
}

function budgetCaps(config: EmailBudgetConfig, priority: EmailPriority) {
  // Reserve held back from this priority: critical none, reset half
  // (unauthenticated-triggerable, must not drain admin OTP room),
  // normal/bulk the full critical reserve.
  const heldDaily = priority === 'critical' ? 0
    : priority === 'reset' ? Math.ceil(config.criticalReserveDaily / 2)
      : config.criticalReserveDaily;
  const heldMonthly = priority === 'critical' ? 0
    : priority === 'reset' ? Math.ceil(config.criticalReserveMonthly / 2)
      : config.criticalReserveMonthly;
  return {
    daily: config.dailyLimit <= 0 ? Infinity
      : Math.max(0, config.dailyLimit - heldDaily),
    monthly: config.monthlyLimit <= 0 ? Infinity
      : Math.max(0, config.monthlyLimit - heldMonthly),
  };
}

export function emailBudgetUsage(
  now = Date.now(),
  config: EmailBudgetConfig = readEmailBudgetConfig(),
): EmailBudgetUsage {
  let sentToday = 0;
  let sentThisMonth = 0;
  if (config.dailyLimit > 0 || config.monthlyLimit > 0) {
    const db = ensureEmailBudgetSchema();
    sentToday = db.query<{ n: number }, [number]>(
      'SELECT COUNT(*) AS n FROM email_budget_claims WHERE created_at > ?',
    ).get(now - EMAIL_BUDGET_DAY_MS)?.n ?? 0;
    sentThisMonth = db.query<{ n: number }, [number]>(
      'SELECT COUNT(*) AS n FROM email_budget_claims WHERE created_at > ?',
    ).get(now - EMAIL_BUDGET_MONTH_MS)?.n ?? 0;
  }
  const nonCritical = budgetCaps(config, 'normal');
  const reset = budgetCaps(config, 'reset');
  const critical = budgetCaps(config, 'critical');
  return {
    config,
    sentToday,
    sentThisMonth,
    nonCriticalRemainingToday: nonCritical.daily === Infinity
      ? Infinity : Math.max(0, nonCritical.daily - sentToday),
    criticalRemainingToday: critical.daily === Infinity
      ? Infinity : Math.max(0, critical.daily - sentToday),
    criticalExhausted: sentToday >= critical.daily || sentThisMonth >= critical.monthly,
    resetExhausted: sentToday >= reset.daily || sentThisMonth >= reset.monthly,
    nonCriticalExhausted: sentToday >= nonCritical.daily || sentThisMonth >= nonCritical.monthly,
  };
}

/** Precheck for callers that must not mint artifacts (OTP challenges)
 *  or burn rate limits when the cap is already spent. The claim in
 *  sendShopEmailDetailed remains the atomic authority. */
export function emailBudgetAvailable(priority: EmailPriority, now = Date.now()): boolean {
  try {
    const usage = emailBudgetUsage(now);
    return priority === 'critical' ? !usage.criticalExhausted
      : priority === 'reset' ? !usage.resetExhausted
        : !usage.nonCriticalExhausted;
  } catch {
    return priority === 'critical'; // DB trouble must not lock admin OTP out
  }
}

/** Claim one send from the budget. Returns the claim id (refund it if
 *  the provider rejects the send), 0 when no cap applies, or null when
 *  the budget for this priority is spent. Throws only on DB failure —
 *  the caller decides (critical proceeds, bulk defers). */
export function claimEmailBudget(
  priority: EmailPriority,
  now = Date.now(),
  config: EmailBudgetConfig = readEmailBudgetConfig(),
): number | null {
  if (config.dailyLimit <= 0 && config.monthlyLimit <= 0) return 0;
  const caps = budgetCaps(config, priority);
  const db = ensureEmailBudgetSchema();
  const run = db.transaction((): number | null => {
    db.query('DELETE FROM email_budget_claims WHERE created_at <= ?')
      .run(now - EMAIL_BUDGET_MONTH_MS - EMAIL_BUDGET_DAY_MS);
    const today = db.query<{ n: number }, [number]>(
      'SELECT COUNT(*) AS n FROM email_budget_claims WHERE created_at > ?',
    ).get(now - EMAIL_BUDGET_DAY_MS)?.n ?? 0;
    const month = db.query<{ n: number }, [number]>(
      'SELECT COUNT(*) AS n FROM email_budget_claims WHERE created_at > ?',
    ).get(now - EMAIL_BUDGET_MONTH_MS)?.n ?? 0;
    if (today >= caps.daily || month >= caps.monthly) return null;
    const inserted = db.query(
      'INSERT INTO email_budget_claims (priority, created_at) VALUES (?, ?)',
    ).run(priority, now);
    return Number(inserted.lastInsertRowid);
  });
  return run.immediate();
}

export function refundEmailBudgetClaim(claimId: number | null): void {
  if (!claimId) return;
  try {
    ensureEmailBudgetSchema().query('DELETE FROM email_budget_claims WHERE id = ?').run(claimId);
  } catch { /* a stale claim only makes the budget conservative */ }
}

/** Provider-side quota/rate rejection (Resend SMTP answers 429 /
 *  "daily limit" style errors once the cap is spent, e.g. when another
 *  sender shares the account). Queued mail requeues on this instead
 *  of being dropped. */
export function isEmailQuotaError(message: string): boolean {
  return /\b429\b|quota|rate.?limit|daily limit|monthly limit|too many (emails|messages|requests)|limit exceeded|sending limit/i
    .test(message);
}

/** How long bulk mail should wait before retrying the budget: until
 *  the oldest claim in the binding window ages out, clamped so the
 *  queue rechecks at least hourly. */
export function emailBudgetRetryMs(now = Date.now()): number {
  try {
    const config = readEmailBudgetConfig();
    const db = ensureEmailBudgetSchema();
    const oldest = (windowMs: number) => db.query<{ t: number | null }, [number]>(
      'SELECT MIN(created_at) AS t FROM email_budget_claims WHERE created_at > ?',
    ).get(now - windowMs)?.t ?? null;
    const waits: number[] = [];
    if (config.dailyLimit > 0) {
      const t = oldest(EMAIL_BUDGET_DAY_MS);
      if (t !== null) waits.push(t + EMAIL_BUDGET_DAY_MS - now);
    }
    if (config.monthlyLimit > 0) {
      const t = oldest(EMAIL_BUDGET_MONTH_MS);
      if (t !== null) waits.push(t + EMAIL_BUDGET_MONTH_MS - now);
    }
    const wait = waits.length ? Math.min(...waits) : 60_000;
    return Math.max(60_000, Math.min(60 * 60_000, wait));
  } catch {
    return 60_000;
  }
}

export function emailDeliveryReady() {
  return Boolean(getEffectiveSmtpConfig());
}

async function mailTransport(): Promise<{ sender: Transporter; from: string; config: EffectiveSmtpConfig } | null> {
  const config = getEffectiveSmtpConfig();
  if (!config) {
    resetMailTransport();
    return null;
  }

  const sig = config.source === 'panel'
    ? `panel:${config.host}:${config.port}:${config.secure}:${config.username}:${config.password}:${config.from}`
    : `env:${config.smtpUrl}:${config.from}`;

  if (!transport || transportSignature !== sig || Date.now() - transportResolvedAt > SMTP_TRANSPORT_TTL_MS) {
    // Resolve + vet the host, then connect to that exact IP so a rebinding
    // DNS answer cannot swap in an internal address between check and dial.
    const connectHost = await resolveSmtpHost(config.host);
    const password = config.source === 'panel'
      ? config.password
      : (() => { try { return decodeURIComponent(new URL(config.smtpUrl).password || ''); } catch { return ''; } })();
    const hasAuth = Boolean(config.username || password);
    transport = createTransport({
      host: connectHost,
      port: config.port,
      secure: config.secure,
      requireTLS: smtpRequireTls(config.secure, hasAuth),
      auth: hasAuth ? { user: config.username, pass: password } : undefined,
      connectionTimeout: SMTP_TIMEOUT_MS,
      greetingTimeout: SMTP_TIMEOUT_MS,
      socketTimeout: 15_000,
      tls: isIP(config.host.replace(/^\[|\]$/g, '')) ? undefined : { servername: config.host },
    });
    transportSignature = sig;
    transportResolvedAt = Date.now();
  }

  return { sender: transport, from: config.from, config };
}

export async function verifySmtpConnection(actorId?: number): Promise<SmtpConnectionResult> {
  if (!allowAdminMailAction('verify', actorId ? `actor:${actorId}` : 'global')) {
    return { ok: false, source: 'none', error: 'Kiểm tra SMTP quá thường xuyên. Hãy thử lại sau ít phút.' };
  }
  let active;
  try {
    active = await mailTransport();
  } catch (error) {
    return { ok: false, source: 'none', error: error instanceof Error ? error.message.slice(0, 220) : 'Máy chủ SMTP bị chặn.' };
  }
  if (!active) {
    return { ok: false, source: 'none', error: 'Chưa cấu hình SMTP.' };
  }
  const started = Date.now();
  try {
    await active.sender.verify();
    return {
      ok: true,
      source: active.config.source,
      host: active.config.host,
      port: active.config.port,
      latencyMs: Date.now() - started,
    };
  } catch (error) {
    return {
      ok: false,
      source: active.config.source,
      host: active.config.host,
      port: active.config.port,
      latencyMs: Date.now() - started,
      error: error instanceof Error ? error.message.slice(0, 220) : 'Không thể kết nối máy chủ SMTP.',
    };
  }
}

/** Sec round3: mail subject header hygiene — strip CRLF/control and
 *  bidi/zero-width format characters from any caller-supplied
 *  subject (ticket subjects, admin direct-mail subject) so it can
 *  never forge extra headers or spoof the rendered subject line. */
export function cleanMailSubject(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export type EmailLogSink = (recipient: string, subject: string, status: 'sent' | 'failed', errorMessage?: string) => void;

export interface SendEmailOptions { priority?: EmailPriority }

export async function sendShopEmailDetailed(
  to: string, subject: string, body: string, path?: string,
  logSink: EmailLogSink = recordEmailLog, opts: SendEmailOptions = {},
): Promise<{ ok: boolean; error?: string; quota?: boolean }> {
  const priority = opts.priority ?? 'normal';
  let budgetClaim: number | null = 0;
  const cleanTo = to.trim();
  subject = cleanMailSubject(subject);
  if (!isValidEmailAddressSpec(cleanTo)) {
    const err = 'Địa chỉ email người nhận không hợp lệ.';
    logSink(cleanTo || '(empty)', subject, 'failed', err);
    return { ok: false, error: err };
  }
  try {
    const active = await mailTransport();
    if (!active) {
      const err = 'Chưa cấu hình SMTP.';
      logSink(cleanTo, subject, 'failed', err);
      return { ok: false, error: err };
    }
    // Round12 Resend cap: claim from the shared budget before sending.
    // Non-critical mail stops at cap-minus-reserve so OTP/reset always
    // have room; a spent budget is a quota result, not a silent drop
    // (queued bulk requeues, direct callers surface otp-unavailable).
    try {
      budgetClaim = claimEmailBudget(priority, Date.now(),
        readEmailBudgetConfig(process.env, active.config.host));
    } catch (error) {
      if (priority !== 'critical') throw error;
      console.warn('shop: email budget claim failed, critical mail proceeding',
        error instanceof Error ? error.name : 'unknown error');
      budgetClaim = 0;
    }
    if (budgetClaim === null) {
      const err = `${EMAIL_BUDGET_EXHAUSTED}: ngân sách email (${priority}) đã hết trong cửa sổ hiện tại (giới hạn nhà cung cấp, vd Resend Free 100/ngày).`;
      logSink(cleanTo, subject, 'failed', err);
      return { ok: false, error: err, quota: true };
    }
    const origin = process.env.MICAHOST_ORIGIN ?? 'http://localhost:4321';
    let link = '';
    if (path) {
      try {
        const url = new URL(origin);
        if (url.protocol === 'https:' || url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
          // Same-origin only: '//evil.com/x' must never become a
          // trusted-mail link to an external host.
          const resolved = new URL(path, url);
          if (resolved.origin === url.origin) link = resolved.toString();
        }
      } catch { /* Link bị bỏ qua nếu origin sai, nội dung email vẫn gửi được. */ }
    }
    const info = await active.sender.sendMail({
      from: active.from,
      to: cleanTo,
      subject: `[Micahost] ${subject}`,
      text: `${body}${link ? `\n\nXem chi tiết / View details: ${link}` : ''}`,
    });
    // Nodemailer 11 lists unusable recipients in info.rejected instead
    // of dropping them silently; a rejected sole recipient is a failed
    // send, not a sent one.
    if (info.rejected?.length) throw new Error('Máy chủ SMTP từ chối địa chỉ người nhận.');
    logSink(cleanTo, subject, 'sent');
    return { ok: true };
  } catch (error) {
    // Provider rejected it: the send did not consume provider quota.
    refundEmailBudgetClaim(budgetClaim);
    resetMailTransport();
    console.warn('shop: email delivery failed', error instanceof Error ? error.name : 'unknown error');
    const err = error instanceof Error ? error.message.slice(0, 220) : 'Gửi email thất bại.';
    logSink(cleanTo, subject, 'failed', err);
    return {
      ok: false,
      error: err,
      quota: isEmailQuotaError(err),
    };
  }
}

export async function sendTestShopEmail(to: string, actorId?: number): Promise<{ ok: boolean; error?: string }> {
  if (!allowAdminMailAction('test', actorId ? `actor:${actorId}` : 'global')) {
    return { ok: false, error: 'Gửi email kiểm tra quá thường xuyên. Hãy thử lại sau ít phút.' };
  }
  return await sendShopEmailDetailed(
    to,
    'Kiểm tra email Micahost / Micahost email test',
    'Cấu hình SMTP giao dịch đang hoạt động bình thường.\n\n---\nTransactional SMTP is working correctly.',
    '/admin/settings/#smtp',
  );
}

export async function sendShopEmail(to: string, subject: string, body: string, path?: string, logSink?: EmailLogSink, opts: SendEmailOptions = {}) {
  const result = await sendShopEmailDetailed(to, subject, body, path, logSink, opts);
  return result.ok;
}

export async function emailCustomer(accountId: number, subject: string, body: string, path?: string, logSink?: EmailLogSink, opts: SendEmailOptions = {}) {
  try {
    const account = database().query<{ email: string }, [number]>(
      'SELECT email FROM accounts WHERE id = ?',
    ).get(accountId);
    if (!account) return false;
    return await sendShopEmail(account.email, subject, body, path, logSink, opts);
  } catch (error) {
    console.warn('shop: customer email lookup failed', error instanceof Error ? error.name : 'unknown error');
    return false;
  }
}

/**
 * Customer email language: accounts store no locale preference, so
 * customer-facing mail is bilingual (VI first, EN after a separator;
 * subject "VI / EN"). When an account locale is stored later, switch
 * these helpers to pick one side instead of sending both.
 */
export function bilingualEmail(
  viSubject: string, enSubject: string, viBody: string, enBody: string,
): { subject: string; body: string } {
  return {
    subject: `${viSubject} / ${enSubject}`,
    body: `${viBody}\n\n---\n${enBody}`,
  };
}

export async function sendShopEmailBilingual(
  to: string, viSubject: string, enSubject: string, viBody: string, enBody: string, path?: string,
  opts: SendEmailOptions = {},
) {
  const { subject, body } = bilingualEmail(viSubject, enSubject, viBody, enBody);
  return sendShopEmail(to, subject, body, path, undefined, opts);
}

export async function emailCustomerBilingual(
  accountId: number, viSubject: string, enSubject: string, viBody: string, enBody: string, path?: string,
  logSink?: EmailLogSink, opts: SendEmailOptions = {},
) {
  const { subject, body } = bilingualEmail(viSubject, enSubject, viBody, enBody);
  return emailCustomer(accountId, subject, body, path, logSink, opts);
}

/**
 * Bounded fire-and-forget queue for sweep notifications (perf 2026-12-27).
 *
 * A post-outage billing backlog can owe thousands of customer emails.
 * Firing them all with `void emailCustomerBilingual(...)` runs each
 * call's synchronous part (account lookup + email_logs insert, an
 * autocommit fsync under synchronous=FULL) as one giant microtask
 * chain: the event loop is blocked for ~a minute and the SQLite write
 * lock is barged continuously, so the web process's first write hits
 * `database is locked` after its 5s busy_timeout. This queue drains at
 * bounded concurrency with a macrotask yield + small gap after every
 * send, so timers, HTTP and other processes' writers interleave.
 * Delivery semantics are unchanged (same mail, same email_logs rows);
 * only dispatch timing is smoothed. Callers that need the send result
 * keep using emailCustomerBilingual directly.
 */
const EMAIL_QUEUE_CONCURRENCY = 4;
const EMAIL_QUEUE_GAP_MS = 10;
type QueuedCustomerEmail = {
  id: string; accountId: number; viSubject: string; enSubject: string;
  viBody: string; enBody: string; path: string | null; createdAt: number;
};
let emailQueueActive = 0;
let emailQueueDrainWaiters: (() => void)[] = [];

/**
 * Durable outbox (perf3 2026-12-27): queued sweep mail previously
 * lived only in process memory, so a restart/deploy during a
 * backlog drain (~19s for 4,500 mails measured) silently dropped
 * every not-yet-sent renewal/cancel/suspend notice. Enqueued mail
 * now persists to `pending_customer_emails` before dispatch:
 * inserts are buffered and flushed 50/transaction (a per-mail
 * autocommit insert would reintroduce the fsync lock-barging this
 * queue exists to avoid; a crash can still lose the <=50 buffered
 * tail). Dispatch claims a row by atomically deleting it
 * (DELETE ... RETURNING), so web + API processes can pump the same
 * outbox without double-sending, and semantics stay at-most-once:
 * a crash mid-send can lose that one in-flight mail (<=4), exactly
 * as before, but everything still queued survives and drains after
 * restart via resumeCustomerEmailQueue() at scheduler start (or on
 * the next enqueue). SMTP failure still ends the attempt with an
 * email_logs row, unchanged.
 */
const EMAIL_OUTBOX_BATCH = 50;
const EMAIL_OUTBOX_FLUSH_MS = 200;
const EMAIL_OUTBOX_RETRY_MS = 1_000;
const EMAIL_OUTBOX_BUFFER_MAX = 20_000;
const emailOutboxBuffer: QueuedCustomerEmail[] = [];
let emailOutboxFlushTimer: ReturnType<typeof setTimeout> | undefined;
let emailOutboxRetryTimer: ReturnType<typeof setTimeout> | undefined;
// Bughunt23: after a locked-DB flush/claim failure, do not retry
// synchronously on every enqueue/pump — each attempt blocks the
// event loop for the full busy_timeout (5s in prod), so a sweep
// enqueueing past the batch size stalled ~5s per mail and flooded
// the log. One attempt per retry window; rows stay buffered.
// This block is DB-lock ONLY. Round12 originally reused it for the
// email-budget/provider-quota pause (>=60s), which also stopped
// flushEmailOutboxBuffer persisting new mail to the durable outbox
// and kept the queue (and every drain waiter) stuck for the full
// window even after the budget freed — CI main 52609400802 timed
// out three queue tests that ran after the budget test in-process.
let emailOutboxBlockedUntil = 0;
// Provider-quota pause (pump only, never flush): the provider said
// wait, so rechecking the local budget cannot clear it early.
let emailQuotaBlockedUntil = 0;
let emailOutboxRetryDeadline = 0;
let emailOutboxCapWarned = false;
const emailOutboxEnsured = new WeakSet<object>();

export function ensureEmailOutboxSchema() {
  const db = database();
  if (!emailOutboxEnsured.has(db)) {
    db.run(`CREATE TABLE IF NOT EXISTS pending_customer_emails (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL,
      vi_subject TEXT NOT NULL,
      en_subject TEXT NOT NULL,
      vi_body TEXT NOT NULL,
      en_body TEXT NOT NULL,
      path TEXT,
      created_at INTEGER NOT NULL
    )`);
    db.run('CREATE INDEX IF NOT EXISTS pending_customer_emails_created ON pending_customer_emails(created_at)');
    emailOutboxEnsured.add(db);
  }
  return db;
}

function scheduleEmailOutboxFlush(ms: number) {
  if (emailOutboxFlushTimer) return;
  emailOutboxFlushTimer = setTimeout(() => { flushEmailOutboxBuffer(); }, ms);
  emailOutboxFlushTimer.unref?.();
}

function scheduleEmailOutboxRetry(ms = EMAIL_OUTBOX_RETRY_MS) {
  const deadline = Date.now() + ms;
  // Keep the earliest deadline: a 1s DB-lock retry must not wait
  // behind a 60s budget timer scheduled before it (and vice versa
  // the budget recheck still happens when the early timer fires).
  if (emailOutboxRetryTimer && emailOutboxRetryDeadline <= deadline) return;
  if (emailOutboxRetryTimer) clearTimeout(emailOutboxRetryTimer);
  emailOutboxRetryDeadline = deadline;
  emailOutboxRetryTimer = setTimeout(() => {
    emailOutboxRetryTimer = undefined;
    emailOutboxRetryDeadline = 0;
    const now = Date.now();
    // Only clear blocks whose window actually elapsed; a block set
    // after this timer was scheduled keeps its own deadline and
    // gets a fresh timer for the remainder.
    if (now >= emailOutboxBlockedUntil) emailOutboxBlockedUntil = 0;
    if (now >= emailQuotaBlockedUntil) emailQuotaBlockedUntil = 0;
    flushEmailOutboxBuffer();
    pumpEmailQueue();
    maybeResolveEmailDrain();
    const remaining = Math.max(emailOutboxBlockedUntil, emailQuotaBlockedUntil) - Date.now();
    if (remaining > 0) scheduleEmailOutboxRetry(remaining);
  }, ms);
  emailOutboxRetryTimer.unref?.();
}

/** Persist buffered mail (one transaction). Returns true when the
 *  buffer is empty afterwards; on a locked DB the rows stay
 *  buffered and a retry is scheduled — never dropped silently. */
function flushEmailOutboxBuffer(): boolean {
  if (emailOutboxFlushTimer) { clearTimeout(emailOutboxFlushTimer); emailOutboxFlushTimer = undefined; }
  if (!emailOutboxBuffer.length) return true;
  if (Date.now() < emailOutboxBlockedUntil) return false;
  const rows = emailOutboxBuffer.slice();
  try {
    const db = ensureEmailOutboxSchema();
    const insert = db.query(`INSERT OR IGNORE INTO pending_customer_emails
      (id, account_id, vi_subject, en_subject, vi_body, en_body, path, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    db.transaction(() => {
      for (const row of rows) {
        insert.run(row.id, row.accountId, row.viSubject, row.enSubject,
          row.viBody, row.enBody, row.path, row.createdAt);
      }
    }).immediate();
  } catch (error) {
    console.warn('shop: email outbox flush failed', error instanceof Error ? error.name : 'unknown error');
    emailOutboxBlockedUntil = Date.now() + EMAIL_OUTBOX_RETRY_MS;
    scheduleEmailOutboxRetry();
    return false;
  }
  emailOutboxBlockedUntil = 0;
  emailOutboxBuffer.splice(0, rows.length);
  if (emailOutboxBuffer.length < EMAIL_OUTBOX_BUFFER_MAX) emailOutboxCapWarned = false;
  pumpEmailQueue();
  // Bughunt23: another process may have claimed everything we just
  // persisted (or everything that was pending) — drain waiters must
  // re-check here, not only on local send completion, or they hang.
  maybeResolveEmailDrain();
  return emailOutboxBuffer.length === 0;
}

function pendingEmailCount(): number {
  try {
    return ensureEmailOutboxSchema().query<{ n: number }, []>(
      'SELECT COUNT(*) AS n FROM pending_customer_emails').get()?.n ?? 0;
  } catch {
    return -1; // unknown (locked DB): treat as not drained
  }
}

function maybeResolveEmailDrain() {
  if (!emailQueueDrainWaiters.length) return;
  if (emailOutboxBuffer.length || emailQueueActive > 0) return;
  const pending = pendingEmailCount();
  if (pending !== 0) {
    if (pending > 0) pumpEmailQueue();
    else scheduleEmailOutboxRetry();
    return;
  }
  flushEmailLogBuffer();
  const waiters = emailQueueDrainWaiters;
  emailQueueDrainWaiters = [];
  for (const resolve of waiters) resolve();
}

/**
 * Queued mail's email_logs rows are buffered and flushed in one
 * transaction per batch: a per-send autocommit insert is an fsync
 * (~20ms on the bench VM) that barges the SQLite write lock even at
 * bounded concurrency, starving other processes' writers past their
 * busy_timeout. Batching cuts lock acquisitions ~50x. Trade-off: a
 * crash can lose the last buffered batch (<=50 rows / 200ms) of log
 * lines for mail already sent — acceptable for a delivery log, and
 * direct (non-queued) sends still log immediately.
 */
const EMAIL_LOG_BATCH = 50;
const EMAIL_LOG_FLUSH_MS = 200;
type BufferedEmailLog = { recipient: string; subject: string; status: 'sent' | 'failed'; errorMessage: string; at: number };
const emailLogBuffer: BufferedEmailLog[] = [];
let emailLogFlushTimer: ReturnType<typeof setTimeout> | undefined;

const EMAIL_LOG_RETRY_MS = 1_000;
const EMAIL_LOG_BUFFER_MAX = 5_000;
let emailLogFlushInFlight = false;
let emailLogBlockedUntil = 0;

function scheduleEmailLogFlush(ms: number) {
  if (emailLogFlushTimer) return;
  emailLogFlushTimer = setTimeout(flushEmailLogBuffer, ms);
  emailLogFlushTimer.unref?.();
}

function flushEmailLogBuffer() {
  if (emailLogFlushTimer) { clearTimeout(emailLogFlushTimer); emailLogFlushTimer = undefined; }
  if (!emailLogBuffer.length || emailLogFlushInFlight) return;
  if (Date.now() < emailLogBlockedUntil) {
    scheduleEmailLogFlush(emailLogBlockedUntil - Date.now());
    return;
  }
  emailLogFlushInFlight = true;
  const rows = emailLogBuffer.splice(0, emailLogBuffer.length);
  try {
    const db = database();
    const insert = db.query('INSERT INTO email_logs (recipient, subject, status, error_message, created_at) VALUES (?, ?, ?, ?, ?)');
    db.transaction(() => {
      for (const row of rows) {
        insert.run(row.recipient.trim().slice(0, 180), row.subject.trim().slice(0, 200),
          row.status, row.errorMessage.trim().slice(0, 240), row.at);
      }
    }).immediate();
  } catch (error) {
    // Bughunt21: a locked DB (busy_timeout exceeded during a sweep
    // backlog) must not silently drop the spliced batch — requeue
    // and retry. Bounded: drop oldest past the cap so a dead DB
    // cannot grow memory without limit.
    console.warn('shop: email log flush failed', error instanceof Error ? error.name : 'unknown error');
    // Back off: without this every subsequent mail re-blocked the event
    // loop on busy_timeout while the DB stayed locked.
    emailLogBlockedUntil = Date.now() + EMAIL_LOG_RETRY_MS;
    emailLogBuffer.unshift(...rows);
    if (emailLogBuffer.length > EMAIL_LOG_BUFFER_MAX) {
      emailLogBuffer.splice(0, emailLogBuffer.length - EMAIL_LOG_BUFFER_MAX);
    }
    scheduleEmailLogFlush(EMAIL_LOG_RETRY_MS);
  } finally {
    emailLogFlushInFlight = false;
  }
}

const bufferedEmailLogSink: EmailLogSink = (recipient, subject, status, errorMessage = '') => {
  emailLogBuffer.push({ recipient, subject, status, errorMessage, at: Date.now() });
  if (emailLogBuffer.length >= EMAIL_LOG_BATCH) {
    flushEmailLogBuffer();
  } else {
    scheduleEmailLogFlush(EMAIL_LOG_FLUSH_MS);
  }
};

function pumpEmailQueue() {
  if (Date.now() < emailOutboxBlockedUntil) return;
  if (Date.now() < emailQuotaBlockedUntil) return;
  while (emailQueueActive < EMAIL_QUEUE_CONCURRENCY) {
    // Round12 Resend cap: bulk sweep mail must not be claim-deleted
    // (then dropped on a quota error) while its budget is spent, and
    // must never eat the critical reserve. Leave rows pending and
    // retry when the rolling window frees budget. No sticky block
    // here: the budget is DB-counted and rechecked on every pump
    // (enqueue/flush/drain/send-complete), so a freed budget —
    // window roll, refund, operator raising the limit — resumes
    // immediately instead of after the >=60s retry timer.
    if (!emailBudgetAvailable('bulk')) {
      scheduleEmailOutboxRetry(emailBudgetRetryMs());
      return;
    }
    let item: {
      id: string; account_id: number; vi_subject: string; en_subject: string;
      vi_body: string; en_body: string; path: string | null; created_at: number;
    } | null;
    try {
      // Atomic claim-by-delete: another process pumping the same
      // outbox can never claim the same row.
      item = ensureEmailOutboxSchema().query<typeof item, []>(`DELETE FROM pending_customer_emails
        WHERE id = (SELECT id FROM pending_customer_emails ORDER BY created_at, rowid LIMIT 1)
        RETURNING id, account_id, vi_subject, en_subject, vi_body, en_body, path, created_at`).get() ?? null;
    } catch (error) {
      console.warn('shop: email outbox claim failed', error instanceof Error ? error.name : 'unknown error');
      emailOutboxBlockedUntil = Date.now() + EMAIL_OUTBOX_RETRY_MS;
      scheduleEmailOutboxRetry();
      return;
    }
    if (!item) break;
    emailQueueActive++;
    const claimed = item;
    void (async () => {
      try {
        const account = database().query<{ email: string }, [number]>(
          'SELECT email FROM accounts WHERE id = ?',
        ).get(claimed.account_id);
        if (account) {
          const { subject, body } = bilingualEmail(
            claimed.vi_subject, claimed.en_subject, claimed.vi_body, claimed.en_body);
          const result = await sendShopEmailDetailed(
            account.email, subject, body, claimed.path ?? undefined,
            bufferedEmailLogSink, { priority: 'bulk' });
          if (!result.ok && result.quota) {
            // Provider cap hit despite the local budget (shared Resend
            // account, calendar window): put the mail back and pause
            // the queue instead of dropping the whole backlog.
            try {
              ensureEmailOutboxSchema().query(`INSERT OR IGNORE INTO pending_customer_emails
                (id, account_id, vi_subject, en_subject, vi_body, en_body, path, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(claimed.id, claimed.account_id, claimed.vi_subject, claimed.en_subject,
                  claimed.vi_body, claimed.en_body, claimed.path, claimed.created_at);
            } catch { /* row loss only if DB itself is failing; log already written */ }
            // Pump-only pause: flushing new mail into the durable
            // outbox must continue while the provider quota waits.
            const waitMs = emailBudgetRetryMs();
            emailQuotaBlockedUntil = Date.now() + waitMs;
            scheduleEmailOutboxRetry(waitMs);
          }
        }
      } catch { /* send path already logs failures */ }
      // Macrotask gap: releases the write lock long enough for a
      // waiting writer in another process to win it between sends.
      await new Promise((resolve) => setTimeout(resolve, EMAIL_QUEUE_GAP_MS));
      emailQueueActive--;
      pumpEmailQueue();
      maybeResolveEmailDrain();
    })();
  }
}

export function enqueueCustomerEmailBilingual(
  accountId: number, viSubject: string, enSubject: string, viBody: string, enBody: string, path?: string,
): void {
  emailOutboxBuffer.push({
    id: randomUUID(), accountId, viSubject, enSubject, viBody, enBody,
    path: path ?? null, createdAt: Date.now(),
  });
  if (emailOutboxBuffer.length > EMAIL_OUTBOX_BUFFER_MAX) {
    // DB unreachable for a very long drain: bound memory like the
    // email-log buffer does. Sweep backpressure (depth > 5,000)
    // makes this unreachable in normal operation.
    if (!emailOutboxCapWarned) {
      emailOutboxCapWarned = true;
      console.warn('shop: email outbox buffer cap reached, dropping oldest queued mail');
    }
    emailOutboxBuffer.splice(0, emailOutboxBuffer.length - EMAIL_OUTBOX_BUFFER_MAX);
  }
  if (emailOutboxBuffer.length >= EMAIL_OUTBOX_BATCH) {
    flushEmailOutboxBuffer();
  } else {
    scheduleEmailOutboxFlush(EMAIL_OUTBOX_FLUSH_MS);
  }
}

/** Drain mail persisted by a previous process (scheduler start). */
export function resumeCustomerEmailQueue(): void {
  flushEmailOutboxBuffer();
  pumpEmailQueue();
  maybeResolveEmailDrain();
}

/** Resolves when the queued sweep mail has fully drained (tests/shutdown). */
export function customerEmailQueueDrained(): Promise<void> {
  flushEmailOutboxBuffer();
  if (!emailOutboxBuffer.length && emailQueueActive === 0 && pendingEmailCount() === 0) {
    flushEmailLogBuffer();
    return Promise.resolve();
  }
  const drained = new Promise<void>((resolve) => emailQueueDrainWaiters.push(resolve));
  pumpEmailQueue();
  maybeResolveEmailDrain();
  return drained;
}

/** Đợt 23 shutdown: persist the in-memory outbox buffer and flush
 *  buffered email-log rows synchronously, so a SIGTERM inside the
 *  200ms flush window does not lose queued mail or its log lines.
 *  Rows that cannot flush (locked DB) stay buffered for the retry
 *  timer; persisted outbox rows drain on next boot. */
export function flushCustomerEmailBuffers(): void {
  flushEmailOutboxBuffer();
  flushEmailLogBuffer();
}

export function customerEmailQueueDepth(): number {
  const pending = pendingEmailCount();
  // Bughunt23: unknown depth (DB unreachable) must read as deep, not
  // zero — this drives sweep backpressure, which matters most
  // exactly when the DB cannot take more mail.
  return emailOutboxBuffer.length + emailQueueActive + (pending < 0 ? 5_001 : pending);
}
