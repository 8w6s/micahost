/**
 * Which paths need `locals.account` loaded by middleware (bughunt4 H2).
 *
 * Every API route may read the signed-in account (recipes, code env,
 * coupons, sessions, panel, …), so account loading covers all of /api/*
 * except the signature-verified payment webhooks and the public health
 * probe. Page areas that gate on auth (admin/customer/panel/auth pages)
 * are included as before.
 */
export function pathNeedsAccount(path: string, isPaymentWebhook = false): boolean {
  if (isPaymentWebhook) return false;
  if (/^\/(?:admin|customer|panel)(?:\/|$)/.test(path)) return true;
  if (['/login', '/register', '/forgot-password', '/reset-password'].includes(path)) return true;
  if (path === '/api/health') return false;
  return path.startsWith('/api/');
}

/** Server-to-server payment callbacks exempt from the Origin check
 *  (bughunt5 M1: card callback was missing, so middleware 403'd every
 *  provider callback before its fail-closed HMAC check could run).
 *  Signature verification stays in each handler. */
export function isPaymentWebhookPath(path: string): boolean {
  return /^\/api\/payments\/(?:(?:sepay|crypto|paypal)\/webhook|card\/callback)\/?$/.test(path);
}
