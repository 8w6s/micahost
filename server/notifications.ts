import { createTransport, type Transporter } from 'nodemailer';
import { database, recordEmailLog } from './accounts';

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

function maskSmtpPassword(secret: string): string {
  const clean = secret.trim();
  if (!clean) return '';
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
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
    return validateSmtpFields({
      host: typeof parsed.host === 'string' ? parsed.host : '',
      port: typeof parsed.port === 'number' || typeof parsed.port === 'string' ? parsed.port : 587,
      secure: Boolean(parsed.secure),
      username: typeof parsed.username === 'string' ? parsed.username : '',
      password: typeof parsed.password === 'string' ? parsed.password : '',
      from: typeof parsed.from === 'string' ? parsed.from : '',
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
  ).run(SMTP_PANEL_SETTING_KEY, JSON.stringify(validated), Date.now());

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

function mailTransport(): { sender: Transporter; from: string; config: EffectiveSmtpConfig } | null {
  const config = getEffectiveSmtpConfig();
  if (!config) {
    resetMailTransport();
    return null;
  }

  const sig = config.source === 'panel'
    ? `panel:${config.host}:${config.port}:${config.secure}:${config.username}:${config.password}:${config.from}`
    : `env:${config.smtpUrl}:${config.from}`;

  if (!transport || transportSignature !== sig) {
    transport = config.source === 'panel'
      ? createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: config.username || config.password ? { user: config.username, pass: config.password } : undefined,
        connectionTimeout: SMTP_TIMEOUT_MS,
        greetingTimeout: SMTP_TIMEOUT_MS,
        socketTimeout: 15_000,
      })
      : createTransport(config.smtpUrl);
    transportSignature = sig;
  }

  return { sender: transport, from: config.from, config };
}

export async function verifySmtpConnection(): Promise<SmtpConnectionResult> {
  const active = mailTransport();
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
    const active = mailTransport();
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
