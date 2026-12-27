import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-notif-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
delete process.env.MICAHOST_ALLOW_PRIVATE_SMTP;
const notif = await import('./notifications');
const { maskSecret } = await import('./payments');
const accounts = await import('./accounts');

test('secret masks reveal no characters and no length', () => {
  expect(maskSecret('sk-live-abcdef123456')).toBe('••••••••');
  expect(maskSecret('short')).toBe('••••••••');
  expect(maskSecret('')).toBe('');
  expect(notif.maskSmtpPassword('smtp-password-xyz')).toBe('••••••••');
  expect(notif.maskSmtpPassword('')).toBe('');
});

test('private/loopback/link-local SMTP hosts are blocked (SSRF)', () => {
  for (const host of ['127.0.0.1', '10.0.0.5', '172.16.1.1', '192.168.1.10', '169.254.169.254', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', 'localhost', 'mail.local', 'smtp.internal', 'relay']) {
    expect(notif.smtpHostBlocked(host)).toBe(true);
  }
  for (const host of ['smtp.gmail.com', '8.8.8.8']) {
    expect(notif.smtpHostBlocked(host)).toBe(false);
  }
  expect(notif.isPrivateIpAddress('172.32.0.1')).toBe(false);
  // Saving a private host through the panel is refused...
  expect(() => notif.saveSmtpPanelSettings({ host: '169.254.169.254', port: 587, secure: false, username: '', password: '', from: 'shop@example.com' })).toThrow();
  // ...unless the operator explicitly allows a private relay via env.
  process.env.MICAHOST_ALLOW_PRIVATE_SMTP = '1';
  expect(notif.smtpHostBlocked('127.0.0.1')).toBe(false);
  delete process.env.MICAHOST_ALLOW_PRIVATE_SMTP;
});

test('staff mail actions are rate limited per actor', () => {
  for (let i = 0; i < 5; i++) expect(notif.allowAdminMailAction('test', 'actor-1')).toBe(true);
  expect(notif.allowAdminMailAction('test', 'actor-1')).toBe(false);
  expect(notif.allowAdminMailAction('test', 'actor-2')).toBe(true);
});

test('SMTP from forms nodemailer 11 refuses are rejected at save time', () => {
  const base = { host: 'smtp.gmail.com', port: 587, secure: false, username: '', password: '' };
  // Fully quoted address and unquoted address-as-display-name used to
  // be repaired by nodemailer <=10; 11 fails the send with EENVELOPE.
  expect(() => notif.saveSmtpPanelSettings({ ...base, from: '"shop@example.com"' })).toThrow();
  expect(() => notif.saveSmtpPanelSettings({ ...base, from: 'shop@example.com <shop@example.com>' })).toThrow();
  expect(() => notif.saveSmtpPanelSettings({ ...base, from: 'Micahost <shop@example.com>' })).not.toThrow();
  expect(() => notif.saveSmtpPanelSettings({ ...base, from: 'shop@example.com' })).not.toThrow();
});

test('cleanup', () => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});
