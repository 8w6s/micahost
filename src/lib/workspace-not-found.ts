// Unknown customer/admin section (typo, stale bookmark): a plain-text
// 404 is a dead end with no way back. Render a minimal page in the
// workspace's own dark surface with links back to the area home and
// the public site. Plain copy, no new design system.
export function workspaceNotFound(lang: 'vi' | 'en', area: 'customer' | 'admin'): Response {
  const en = lang === 'en';
  const title = en ? 'Page not found' : 'Không tìm thấy trang';
  const body = en
    ? 'This link may be old or mistyped. Your account and services are unchanged.'
    : 'Đường dẫn này có thể đã cũ hoặc gõ sai. Tài khoản và dịch vụ của bạn vẫn nguyên.';
  const homeHref = area === 'admin' ? '/admin/' : '/customer/';
  const homeLabel = area === 'admin'
    ? (en ? 'Back to admin overview' : 'Về tổng quan quản trị')
    : (en ? 'Back to your account' : 'Về khu vực khách hàng');
  const siteLabel = en ? 'Micahost home' : 'Trang chủ Micahost';
  const html = `<!doctype html>
<html lang="${lang}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex"><title>${title} — Micahost</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#050507;color:#f4f4f5;font-family:system-ui,sans-serif;padding:24px;box-sizing:border-box}main{max-width:420px}h1{font-size:28px;margin:0 0 12px}p{color:#a1a1aa;line-height:1.6;margin:0 0 24px}a{display:inline-flex;align-items:center;min-height:44px;padding:0 18px;border-radius:10px;background:#fff;color:#09090b;font-weight:600;text-decoration:none;margin:0 8px 8px 0}a.secondary{background:transparent;color:#f4f4f5;border:1px solid #3f3f46}a:focus-visible{outline:2px solid #38bdf8;outline-offset:2px}</style>
</head>
<body><main><h1>${title}</h1><p>${body}</p><a href="${homeHref}">${homeLabel}</a><a class="secondary" href="/">${siteLabel}</a></main></body>
</html>`;
  return new Response(html, { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } });
}
