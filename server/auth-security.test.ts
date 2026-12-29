import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-authsec-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const { findOrCreateOAuthAccount } = await import('./oauth');
const db = accounts.database();

let fullAdmin = 0, staff3 = 0, staff7 = 0, customer = 0;
beforeAll(async () => {
  const mk = async (email: string, role: 'admin' | 'customer') =>
    (await accounts.createAccount(email, 'password-12345', role))!.id;
  fullAdmin = await mk('full@test.local', 'admin');
  staff3 = await mk('staff3@test.local', 'admin');
  staff7 = await mk('staff7@test.local', 'admin');
  customer = await mk('cust@test.local', 'customer');
  const r3 = accounts.saveStaffRole({ name: 'Customers only', bits: [3], actorAccountId: fullAdmin });
  const r7 = accounts.saveStaffRole({ name: 'Staff only', bits: [7], actorAccountId: fullAdmin });
  db.query('UPDATE accounts SET staff_role_id = ? WHERE id = ?').run(r3.id, staff3);
  db.query('UPDATE accounts SET staff_role_id = ? WHERE id = ?').run(r7.id, staff7);
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('staff bit 3 cannot change customer email or password, full admin can', async () => {
  await expect(accounts.adminUpdateCustomerAccount(customer, staff3,
    { email: 'staff3@test.local', fullName: 'Cust' })).rejects.toThrow();
  await expect(accounts.adminUpdateCustomerAccount(customer, staff3,
    { email: 'cust@test.local', fullName: 'Cust', newPassword: 'hacked-12345' })).rejects.toThrow();
  // profile-only edit still works for bit 3
  const ok = await accounts.adminUpdateCustomerAccount(customer, staff3,
    { email: 'cust@test.local', fullName: 'Cust Renamed' });
  expect(ok.fullName).toBe('Cust Renamed');
  // even full admin cannot move customer email onto own email
  await expect(accounts.adminUpdateCustomerAccount(customer, fullAdmin,
    { email: 'full@test.local', fullName: 'Cust' })).rejects.toThrow();
});

test('staff bit 7 cannot grant bits they lack or edit own role', () => {
  expect(() => accounts.saveStaffRole({ name: 'Escalated', bits: [7, 1], actorAccountId: staff7 })).toThrow();
  const ownRole = db.query<{ staff_role_id: string }, [number]>('SELECT staff_role_id FROM accounts WHERE id = ?').get(staff7)!.staff_role_id;
  expect(() => accounts.saveStaffRole({ id: ownRole, name: 'Staff only', bits: [7], actorAccountId: staff7 })).toThrow();
  const ok = accounts.saveStaffRole({ name: 'Staff subset', bits: [7], actorAccountId: staff7 });
  expect(ok.permissions_mask).toBe('128');
});

test('staff bit 7 cannot assign/revoke/edit broader roles (privilege escalation)', async () => {
  // Existing all-permissions role created by the full admin.
  const allBits = accounts.saveStaffRole({
    name: 'All permissions', bits: [0, 1, 2, 3, 4, 5, 6, 7], actorAccountId: fullAdmin,
  });
  const puppet = await accounts.createAccount('puppet@test.local', 'password-12345', 'customer');
  // Assigning the broad role to an account they control must be refused...
  expect(() => accounts.assignStaffMember({
    email: 'puppet@test.local', staffRoleId: allBits.id, actorAccountId: staff7,
  })).toThrow();
  expect(accounts.staffPermissionMask(puppet!.id)).toBe(0n);
  // ...while assigning a subset role still works.
  const subset = accounts.saveStaffRole({ name: 'Staff subset 2', bits: [7], actorAccountId: staff7 });
  const assigned = accounts.assignStaffMember({
    email: 'puppet@test.local', staffRoleId: subset.id, actorAccountId: staff7,
  });
  expect(assigned.roleName).toBe('Staff subset 2');
  // A broader-permission colleague cannot be demoted or revoked by staff7.
  const broad = await accounts.createAccount('broad@test.local', 'password-12345', 'admin');
  db.query('UPDATE accounts SET staff_role_id = ? WHERE id = ?').run(allBits.id, broad!.id);
  expect(() => accounts.assignStaffMember({
    email: 'broad@test.local', staffRoleId: subset.id, actorAccountId: staff7,
  })).toThrow();
  expect(() => accounts.revokeStaffMember({ targetAccountId: broad!.id, actorAccountId: staff7 })).toThrow();
  // Nor can staff7 edit or delete the broader role itself.
  expect(() => accounts.saveStaffRole({
    id: allBits.id, name: 'All permissions', bits: [7], actorAccountId: staff7,
  })).toThrow();
  const emptyBroad = accounts.saveStaffRole({
    name: 'Broad empty', bits: [0, 7], actorAccountId: fullAdmin,
  });
  expect(() => accounts.deleteStaffRole(emptyBroad.id, staff7)).toThrow();
  // Full admin can still do all of it.
  accounts.revokeStaffMember({ targetAccountId: broad!.id, actorAccountId: fullAdmin });
  accounts.deleteStaffRole(emptyBroad.id, fullAdmin);
});

test('oauth link to unverified password account invalidates the password', async () => {
  const victim = await accounts.createAccount('victim@test.local', 'attacker-pass-1', 'customer');
  expect(victim).not.toBeNull();
  const linked = await findOrCreateOAuthAccount('victim@test.local', 'Victim');
  expect(linked.passwordInvalidated).toBe(true);
  expect(await accounts.authenticate('victim@test.local', 'attacker-pass-1')).toBeNull();
  // second oauth login: now verified, no invalidation
  expect((await findOrCreateOAuthAccount('victim@test.local', 'Victim')).passwordInvalidated).toBe(false);
});


test('new passwords need 8+ chars but a legacy short password still logs in', async () => {
  expect(accounts.validNewPassword('1234567')).toBe(false);
  expect(accounts.validNewPassword('12345678')).toBe(true);
  await expect(accounts.createAccount('short@test.local', '12345', 'customer')).rejects.toThrow();
  // Simulate a pre-policy account by writing a short-password hash directly.
  const legacy = await accounts.createAccount('legacy@test.local', 'long-enough-1', 'customer');
  const shortHash = await Bun.password.hash('abc12', { algorithm: 'argon2id', memoryCost: 65536, timeCost: 3 });
  db.query('UPDATE accounts SET password_hash = ? WHERE id = ?').run(shortHash, legacy!.id);
  expect((await accounts.authenticate('legacy@test.local', 'abc12'))?.id).toBe(legacy!.id);
});

test('changePassword locks after 5 wrong current-password guesses, per account', async () => {
  const acct = await accounts.createAccount('chpw@test.local', 'current-pass-1', 'customer');
  for (let i = 0; i < 5; i++) {
    await expect(accounts.changePassword(acct!.id, undefined, 'wrong-guess', 'next-pass-123')).rejects.toThrow('invalid password');
  }
  // Even the correct current password is refused inside the window.
  await expect(accounts.changePassword(acct!.id, undefined, 'current-pass-1', 'next-pass-123')).rejects.toThrow('rate limited');
  // Another account is unaffected.
  const other = await accounts.createAccount('chpw2@test.local', 'current-pass-2', 'customer');
  await accounts.changePassword(other!.id, undefined, 'current-pass-2', 'next-pass-456');
  expect(await accounts.authenticate('chpw2@test.local', 'next-pass-456')).not.toBeNull();
});

test('ticket creation and customer replies are rate limited per account', async () => {
  const spammer = await accounts.createAccount('spam@test.local', 'spam-pass-123', 'customer');
  for (let i = 0; i < accounts.TICKET_CREATE_LIMIT_PER_HOUR; i++) {
    accounts.createSupportTicket(spammer!.id, `Ticket ${i} subject`, 'Khác', 'Nội dung ticket đủ dài để hợp lệ.');
  }
  expect(() => accounts.createSupportTicket(spammer!.id, 'Ticket thừa', 'Khác', 'Nội dung ticket đủ dài để hợp lệ.'))
    .toThrow('ticket rate limit');
  // Another account can still open tickets.
  const calm = await accounts.createAccount('calm@test.local', 'calm-pass-123', 'customer');
  const ticket = accounts.createSupportTicket(calm!.id, 'Cần hỗ trợ', 'Kỹ thuật', 'Nội dung ticket đủ dài để hợp lệ.');
  const calmAccount = (await accounts.authenticate('calm@test.local', 'calm-pass-123'))!;
  for (let i = 0; i < accounts.TICKET_REPLY_LIMIT_PER_HOUR; i++) {
    accounts.replyToSupportTicket(ticket.id, calmAccount, `Phản hồi số ${i} đủ dài.`);
  }
  expect(() => accounts.replyToSupportTicket(ticket.id, calmAccount, 'Phản hồi thừa đủ dài.'))
    .toThrow('reply rate limit');
});

test('concurrent first oauth logins for one email create a single account', async () => {
  const [a, b] = await Promise.all([
    findOrCreateOAuthAccount('race@test.local', 'Race'),
    findOrCreateOAuthAccount('race@test.local', 'Race'),
  ]);
  expect(a.id).toBe(b.id);
  const rows = db.query<{ n: number }, [string]>(
    'SELECT COUNT(*) AS n FROM accounts WHERE lower(email) = ?').get('race@test.local')!;
  expect(rows.n).toBe(1);
});
