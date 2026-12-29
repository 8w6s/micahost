import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Security round 6 (multi-tenancy / team roles / sharing / invites /
   ownership transfer), new directions:
   1. Ban-aware privilege readers reported a BANNED full admin as
      mask 0 / not-full, so limited bit-7 staff could demote/revoke
      them (or narrow a banned broader colleague); the change went
      live on unban. Target-side checks are now structural.
   2. Planted/legacy permission masks ('-1', 2^30) granted every
      current and future bit; masks clamp to bits 0-7 everywhere.
   3. Staff role ids were unbounded free text stored verbatim.
   4. Limited staff could promote a banned account (power live on
      unban) and reply to any ticket without the tickets bit.
   5. Recipe attribution was client-asserted: publish/import claimed
      "remix by Micahost Support" and the gallery rendered it.
   6. The guest-link HMAC secret sat plaintext in shop_settings
      (VNC sibling encrypts), and a pending guest QR survived link
      revocation via admin email change, crediting the session. */

const dir = mkdtempSync(join(tmpdir(), 'micahost-sec-tenancy6-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
delete process.env.MICAHOST_SESSION_SECRET;
const accounts = await import('./accounts');
const recipes = await import('./egg-recipes');
const rental = await import('./session-rental');
const db = accounts.database();

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

function insertAccount(email: string, role: 'customer' | 'admin', staffRoleId: string | null = null) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance, staff_role_id) VALUES (?, ?, ?, 0, ?)',
  ).run(email, 'test-hash', role, staffRoleId).lastInsertRowid);
}
function insertRole(id: string, mask: string) {
  db.query(`INSERT INTO staff_roles (id, name, description, permissions_mask, created_at, updated_at)
    VALUES (?, ?, '', ?, 0, 0)`).run(id, `Role ${id}`, mask);
}
const ban = (id: number) => db.query('UPDATE accounts SET banned_at = ? WHERE id = ?').run(Date.now(), id);
const rowOf = (id: number) => db.query<{ role: string; staff_role_id: string | null }, [number]>(
  'SELECT role, staff_role_id FROM accounts WHERE id = ?').get(id)!;

insertRole('r6-bit7', String(1 << 7));
insertRole('r6-all', '255');
const limited = insertAccount('r6-limited@test.local', 'admin', 'r6-bit7');
const full = insertAccount('r6-full@test.local', 'admin');

test('limited staff cannot demote or revoke a banned full admin', () => {
  const boss = insertAccount('r6-boss@test.local', 'admin');
  ban(boss);
  expect(accounts.isFullAdmin(boss)).toBe(false); // ban-aware actor reader
  expect(() => accounts.assignStaffMember({
    email: 'r6-boss@test.local', staffRoleId: 'r6-bit7', actorAccountId: limited,
  })).toThrow();
  expect(rowOf(boss)).toEqual({ role: 'admin', staff_role_id: null });
  expect(() => accounts.revokeStaffMember({ targetAccountId: boss, actorAccountId: limited })).toThrow();
  expect(rowOf(boss).role).toBe('admin');
  // A full admin still can.
  accounts.assignStaffMember({ email: 'r6-boss@test.local', staffRoleId: 'r6-bit7', actorAccountId: full });
  expect(rowOf(boss).staff_role_id).toBe('r6-bit7');
});

test('limited staff cannot narrow a banned broader colleague or promote a banned account', () => {
  const broad = insertAccount('r6-broad@test.local', 'admin', 'r6-all');
  ban(broad);
  expect(() => accounts.assignStaffMember({
    email: 'r6-broad@test.local', staffRoleId: 'r6-bit7', actorAccountId: limited,
  })).toThrow();
  expect(rowOf(broad).staff_role_id).toBe('r6-all');
  expect(() => accounts.revokeStaffMember({ targetAccountId: broad, actorAccountId: limited })).toThrow();

  const bannedCust = insertAccount('r6-banned-cust@test.local', 'customer');
  ban(bannedCust);
  expect(() => accounts.assignStaffMember({
    email: 'r6-banned-cust@test.local', staffRoleId: 'r6-bit7', actorAccountId: limited,
  })).toThrow();
  expect(rowOf(bannedCust).role).toBe('customer');
});

test('planted masks clamp to bits 0-7', () => {
  insertRole('r6-neg', '-1');
  insertRole('r6-big', String(1n << 30n));
  const neg = insertAccount('r6-neg@test.local', 'admin', 'r6-neg');
  const big = insertAccount('r6-big@test.local', 'admin', 'r6-big');
  expect(accounts.staffPermissionMask(neg)).toBe(255n);
  expect(accounts.hasStaffPermission(neg, 7)).toBe(true);
  expect(accounts.hasStaffPermission(neg, 30)).toBe(false);
  expect(accounts.hasStaffPermission(big, 30)).toBe(false);
  expect(accounts.hasStaffPermission(big, 0)).toBe(false);
  expect(accounts.hasStaffPermission(full, 8)).toBe(false);
});

test('staff role id is a bounded machine key; name controls stripped', () => {
  expect(() => accounts.saveStaffRole({
    id: 'x'.repeat(5000), name: 'Long id role', bits: [7], actorAccountId: limited,
  })).toThrow();
  expect(() => accounts.saveStaffRole({
    id: 'bad\n"><script>', name: 'Markup id role', bits: [7], actorAccountId: limited,
  })).toThrow();
  const role = accounts.saveStaffRole({
    id: 'r6-custom_1', name: 'Sup\u202eport\u200b Team', bits: [7], actorAccountId: limited,
  });
  expect(role.id).toBe('r6-custom_1');
  expect(role.name).toBe('Sup port Team');
});

test('ticket reply requires the tickets bit for non-owners', () => {
  const cust = insertAccount('r6-cust@test.local', 'customer');
  const ticket = accounts.createSupportTicket(cust, 'Need help please', 'Khác', 'my server is down help');
  expect(() => accounts.replyToSupportTicket(
    ticket.id, { id: limited, role: 'admin' } as never, 'reply without tickets bit',
  )).toThrow('ticket not found');
  insertRole('r6-bit4', String(1 << 4));
  const support = insertAccount('r6-support@test.local', 'admin', 'r6-bit4');
  accounts.replyToSupportTicket(ticket.id, { id: support, role: 'admin' } as never, 'support reply here ok');
  accounts.replyToSupportTicket(ticket.id, { id: cust, role: 'customer' } as never, 'customer follow up ok');
});

const recipePayload = (name: string) => ({
  schema: 'mica-recipe/1', name, description: 'pack', baseEggId: 'minecraft-paper',
  tags: [], artifacts: [], configOverrides: {}, variables: {},
});

test('recipe attribution cannot be forged on publish or import', () => {
  const author = insertAccount('r6-author@test.local', 'customer');
  const forged = {
    ...recipePayload('Forged Remix Pack'),
    attribution: {
      forkedFromName: 'Official Starter', forkedFromAuthor: 'Micahost Support',
      forkedFromRecipeId: 'nonexistent', forkedFromVersion: 9,
    },
  };
  const published = recipes.publishRecipe({ ownerAccountId: author, payload: forged });
  expect(published.payload.attribution).toBeUndefined();
  expect(published.recipe.forked_from_id).toBeNull();

  const imported = recipes.importRecipe({ accountId: author, json: JSON.stringify(forged) });
  expect(imported.payload.attribution).toBeUndefined();
  expect(imported.recipe.forked_from_id).toBeNull();
});

test('import re-derives attribution from the source row; update preserves fork attribution', () => {
  const author = insertAccount('r6-author2@test.local', 'customer');
  const forker = insertAccount('r6-forker@test.local', 'customer');
  db.query("UPDATE accounts SET full_name = 'Real Author' WHERE id = ?").run(author);
  const source = recipes.publishRecipe({ ownerAccountId: author, payload: recipePayload('Source Pack') });
  const claim = {
    ...recipePayload('Claimed Remix'),
    attribution: {
      forkedFromName: 'Fake Name', forkedFromAuthor: 'Micahost Support',
      forkedFromRecipeId: source.recipe.id, forkedFromVersion: 99,
    },
  };
  const imported = recipes.importRecipe({ accountId: forker, json: JSON.stringify(claim) });
  expect(imported.payload.attribution).toEqual({
    forkedFromName: 'Source Pack', forkedFromAuthor: 'Real Author',
    forkedFromRecipeId: source.recipe.id, forkedFromVersion: 1,
  });

  const fork = recipes.forkRecipe({ recipeId: source.recipe.id, accountId: forker });
  const updated = recipes.updateRecipe({
    recipeId: fork.recipe.id, ownerAccountId: forker,
    payload: {
      ...recipePayload('Fork Edited'),
      attribution: { forkedFromName: 'Fake', forkedFromAuthor: 'Micahost Support' },
    },
  });
  expect(updated.payload.attribution?.forkedFromAuthor).toBe('Real Author');
  expect(updated.payload.attribution?.forkedFromRecipeId).toBe(source.recipe.id);
});

test('guest-link secret is encrypted at rest and legacy plaintext migrates', () => {
  rental.ensureSessionRentalTables();
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('r6-game', 'hosting', 'game', 'MC', '2 vCPU', '4 GB', '20 GB', 'x', 240000, '["Singapore"]', 1, 0,
     '{"eggId":"minecraft-paper","dockerImage":"itzg/minecraft-server:2026.1.0"}', 0)`).run();
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES
    ('bank_name', 'B', 0), ('bank_bin', '970422', 0), ('account_number', '123', 0), ('account_name', 'T', 0)
    ON CONFLICT(key) DO NOTHING`).run();
  const host = insertAccount('r6-host@test.local', 'customer');
  const session = rental.createRentalSession({
    hostAccountId: host, productId: 'r6-game', durationHours: 3, splitCount: 2,
  });
  const link = rental.createGuestLink(session.id, host);
  const stored = db.query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key = 'internal_guest_link_hmac_secret'").get()!;
  expect(stored.value).toContain('enc:v1:');
  expect(rental.getGuestSessionView(link.token)).not.toBeNull();

  // Legacy plaintext row: same secret value keeps working, row rewrites encrypted.
  const legacy = 'a'.repeat(64);
  db.query("UPDATE shop_settings SET value = ? WHERE key = 'internal_guest_link_hmac_secret'").run(legacy);
  const link2 = rental.createGuestLink(session.id, host);
  const migrated = db.query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key = 'internal_guest_link_hmac_secret'").get()!;
  expect(migrated.value).toContain('enc:v1:');
  expect(migrated.value).not.toContain(legacy);
  expect(rental.getGuestSessionView(link2.token)).not.toBeNull();
});

test('pending guest QR under a revoked link goes to escrow, never credits', () => {
  const host = insertAccount('r6-host2@test.local', 'customer');
  const session = rental.createRentalSession({
    hostAccountId: host, productId: 'r6-game', durationHours: 3, splitCount: 2,
  });
  const link = rental.createGuestLink(session.id, host);
  const qr = rental.createGuestQrPayment(link.token, {
    displayName: 'Guest One', guestKey: 'guestkey-r6-1234567890',
  });
  db.query("UPDATE invoices SET status = 'paid' WHERE id = ?").run(qr.invoiceId);
  // Admin email-change path: link rows revoked, payment left pending.
  db.query('UPDATE rental_guest_links SET revoked_at = ? WHERE session_id = ?').run(Date.now(), session.id);
  rental.syncSessionPayments(session.id);
  const payment = db.query<{ status: string }, [string]>(
    'SELECT status FROM rental_session_payments WHERE id = ?').get(qr.paymentId)!;
  expect(payment.status).toBe('refunded');
  const hold = db.query<{ n: number }, [string]>(
    'SELECT COUNT(*) AS n FROM rental_guest_refund_holds WHERE payment_id = ?').get(qr.paymentId)!;
  expect(hold.n).toBe(1);
  const view = rental.getRentalSessionView(session.id, host)!;
  expect(view.guest_paid_total).toBe(0);
});

test('admin email change cancels unpaid guest QR invoices', async () => {
  const host = insertAccount('r6-host3@test.local', 'customer');
  const session = rental.createRentalSession({
    hostAccountId: host, productId: 'r6-game', durationHours: 3, splitCount: 2,
  });
  const link = rental.createGuestLink(session.id, host);
  const qr = rental.createGuestQrPayment(link.token, {
    displayName: 'Guest Two', guestKey: 'guestkey-r6-abcdefghij',
  });
  await accounts.adminUpdateCustomerAccount(host, full, {
    email: 'r6-host3-new@test.local', fullName: 'Host Three',
  });
  const invoice = db.query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?').get(qr.invoiceId!)!;
  expect(invoice.status).toBe('cancelled');
  const payment = db.query<{ status: string }, [string]>(
    'SELECT status FROM rental_session_payments WHERE id = ?').get(qr.paymentId)!;
  expect(payment.status).toBe('expired');
  expect(rental.getGuestSessionView(link.token)).toBeNull();
});
