import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Bughunt42: adversarial comp14 sharing / wake / session host truth.
 * - Wake link: after revoke or the 30-day expiry the panel hid the
 *   whole link row (linkWrap.hidden = !wakeLinkPath) and wakeLinkPath
 *   never re-mints once a link ever existed, so the owner had NO way
 *   to create a fresh link from the panel — while FAQ/terms/wake page
 *   promise rotate/revoke any time and "ask the owner for a fresh
 *   link from the panel". Rotate also returned a status without the
 *   link, and a deployment without MICAHOST_WAKE_LINK_SECRET silently
 *   showed no link at all.
 * - Cap copy: FAQ/terms/wake note said charges run "under the cap the
 *   owner set", but the default cap is not owner-set (past it play is
 *   free) and explicit 0 is unlimited. Opening the link also does not
 *   wake by itself — the friend must press the button — and the
 *   30-day expiry was nowhere in public copy.
 * - Session host truth: every member saw an "open panel" button that
 *   only the host can use (panel is owner-only), while paid members
 *   got no server address to actually join the game (credited guests
 *   neither). The invite code
 *   was shown to every member and the host could never rotate it, so
 *   a leaked code (free bundle seats included) could not be killed.
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt42-'));
process.env.MICAHOST_DB = join(dir, 'hunt42.sqlite');
process.env.MICAHOST_WAKE_LINK_SECRET = 'hunt42-wake-secret-0123456789abcdef';
const accounts = await import('./accounts');
const rental = await import('./session-rental');
const wakeLink = await import('./shop/wake-link');
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

let hostId: number;
let friendId: number;
let outsiderId: number;
const PRODUCT_ID = 'hunt42-game';

beforeAll(() => {
  const db = accounts.database();
  const insert = db.query(
    "INSERT INTO accounts (email, password_hash, role, full_name, balance) VALUES (?, 'test', 'customer', ?, 100000)",
  );
  hostId = Number(insert.run('host42@example.test', 'Chủ Buổi').lastInsertRowid);
  friendId = Number(insert.run('friend42@example.test', 'Bạn Một').lastInsertRowid);
  outsiderId = Number(insert.run('outsider42@example.test', 'Người Ngoài').lastInsertRowid);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', 'Minecraft Nhóm', '2 vCPU', '4 GB', '20 GB', 'Chơi nhóm', 240000, '["Singapore"]', 1, 0,
     '{"eggId":"minecraft-paper","dockerImage":"itzg/minecraft-server:2026.1.0"}', 0)`)
    .run(PRODUCT_ID);
  rental.setSessionProvisionForTests(async () => ({ triggered: false, status: 'pending' }));
});

afterAll(() => {
  rental.setSessionProvisionForTests(null);
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('wake link state is explicit: configured, expiry, revoked stays recoverable', () => {
  const db = accounts.database();
  const env = { MICAHOST_WAKE_LINK_SECRET: 'hunt42-wake-secret-0123456789abcdef' };
  const serviceId = crypto.randomUUID();
  const now = Date.now();
  const info = wakeLink.wakeLinkInfo(serviceId, env, now, db);
  expect(info.configured).toBe(true);
  expect(info.path).toContain('/wake/');
  expect(info.expiresAt).toBe(now + wakeLink.WAKE_LINK_DEFAULT_TTL_MS);
  // Revoked: no path, but configured stays true so the panel can offer
  // "create a new link" instead of hiding the row forever.
  wakeLink.revokeWakeLinks(serviceId, now + 1_000, db);
  const revoked = wakeLink.wakeLinkInfo(serviceId, env, now + 2_000, db);
  expect(revoked).toEqual({ configured: true, path: null, expiresAt: null });
  // No secret: configured=false so the panel can say the feature is off
  // on this deployment instead of silently showing nothing.
  expect(wakeLink.wakeLinkInfo(serviceId, {}, now, db).configured).toBe(false);
  // Panel + API wiring: row is not hidden just because there is no
  // active path, and sleep POST responses carry the link state.
  const panel = read('src/components/GameServerPanel.astro');
  expect(panel).not.toContain('linkWrap.hidden = !st.wakeLinkPath;');
  expect(panel).toContain('data-sleep-link-note');
  expect(panel).toContain('wakeLinkConfigured');
  const api = read('src/pages/api/panel/[id]/[action].ts');
  expect(api).toContain('includeWakeLink: true');
  const sleep = read('server/shop/sleep.ts');
  expect(sleep).toContain('wakeLinkConfigured');
  expect(sleep).toContain('wakeLinkExpiresAt');
});

test('cap/expiry/press-button copy matches sleep logic on every surface', () => {
  for (const rel of [
    'src/lib/locales/vi.ts', 'src/lib/locales/en.ts',
    'src/lib/locales/legal-vi.ts', 'src/lib/locales/legal-en.ts',
    'src/lib/locales/surfaces-vi.ts', 'src/lib/locales/surfaces-en.ts',
  ]) {
    const text = read(rel);
    expect(text).not.toContain('theo trần đã đặt');
    expect(text).not.toContain('theo trần chủ server đã đặt');
    expect(text).not.toContain('theo trần họ đã đặt');
    expect(text).not.toContain('under the cap the owner set');
    expect(text).not.toContain('under the cap they set');
  }
  const vi = read('src/lib/locales/vi.ts');
  expect(vi).toContain('bấm nút');
  expect(vi).toContain('hết hạn sau 30 ngày');
  expect(vi).toContain('không trần nếu chủ đã bỏ trần');
  expect(vi).not.toContain('mở link là server thức dậy');
  const en = read('src/lib/locales/en.ts');
  expect(en).toContain('press the wake button');
  expect(en).toContain('expires after 30 days');
  expect(en).toContain('no cap if the owner removed it');
});

test('session member gets join address after paying, panel stays host-only', () => {
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 2,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  rental.payShareWithWallet(session.id, hostId);
  const active = rental.getRentalSessionView(session.id, hostId)!;
  expect(active.session.status).toBe('active');
  expect(active.session.service_id).toBeTruthy();
  // Provisioning assigns the public address; simulate it.
  accounts.database().query(
    "UPDATE services SET hostname = 'node1.example.net', published_host_port = 25565, status = 'active' WHERE id = ?",
  ).run(active.session.service_id!);
  // Unpaid member: no address yet (joining is what the share pays for).
  const unpaidView = rental.getRentalSessionView(session.id, friendId)!;
  expect(unpaidView.service_address).toBeNull();
  rental.payShareWithWallet(session.id, friendId);
  const paidView = rental.getRentalSessionView(session.id, friendId)!;
  expect(paidView.service_address).toBe('node1.example.net:25565');
  // UI: panel button host-only, address shown to members.
  const ui = read('src/components/SessionRental.astro');
  expect(ui).toContain('view.is_host && view.session.service_id');
  expect(ui).toContain('view.service_address');
  expect(ui).not.toContain("{view.session.service_id && (\n            <a class=\"ws-primary\" href={`/panel/${view.session.service_id}/`}>");
});

test('credited guest payment status carries the join address, pending does not', () => {
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 2,
  });
  rental.payShareWithWallet(session.id, hostId);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  accounts.database().query(
    "UPDATE services SET hostname = 'node1.example.net', published_host_port = 25565, status = 'active' WHERE id = ?",
  ).run(view.session.service_id!);
  const link = rental.createGuestLink(session.id, hostId);
  const paymentId = crypto.randomUUID();
  // Bughunt5 B3: payment status is bound to the link's jti.
  const linkJti = JSON.parse(Buffer.from(link.token.split('.')[0], 'base64url').toString('utf8')).jti;
  accounts.database().query(`INSERT INTO rental_session_payments
    (id, session_id, kind, display_name, amount, status, created_at, link_jti)
    VALUES (?, ?, 'guest_share', 'Khách', 4000, 'pending', ?, ?)`)
    .run(paymentId, session.id, Date.now(), linkJti);
  expect(rental.getGuestPaymentStatus(link.token, paymentId)?.service_address).toBeNull();
  accounts.database().query(
    "UPDATE rental_session_payments SET status = 'credited', credited_at = ? WHERE id = ?",
  ).run(Date.now(), paymentId);
  expect(rental.getGuestPaymentStatus(link.token, paymentId)?.service_address)
    .toBe('node1.example.net:25565');
  const guestPage = read('src/pages/sessions/guest/[token]/index.astro');
  expect(guestPage).toContain('data-guest-address-box');
});

test('host can rotate the invite code; members cannot, old code dies', () => {
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 3,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  expect(() => rental.rotateInviteCode(session.id, friendId)).toThrow('host only');
  expect(() => rental.rotateInviteCode(session.id, outsiderId)).toThrow('session not found');
  const rotated = rental.rotateInviteCode(session.id, hostId);
  expect(rotated.inviteCode).toHaveLength(8);
  expect(rotated.inviteCode).not.toBe(session.invite_code);
  // Old code no longer joins or previews for a non-member.
  expect(() => rental.joinRentalSession(session.invite_code, outsiderId)).toThrow('invite not found');
  expect(rental.getInvitePreview(session.invite_code, outsiderId)).toBeNull();
  rental.joinRentalSession(rotated.inviteCode, outsiderId);
  // Invite code is host-only in the serialized view + UI.
  const shared = read('src/pages/api/sessions/_shared.ts');
  expect(shared).toContain('invite_code: view.is_host ? session.invite_code : null');
  expect(shared).toContain('service_address: view.service_address');
  const ui = read('src/components/SessionRental.astro');
  expect(ui).toContain('data-sr-invite-rotate');
  const action = read('src/pages/api/sessions/[id]/[action].ts');
  expect(action).toContain("'invite-rotate'");
  rental.cancelRentalSession(session.id, hostId);
});
