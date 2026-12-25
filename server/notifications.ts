import { createTransport, type Transporter } from 'nodemailer';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { RateLimiter } from './rate-limit';
import { database, recordEmailLog } from './accounts';
import { decryptSettingSecrets, encryptSettingSecrets } from './secret-box';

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

function resetMailTransport() {
  transport = undefined;
  transportSignature = '';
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
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (clean.startsWith('::ffff:')) return isPrivateIpAddress(clean.slice(7));
  if (isIP(clean) === 4) {
    const [a, b] = clean.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0)
      || (a === 198 && (b === 18 || b === 19))
      || a >= 240;
  }
  if (isIP(clean) === 6) {
    return clean === '::' || clean === '::1'
      || clean.startsWith('fe8') || clean.startsWith('fe9')
      || clean.startsWith('fea') || clean.startsWith('feb')
      || clean.startsWith('fc') || clean.startsWith('fd');
  }
  return false;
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
  return answers[0].address;
}

const adminMailLimiter = new RateLimiter();
const ADMIN_MAIL_WINDOW_MS = 15 * 60 * 1000;
/** Rate limit for staff-triggered mail actions (verify/test/direct send). */
export function allowAdminMailAction(kind: 'verify' | 'test' | 'send', actorKey: string): boolean {
  return adminMailLimiter.allow(`smtp-${kind}:${actorKey}`, kind === 'send' ? 20 : 5, ADMIN_MAIL_WINDOW_MS);
}

function isValidEmailAddressSpec(value: string): boolean {
  const clean = value.trim();
  if (!clean || clean.length > 255 || /[\r\n]/.test(clean)) return false;
  const angle = clean.match(/<([^<>]+)>$/);
  const addr = (angle ? angle[1] : clean).trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr);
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

function readSmtpPanelConfigRaw(): StoredSmtpConfig | null {
  try {
    const row = database().query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(SMTP_PANEL_SETTING_KEY);
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    // M11: mật khẩu SMTP mã hoá at-rest.
    const { value } = decryptSettingSecrets(SMTP_PANEL_SETTING_KEY, parsed, ['password']);
    return validateSmtpFields({
      host: typeof value.host === 'string' ? value.host : '',
      port: typeof value.port === 'number' || typeof value.port === 'string' ? value.port : 587,
      secure: Boolean(value.secure),
      username: typeof value.username === 'string' ? value.username : '',
      password: typeof value.password === 'string' ? value.password : '',
      from: typeof value.from === 'string' ? value.from : '',
    });
  } catch {
    return null;
  }
}

function getEffectiveSmtpConfig(): EffectiveSmtpConfig | null {
  const panelCfg = readSmtpPanelConfigRaw();
  if (panelCfg) {
    return {
      source: 'panel',
      ...panelCfg,
    };
  }

  const smtpUrl = (process.env.MICAHOST_SMTP_URL ?? '').trim();
  const from = (process.env.MICAHOST_EMAIL_FROM ?? '').trim();
  if (!smtpUrl || !from) return null;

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
  const prev = readSmtpPanelConfigRaw();
  const rawPass = String(input.password ?? '');
  const resolvedPassword = (!rawPass.trim() || rawPass.includes('••••'))
    ? (prev?.password ?? '')
    : rawPass;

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

  if (!transport || transportSignature !== sig) {
    // Resolve + vet the host, then connect to that exact IP so a rebinding
    // DNS answer cannot swap in an internal address between check and dial.
    const connectHost = await resolveSmtpHost(config.host);
    const password = config.source === 'panel'
      ? config.password
      : (() => { try { return decodeURIComponent(new URL(config.smtpUrl).password || ''); } catch { return ''; } })();
    transport = createTransport({
      host: connectHost,
      port: config.port,
      secure: config.secure,
      auth: config.username || password ? { user: config.username, pass: password } : undefined,
      connectionTimeout: SMTP_TIMEOUT_MS,
      greetingTimeout: SMTP_TIMEOUT_MS,
      socketTimeout: 15_000,
      tls: isIP(config.host.replace(/^\[|\]$/g, '')) ? undefined : { servername: config.host },
    });
    transportSignature = sig;
  }

  return { sender: transport, from: config.from, config };
}

export async function verifySmtpConnection(): Promise<SmtpConnectionResult> {
  if (!allowAdminMailAction('verify', 'global')) {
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

export async function sendShopEmailDetailed(to: string, subject: string, body: string, path?: string): Promise<{ ok: boolean; error?: string }> {
  const cleanTo = to.trim();
  if (!isValidEmailAddressSpec(cleanTo)) {
    const err = 'Địa chỉ email người nhận không hợp lệ.';
    recordEmailLog(cleanTo || '(empty)', subject, 'failed', err);
    return { ok: false, error: err };
  }
  try {
    const active = await mailTransport();
    if (!active) {
      const err = 'Chưa cấu hình SMTP.';
      recordEmailLog(cleanTo, subject, 'failed', err);
      return { ok: false, error: err };
    }
    const origin = process.env.MICAHOST_ORIGIN ?? 'http://localhost:4321';
    let link = '';
    if (path) {
      try {
        const url = new URL(origin);
        if (url.protocol === 'https:' || url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
          link = new URL(path, url).toString();
        }
      } catch { /* Link bị bỏ qua nếu origin sai, nội dung email vẫn gửi được. */ }
    }
    await active.sender.sendMail({
      from: active.from,
      to: cleanTo,
      subject: `[Micahost] ${subject}`,
      text: `${body}${link ? `\n\nXem chi tiết: ${link}` : ''}`,
    });
    recordEmailLog(cleanTo, subject, 'sent');
    return { ok: true };
  } catch (error) {
    console.warn('shop: email delivery failed', error instanceof Error ? error.name : 'unknown error');
    const err = error instanceof Error ? error.message.slice(0, 220) : 'Gửi email thất bại.';
    recordEmailLog(cleanTo, subject, 'failed', err);
    return {
      ok: false,
      error: err,
    };
  }
}

export async function sendTestShopEmail(to: string): Promise<{ ok: boolean; error?: string }> {
  if (!allowAdminMailAction('test', 'global')) {
    return { ok: false, error: 'Gửi email kiểm tra quá thường xuyên. Hãy thử lại sau ít phút.' };
  }
  return await sendShopEmailDetailed(
    to,
    'Kiểm tra email Micahost',
    'Cấu hình SMTP giao dịch đang hoạt động bình thường.',
    '/admin/settings/#smtp',
  );
}

export async function sendShopEmail(to: string, subject: string, body: string, path?: string) {
  const result = await sendShopEmailDetailed(to, subject, body, path);
  return result.ok;
}

export async function emailCustomer(accountId: number, subject: string, body: string, path?: string) {
  try {
    const account = database().query<{ email: string }, [number]>(
      'SELECT email FROM accounts WHERE id = ?',
    ).get(accountId);
    if (!account) return false;
    return await sendShopEmail(account.email, subject, body, path);
  } catch (error) {
    console.warn('shop: customer email lookup failed', error instanceof Error ? error.name : 'unknown error');
    return false;
  }
}
