import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Hunt74 (2026-12-28): adversarial custom-domain/SSL pass after comp41.
   Confirmed: transient DNS downgraded verified+HTTPS, admin could mark
   stale/legacy verification HTTPS-verified, a shared global verify
   bucket let squatters lock out the owner and the reverify scheduler,
   list rows leaked the TXT token, micahost.space was claimable, and
   game/suspended/expired services could take HTTPS domain requests. */

const dbPath = join(tmpdir(), `micahost-hunt74-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const DAY = 86_400_000;
const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let domains: typeof import('./shop/domains');
let ownerId: number;
let squatterId: number;
let adminId: number;
let seq = 0;

function seedService(accountId: number, opts: { panelType?: string; status?: string; expiresAt?: number } = {}) {
  const db = database();
  const now = Date.now();
  seq += 1;
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'hunt74-product', 'Web Test', 'hosting', ?, 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, 'active', ?)`)
    .run(orderId, accountId, opts.panelType ?? 'web', now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, ip_address)
    VALUES (?, ?, ?, 'Web Test', 'hosting', ?, 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, opts.panelType ?? 'web', opts.status ?? 'active', now, opts.expiresAt ?? now + 30 * DAY, `203.0.113.${10 + seq}`);
  return serviceId;
}

const dnsError = (code: string) => Object.assign(new Error(code), { code });

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  domains = await import('./shop/domains');
  const db = database();
  const insert = db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', ?, 0)");
  ownerId = Number(insert.run('hunt74-owner@example.test', 'customer').lastInsertRowid);
  squatterId = Number(insert.run('hunt74-squatter@example.test', 'customer').lastInsertRowid);
  adminId = Number(insert.run('hunt74-admin@example.test', 'admin').lastInsertRowid);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('hunt74-product', 'hosting', 'web', 'Web Test', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0)`).run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('hunt74 normalization/reserved/ports/service eligibility', () => {
  const svc = seedService(ownerId);
  expect(domains.normalizeCustomDomain('HTTPS://App.Ten-Mien-Cua-Ban.vn./path')).toBe('app.ten-mien-cua-ban.vn');
  expect(domains.normalizeCustomDomain('tên-miền.vn')).toStartWith('xn--');
  for (const bad of ['app.khach.vn:3000', 'user@app.khach.vn', '*.khach.vn', 'app_khach.vn', 'localhost']) {
    expect(() => domains.normalizeCustomDomain(bad)).toThrow();
  }
  for (const reserved of ['micahost.space', 'www.micahost.space', 'play.micahost.space', 'evil.micahost.vn']) {
    expect(() => domains.addServiceDomain({ accountId: ownerId, serviceId: svc, domain: reserved, targetPort: 80 }))
      .toThrow(/dành riêng/);
  }
  for (const port of [3389, 5900, 25575, 11434, 80.5, Number.NaN]) {
    expect(() => domains.addServiceDomain({ accountId: ownerId, serviceId: svc, domain: `p${String(port).replace('.', '-')}.khach.vn`, targetPort: port }))
      .toThrow(/không được phép/);
  }
  const game = seedService(ownerId, { panelType: 'game' });
  expect(() => domains.addServiceDomain({ accountId: ownerId, serviceId: game, domain: 'game.khach.vn', targetPort: 25565 }))
    .toThrow(/Server game/);
  const suspended = seedService(ownerId, { status: 'suspended' });
  expect(() => domains.addServiceDomain({ accountId: ownerId, serviceId: suspended, domain: 'susp.khach.vn', targetPort: 80 }))
    .toThrow(/chưa hoạt động hoặc đã hết hạn/);
  const expired = seedService(ownerId, { expiresAt: Date.now() - DAY });
  expect(() => domains.addServiceDomain({ accountId: ownerId, serviceId: expired, domain: 'exp.khach.vn', targetPort: 80 }))
    .toThrow(/chưa hoạt động hoặc đã hết hạn/);
});

test('hunt74 transient DNS keeps verified+HTTPS; definitive loss downgrades and rotates token', async () => {
  const svc = seedService(ownerId);
  const claim = domains.addServiceDomain({ accountId: ownerId, serviceId: svc, domain: 'transient.khach.vn', targetPort: 8080 });
  const token = claim.verification_token!;
  expect(token).toStartWith('micahost-verify=');
  await domains.verifyServiceDomain({ id: claim.id, accountId: ownerId }, async () => [[token]]);
  const db = database();
  db.query("UPDATE service_domains SET ssl_status = 'active', verified_at = ? WHERE id = ?")
    .run(Date.now() - 31 * DAY, claim.id);
  // SERVFAIL/timeout: no downgrade, HTTPS state kept.
  for (const code of ['ESERVFAIL', 'ETIMEOUT', 'EREFUSED']) {
    await expect(domains.verifyServiceDomain(
      { id: claim.id, accountId: ownerId },
      async () => { throw dnsError(code); },
    )).rejects.toThrow(/lỗi tạm thời/);
    const row = db.query<{ verification_status: string; ssl_status: string }, [string]>(
      'SELECT verification_status, ssl_status FROM service_domains WHERE id = ?').get(claim.id)!;
    expect(row.verification_status).toBe('verified');
    expect(row.ssl_status).toBe('active');
  }
  // NXDOMAIN: definitive loss downgrades, HTTPS pending, token rotated.
  await expect(domains.verifyServiceDomain(
    { id: claim.id, accountId: ownerId },
    async () => { throw dnsError('ENOTFOUND'); },
  )).rejects.toThrow(/mã đã được đổi mới/);
  const after = domains.listServiceDomains(ownerId).find((d) => d.id === claim.id)!;
  expect(after.verification_status).toBe('pending');
  expect(after.ssl_status).toBe('pending');
  expect(after.verification_token).toStartWith('micahost-verify=');
  expect(after.verification_token).not.toBe(token);
  // Old published TXT value no longer verifies the claim.
  await expect(domains.verifyServiceDomain(
    { id: claim.id, accountId: ownerId }, async () => [[token]],
  )).rejects.toThrow(/chưa chứa mã/);
});

test('hunt74 token only exposed to owner while pending', async () => {
  const svc = seedService(ownerId);
  const claim = domains.addServiceDomain({ accountId: ownerId, serviceId: svc, domain: 'token.khach.vn', targetPort: 80 });
  expect(claim.verification_token).toStartWith('micahost-verify=');
  expect(domains.listServiceDomains().find((d) => d.id === claim.id)!.verification_token).toBe('');
  await domains.verifyServiceDomain(
    { id: claim.id, accountId: ownerId }, async () => [[claim.verification_token!]],
  );
  expect(domains.listServiceDomains(ownerId).find((d) => d.id === claim.id)!.verification_token).toBe('');
  expect(domains.listRoutableServiceDomains().some((d) => d.id === claim.id)).toBe(true);
});

test('hunt74 admin SSL gate: stale, legacy-null, suspended service refused', async () => {
  const svc = seedService(ownerId);
  const claim = domains.addServiceDomain({ accountId: ownerId, serviceId: svc, domain: 'gate.khach.vn', targetPort: 80 });
  const admin = { id: claim.id, sslStatus: 'active' as const, adminId, adminEmail: 'hunt74-admin@example.test' };
  expect(() => domains.adminUpdateServiceDomainSsl(admin)).toThrow(/chưa xác minh/);
  await domains.verifyServiceDomain(
    { id: claim.id, accountId: ownerId }, async () => [[claim.verification_token!]],
  );
  domains.adminUpdateServiceDomainSsl(admin); // fresh: allowed
  const db = database();
  db.query('UPDATE service_domains SET verified_at = ? WHERE id = ?').run(Date.now() - 31 * DAY, claim.id);
  expect(() => domains.adminUpdateServiceDomainSsl(admin)).toThrow(/quá 30 ngày/);
  expect(domains.listRoutableServiceDomains().some((d) => d.id === claim.id)).toBe(false);
  db.query('UPDATE service_domains SET verified_at = NULL WHERE id = ?').run(claim.id);
  expect(() => domains.adminUpdateServiceDomainSsl(admin)).toThrow(/quá 30 ngày/);
  db.query('UPDATE service_domains SET verified_at = ? WHERE id = ?').run(Date.now(), claim.id);
  db.query("UPDATE services SET status = 'suspended' WHERE id = ?").run(svc);
  expect(() => domains.adminUpdateServiceDomainSsl(admin)).toThrow(/không còn hoạt động/);
  expect(domains.listRoutableServiceDomains().some((d) => d.id === claim.id)).toBe(false);
});

test('hunt74 squatter cannot exhaust a shared verify bucket; scheduler bypasses customer quota', async () => {
  const ownerSvc = seedService(ownerId);
  const squatSvc = seedService(squatterId);
  const squat = domains.addServiceDomain({ accountId: squatterId, serviceId: squatSvc, domain: 'shared.khach.vn', targetPort: 80 });
  for (let i = 0; i < 20; i += 1) {
    await expect(domains.verifyServiceDomain(
      { id: squat.id, accountId: squatterId }, async () => [['wrong']],
    )).rejects.toThrow(/chưa chứa mã/);
  }
  // Owner claim for the same domain still verifies (no global bucket).
  const mine = domains.addServiceDomain({ accountId: ownerId, serviceId: ownerSvc, domain: 'shared.khach.vn', targetPort: 80 });
  const verified = await domains.verifyServiceDomain(
    { id: mine.id, accountId: ownerId }, async () => [[mine.verification_token!]],
  );
  expect(verified.verification_status).toBe('verified');
  // Fresh verified short-circuits before the limiter.
  const again = await domains.verifyServiceDomain(
    { id: mine.id, accountId: ownerId }, async () => { throw dnsError('ESERVFAIL'); },
  );
  expect(again.verification_status).toBe('verified');
  // Scheduler reverify still runs after the customer burned their quota.
  const db = database();
  db.query('UPDATE service_domains SET verified_at = ? WHERE id = ?').run(Date.now() - 31 * DAY, mine.id);
  const downgraded = await domains.reverifyStaleServiceDomains(Date.now(), async () => [], 100);
  expect(downgraded).toBeGreaterThanOrEqual(1);
  expect(db.query<{ verification_status: string }, [string]>(
    'SELECT verification_status FROM service_domains WHERE id = ?').get(mine.id)!.verification_status).toBe('pending');
});

test('hunt74 ownership: other account cannot verify/delete; admin delete audited', async () => {
  const svc = seedService(ownerId);
  const claim = domains.addServiceDomain({ accountId: ownerId, serviceId: svc, domain: 'own.khach.vn', targetPort: 80 });
  await expect(domains.verifyServiceDomain(
    { id: claim.id, accountId: squatterId }, async () => [[claim.verification_token!]],
  )).rejects.toThrow(/Không tìm thấy/);
  expect(() => domains.deleteServiceDomain({ id: claim.id, accountId: squatterId, isAdmin: false }))
    .toThrow(/Không có quyền/);
  domains.deleteServiceDomain({ id: claim.id, accountId: adminId, isAdmin: true, adminEmail: 'hunt74-admin@example.test' });
  const audit = database().query<{ n: number }, [string]>(
    "SELECT COUNT(*) AS n FROM admin_audit_logs WHERE target_type = 'domain' AND target_id = ?",
  ).get('own.khach.vn');
  expect(audit?.n ?? 0).toBeGreaterThanOrEqual(1);
});

test('hunt74 panel copy: request/TXT/manual HTTPS everywhere, no raw error', () => {
  const hosting = read('src/components/HostingPanel.astro');
  expect(hosting).toContain('_micahost-verify.{item.domain}');
  expect(hosting).toContain("value=\"verify-domain\"");
  expect(hosting).toContain('HTTPS đã xác minh');
  expect(hosting).not.toContain('SSL Active');
  expect(hosting).not.toContain('Domain attached');
  const workspace = read('src/components/CustomerWorkspace.astro');
  expect(workspace).toContain("shopError === 'domain'");
  expect(workspace).toContain('c.domains.verified');
  expect(workspace).toContain("s.panel_type !== 'game'");
  expect(workspace).not.toContain('{shopError}</p>');
  const admin = read('src/components/AdminDomains.astro');
  expect(admin).toContain('m.colVerification');
  expect(admin).toContain('m.verifyStale');
  for (const f of ['src/lib/locales/vi.ts', 'src/lib/locales/en.ts']) {
    expect(read(f)).toContain('faq-q32'.length ? 'q32' : '');
  }
  expect(read('src/lib/locales/vi.ts')).toContain('Lỗi tra cứu DNS tạm thời không làm mất trạng thái đã xác minh');
  expect(read('src/lib/locales/en.ts')).toContain('transient DNS lookup failure does not remove verified status');
});
