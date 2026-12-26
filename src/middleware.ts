import { defineMiddleware } from 'astro:middleware';
import { dashboard, hasStaffPermission, isFullAdmin } from '../server/accounts';
import { demoPreviewBlocked } from '../server/demo-guard';
import { safeCheckoutDestination } from './lib/checkout';
import { currentAccount } from './lib/session';
import { isServerToServerCallbackPath, pathNeedsAccount } from './lib/middleware-account';
import { bodyCapForPath, withBodyCap } from '../server/http-body';
import { assertProductionEnv } from '../server/env-validation';
import { createLogger, resolveRequestId, runWithRequestId } from '../server/logger';
import { normalizeRoute, recordHttpRequest } from '../server/metrics';

const log = createLogger({ component: 'web' });

/* M12: web process asserts production env too (not only the API process /
   systemd ExecStartPre). Skipped during `astro build`, which imports
   middleware without production secrets present. */
if (!process.argv.some((arg) => arg === 'build' || arg.endsWith('astro'))) {
  for (const warning of assertProductionEnv()) {
    log.warn('env-check.warning', { warning });
  }
}

const legacyPaths: Array<[string, string]> = [
  ['/khach-hang/ho-tro-moi', '/customer/support/new'],
  ['/khach-hang/mua-server', '/customer/order'],
  ['/khach-hang/don-hang', '/customer/orders'],
  ['/khach-hang/dich-vu', '/customer/services'],
  ['/khach-hang/hoa-don', '/customer/invoices'],
  ['/khach-hang/vi', '/customer/wallet'],
  ['/khach-hang/ho-tro', '/customer/support'],
  ['/khach-hang/tai-khoan', '/customer/account'],
  ['/quan-tri/goi-dich-vu', '/admin/products'],
  ['/quan-tri/don-hang', '/admin/orders'],
  ['/quan-tri/hoa-don', '/admin/invoices'],
  ['/quan-tri/dich-vu', '/admin/services'],
  ['/quan-tri/ho-tro', '/admin/support'],
  ['/quan-tri/cai-dat', '/admin/settings'],
  ['/quan-tri/tai-khoan', '/admin/account'],
  ['/customer/ho-tro-moi', '/customer/support/new'],
  ['/customer/mua-server', '/customer/order'],
  ['/customer/don-hang', '/customer/orders'],
  ['/customer/dich-vu', '/customer/services'],
  ['/customer/hoa-don', '/customer/invoices'],
  ['/customer/vi', '/customer/wallet'],
  ['/customer/ho-tro', '/customer/support'],
  ['/customer/tai-khoan', '/customer/account'],
  ['/admin/goi-dich-vu', '/admin/products'],
  ['/admin/ma-giam-gia', '/admin/coupons'],
  ['/admin/don-hang', '/admin/orders'],
  ['/admin/hoa-don', '/admin/invoices'],
  ['/admin/dich-vu', '/admin/services'],
  ['/admin/ha-tang', '/admin/infrastructure'],
  ['/admin/nhat-ky', '/admin/audit'],
  ['/admin/ho-tro', '/admin/support'],
  ['/admin/cai-dat', '/admin/settings'],
  ['/admin/tai-khoan', '/admin/account'],
  ['/quan-tri/ma-giam-gia', '/admin/coupons'],
  ['/quan-tri/nhat-ky', '/admin/audit'],
  ['/quan-tri/ha-tang', '/admin/infrastructure'],
  ['/cua-hang', '/services'],
  ['/dang-nhap', '/login'],
  ['/dang-ky', '/register'],
  ['/quen-mat-khau', '/forgot-password'],
  ['/dat-lai-mat-khau', '/reset-password'],
  ['/khach-hang', '/customer'],
  ['/quan-tri', '/admin'],
];

function remapPath(path: string, aliases: Array<[string, string]>) {
  const match = aliases.find(([from]) => path === from || path.startsWith(`${from}/`));
  return match ? `${match[1]}${path.slice(match[0].length)}` : '';
}

const TOKEN_PATH = /^\/(?:wake\/|sessions\/guest\/|api\/wake\/|api\/sessions\/guest\/|customer\/sessions\/join\/)/;
function applyTokenHeaders(pathname: string, response: Response): Response {
  // L5: token-bearing URLs must not leak via Referer or sit in caches.
  if (TOKEN_PATH.test(pathname)) {
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('Cache-Control', 'no-store');
  }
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
  const canonicalPath = remapPath(path, legacyPaths);
  if (canonicalPath) {
    return context.redirect(`${canonicalPath}${trailingSlash ? '/' : ''}${context.url.search}`, 308);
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
    if (account) response.headers.set('Cache-Control', 'private, no-store');
    return applyTokenHeaders(context.url.pathname, response);
  }

  let response: Response;
  if ((admin || customer || panel) && !publicPanelPreview && !publicJoinPreview && !account) {
    const next = customer && path === '/customer/order'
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
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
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
      throw error;
    }
    try { response.headers.set('x-request-id', requestId); } catch { /* immutable headers */ }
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
