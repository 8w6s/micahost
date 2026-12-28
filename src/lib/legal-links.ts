// Bughunt30: legal/contact copy names claim paths as plain text
// ("/customer/support/new/") — on mobile that is not claimable.
// Split copy into text/link parts, linkifying only same-site paths
// and plain email addresses. External URLs stay plain text so legal
// copy can never smuggle an off-site link.
export interface LegalTextPart {
  text: string;
  href?: string;
}

// Ux8: a path must start with a letter — "5/10/20 buổi" linked a
// broken /10/ page from the terms.
// Comp33: help entry points live at anchors (/#faq, /services/#guide),
// so allow a same-site #anchor after the path (or alone after /).
const LEGAL_LINK_RE = /(\/#[a-z][a-z0-9-]*|\/[a-z][a-z0-9/_-]*\/(?:#[a-z][a-z0-9-]*)?|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/gi;

export function splitLegalText(text: string): LegalTextPart[] {
  const parts: LegalTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(LEGAL_LINK_RE)) {
    const token = match[0];
    const index = match.index ?? 0;
    // A path glued to a scheme/host ("https://evil.example/x/") or a
    // protocol-relative "//evil.example/" is not a same-site path.
    const before = text.slice(Math.max(0, index - 2), index);
    if (token.startsWith('/') && /[/:0-9a-z]$/i.test(before)) continue;
    if (index > last) parts.push({ text: text.slice(last, index) });
    parts.push(token.includes('@')
      ? { text: token, href: `mailto:${token}` }
      : { text: token, href: token });
    last = index + token.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts.length ? parts : [{ text }];
}
