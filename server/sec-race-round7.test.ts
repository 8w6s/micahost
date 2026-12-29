import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Security round 7: race conditions / concurrency / idempotency across
   NON-payment flows, double-submit and stale UI state. Confirmed by
   reproduction before patching:
   1. A password login verified against the OLD hash could mint its
      session AFTER the owner changed the password (revoking every
      session) — startSession only rechecked the ban flag. Same for a
      stale authenticate creating an OTP challenge after the change,
      and for OAuth linking overwriting a password the owner had just
      proven/reset while the pre-hijack hash was in flight.
   2. Recipe publish/import had no idempotency key (fork/use did), so a
      double-submit/retry duplicated recipes; update had no expected
      version, so two tabs editing v1 silently lost one edit; report
      double-submit errored instead of replaying.
   3. Ticket create/reply double-submit duplicated rows AND emails.
   4. A stale security-settings form silently disabled customer OTP
      another admin had just enabled.
   5. completeTokenRotation deleted whatever grace row existed after
      its probes, including a NEW rotation's grace row.
   6. SSH key save returned a phantom id on conflict-update and had
      no per-account cap; subdomain claim double-submit errored;
      backup/domain delete double-submit errored; panel power actions
      for one service could interleave start/stop/restart. */

const dir = join(tmpdir(), `micahost-sec-race7-${crypto.randomUUID()}`);
mkdirSync(dir, { recursive: true });
const dbPath = join(dir, 'test.sqlite');
const originalDbPath = process.env.MICAHOST_DB;
process.env.MICAHOST_DB = dbPath;
process.env.MICAHOST_BACKUP_DIR = join(dir, 'backups');

let accounts: typeof import('./accounts');
let oauth: typeof import('./oauth');
let recipes: typeof import('./egg-recipes');
let shop: typeof import('./shop');
let rotation: typeof import('./agent-rotation');
let subdomain: typeof import('./shop/subdomain');
let domains: typeof import('./shop/domains');
let backups: typeof import('./service-backups');
let locks: typeof import('./service-locks');
let db: ReturnType<typeof accounts.database>;
let seq = 0;

function makeAccount(role: 'customer' | 'admin' = 'customer'): number {
  seq += 1;
  return Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test-hash', ?, 0)",
  ).run(`race7-${seq}@example.test`, role).lastInsertRowid);
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function recipePayload(name: string) {
  return {
    schema: 'mica-recipe/1',
    name,
    description: 'Paper + LuckPerms.',
    baseEggId: 'minecraft-paper',
    runtimeVersion: '26.3',
    tags: ['smp'],
    artifacts: [{
      kind: 'plugin', name: 'LuckPerms',
      source: { type: 'modrinth', projectId: 'luckperms', versionId: '5.4.141' },
      fileName: 'LuckPerms-5.4.141.jar', sha256: sha('luckperms-5.4.141'),
    }],
    configOverrides: {},
    variables: { MINECRAFT_VERSION: '26.3' },
  };
}

let nodeId = '';
function seedService(accountId: number, panelType = 'game'): string {
  const now = Date.now();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'race7-product', 'Minecraft Paper', 'hosting', ?, 'SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, 'active', ?)`)
    .run(orderId, accountId, panelType, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, ip_address, infra_node_id, docker_container_id, published_host_port)
    VALUES (?, ?, ?, 'Minecraft Paper', 'hosting', ?, 'SG', '1 vCPU', '2 GB', '10 GB', 'active', ?, ?, ?, ?, ?, 25565)`)
    .run(serviceId, orderId, accountId, panelType, now, now + 30 * 86_400_000,
      `45.67.89.${10 + (seq += 1)}`,
      nodeId, `ctr-${serviceId.slice(0, 8)}`);
  return serviceId;
}

beforeAll(async () => {
  accounts = await import('./accounts');
  oauth = await import('./oauth');
  recipes = await import('./egg-recipes');
  shop = await import('./shop');
  rotation = await import('./agent-rotation');
  subdomain = await import('./shop/subdomain');
  domains = await import('./shop/domains');
  backups = await import('./service-backups');
  locks = await import('./service-locks');
  db = accounts.database();
  // Full-suite runs share one module DB: an earlier file may have
  // left customer OTP enabled, which would gate startSession here.
  accounts.getSecuritySettings();
  db.query('UPDATE security_settings SET require_customer_login_otp = 0 WHERE id = 1').run();
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('race7-product', 'hosting', 'game', 'Race7 Test', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["SG"]', 0, 0, 0)`).run();
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, nat_public_host, enabled, created_at, updated_at)
    VALUES (?, 'race7-node', 'mica-agent', 'https://node.example.gg', '45.67.89.10', 1, 0, 0)`).run(nodeId);
});

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
  delete process.env.MICAHOST_BACKUP_DIR;
});

test('stale password login cannot mint a session after a password change', async () => {
  const created = await accounts.createAccount(
    'race7-login@example.test', 'old-password-1', 'customer');
  expect(created).not.toBeNull();
  const authed = await accounts.authenticate('race7-login@example.test', 'old-password-1');
  expect(authed).not.toBeNull();
  expect(authed!.authBinding).toBeTruthy();
  // Owner changes the password (revokes every session) while the
  // attacker's verified login is still in flight.
  await accounts.changePassword(created!.id, undefined, 'old-password-1', 'new-password-2');
  expect(() => accounts.startSession(created!.id, { authBinding: authed!.authBinding }))
    .toThrow('account unavailable');
  // A fresh login with the new password mints fine.
  const fresh = await accounts.authenticate('race7-login@example.test', 'new-password-2');
  const session = accounts.startSession(created!.id, { authBinding: fresh!.authBinding });
  expect(accounts.sessionAccount(session.token)?.id).toBe(created!.id);
});

test('stale authenticate cannot create an OTP challenge after a password change', async () => {
  const created = await accounts.createAccount(
    'race7-otp@example.test', 'old-password-1', 'customer');
  const authed = await accounts.authenticate('race7-otp@example.test', 'old-password-1');
  await accounts.changePassword(created!.id, undefined, 'old-password-1', 'new-password-2');
  // Main's credential-epoch guard and round7's auth binding both
  // refuse the stale proof; the epoch check fires first.
  expect(() => accounts.createLoginOtpChallenge(created!.id, '/', authed!.credential_epoch, authed!.authBinding))
    .toThrow('credential epoch mismatch');
  // Challenge issued under the current credential verifies and its
  // binding mints; after another change the binding is dead.
  const fresh = await accounts.authenticate('race7-otp@example.test', 'new-password-2');
  const challenge = accounts.createLoginOtpChallenge(created!.id, '/', fresh!.credential_epoch, fresh!.authBinding);
  const verified = accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code);
  expect(verified?.accountId).toBe(created!.id);
  await accounts.changePassword(created!.id, undefined, 'new-password-2', 'third-password-3');
  expect(() => accounts.startSession(created!.id, {
    otpVerified: true, authBinding: verified!.authBinding,
  })).toThrow('account unavailable');
});

test('OAuth link does not overwrite a password proven/reset during its hash', async () => {
  const id = Number(db.query(
    `INSERT INTO accounts (email, password_hash, role, balance, password_set, email_verified_at)
     VALUES ('race7-oauth@example.test', 'pre-registered-hash', 'customer', 0, 1, NULL)`,
  ).run().lastInsertRowid);
  const pending = oauth.findOrCreateOAuthAccount('race7-oauth@example.test', 'Owner');
  // While the pre-hijack invalidation hash runs, the mailbox owner
  // resets the password (proving the mailbox) — that credential wins.
  db.query(`UPDATE accounts SET password_hash = 'owner-reset-hash', password_set = 1,
    email_verified_at = ? WHERE id = ?`).run(Date.now(), id);
  const result = await pending;
  expect(result.id).toBe(id);
  expect(result.passwordInvalidated).toBe(false);
  const row = db.query<{ password_hash: string }, [number]>(
    'SELECT password_hash FROM accounts WHERE id = ?').get(id)!;
  expect(row.password_hash).toBe('owner-reset-hash');
});

test('recipe publish/import/update are idempotent; stale edit is refused', () => {
  const author = makeAccount();
  const first = recipes.publishRecipe({
    ownerAccountId: author, payload: recipePayload('Race7 pack'),
    idempotencyKey: 'race7-publish-0001',
  });
  const replay = recipes.publishRecipe({
    ownerAccountId: author, payload: recipePayload('Race7 pack'),
    idempotencyKey: 'race7-publish-0001',
  });
  expect(replay.recipe.id).toBe(first.recipe.id);
  expect(recipes.listMyRecipes(author)).toHaveLength(1);

  const imported = recipes.importRecipe({
    accountId: author, shareCode: first.share_code,
    idempotencyKey: 'race7-import-0001',
  });
  const importReplay = recipes.importRecipe({
    accountId: author, shareCode: first.share_code,
    idempotencyKey: 'race7-import-0001',
  });
  expect(importReplay.recipe.id).toBe(imported.recipe.id);
  expect(recipes.listMyRecipes(author)).toHaveLength(2);

  // Two tabs edit v1: the first lands v2, the stale second is refused
  // instead of silently overwriting; its retry with the same key
  // replays v2 rather than creating v3.
  const v2 = recipes.updateRecipe({
    recipeId: first.recipe.id, ownerAccountId: author,
    payload: recipePayload('Race7 pack v2'), expectedVersion: 1,
    idempotencyKey: 'race7-update-0001',
  });
  expect(v2.version).toBe(2);
  const v2Replay = recipes.updateRecipe({
    recipeId: first.recipe.id, ownerAccountId: author,
    payload: recipePayload('Race7 pack v2'), expectedVersion: 1,
    idempotencyKey: 'race7-update-0001',
  });
  expect(v2Replay.version).toBe(2);
  expect(() => recipes.updateRecipe({
    recipeId: first.recipe.id, ownerAccountId: author,
    payload: recipePayload('Race7 stale tab'), expectedVersion: 1,
  })).toThrow('recipe changed');
  expect(recipes.getRecipe(first.recipe.id, { id: author, role: 'customer' })?.version).toBe(2);
});

test('recipe report double-submit replays instead of erroring', () => {
  const author = makeAccount();
  const reporter = makeAccount();
  const view = recipes.publishRecipe({
    ownerAccountId: author, payload: recipePayload('Race7 report pack'),
  });
  const first = recipes.reportRecipe({ recipeId: view.recipe.id, reporterAccountId: reporter });
  const second = recipes.reportRecipe({ recipeId: view.recipe.id, reporterAccountId: reporter });
  expect(first.reportCount).toBe(1);
  expect(second.reportCount).toBe(1);
  expect(second.alreadyReported).toBe(true);
});

test('ticket create/reply double-submit deduplicates', () => {
  const customer = makeAccount();
  const first = accounts.createSupportTicket(
    customer, 'Server khong vao duoc', 'Kỹ thuật', 'Noi dung ticket du dai de hop le.');
  const second = accounts.createSupportTicket(
    customer, 'Server khong vao duoc', 'Kỹ thuật', 'Noi dung ticket du dai de hop le.');
  expect(second.id).toBe(first.id);
  expect(second.duplicate).toBe(true);
  expect(accounts.listSupportTickets(customer)).toHaveLength(1);

  const account = { id: customer, role: 'customer' } as Parameters<
    typeof accounts.replyToSupportTicket>[1];
  expect(accounts.replyToSupportTicket(first.id, account, 'Bo sung thong tin loi ket noi.'))
    .toBe(true);
  expect(accounts.replyToSupportTicket(first.id, account, 'Bo sung thong tin loi ket noi.'))
    .toBe(false);
  expect(accounts.listSupportReplies(first.id, customer)).toHaveLength(1);
});

test('stale security-settings form cannot disable customer OTP', () => {
  const admin = makeAccount('admin');
  accounts.updateSecuritySettings({
    actorAccountId: admin, requireCustomerLoginOtp: false,
    otpTtlMinutes: 10, loginBannerEnabled: false, loginBannerText: '',
  });
  const stale = accounts.getSecuritySettings();
  // Another admin enables OTP after the stale form was rendered.
  accounts.updateSecuritySettings({
    actorAccountId: admin, requireCustomerLoginOtp: true,
    otpTtlMinutes: 10, loginBannerEnabled: false, loginBannerText: '',
    expectedUpdatedAt: stale.updated_at,
  });
  expect(accounts.getSecuritySettings().require_customer_login_otp).toBe(1);
  expect(() => accounts.updateSecuritySettings({
    actorAccountId: admin, requireCustomerLoginOtp: false,
    otpTtlMinutes: 10, loginBannerEnabled: true, loginBannerText: 'banner',
    expectedUpdatedAt: stale.updated_at,
  })).toThrow('security settings changed');
  expect(accounts.getSecuritySettings().require_customer_login_otp).toBe(1);
  // Cleanup so later tests are not OTP-gated.
  accounts.updateSecuritySettings({
    actorAccountId: admin, requireCustomerLoginOtp: false,
    otpTtlMinutes: 10, loginBannerEnabled: false, loginBannerText: '',
    expectedUpdatedAt: accounts.getSecuritySettings().updated_at,
  });
});

test('completeTokenRotation cannot delete a newer rotation grace row', async () => {
  const admin = makeAccount('admin');
  const node = shop.saveInfraNode({
    actorId: admin,
    name: 'race7-rotation-node', driver: 'mica-agent',
    endpoint: 'https://node2.example.com', authToken: 'old-token-race7-0123456789abcdef',
    location: 'OVH SGP', cpuCores: 6, ramGb: 32, diskGb: 512, enabled: true,
  });
  rotation.beginTokenRotation(node.id, { actor: { id: admin, email: 'a@example.test' } });
  await rotation.confirmTokenRotation(node.id, {
    actor: { id: admin, email: 'a@example.test' }, probe: async () => true,
  });
  expect(rotation.getTokenRotation(node.id)?.state).toBe('grace');
  // During complete's probes, another admin force-completes, begins and
  // confirms a NEW rotation: the grace row now belongs to that one.
  let swapped = false;
  await expect(rotation.completeTokenRotation(node.id, {
    actor: { id: admin, email: 'a@example.test' },
    probe: async () => {
      if (!swapped) {
        swapped = true;
        db.query(`UPDATE node_token_rotations
          SET previous_token = 'newer-rotation-cipher', updated_at = updated_at + 1000
          WHERE node_id = ?`).run(node.id);
      }
      return true;
    },
  })).rejects.toThrow();
  const row = db.query<{ previous_token: string }, [string]>(
    'SELECT previous_token FROM node_token_rotations WHERE node_id = ?').get(node.id);
  expect(row?.previous_token).toBe('newer-rotation-cipher');
});

test('SSH key save returns the real row id and caps keys per account', () => {
  const customer = makeAccount();
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl race7';
  const first = shop.saveCustomerSshKey(customer, 'laptop', key);
  const second = shop.saveCustomerSshKey(customer, 'laptop-2', key);
  expect(second.id).toBe(first.id);
  expect(shop.listCustomerSshKeys(customer)).toHaveLength(1);
  expect(shop.deleteCustomerSshKey(customer, second.id)).toBe(true);

  for (let i = 0; i < shop.MAX_CUSTOMER_SSH_KEYS; i += 1) {
    db.query(`INSERT INTO customer_ssh_keys (id, account_id, label, public_key, fingerprint, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      crypto.randomUUID(), customer, `k${i}`, key, `fp-${i}`, Date.now());
  }
  expect(() => shop.saveCustomerSshKey(customer, 'one-too-many',
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJm race7b'))
    .toThrow(/tối đa|too many/i);
});

test('subdomain claim double-submit returns the existing claim', () => {
  const owner = makeAccount();
  const game = seedService(owner, 'game');
  const env = {
    MICAHOST_GAME_DOMAIN: 'play.example.gg',
    MICAHOST_WAKE_MODE: 'node',
    MICAHOST_ORIGIN: 'https://panel.example.gg',
  };
  const first = subdomain.claimGameSubdomain(
    { serviceId: game, accountId: owner, name: 'race7-smp' }, { env });
  const second = subdomain.claimGameSubdomain(
    { serviceId: game, accountId: owner, name: 'race7-smp' }, { env });
  expect(second.fqdn).toBe(first.fqdn);
});

test('backup and domain delete are idempotent on double-submit', () => {
  const owner = makeAccount();
  const serviceId = seedService(owner, 'web');
  const backupId = crypto.randomUUID();
  backups.ensureBackupSchema(db);
  db.query(`INSERT INTO service_backups (id, service_id, account_id, kind, status, paths_json, size_bytes, created_at)
    VALUES (?, ?, ?, 'manual', 'ready', '[]', 10, ?)`).run(backupId, serviceId, owner, Date.now());
  const artifactDir = join(dir, 'backups', serviceId);
  mkdirSync(artifactDir, { recursive: true });
  const artifact = join(artifactDir, `${backupId}.tar.gz`);
  writeFileSync(artifact, 'x'.repeat(10));
  backups.deleteServiceBackup(serviceId, backupId, owner);
  expect(existsSync(artifact)).toBe(false);
  expect(() => backups.deleteServiceBackup(serviceId, backupId, owner)).not.toThrow();

  const claim = domains.addServiceDomain({
    accountId: owner, serviceId, domain: 'race7.customer-site.dev', targetPort: 8080,
  });
  domains.deleteServiceDomain({ id: claim.id, accountId: owner, isAdmin: false });
  expect(() => domains.deleteServiceDomain({
    id: claim.id, accountId: owner, isAdmin: false,
  })).not.toThrow();
});

test('panel power actions for one service serialize in order', async () => {
  const order: string[] = [];
  const slow = locks.withServicePowerLock('svc-race7', async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    order.push('restart');
  });
  const queued = locks.withServicePowerLock('svc-race7', async () => {
    order.push('stop');
  });
  const other = locks.withServicePowerLock('svc-other', async () => {
    order.push('other');
  });
  await Promise.all([slow, queued, other]);
  expect(order.indexOf('restart')).toBeLessThan(order.indexOf('stop'));
  expect(order).toContain('other');
});
