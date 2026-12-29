import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Bughunt43: adversarial ux13 sharing / wake / session surfaces.
 * - Guest link created while collecting expired 2h after the collect
 *   deadline, i.e. mid-session for any session longer than ~2h, and
 *   rotating/revoking the link killed a credited guest's only way back
 *   to the join address (the guest page rendered no address box at all
 *   for an invalid link, and its script assumed the pay form exists).
 * - The ux13 detail poll deferred its reload forever while a QR was
 *   open, a fresh guest link was shown, or a field was focused — with
 *   no signal, so the host/member stared at stale state indefinitely.
 *   Creating a guest link was also one-tap destructive (revokes the
 *   old link + cancels pending guest QRs) and a freshly created link
 *   had no revoke button until a reload the poll kept deferring.
 * - The wake API burned the 30/day link budget on refused and
 *   already-awake attempts, so a leaked link (or friends tapping while
 *   the server was up) could lock out real wakes for a day. The wake
 *   page's 6s auto-reload also shared a 60/min IP bucket, so a group
 *   behind one NAT reloading together hit the rate-limit dead end.
 * - A credited guest could never pay a second share from the same
 *   browser (guest_key dedupe + disabled form), so a second guest on
 *   the same phone was blocked even while money was still missing.
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt43-'));
process.env.MICAHOST_DB = join(dir, 'hunt43.sqlite');
const accounts = await import('./accounts');
const rental = await import('./session-rental');
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

let hostId: number;
const PRODUCT_ID = 'hunt43-game';

beforeAll(() => {
  const db = accounts.database();
  hostId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, full_name, balance) VALUES (?, 'test', 'customer', ?, 500000)",
  ).run('host43@example.test', 'Chủ Buổi').lastInsertRowid);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', 'Minecraft Nhóm', '2 vCPU', '4 GB', '20 GB', 'Chơi nhóm', 240000, '["Singapore"]', 1, 0,
     '{"eggId":"minecraft-paper","dockerImage":"itzg/minecraft-server:2026.1.0"}', 0)`)
    .run(PRODUCT_ID);
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES
    ('bank_name', 'Test Bank', 0), ('bank_bin', '970422', 0),
    ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)`).run();
  rental.setSessionProvisionForTests(async () => ({ triggered: false, status: 'pending' }));
});

afterAll(() => {
  rental.setSessionProvisionForTests(null);
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

function tokenJti(token: string): string {
  return (JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8')) as { jti: string }).jti;
}

test('guest link created while collecting outlives the session it funds', () => {
  const now = Date.now();
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 12, splitCount: 4, now,
  });
  const link = rental.createGuestLink(session.id, hostId, now);
  // Latest possible play: activation at the collect deadline, then the
  // full 12h. The link must still be alive at the end of that window.
  expect(link.expiresAt).toBeGreaterThanOrEqual(
    session.collect_deadline_at + 12 * 3_600_000,
  );
  rental.cancelRentalSession(session.id, hostId, now);
});

test('credited guest keeps the join address after link rotate/revoke; pending does not', () => {
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 4,
  });
  rental.payShareWithWallet(session.id, hostId);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  accounts.database().query(
    "UPDATE services SET hostname = 'node1.example.net', published_host_port = 25565, status = 'active' WHERE id = ?",
  ).run(view.session.service_id!);
  const link = rental.createGuestLink(session.id, hostId);
  const creditedId = crypto.randomUUID();
  const pendingId = crypto.randomUUID();
  const insert = accounts.database().query(`INSERT INTO rental_session_payments
    (id, session_id, kind, display_name, amount, status, link_jti, created_at, credited_at)
    VALUES (?, ?, 'guest_share', 'Khách', 2000, ?, ?, ?, ?)`);
  insert.run(creditedId, session.id, 'credited', tokenJti(link.token), Date.now(), Date.now());
  insert.run(pendingId, session.id, 'pending', tokenJti(link.token), Date.now(), null);
  expect(rental.getGuestPaymentStatus(link.token, creditedId)?.service_address)
    .toBe('node1.example.net:25565');
  // Host rotates the link for the next friend: the paid guest's old
  // link + payment id must still recover the address, a pending QR
  // under the dead link must not.
  rental.createGuestLink(session.id, hostId);
  expect(rental.getGuestSessionView(link.token)).toBeNull();
  expect(rental.getGuestPaymentStatus(link.token, creditedId)?.service_address)
    .toBe('node1.example.net:25565');
  expect(rental.getGuestPaymentStatus(link.token, pendingId)).toBeNull();
  rental.revokeGuestLink(session.id, hostId);
  expect(rental.getGuestPaymentStatus(link.token, creditedId)?.service_address)
    .toBe('node1.example.net:25565');
  // The guest page can actually render that recovery: address box on
  // the invalid-link card, and no pay-form assumptions in the script.
  const guestPage = read('src/pages/sessions/guest/[token]/index.astro');
  expect(guestPage).toContain('data-guest-address-box');
  expect(guestPage).not.toContain("querySelector<HTMLInputElement>('[data-guest-name]')!");
  expect(guestPage).not.toContain("querySelector<HTMLElement>('[data-guest-qr-box]')!");
});

test('detail poll signals deferred refresh; guest-link create confirms and can revoke fresh link', () => {
  const ui = read('src/components/SessionRental.astro');
  expect(ui).toContain('data-sr-refresh-banner');
  expect(ui).toContain('data-sr-refresh-now');
  expect(ui).toContain('guestRotateConfirm');
  // Revoke button exists (hidden) before the first link is created so
  // a fresh link can be revoked without waiting for a deferred reload.
  expect(ui).toContain('data-sr-guest-revoke');
  expect(ui).not.toContain('{view.has_guest_link && (\n              <button class="sr-danger" type="button" data-sr-guest-revoke>');
  const vi = read('src/lib/locales/surfaces-vi.ts');
  const en = read('src/lib/locales/surfaces-en.ts');
  expect(vi).toContain('refreshAvailable');
  expect(en).toContain('refreshAvailable');
  expect(vi).toContain('guestRotateConfirm');
  expect(en).toContain('guestRotateConfirm');
});

test('wake daily budget counts only real wakes; wake page reload fits a group behind one IP', () => {
  const api = read('src/pages/api/wake/[token].ts');
  expect(api).not.toContain("limiter.allow(`wake:day:svc:");
  expect(api).toContain("dailyLimiter.exhausted(`wake:day:svc:");
  expect(api).toContain("dailyLimiter.record(`wake:day:svc:");
  const wakeLink = read('server/shop/wake-link.ts');
  expect(wakeLink).toContain('240, 60_000');
});

test('credited guest can pay another share from the same browser', () => {
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 4,
  });
  rental.payShareWithWallet(session.id, hostId);
  const { token } = rental.createGuestLink(session.id, hostId);
  const first = rental.createGuestQrPayment(token, {
    displayName: 'Khách Một', guestKey: 'guest-key-hunt43-a',
  });
  accounts.database().query(
    "UPDATE rental_session_payments SET status = 'credited', credited_at = ? WHERE id = ?",
  ).run(Date.now(), first.paymentId);
  // Same key stays idempotent (double-submit protection)...
  const retry = rental.createGuestQrPayment(token, {
    displayName: 'Khách Một', guestKey: 'guest-key-hunt43-a',
  });
  expect(retry.status).toBe('credited');
  expect(retry.paymentId).toBe(first.paymentId);
  // ...but a fresh key (the pay-again button rotates it) issues a new QR
  // while money is still missing.
  const second = rental.createGuestQrPayment(token, {
    displayName: 'Khách Hai', guestKey: 'guest-key-hunt43-b',
  });
  expect(second.status).toBe('pending');
  expect(second.paymentId).not.toBe(first.paymentId);
  const guestPage = read('src/pages/sessions/guest/[token]/index.astro');
  expect(guestPage).toContain('data-guest-pay-again');
  const vi = read('src/lib/locales/surfaces-vi.ts');
  const en = read('src/lib/locales/surfaces-en.ts');
  expect(vi).toContain('payAgain');
  expect(en).toContain('payAgain');
});
