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

export async function sendShopEmailDetailed(
  to: string, subject: string, body: string, path?: string, logSink: EmailLogSink = recordEmailLog,
): Promise<{ ok: boolean; error?: string }> {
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
    resetMailTransport();
    console.warn('shop: email delivery failed', error instanceof Error ? error.name : 'unknown error');
    const err = error instanceof Error ? error.message.slice(0, 220) : 'Gửi email thất bại.';
    logSink(cleanTo, subject, 'failed', err);
    return {
      ok: false,
      error: err,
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

export async function sendShopEmail(to: string, subject: string, body: string, path?: string, logSink?: EmailLogSink) {
  const result = await sendShopEmailDetailed(to, subject, body, path, logSink);
  return result.ok;
}

export async function emailCustomer(accountId: number, subject: string, body: string, path?: string, logSink?: EmailLogSink) {
  try {
    const account = database().query<{ email: string }, [number]>(
      'SELECT email FROM accounts WHERE id = ?',
    ).get(accountId);
    if (!account) return false;
    return await sendShopEmail(account.email, subject, body, path, logSink);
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
) {
  const { subject, body } = bilingualEmail(viSubject, enSubject, viBody, enBody);
  return sendShopEmail(to, subject, body, path);
}

export async function emailCustomerBilingual(
  accountId: number, viSubject: string, enSubject: string, viBody: string, enBody: string, path?: string,
  logSink?: EmailLogSink,
) {
  const { subject, body } = bilingualEmail(viSubject, enSubject, viBody, enBody);
  return emailCustomer(accountId, subject, body, path, logSink);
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
let emailOutboxBlockedUntil = 0;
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

function scheduleEmailOutboxRetry() {
  if (emailOutboxRetryTimer) return;
  emailOutboxRetryTimer = setTimeout(() => {
    emailOutboxRetryTimer = undefined;
    emailOutboxBlockedUntil = 0;
    flushEmailOutboxBuffer();
    pumpEmailQueue();
    maybeResolveEmailDrain();
  }, EMAIL_OUTBOX_RETRY_MS);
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
  while (emailQueueActive < EMAIL_QUEUE_CONCURRENCY) {
    let item: {
      account_id: number; vi_subject: string; en_subject: string;
      vi_body: string; en_body: string; path: string | null;
    } | null;
    try {
      // Atomic claim-by-delete: another process pumping the same
      // outbox can never claim the same row.
      item = ensureEmailOutboxSchema().query<typeof item, []>(`DELETE FROM pending_customer_emails
        WHERE id = (SELECT id FROM pending_customer_emails ORDER BY created_at, rowid LIMIT 1)
        RETURNING account_id, vi_subject, en_subject, vi_body, en_body, path`).get() ?? null;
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
        await emailCustomerBilingual(claimed.account_id, claimed.vi_subject,
          claimed.en_subject, claimed.vi_body, claimed.en_body,
          claimed.path ?? undefined, bufferedEmailLogSink);
      } catch { /* emailCustomer already logs failures */ }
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
