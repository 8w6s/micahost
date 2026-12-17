import { getCryptoSettings, getFxRates, getPaypalSettings, getSepaySettings } from './payments';
import { isCryptoPaymentReady, isPaypalPaymentReady, isSepayPaymentReady } from './payment-readiness';
import { getPaymentSettings } from './shop';

export interface PaymentAvailability {
  sepay: boolean;
  vietqr: boolean;
  wallet: boolean;
  crypto: boolean;
  paypal: boolean;
}

export function getPaymentAvailability(): PaymentAvailability {
  const fxRates = getFxRates();
  const sepay = isSepayPaymentReady(getSepaySettings());
  const bank = getPaymentSettings();
  const manualBank = Boolean(bank.bank_name && bank.account_number && bank.account_name);

  return {
    sepay,
    vietqr: sepay || manualBank,
    wallet: true,
    crypto: isCryptoPaymentReady({ ...getCryptoSettings(), fx_rates: fxRates }),
    paypal: isPaypalPaymentReady({ ...getPaypalSettings(), fx_rates: fxRates }),
  };
}
