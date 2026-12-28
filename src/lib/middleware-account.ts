/**
 * Which paths need `locals.account` loaded by middleware (bughunt4 H2).
 *
 * Every API route may read the signed-in account (recipes, code env,
 * coupons, sessions, panel, …), so account loading covers all of /api/*
 * except the signature-verified payment webhooks and the public health
 * probe. Page areas that gate on auth (admin/customer/panel/auth pages)
 * are included as before.
 */
export function pathNeedsAccount(path: string, isServerCallback = false): boolean {
  if (isServerCallback) return false;
  if (/^\/(?:admin|customer|panel)(?:\/|$)/.test(path)) return true;
  if (path === '/admin-otp') return true;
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

/** Signed Mica Agent -> panel wake callback (bughunt6 M1): the agent's
 *  fetch sends no Origin header, so without this exemption middleware
 *  403'd every callback before the handler's fail-closed HMAC +
 *  timestamp + nonce + service-belongs-to-node checks could run, and
 *  node wake mode was dead end-to-end. Exact path only. */
export function isAgentWakeCallbackPath(path: string): boolean {
  return /^\/api\/agent\/wake\/?$/.test(path);
}

/** Every server-to-server callback exempt from the browser Origin check
 *  and from session-account loading. Each handler authenticates by
 *  signature instead; nothing here weakens browser CSRF protection. */
export function isServerToServerCallbackPath(path: string): boolean {
  return isPaymentWebhookPath(path) || isAgentWakeCallbackPath(path);
}
