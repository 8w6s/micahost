// Bughunt30: legal/contact copy names claim paths as plain text
// ("/customer/support/new/") — on mobile that is not claimable.
// Split copy into text/link parts, linkifying only same-site paths
// and plain email addresses. External URLs stay plain text so legal
// copy can never smuggle an off-site link.
// Bughunt66: also used for homepage FAQ answers, whose paths were
// plain text. Hardened after adversarial probing (see below).
export interface LegalTextPart {
  text: string;
  href?: string;
}

// Ux8: a path must start with a letter — "5/10/20 buổi" linked a
// broken /10/ page from the terms.
// Comp33: help entry points live at anchors (/#faq, /services/#guide),
// so allow a same-site #anchor after the path (or alone after /).
// Bughunt66: paths/anchors are lowercase-only (routes and ids are;
// "/FAQ/" and "/services/#GUIDE" linked dead targets), anchors may
// carry "_" so "/#faq_1" is not split into a wrong "/#faq" link.
// Emails keep mixed case.
// Ux35: a same-site path may carry a prefill query (security report
// link: ?department=Technical&subject=%5B...%5D%20) so FAQ/contact
// land on a form already tagged. Query chars stay in a tight set and
// the rendered label drops the query — a raw encoded URL is not
// readable on mobile.
const LEGAL_LINK_RE = /(\/#[a-z][a-z0-9_-]*|\/[a-z][a-z0-9/_-]*\/(?:#[a-z][a-z0-9_-]*)?(?:\?[A-Za-z0-9=&%._~+-]+)?|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

export function splitLegalText(text: string): LegalTextPart[] {
  const parts: LegalTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(LEGAL_LINK_RE)) {
    const token = match[0];
    const index = match.index ?? 0;
    // A path glued to a scheme/host ("https://evil.example/x/"), a
    // protocol-relative "//evil.example/", a relative "./x/", a
    // traversal "/customer/../admin/" tail, or a word fragment
    // ("kick/ban/OP", "dịch vụ/panel/node" — bughunt66: the old
    // ASCII-only guard let the Vietnamese "ụ" through and linked
    // /panel/) is not a same-site path. Same for an email glued to
    // a URL ("https://user@evil.example/" is not a mailto).
    const prev = index > 0 ? [...text.slice(0, index)].at(-1) ?? '' : '';
    if (/[\p{L}\p{N}/:\\._=-]/u.test(prev)) continue;
    // Round6: a query value the tight charset truncated
    // (?next=https://evil.example, ?next=/admin/) must not linkify
    // as a same-site prefill link pointing somewhere else entirely.
    const after = text[index + token.length] ?? '';
    if (token.includes('?') && (after === ':' || after === '/')) continue;
    if (index > last) parts.push({ text: text.slice(last, index) });
    parts.push(token.includes('@')
      ? { text: token, href: `mailto:${token}` }
      : { text: token.split('?')[0], href: token });
    last = index + token.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts.length ? parts : [{ text }];
}
