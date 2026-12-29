import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { database, isFullAdmin } from './accounts';
import { clampLimit } from './pagination';
import { envFlagOn, isProductionEnv, isStrongSecret } from './env-validation';
import { idempotencyFingerprint, requireIdempotencyKey, runIdempotent } from './idempotency';
import { getPricingConfig } from './pricing';
import { RateLimiter } from './rate-limit';
import { recordHeartbeat, recordHeartbeatError } from './heartbeat';
import { recordSchedulerRun } from './metrics';
import { decryptSettingSecrets, encryptSettingSecrets } from './secret-box';
import { recordPaymentReconciliationHold } from './payment-reconciliation';

/**
 * Nạp ví bằng thẻ cào (ghi nhận `cardTopupCreditBps` mệnh giá, mặc định
 * 82% — xem docs/pricing.md + docs/card-topup.md).
 *
 * Chưa có hợp đồng/credentials cổng thẻ thật: adapter provider-agnostic
 * theo mẫu OVH (server/ovh/client.ts).
 *  - HTTP provider: cấu hình qua env (MICAHOST_CARD_PROVIDER_URL /
 *    _PARTNER_ID / _API_KEY / _CALLBACK_SECRET) hoặc Admin settings
 *    (`card_topup_settings_v1`, key/secret mã hoá at-rest bằng secret-box).
 *    Giao thức mặc định theo mẫu "charging v2" phổ biến ở cổng thẻ VN
 *    (command=charging/check, sign=md5(partner_key+code+command+
 *    partner_id+request_id+serial+telco), status 1=thành công,
 *    2=sai mệnh giá, 3=lỗi/thẻ sai, 99=đang xử lý) — PHẢI đối chiếu lại
 *    với tài liệu của cổng được chọn trước khi bật thật.
 *  - Mock provider: chỉ test/dev. Production TẮT trừ khi operator đặt
 *    tường minh MICAHOST_CARD_MOCK=1 (settings trong DB không đủ để bật
 *    mock ở production — tránh mint số dư do bấm nhầm).
 *
 * An toàn tiền:
 *  - PIN/serial KHÔNG lưu plaintext, không log: chỉ HMAC-SHA256 (pepper
 *    từ MICAHOST_SESSION_SECRET) + 4 ký tự cuối để đối soát.
 *  - Credit đúng một lần: chuyển trạng thái pending/needs_review ->
 *    credited trong transaction IMMEDIATE kèm cộng ví; callback replay,
 *    poll race và admin resolve đua nhau đều chỉ một bên thắng.
 *  - Snapshot credit_bps + credit_vnd tại lúc gửi; admin đổi tỷ lệ sau
 *    không ảnh hưởng thẻ đã gửi.
 *  - Callback: HMAC-SHA256 trên raw body bằng callback secret; thiếu
 *    secret ở production -> từ chối (fail closed).
 */

export const CARD_TYPES = [
  { id: 'viettel', label: 'Viettel', telco: 'VIETTEL' },
  { id: 'mobifone', label: 'Mobifone', telco: 'MOBIFONE' },
  { id: 'vinaphone', label: 'Vinaphone', telco: 'VINAPHONE' },
  { id: 'vietnamobile', label: 'Vietnamobile', telco: 'VIETNAMOBILE' },
  { id: 'zing', label: 'Zing', telco: 'ZING' },
  { id: 'garena', label: 'Garena', telco: 'GARENA' },
  { id: 'vcoin', label: 'Vcoin', telco: 'VCOIN' },
] as const;
export type CardTypeId = (typeof CARD_TYPES)[number]['id'];

export const CARD_DENOMINATIONS_VND = [
  10_000, 20_000, 30_000, 50_000, 100_000, 200_000, 300_000, 500_000, 1_000_000,
] as const;

export type CardTopupStatus = 'pending' | 'credited' | 'rejected' | 'needs_review';

export interface CardTopupRow {
  id: string;
  account_id: number;
  provider: string;
  card_type: string;
  denomination_vnd: number;
  credit_bps: number;
  credit_vnd: number;
  credited_vnd: number | null;
  actual_denomination_vnd: number | null;
  serial_last4: string;
  pin_last4: string;
  status: CardTopupStatus;
  provider_ref: string;
  reject_reason: string;
  attempts: number;
  resolved_by: number | null;
  resolved_at: number | null;
  resolve_note: string;
  created_at: number;
  updated_at: number;
}

export interface CardTopupSettings {
  enabled: boolean;
  mode: 'mock' | 'http';
  base_url: string;
  partner_id: string;
  api_key: string;
  callback_secret: string;
}

const SETTINGS_KEY = 'card_topup_settings_v1';
const SETTING_SECRET_FIELDS = ['api_key', 'callback_secret'];

/** Giới hạn chống dò thẻ: theo tài khoản + IP, cộng trần ngày trong DB. */
export const CARD_SUBMIT_LIMIT_PER_ACCOUNT = 6;
export const CARD_SUBMIT_LIMIT_PER_IP = 20;
export const CARD_SUBMIT_WINDOW_MS = 10 * 60_000;
export const CARD_SUBMIT_MAX_PER_DAY = 20;
export const CARD_REJECTED_MAX_PER_HOUR = 5;
/** Trần dò PIN theo serial (mọi tài khoản/IP): serial thật chỉ có một
 *  PIN đúng, rejected lặp lại trên cùng serial là dấu hiệu đoán PIN. */
export const CARD_SERIAL_REJECTED_MAX_PER_DAY = 5;
export const CARD_SERIAL_SUBMIT_MAX_PER_DAY = 10;
/** Pending quá tuổi này chuyển admin duyệt, ngừng auto-poll vô hạn. */
export const CARD_PENDING_MAX_AGE_MS = 72 * 3_600_000;

const limiter = new RateLimiter();
/** Test hook: xoá bucket rate-limit giữa các test. */
export function resetCardTopupRateLimits(): void {
  (limiter as unknown as { buckets: Map<string, unknown> }).buckets.clear();
}

const schemaReadyFor = new WeakSet<object>();
export function ensureCardTopupSchema(db: ReturnType<typeof database>): void {
  if (schemaReadyFor.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS card_topups (
    id TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    provider TEXT NOT NULL DEFAULT '',
    card_type TEXT NOT NULL,
    denomination_vnd INTEGER NOT NULL CHECK (denomination_vnd > 0),
    credit_bps INTEGER NOT NULL CHECK (credit_bps > 0 AND credit_bps <= 10000),
    credit_vnd INTEGER NOT NULL CHECK (credit_vnd >= 0),
    credited_vnd INTEGER,
    actual_denomination_vnd INTEGER,
    serial_hash TEXT NOT NULL,
    serial_last4 TEXT NOT NULL DEFAULT '',
    pin_hash TEXT NOT NULL,
    pin_last4 TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'credited', 'rejected', 'needs_review')),
    provider_ref TEXT NOT NULL DEFAULT '',
    reject_reason TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    resolved_by INTEGER,
    resolved_at INTEGER,
    resolve_note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.run('CREATE INDEX IF NOT EXISTS card_topups_account_created ON card_topups(account_id, created_at DESC)');
  db.run('CREATE INDEX IF NOT EXISTS card_topups_status_created ON card_topups(status, created_at DESC)');
  db.run('CREATE INDEX IF NOT EXISTS card_topups_card_hash ON card_topups(serial_hash, pin_hash)');
  schemaReadyFor.add(db);
}

/* ------------------------------------------------------------------ */
/* Settings + provider resolution                                      */
/* ------------------------------------------------------------------ */

type Env = Record<string, string | undefined>;

export function getCardTopupSettings(): CardTopupSettings {
  let stored: Partial<CardTopupSettings> = {};
  try {
    const row = database().query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(SETTINGS_KEY);
    if (row) {
      stored = decryptSettingSecrets(
        SETTINGS_KEY, JSON.parse(row.value) as Record<string, unknown>, SETTING_SECRET_FIELDS,
      ).value as Partial<CardTopupSettings>;
    }
  } catch { stored = {}; }
  return {
    enabled: Boolean(stored.enabled),
    mode: stored.mode === 'http' ? 'http' : 'mock',
    base_url: String(stored.base_url ?? '').trim().replace(/\/+$/, ''),
    partner_id: String(stored.partner_id ?? '').trim(),
    api_key: String(stored.api_key ?? '').trim(),
    callback_secret: String(stored.callback_secret ?? '').trim(),
  };
}

/** Lưu cấu hình cổng thẻ — quyết định tiền, chỉ quản trị tối cao. */
export function saveCardTopupSettings(
  input: Partial<CardTopupSettings>, actorId: number,
): CardTopupSettings {
  if (!isFullAdmin(actorId)) {
    throw new Error('Chỉ quản trị tối cao mới được cấu hình cổng thẻ cào.');
  }
  const current = getCardTopupSettings();
  const keepSecret = (next: string | undefined, prev: string) => {
    const value = (next ?? '').trim();
    return value && !value.includes('••••') ? value : prev;
  };
  const baseUrl = String(input.base_url ?? current.base_url).trim().replace(/\/+$/, '');
  if (baseUrl) {
    let parsed: URL | null = null;
    try { parsed = new URL(baseUrl); } catch { /* reported below */ }
    const loopback = parsed && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname);
    if (!parsed || (parsed.protocol !== 'https:' && !loopback)) {
      throw new Error('URL cổng thẻ phải là https:// (mã thẻ không được đi qua kênh không mã hoá).');
    }
  }
  const next: CardTopupSettings = {
    enabled: Boolean(input.enabled),
    mode: input.mode === 'http' ? 'http' : 'mock',
    base_url: baseUrl,
    partner_id: String(input.partner_id ?? current.partner_id).trim().slice(0, 128),
    api_key: keepSecret(input.api_key, current.api_key),
    callback_secret: keepSecret(input.callback_secret, current.callback_secret),
  };
  if (next.enabled && next.mode === 'http' && (!next.base_url || !next.partner_id || !next.api_key)) {
    throw new Error('Cổng thẻ HTTP cần đủ URL, partner ID và API key trước khi bật.');
  }
  // Callback secret là lớp xác thực duy nhất của callback tiền: bắt buộc
  // có (settings hoặc env) và đủ dài trước khi bật HTTP, thay vì bật xong
  // mới phát hiện mọi callback bị 401 (fail-closed) hoặc secret yếu dễ dò.
  const effectiveCallbackSecret = process.env.MICAHOST_CARD_CALLBACK_SECRET?.trim()
    || next.callback_secret;
  // B3: length alone is not strength — 'a'*16 passed before. A weak
  // env secret overriding strong settings also blocks enabling.
  const explicitSecret = (input.callback_secret ?? '').trim();
  if (explicitSecret && !explicitSecret.includes('••••')
    && !isStrongSecret(explicitSecret, 16)) {
    throw new Error('Cổng thẻ HTTP cần callback secret ít nhất 16 ký tự và không yếu/lặp (vd. aaaaaaaaaaaaaaaa bị từ chối).');
  }
  if (next.enabled && next.mode === 'http' && !isStrongSecret(effectiveCallbackSecret, 16)) {
    throw new Error('Cổng thẻ HTTP cần callback secret ít nhất 16 ký tự và không yếu/lặp (Admin hoặc env MICAHOST_CARD_CALLBACK_SECRET) trước khi bật.');
  }
  const db = database();
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(SETTINGS_KEY, JSON.stringify(encryptSettingSecrets(SETTINGS_KEY, { ...next }, SETTING_SECRET_FIELDS)), Date.now());
  return next;
}

export interface CardProviderConfig {
  kind: 'mock' | 'http';
  baseUrl: string;
  partnerId: string;
  apiKey: string;
  callbackSecret: string;
}

/**
 * Chọn provider: env thắng settings. HTTP cần đủ URL+partner+key.
 * Mock chỉ khi bật tường minh; production còn cần env MICAHOST_CARD_MOCK=1
 * (settings DB một mình không bật được mock ở production).
 */
export function resolveCardProviderConfig(
  env: Env = process.env,
  settings: CardTopupSettings = getCardTopupSettings(),
): CardProviderConfig | null {
  // Kill-switch sự cố: MICAHOST_CARD_ENABLED=0/false/no tắt mọi đường
  // (env URL/mock từng thắng cả settings.enabled=false trong Admin).
  if (['0', 'false', 'no'].includes((env.MICAHOST_CARD_ENABLED ?? '').trim().toLowerCase())) {
    return null;
  }
  const baseUrl = (env.MICAHOST_CARD_PROVIDER_URL?.trim() || settings.base_url).replace(/\/+$/, '');
  const partnerId = env.MICAHOST_CARD_PARTNER_ID?.trim() || settings.partner_id;
  const apiKey = env.MICAHOST_CARD_API_KEY?.trim() || settings.api_key;
  const callbackSecret = env.MICAHOST_CARD_CALLBACK_SECRET?.trim() || settings.callback_secret;
  const httpConfigured = Boolean(baseUrl && partnerId && apiKey);
  const envMock = ['1', 'true', 'yes'].includes((env.MICAHOST_CARD_MOCK ?? '').trim().toLowerCase());
  const settingsMock = settings.enabled && settings.mode === 'mock';
  const wantsHttp = settings.enabled && settings.mode === 'http'
    || Boolean(env.MICAHOST_CARD_PROVIDER_URL?.trim());

  if (wantsHttp) {
    if (!httpConfigured) return null;
    // L7: env URL gets the same https rule as the settings path — PINs
    // must never travel over plain http (loopback dev excepted), and
    // userinfo/query/fragment have no business in a provider base URL.
    let parsed: URL | null = null;
    try { parsed = new URL(baseUrl); } catch { /* unavailable below */ }
    const loopback = parsed && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname);
    if (!parsed || (parsed.protocol !== 'https:' && !loopback)
      || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    // B3: a present-but-weak callback secret (env overriding strong
    // settings, or a legacy weak DB value) disables the gateway
    // instead of authenticating callbacks with a guessable secret.
    // A missing secret stays poll-only, as before.
    if (callbackSecret && !isStrongSecret(callbackSecret, 16)) return null;
    return { kind: 'http', baseUrl, partnerId, apiKey, callbackSecret };
  }
  if (envMock || settingsMock) {
    if (isProductionEnv(env) && !envMock) return null;
    return { kind: 'mock', baseUrl: '', partnerId: '', apiKey: '', callbackSecret };
  }
  return null;
}

export function cardTopupAvailability(env: Env = process.env): {
  available: boolean; kind: 'mock' | 'http' | null; creditBps: number;
} {
  const config = resolveCardProviderConfig(env);
  return {
    available: config !== null,
    kind: config?.kind ?? null,
    creditBps: getPricingConfig().cardTopupCreditBps,
  };
}

/* ------------------------------------------------------------------ */
/* Provider adapter                                                    */
/* ------------------------------------------------------------------ */

export interface CardProviderResult {
  status: 'pending' | 'credited' | 'rejected' | 'wrong_amount';
  providerRef: string;
  actualDenominationVnd?: number;
  reason?: string;
}

export interface CardProvider {
  readonly kind: 'mock' | 'http';
  submit(input: {
    requestId: string; cardType: CardTypeId; serial: string; pin: string;
    denominationVnd: number;
  }): Promise<CardProviderResult>;
  check(input: { requestId: string; providerRef: string }): Promise<CardProviderResult>;
}

/**
 * Mock deterministic cho test/dev (không mạng, không tiền thật):
 * PIN kết thúc 0000 -> thẻ sai/đã dùng; kết thúc 9999 -> kẹt pending
 * (để test poll/admin queue); còn lại -> thành công đúng mệnh giá.
 */
export class MockCardProvider implements CardProvider {
  readonly kind = 'mock' as const;
  calls: string[] = [];
  failNext = new Map<string, Error>();
  /** requestId -> kết quả check() ép sẵn cho test poll. */
  checkResults = new Map<string, CardProviderResult>();

  private maybeFail(method: string) {
    this.calls.push(method);
    const err = this.failNext.get(method);
    if (err) { this.failNext.delete(method); throw err; }
  }
  async submit(input: Parameters<CardProvider['submit']>[0]): Promise<CardProviderResult> {
    this.maybeFail('submit');
    const providerRef = `mock-${input.requestId}`;
    if (input.pin.endsWith('0000')) {
      return { status: 'rejected', providerRef, reason: 'invalid_or_used' };
    }
    if (input.pin.endsWith('9999')) return { status: 'pending', providerRef };
    return { status: 'credited', providerRef, actualDenominationVnd: input.denominationVnd };
  }
  async check(input: Parameters<CardProvider['check']>[0]): Promise<CardProviderResult> {
    this.maybeFail('check');
    return this.checkResults.get(input.requestId)
      ?? { status: 'pending', providerRef: input.providerRef || `mock-${input.requestId}` };
  }
}

const md5 = (value: string) => createHash('md5').update(value).digest('hex');

/** Map status code "charging v2" phổ biến; đối chiếu lại theo cổng thật. */
export function mapChargingStatus(raw: unknown): CardProviderResult['status'] {
  // Chỉ số/chuỗi số mới là status code: Number(true) === 1 từng biến
  // payload ký đúng nhưng méo kiểu thành "credited".
  const code = typeof raw === 'number' ? raw
    : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim())
    : NaN;
  if (code === 1) return 'credited';
  if (code === 2) return 'wrong_amount';
  if (code === 3) return 'rejected';
  // L1: unknown/transient/non-numeric codes are NOT terminal. Mapping
  // them to rejected would make a later genuine success callback a
  // no-op; pending keeps poll/callback/admin rescue paths alive.
  return 'pending';
}

/** Amount cổng thẻ: chỉ số nguyên dương hoặc chuỗi chữ số thuần
 *  ("1e5"/true/object không được ép kiểu thành tiền). */
function parseCardAmount(raw: unknown): number | undefined {
  const value = typeof raw === 'number' ? raw
    : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim())
    : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (text.length > maxBytes) throw new Error('card provider response too large');
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('card provider response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class HttpCardProvider implements CardProvider {
  readonly kind = 'http' as const;
  constructor(
    private readonly config: CardProviderConfig,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async post(body: Record<string, string>): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.config.baseUrl}/chargingws/v2`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        // L7: a 307/308 would forward the PIN body to another origin.
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      // Không đưa chi tiết lỗi mạng (có thể chứa URL/key) ra ngoài/log.
      throw new Error('card provider unreachable');
    }
    if (!res.ok) throw new Error(`card provider http ${res.status}`);
    // L7: bounded response read (provider JSON is tiny).
    const text = await readBoundedText(res, 64 * 1024).catch(() => null);
    let data: Record<string, unknown> | null = null;
    try {
      data = text ? JSON.parse(text) as Record<string, unknown> : null;
    } catch {
      // Không để SyntaxError thô (có thể kèm đoạn body) lọt vào log.
      throw new Error('card provider bad response');
    }
    if (!data || typeof data !== 'object') throw new Error('card provider bad response');
    return data;
  }

  private toResult(data: Record<string, unknown>, fallbackRef: string): CardProviderResult {
    const status = mapChargingStatus(data.status);
    const actual = parseCardAmount(data.amount ?? data.value);
    const transId = data.trans_id ?? data.transaction_id;
    return {
      status,
      providerRef: (typeof transId === 'string' || typeof transId === 'number'
        ? String(transId) : fallbackRef).slice(0, 128),
      actualDenominationVnd: actual,
      reason: status === 'rejected' ? 'invalid_or_used' : undefined,
    };
  }

  async submit(input: Parameters<CardProvider['submit']>[0]): Promise<CardProviderResult> {
    const telco = CARD_TYPES.find((t) => t.id === input.cardType)?.telco ?? input.cardType.toUpperCase();
    const command = 'charging';
    const sign = md5(
      this.config.apiKey + input.pin + command + this.config.partnerId
      + input.requestId + input.serial + telco,
    );
    const data = await this.post({
      command,
      partner_id: this.config.partnerId,
      request_id: input.requestId,
      telco,
      amount: String(input.denominationVnd),
      serial: input.serial,
      code: input.pin,
      sign,
    });
    return this.toResult(data, input.requestId);
  }

  async check(input: Parameters<CardProvider['check']>[0]): Promise<CardProviderResult> {
    const command = 'check';
    const sign = md5(this.config.apiKey + command + this.config.partnerId + input.requestId);
    const data = await this.post({
      command,
      partner_id: this.config.partnerId,
      request_id: input.requestId,
      sign,
    });
    return this.toResult(data, input.providerRef || input.requestId);
  }
}

export function createCardProvider(
  env: Env = process.env,
  settings?: CardTopupSettings,
): CardProvider | null {
  const config = resolveCardProviderConfig(env, settings);
  if (!config) return null;
  return config.kind === 'mock' ? new MockCardProvider() : new HttpCardProvider(config);
}

/* ------------------------------------------------------------------ */
/* Hashing PIN/serial                                                  */
/* ------------------------------------------------------------------ */

const PEPPER_KEY = 'card_hash_pepper_v1';
const PEPPER_ENV_FINGERPRINT_KEY = 'card_hash_pepper_env_fingerprint_v1';
/**
 * M6 (bughunt11): duplicate-card hashes use a dedicated stable pepper
 * (env override or a DB-stored secret-box-encrypted value generated
 * once), NOT the session secret — rotating MICAHOST_SESSION_SECRET no
 * longer lets a used card be resubmitted as new.
 *
 * Money backlog đợt 21 (B4): pepper loss/change must fail closed, not
 * silently re-pepper (every used card would look new again):
 *  - DB pepper row missing while card_topups already has rows: throw,
 *    never auto-generate a replacement.
 *  - The env pepper in use is fingerprinted (sha256, marked used once
 *    a card is actually written under it). Changing/removing/shortening
 *    the env pepper after that throws an explicit error instead of
 *    deduping against the wrong hashes. Adding an env pepper for the
 *    first time stays allowed (DB-pepper hashes still match).
 */
function envCardPepper(env: Env): string {
  const fromEnv = (env.MICAHOST_CARD_HASH_PEPPER ?? '').trim();
  return fromEnv.length >= 32 ? fromEnv : '';
}

function cardTopupsHaveData(db: ReturnType<typeof database>): boolean {
  const table = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'card_topups'",
  ).get();
  if (!table) return false;
  return (db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM card_topups').get()?.n ?? 0) > 0;
}

interface EnvPepperFingerprint { fingerprint: string; used: boolean }

function readEnvPepperFingerprint(db: ReturnType<typeof database>): EnvPepperFingerprint | null {
  const row = db.query<{ value: string }, [string]>(
    'SELECT value FROM shop_settings WHERE key = ?').get(PEPPER_ENV_FINGERPRINT_KEY);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<EnvPepperFingerprint>;
    if (typeof parsed.fingerprint === 'string' && parsed.fingerprint) {
      return { fingerprint: parsed.fingerprint, used: Boolean(parsed.used) };
    }
  } catch { /* corrupt fingerprint row: fail closed below via mismatch */ }
  return { fingerprint: '', used: true };
}

function writeEnvPepperFingerprint(
  db: ReturnType<typeof database>, fingerprint: string, used: boolean,
): void {
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(PEPPER_ENV_FINGERPRINT_KEY, JSON.stringify({ fingerprint, used }), Date.now());
}

/** Validate/record the env pepper against its fingerprint. Returns
 *  the usable env pepper ('' when none configured and none required). */
function checkedEnvCardPepper(env: Env): string {
  const db = database();
  const pepper = envCardPepper(env);
  const stored = readEnvPepperFingerprint(db);
  if (stored?.used) {
    if (!pepper) {
      throw new Error('card hash pepper changed: MICAHOST_CARD_HASH_PEPPER was removed or shortened after cards were written with it; restore the original env pepper (duplicate-card protection would otherwise break)');
    }
    const fingerprint = createHash('sha256').update(pepper).digest('hex');
    if (fingerprint !== stored.fingerprint) {
      throw new Error('card hash pepper changed: MICAHOST_CARD_HASH_PEPPER differs from the pepper cards were written with; restore the original env pepper (duplicate-card protection would otherwise break)');
    }
    return pepper;
  }
  if (pepper) {
    // First use (or still unused): record/refresh the fingerprint.
    // `used` flips only when a card row is written under it (submit).
    const fingerprint = createHash('sha256').update(pepper).digest('hex');
    if (stored?.fingerprint !== fingerprint) {
      writeEnvPepperFingerprint(db, fingerprint, false);
    }
  }
  return pepper;
}

/** Mark the env pepper as load-bearing once a card is written. */
function markEnvPepperUsed(env: Env): void {
  const pepper = envCardPepper(env);
  if (!pepper) return;
  const db = database();
  const fingerprint = createHash('sha256').update(pepper).digest('hex');
  const stored = readEnvPepperFingerprint(db);
  if (stored?.used && stored.fingerprint === fingerprint) return;
  writeEnvPepperFingerprint(db, fingerprint, true);
}

function dbCardPepper(): string {
  const db = database();
  const read = (): { exists: boolean; pepper: string } => {
    const row = db.query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?').get(PEPPER_KEY);
    if (!row) return { exists: false, pepper: '' };
    try {
      const parsed = decryptSettingSecrets(PEPPER_KEY, JSON.parse(row.value) as Record<string, unknown>, ['pepper']);
      return { exists: true, pepper: typeof parsed.value.pepper === 'string' ? parsed.value.pepper : '' };
    } catch { return { exists: true, pepper: '' }; }
  };
  let { exists, pepper } = read();
  if (pepper.length < 32) {
    // Row pepper tồn tại nhưng không đọc được (xoay khóa thiếu khóa cũ/
    // hỏng dữ liệu): sinh pepper tạm không lưu sẽ làm hash đổi mỗi
    // restart và chống trùng thẻ vỡ. Fail-closed thay vì âm thầm.
    if (exists) throw new Error('card hash pepper unavailable');
    // B4: row mất mà đã có thẻ ghi bằng pepper cũ — sinh pepper mới
    // sẽ cho gửi lại mọi thẻ đã dùng. Fail-closed, không tự sinh.
    if (cardTopupsHaveData(db)) {
      throw new Error('card hash pepper unavailable: pepper row is missing but card_topups already has data; restore the pepper row instead of generating a new one');
    }
    const generated = randomBytes(32).toString('hex');
    db.query(`INSERT OR IGNORE INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)`)
      .run(PEPPER_KEY, JSON.stringify(encryptSettingSecrets(PEPPER_KEY, { pepper: generated }, ['pepper'])), Date.now());
    ({ pepper } = read());
    if (pepper.length < 32) throw new Error('card hash pepper unavailable');
  }
  return pepper;
}

/** Pre-fix hashes were peppered with the session secret; duplicate
 *  checks still match those rows. */
function legacyCardHash(kind: 'serial' | 'pin', cardType: string, value: string, env: Env): string {
  const secret = (env.MICAHOST_SESSION_SECRET ?? '').trim();
  const pepper = secret.length >= 32 ? secret : 'micahost-card-topup-dev-pepper';
  return createHmac('sha256', pepper).update(`card-topup:${kind}:${cardType}:${value}`).digest('hex');
}

function cardPepper(env: Env = process.env): string {
  return checkedEnvCardPepper(env) || dbCardPepper();
}

function hashWithPepper(pepper: string, kind: 'serial' | 'pin', cardType: string, value: string): string {
  return createHmac('sha256', pepper)
    .update(`card-topup:${kind}:${cardType}:${value}`)
    .digest('hex');
}

/** HMAC một chiều; plaintext PIN/serial không bao giờ chạm DB/log. */
export function hashCardSecret(kind: 'serial' | 'pin', cardType: string, value: string, env: Env = process.env): string {
  return hashWithPepper(cardPepper(env), kind, cardType, value);
}

/**
 * Mọi biến thể hash một thẻ có thể đã lưu: pepper hiện tại, pepper DB
 * (khi env pepper được thêm sau khi đã có dữ liệu — trước đây dedupe
 * mất tác dụng và thẻ đã dùng gửi lại được như thẻ mới) và legacy
 * session-secret. Duplicate check khớp bất kỳ cặp nào.
 */
function cardHashPairs(
  cardType: string, serial: string, pin: string, env: Env,
): { serialHash: string; pinHash: string }[] {
  const peppers = [...new Set([cardPepper(env), dbCardPepper()].filter(Boolean))];
  const pairs = peppers.map((pepper) => ({
    serialHash: hashWithPepper(pepper, 'serial', cardType, serial),
    pinHash: hashWithPepper(pepper, 'pin', cardType, pin),
  }));
  pairs.push({
    serialHash: legacyCardHash('serial', cardType, serial, env),
    pinHash: legacyCardHash('pin', cardType, pin, env),
  });
  return pairs;
}

const normalizeSecret = (value: string) => value.replace(/[\s-]/g, '').toUpperCase();

/* ------------------------------------------------------------------ */
/* Credit exactly-once                                                 */
/* ------------------------------------------------------------------ */

function creditWalletInTxn(
  db: ReturnType<typeof database>, row: CardTopupRow, creditVnd: number, now: number,
): number {
  db.query('UPDATE accounts SET balance = COALESCE(balance, 0) + ? WHERE id = ?')
    .run(creditVnd, row.account_id);
  const balanceAfter = db.query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
  ).get(row.account_id)?.balance ?? 0;
  db.query(`INSERT INTO wallet_transactions
    (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
    VALUES (?, ?, 'topup', ?, ?, 'card_topup', ?, ?, ?)`)
    .run(
      randomUUID(), row.account_id, creditVnd, balanceAfter, row.id,
      `Nạp thẻ cào ${CARD_TYPES.find((t) => t.id === row.card_type)?.label ?? row.card_type} ${new Intl.NumberFormat('vi-VN').format(row.denomination_vnd)} ₫ (ghi nhận ${row.credit_bps / 100}%)`,
      now,
    );
  return balanceAfter;
}

export interface ApplyResultOutcome {
  applied: boolean;
  status: CardTopupStatus;
  creditedVnd: number;
  balanceAfter?: number;
}

/**
 * Áp kết quả provider/callback/poll/admin lên một thẻ. Chỉ chuyển từ
 * pending/needs_review; trạng thái cuối (credited/rejected) là bất biến
 * nên replay/race không credit lần hai.
 */
export function applyCardProviderResult(
  topupId: string,
  result: CardProviderResult,
  opts: { creditVndOverride?: number; now?: number } = {},
): ApplyResultOutcome {
  const db = database();
  ensureCardTopupSchema(db);
  const now = opts.now ?? Date.now();
  const run = db.transaction((): ApplyResultOutcome => {
    const row = db.query<CardTopupRow, [string]>(
      'SELECT * FROM card_topups WHERE id = ?',
    ).get(topupId);
    if (!row) throw new Error('card topup not found');
    if (row.status === 'credited' || row.status === 'rejected') {
      return { applied: false, status: row.status, creditedVnd: row.credited_vnd ?? 0 };
    }
    const providerRef = (result.providerRef || row.provider_ref).slice(0, 128);
    if (result.status === 'pending') {
      db.query(`UPDATE card_topups SET provider_ref = ?, attempts = attempts + 1, updated_at = ?
        WHERE id = ? AND status IN ('pending', 'needs_review')`)
        .run(providerRef, now, topupId);
      return { applied: true, status: row.status, creditedVnd: 0 };
    }
    if (result.status === 'rejected') {
      // Thẻ đã vào needs_review nghĩa là có dấu hiệu đã bị gạch phía cổng
      // (sai mệnh giá/thiếu amount): một callback/poll rejected sau đó
      // không được đẩy thành terminal và biến mất khỏi hàng admin, vì
      // tiền có thể đã bị trừ. Giữ needs_review cho người duyệt quyết.
      if (row.status === 'needs_review') {
        db.query(`UPDATE card_topups
          SET provider_ref = ?, reject_reason = 'provider_rejected_after_review',
              attempts = attempts + 1, updated_at = ?
          WHERE id = ? AND status = 'needs_review'`)
          .run(providerRef, now, topupId);
        return { applied: true, status: 'needs_review', creditedVnd: 0 };
      }
      const changed = db.query(`UPDATE card_topups
        SET status = 'rejected', provider_ref = ?, reject_reason = ?, attempts = attempts + 1, updated_at = ?
        WHERE id = ? AND status IN ('pending', 'needs_review')`)
        .run(providerRef, (result.reason ?? 'invalid_or_used').slice(0, 120), now, topupId).changes;
      return { applied: changed === 1, status: 'rejected', creditedVnd: 0 };
    }
    // Sai mệnh giá: KHÔNG tự credit theo khai báo (cổng phạt/trừ khác
    // nhau) — đưa vào hàng admin duyệt với mệnh giá thực tế ghi kèm.
    if (result.status === 'wrong_amount'
      || (result.actualDenominationVnd !== undefined
        && result.actualDenominationVnd !== row.denomination_vnd
        && opts.creditVndOverride === undefined)
      // Mệnh giá thực tế đã ghi nhận trước đó khác mệnh giá khai báo:
      // callback sau báo amount khác, bằng khai báo, hay KHÔNG kèm
      // amount đều không được tự credit theo khai báo (thẻ 10k khai
      // 100k từng credit 82k qua callback credited thiếu amount).
      || (row.actual_denomination_vnd !== null
        && row.actual_denomination_vnd !== row.denomination_vnd
        && opts.creditVndOverride === undefined)
      // L1: success without an amount must not credit the declared
      // share blind — park in needs_review for a human / later poll.
      || (result.status === 'credited'
        && result.actualDenominationVnd === undefined
        && row.actual_denomination_vnd === null
        && opts.creditVndOverride === undefined)) {
      const reason = result.status === 'credited' && result.actualDenominationVnd === undefined
        && row.actual_denomination_vnd === null
        ? 'amount_missing' : 'wrong_amount';
      db.query(`UPDATE card_topups
        SET status = 'needs_review', provider_ref = ?,
            actual_denomination_vnd = COALESCE(actual_denomination_vnd, ?),
            reject_reason = ?, attempts = attempts + 1, updated_at = ?
        WHERE id = ? AND status IN ('pending', 'needs_review')`)
        .run(providerRef, result.actualDenominationVnd ?? null, reason, now, topupId);
      return { applied: true, status: 'needs_review', creditedVnd: 0 };
    }
    const creditVnd = opts.creditVndOverride ?? row.credit_vnd;
    if (!Number.isSafeInteger(creditVnd) || creditVnd <= 0 || creditVnd > row.denomination_vnd) {
      throw new Error('invalid card credit amount');
    }
    const changed = db.query(`UPDATE card_topups
      SET status = 'credited', provider_ref = ?, credited_vnd = ?,
          actual_denomination_vnd = COALESCE(actual_denomination_vnd, ?),
          attempts = attempts + 1, updated_at = ?
      WHERE id = ? AND status IN ('pending', 'needs_review')`)
      .run(providerRef, creditVnd, result.actualDenominationVnd ?? null, now, topupId).changes;
    if (changed !== 1) {
      const fresh = db.query<CardTopupRow, [string]>('SELECT * FROM card_topups WHERE id = ?').get(topupId);
      return { applied: false, status: fresh?.status ?? row.status, creditedVnd: fresh?.credited_vnd ?? 0 };
    }
    const balanceAfter = creditWalletInTxn(db, row, creditVnd, now);
    return { applied: true, status: 'credited', creditedVnd: creditVnd, balanceAfter };
  });
  return run.immediate();
}

/* ------------------------------------------------------------------ */
/* Submit                                                              */
/* ------------------------------------------------------------------ */

export interface SubmitCardTopupInput {
  cardType: string;
  denominationVnd: number;
  serial: string;
  pin: string;
}

export interface SubmitCardTopupOutcome {
  id: string;
  status: CardTopupStatus;
  denominationVnd: number;
  creditBps: number;
  creditVnd: number;
  creditedVnd: number;
  rejectReason: string;
}

export async function submitCardTopup(
  accountId: number,
  input: SubmitCardTopupInput,
  opts: {
    idempotencyKey?: string | null;
    ip?: string;
    provider?: CardProvider | null;
    env?: Env;
    now?: number;
  } = {},
): Promise<SubmitCardTopupOutcome> {
  // M9 pattern: POST tiền bắt buộc idempotency key.
  const idempotencyKey = requireIdempotencyKey({ idempotency_key: opts.idempotencyKey ?? undefined });
  const env = opts.env ?? process.env;
  const provider = opts.provider !== undefined ? opts.provider : createCardProvider(env);
  if (!provider) throw new Error('card topup unavailable');

  const cardType = CARD_TYPES.find((t) => t.id === String(input.cardType).toLowerCase());
  if (!cardType) throw new Error('invalid card type');
  const denominationVnd = Number(input.denominationVnd);
  if (!(CARD_DENOMINATIONS_VND as readonly number[]).includes(denominationVnd)) {
    throw new Error('invalid card denomination');
  }
  const serial = normalizeSecret(String(input.serial ?? ''));
  const pin = normalizeSecret(String(input.pin ?? ''));
  if (!/^[A-Z0-9]{6,24}$/.test(serial) || !/^[A-Z0-9]{6,24}$/.test(pin)) {
    throw new Error('invalid card serial or pin');
  }
  const now = opts.now ?? Date.now();
  const serialHash = hashCardSecret('serial', cardType.id, serial, env);
  const pinHash = hashCardSecret('pin', cardType.id, pin, env);

  const fingerprint = idempotencyFingerprint({
    cardType: cardType.id, denominationVnd, serialHash, pinHash,
  });

  const outcome = await runIdempotent(
    { accountId, action: 'card-topup-submit', key: idempotencyKey, fingerprint, now },
    async () => {
      if (!limiter.allow(`card:account:${accountId}`, CARD_SUBMIT_LIMIT_PER_ACCOUNT, CARD_SUBMIT_WINDOW_MS, now)) {
        throw new Error('card topup rate limited');
      }
      if (opts.ip && !limiter.allow(`card:ip:${opts.ip}`, CARD_SUBMIT_LIMIT_PER_IP, CARD_SUBMIT_WINDOW_MS, now)) {
        throw new Error('card topup rate limited');
      }
      const db = database();
      ensureCardTopupSchema(db);
      const cfg = getPricingConfig();
      const creditBps = cfg.cardTopupCreditBps;
      const creditVnd = Math.floor((denominationVnd * creditBps) / 10_000);
      const id = randomUUID();

      const create = db.transaction(() => {
        const dayCount = db.query<{ cnt: number }, [number, number]>(
          'SELECT COUNT(*) AS cnt FROM card_topups WHERE account_id = ? AND created_at > ?',
        ).get(accountId, now - 86_400_000)?.cnt ?? 0;
        if (dayCount >= CARD_SUBMIT_MAX_PER_DAY) throw new Error('card topup daily cap');
        const rejectedRecent = db.query<{ cnt: number }, [number, number]>(
          `SELECT COUNT(*) AS cnt FROM card_topups
           WHERE account_id = ? AND status = 'rejected' AND updated_at > ?`,
        ).get(accountId, now - 3_600_000)?.cnt ?? 0;
        if (rejectedRecent >= CARD_REJECTED_MAX_PER_HOUR) throw new Error('card topup rate limited');
        // Cùng một thẻ (serial+PIN) đã từng gửi ở bất kỳ tài khoản/trạng
        // thái nào thì không gửi lại cổng: thẻ đã bị gạch phía cổng, và
        // admin vẫn có thể duyệt tay bản ghi cũ (chống double-credit).
        const pairs = cardHashPairs(cardType.id, serial, pin, env);
        const serialHashes = [...new Set(pairs.map((pair) => pair.serialHash))];
        const serialStats = db.query<{ total: number; rejected: number }, (string | number)[]>(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
           FROM card_topups
           WHERE serial_hash IN (${serialHashes.map(() => '?').join(',')})
             AND created_at > ?`,
        ).get(...serialHashes, now - 86_400_000);
        if ((serialStats?.total ?? 0) >= CARD_SERIAL_SUBMIT_MAX_PER_DAY
          || (serialStats?.rejected ?? 0) >= CARD_SERIAL_REJECTED_MAX_PER_DAY) {
          throw new Error('card topup rate limited');
        }
        const duplicate = db.query<{ id: string; status: string }, string[]>(
          `SELECT id, status FROM card_topups
           WHERE ${pairs.map(() => '(serial_hash = ? AND pin_hash = ?)').join(' OR ')}
           LIMIT 1`,
        ).get(...pairs.flatMap((pair) => [pair.serialHash, pair.pinHash]));
        if (duplicate) throw new Error('card already submitted');
        db.query(`INSERT INTO card_topups
          (id, account_id, provider, card_type, denomination_vnd, credit_bps, credit_vnd,
           serial_hash, serial_last4, pin_hash, pin_last4, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
          .run(
            id, accountId, provider.kind, cardType.id, denominationVnd, creditBps, creditVnd,
            serialHash, serial.slice(-4), pinHash, pin.slice(-4), now, now,
          );
        // B4: this row's hashes are peppered by the env pepper (when
        // set) — from now on changing/removing it must fail closed.
        markEnvPepperUsed(env);
      });
      create.immediate();

      let result: CardProviderResult;
      try {
        result = await provider.submit({
          requestId: id, cardType: cardType.id, serial, pin, denominationVnd,
        });
      } catch {
        // Cổng không phản hồi: thẻ có thể đã bị gạch phía cổng nên giữ
        // pending cho poll/callback/admin đối soát, không báo thất bại.
        db.query('UPDATE card_topups SET attempts = attempts + 1, updated_at = ? WHERE id = ?')
          .run(Date.now(), id);
        return {
          id, status: 'pending' as const, denominationVnd, creditBps, creditVnd,
          creditedVnd: 0, rejectReason: '',
        };
      }
      const applied = applyCardProviderResult(id, result);
      const row = getCardTopup(id);
      return {
        id,
        status: applied.status,
        denominationVnd,
        creditBps,
        creditVnd,
        creditedVnd: applied.creditedVnd,
        rejectReason: row?.reject_reason ?? '',
      };
    },
  );
  // Replay idempotency trả outcome cũ; làm tươi trạng thái thật (callback
  // có thể đã credit sau lần gửi đầu).
  const fresh = getCardTopup(outcome.id);
  if (fresh) {
    return {
      ...outcome,
      status: fresh.status,
      creditedVnd: fresh.credited_vnd ?? outcome.creditedVnd,
      rejectReason: fresh.reject_reason,
    };
  }
  return outcome;
}

export function getCardTopup(id: string): CardTopupRow | null {
  const db = database();
  ensureCardTopupSchema(db);
  return db.query<CardTopupRow, [string]>('SELECT * FROM card_topups WHERE id = ?').get(id) ?? null;
}

export function listAccountCardTopups(accountId: number, limit = 20): CardTopupRow[] {
  const db = database();
  ensureCardTopupSchema(db);
  const safeLimit = clampLimit(limit, 20, 100);
  return db.query<CardTopupRow, [number, number]>(
    'SELECT * FROM card_topups WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
  ).all(accountId, safeLimit);
}

/* ------------------------------------------------------------------ */
/* Callback + poll reconcile                                           */
/* ------------------------------------------------------------------ */

export function verifyCardCallbackSignature(
  rawBody: string,
  signatureHeader: string | null,
  env: Env = process.env,
  settings: CardTopupSettings = getCardTopupSettings(),
): boolean {
  /* Kill-switch: MICAHOST_CARD_ENABLED=0 / disabled / unconfigured
     provider (resolveCardProviderConfig() === null) must not accept
     callbacks, even correctly signed ones. Weak secret from any
     source also fails closed. */
  const config = resolveCardProviderConfig(env, settings);
  if (!config) return false;
  const secret = config.callbackSecret;
  if (secret && !isStrongSecret(secret, 16)) return false;
  if (!secret) {
    // Fail closed trừ khi dev/test tường minh hoặc mock bật tường minh:
    // "không phải production" (thiếu NODE_ENV, chạy tay sau proxy) từng
    // cho mọi callback không chữ ký qua và mint số dư cho thẻ pending.
    const norm = (v: string | undefined) => (v ?? '').trim().toLowerCase();
    const explicitDev = ['development', 'dev', 'test'].includes(norm(env.NODE_ENV))
      || ['development', 'dev', 'test'].includes(norm(env.MICAHOST_ENV));
    return !isProductionEnv(env) && (explicitDev || envFlagOn(env, 'MICAHOST_CARD_MOCK'));
  }
  if (!signatureHeader) return false;
  const provided = signatureHeader.trim().toLowerCase().replace(/^sha256=/, '');
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

export interface CardCallbackPayload {
  request_id?: string;
  status?: number | string;
  amount?: number | string;
  trans_id?: string;
  transaction_id?: string;
}

/** Callback cổng thẻ: replay-safe nhờ applyCardProviderResult. */
export function processCardCallback(
  payload: CardCallbackPayload,
  env: Env = process.env,
  settings: CardTopupSettings = getCardTopupSettings(),
): {
  ok: boolean; status: number; applied?: boolean; topupStatus?: CardTopupStatus; reason?: string;
  reconciliationHoldId?: string | null;
} {
  if (!resolveCardProviderConfig(env, settings)) {
    // 503 (not ack-drop): provider can retry after re-enable; nothing
    // is credited or queued while the kill-switch is on.
    return { ok: false, status: 503, reason: 'card provider disabled' };
  }
  // Cổng có thể echo request_id viết hoa: chuẩn hoá trước khi tra DB,
  // nếu không callback đúng chữ ký vẫn 404 và không bao giờ credit.
  const rawRequestId = String(payload.request_id ?? '').trim();
  const requestId = rawRequestId.toLowerCase();
  const actualDenominationVnd = parseCardAmount(payload.amount);
  const transRaw = payload.trans_id ?? payload.transaction_id;
  const transId = typeof transRaw === 'string' || typeof transRaw === 'number'
    ? String(transRaw).slice(0, 128) : '';
  const mappedEarly = mapChargingStatus(payload.status);
  /* Money backlog đợt 21 (B2): a signed credited/wrong_amount callback
     whose amount is missing/corrupt or whose request_id is malformed
     is still a card charged somewhere — it must land in the admin
     queue (placeholder amount 1, safe payload with amount:null,
     hashed external id for malformed ids), not vanish as 400/404.
     Replay dedupes on the external id (one pending hold). */
  const holdUnknown = (externalId: string, safeRequestId: string | null) => (
    mappedEarly === 'credited' || mappedEarly === 'wrong_amount'
      ? recordPaymentReconciliationHold({
        provider: 'card', externalId,
        amount: actualDenominationVnd ?? 1, invoiceNumbers: [],
        reason: 'card_unknown_request',
        payload: JSON.stringify({
          request_id: safeRequestId, status: payload.status ?? null,
          amount: actualDenominationVnd ?? null,
          trans_id: transId,
        }),
      })
      : null
  );
  if (!/^[0-9a-f-]{36}$/.test(requestId)) {
    const fingerprint = createHash('sha256').update(rawRequestId).digest('hex').slice(0, 40);
    const holdId = holdUnknown(`card-unknown:hash:${fingerprint}`, null);
    return { ok: false, status: 400, reason: 'invalid request_id', reconciliationHoldId: holdId };
  }
  const row = getCardTopup(requestId);
  if (!row) {
    /* Hunt75: a signed callback for a request we have no record of can
       mean a card was charged against a lost row. Queue it for admin
       (safe fields only — never store a raw card callback, it may
       carry serial/PIN) and keep the 404 so the provider retries. */
    const holdId = holdUnknown(`card-unknown:${requestId}`, requestId);
    return { ok: false, status: 404, reason: 'unknown request_id', reconciliationHoldId: holdId };
  }
  const mapped = mapChargingStatus(payload.status);
  const outcome = applyCardProviderResult(requestId, {
    status: mapped,
    providerRef: transId || row.provider_ref,
    actualDenominationVnd,
    reason: 'invalid_or_used',
  });
  /* Hunt75: terminal states are immutable, so a contradicting late
     callback used to vanish: credited-then-rejected is a provider
     clawback after wallet credit; rejected-then-credited is a card
     charged with no wallet credit. Queue both for manual handling —
     no automatic wallet deduction (policy decision, comp42).
     Re-read the row AFTER apply: a poll/admin credit landing between
     the first read and apply must not hide the contradiction. */
  const fresh = getCardTopup(requestId) ?? row;
  const contradiction = !outcome.applied
    && fresh.status === 'credited' && (mapped === 'rejected' || mapped === 'wrong_amount')
    ? 'card_credited_then_rejected'
    : !outcome.applied
      && fresh.status === 'rejected' && (mapped === 'credited' || mapped === 'wrong_amount')
      ? 'card_rejected_then_credited'
      : null;
  if (contradiction) {
    const holdId = recordPaymentReconciliationHold({
      provider: 'card',
      externalId: `card:${fresh.id}:${contradiction}`,
      amount: Math.max(1, fresh.credited_vnd ?? actualDenominationVnd ?? fresh.denomination_vnd),
      invoiceNumbers: [],
      reason: contradiction,
      payload: JSON.stringify({
        request_id: requestId, status: payload.status ?? null,
        amount: actualDenominationVnd ?? fresh.denomination_vnd,
        trans_id: transId,
        account_id: fresh.account_id, credited_vnd: fresh.credited_vnd ?? 0,
      }),
    });
    return { ok: true, status: 200, applied: outcome.applied, topupStatus: outcome.status, reconciliationHoldId: holdId };
  }
  return { ok: true, status: 200, applied: outcome.applied, topupStatus: outcome.status };
}

/** Poll một thẻ pending qua provider (khách bấm kiểm tra / admin / cron). */
export const CARD_CHECK_LIMIT_PER_CARD = 6;
export const CARD_CHECK_LIMIT_PER_ACCOUNT = 20;
export const CARD_CHECK_WINDOW_MS = 10 * 60_000;

export async function reconcileCardTopup(
  topupId: string,
  opts: { provider?: CardProvider | null; env?: Env; bypassRateLimit?: boolean; now?: number } = {},
): Promise<ApplyResultOutcome> {
  const row = getCardTopup(topupId);
  if (!row) throw new Error('card topup not found');
  if (row.status === 'credited' || row.status === 'rejected') {
    return { applied: false, status: row.status, creditedVnd: row.credited_vnd ?? 0 };
  }
  // L2: customer "check" clicks must not spam the provider. Scheduler /
  // admin bulk polls bypass (they are already bounded by batch size).
  if (!opts.bypassRateLimit) {
    const now = opts.now ?? Date.now();
    if (!limiter.allow(`card-check:card:${row.id}`, CARD_CHECK_LIMIT_PER_CARD, CARD_CHECK_WINDOW_MS, now)
      || !limiter.allow(`card-check:account:${row.account_id}`, CARD_CHECK_LIMIT_PER_ACCOUNT, CARD_CHECK_WINDOW_MS, now)) {
      throw new Error('card check rate limited');
    }
  }
  const provider = opts.provider !== undefined ? opts.provider : createCardProvider(opts.env ?? process.env);
  if (!provider) throw new Error('card topup unavailable');
  // Thẻ gắn với provider lúc gửi: đổi cấu hình (mock<->http) lúc còn
  // pending thì poll cổng mới có thể rejected terminal thẻ cổng cũ đã
  // gạch. Lệch kind -> đưa admin duyệt thay vì poll nhầm cổng.
  if (row.provider && provider.kind !== row.provider) {
    const db = database();
    db.query(`UPDATE card_topups
      SET status = 'needs_review', reject_reason = 'provider_changed', updated_at = ?
      WHERE id = ? AND status IN ('pending', 'needs_review')`)
      .run(Date.now(), row.id);
    throw new Error('card provider changed');
  }
  const result = await provider.check({ requestId: row.id, providerRef: row.provider_ref });
  return applyCardProviderResult(row.id, result);
}

export async function reconcilePendingCardTopups(
  limit = 50,
  opts: { provider?: CardProvider | null; env?: Env } = {},
): Promise<{ checked: number; credited: number; rejected: number }> {
  const db = database();
  ensureCardTopupSchema(db);
  // Escalation: pending/amount_missing quá 72h chuyển hàng admin với
  // lý do riêng và ngừng auto-poll (provider chết/check pending mãi
  // từng treo thẻ vô hạn, chỉ chờ admin tự thấy).
  db.query(`UPDATE card_topups
    SET status = 'needs_review', reject_reason = 'pending_timeout', updated_at = ?
    WHERE (status = 'pending'
      OR (status = 'needs_review' AND reject_reason = 'amount_missing'))
      AND created_at < ?`)
    .run(Date.now(), Date.now() - CARD_PENDING_MAX_AGE_MS);
  // M6 (bughunt11): fair polling — least-recently-touched first (a
  // throwing card bumps attempts/updated_at and goes to the back of
  // the queue instead of starving newer cards forever), needs_review
  // amount-missing cards are polled too, bounded concurrency so a slow
  // provider cannot stretch one tick to ~1000s.
  const rows = db.query<{ id: string }, [number]>(
    `SELECT id FROM card_topups
     WHERE status = 'pending' OR (status = 'needs_review' AND reject_reason = 'amount_missing')
     ORDER BY updated_at ASC, created_at ASC, rowid ASC LIMIT ?`,
  ).all(clampLimit(limit, 50, 200));
  let credited = 0;
  let rejected = 0;
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const row = rows[cursor++];
      if (!row) return;
      try {
        const outcome = await reconcileCardTopup(row.id, { ...opts, bypassRateLimit: true });
        if (outcome.applied && outcome.status === 'credited') credited += 1;
        if (outcome.applied && outcome.status === 'rejected') rejected += 1;
      } catch {
        db.query('UPDATE card_topups SET attempts = attempts + 1, updated_at = ? WHERE id = ?')
          .run(Date.now(), row.id);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, rows.length) }, () => worker()));
  return { checked: rows.length, credited, rejected };
}

let cardPollSchedulerStarted = false;
/** L2: pending cards are auto-polled so a missed callback (or a
 *  provider that never calls back) cannot strand a paid card until a
 *  human notices. No-op while no provider is configured. */
export function startCardTopupScheduler(intervalMs = 5 * 60_000): void {
  if (cardPollSchedulerStarted) return;
  cardPollSchedulerStarted = true;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    recordHeartbeat('card-topup-poll', intervalMs);
    const started = performance.now();
    try {
      if (createCardProvider()) await reconcilePendingCardTopups(50);
      recordSchedulerRun('card-topup-poll', 'ok', (performance.now() - started) / 1000);
    } catch (error) {
      recordHeartbeatError('card-topup-poll', intervalMs);
      recordSchedulerRun('card-topup-poll', 'error', (performance.now() - started) / 1000);
      console.error('card topup poll scheduler failed:', error instanceof Error ? error.message : error);
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(() => void tick(), intervalMs).unref?.();
}

/* ------------------------------------------------------------------ */
/* Admin queue + manual resolve                                        */
/* ------------------------------------------------------------------ */

export interface AdminCardTopupRow extends CardTopupRow {
  account_email: string;
}

export function listAdminCardTopups(
  status: CardTopupStatus | 'open' | 'all' = 'open',
  limit = 100,
): AdminCardTopupRow[] {
  const db = database();
  ensureCardTopupSchema(db);
  const safeLimit = clampLimit(limit, 100, 200);
  const where = status === 'all' ? '' : status === 'open'
    ? `WHERE c.status IN ('pending', 'needs_review')`
    : 'WHERE c.status = ?';
  const params = status === 'all' || status === 'open' ? [safeLimit] : [status, safeLimit];
  // M6: open queue is oldest-first so older cards cannot be hidden
  // behind newer ones; history views stay newest-first.
  const order = status === 'open' ? 'c.created_at ASC, c.rowid ASC' : 'c.created_at DESC, c.rowid DESC';
  return db.query<AdminCardTopupRow, (string | number)[]>(
    `SELECT c.*, a.email AS account_email FROM card_topups c
     JOIN accounts a ON a.id = c.account_id ${where}
     ORDER BY ${order} LIMIT ?`,
  ).all(...params);
}

/**
 * M6 (bughunt5): what an admin credit defaults to / is capped at.
 * - Actual denomination known: default AND cap are
 *   floor(actual × credit_bps) — never the declared snapshot, so a
 *   10k card declared as 500k cannot one-click credit 410k.
 * - Needs-review/rejected with actual unknown: no default at all; the
 *   admin must type an explicit amount (capped at declared face).
 * - Plain pending (no wrong-amount signal): snapshot default stands.
 */
export function adminCardCreditBasis(row: Pick<CardTopupRow,
  'status' | 'denomination_vnd' | 'credit_bps' | 'credit_vnd' | 'actual_denomination_vnd'>,
): { defaultVnd: number | null; capVnd: number; requiresExplicit: boolean } {
  if (row.actual_denomination_vnd !== null && row.actual_denomination_vnd > 0) {
    const actualCredit = Math.floor((row.actual_denomination_vnd * row.credit_bps) / 10_000);
    return { defaultVnd: actualCredit, capVnd: actualCredit, requiresExplicit: false };
  }
  if (row.status !== 'pending') {
    return { defaultVnd: null, capVnd: row.denomination_vnd, requiresExplicit: true };
  }
  return { defaultVnd: row.credit_vnd, capVnd: row.denomination_vnd, requiresExplicit: false };
}

/**
 * Admin duyệt tay thẻ pending/needs_review/rejected-sai-mệnh-giá:
 * credit theo adminCardCreditBasis (M6) hoặc reject. Chỉ quản trị tối
 * cao (quyết định tiền, như cấu hình giá); ghi audit trong cùng
 * transaction với cộng ví.
 */
export function resolveCardTopupByAdmin(input: {
  topupId: string;
  adminId: number;
  action: 'credit' | 'reject';
  note?: string;
  creditVndOverride?: number;
}): { status: CardTopupStatus; creditedVnd: number } {
  if (!isFullAdmin(input.adminId)) {
    throw new Error('Chỉ quản trị tối cao mới được duyệt thẻ cào thủ công.');
  }
  const note = String(input.note ?? '').trim().slice(0, 200);
  if (note.length < 3 || /[<>]/.test(note)) {
    throw new Error('Vui lòng nhập lý do duyệt thẻ (ít nhất 3 ký tự).');
  }
  const db = database();
  ensureCardTopupSchema(db);
  const now = Date.now();
  const run = db.transaction(() => {
    const row = db.query<CardTopupRow & { account_email: string }, [string]>(
      `SELECT c.*, a.email AS account_email FROM card_topups c
       JOIN accounts a ON a.id = c.account_id WHERE c.id = ?`,
    ).get(input.topupId);
    if (!row) throw new Error('Không tìm thấy thẻ cào.');
    if (row.status === 'credited') throw new Error('Thẻ đã được ghi nhận vào ví trước đó.');
    if (row.status === 'rejected' && input.action === 'reject') {
      throw new Error('Thẻ đã bị từ chối trước đó.');
    }
    const admin = db.query<{ email: string }, [number]>(
      'SELECT email FROM accounts WHERE id = ?',
    ).get(input.adminId);
    let creditedVnd = 0;
    if (input.action === 'credit') {
      const basis = adminCardCreditBasis(row);
      if (basis.requiresExplicit && input.creditVndOverride === undefined) {
        throw new Error('Thẻ sai mệnh giá/chưa rõ mệnh giá thực tế: hãy nhập số tiền ghi nhận cụ thể (không mặc định theo mệnh giá khai báo).');
      }
      creditedVnd = input.creditVndOverride ?? basis.defaultVnd ?? 0;
      if (!Number.isSafeInteger(creditedVnd) || creditedVnd <= 0 || creditedVnd > basis.capVnd) {
        throw new Error(row.actual_denomination_vnd
          ? 'Số tiền ghi nhận không hợp lệ (tối đa bằng tỷ lệ ghi nhận của mệnh giá thực tế).'
          : 'Số tiền ghi nhận không hợp lệ (tối đa bằng mệnh giá khai báo).');
      }
      const changed = db.query(`UPDATE card_topups
        SET status = 'credited', credited_vnd = ?, resolved_by = ?, resolved_at = ?,
            resolve_note = ?, updated_at = ?
        WHERE id = ? AND status IN ('pending', 'needs_review', 'rejected')`)
        .run(creditedVnd, input.adminId, now, note, now, row.id).changes;
      if (changed !== 1) throw new Error('Trạng thái thẻ vừa thay đổi, hãy tải lại.');
      creditWalletInTxn(db, row, creditedVnd, now);
    } else {
      const changed = db.query(`UPDATE card_topups
        SET status = 'rejected', reject_reason = 'admin_rejected', resolved_by = ?,
            resolved_at = ?, resolve_note = ?, updated_at = ?
        WHERE id = ? AND status IN ('pending', 'needs_review')`)
        .run(input.adminId, now, note, now, row.id).changes;
      if (changed !== 1) throw new Error('Trạng thái thẻ vừa thay đổi, hãy tải lại.');
    }
    db.query(`INSERT INTO admin_audit_logs
      (actor_id, actor_email, action, target_type, target_id, detail, created_at)
      VALUES (?, ?, ?, 'card_topup', ?, ?, ?)`)
      .run(
        input.adminId, admin?.email ?? 'system',
        input.action === 'credit' ? 'Duyệt ghi nhận thẻ cào' : 'Từ chối thẻ cào',
        row.id,
        `${row.account_email} · ${row.card_type} ${row.denomination_vnd} ₫ · serial …${row.serial_last4}`
        + (input.action === 'credit' ? ` · ghi nhận ${creditedVnd} ₫` : '')
        + ` · ${note}`,
        now,
      );
    return {
      status: (input.action === 'credit' ? 'credited' : 'rejected') as CardTopupStatus,
      creditedVnd,
    };
  });
  return run.immediate();
}

/**
 * Bulk ghi nhận thẻ rõ mệnh giá (admin "Cần xử lý"): đi qua đúng
 * resolveCardTopupByAdmin từng thẻ — full-admin, audit, cap và thẻ
 * sai/chưa rõ mệnh giá (requiresExplicit) vẫn lỗi riêng lẻ để duyệt
 * tay với số tiền cụ thể, không chặn các thẻ còn lại. Tối đa 50 thẻ.
 */
export function resolveCardTopupsBulkByAdmin(input: {
  topupIds: string[];
  adminId: number;
  note?: string;
}): {
  credited: number; failed: number; creditedVnd: number;
  /** Already credited (double-submit; harmless, not needs-review). */
  alreadyCredited: number;
  /** Submitted beyond the 50 cap and not attempted (L1). */
  truncated: number;
  total: number;
} {
  const allIds = [...new Set(input.topupIds.filter(Boolean))];
  const ids = allIds.slice(0, 50);
  let credited = 0;
  let failed = 0;
  let alreadyCredited = 0;
  let creditedVnd = 0;
  for (const topupId of ids) {
    try {
      // M6 verified intent: bulk credit is the full-admin manual
      // reconciliation path (audited, note required) and may credit
      // plain pending cards at snapshot amount; wrong-amount cards
      // (needs_review) are refused by resolveCardTopupByAdmin itself.
      const resolved = resolveCardTopupByAdmin({
        topupId, adminId: input.adminId, action: 'credit', note: input.note,
      });
      credited += 1;
      creditedVnd += resolved.creditedVnd;
    } catch (error) {
      if (error instanceof Error && /đã được ghi nhận/.test(error.message)) {
        alreadyCredited += 1;
      } else {
        failed += 1;
      }
    }
  }
  return {
    credited, failed, creditedVnd, alreadyCredited,
    truncated: allIds.length - ids.length, total: allIds.length,
  };
}
