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
