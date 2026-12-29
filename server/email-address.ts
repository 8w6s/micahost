/**
 * Single-address validation shared by the SMTP panel settings, the
 * env-configured sender (MICAHOST_EMAIL_FROM), production env
 * validation, and outbound recipients.
 *
 * Bughunt41 (nodemailer 11): the previous check accepted forms
 * nodemailer refuses at send time with EENVELOPE (leading-dot local
 * part, empty domain label, unclosed display-name quote, `;`/`:`/`,`
 * in the local part) and rejected the valid apostrophe local part
 * (o'brien@example.com). It also never ran on the env sender at all,
 * so verify/ready promised a sender every send then failed on.
 * Nodemailer 11 additionally refuses a fully quoted address and an
 * unquoted address used as the display name (forms <=10 repaired);
 * both stay rejected here at config time.
 */
export function isValidEmailAddressSpec(value: string): boolean {
  const clean = value.trim();
  if (!clean || clean.length > 255 || /[\r\n]/.test(clean)) return false;
  const angle = clean.match(/^(.*?)<([^<>]+)>$/);
  const addr = (angle ? angle[2] : clean).trim();
  const displayName = angle ? angle[1].trim() : '';
  if (displayName) {
    // Balanced quotes only; an unclosed quote is an EENVELOPE at send.
    if ((displayName.match(/"/g) ?? []).length % 2 !== 0) return false;
    if (displayName.includes('@') && !/^"[^"]*"$/.test(displayName)) return false;
    if (/[<>]/.test(displayName)) return false;
    // Control/bidi chars in a display name are header-spoofing material.
    if (/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(displayName)) return false;
    // Separators must be inside a quoted-string, else the address list
    // grammar reads them as structure, not name.
    if (/[,;:]/.test(displayName) && !/^"[^"]*"$/.test(displayName)) return false;
  }
  const at = addr.lastIndexOf('@');
  if (at <= 0 || at !== addr.indexOf('@')) return false;
  const local = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  // Dot-atom local part: apostrophe and the usual specials are valid,
  // but no leading/trailing/consecutive dots and no specials that
  // nodemailer rejects unquoted (; : , ( ) [ ] \ ").
  if (!/^[\p{L}\p{N}!#$%&'*+\-/=?^_`{|}~.]+$/u.test(local)) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (local.length > 64) return false;
  // Domain: dot-separated labels, at least one dot, no empty label
  // (shop@example..com), no leading/trailing hyphen per label.
  const labels = domain.split('.');
  if (labels.length < 2 || domain.length > 253) return false;
  // DNS label cap 63; all-numeric TLD is an IP fragment, not a domain.
  if (/^\d+$/.test(labels[labels.length - 1])) return false;
  return labels.every((label) => label.length <= 63
    && /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u.test(label));
}
