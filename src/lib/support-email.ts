// Bughunt30: the contact page presented MICAHOST_EMAIL_FROM as the
// support email — with the documented example that is a no-reply
// address customers would mail into the void. Only a dedicated,
// monitored support inbox (MICAHOST_SUPPORT_EMAIL) may be shown, and
// a no-reply local part is treated as unconfigured.
// Bughunt66: a plus-tagged no-reply ("no-reply+support@…"), a
// mailer-daemon, or a malformed value copied from a quoted env line
// ('"support@…"', "support@host.", "a@b..c", "a@[127.0.0.1]") passed
// the old loose check and would be shown as a working support email.
export function resolveSupportEmail(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  const match = /<([^>]+)>/.exec(value);
  const email = (match ? match[1] : value).trim().toLowerCase();
  const parts = email.split('@');
  if (parts.length !== 2) return '';
  const [local, domain] = parts;
  if (!/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local)) return '';
  const labels = domain.split('.');
  if (labels.length < 2) return '';
  if (!labels.every((label) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label))) return '';
  if (!/^[a-z]{2,}$/.test(labels.at(-1) ?? '')) return '';
  const bareLocal = local.split('+')[0].replace(/[._-]/g, '');
  if (bareLocal === 'noreply' || bareLocal === 'donotreply' || bareLocal === 'mailerdaemon') return '';
  return email;
}
