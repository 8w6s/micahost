import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/* Security patch cluster (auth):
   1. Bit-6 staff could save/clear SMTP and send arbitrary shop mail,
      intercepting OTP/reset mail -> full admin only; stored SMTP
      password is never carried to a changed host/port/security/
      username without re-entry.
   2. Limited bit-2 staff could plant an SSH key / set the cloud-init
      password on a customer VPS via the panel -> owner-or-full-admin;
      audit events attribute the real actor.
   3. OTP guessing was capped only per challenge -> cumulative
      per-account failed-verification budget across challenges. */

const dir = mkdtempSync(join(tmpdir(), 'micahost-sec-auth-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
delete process.env.MICAHOST_ALLOW_PRIVATE_SMTP;
const accounts = await import('./accounts');
const notif = await import('./notifications');
const shop = await import('./shop');
const db = accounts.database();
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('smtp-save/smtp-clear/admin-send-email require full admin', () => {
  const page = read('src/pages/admin/[...section].astro');
  for (const intent of ['smtp-save', 'smtp-clear', 'admin-send-email']) {
    const at = page.indexOf(`if (intent === '${intent}')`);
    expect(at).toBeGreaterThan(-1);
    const block = page.slice(at, at + 600);
    expect(block).toContain('if (!fullAdmin) throw new Error(rm.noPermission);');
  }
});

test('stored SMTP password is not carried across identity changes', () => {
  const base = {
    host: 'smtp.example.test', port: 587, secure: false,
    username: 'mailer@example.test', password: 'smtp-secret-123',
    from: 'Micahost <noreply@example.test>',
  };
  expect(notif.saveSmtpPanelSettings(base).hasPassword).toBe(true);
  // Same identity + mask/blank: password kept (from-only change too).
  expect(notif.saveSmtpPanelSettings({ ...base, password: '••••••••', from: 'Other <other@example.test>' }).hasPassword).toBe(true);
  expect(notif.saveSmtpPanelSettings({ ...base, password: '', from: 'Other <other@example.test>' }).hasPassword).toBe(true);
  // Any identity change with mask/blank is refused, config unchanged.
  for (const change of [
    { host: 'evil.example.test' },
    { port: 465 },
    { secure: true },
    { username: 'attacker@example.test' },
    { username: '' },
  ]) {
    expect(() => notif.saveSmtpPanelSettings({ ...base, ...change, password: '••••••••' })).toThrow();
    expect(() => notif.saveSmtpPanelSettings({ ...base, ...change, password: '' })).toThrow();
    const after = notif.getSmtpPanelSettings();
    expect(after.host).toBe(base.host);
    expect(after.port).toBe(base.port);
    expect(after.username).toBe(base.username);
    expect(after.hasPassword).toBe(true);
  }
  // Re-entering a password allows the identity change.
  const moved = notif.saveSmtpPanelSettings({ ...base, host: 'smtp2.example.test', password: 'new-secret-456' });
  expect(moved.host).toBe('smtp2.example.test');
  expect(moved.hasPassword).toBe(true);
  notif.clearSmtpPanelSettings();
});

test('panel SSH key / cloud-init password are owner-or-full-admin, actor audited', () => {
  const page = read('src/pages/panel/[id].astro');
  expect(page).toContain('const canManageCredentials = account.id === service.account_id || isFullAdmin(account.id);');
  for (const intent of ['ssh-key', 'panel-cloudinit-password']) {
    const at = page.indexOf(`if (intent === '${intent}')`);
    expect(at).toBeGreaterThan(-1);
    expect(page.slice(at, at + 300)).toContain('if (!canManageCredentials) throw new Error(pId.errOwnerOnly);');
  }
  // Reinstall must not smuggle a staff-chosen password either.
  expect(page).toContain("if (String(form.get('cipassword') ?? '') && !canManageCredentials) throw new Error(pId.errOwnerOnly);");
  expect(page).toContain('updateServiceSshPublicKey(service.id, service.account_id, rawKey, account.id)');
  expect(page).toContain('recordPanelOperation(service.id, account.id,');
  expect(page).toContain("updateServiceDisplayName(service.id, service.account_id, String(form.get('display_name') ?? ''), account.id)");
});

function insertVpsService() {
  const ownerId = Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, 0)',
  ).run(`sec-owner-${randomUUID()}@test`, 'test', 'customer').lastInsertRowid);
  const staffId = Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, 0)',
  ).run(`sec-staff-${randomUUID()}@test`, 'test', 'admin').lastInsertRowid);
  const orderId = randomUUID();
  const serviceId = randomUUID();
  const now = Date.now();
  db.query(`INSERT OR IGNORE INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('sec-vps', 'hosting', 'vps', 'VPS', '2', '4 GB', '40 GB', 'test', 100000, '[]', 1, 0, ?)`)
    .run(now);
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'sec-vps', 'VPS', 'vps', 'vps', 'HN', '2', '4 GB', '40 GB', 1, 100000, 100000, 'active', ?)`)
    .run(orderId, ownerId, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, proxmox_node, proxmox_vmid)
    VALUES (?, ?, ?, 'VPS', 'vps', 'vps', 'HN', '2', '4 GB', '40 GB', 'active', ?, ?, 'pve', 100)`)
    .run(serviceId, orderId, ownerId, now, now + 86_400_000);
  return { ownerId, staffId, serviceId };
}

function lastEventActor(serviceId: string): number | null {
  return db.query<{ actor_account_id: number | null }, [string]>(
    'SELECT actor_account_id FROM service_events WHERE service_id = ? ORDER BY id DESC LIMIT 1',
  ).get(serviceId)?.actor_account_id ?? null;
}

test('display-name/ssh-key/schedule events attribute the real actor, not the owner', () => {
  const { ownerId, staffId, serviceId } = insertVpsService();
  shop.updateServiceDisplayName(serviceId, ownerId, 'Renamed by staff', staffId);
  expect(lastEventActor(serviceId)).toBe(staffId);

  shop.updateServiceSshPublicKey(
    serviceId, ownerId,
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl staff@test',
    staffId,
  );
  expect(lastEventActor(serviceId)).toBe(staffId);

  shop.createServerSchedule(serviceId, ownerId, {
    name: 'nightly', action: 'shutdown', frequency: 'daily', weekday: null, runHour: 23, runMinute: 0,
  }, staffId);
  expect(lastEventActor(serviceId)).toBe(staffId);
  const [schedule] = shop.listServerSchedules(serviceId, ownerId);
  shop.toggleServerSchedule(schedule.id, serviceId, ownerId, false, staffId);
  expect(lastEventActor(serviceId)).toBe(staffId);
  shop.deleteServerSchedule(schedule.id, serviceId, ownerId, staffId);
  expect(lastEventActor(serviceId)).toBe(staffId);
});

test('OTP failures are budgeted per account across challenges', async () => {
  const victim = (await accounts.createAccount('otp-victim@test.local', 'password-12345', 'admin'))!;
  const other = (await accounts.createAccount('otp-other@test.local', 'password-12345', 'admin'))!;
  const wrongFor = (code: string) => (code === '000000' ? '111111' : '000000');

  // 4 challenges x 5 wrong = 20 = hourly budget. Minting a fresh
  // challenge no longer resets the guessing allowance.
  let lastCode = '';
  let lastChallenge = '';
  for (let round = 0; round < 4; round++) {
    const ch = accounts.createLoginOtpChallenge(victim.id, '/admin/');
    lastCode = ch.code;
    lastChallenge = ch.challengeId;
    for (let i = 0; i < 5; i++) {
      expect(accounts.verifyLoginOtpChallenge(ch.challengeId, wrongFor(ch.code))).toBeNull();
    }
  }
  expect(() => accounts.createLoginOtpChallenge(victim.id, '/admin/'))
    .toThrow(accounts.LOGIN_OTP_RATE_LIMITED);
  // Even the correct code on the burned challenge no longer works.
  expect(accounts.verifyLoginOtpChallenge(lastChallenge, lastCode)).toBeNull();
  // Budget is account-scoped: another account is unaffected.
  const otherCh = accounts.createLoginOtpChallenge(other.id, '/admin/');
  expect(accounts.verifyLoginOtpChallenge(otherCh.challengeId, otherCh.code)?.accountId).toBe(other.id);
});

test('legit OTP use is unaffected and success clears the failure budget', async () => {
  const user = (await accounts.createAccount('otp-legit@test.local', 'password-12345', 'customer'))!;
  const wrongFor = (code: string) => (code === '000000' ? '111111' : '000000');
  // A few typos, then a fresh code entered correctly.
  const first = accounts.createLoginOtpChallenge(user.id);
  for (let i = 0; i < 3; i++) {
    expect(accounts.verifyLoginOtpChallenge(first.challengeId, wrongFor(first.code))).toBeNull();
  }
  const second = accounts.createLoginOtpChallenge(user.id);
  expect(accounts.verifyLoginOtpChallenge(second.challengeId, second.code)?.accountId).toBe(user.id);
  const failures = db.query<{ n: number }, [number]>(
    'SELECT COUNT(*) AS n FROM login_otp_failures WHERE account_id = ?',
  ).get(user.id)?.n;
  expect(failures).toBe(0);
  // And a new challenge can be issued right away.
  expect(accounts.createLoginOtpChallenge(user.id).challengeId).toMatch(/^[a-f0-9]{48}$/);
});
