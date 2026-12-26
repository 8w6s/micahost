const checkoutOrigin = 'https://micahost.invalid';

export function safeCheckoutDestination(value: string) {
  if (!value.startsWith('/')) return '';

  let target: URL;
  try {
    target = new URL(value, checkoutOrigin);
  } catch {
    return '';
  }

  /* Link mời buổi chơi: chỉ đúng dạng /customer/sessions/join/<MÃ>/, không query/hash.
     L5: preview normalizes case/dashes, so accept those spellings here
     too and canonicalize to the uppercase code instead of dropping
     `next` after login. */
  const joinMatch = /^\/customer\/sessions\/join\/([A-Za-z0-9-]{8,12})\/?$/.exec(target.pathname);
  if (joinMatch && !target.search && !target.hash) {
    const code = joinMatch[1].replace(/-/g, '').toUpperCase();
    if (/^[A-Z0-9]{8}$/.test(code)) return `/customer/sessions/join/${code}/`;
    return '';
  }
  const checkoutPaths = ['/customer/order', '/customer/order/', '/khach-hang/mua-server', '/khach-hang/mua-server/'];
  if (target.origin !== checkoutOrigin || !checkoutPaths.includes(target.pathname) || target.hash) return '';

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
  return `/customer/order/${query ? `?${query}` : ''}`;
}
