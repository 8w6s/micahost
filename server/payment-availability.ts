import { getCryptoSettings, getFxRates, getPaypalSettings, getSepaySettings } from './payments';
import { isCryptoPaymentReady, isPaypalPaymentReady, isSepayPaymentReady } from './payment-readiness';

export function getPaymentAvailability() {
  const fxRates = getFxRates();

  return {
    sepay: isSepayPaymentReady(getSepaySettings()),
    crypto: isCryptoPaymentReady({ ...getCryptoSettings(), fx_rates: fxRates }),
    paypal: isPaypalPaymentReady({ ...getPaypalSettings(), fx_rates: fxRates }),
  };
}
