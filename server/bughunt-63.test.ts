import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Bughunt63: ownership/account-change adversarial audit regressions. */
const dir = mkdtempSync(join(tmpdir(), 'micahost-bughunt63-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const { findOrCreateOAuthAccount } = await import('./oauth');
const db = accounts.database();
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

let fullAdmin = 0, staff3 = 0, customer = 0;
beforeAll(async () => {
  const mk = async (email: string, role: 'admin' | 'customer') =>
    (await accounts.createAccount(email, 'password-12345', role))!.id;
  fullAdmin = await mk('full63@test.local', 'admin');
  staff3 = await mk('staff63@test.local', 'admin');
  customer = await mk('cust63@test.local', 'customer');
  const r3 = accounts.saveStaffRole({ name: 'Customers 63', bits: [3], actorAccountId: fullAdmin });
  db.query('UPDATE accounts SET staff_role_id = ? WHERE id = ?').run(r3.id, staff3);
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('H1 limited staff cannot change own email/password via admin edit form', async () => {
  // Self-target previously bypassed the full-admin rule: a hijacked
  // limited-staff session could set a new email/password with no
  // current-password check and keep the account permanently.
  await expect(accounts.adminUpdateCustomerAccount(staff3, staff3,
    { email: 'staff63-new@test.local', fullName: 'Staff' })).rejects.toThrow();
  await expect(accounts.adminUpdateCustomerAccount(staff3, staff3,
    { email: 'staff63@test.local', fullName: 'Staff', newPassword: 'hacked-12345' })).rejects.toThrow();
  const row = db.query<{ email: string }, [number]>(
    'SELECT email FROM accounts WHERE id = ?').get(staff3)!;
  expect(row.email).toBe('staff63@test.local');
  // Even a profile-only self edit through the customers form is
  // refused (admin target, non-full actor); staff use the account
  // page for their own profile/password.
  await expect(accounts.adminUpdateCustomerAccount(staff3, staff3,
    { email: 'staff63@test.local', fullName: 'Staff Renamed' })).rejects.toThrow();
});

test('H2 password change and admin email change revoke wake/guest share links', async () => {
  const now = Date.now();
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('p63', 'hosting', 'game', 'P', '1', '4 GB', '10 GB', '-', 1000, '["SG"]', 1, 0, 0)
    ON CONFLICT(id) DO NOTHING`).run();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES ('ord63', ?, 'p63', 'P', 'hosting', 'game', 'SG', '1', '4 GB', '10 GB', 1, 1000, 1000, 'paid', ?)`).run(customer, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES ('11111111-1111-4111-8111-111111111111', 'ord63', ?, 'P', 'hosting', 'game', 'SG', '1', '4 GB', '10 GB', 'active', ?, ?)`)
    .run(customer, now, now + 86_400_000);
  db.run(`CREATE TABLE IF NOT EXISTS wake_links (
    jti TEXT PRIMARY KEY, service_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
    revoked_at INTEGER, created_at INTEGER NOT NULL)`);
  db.query('INSERT INTO wake_links (jti, service_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run('22222222-2222-4222-8222-222222222222',
      '11111111-1111-4111-8111-111111111111', now + 86_400_000, now);

  // Self password change kills the shared wake link (it charges the
  // wallet for up to 30 days) along with other sessions.
  await accounts.changePassword(customer, undefined, 'password-12345', 'password-67890');
  let wake = db.query<{ revoked_at: number | null }, []>(
    'SELECT revoked_at FROM wake_links').get()!;
  expect(wake.revoked_at).not.toBeNull();

  // Admin email change = new mailbox owner: guest links revoked and
  // live invite codes rotated, verified flag cleared.
  db.run(`CREATE TABLE IF NOT EXISTS rental_sessions (
    id TEXT PRIMARY KEY, host_account_id INTEGER NOT NULL, status TEXT NOT NULL,
    invite_code TEXT NOT NULL UNIQUE, updated_at INTEGER NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS rental_guest_links (
    jti TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_by INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, revoked_at INTEGER, created_at INTEGER NOT NULL)`);
  db.query("INSERT INTO rental_sessions (id, host_account_id, status, invite_code, updated_at) VALUES ('sess63', ?, 'collecting', 'OLDCODE1', ?)")
    .run(customer, now);
  db.query('INSERT INTO rental_guest_links (jti, session_id, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('guest63', 'sess63', customer, now + 86_400_000, now);
  db.query('UPDATE wake_links SET revoked_at = NULL').run();
  db.query('UPDATE accounts SET email_verified_at = ? WHERE id = ?').run(now, customer);

  await accounts.adminUpdateCustomerAccount(customer, fullAdmin,
    { email: 'cust63-new@test.local', fullName: 'Cust' });
  wake = db.query<{ revoked_at: number | null }, []>('SELECT revoked_at FROM wake_links').get()!;
  expect(wake.revoked_at).not.toBeNull();
  const guest = db.query<{ revoked_at: number | null }, []>(
    'SELECT revoked_at FROM rental_guest_links').get()!;
  expect(guest.revoked_at).not.toBeNull();
  const sess = db.query<{ invite_code: string }, []>(
    'SELECT invite_code FROM rental_sessions').get()!;
  expect(sess.invite_code).not.toBe('OLDCODE1');
  const acc = db.query<{ email: string; email_verified_at: number | null }, [number]>(
    'SELECT email, email_verified_at FROM accounts WHERE id = ?').get(customer)!;
  expect(acc.email).toBe('cust63-new@test.local');
  expect(acc.email_verified_at).toBeNull();
});

test('H3 display name / username impersonation is blocked, bidi stripped', async () => {
  for (const name of ['Micahost Support', 'Mica Host', 'micah0st', 'Hỗ Trợ Micahost',
    'Admin', 'Support Team', 'Quản Trị Viên']) {
    expect(accounts.isReservedDisplayName(name)).toBe(true);
    expect(() => accounts.updateAccountSelfProfile(customer, name)).toThrow();
  }
  expect(accounts.isReservedDisplayName('Minh Anh')).toBe(false);
  expect(accounts.isReservedDisplayName('Mica')).toBe(false);
  const cleaned = accounts.updateAccountSelfProfile(customer, 'Minh\u202e Anh\u200b');
  expect(cleaned).toBe('Minh Anh');
  // Reserved usernames are unavailable at registration.
  expect(await accounts.createAccount('imp63@test.local', 'password-12345', 'customer', '', 'micahost')).toBeNull();
  expect(await accounts.createAccount('imp63b@test.local', 'password-12345', 'customer', '', 'support')).toBeNull();
  // OAuth profile name cannot pose as staff either.
  const oauth = await findOrCreateOAuthAccount('oauth63@test.local', 'Micahost Support');
  const row = db.query<{ full_name: string }, [number]>(
    'SELECT full_name FROM accounts WHERE id = ?').get(oauth.id)!;
  expect(row.full_name).toBe('');
});

test('truth: web/VPS panel + order surfaces carry transfer copy, dead subuser locale gone', () => {
  const scp = read('src/components/ServerControlPanel.astro');
  expect(scp).toContain('data-panel-transfer');
  expect(scp).toContain('legacyTransferTabAliases');
  expect(scp).toContain('do not paste your password');
  const order = read('src/pages/order/index.astro');
  expect(order).toContain('pc.webTransferShort');
  expect(order).toContain('pc.vpsTransferShort');
  const cw = read('src/components/CustomerWorkspace.astro');
  expect(cw).toContain('pricingCompareCopy.webTransferShort');
  expect(cw).toContain('pricingCompareCopy.vpsTransferShort');
  expect(cw).toContain('<small data-mobile-transfer-tag>');
  for (const f of ['src/lib/locales/panel-vi.ts', 'src/lib/locales/panel-en.ts']) {
    const src = read(f);
    expect(src).not.toContain('tabUsr');
    expect(src).not.toContain('demoNoticeUsr');
  }
  // Admin edit: audit written before notification mail, new email notified.
  const admin = read('src/pages/admin/[...section].astro');
  const editBlock = admin.slice(admin.indexOf("intent === 'edit-account'"));
  expect(editBlock.indexOf('recordAdminAudit')).toBeLessThan(
    editBlock.indexOf('sendShopEmailBilingual(updated.prevEmail'));
  expect(editBlock).toContain('sendShopEmailBilingual(updated.email');
  // Ticket prefill never invites password sharing.
  expect(read('src/components/Workspace.astro')).toContain('không dán mật khẩu');
  expect(read('src/components/GameServerPanel.astro')).toContain('không dán mật khẩu');
});
