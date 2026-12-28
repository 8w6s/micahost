const checkoutOrigin = 'https://micahost.invalid';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * Allowlist for the post-login `next` return. Every shape the site itself
 * links to with ?next= must survive (hunt16: AuthForm promised a return
 * to order/game/invoice/session, but only join + /customer/order were
 * allowed, so the rest silently landed on the dashboard). Anything not
 * matched exactly is dropped — never an open redirect.
 */
export function safeCheckoutDestination(value: string) {
  if (!value.startsWith('/') || value[1] === '/' || value[1] === '\\') return '';

  let target: URL;
  try {
    target = new URL(value, checkoutOrigin);
  } catch {
    return '';
  }
  if (target.origin !== checkoutOrigin) return '';
  const path = target.pathname;

  /* Link mời buổi chơi: chỉ đúng dạng /customer/sessions/join/<MÃ>/, không query/hash.
     L5: preview normalizes case/dashes, so accept those spellings here
     too and canonicalize to the uppercase code instead of dropping
     `next` after login. */
  const joinMatch = /^\/customer\/sessions\/join\/([A-Za-z0-9-]{8,12})\/?$/.exec(path);
  if (joinMatch && !target.search && !target.hash) {
    const code = joinMatch[1].replace(/-/g, '').toUpperCase();
    if (/^[A-Z0-9]{8}$/.test(code)) return `/customer/sessions/join/${code}/`;
    return '';
  }

  // Plain internal returns (no query; hash only where the site links one).
  if (!target.search) {
    const plain: Array<[RegExp, string]> = [
      [/^\/games\/([a-z0-9-]{1,80})\/?$/, 'games'],
      [/^\/code\/?$/, 'code'],
      [/^\/customer\/invoices\/?$/, 'invoices'],
      [new RegExp(`^/customer/invoices/(${UUID})/?$`, 'i'), 'invoice'],
      [/^\/customer\/sessions\/?$/, 'sessions'],
      [new RegExp(`^/customer/sessions/(${UUID})/?$`, 'i'), 'session'],
      // Bughunt30: refund/support claim path must survive login.
      [/^\/customer\/support\/?$/, 'support'],
      [/^\/customer\/support\/new\/?$/, 'support-new'],
      [/^\/customer\/support\/(\d{1,12})\/?$/, 'support-ticket'],
    ];
    for (const [pattern, kind] of plain) {
      const match = pattern.exec(path);
      if (!match) continue;
      if (kind === 'games') {
        if (target.hash && target.hash !== '#presets') return '';
        return `/games/${match[1]}/${target.hash}`;
      }
      if (kind === 'code') {
        if (target.hash && target.hash !== '#egg') return '';
        return `/code/${target.hash}`;
      }
      if (target.hash) return '';
      if (kind === 'invoices') return '/customer/invoices/';
      if (kind === 'invoice') return `/customer/invoices/${match[1]}/`;
      if (kind === 'sessions') return '/customer/sessions/';
      if (kind === 'support') return '/customer/support/';
      if (kind === 'support-new') return '/customer/support/new/';
      if (kind === 'support-ticket') return `/customer/support/${match[1]}/`;
      return `/customer/sessions/${match[1]}/`;
    }
  }

  // Recipe detail, optionally pinned to a version.
  const recipeMatch = new RegExp(`^/recipes/(${UUID})/?$`, 'i').exec(path);
  if (recipeMatch && !target.hash) {
    const version = target.searchParams.get('version');
    const keys = [...target.searchParams.keys()];
    if (keys.length === 0) return `/recipes/${recipeMatch[1]}/`;
    if (keys.length === 1 && version && /^\d{1,6}$/.test(version)) {
      return `/recipes/${recipeMatch[1]}/?version=${version}`;
    }
    return '';
  }

  const checkoutPaths = ['/customer/order', '/customer/order/', '/khach-hang/mua-server', '/khach-hang/mua-server/'];
  const orderPaths = ['/order', '/order/'];
  const isOrder = orderPaths.includes(path);
  if ((!checkoutPaths.includes(path) && !isOrder) || target.hash) return '';

  const paramAliases = new Map([['loai', 'type'], ['goi', 'plan'], ['ky', 'term']]);
  const params = new URLSearchParams();
  for (const [key, item] of target.searchParams) {
    const name = paramAliases.get(key) ?? key;
    if (!['type', 'plan', 'term', 'location', 'os', 'coupon'].includes(name) || params.has(name)) return '';
    params.set(name, item);
  }

  if (params.has('type') && !['hosting', 'vps', 'game', 'code'].includes(params.get('type')!)) return '';
  if (params.has('plan') && !/^[a-z0-9-]{1,60}$/i.test(params.get('plan')!)) return '';
  if (params.has('term') && !['1', '3', '6', '12'].includes(params.get('term')!)) return '';
  if (params.has('coupon') && !/^[a-z0-9_-]{1,32}$/i.test(params.get('coupon')!)) return '';
  for (const textKey of ['location', 'os'] as const) {
    const val = params.get(textKey);
    if (val !== null && (val.length < 1 || val.length > 60 || [...val].some((char) => {
      const code = char.charCodeAt(0);
      return code < 32 || code === 127 || char === '<' || char === '>';
    }))) return '';
  }

  const query = params.toString();
  const base = isOrder ? '/order/' : '/customer/order/';
  return `${base}${query ? `?${query}` : ''}`;
}

/** Return destination inside the admin area (OTP step-up `next`).
 *  Only plain /admin paths — no query/hash, no protocol-relative. */
export function safeAdminDestination(value: string): string {
  if (!/^\/admin(?:\/[A-Za-z0-9/_-]*)?\/?$/.test(value)) return '';
  return value.endsWith('/') ? value : `${value}/`;
}
