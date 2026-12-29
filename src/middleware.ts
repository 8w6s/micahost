import { defineMiddleware } from 'astro:middleware';
import { adminOtpEmergencyDisabled, dashboard, hasStaffPermission, isFullAdmin, recordAdminOtpEmergencyBypass, sessionCanAccessAdmin } from '../server/accounts';
import { demoPreviewBlocked } from '../server/demo-guard';
import { safeCheckoutDestination } from './lib/checkout';
import { currentAccount, currentSessionToken } from './lib/session';
import { isServerToServerCallbackPath, pathNeedsAccount } from './lib/middleware-account';
import { legacyRedirect } from './lib/routes';
import { isNoindexPath } from './lib/seo';
import { isDemoPreviewPath } from '../server/demo-guard';
import { bodyCapForPath, withBodyCap } from '../server/http-body';
import { assertProductionEnv } from '../server/env-validation';
import { createLogger, resolveRequestId, runWithRequestId } from '../server/logger';
import { normalizeRoute, recordHttpRequest } from '../server/metrics';
import { checkpointAndCloseDatabase, drainWithBudget, emailDrainTask } from '../server/shutdown';

const log = createLogger({ component: 'web' });
const emergencyBypassAudited = new Set<string>();

/* M12: web process asserts production env too (not only the API process /
   systemd ExecStartPre). Skipped during `astro build`, which imports
   middleware without production secrets present. */
if (!process.argv.some((arg) => arg === 'build' || arg.endsWith('astro'))) {
  for (const warning of assertProductionEnv()) {
    log.warn('env-check.warning', { warning });
  }
}

/* Đợt 23: the Astro standalone web process had no signal handler —
   SIGTERM cut queued customer mail, the in-memory email buffers and
   left the WAL uncheckpointed. Drain mail inside ~8s, flush buffers,
   checkpoint + close the DB, then exit; hard cap 10s, second signal
   forces exit. Registered once per process (dev reloads re-import
   middleware) and never during `astro build`. Schedulers live in
   the API process, so there are no intervals to clear here. */
const shutdownFlag = globalThis as { __micahostWebShutdown?: boolean };
if (!shutdownFlag.__micahostWebShutdown
  && !process.argv.some((arg) => arg === 'build' || arg.endsWith('astro'))) {
  shutdownFlag.__micahostWebShutdown = true;
  let webShuttingDown = false;
  const webShutdown = (signal: string) => {
    if (webShuttingDown) process.exit(1);
    webShuttingDown = true;
    log.info('web.shutdown', { signal });
    setTimeout(() => process.exit(1), 10_000).unref?.();
    void (async () => {
      const drained = await drainWithBudget([emailDrainTask()], 8_000);
      if (drained.timedOut.length || drained.failed.length) {
        log.warn('web.shutdown.drain-incomplete', { ...drained });
      }
      checkpointAndCloseDatabase();
      process.exit(0);
    })();
  };
  process.once('SIGTERM', () => webShutdown('SIGTERM'));
  process.once('SIGINT', () => webShutdown('SIGINT'));
}

const TOKEN_PATH = /^\/(?:wake\/|sessions\/(?:guest|join)\/|api\/wake\/|api\/sessions\/guest\/|customer\/sessions\/join\/|reset-password(?:\/|$))/;
function applyTokenHeaders(pathname: string, response: Response): Response {
  // L5: token-bearing URLs must not leak via Referer or sit in caches.
  if (TOKEN_PATH.test(pathname)) {
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('Cache-Control', 'no-store');
  }
  return response;
}

/* Baseline browser policy on EVERY response (pages, APIs, redirects,
   errors, static assets), not only HTML/account paths: early returns
   (413/403/308/demo-404) and non-HTML answers used to ship without
   nosniff/frame/referrer protection when reached without Caddy.
   HTML keeps inline script/style (Astro UI) but default-src 'self'
   fails closed for anything not listed; non-HTML gets
   default-src 'none' + sandbox so a sniffed/uploaded document can
   never execute in this origin. Route-set stricter headers win. */
const PERMISSIONS_POLICY = 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), '
  + 'magnetometer=(), microphone=(), payment=(), usb=(), interest-cohort=(), '
  + 'fullscreen=(self), clipboard-write=(self)';
function applyBaselineHeaders(response: Response): Response {
  try {
    const headers = response.headers;
    const type = headers.get('content-type') ?? '';
    if (!headers.has('Content-Security-Policy')) {
      headers.set('Content-Security-Policy', type.includes('text/html')
        ? "default-src 'self'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; "
          + "style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; "
          + "frame-ancestors 'none'; img-src 'self' data: blob:; media-src 'self' data: blob:; "
          + "font-src 'self' data:; connect-src 'self' https://challenges.cloudflare.com; "
          + "frame-src https://challenges.cloudflare.com; worker-src 'self' blob:; "
          + "manifest-src 'self'; form-action 'self'"
        : "default-src 'none'; sandbox");
    }
    if (!headers.has('X-Content-Type-Options')) headers.set('X-Content-Type-Options', 'nosniff');
    if (!headers.has('X-Frame-Options')) headers.set('X-Frame-Options', 'DENY');
    if (!headers.has('Referrer-Policy')) headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (!headers.has('Permissions-Policy')) headers.set('Permissions-Policy', PERMISSIONS_POLICY);
    if (process.env.MICAHOST_ORIGIN?.startsWith('https://')
      && !headers.has('Strict-Transport-Security')) {
      headers.set('Strict-Transport-Security', 'max-age=86400');
    }
  } catch { /* immutable headers */ }
  return response;
}

const handleRequest = defineMiddleware(async (context, next) => {
  /* Body-size caps before any formData()/json() parsing buffers the
     request: ordinary forms are small, the panel file upload and the
     admin .micaup package are the only legitimately large bodies. */
  if (!['GET', 'HEAD', 'OPTIONS'].includes(context.request.method)) {
    const cap = bodyCapForPath(context.url.pathname);
    const declared = context.request.headers.get('content-length');
    if (declared !== null) {
      const length = Number(declared);
      if (!Number.isSafeInteger(length) || length < 0 || length > cap) {
        return new Response('Request body too large', { status: 413 });
      }
    }
    // H11: chunked bodies (no Content-Length) get a streaming byte cap so
    // formData()/json() cannot buffer unbounded input. Declared-length
    // bodies are already capped above and keep the native request (pages
    // may read formData() more than once, which a wrapped stream breaks).
    if (declared === null && context.request.body) {
      context.request = withBodyCap(context.request, cap);
    }
  }

  /*
   * Tunnel ghi đè Host thành địa chỉ loopback. Kiểm tra form theo origin
   * công khai đã cấu hình, không lấy origin từ header proxy do client gửi.
   */
  /* Server-to-server callbacks carry no Origin header: payment webhooks
   (bughunt5 M1: card callback) and the signed agent wake callback
   (bughunt6 M1). Each handler's signature check is fail-closed, so
   exempt exactly those paths from the browser Origin check. */
  const isServerCallback = isServerToServerCallbackPath(context.url.pathname);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(context.request.method) && !isServerCallback) {
    const origin = process.env.MICAHOST_ORIGIN ?? context.url.origin;
    const requestOrigin = context.request.headers.get('origin');
    const localDevOrigin = import.meta.env.DEV &&
      ['localhost', '127.0.0.1', '[::1]', '::1'].includes(context.url.hostname);
    const sameLocalOrigin = localDevOrigin && requestOrigin === context.url.origin;
    const isTryCloudflareHost = import.meta.env.DEV && /^[a-z0-9-]+\.trycloudflare\.com$/i.test(context.url.hostname);
    const referer = context.request.headers.get('referer');
    const isTryCloudflareDev = import.meta.env.DEV && (
      (typeof requestOrigin === 'string' &&
        /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(requestOrigin) &&
        (context.url.hostname === requestOrigin.slice(8) || ['localhost', '127.0.0.1', '[::1]', '::1'].includes(context.url.hostname))) ||
      (isTryCloudflareHost && (!requestOrigin || requestOrigin === 'null') && (!referer || referer.startsWith(`https://${context.url.hostname}/`)))
    );
    const secFetchSite = context.request.headers.get('sec-fetch-site');
    const sameSiteNullOrigin = requestOrigin === 'null' && secFetchSite === 'same-origin';
    // Production server reports its own origin as localhost even when reached
    // via 127.0.0.1/[::1]; treat loopback spellings on the same port as one
    // origin when no public origin is configured.
    const loopbackHosts = ['localhost', '127.0.0.1', '[::1]', '::1'];
    let sameLoopbackOrigin = false;
    if (!process.env.MICAHOST_ORIGIN && requestOrigin) {
      try {
        const req = new URL(requestOrigin);
        sameLoopbackOrigin = loopbackHosts.includes(req.hostname)
          && loopbackHosts.includes(context.url.hostname)
          && req.port === context.url.port
          && req.protocol === context.url.protocol;
      } catch {}
    }
    if (requestOrigin !== origin && !sameLocalOrigin && !sameLoopbackOrigin && !isTryCloudflareDev && !sameSiteNullOrigin && !(localDevOrigin && requestOrigin === 'null')) {
      return new Response('Forbidden', { status: 403 });
    }
  }

  const path = context.url.pathname.replace(/\/$/, '');
  const trailingSlash = context.url.pathname.endsWith('/');
  const canonicalPath = legacyRedirect(path);
  if (canonicalPath) {
    // Demo previews keep their production 404 semantics even via a legacy
    // alias (/panel/game-servers/demo): never 308 a blocked demo path to
    // its canonical twin, that would confirm the preview exists.
    // L5: check the canonical target too — /game-servers/demo,
    // /customer/panel/servers/demo, /admin/panel/demo must 404 in
    // production, not 308 (which confirms the preview exists).
    if (isDemoPreviewPath(path) || isDemoPreviewPath(canonicalPath)) {
      const demoAccount = currentAccount(context);
      if (demoPreviewBlocked(canonicalPath, {
        role: demoAccount?.role ?? null,
        fullAdmin: demoAccount?.role === 'admin' ? isFullAdmin(demoAccount.id) : false,
      })) {
        return applyTokenHeaders(context.url.pathname, new Response('Not found', {
          status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' },
        }));
      }
    }
    // L5: legacy token URLs (/sessions/join/<code>) get the same
    // no-store/no-referrer headers as canonical token paths.
    return applyTokenHeaders(context.url.pathname,
      applyTokenHeaders(canonicalPath,
        context.redirect(`${canonicalPath}${trailingSlash ? '/' : ''}${context.url.search}`, 308)));
  }

  const admin = /^\/admin(?:\/|$)/.test(path);
  const customer = /^\/customer(?:\/|$)/.test(path);
  const panel = /^\/panel(?:\/|$)/.test(path);
  const publicPanelPreview = ['/panel/servers/demo', '/panel/demo', '/panel/game-servers/demo'].includes(path);
  // M5: link mời buổi chơi hiện ngữ cảnh cho khách chưa đăng nhập trước
  // khi yêu cầu đăng nhập (trang tự xử lý anon; preview chỉ cho buổi còn
  // tham gia được).
  const publicJoinPreview = /^\/customer\/sessions\/join\/[^/]+$/.test(path);
  const panelApi = path.startsWith('/api/panel/');
  const authPage = ['/login', '/register', '/forgot-password', '/reset-password'].includes(path);
  // H2: every API route may read locals.account (recipes/code/coupons
  // were dead because they were missing from this list).
  const needsAccount = pathNeedsAccount(path, isServerCallback);
  const publicPage = !path.startsWith('/api/') && !/\.[a-z0-9]+$/i.test(path);
  if (!needsAccount && !publicPage) return applyTokenHeaders(context.url.pathname, await next());

  const account = currentAccount(context);
  if (account) context.locals.account = account;
  /* Mandatory admin/staff OTP gate (launch blocker): an admin session
     that has not passed the emailed OTP — minted before promotion or
     enrollment, or by password/OAuth under the emergency kill-switch
     being off again — cannot enter the admin area, the staff panel, or
     any API (admin-privileged endpoints are scattered across /api/*,
     so the gate is broad; /api/auth/* stays open for logout + the
     step-up itself). Pages redirect to the enrollment/step-up page,
     APIs answer 403. Customers are never gated here. */
  if (account?.role === 'admin' && !sessionCanAccessAdmin(account)) {
    const gatedPage = admin || panel;
    const gatedApi = path.startsWith('/api/') && !path.startsWith('/api/auth/');
    if (gatedApi) {
      return applyTokenHeaders(context.url.pathname, new Response(
        JSON.stringify({ error: 'admin_otp_required' }),
        { status: 403, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' } },
      ));
    }
    if (gatedPage && !publicPanelPreview) {
      const next = encodeURIComponent(`${context.url.pathname}${context.url.search}`);
      const response = context.redirect(`/admin-otp/?next=${next}`, 303);
      response.headers.set('Cache-Control', 'private, no-store');
      return applyTokenHeaders(context.url.pathname, response);
    }
  }
  if (account?.role === 'admin' && !account.session_otp_verified_at
    && adminOtpEmergencyDisabled() && (admin || panel || path.startsWith('/api/'))) {
    // Emergency kill-switch in use: audit once per session per process.
    const token = currentSessionToken(context) ?? '';
    if (token && !emergencyBypassAudited.has(token)) {
      if (emergencyBypassAudited.size > 1000) emergencyBypassAudited.clear();
      emergencyBypassAudited.add(token);
      try { recordAdminOtpEmergencyBypass(account.id, account.email, `gate:${path}`); } catch { /* audit must not 500 the gate */ }
    }
  }
  // Launch guard: demo panel previews + /ui-kit/ render fabricated data.
  // In production they answer 404 to everyone except a full admin
  // (server/demo-guard.ts); dev/demo hosts keep them open.
  if (demoPreviewBlocked(path, {
    role: account?.role ?? null,
    fullAdmin: account?.role === 'admin' ? isFullAdmin(account.id) : false,
  })) {
    return applyTokenHeaders(context.url.pathname, new Response('Not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' },
    }));
  }
  if (!needsAccount) {
    const response = await next();
    // Perf3: /plan-cards/* is public catalog data with its own
    // private,no-cache + ETag revalidation; the logged-in no-store
    // override would defeat it. It contains no account data.
    if (account && !path.startsWith('/plan-cards/')) {
      response.headers.set('Cache-Control', 'private, no-store');
    }
    /* Sec round4: anonymous public HTML varies by lang/ui cookies and
       catalog state but shipped with no Cache-Control at all — a
       shared cache (CDN cache rule, corporate proxy) could store one
       visitor's variant and serve it to everyone, logged-in users
       included. Explicit private/no-cache keeps revalidation and
       bfcache, forbids shared storage; route-set policies (plan-cards
       ETag fragment) win. Token paths still upgrade to no-store. */
    if (!account && !response.headers.has('Cache-Control')) {
      try {
        response.headers.set('Cache-Control', 'private, no-cache');
        if (!(response.headers.get('Vary') ?? '').toLowerCase().includes('cookie')) {
          response.headers.append('Vary', 'Cookie');
        }
      } catch { /* immutable headers */ }
    }
    return applyTokenHeaders(context.url.pathname, response);
  }

  let response: Response;
  if ((admin || customer || panel) && !publicPanelPreview && !publicJoinPreview && !account) {
    // Bughunt30: any allowlisted customer destination (order, invoice,
    // session, support ticket) survives login; the allowlist decides.
    const next = customer
      ? safeCheckoutDestination(`${context.url.pathname}${context.url.search}`)
      : '';
    response = context.redirect(next ? `/login/?next=${encodeURIComponent(next)}` : '/login/', 303);
  } else if (account && (authPage || (admin && account.role !== 'admin') || (customer && !['customer', 'admin'].includes(account.role)) || (panel && !['customer', 'admin'].includes(account.role)))) {
    response = context.redirect(dashboard(account.role), 303);
  } else if (account?.role === 'admin' && (panel || panelApi) && !publicPanelPreview && !hasStaffPermission(account.id, 2)) {
    response = new Response('Forbidden', { status: 403 });
  } else {
    response = await next();
  }
  /* Modrinth artwork proxy sets its own private cache headers
     (immutable hash-named images); everything else stays no-store. */
  if (path !== '/api/addon-image') {
    response.headers.set('Cache-Control', 'private, no-store');
  }
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  /* Routes with a stricter policy of their own (the artwork proxy's
     no-referrer) keep it (bughunt10 L7). */
  if (!response.headers.has('Referrer-Policy')) {
    response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  }
  if (authPage) {
    response.headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; style-src 'self' 'unsafe-inline'");
  }
  if (process.env.MICAHOST_ORIGIN?.startsWith('https://')) {
    response.headers.set('Strict-Transport-Security', 'max-age=86400');
  }
  return applyTokenHeaders(context.url.pathname, response);
});

/**
 * Observability wrapper: request-id correlation (echoed as
 * x-request-id, present on every log line emitted while handling the
 * request) plus HTTP metrics + a structured access log for API routes.
 * Page routes only get the id header — access-logging every page view
 * would drown the signal; health/metrics polls log at debug.
 */
export const onRequest = defineMiddleware(async (context, next) => {
  const requestId = resolveRequestId(context.request.headers.get('x-request-id'));
  const started = performance.now();
  return runWithRequestId(requestId, async () => {
    let response: Response;
    try {
      response = (await handleRequest(context, next)) as Response;
    } catch (error) {
      log.error('http.request_failed', {
        method: context.request.method,
        route: normalizeRoute(context.url.pathname),
        durationMs: Math.round(performance.now() - started),
        err: error,
      });
      if (!import.meta.env.PROD) throw error;
      response = applyBaselineHeaders(new Response('Internal Server Error', {
        status: 500,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' },
      }));
    }
    try { response.headers.set('x-request-id', requestId); } catch { /* immutable headers */ }
    /* Origin-IP rule: never advertise origin server software. */
    try { response.headers.delete('server'); response.headers.delete('x-powered-by'); } catch { /* immutable headers */ }
    applyBaselineHeaders(response);
    // Prod5: admin/panel/customer/auth/demo/ui-kit/token/API answers
    // (incl. redirects and 404s) are never indexable, meta tag or not.
    if (isNoindexPath(context.url.pathname)) {
      try { response.headers.set('X-Robots-Tag', 'noindex, nofollow'); } catch { /* immutable headers */ }
    }
    if (context.url.pathname.startsWith('/api/')) {
      const durationMs = performance.now() - started;
      recordHttpRequest('web', context.url.pathname, context.request.method,
        response.status, durationMs / 1000);
      const fields = {
        method: context.request.method,
        route: normalizeRoute(context.url.pathname),
        status: response.status,
        durationMs: Math.round(durationMs),
      };
      if (response.status >= 500) log.error('http.request', fields);
      else if (response.status >= 400) log.warn('http.request', fields);
      else if (context.url.pathname === '/api/health' || context.url.pathname === '/api/metrics') {
        log.debug('http.request', fields);
      } else log.info('http.request', fields);
    }
    return response;
  });
});
