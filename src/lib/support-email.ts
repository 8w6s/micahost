// Bughunt30: the contact page presented MICAHOST_EMAIL_FROM as the
// support email — with the documented example that is a no-reply
// address customers would mail into the void. Only a dedicated,
// monitored support inbox (MICAHOST_SUPPORT_EMAIL) may be shown, and
// a no-reply local part is treated as unconfigured.
export function resolveSupportEmail(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  const match = /<([^>]+)>/.exec(value);
  const email = (match ? match[1] : value).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return '';
  const local = email.split('@')[0].replace(/[._-]/g, '');
  if (local === 'noreply' || local === 'donotreply') return '';
  return email;
}
