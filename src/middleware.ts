import { defineMiddleware } from 'astro:middleware';
import { dashboard } from '../server/accounts';
import { currentAccount } from './lib/session';

export const onRequest = defineMiddleware(async (context, next) => {
  /*
   * Tunnel ghi đè Host thành địa chỉ loopback. Kiểm tra form theo origin
   * công khai đã cấu hình, không lấy origin từ header proxy do client gửi.
   */
  if (!['GET', 'HEAD', 'OPTIONS'].includes(context.request.method)) {
    const origin = process.env.MICAHOST_ORIGIN ?? context.url.origin;
    if (context.request.headers.get('origin') !== origin) return new Response('Forbidden', { status: 403 });
  }

  const path = context.url.pathname.replace(/\/$/, '');
  const admin = /^\/quan-tri(?:\/|$)/.test(path);
  const customer = /^\/khach-hang(?:\/|$)/.test(path);
  const authPage = path === '/dang-nhap' || path === '/dang-ky';
  if (!admin && !customer && !authPage && !path.startsWith('/api/auth/')) return next();

  const account = currentAccount(context);
  if (account) context.locals.account = account;
  let response: Response;
  if ((admin || customer) && !account) {
    response = context.redirect('/dang-nhap/', 303);
  } else if (account && (authPage || (admin && account.role !== 'admin') || (customer && account.role !== 'customer'))) {
    response = context.redirect(dashboard(account.role), 303);
  } else {
    response = await next();
  }
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'no-referrer');
  if (authPage) {
    response.headers.set('Content-Security-Policy', "default-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; style-src 'self' 'unsafe-inline'");
  }
  if (process.env.MICAHOST_ORIGIN?.startsWith('https://')) {
    response.headers.set('Strict-Transport-Security', 'max-age=86400');
  }
  return response;
});
