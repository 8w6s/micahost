import { isConfiguredCoinUsdRate, isConfiguredFxRate } from './payment-rates';
import { isProductionEnv } from './env-validation';

type CryptoPaymentSettings = {
  enabled?: boolean;
  mode?: string;
  default_fiat?: string;
  fx_rates?: Partial<Record<string, number>>;
  coin_usd_rates?: Record<string, number>;
  nowpayments_api_key?: string | null;
  nowpayments_ipn_secret?: string | null;
  wallets?: Array<{ coinId?: string; symbol?: string; enabled?: boolean; address?: string | null }>;
};

type PaypalPaymentSettings = {
  enabled?: boolean;
  mode?: string;
  currency?: string;
  fx_rates?: Partial<Record<string, number>>;
  client_id?: string | null;
  client_secret?: string | null;
};

function cryptoMode(settings: CryptoPaymentSettings) {
  return settings.mode === 'nowpayments' || settings.mode === 'both' ? settings.mode : 'direct';
}

function hasFxRate(rates: Partial<Record<string, number>> | undefined, fiat: string) {
  const currency = fiat === 'VND' ? 'USD' : fiat;
  return isConfiguredFxRate(currency, rates?.[currency]);
}

type SepayPaymentSettings = {
  enabled?: boolean;
  account_number?: string | null;
  account_name?: string | null;
  bank_code?: string | null;
  webhook_token?: string | null;
};

export function isSepayPaymentReady(settings?: SepayPaymentSettings | null) {
  return Boolean(
    settings?.enabled &&
    typeof settings.account_number === 'string' && settings.account_number.trim() &&
    typeof settings.account_name === 'string' && settings.account_name.trim() &&
    typeof settings.bank_code === 'string' && settings.bank_code.trim() &&
    typeof settings.webhook_token === 'string' && settings.webhook_token.trim().length >= 12,
  );
}

export function isCryptoDirectPaymentReady(settings?: CryptoPaymentSettings | null) {
  if (!settings?.enabled || cryptoMode(settings) === 'nowpayments' || !Array.isArray(settings.wallets)) return false;
  const fiat = settings.default_fiat ?? 'USD';
  if (!hasFxRate(settings.fx_rates, fiat) || !hasFxRate(settings.fx_rates, 'USD')) return false;
  return settings.wallets.some((wallet) => {
    const address = wallet?.address?.trim() ?? '';
    const symbol = wallet?.symbol?.trim() || wallet?.coinId?.split('-')[0]?.toUpperCase() || '';
    return wallet?.enabled && address.length >= 12 && isConfiguredCoinUsdRate(symbol, settings.coin_usd_rates?.[symbol]);
  });
}

export function isNowPaymentsReady(settings?: CryptoPaymentSettings | null) {
  if (!settings?.enabled || cryptoMode(settings) === 'direct') return false;
  const fiat = settings.default_fiat ?? 'USD';
  return Boolean(settings.nowpayments_api_key?.trim() && settings.nowpayments_ipn_secret?.trim() && hasFxRate(settings.fx_rates, fiat));
}

export function isCryptoPaymentReady(settings?: CryptoPaymentSettings | null) {
  return isCryptoDirectPaymentReady(settings) || isNowPaymentsReady(settings);
}

export function isPaypalPaymentReady(
  settings?: PaypalPaymentSettings | null,
  env: Record<string, string | undefined> = process.env,
) {
  const fiat = settings?.currency ?? '';
  // Bughunt16: PayPal does not support VND; legacy/hand-edited settings
  // must not report ready (order creation would be rejected by PayPal).
  if (!['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'CAD', 'SGD'].includes(fiat)) return false;
  // H4: sandbox không hiện ở checkout production.
  const production = isProductionEnv(env);
  if (production && settings?.mode !== 'live') return false;
  return Boolean(settings?.enabled && settings.client_id?.trim() && settings.client_secret?.trim() && fiat && hasFxRate(settings.fx_rates, fiat));
}
