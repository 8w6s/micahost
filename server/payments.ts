import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import QRCode from 'qrcode';
import { database } from './accounts';
import { isConfiguredCoinUsdRate, isConfiguredFxRate } from './payment-rates';
import { recordPaymentReconciliationHold, resolvePaymentReconciliationHoldByExternal } from './payment-reconciliation';
import { isProductionEnv } from './env-validation';
import { isSepayPaymentReady } from './payment-readiness';
import { createLogger } from './logger';

const log = createLogger({ component: 'payments' });
import { decryptSettingSecrets, encryptSettingSecrets } from './secret-box';
import {
  createPaymentQr,
  demoProductId,
  findAdminInvoicesByNumberPrefix,
  findAdminInvoicesByNumbers,
  getAdminInvoiceById,
  getPaymentSettings,
  listInvoicePaymentAttempts,
  listPaymentBanks,
  paymentMemo,
  settleInvoiceAutomatically,
  settleInvoiceCoveredByGatewayPartials,
  type InvoiceRow,
} from './shop';

export const SUPPORTED_FIATS = ['VND', 'USD', 'EUR', 'JPY', 'GBP', 'SGD', 'AUD', 'CAD'] as const;
export type FiatCode = (typeof SUPPORTED_FIATS)[number];

export const PAYPAL_CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'CAD', 'SGD'] as const;
export type PaypalCurrency = (typeof PAYPAL_CURRENCIES)[number];

export const DEFAULT_FX_RATES: Record<FiatCode, number> = {
  VND: 1,
  USD: 0,
  EUR: 0,
  JPY: 0,
  GBP: 0,
  SGD: 0,
  AUD: 0,
  CAD: 0,
};

export interface CryptoCoinMeta {
  id: string;
  symbol: string;
  network: string;
  label: string;
  decimals: number;
  uriScheme?: string;
}

export const CRYPTO_COINS: CryptoCoinMeta[] = [
  { id: 'usdt-trc20', symbol: 'USDT', network: 'TRC20 (Tron)', label: 'USDT · TRC20', decimals: 2 },
  { id: 'usdt-bep20', symbol: 'USDT', network: 'BEP20 (BNB Chain)', label: 'USDT · BEP20', decimals: 2 },
  { id: 'usdt-erc20', symbol: 'USDT', network: 'ERC20 (Ethereum)', label: 'USDT · ERC20', decimals: 2 },
  { id: 'usdt-sol', symbol: 'USDT', network: 'SPL (Solana)', label: 'USDT · Solana', decimals: 2 },
  { id: 'usdt-ton', symbol: 'USDT', network: 'Jetton (TON)', label: 'USDT · TON', decimals: 2 },
  { id: 'usdc-erc20', symbol: 'USDC', network: 'ERC20 (Ethereum)', label: 'USDC · ERC20', decimals: 2 },
  { id: 'usdc-sol', symbol: 'USDC', network: 'SPL (Solana)', label: 'USDC · Solana', decimals: 2 },
  { id: 'btc', symbol: 'BTC', network: 'Bitcoin', label: 'Bitcoin (BTC)', decimals: 6, uriScheme: 'bitcoin' },
  { id: 'eth', symbol: 'ETH', network: 'Ethereum', label: 'Ethereum (ETH)', decimals: 5, uriScheme: 'ethereum' },
  { id: 'sol', symbol: 'SOL', network: 'Solana', label: 'Solana (SOL)', decimals: 4, uriScheme: 'solana' },
  { id: 'ton', symbol: 'TON', network: 'The Open Network', label: 'Toncoin (TON)', decimals: 3 },
  { id: 'ltc', symbol: 'LTC', network: 'Litecoin', label: 'Litecoin (LTC)', decimals: 4, uriScheme: 'litecoin' },
  { id: 'trx', symbol: 'TRX', network: 'Tron', label: 'Tron (TRX)', decimals: 2 },
  { id: 'bnb', symbol: 'BNB', network: 'BNB Smart Chain', label: 'BNB (BSC)', decimals: 4 },
];

export const DEFAULT_COIN_USD_RATES: Record<string, number> = {
  USDT: 0,
  USDC: 0,
  BTC: 0,
  ETH: 0,
  SOL: 0,
  TON: 0,
  LTC: 0,
  TRX: 0,
  BNB: 0,
};

export interface SepaySettings {
  enabled: boolean;
  bank_code: string;
  bank_name: string;
  account_number: string;
  account_name: string;
  webhook_token: string;
  memo_prefix: string;
}

export interface CryptoWalletEntry {
  coinId: string;
  enabled: boolean;
  address: string;
  memoTag: string;
}

export interface CryptoSettings {
  enabled: boolean;
  mode: 'direct' | 'nowpayments' | 'both';
  default_fiat: FiatCode;
  markup_percent: number;
  nowpayments_api_key: string;
  nowpayments_ipn_secret: string;
  coin_usd_rates: Record<string, number>;
  wallets: CryptoWalletEntry[];
}

export interface PaypalSettings {
  enabled: boolean;
  mode: 'sandbox' | 'live';
  client_id: string;
  client_secret: string;
  webhook_id: string;
  currency: PaypalCurrency;
  fee_percent: number;
}

// M11: secret fields inside settings JSON are encrypted at rest.
const SETTING_SECRET_FIELDS: Record<string, string[]> = {
  sepay_settings: ['webhook_token'],
  crypto_settings: ['nowpayments_api_key', 'nowpayments_ipn_secret'],
  paypal_settings: ['client_secret'],
  paypal_settings_previous: ['client_secret'],
};

/* Round11: a present-but-corrupt settings row (bad JSON, non-object
 * JSON, undecryptable secret) is NOT "not configured". Returning null
 * made every getter fall through to env fallback, resurrecting a
 * gateway the admin had disabled/cleared in the panel (SePay enabled
 * from env token, PayPal live creds from env, ...). The sentinel
 * carries enabled=false + null (cleared) credentials so getters and
 * keep-secret saves fail closed until an admin saves fresh settings
 * or deletes the row (the intentional revert-to-env path). */
const CORRUPT_SETTING_MARKER = '__micahostCorruptSetting';
function corruptSetting(key: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    [CORRUPT_SETTING_MARKER]: true,
    enabled: false,
    mode: 'sandbox',
    client_id: null,
    webhook_id: null,
  };
  for (const field of SETTING_SECRET_FIELDS[key] ?? []) out[field] = null;
  return out;
}
function isCorruptSetting(value: unknown): boolean {
  return Boolean(value && typeof value === 'object'
    && (value as Record<string, unknown>)[CORRUPT_SETTING_MARKER] === true);
}

function readSetting<T>(key: string): T | null {
  const row = database().query<{ value: string }, [string]>('SELECT value FROM shop_settings WHERE key = ?').get(key);
  if (!row?.value) return null;
  try {
    const parsed = JSON.parse(row.value) as T;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('settings row is not a JSON object');
    }
    const fields = SETTING_SECRET_FIELDS[key];
    if (!fields) return parsed;
    const { value, hadPlaintextSecret } = decryptSettingSecrets(
      key, parsed as Record<string, unknown>, fields,
    );
    // Lazy-migrate legacy plaintext secrets to ciphertext on first read.
    if (hadPlaintextSecret) {
      try { writeSetting(key, value); } catch { /* read still succeeds */ }
    }
    return value as T;
  } catch (error) {
    // S13: corrupt JSON / undecryptable secret must not silently look
    // like "not configured" (env fallback would resurrect old config).
    log.error('payment.settings-read-failed', { key, err: error });
    return corruptSetting(key) as T;
  }
}

function writeSetting(key: string, value: unknown) {
  const now = Date.now();
  const fields = SETTING_SECRET_FIELDS[key];
  const stored = fields && value && typeof value === 'object'
    ? encryptSettingSecrets(key, value as Record<string, unknown>, fields)
    : value;
  database()
    .query('INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(key, JSON.stringify(stored), now);
}

export function maskSecret(value: string) {
  // Fixed mask: revealing first/last 4 chars shrinks brute-force space and
  // lets staff match a secret against leaks elsewhere (admin M1).
  return value.trim() ? '••••••••' : '';
}

/* Cleared-credential sentinel: an admin clearing a gateway credential
   stores JSON null, which must never fall back to the env value (env
   resurrection). Legacy blank/missing stored values still fall back to
   env (documented env-only deployment). `blankStoredWins` preserves
   PayPal webhook_id's historical `??` semantics (stored '' = cleared). */
function credentialWithEnvFallback(
  stored: unknown, envValue: string | undefined, blankStoredWins = false,
): string {
  if (stored === null) return '';
  if (typeof stored === 'string' && (stored.trim() || blankStoredWins)) return stored.trim();
  return (envValue ?? '').trim();
}

/* Resolve what to persist for a credential field: undefined input keeps
   the stored state exactly (including the null cleared sentinel and
   env-only blank/missing, without copying an env secret into the DB);
   blank input is an explicit clear (null sentinel); the mask keeps the
   stored state; anything else is the new value. */
function resolveSavedCredential(
  incoming: string | null | undefined, stored: unknown,
): string | null | undefined {
  if (incoming === undefined) return stored as string | null | undefined;
  if (incoming === null) return null;
  const trimmed = incoming.trim();
  if (!trimmed) return null;
  if (trimmed.includes('••••')) return stored as string | null | undefined;
  return trimmed;
}

function sha256Equal(a: string, b: string) {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

export function getFxRates(): Record<FiatCode, number> {
  const stored = readSetting<Partial<Record<FiatCode, number>>>('fx_rates');
  const rates: Record<FiatCode, number> = { ...DEFAULT_FX_RATES };
  if (isCorruptSetting(stored)) {
    for (const code of SUPPORTED_FIATS) if (code !== 'VND') rates[code] = 0;
    return rates;
  }
  if (stored) {
    for (const code of SUPPORTED_FIATS) {
      if (code === 'VND') continue;
      const raw = stored[code];
      if (raw === 0 || isConfiguredFxRate(code, raw)) rates[code] = Number(raw);
    }
  }
  return rates;
}

export function saveFxRates(input: Partial<Record<FiatCode, number>>) {
  const next = getFxRates();
  for (const code of SUPPORTED_FIATS) {
    if (code === 'VND' || input[code] === undefined) continue;
    const raw = input[code];
    if (raw !== 0 && !isConfiguredFxRate(code, raw)) {
      throw new Error(`invalid rate for ${code}`);
    }
    const val = Number(raw);
    if (!Number.isFinite(val) || val < 0 || val > 10_000_000) {
      throw new Error(`invalid rate for ${code}`);
    }
    next[code] = Math.round(val * 100) / 100;
  }
  writeSetting('fx_rates', next);
}

/* Hunt67: ceil with a float-noise epsilon. 27,500 VND at 25,000/USD is
   exactly $1.10, but raw*100 lands at 110.00000000000001 and plain ceil
   charged $1.11 — quote and charge agreed, both over the disclosed
   rate math. Epsilon is far below one minor unit of real money. */
export function ceilMinor(value: number): number {
  // Round7: epsilon must scale with magnitude — float spacing at
  // 1e7 minor units is ~1.9e-9, past the old fixed 1e-9, so exact
  // boundaries at large amounts still ceiled one unit high. The
  // relative term stays far below one minor unit of real money.
  return Math.ceil(value - Math.max(1e-9, Math.abs(value) * 1e-12));
}

/** Round7: coin amounts are provider-supplied floats; a dust
 *  pay_amount with a huge actually_paid made the excess ratio
 *  overflow to Infinity, recordPaymentReconciliationHold rejected
 *  the non-safe-integer amount, and the customer's overpaid excess
 *  vanished from the admin queue. Cap the recorded hold at a
 *  reviewable ceiling — the raw payload rides along for the admin. */
export const CRYPTO_OVERPAY_HOLD_CAP_VND = 1_000_000_000_000;
export function cryptoOverpayExcessVnd(
  quoteAmountVnd: number, actuallyPaid: number, payAmount: number,
): number {
  if (!Number.isFinite(quoteAmountVnd) || quoteAmountVnd <= 0
    || !Number.isFinite(actuallyPaid) || actuallyPaid <= 0
    || !Number.isFinite(payAmount) || payAmount <= 0
    || actuallyPaid <= payAmount) return 0;
  const excess = Math.floor(quoteAmountVnd * (actuallyPaid / payAmount - 1));
  if (!Number.isFinite(excess) || excess > CRYPTO_OVERPAY_HOLD_CAP_VND) {
    return CRYPTO_OVERPAY_HOLD_CAP_VND;
  }
  return Math.max(0, excess);
}

export function convertVndToFiat(amountVnd: number, fiat: FiatCode): number | null {
  if (!Number.isFinite(amountVnd) || amountVnd < 0) return null;
  if (fiat === 'VND') return amountVnd === 0 ? 0 : Math.max(1, ceilMinor(amountVnd));
  const unitVnd = getFxRates()[fiat];
  if (!Number.isFinite(unitVnd) || unitVnd <= 0) return null;
  const raw = amountVnd / unitVnd;
  if (fiat === 'JPY') return Math.max(1, ceilMinor(raw));
  return Math.max(0.01, ceilMinor(raw * 100) / 100);
}

export function formatFiat(amount: number, fiat: FiatCode, lang: 'vi' | 'en' = 'vi'): string {
  // Hunt67: VND quote on an EN invoice grouped with VI dots (89.000 ₫
  // reads as eighty-nine point zero); follow the interface language.
  const locale = fiat === 'VND' ? (lang === 'en' ? 'en-GB' : 'vi-VN') : 'en-GB';
  const decimals = fiat === 'VND' || fiat === 'JPY' ? 0 : 2;
  const formatted = new Intl.NumberFormat(locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(amount);
  return fiat === 'VND' ? `${formatted} ₫` : `${formatted} ${fiat}`;
}

export function getSepaySettings(): SepaySettings {
  const stored = readSetting<Partial<SepaySettings>>('sepay_settings');
  if (isCorruptSetting(stored)) {
    return {
      enabled: false, bank_code: '', bank_name: '', account_number: '',
      account_name: '', webhook_token: '', memo_prefix: 'MH',
    };
  }
  const bank = getPaymentSettings();
  const banks = listPaymentBanks();
  /* Env-only SePay is the documented production path (docs/production-
     deploy.md §5), so empty DB strings must not shadow env values:
     getPaymentSettings() defaults missing bank fields to '', and a
     saved-but-blank sepay_settings row does the same. First non-empty
     wins: stored settings, then manual bank settings, then env. */
  const firstSet = (...values: Array<string | null | undefined>) =>
    values.find((v) => typeof v === 'string' && v.trim())?.trim() ?? '';
  /* S2: blank legacy fields still fall back to env (documented
     env-only deployment, launch rehearsal), but an explicitly
     cleared token is stored as null and must never resurrect the
     env token. Likewise a chosen bank_code pins account/name to
     the stored block instead of mixing bank A with account B. */
  const tokenCleared = stored !== null && stored.webhook_token === null;
  const storedBankChosen = Boolean(firstSet(stored?.bank_code));
  const preferredCode = firstSet(stored?.bank_code, process.env.SEPAY_BANK_CODE).toUpperCase();
  const sepayBank = banks.find(
    (item) => item.code.toUpperCase() === preferredCode,
  ) ?? (storedBankChosen ? undefined : banks.find((item) => item.bin === bank.bank_bin));
  const webhookToken = tokenCleared
    ? ''
    : firstSet(stored?.webhook_token, process.env.SEPAY_WEBHOOK_TOKEN);
  const accountNumber = storedBankChosen
    ? firstSet(stored?.account_number)
    : firstSet(stored?.account_number, bank.account_number, process.env.SEPAY_ACCOUNT_NUMBER);
  const accountName = storedBankChosen
    ? firstSet(stored?.account_name)
    : firstSet(stored?.account_name, bank.account_name, process.env.SEPAY_ACCOUNT_NAME);
  const defaultPrefix = sepayBank?.code.toUpperCase() === 'ICB' ? 'SEVQR' : 'MH';
  return {
    // S1: token is sole webhook auth; weak token from any source disables.
    enabled: (stored?.enabled !== undefined ? Boolean(stored.enabled) : Boolean(webhookToken && accountNumber)) && webhookToken.length >= 32,
    bank_code: sepayBank?.code ?? '',
    bank_name: sepayBank?.name ?? '',
    account_number: accountNumber,
    account_name: accountName,
    webhook_token: webhookToken,
    memo_prefix: (stored?.memo_prefix ?? process.env.SEPAY_MEMO_PREFIX ?? defaultPrefix).trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || defaultPrefix,
  };
}

export function saveSepaySettings(
  input: Partial<SepaySettings> & { keepExistingToken?: boolean },
): { resnapshottedUnpaidInvoices: number } {
  const storedRaw = readSetting<Record<string, unknown>>('sepay_settings');
  const bankCode = (input.bank_code ?? '').trim().toUpperCase().slice(0, 24);
  const accountNumber = (input.account_number ?? '').replace(/[\s-]/g, '');
  const accountName = (input.account_name ?? '').trim().replace(/\s+/g, ' ');
  const memoPrefix = (input.memo_prefix ?? 'MH').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'MH';
  const tokenInput = (input.webhook_token ?? '').trim();
  /* Blank + keepExistingToken=false is the admin clear path; blank/mask
     with keep preserves the stored state exactly — including a prior
     null clear, which must not degrade to '' and resurrect the env
     token on the next ordinary save. */
  const savedToken: string | null | undefined = tokenInput && !tokenInput.includes('••••')
    ? tokenInput
    : input.keepExistingToken === false && !tokenInput.includes('••••')
      ? null
      : storedRaw?.webhook_token as string | null | undefined;
  const webhookToken = credentialWithEnvFallback(savedToken, process.env.SEPAY_WEBHOOK_TOKEN);
  if (input.enabled) {
    if (!listPaymentBanks().some((bank) => bank.code.toUpperCase() === bankCode) || !/^\d{6,24}$/.test(accountNumber) || accountName.length < 2) {
      throw new Error('invalid sepay settings');
    }
  }
  if (webhookToken && webhookToken.length < 32) throw new Error('invalid sepay token');
  // S3: enabling without a token the admin actually knows (typed or
  // kept) leaves QR payments arriving while every webhook 401s.
  if (input.enabled && webhookToken.length < 32) throw new Error('invalid sepay token');
  writeSetting('sepay_settings', {
    enabled: Boolean(input.enabled),
    bank_code: bankCode,
    account_number: accountNumber,
    account_name: accountName,
    webhook_token: savedToken,
    memo_prefix: memoPrefix,
  });
  /* Account rotation: unpaid invoices issued under the old SePay
     account carry its snapshot, so their QRs (customer + session) and
     webhook account match would keep pointing at the old account after
     the admin rotates. When the saved config is enabled+ready,
     re-snapshot every still-unpaid, non-demo invoice whose SePay
     snapshot differs to the new account. Bounded to invoices that had
     a SePay snapshot (manual-bank invoices are untouched); a transfer
     already sent to the old account then lands in the reconciliation
     queue as account_mismatch instead of vanishing. Idempotent: a
     save with no rotation changes 0 rows. */
  let resnapshottedUnpaidInvoices = 0;
  const next = getSepaySettings();
  if (next.enabled && isSepayPaymentReady(next)) {
    resnapshottedUnpaidInvoices = database().query(`
      UPDATE invoice_payment_details SET
        sepay_snapshot_version = 1, sepay_enabled = 1,
        sepay_bank_code = ?, sepay_bank_name = ?,
        sepay_account_number = ?, sepay_account_name = ?,
        sepay_memo_prefix = ?
      WHERE sepay_snapshot_version = 1 AND sepay_enabled = 1
        AND (sepay_bank_code IS NOT ? OR sepay_bank_name IS NOT ?
          OR sepay_account_number IS NOT ? OR sepay_account_name IS NOT ?
          OR sepay_memo_prefix IS NOT ?)
        AND invoice_id IN (
          SELECT i.id FROM invoices i JOIN orders o ON o.id = i.order_id
          WHERE i.status = 'unpaid' AND o.product_id <> ?
            AND o.product_name NOT LIKE 'DEMO %'
        )`).run(
      next.bank_code, next.bank_name, next.account_number, next.account_name,
      next.memo_prefix,
      next.bank_code, next.bank_name, next.account_number, next.account_name,
      next.memo_prefix, demoProductId,
    ).changes;
  }
  return { resnapshottedUnpaidInvoices };
}

export function sepayPaymentCode(invoiceNumber: string, prefix = 'MH'): string {
  const clean = invoiceNumber.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return clean.startsWith(prefix) ? clean : `${prefix}${clean}`.slice(0, 25);
}

export function verifySepayAuthorization(authHeader: string | null): boolean {
  const config = getSepaySettings();
  if (!config.enabled || config.webhook_token.length < 32 || !authHeader) return false;
  const trimmed = authHeader.trim();
  const match = /^(?:Apikey|Bearer)\s+(.+)$/i.exec(trimmed);
  const provided = match ? match[1].trim() : trimmed;
  if (!provided) return false;
  return sha256Equal(provided, config.webhook_token);
}

export interface SepayWebhookPayload {
  id?: number | string;
  gateway?: string;
  transactionDate?: string;
  accountNumber?: string;
  subAccount?: string | null;
  code?: string | null;
  content?: string | null;
  transferType?: string;
  transferAmount?: number | string;
  referenceCode?: string | null;
  description?: string | null;
}

function normalizeMatchText(value: string) {
  return value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/* S5: stable external id. Empty id falls back to prefixed referenceCode;
   dedupe checks every form a retry may present (id, ref:, legacy raw ref)
   so a retry changing shape cannot credit twice. */
export function sepayExternalIds(payload: SepayWebhookPayload): string[] {
  const id = (typeof payload.id === 'number' && Number.isSafeInteger(payload.id))
    || typeof payload.id === 'string' ? String(payload.id).trim() : '';
  const ref = typeof payload.referenceCode === 'string' ? payload.referenceCode.trim() : '';
  const ids: string[] = [];
  if (id) ids.push(id);
  if (ref) { ids.push(`ref:${ref}`); if (!id) ids.push(ref); }
  return [...new Set(ids)];
}
export function sepayExternalId(payload: SepayWebhookPayload): string {
  return sepayExternalIds(payload)[0] ?? '';
}

export function processSepayWebhook(payload: SepayWebhookPayload) {
  const config = getSepaySettings();
  /* S6: duplicate check first — a redelivery of settled money in a
     degraded shape (missing transferType) must not spawn a fresh
     reconciliation hold an admin could credit a second time. */
  const incomingExternalIds = sepayExternalIds(payload);
  if (incomingExternalIds.length) {
    try {
      const seen = incomingExternalIds.some((candidate) =>
        database().query<{ id: string }, [string]>(
          "SELECT id FROM gateway_payment_ledger WHERE provider = 'sepay' AND external_id = ?",
        ).get(candidate)
        || database().query<{ id: string }, [string]>(
          "SELECT id FROM payment_gateway_transactions WHERE provider = 'sepay' AND external_id = ?",
        ).get(candidate)
        // Money that parked in the reconciliation queue and was
        // resolved by an admin (credited by hand) must not requeue
        // as a fresh pending hold on gateway redelivery.
        || database().query<{ id: string }, [string]>(
          `SELECT id FROM payment_reconciliation_holds
           WHERE provider = 'sepay' AND external_id = ? AND status = 'resolved'`,
        ).get(candidate));
      if (seen) return { ok: true, status: 200, ignored: 'duplicate' };
    } catch { /* ledger table not created yet */ }
  }
  /* Thiếu hướng giao dịch không thể xem là tiền đã về. */
  const transferType = String(payload.transferType ?? '').trim().toLowerCase();
  if (transferType === 'out') {
    return { ok: true, status: 200, ignored: 'outgoing_transfer' };
  }
  /* S7: only a safe positive integer amount is money we can book.
     "100.000" must not become 100 VND; huge/decimal/boolean amounts
     go to the reconciliation queue instead of ack-vanishing. */
  const rawAmount = payload.transferAmount;
  const amount = typeof rawAmount === 'number' && Number.isSafeInteger(rawAmount)
    ? rawAmount
    : typeof rawAmount === 'string' && /^\d+$/.test(rawAmount.trim())
      && Number.isSafeInteger(Number(rawAmount.trim()))
      ? Number(rawAmount.trim())
      : 0;
  if (amount <= 0) {
    if (transferType === 'in' && rawAmount !== undefined && rawAmount !== null && rawAmount !== '') {
      const externalId = sepayExternalId(payload)
        || `sepay-unmatched:${createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 40)}`;
      const holdId = recordPaymentReconciliationHold({
        provider: 'sepay', externalId, amount: 1, invoiceNumbers: [],
        reason: 'invalid_amount', payload: JSON.stringify(payload),
      });
      return { ok: true, status: 200, ignored: 'invalid_amount', reconciliationHoldId: holdId };
    }
    return { ok: true, status: 200, ignored: 'invalid_amount' };
  }
  if (transferType !== 'in') {
    // Bughunt34: money with a missing/unknown direction was acked and
    // dropped. It cannot settle, but it must not vanish silently —
    // park it in the reconciliation queue like a wrong-note transfer.
    const externalId = sepayExternalId(payload)
      || `sepay-unmatched:${createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 40)}`;
    const holdId = recordPaymentReconciliationHold({
      provider: 'sepay',
      externalId,
      amount,
      invoiceNumbers: [],
      reason: 'unknown_transfer_type',
      payload: JSON.stringify(payload),
    });
    return { ok: true, status: 200, ignored: 'unknown_transfer_type', reconciliationHoldId: holdId };
  }
  const incomingAcc = String(payload.accountNumber ?? '').replace(/\D/g, '');
  const candidateText = normalizeMatchText(
    [payload.code ?? '', payload.content ?? '', payload.description ?? ''].join(' '),
  );
  // H3: mọi khoản tiền vào không settle được đều vào hàng đối soát admin,
  // không biến mất im lặng. External id: id/reference của SePay, thiếu thì
  // hash toàn bộ payload (retry cùng payload dedupe, khoản khác nhau khác hash).
  const holdUnmatched = (reason: string, invoiceNumbers: string[] = []) => {
    const externalId = sepayExternalId(payload)
      || `sepay-unmatched:${createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 40)}`;
    return recordPaymentReconciliationHold({
      provider: 'sepay',
      externalId,
      amount,
      invoiceNumbers,
      reason,
      payload: JSON.stringify(payload),
    });
  };
  if (!candidateText) {
    const holdId = holdUnmatched('empty_content');
    return { ok: true, status: 200, ignored: 'empty_content', reconciliationHoldId: holdId };
  }

  // Match unpaid first, then any other invoice: money sent to a cancelled or
  // already-paid invoice must reach settleInvoiceAutomatically so it is
  // credited to the customer's wallet instead of vanishing.
  // L7: extract invoice numbers from the memo and query only those rows.
  // H3: hoá đơn nâng cấp UPG-... cũng phải khớp được memo VietQR.
  // Suffix is 10 hex for order invoices, 6 for renewal/upgrade.
  // Try both exact lengths instead of a greedy 6-10 that swallows a
  // bank reference code stuck to the memo.
  const numbers = [...new Set([
    ...[...candidateText.matchAll(/MICA(\d{8})([0-9A-F]{10})/g)]
      .map((match) => `MICA-${match[1]}-${match[2]}`),
    ...[...candidateText.matchAll(/MICA(\d{8})([0-9A-F]{6})/g)]
      .map((match) => `MICA-${match[1]}-${match[2]}`),
    ...[...candidateText.matchAll(/UPG(\d{8})([0-9A-F]{10})/g)]
      .map((match) => `UPG-${match[1]}-${match[2]}`),
    ...[...candidateText.matchAll(/UPG(\d{8})([0-9A-F]{6})/g)]
      .map((match) => `UPG-${match[1]}-${match[2]}`),
  ])];
  // A long memo prefix (SEVQR) truncates the 10-hex suffix at the
  // 25-char VietQR purpose limit, so the memo carries only a prefix
  // of the invoice number. Resolve it when unambiguous; the token
  // check below still requires the exact truncated payment code.
  const partialPrefixes = [...new Set([
    ...[...candidateText.matchAll(/(MICA|UPG)(\d{8})([0-9A-F]{5,9})/g)]
      .map((match) => `${match[1]}-${match[2]}-${match[3]}`),
  ])];
  const prefixCandidates = partialPrefixes
    .flatMap((prefix) => findAdminInvoicesByNumberPrefix(prefix));
  const candidates = [...new Map(
    [...findAdminInvoicesByNumbers(numbers), ...prefixCandidates]
      .map((inv) => [inv.id, inv]),
  ).values()]
    .filter((inv) => !inv.is_demo)
    .sort((a, b) => Number(b.status === 'unpaid') - Number(a.status === 'unpaid'));
  const matches = candidates.filter((inv) => {
    const hasSnapshot = inv.payment_sepay_snapshot_version === 1 && inv.payment_sepay_enabled === 1;
    const enabled = hasSnapshot || config.enabled;
    if (!enabled) return false;
    const expectedAcc = (hasSnapshot ? inv.payment_sepay_account_number ?? '' : config.account_number).replace(/\D/g, '');
    // S4: unknown receiving account must never settle on memo alone.
    if (!expectedAcc || expectedAcc !== incomingAcc) return false;
    const prefix = hasSnapshot ? inv.payment_sepay_memo_prefix || 'MH' : config.memo_prefix;
    const tokens = [
      normalizeMatchText(inv.number),
      normalizeMatchText(paymentMemo(inv.number)),
      normalizeMatchText(sepayPaymentCode(inv.number, prefix)),
    ];
    return tokens.some((token) => token.length >= 6 && candidateText.includes(token));
  });
  if (!matches.length) {
    const missingExpected = candidates.some((inv) => {
      const hasSnapshot = inv.payment_sepay_snapshot_version === 1 && inv.payment_sepay_enabled === 1;
      const expected = (hasSnapshot ? inv.payment_sepay_account_number ?? '' : config.account_number).replace(/\D/g, '');
      return !expected;
    });
    const reason = missingExpected ? 'missing_expected_account'
      : candidates.length ? 'account_mismatch' : 'invoice_not_found';
    const holdId = holdUnmatched(reason, numbers);
    return { ok: true, status: 200, ignored: reason, reconciliationHoldId: holdId };
  }
  /* A memo naming two invoices must not settle the first with the full
     amount (overpay to one wallet, second invoice unpaid). Hold it for
     manual reconciliation instead. */
  const distinctInvoices = [...new Map(matches.map((inv) => [inv.id, inv])).values()];
  if (distinctInvoices.length > 1) {
    // L7: durable admin-queue hold, idempotent per gateway transaction.
    // L2: external id gồm hash payload — hai khoản cùng số tiền/cùng memo
    // nhưng khác giao dịch không còn đè nhau.
    const holdId = holdUnmatched(
      'multiple_invoices',
      distinctInvoices.map((inv) => inv.number),
    );
    log.warn('sepay.multiple_invoices_hold', {
      invoiceCount: distinctInvoices.length,
      invoiceNumbers: distinctInvoices.map((inv) => inv.number),
    });
    return {
      ok: true,
      status: 200,
      ignored: 'multiple_invoices',
      invoiceNumbers: distinctInvoices.map((inv) => inv.number),
      reconciliationHoldId: holdId,
    };
  }
  const matched = distinctInvoices[0];

  const externalId = sepayExternalId(payload);
  if (!externalId) {
    const holdId = holdUnmatched('missing_tx_id', [matched.number]);
    return { ok: true, status: 200, ignored: 'missing_tx_id', reconciliationHoldId: holdId };
  }

  const outcome = settleInvoiceAutomatically({
    invoiceId: matched.id,
    provider: 'sepay',
    externalId,
    reference: `SEPAY-${payload.referenceCode || externalId}`,
    amountVnd: amount,
    currency: 'VND',
    amountDisplay: formatFiat(amount, 'VND'),
    metadata: {
      gateway: payload.gateway ?? '',
      accountNumber: payload.accountNumber ?? '',
      transactionDate: payload.transactionDate ?? '',
      code: payload.code ?? '',
    },
    rawPayload: JSON.stringify(payload),
    externalIdAliases: incomingExternalIds,
  });

  if (outcome.settled || outcome.reason === 'duplicate' || outcome.reason === 'underpaid'
    || outcome.reason === 'credited_to_wallet' || outcome.reason === 'guest_refund_hold'
    || outcome.reason === 'transition_failed_credited') {
    // Money is booked: close any earlier hold for this transaction so
    // the admin queue cannot credit it again.
    for (const candidate of incomingExternalIds) {
      resolvePaymentReconciliationHoldByExternal('sepay', candidate, 'SePay webhook settled');
    }
    return { ok: true, status: 200, ...outcome, invoiceId: matched.id };
  }
  // S11: any other outcome is received money not yet booked — hold it.
  const holdId = holdUnmatched(
    outcome.reason === 'legacy_demo' ? 'legacy_demo_invoice' : `sepay_unsettled_${outcome.reason ?? 'unknown'}`,
    [matched.number],
  );
  return { ok: true, status: 200, ...outcome, invoiceId: matched.id, reconciliationHoldId: holdId };
}

export function getCryptoSettings(): CryptoSettings {
  const stored = readSetting<Partial<CryptoSettings>>('crypto_settings');
  const rates: Record<string, number> = { ...DEFAULT_COIN_USD_RATES };
  if (stored?.coin_usd_rates) {
    for (const [symbol, raw] of Object.entries(stored.coin_usd_rates)) {
      if (raw === 0 || isConfiguredCoinUsdRate(symbol, raw)) rates[symbol] = Number(raw);
    }
  }
  const storedWallets = new Map((stored?.wallets ?? []).map((w) => [w.coinId, w]));
  const wallets: CryptoWalletEntry[] = CRYPTO_COINS.map((coin) => {
    const existing = storedWallets.get(coin.id);
    return {
      coinId: coin.id,
      enabled: Boolean(existing?.enabled && existing?.address),
      address: (existing?.address ?? '').trim(),
      memoTag: (existing?.memoTag ?? '').trim(),
    };
  });
  const fiat = SUPPORTED_FIATS.includes(stored?.default_fiat as FiatCode)
    ? (stored!.default_fiat as FiatCode)
    : 'USD';
  return {
    enabled: Boolean(stored?.enabled),
    mode: stored?.mode === 'nowpayments' || stored?.mode === 'both' ? stored.mode : 'direct',
    default_fiat: fiat,
    markup_percent: Math.min(20, Math.max(0, Number(stored?.markup_percent ?? 0) || 0)),
    nowpayments_api_key: credentialWithEnvFallback(stored?.nowpayments_api_key, process.env.NOWPAYMENTS_API_KEY),
    nowpayments_ipn_secret: credentialWithEnvFallback(stored?.nowpayments_ipn_secret, process.env.NOWPAYMENTS_IPN_SECRET),
    coin_usd_rates: rates,
    wallets,
  };
}

export function saveCryptoSettings(input: Partial<CryptoSettings>) {
  const current = getCryptoSettings();
  const mode = input.mode === 'nowpayments' || input.mode === 'both' || input.mode === 'direct'
    ? input.mode : current.mode;
  const defaultFiat = SUPPORTED_FIATS.includes(input.default_fiat as FiatCode)
    ? (input.default_fiat as FiatCode)
    : current.default_fiat;
  const markup = Number(input.markup_percent ?? current.markup_percent);
  if (!Number.isFinite(markup) || markup < 0 || markup > 20) throw new Error('invalid markup');

  const storedRaw = readSetting<Record<string, unknown>>('crypto_settings');
  const apiKey = resolveSavedCredential(input.nowpayments_api_key, storedRaw?.nowpayments_api_key);
  const ipnSecret = resolveSavedCredential(input.nowpayments_ipn_secret, storedRaw?.nowpayments_ipn_secret);

  const nextRates = { ...current.coin_usd_rates };
  if (input.coin_usd_rates) {
    for (const [sym, raw] of Object.entries(input.coin_usd_rates)) {
      if (raw !== 0 && !isConfiguredCoinUsdRate(sym, raw)) throw new Error(`invalid coin rate ${sym}`);
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw new Error(`invalid coin rate ${sym}`);
      nextRates[sym] = n;
    }
  }

  const incomingWallets = new Map((input.wallets ?? []).map((w) => [w.coinId, w]));
  const nextWallets: CryptoWalletEntry[] = CRYPTO_COINS.map((coin) => {
    const patch = incomingWallets.get(coin.id) ?? current.wallets.find((w) => w.coinId === coin.id);
    const addr = (patch?.address ?? '').trim().slice(0, 140);
    const memoTag = (patch?.memoTag ?? '').trim().slice(0, 80);
    if (/[<>\r\n]/.test(addr) || /[<>\r\n]/.test(memoTag)) throw new Error('invalid wallet address');
    return {
      coinId: coin.id,
      enabled: Boolean(patch?.enabled && addr.length >= 12),
      address: addr,
      memoTag,
    };
  });

  writeSetting('crypto_settings', {
    enabled: input.enabled === undefined ? current.enabled : Boolean(input.enabled),
    mode,
    default_fiat: defaultFiat,
    markup_percent: Math.round(markup * 100) / 100,
    nowpayments_api_key: apiKey,
    nowpayments_ipn_secret: ipnSecret,
    coin_usd_rates: nextRates,
    wallets: nextWallets,
  });
}

export interface CryptoQuote {
  coin: CryptoCoinMeta;
  wallet: CryptoWalletEntry;
  fiat: FiatCode;
  fiatAmount: number;
  fiatFormatted: string;
  usdAmount: number;
  coinAmount: string;
  qrUri: string;
  qrDataUrl: string;
}

export async function buildCryptoQuote(
  amountVnd: number,
  requestedCoinId: string,
  requestedFiat: string,
  lang: 'vi' | 'en' = 'vi',
): Promise<CryptoQuote | null> {
  const settings = getCryptoSettings();
  if (!settings.enabled) return null;
  const activeWallets = settings.wallets.filter((w) => w.enabled && w.address);
  if (!activeWallets.length) return null;

  const wallet = activeWallets.find((w) => w.coinId === requestedCoinId) ?? activeWallets[0];
  const coin = CRYPTO_COINS.find((c) => c.id === wallet.coinId);
  if (!coin) return null;

  const fiat: FiatCode = SUPPORTED_FIATS.includes(requestedFiat as FiatCode)
    ? (requestedFiat as FiatCode)
    : settings.default_fiat;
  const rates = getFxRates();
  const coinUsdRate = settings.coin_usd_rates[coin.symbol];
  if (rates.USD <= 0 || !coinUsdRate || coinUsdRate <= 0) return null;

  const markupMultiplier = 1 + settings.markup_percent / 100;
  const adjustedVnd = amountVnd * markupMultiplier;
  const usdAmount = Math.max(0.01, ceilMinor((adjustedVnd / rates.USD) * 100) / 100);
  const fiatAmount = convertVndToFiat(adjustedVnd, fiat);
  if (fiatAmount === null) return null;
  const rawCoin = usdAmount / coinUsdRate;
  const factor = 10 ** coin.decimals;
  const roundedCoin = Math.max(1 / factor, ceilMinor(rawCoin * factor) / factor);
  const coinAmount = roundedCoin.toFixed(coin.decimals);

  const qrUri = coin.uriScheme === 'bitcoin' || coin.uriScheme === 'litecoin'
    ? `${coin.uriScheme}:${wallet.address}?amount=${coinAmount}`
    : coin.id === 'ton' && wallet.memoTag
      ? `ton://transfer/${wallet.address}?text=${encodeURIComponent(wallet.memoTag)}`
      : wallet.address;

  const qrDataUrl = await QRCode.toDataURL(qrUri, {
    width: 220,
    margin: 1,
    color: { dark: '#111827', light: '#ffffff' },
  });

  return {
    coin,
    wallet,
    fiat,
    fiatAmount,
    fiatFormatted: formatFiat(fiatAmount, fiat, lang),
    usdAmount,
    coinAmount,
    qrUri,
    qrDataUrl,
  };
}

function sortObjectKeys(obj: unknown): unknown {
  if (Array.isArray(obj)) return obj.map(sortObjectKeys);
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj as Record<string, unknown>).sort()) {
      out[key] = sortObjectKeys((obj as Record<string, unknown>)[key]);
    }
    return out;
  }
  return obj;
}

export function verifyNowPaymentsSignature(rawBody: string, signatureHeader: string | null): boolean {
  const settings = getCryptoSettings();
  /* Kill-switch: disabled crypto or direct-only mode must not accept
     IPN even with a valid signature from a previously configured
     gateway (create already gates the same way). */
  if (!settings.enabled || settings.mode === 'direct'
    || !settings.nowpayments_ipn_secret || !signatureHeader) return false;
  try {
    const parsed = JSON.parse(rawBody);
    const sorted = JSON.stringify(sortObjectKeys(parsed));
    const expected = createHmac('sha512', settings.nowpayments_ipn_secret).update(sorted).digest('hex');
    return sha256Equal(signatureHeader.trim().toLowerCase(), expected.toLowerCase());
  } catch {
    return false;
  }
}

/** hunt57: gateway charges ask only the remainder after a partial
 *  (VietQR already did); charging the full invoice again forced the
 *  partial into a wallet overpay. invoice_amount on a PayPal checkout
 *  row is this remainder, not the invoice total. */
export function invoiceRemainingVnd(invoice: Pick<InvoiceRow, 'amount' | 'partial_paid_amount'>): number {
  const partial = Math.min(invoice.amount, Math.max(0, Math.trunc(invoice.partial_paid_amount ?? 0)));
  return Math.max(0, invoice.amount - partial);
}

export async function createNowPaymentsInvoice(
  invoice: InvoiceRow,
  origin: string,
  fiatCode: FiatCode,
  attemptReference = '',
): Promise<{ invoiceUrl: string; id: string; priceAmount: number; priceCurrency: string; amountVnd: number }> {
  if (invoice.is_demo) throw new Error('legacy demo invoice is read-only');
  const settings = getCryptoSettings();
  if (!settings.enabled || !settings.nowpayments_api_key || !settings.nowpayments_ipn_secret
    || settings.mode === 'direct') {
    // C8: without the IPN secret every webhook fails verification and
    // paid coin would strand with no local trace.
    throw new Error('nowpayments disabled');
  }
  const amountVnd = invoiceRemainingVnd(invoice);
  if (amountVnd <= 0) throw new Error('invoice already covered');
  const adjustedVnd = amountVnd * (1 + settings.markup_percent / 100);
  const fiatAmount = convertVndToFiat(adjustedVnd, fiatCode);
  const priceAmount = fiatCode === 'VND'
    ? convertVndToFiat(adjustedVnd, 'USD')
    : fiatAmount;
  if (priceAmount === null) throw new Error('missing fiat rate');

  const priceCurrency = fiatCode === 'VND' ? 'usd' : fiatCode.toLowerCase();
  const response = await fetch('https://api.nowpayments.io/v1/invoice', {
    method: 'POST',
    headers: {
      'x-api-key': settings.nowpayments_api_key,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      price_amount: priceAmount,
      price_currency: priceCurrency,
      // C1: bind provider invoice to one local attempt, not just invoice.
      order_id: attemptReference ? `${invoice.id}:${attemptReference}` : invoice.id,
      order_description: `Micahost ${invoice.number} - ${invoice.product_name}`,
      ipn_callback_url: `${origin}/api/payments/crypto/webhook`,
      success_url: `${origin}/customer/invoices/${invoice.id}/?crypto=success`,
      cancel_url: `${origin}/customer/invoices/${invoice.id}/?crypto=cancelled`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await response.json().catch(() => ({}))) as { id?: string; invoice_url?: string; message?: string };
  if (!response.ok || !data.invoice_url || !data.id) {
    throw new Error(data.message || 'NOWPayments create failed');
  }
  return { invoiceUrl: data.invoice_url, id: String(data.id), priceAmount, priceCurrency, amountVnd };
}

export interface GatewayWebhookOutcome {
  ok: boolean;
  status: number;
  ignored?: string;
  reason?: string;
  settled?: boolean;
  reconciliationHoldId?: string | null;
  [key: string]: unknown;
}

/**
 * Money backlog đợt 21 (A4): a NOWPayments partial coin payment is
 * gateway money in hand — record it in the ledger (external id
 * crypto-partial:<payment_id>) so the invoice remainder drops, a
 * later finished payment settles without double-counting, and the
 * stranded-partial sweep can credit it if the invoice is cancelled.
 * Upsert-max on the cumulative actually_paid proportion: replays and
 * out-of-order smaller notices never double or shrink it, and a row
 * already settled/credited is never resurrected to partial.
 */
function recordCryptoPartialLedger(
  invoice: InvoiceRow, paymentId: string, amountVnd: number,
): number {
  const db = database();
  const externalId = `crypto-partial:${paymentId}`;
  db.query(`INSERT INTO gateway_payment_ledger
      (id, provider, external_id, invoice_id, account_id, amount_vnd, disposition, created_at)
    VALUES (?, 'crypto', ?, ?, ?, ?, 'partial', ?)
    ON CONFLICT(provider, external_id) DO UPDATE SET
      amount_vnd = MAX(gateway_payment_ledger.amount_vnd, excluded.amount_vnd)
    WHERE gateway_payment_ledger.disposition = 'partial'`)
    .run(randomUUID(), externalId, invoice.id, invoice.account_id,
      Math.max(1, Math.trunc(amountVnd)), Date.now());
  return db.query<{ amount_vnd: number }, [string]>(
    "SELECT amount_vnd FROM gateway_payment_ledger WHERE provider = 'crypto' AND external_id = ?",
  ).get(externalId)?.amount_vnd ?? amountVnd;
}

function cryptoPartialLedgerRow(paymentId: string) {
  try {
    return database().query<{ amount_vnd: number; disposition: string }, [string]>(
      "SELECT amount_vnd, disposition FROM gateway_payment_ledger WHERE provider = 'crypto' AND external_id = ?",
    ).get(`crypto-partial:${paymentId}`);
  } catch { return undefined; }
}

export function processNowPaymentsWebhook(payload: {
  payment_id?: number | string;
  payment_status?: string;
  pay_address?: string;
  price_amount?: number | string;
  price_currency?: string;
  pay_amount?: number | string;
  actually_paid?: number | string;
  pay_currency?: string;
  order_id?: string;
  invoice_id?: number | string;
}): GatewayWebhookOutcome {
  const settings = getCryptoSettings();
  if (!settings.enabled || settings.mode === 'direct') {
    // 503 (not ack-drop): the gateway can retry after re-enable, and no
    // settle/hold is recorded while the kill-switch is on.
    return { ok: false, status: 503, ignored: 'nowpayments_disabled', reason: 'nowpayments_disabled' };
  }
  const status = String(payload.payment_status ?? '').toLowerCase();
  const rawOrderId = String(payload.order_id ?? '').trim();
  const [invoiceId, attemptReference = ''] = rawOrderId.split(':', 2) as [string, string?];
  const providerInvoiceId = String(payload.invoice_id ?? '').trim();
  const externalId = String(payload.payment_id ?? '').trim();
  // C1: select the attempt this payment was created for. Bound order_id
  // must match attemptReference; provider invoice_id, when present, must
  // match providerInvoiceId. Legacy unbound order_id only when unambiguous.
  const findAttempt = (pendingOnly: boolean) => {
    const candidates = listInvoicePaymentAttempts(invoiceId).filter((row) => {
      if (row.method !== 'crypto' || (pendingOnly && row.status !== 'pending')) return false;
      try { return JSON.parse(row.metadata ?? '{}').gateway === 'nowpayments'; }
      catch { return false; }
    });
    const meta = (row: typeof candidates[number]) => {
      try { return JSON.parse(row.metadata ?? '{}') as Record<string, unknown>; } catch { return {}; }
    };
    if (attemptReference) {
      return candidates.find((row) => meta(row).attemptReference === attemptReference
        && (!providerInvoiceId || String(meta(row).providerInvoiceId ?? '') === providerInvoiceId));
    }
    if (providerInvoiceId) {
      return candidates.find((row) => String(meta(row).providerInvoiceId ?? '') === providerInvoiceId);
    }
    return candidates.length === 1 ? candidates[0] : undefined;
  };
  /* Hunt75: every non-finished status used to be acked and dropped.
     partially_paid / failed / expired with coin actually received is
     customer money sitting at the gateway with no admin visibility;
     refunded after a settle is money leaving after the invoice was
     credited. Park those in the existing reconciliation queue (no
     clawback/lock — that stays a policy decision). In-flight states
     (waiting/confirming/confirmed/sending) move no final money. */
  if (status !== 'finished') {
    const inFlight = ['waiting', 'confirming', 'confirmed', 'sending'].includes(status);
    const actuallyPaid = Number(payload.actually_paid);
    if (inFlight || !externalId || !invoiceId) {
      return { ok: true, status: 200, ignored: `status_${status || 'unknown'}` };
    }
    if (status === 'refunded') {
      resolvePaymentReconciliationHoldByExternal(
        'crypto', `crypto-partial:${externalId}`, 'NOWPayments refunded the partial payment');
    }
    const paidCoin = Number.isFinite(actuallyPaid) && actuallyPaid > 0;
    if (!paidCoin && status !== 'refunded') {
      return { ok: true, status: 200, ignored: `status_${status || 'unknown'}` };
    }
    // Out-of-order IPN: a partial/terminal notice arriving after the
    // finished payment settled must not create a hold for booked money.
    if (status !== 'refunded') {
      try {
        const settled = database().query<{ id: string }, [string]>(
          "SELECT id FROM gateway_payment_ledger WHERE provider = 'crypto' AND external_id = ?",
        ).get(externalId);
        if (settled) return { ok: true, status: 200, ignored: 'duplicate' };
      } catch { /* ledger not created yet */ }
      const partialRow = cryptoPartialLedgerRow(externalId);
      if (partialRow && partialRow.disposition !== 'partial') {
        return { ok: true, status: 200, ignored: 'duplicate' };
      }
    }
    const invoice = getAdminInvoiceById(invoiceId);
    if (!invoice || invoice.is_demo) {
      log.warn('crypto.unmatched_status', { status, paymentId: externalId });
      return { ok: true, status: 200, ignored: 'invoice_not_found' };
    }
    const attempt = findAttempt(false);
    let quoteAmountVnd = invoice.amount;
    try {
      const quote = JSON.parse(attempt?.metadata ?? '{}') as { amountVnd?: number };
      if (Number.isSafeInteger(quote.amountVnd) && (quote.amountVnd ?? 0) > 0) {
        quoteAmountVnd = Math.min(invoice.amount, quote.amountVnd as number);
      }
    } catch { /* fall back to invoice amount */ }
    const payAmount = Number(payload.pay_amount);
    const proportion = paidCoin && Number.isFinite(payAmount) && payAmount > 0
      ? Math.min(1, actuallyPaid / payAmount) : 1;
    const amountVnd = Math.max(1, Math.floor(quoteAmountVnd * proportion));
    if (status === 'refunded') {
      // Refund of a payment that never settled returns the customer's
      // coin — nothing to chase. Only a refund AFTER our ledger
      // settled/credited it is money-out against a paid invoice.
      let settledHere = false;
      try {
        settledHere = Boolean(database().query<{ id: string }, [string]>(
          "SELECT id FROM gateway_payment_ledger WHERE provider = 'crypto' AND external_id = ? AND disposition IN ('settled', 'credited_wallet', 'guest_refund_hold')",
        ).get(externalId));
      } catch { /* ledger not created yet */ }
      const partialRow = cryptoPartialLedgerRow(externalId);
      if (partialRow && partialRow.disposition !== 'partial') settledHere = true;
      if (!settledHere) {
        // A4: reverse the recorded partial so the stranded sweep
        // cannot credit refunded coin to the wallet later.
        if (partialRow?.disposition === 'partial') {
          database().query(
            "DELETE FROM gateway_payment_ledger WHERE provider = 'crypto' AND external_id = ? AND disposition = 'partial'",
          ).run(`crypto-partial:${externalId}`);
        }
        resolvePaymentReconciliationHoldByExternal(
          'crypto', `crypto:${externalId}`, 'NOWPayments refunded the partial payment');
        return { ok: true, status: 200, ignored: 'status_refunded' };
      }
      const holdId = recordPaymentReconciliationHold({
        provider: 'crypto', externalId: `crypto:${externalId}`,
        amount: partialRow && partialRow.disposition !== 'partial'
          ? Math.max(1, partialRow.amount_vnd) : quoteAmountVnd,
        invoiceNumbers: [invoice.number], reason: 'crypto_refunded_after_settle',
        payload: JSON.stringify(payload),
      });
      return { ok: true, status: 200, ignored: 'status_refunded', reconciliationHoldId: holdId };
    }
    // Ledger money must be bound to the checkout attempt that quoted
    // it and proportionable from pay_amount. An unbound partial used
    // to fall back to the full invoice amount as its quote (booking
    // remainder-quote coin against the whole invoice), and a missing
    // pay_amount booked the full quote for any coin received — both
    // mint ledger VND the stranded/covered sweeps later credit to
    // the wallet. Park those in the queue only, amount unknown.
    const bookable = Boolean(attempt) && paidCoin
      && Number.isFinite(payAmount) && payAmount > 0;
    if (!bookable) {
      const reason = status === 'partially_paid' ? 'crypto_partially_paid'
        : status === 'failed' ? 'crypto_payment_failed'
        : status === 'expired' ? 'crypto_payment_expired'
        : 'crypto_unknown_status_paid';
      const holdId = recordPaymentReconciliationHold({
        provider: 'crypto',
        externalId: status === 'partially_paid' ? `crypto-partial:${externalId}` : `crypto:${externalId}`,
        amount: 1, invoiceNumbers: [invoice.number], reason,
        payload: JSON.stringify(payload),
      });
      const totalPartial = database().query<{ total: number }, [string]>(
        "SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM gateway_payment_ledger WHERE invoice_id = ? AND disposition = 'partial'",
      ).get(invoice.id)?.total ?? 0;
      return {
        ok: true, status: 200, ignored: `status_${status}`, reconciliationHoldId: holdId,
        receivedAmount: totalPartial,
        remainingAmount: Math.max(0, invoice.amount - totalPartial),
      };
    }
    // A4: book the partial coin in the gateway ledger (upsert-max);
    // the invoice remainder drops by the cumulative amount.
    const recordedPartial = recordCryptoPartialLedger(invoice, externalId, amountVnd);
    const totalPartial = database().query<{ total: number }, [string]>(
      "SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM gateway_payment_ledger WHERE invoice_id = ? AND disposition = 'partial'",
    ).get(invoice.id)?.total ?? recordedPartial;
    const reason = status === 'partially_paid' ? 'crypto_partially_paid'
      : status === 'failed' ? 'crypto_payment_failed'
      : status === 'expired' ? 'crypto_payment_expired'
      : 'crypto_unknown_status_paid';
    const holdId = recordPaymentReconciliationHold({
      provider: 'crypto',
      externalId: status === 'partially_paid' ? `crypto-partial:${externalId}` : `crypto:${externalId}`,
      amount: amountVnd, invoiceNumbers: [invoice.number], reason,
      payload: JSON.stringify(payload),
    });
    if (status !== 'partially_paid') {
      // Terminal state supersedes the earlier partial hold.
      resolvePaymentReconciliationHoldByExternal(
        'crypto', `crypto-partial:${externalId}`, `NOWPayments payment ${status}`);
    }
    return {
      ok: true, status: 200, ignored: `status_${status}`, reconciliationHoldId: holdId,
      receivedAmount: totalPartial,
      remainingAmount: Math.max(0, invoice.amount - totalPartial),
    };
  }
  if (!invoiceId || !externalId) return { ok: false, status: 400, reason: 'missing_fields' };

  const invoice = getAdminInvoiceById(invoiceId);
  if (!invoice) {
    // Finished money for an invoice we cannot name: no VND amount is
    // knowable, so it cannot enter the VND hold queue — log loudly.
    log.warn('crypto.finished_invoice_not_found', { paymentId: externalId });
    return { ok: true, status: 200, ignored: 'invoice_not_found' };
  }
  /* Hunt75: a finished payment that cannot settle (invoice already
     paid by another channel so the checkout attempt is no longer
     pending, quote drift, underpaid) is real coin received — it must
     reach the admin queue, not vanish as an ignored webhook. */
  const holdFinished = (reason: string, amount: number) => recordPaymentReconciliationHold({
    provider: 'crypto', externalId: `crypto:${externalId}`,
    amount: Math.max(1, Math.trunc(amount) || invoice.amount),
    invoiceNumbers: [invoice.number], reason, payload: JSON.stringify(payload),
  });

  // C2: replay of an already-recorded payment is a duplicate, not new
  // unmatched money — check ledger before pending-checkout lookup.
  try {
    const seen = database().query<{ id: string }, [string]>(
      "SELECT id FROM gateway_payment_ledger WHERE provider = 'crypto' AND external_id = ?",
    ).get(externalId);
    if (seen) return { ok: true, status: 200, ignored: 'duplicate' };
  } catch { /* ledger not created yet */ }
  const checkout = findAttempt(true);
  if (!checkout) {
    const holdId = holdFinished('crypto_checkout_not_found', invoice.amount);
    return { ok: true, status: 200, ignored: 'checkout_attempt_not_found', reconciliationHoldId: holdId };
  }

  let quote: { priceAmount?: number; priceCurrency?: string; amountVnd?: number };
  try {
    quote = JSON.parse(checkout.metadata ?? '{}') as typeof quote;
  } catch {
    const holdId = holdFinished('crypto_invalid_checkout_quote', invoice.amount);
    return { ok: true, status: 200, ignored: 'invalid_checkout_quote', reconciliationHoldId: holdId };
  }
  if (!Number.isSafeInteger(quote.amountVnd) || (quote.amountVnd ?? 0) <= 0) {
    // C6: a remainder quote with lost metadata must not settle the
    // full invoice total on top of an earlier partial payment.
    const holdId = holdFinished('crypto_invalid_checkout_quote', invoiceRemainingVnd(invoice) || invoice.amount);
    return { ok: true, status: 200, ignored: 'invalid_checkout_quote', reconciliationHoldId: holdId };
  }
  const quoteAmountVnd = Math.min(invoice.amount, quote.amountVnd as number);
  const expectedAmount = Number(quote.priceAmount);
  const receivedAmount = Number(payload.price_amount);
  const payAmount = Number(payload.pay_amount);
  const actuallyPaid = Number(payload.actually_paid);
  const expectedCurrency = String(quote.priceCurrency ?? '').toLowerCase();
  const receivedCurrency = String(payload.price_currency ?? '').toLowerCase();
  if (
    !Number.isFinite(expectedAmount) || expectedAmount <= 0 ||
    !Number.isFinite(receivedAmount) || receivedAmount + 0.01 < expectedAmount ||
    !expectedCurrency || receivedCurrency !== expectedCurrency
  ) {
    const holdId = holdFinished('crypto_quote_mismatch', quoteAmountVnd);
    return { ok: true, status: 200, ignored: 'quote_mismatch', reconciliationHoldId: holdId };
  }
  const paidTolerance = Math.max(payAmount, actuallyPaid) * Number.EPSILON * 4;
  if (
    !Number.isFinite(payAmount) || payAmount <= 0 ||
    !Number.isFinite(actuallyPaid) || actuallyPaid <= 0 ||
    actuallyPaid + paidTolerance < payAmount
  ) {
    const holdId = holdFinished('crypto_underpaid_finished', quoteAmountVnd);
    return { ok: true, status: 200, ignored: 'underpaid', reconciliationHoldId: holdId };
  }

  // A4: a partial already booked for this same payment counts toward
  // the quote — finished settles only the un-booked remainder, and
  // the partial row flips to settled inside settleInvoiceAutomatically.
  // Settling the full quote on top would overpay-credit the partial.
  const partialRow = cryptoPartialLedgerRow(externalId);
  if (partialRow?.disposition === 'settled') {
    return { ok: true, status: 200, ignored: 'duplicate' };
  }
  const bookedPartial = partialRow?.amount_vnd ?? 0;
  const effectiveAmountVnd = quoteAmountVnd - bookedPartial;
  if (effectiveAmountVnd <= 0) {
    // Partial(s) already cover the invoice: settle in place once.
    if (settleInvoiceCoveredByGatewayPartials(invoice.id)) {
      resolvePaymentReconciliationHoldByExternal(
        'crypto', `crypto-partial:${externalId}`, 'NOWPayments payment finished and settled');
      resolvePaymentReconciliationHoldByExternal(
        'crypto', `crypto:${externalId}`, 'NOWPayments payment finished and settled');
      return { ok: true, status: 200, settled: true, invoiceId: invoice.id };
    }
    const holdId = holdFinished('crypto_unsettled', Math.max(1, quoteAmountVnd));
    return { ok: true, status: 200, ignored: 'crypto_unsettled', reconciliationHoldId: holdId };
  }
  const display = `${payload.pay_amount ?? ''} ${String(payload.pay_currency ?? 'CRYPTO').toUpperCase()}`.trim();
  const outcome = settleInvoiceAutomatically({
    invoiceId: invoice.id,
    provider: 'crypto',
    externalId,
    reference: `NOWPAY-${externalId}`,
    amountVnd: effectiveAmountVnd,
    currency: String(payload.pay_currency ?? 'CRYPTO').toUpperCase(),
    amountDisplay: display || `${invoice.amount} VND`,
    metadata: {
      gateway: 'nowpayments',
      payAddress: payload.pay_address ?? '',
      payAmount: payload.pay_amount,
      payCurrency: payload.pay_currency,
      priceAmount: payload.price_amount,
      priceCurrency: payload.price_currency,
    },
    rawPayload: JSON.stringify(payload),
  });
  // 'underpaid' here is a tracked gateway partial that accumulates /
  // sweeps to the wallet — holding it too would double-count the coin.
  if (outcome.settled || outcome.reason === 'duplicate' || outcome.reason === 'underpaid'
    || outcome.reason === 'credited_to_wallet' || outcome.reason === 'guest_refund_hold'
    || outcome.reason === 'transition_failed_credited') {
    resolvePaymentReconciliationHoldByExternal(
      'crypto', `crypto-partial:${externalId}`, 'NOWPayments payment finished and settled');
    resolvePaymentReconciliationHoldByExternal(
      'crypto', `crypto:${externalId}`, 'NOWPayments payment finished and settled');
    // C3: coin paid above the quote is customer money too — park the
    // excess for admin credit instead of silently keeping it.
    if (actuallyPaid > payAmount * 1.001) {
      const excessVnd = cryptoOverpayExcessVnd(quoteAmountVnd, actuallyPaid, payAmount);
      if (excessVnd >= 1) {
        const holdId = recordPaymentReconciliationHold({
          provider: 'crypto', externalId: `crypto-overpay:${externalId}`,
          amount: excessVnd, invoiceNumbers: [invoice.number],
          reason: 'crypto_overpaid_excess', payload: JSON.stringify(payload),
        });
        return { ok: true, status: 200, ...outcome, reconciliationHoldId: holdId };
      }
    }
    return { ok: true, status: 200, ...outcome };
  }
  const holdId = holdFinished('crypto_unsettled', effectiveAmountVnd);
  return { ok: true, status: 200, ...outcome, reconciliationHoldId: holdId };
}

/** H4: sandbox không bao giờ được settle hoá đơn production. */
export function paypalSandboxBlockedInProduction(
  mode: 'sandbox' | 'live',
  env: Record<string, string | undefined> = process.env,
): boolean {
  return mode === 'sandbox' && isProductionEnv(env);
}

export function getPaypalSettings(): PaypalSettings {
  const stored = readSetting<Partial<PaypalSettings>>('paypal_settings');
  const currency = PAYPAL_CURRENCIES.includes(stored?.currency as PaypalCurrency)
    ? (stored!.currency as PaypalCurrency)
    : 'USD';
  const envMode = process.env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox';
  return {
    enabled: Boolean(stored?.enabled),
    mode: stored?.mode === 'live' ? 'live' : stored?.mode === 'sandbox' ? 'sandbox' : envMode,
    client_id: credentialWithEnvFallback(stored?.client_id, process.env.PAYPAL_CLIENT_ID),
    client_secret: credentialWithEnvFallback(stored?.client_secret, process.env.PAYPAL_CLIENT_SECRET),
    webhook_id: credentialWithEnvFallback(stored?.webhook_id, process.env.PAYPAL_WEBHOOK_ID, true),
    currency,
    fee_percent: Math.min(15, Math.max(0, Number(stored?.fee_percent ?? 0) || 0)),
  };
}

/**
 * Money backlog đợt 21 (B1): the previous PayPal configuration, kept
 * (secret encrypted like current settings) whenever save rotates /
 * disables / re-modes PayPal, so webhooks for captures made under the
 * old webhook_id/mode/credentials still verify instead of 401-ing
 * real money into silence. Only one previous generation is retained.
 */
export function getPreviousPaypalSettings(): PaypalSettings | null {
  const stored = readSetting<Partial<PaypalSettings>>('paypal_settings_previous');
  if (!stored?.client_id || !stored?.client_secret || !stored?.webhook_id) return null;
  const currency = PAYPAL_CURRENCIES.includes(stored.currency as PaypalCurrency)
    ? (stored.currency as PaypalCurrency) : 'USD';
  return {
    enabled: Boolean(stored.enabled),
    mode: stored.mode === 'live' ? 'live' : 'sandbox',
    client_id: String(stored.client_id).trim(),
    client_secret: String(stored.client_secret).trim(),
    webhook_id: String(stored.webhook_id).trim(),
    currency,
    fee_percent: Math.min(15, Math.max(0, Number(stored.fee_percent ?? 0) || 0)),
  };
}

/** Verify candidates: current first, then previous, deduped. */
function paypalVerifyCandidates(): PaypalSettings[] {
  const current = getPaypalSettings();
  const previous = getPreviousPaypalSettings();
  const seen = new Set<string>();
  return [current, ...(previous ? [previous] : [])].filter((cfg) => {
    if (!cfg.webhook_id || !cfg.client_id || !cfg.client_secret) return false;
    if (paypalSandboxBlockedInProduction(cfg.mode)) return false;
    const key = [cfg.mode, cfg.client_id, cfg.client_secret, cfg.webhook_id].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function savePaypalSettings(input: Partial<PaypalSettings>) {
  const current = getPaypalSettings();
  const mode = input.mode === 'live' || input.mode === 'sandbox' ? input.mode : current.mode;
  const currency = PAYPAL_CURRENCIES.includes(input.currency as PaypalCurrency)
    ? (input.currency as PaypalCurrency)
    : current.currency;
  const feePercent = Number(input.fee_percent ?? current.fee_percent);
  if (!Number.isFinite(feePercent) || feePercent < 0 || feePercent > 15) throw new Error('invalid paypal fee');

  const storedRaw = readSetting<Record<string, unknown>>('paypal_settings');
  const clientIdSaved = resolveSavedCredential(input.client_id, storedRaw?.client_id);
  const clientSecretSaved = resolveSavedCredential(input.client_secret, storedRaw?.client_secret);
  const webhookIdSaved = resolveSavedCredential(input.webhook_id, storedRaw?.webhook_id);
  const clientId = credentialWithEnvFallback(clientIdSaved, process.env.PAYPAL_CLIENT_ID);
  const clientSecret = credentialWithEnvFallback(clientSecretSaved, process.env.PAYPAL_CLIENT_SECRET);
  const effectiveEnabled = input.enabled === undefined ? current.enabled : Boolean(input.enabled);
  if (effectiveEnabled && (!clientId || !clientSecret)) {
    throw new Error('invalid paypal credentials');
  }
  if (effectiveEnabled && paypalSandboxBlockedInProduction(mode)) {
    throw new Error('Không thể bật PayPal sandbox trên môi trường production: tiền sandbox là tiền giả. Hãy chọn Live và dùng thông tin PayPal thật.');
  }
  const next = {
    enabled: input.enabled === undefined ? current.enabled : Boolean(input.enabled),
    mode,
    client_id: clientIdSaved,
    client_secret: clientSecretSaved,
    webhook_id: webhookIdSaved,
    currency,
    fee_percent: Math.round(feePercent * 100) / 100,
  };
  // B1: retain the outgoing configuration for webhook verification
  // whenever anything verification-relevant changes (rotate, disable,
  // mode switch). A no-op save must not overwrite an older previous.
  const verificationRelevantChange = current.enabled !== next.enabled
    || current.mode !== next.mode
    || current.client_id !== next.client_id
    || current.client_secret !== next.client_secret
    || current.webhook_id !== next.webhook_id;
  if (verificationRelevantChange && current.client_id && current.client_secret
    && current.webhook_id) {
    writeSetting('paypal_settings_previous', current);
  }
  writeSetting('paypal_settings', next);
}

export function computePaypalQuote(amountVnd: number, settings = getPaypalSettings(), lang: 'vi' | 'en' = 'vi') {
  const adjustedVnd = amountVnd * (1 + settings.fee_percent / 100);
  const amount = convertVndToFiat(adjustedVnd, settings.currency);
  if (amount === null) return null;
  const formatted = formatFiat(amount, settings.currency, lang);
  const valueStr = settings.currency === 'JPY' ? String(Math.round(amount)) : amount.toFixed(2);
  return { currency: settings.currency, amount, formatted, valueStr, feePercent: settings.fee_percent };
}


interface PaypalCheckoutOrder {
  paypal_order_id: string;
  invoice_id: string;
  account_id: number;
  invoice_amount: number;
  currency: string;
  amount_value: string;
  mode: 'sandbox' | 'live';
  status: 'created' | 'captured';
  capture_id: string | null;
  capture_value: string | null;
  capture_payload: string | null;
}

interface PaypalCapture {
  id: string;
  status: string;
  amount: { currency_code: string; value: string };
}

function getPaypalCheckoutOrder(paypalOrderId: string) {
  return database().query<PaypalCheckoutOrder, [string]>(`
    SELECT paypal_order_id, invoice_id, account_id, invoice_amount, currency,
      amount_value, mode, status, capture_id, capture_value, capture_payload
    FROM paypal_checkout_orders
    WHERE paypal_order_id = ?
  `).get(paypalOrderId);
}

function paypalAmountMinor(value: string, currency: string) {
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
  const places = currency === 'JPY' ? 0 : 2;
  const [whole, fraction = ''] = value.split('.');
  if (/[1-9]/.test(fraction.slice(places))) return null;
  const scale = 10n ** BigInt(places);
  const minor = fraction.slice(0, places).padEnd(places, '0');
  return BigInt(whole) * scale + BigInt(minor || '0');
}

function paypalCaptureMeetsQuote(capture: PaypalCapture, order: PaypalCheckoutOrder) {
  if (capture.amount.currency_code !== order.currency) return false;
  const paid = paypalAmountMinor(capture.amount.value, order.currency);
  const quoted = paypalAmountMinor(order.amount_value, order.currency);
  return paid !== null && quoted !== null && paid >= quoted;
}

function savePaypalCapture(order: PaypalCheckoutOrder, capture: PaypalCapture, rawPayload: string) {
  database().query(`
    UPDATE paypal_checkout_orders
    SET status = 'captured', capture_id = ?, capture_value = ?, capture_payload = ?, captured_at = ?
    WHERE paypal_order_id = ? AND (capture_id IS NULL OR capture_id = ?)
  `).run(
    capture.id,
    capture.amount.value,
    rawPayload.slice(0, 16000),
    Date.now(),
    order.paypal_order_id,
    capture.id,
  );
  const saved = getPaypalCheckoutOrder(order.paypal_order_id);
  if (!saved || saved.capture_id !== capture.id || saved.capture_value !== capture.amount.value) {
    throw new Error('PayPal capture mismatch');
  }
  return saved;
}

function settlePaypalCapture(order: PaypalCheckoutOrder, capture: PaypalCapture, rawPayload: string, via: 'return' | 'webhook') {
  return settleInvoiceAutomatically({
    invoiceId: order.invoice_id,
    provider: 'paypal',
    externalId: capture.id,
    reference: `PAYPAL-${capture.id}`,
    amountVnd: order.invoice_amount,
    currency: order.currency,
    amountDisplay: `${capture.amount.value} ${order.currency}`,
    metadata: { paypalOrderId: order.paypal_order_id, captureId: capture.id, via },
    rawPayload,
    paypalOrderId: order.paypal_order_id,
    providerAmountValue: capture.amount.value,
  });
}

/* Money bughunt: the return-capture path must park unsettled captured
   money in the reconciliation queue exactly like the webhook path —
   previously a capture that no longer matched its invoice (repriced
   below the quote, stale snapshot) vanished with only the checkout
   row as a trace. */
function holdUnsettledPaypalCapture(
  order: PaypalCheckoutOrder, capture: PaypalCapture, rawPayload: string,
  outcome: { settled?: boolean; reason?: string },
) {
  if (outcome.settled || outcome.reason === 'duplicate' || outcome.reason === 'underpaid'
    || outcome.reason === 'credited_to_wallet' || outcome.reason === 'guest_refund_hold') {
    return outcome;
  }
  const invoice = getAdminInvoiceById(order.invoice_id);
  const holdId = recordPaymentReconciliationHold({
    provider: 'paypal',
    externalId: `paypal-capture:${capture.id}`,
    amount: Math.max(1, order.invoice_amount),
    invoiceNumbers: invoice ? [invoice.number] : [],
    reason: 'paypal_capture_unsettled',
    payload: rawPayload,
  });
  return { ...outcome, reconciliationHoldId: holdId };
}

function paypalBaseUrl(mode: 'sandbox' | 'live') {
  return mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
}

function paypalRequestId(action: 'create' | 'capture', key: string) {
  /* PayPal limits this header to 38 characters; keep retries tied to one invoice or order. */
  return createHash('sha256').update(`micahost:paypal:${action}:${key}`).digest('hex').slice(0, 38);
}

async function fetchPaypalAccessToken(settings: PaypalSettings): Promise<string> {
  const credentials = Buffer.from(`${settings.client_id}:${settings.client_secret}`).toString('base64');
  const res = await fetch(`${paypalBaseUrl(settings.mode)}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json()) as { access_token?: string; error_description?: string };
  if (!res.ok || !data.access_token) throw new Error(data.error_description || 'PayPal auth failed');
  return data.access_token;
}

export async function createPaypalCheckoutOrder(invoice: InvoiceRow, origin: string) {
  if (invoice.is_demo || invoice.status !== 'unpaid') throw new Error('invoice unavailable');
  const settings = getPaypalSettings();
  if (!settings.enabled || !settings.client_id || !settings.client_secret
    || paypalSandboxBlockedInProduction(settings.mode)) {
    throw new Error('paypal disabled');
  }
  const remainingVnd = invoiceRemainingVnd(invoice);
  if (remainingVnd <= 0) throw new Error('invoice already covered');
  const quote = computePaypalQuote(remainingVnd, settings);
  if (!quote) throw new Error('missing paypal currency rate');
  const callbackOrigin = origin.replace(/\/+$/, '');
  const requestKey = [invoice.id, settings.mode, quote.currency, quote.valueStr, remainingVnd, callbackOrigin].join('|');
  const token = await fetchPaypalAccessToken(settings);

  const res = await fetch(`${paypalBaseUrl(settings.mode)}/v2/checkout/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'PayPal-Request-Id': paypalRequestId('create', requestKey),
    },
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [
        {
          reference_id: invoice.number,
          custom_id: invoice.id,
          description: `Micahost ${invoice.number} - ${invoice.product_name}`,
          amount: {
            currency_code: quote.currency,
            value: quote.valueStr,
          },
        },
      ],
      application_context: {
        brand_name: 'Micahost',
        shipping_preference: 'NO_SHIPPING',
        user_action: 'PAY_NOW',
        return_url: `${callbackOrigin}/api/payments/paypal/capture?invoiceId=${encodeURIComponent(invoice.id)}`,
        cancel_url: `${callbackOrigin}/customer/invoices/${invoice.id}/?paypal=cancelled`,
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => ({}))) as { id?: string; links?: Array<{ rel: string; href: string }>; message?: string };
  const approveUrl = data.links?.find((link) => link.rel === 'approve')?.href;
  if (!res.ok || !data.id || !approveUrl) {
    throw new Error(data.message || 'PayPal create order failed');
  }

  database().query(`
    INSERT OR IGNORE INTO paypal_checkout_orders
      (paypal_order_id, invoice_id, account_id, invoice_amount, currency, amount_value, mode, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.id,
    invoice.id,
    invoice.account_id,
    remainingVnd, // P1: quote is remainder after partial, not total
    quote.currency,
    quote.valueStr,
    settings.mode,
    Date.now(),
  );
  const saved = getPaypalCheckoutOrder(data.id);
  if (!saved || saved.invoice_id !== invoice.id || saved.account_id !== invoice.account_id || saved.invoice_amount !== remainingVnd || saved.currency !== quote.currency || saved.amount_value !== quote.valueStr || saved.mode !== settings.mode) {
    throw new Error('PayPal order record mismatch');
  }
  return { orderId: data.id, approveUrl, quote };
}

export async function capturePaypalCheckoutOrder(paypalOrderId: string, expectedInvoiceId: string) {
  const order = getPaypalCheckoutOrder(paypalOrderId);
  if (!order || order.invoice_id !== expectedInvoiceId) throw new Error('PayPal order unavailable');

  const invoice = getAdminInvoiceById(expectedInvoiceId);
  if (!invoice || invoice.is_demo || invoice.account_id !== order.account_id || order.invoice_amount <= 0 || order.invoice_amount > invoice.amount) {
    // Money already captured at PayPal but the invoice no longer
    // matches it: park it for admin reconciliation before failing.
    if (order.status === 'captured' && order.capture_id) {
      recordPaymentReconciliationHold({
        provider: 'paypal',
        externalId: `paypal-capture:${order.capture_id}`,
        amount: Math.max(1, order.invoice_amount),
        invoiceNumbers: invoice ? [invoice.number] : [],
        reason: 'paypal_capture_invoice_changed',
        payload: order.capture_payload ?? JSON.stringify({ paypalOrderId: order.paypal_order_id, captureId: order.capture_id }),
      });
    }
    throw new Error('invoice unavailable');
  }
  if (order.status === 'captured') {
    // P2: captured shortcut must not bypass sandbox/quote checks.
    if (paypalSandboxBlockedInProduction(order.mode)) throw new Error('paypal disabled');
    if (!order.capture_id || !order.capture_value || !order.capture_payload) {
      throw new Error('PayPal capture record incomplete');
    }
    if (!paypalCaptureMeetsQuote({
      id: order.capture_id, status: 'COMPLETED',
      amount: { currency_code: order.currency, value: order.capture_value },
    }, order)) throw new Error('PayPal amount mismatch');
    const capture = {
      id: order.capture_id,
      status: 'COMPLETED',
      amount: { currency_code: order.currency, value: order.capture_value },
    };
    return holdUnsettledPaypalCapture(order, capture, order.capture_payload,
      settlePaypalCapture(order, capture, order.capture_payload, 'return'));
  }
  if (invoice.status !== 'unpaid') throw new Error('invoice unavailable');

  const currentSettings = getPaypalSettings();
  // B1: disabling blocks NEW captures; a mode switch does not strand
  // an order created under the old mode while PayPal stays enabled —
  // capture with the retained configuration matching order.mode.
  if (!currentSettings.enabled || paypalSandboxBlockedInProduction(order.mode)) {
    throw new Error('paypal disabled');
  }
  const settings = [currentSettings, getPreviousPaypalSettings()]
    .find((cfg): cfg is PaypalSettings => Boolean(cfg
      && cfg.mode === order.mode && cfg.client_id && cfg.client_secret
      && !paypalSandboxBlockedInProduction(cfg.mode)));
  if (!settings) throw new Error('PayPal mode changed');
  /* R4/P3: an order quoted before a partial payment through another
     channel would capture more than the current remainder. Refuse
     before money moves; customer creates a fresh order. */
  if (order.invoice_amount > invoiceRemainingVnd(invoice)) {
    throw new Error('PayPal order stale');
  }

  const token = await fetchPaypalAccessToken(settings);
  const res = await fetch(`${paypalBaseUrl(order.mode)}/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'PayPal-Request-Id': paypalRequestId('capture', order.paypal_order_id),
    },
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    status?: string;
    purchase_units?: Array<{
      custom_id?: string;
      payments?: { captures?: PaypalCapture[] };
    }>;
  };

  if (!res.ok || data.id !== paypalOrderId) throw new Error('PayPal order mismatch');
  if (data.status !== 'COMPLETED') {
    throw new Error(`PayPal capture incomplete (${data.status ?? res.status})`);
  }
  const unit = data.purchase_units?.find((purchaseUnit) => purchaseUnit.custom_id === expectedInvoiceId);
  const capture = unit?.payments?.captures?.[0]
    ?? data.purchase_units?.[0]?.payments?.captures?.[0];
  if (!capture || capture.status !== 'COMPLETED') {
    throw new Error('PayPal invoice mismatch');
  }
  if (!unit || !paypalCaptureMeetsQuote(capture, order)) {
    // P5: money already moved at PayPal — record the capture and park
    // it for reconciliation instead of throwing it away.
    const rawPayload = JSON.stringify(data);
    try { savePaypalCapture(order, capture, rawPayload); } catch { /* hold still records it */ }
    recordPaymentReconciliationHold({
      provider: 'paypal',
      externalId: `paypal-capture:${capture.id}`,
      amount: Math.max(1, order.invoice_amount),
      invoiceNumbers: [invoice.number],
      reason: !unit ? 'paypal_capture_invoice_mismatch' : 'paypal_capture_amount_mismatch',
      payload: rawPayload,
    });
    throw new Error(!unit ? 'PayPal invoice mismatch' : 'PayPal amount mismatch');
  }

  const rawPayload = JSON.stringify(data);
  savePaypalCapture(order, capture, rawPayload);
  return holdUnsettledPaypalCapture(order, capture, rawPayload,
    settlePaypalCapture(order, capture, rawPayload, 'return'));
}

export async function verifyPaypalWebhookSignature(headers: Headers, rawBody: string): Promise<boolean> {
  /* B1: verification must not depend on `enabled` — disabling PayPal
     blocks new create/capture, but captures/disputes already in flight
     still arrive and must verify (current config, then the retained
     previous one, including its old mode). A forged signature still
     fails every candidate and the route answers 401 with no hold. */
  const candidates = paypalVerifyCandidates();
  if (!candidates.length) return false;
  /* Hunt61: cheap local rejects BEFORE any outbound PayPal call — a
     flood of unsigned POSTs used to mint an access token + verify
     call each. Real PayPal deliveries always carry all five
     transmission headers and a JSON body. */
  for (const name of ['paypal-auth-algo', 'paypal-cert-url', 'paypal-transmission-id',
    'paypal-transmission-sig', 'paypal-transmission-time']) {
    if (!headers.get(name)?.trim()) return false;
  }
  let event: unknown;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return false;
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  for (const settings of candidates) {
    try {
      const token = await fetchPaypalAccessToken(settings);
      const res = await fetch(`${paypalBaseUrl(settings.mode)}/v1/notifications/verify-webhook-signature`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          auth_algo: headers.get('paypal-auth-algo') ?? '',
          cert_url: headers.get('paypal-cert-url') ?? '',
          transmission_id: headers.get('paypal-transmission-id') ?? '',
          transmission_sig: headers.get('paypal-transmission-sig') ?? '',
          transmission_time: headers.get('paypal-transmission-time') ?? '',
          webhook_id: settings.webhook_id,
          webhook_event: event,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const data = (await res.json()) as { verification_status?: string };
      if (res.ok && data.verification_status === 'SUCCESS') return true;
    } catch { /* try the previous configuration */ }
  }
  return false;
}

interface PaypalWebhookEvent {
  id?: string;
  event_type?: string;
  create_time?: string;
  resource?: {
    id?: string;
    status?: string;
    custom_id?: string;
    dispute_id?: string;
    reason?: string;
    amount?: { currency_code?: string; value?: string };
    supplementary_data?: { related_ids?: { order_id?: string } };
    links?: Array<{ rel?: string; href?: string }>;
    disputed_transactions?: Array<{
      seller_transaction_id?: string;
      amount?: { currency_code?: string; value?: string };
    }>;
    dispute_outcome?: { outcome_code?: string };
  };
}

function getPaypalCheckoutOrderByCapture(captureId: string) {
  if (!captureId) return undefined;
  return database().query<PaypalCheckoutOrder, [string]>(`
    SELECT paypal_order_id, invoice_id, account_id, invoice_amount, currency,
      amount_value, mode, status, capture_id, capture_value, capture_payload
    FROM paypal_checkout_orders
    WHERE capture_id = ?
  `).get(captureId);
}

/* Hunt75: dispute / refund / reversal events were acked and dropped —
   money could leave PayPal after an invoice settled with no admin
   visibility, and a later ticket refund could pay the customer a
   second time. Record them in the existing reconciliation queue for
   manual handling only: no auto-lock, clawback, fee, or invoice
   change (that policy is still the user's decision, comp42). The
   stored payload is a trimmed summary — dispute resources carry buyer
   contact details the queue does not need. */
function recordPaypalMoneyOutHold(event: PaypalWebhookEvent, reason: string): GatewayWebhookOutcome {
  const resource = event.resource ?? {};
  const relatedOrderId = String(resource.supplementary_data?.related_ids?.order_id ?? '').trim();
  const captureCandidates = [
    ...(resource.disputed_transactions ?? []).map((tx) => String(tx.seller_transaction_id ?? '').trim()),
    ...(resource.links ?? []).map((link) => /\/captures\/([^/?#]+)/.exec(link.href ?? '')?.[1] ?? ''),
    String(resource.id ?? '').trim(),
  ].filter(Boolean);
  let order = relatedOrderId ? getPaypalCheckoutOrder(relatedOrderId) : undefined;
  if (!order) {
    for (const candidate of captureCandidates) {
      order = getPaypalCheckoutOrderByCapture(candidate);
      if (order) break;
    }
  }
  const customInvoiceId = String(resource.custom_id ?? '').trim();
  const invoice = order
    ? getAdminInvoiceById(order.invoice_id)
    : customInvoiceId ? getAdminInvoiceById(customInvoiceId) : null;
  if (!order && !invoice) {
    // No known order/invoice = no VND amount to queue (foreign app on
    // the same webhook, or a capture we never recorded). Log, ack.
    log.warn('paypal.money_out_unmatched', { eventType: event.event_type ?? '', reason });
    return { ok: true, status: 200, ignored: reason };
  }
  const baseVnd = order?.invoice_amount ?? invoice?.amount ?? 0;
  const eventAmount = resource.amount ?? resource.disputed_transactions?.[0]?.amount;
  let amountVnd = baseVnd;
  if (order && eventAmount?.value && eventAmount.currency_code === order.currency) {
    const part = paypalAmountMinor(eventAmount.value, order.currency);
    const whole = paypalAmountMinor(order.capture_value ?? order.amount_value, order.currency);
    if (part !== null && whole !== null && whole > 0n && part < whole) {
      amountVnd = Math.max(1, Math.floor(baseVnd * (Number(part) / Number(whole))));
    }
  }
  const disputeId = String(resource.dispute_id ?? '').trim();
  const externalId = disputeId
    ? `paypal-dispute:${disputeId}`
    : `paypal-money-out:${String(resource.id ?? event.id ?? reason).trim()}`;
  const captureId = order?.capture_id ?? captureCandidates[0] ?? '';
  const holdId = recordPaymentReconciliationHold({
    provider: 'paypal',
    externalId,
    amount: Math.max(1, amountVnd),
    invoiceNumbers: invoice ? [invoice.number] : [],
    reason,
    payload: JSON.stringify({
      event_type: event.event_type ?? '',
      create_time: event.create_time ?? '',
      resource: {
        id: captureId,
        custom_id: invoice?.number ?? customInvoiceId,
        status: resource.status ?? '',
        dispute_id: disputeId,
        dispute_reason: String(resource.reason ?? '').slice(0, 120),
        outcome_code: resource.dispute_outcome?.outcome_code ?? '',
        amount: eventAmount ?? null,
      },
    }),
  });
  return { ok: true, status: 200, ignored: reason, reconciliationHoldId: holdId };
}

export function processPaypalWebhook(event: PaypalWebhookEvent): GatewayWebhookOutcome {
  const moneyOutReasons: Record<string, string> = {
    'CUSTOMER.DISPUTE.CREATED': 'paypal_dispute_created',
    'CUSTOMER.DISPUTE.UPDATED': 'paypal_dispute_updated',
    'CUSTOMER.DISPUTE.RESOLVED': 'paypal_dispute_resolved',
    'PAYMENT.CAPTURE.REFUNDED': 'paypal_capture_refunded',
    'PAYMENT.CAPTURE.REVERSED': 'paypal_capture_reversed',
  };
  const moneyOutReason = moneyOutReasons[event.event_type ?? ''];
  if (moneyOutReason) return recordPaypalMoneyOutHold(event, moneyOutReason);
  if (event.event_type !== 'PAYMENT.CAPTURE.COMPLETED') {
    return { ok: true, status: 200, ignored: event.event_type ?? 'unhandled_event' };
  }
  const captureId = String(event.resource?.id ?? '').trim();
  const paypalOrderId = String(event.resource?.supplementary_data?.related_ids?.order_id ?? '').trim();
  const invoiceId = String(event.resource?.custom_id ?? '').trim();
  if (!captureId || !paypalOrderId || event.resource?.status !== 'COMPLETED') {
    return { ok: true, status: 200, ignored: 'invalid_capture_resource' };
  }

  const order = getPaypalCheckoutOrder(paypalOrderId);
  if (!order) {
    // Completed capture with no local checkout row is still money at
    // PayPal; park it (amount unknown in VND, payload carries the
    // capture value) instead of ack-dropping it.
    log.warn('paypal.capture_order_not_found', { captureId });
    const holdId = recordPaymentReconciliationHold({
      provider: 'paypal',
      externalId: `paypal-capture:${captureId}`,
      amount: 1,
      invoiceNumbers: [],
      reason: 'paypal_capture_order_not_found',
      payload: JSON.stringify(event),
    });
    return { ok: true, status: 200, ignored: 'paypal_order_not_found', reconciliationHoldId: holdId };
  }
  /* Hunt75: a completed capture is money received at PayPal. Every
     branch below that cannot settle it must park it in the admin
     reconciliation queue (like SePay unmatched money), not ack-drop. */
  const invoiceForHold = getAdminInvoiceById(order.invoice_id);
  const holdCapture = (reason: string) => recordPaymentReconciliationHold({
    provider: 'paypal',
    externalId: `paypal-capture:${captureId}`,
    amount: Math.max(1, order.invoice_amount),
    invoiceNumbers: invoiceForHold ? [invoiceForHold.number] : [],
    reason,
    payload: JSON.stringify(event),
  });
  // H4 + B1: settle/hold follows the ORDER's mode, not the current
  // configuration — a capture made before a mode switch/disable still
  // settles; only a sandbox capture in production is held.
  if (paypalSandboxBlockedInProduction(order.mode)) {
    const holdId = recordPaymentReconciliationHold({
      provider: 'paypal',
      externalId: `paypal-capture:${captureId}`,
      amount: order.invoice_amount,
      invoiceNumbers: invoiceForHold ? [invoiceForHold.number] : [],
      reason: 'paypal_sandbox_in_production',
      payload: JSON.stringify(event),
    });
    return { ok: true, status: 200, ignored: 'paypal_sandbox_in_production', reconciliationHoldId: holdId };
  }
  if (invoiceId && invoiceId !== order.invoice_id) {
    const holdId = holdCapture('paypal_capture_invoice_mismatch');
    return { ok: true, status: 200, ignored: 'invoice_mismatch', reconciliationHoldId: holdId };
  }
  const invoice = invoiceForHold;
  if (!invoice || invoice.is_demo) {
    const holdId = holdCapture('paypal_capture_invoice_missing');
    return { ok: true, status: 200, ignored: 'invoice_not_found', reconciliationHoldId: holdId };
  }
  if (invoice.account_id !== order.account_id || order.invoice_amount <= 0 || order.invoice_amount > invoice.amount) {
    const holdId = holdCapture('paypal_capture_invoice_changed');
    return { ok: true, status: 200, ignored: 'invoice_changed', reconciliationHoldId: holdId };
  }

  const capture: PaypalCapture = {
    id: captureId,
    status: 'COMPLETED',
    amount: {
      currency_code: event.resource?.amount?.currency_code ?? '',
      value: event.resource?.amount?.value ?? '',
    },
  };
  if (!paypalCaptureMeetsQuote(capture, order)) {
    const holdId = holdCapture('paypal_capture_amount_mismatch');
    return { ok: true, status: 200, ignored: 'amount_or_currency_mismatch', reconciliationHoldId: holdId };
  }
  if (order.status === 'captured' && order.capture_id !== captureId) {
    const holdId = holdCapture('paypal_capture_order_mismatch');
    return { ok: true, status: 200, ignored: 'capture_order_mismatch', reconciliationHoldId: holdId };
  }

  const rawPayload = JSON.stringify(event);
  savePaypalCapture(order, capture, rawPayload);
  const outcome = settlePaypalCapture(order, capture, rawPayload, 'webhook');
  if (!outcome.settled && outcome.reason !== 'duplicate' && outcome.reason !== 'underpaid'
    && outcome.reason !== 'credited_to_wallet' && outcome.reason !== 'guest_refund_hold'
    && outcome.reason !== 'transition_failed_credited') {
    const holdId = holdCapture('paypal_capture_unsettled');
    return { ok: true, status: 200, ...outcome, reconciliationHoldId: holdId };
  }
  resolvePaymentReconciliationHoldByExternal(
    'paypal', `paypal-capture:${captureId}`, 'PayPal capture settled');
  resolvePaymentReconciliationHoldByExternal(
    'paypal', captureId, 'PayPal capture settled');
  return { ok: true, status: 200, ...outcome };
}

export async function createSepayBankQr(
  invoice: Pick<InvoiceRow, 'number' | 'amount'>,
  settings: SepaySettings = getSepaySettings(),
) {
  const bank = getPaymentSettings();
  const accountNumber = settings.account_number || bank.account_number;
  const accountName = settings.account_name || bank.account_name;
  const banks = listPaymentBanks();
  const matchedBank = banks.find(
    (item) => item.code.toUpperCase() === settings.bank_code.toUpperCase(),
  ) ?? banks.find((item) => item.bin === bank.bank_bin);
  if (!matchedBank || !accountNumber || !accountName) return null;
  const { VietQR } = await import('vietqr');
  const memo = settings.enabled
    ? sepayPaymentCode(invoice.number, settings.memo_prefix)
    : paymentMemo(invoice.number);
  const result = await new VietQR().genQRCodeBase64({
    bank: matchedBank.bin,
    accountName,
    accountNumber,
    amount: String(invoice.amount),
    memo,
    media: 'png',
  });
  return result.data.code === '00' ? result.data.data.qrDataURL : null;
}

export interface InvoicePaymentQr {
  qr: string | null;
  memo: string;
  bank_name: string;
  account_number: string;
  account_name: string;
  method: 'sepay' | 'manual';
}

/**
 * Build the bank QR for an invoice from its payment snapshot, exactly
 * like the customer invoice page: a ready SePay snapshot wins (snapshot
 * account + memo prefix, current webhook token for readiness), else the
 * manual-bank snapshot fields, each falling back to current settings
 * only when the invoice has no snapshot value. Session/guest QR routes
 * previously always used the live manual bank settings, so after an
 * account rotation their QR pointed at a different account/memo than
 * the snapshot the SePay webhook matches against.
 */
export async function createInvoicePaymentQr(
  invoice: Pick<InvoiceRow,
    'number' | 'amount' | 'payment_bank_name' | 'payment_bank_bin'
    | 'payment_account_number' | 'payment_account_name' | 'payment_note'
    | 'payment_sepay_snapshot_version' | 'payment_sepay_enabled'
    | 'payment_sepay_bank_code' | 'payment_sepay_bank_name'
    | 'payment_sepay_account_number' | 'payment_sepay_account_name'
    | 'payment_sepay_memo_prefix'>,
  amount: number = invoice.amount,
): Promise<InvoicePaymentQr> {
  const currentSepay = getSepaySettings();
  const hasSepaySnapshot = invoice.payment_sepay_snapshot_version === 1
    && invoice.payment_sepay_enabled === 1;
  const sepaySettings: SepaySettings = hasSepaySnapshot ? {
    ...currentSepay,
    enabled: true,
    bank_code: invoice.payment_sepay_bank_code ?? '',
    bank_name: invoice.payment_sepay_bank_name ?? '',
    account_number: invoice.payment_sepay_account_number ?? '',
    account_name: invoice.payment_sepay_account_name ?? '',
    memo_prefix: invoice.payment_sepay_memo_prefix || 'MH',
  } : currentSepay;
  if (isSepayPaymentReady(sepaySettings)) {
    return {
      qr: await createSepayBankQr({ number: invoice.number, amount }, sepaySettings),
      memo: sepayPaymentCode(invoice.number, sepaySettings.memo_prefix),
      bank_name: sepaySettings.bank_name,
      account_number: sepaySettings.account_number,
      account_name: sepaySettings.account_name,
      method: 'sepay',
    };
  }
  const currentManual = getPaymentSettings();
  const manual = {
    bank_name: invoice.payment_bank_name ?? currentManual.bank_name,
    bank_bin: invoice.payment_bank_bin ?? currentManual.bank_bin,
    account_number: invoice.payment_account_number ?? currentManual.account_number,
    account_name: invoice.payment_account_name ?? currentManual.account_name,
    note: invoice.payment_note ?? currentManual.note,
  };
  return {
    qr: await createPaymentQr({ number: invoice.number, amount }, manual),
    memo: paymentMemo(invoice.number),
    bank_name: manual.bank_name,
    account_number: manual.account_number,
    account_name: manual.account_name,
    method: 'manual',
  };
}
