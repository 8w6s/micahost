import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { createHmac } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-card-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let card: typeof import('./card-topup');
let customerId: number;
let adminId: number;
let staffId: number;
let seq = 0;
const key = () => `card-test-key-${++seq}-abcdef`;
const balance = (id: number) => database()
  .query<{ balance: number }, [number]>('SELECT COALESCE(balance,0) AS balance FROM accounts WHERE id = ?')
  .get(id)?.balance ?? 0;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  card = await import('./card-topup');
  const db = database();
  card.ensureCardTopupSchema(db);
  const insert = db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', ?)");
  customerId = Number(insert.run('card-customer@example.test', 'customer').lastInsertRowid);
  adminId = Number(insert.run('card-admin@example.test', 'admin').lastInsertRowid);
  staffId = Number(insert.run('card-staff@example.test', 'admin').lastInsertRowid);
  // Staff có role giới hạn (không phải full admin).
  db.query("INSERT INTO staff_roles (id, name, description, permissions_mask, created_at, updated_at) VALUES ('r1','Billing','','2',0,0)").run();
  db.query("UPDATE accounts SET staff_role_id = 'r1' WHERE id = ?").run(staffId);
  // Callback verify/process now require a resolved provider (kill-switch).
  card.saveCardTopupSettings({ enabled: true, mode: 'mock' }, adminId);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('credit math: 82% mệnh giá, làm tròn xuống, snapshot tỷ lệ lúc gửi', async () => {
  card.resetCardTopupRateLimits();
  const mock = new card.MockCardProvider();
  const before = balance(customerId);
  const out = await card.submitCardTopup(customerId,
    { cardType: 'viettel', denominationVnd: 20_000, serial: 'SER100001', pin: '123456781234' },
    { idempotencyKey: key(), provider: mock });
  expect(out).toMatchObject({ status: 'credited', creditBps: 8200, creditVnd: 16_400, creditedVnd: 16_400 });
  expect(balance(customerId)).toBe(before + 16_400);
  const tx = database().query<{ amount: number; reference_type: string }, [string]>(
    'SELECT amount, reference_type FROM wallet_transactions WHERE reference_id = ?',
  ).get(out.id);
  expect(tx).toEqual({ amount: 16_400, reference_type: 'card_topup' });
});

test('PIN/serial không lưu plaintext trong DB', async () => {
  const row = database().query<Record<string, unknown>, []>(
    "SELECT * FROM card_topups WHERE serial_last4 = '0001'",
  ).get()!;
  const dump = JSON.stringify(row);
  expect(dump).not.toContain('123456781234');
  expect(dump).not.toContain('SER100001');
  expect(row.pin_last4).toBe('1234');
  expect(String(row.pin_hash)).toMatch(/^[a-f0-9]{64}$/);
});

test('thẻ sai/đã dùng bị từ chối, không credit', async () => {
  const before = balance(customerId);
  const out = await card.submitCardTopup(customerId,
    { cardType: 'mobifone', denominationVnd: 50_000, serial: 'SER200002', pin: '999988880000' },
    { idempotencyKey: key(), provider: new card.MockCardProvider() });
  expect(out.status).toBe('rejected');
  expect(out.creditedVnd).toBe(0);
  expect(balance(customerId)).toBe(before);
});

test('thiếu idempotency key bị chặn; gửi lại cùng key không credit hai lần', async () => {
  await expect(card.submitCardTopup(customerId,
    { cardType: 'viettel', denominationVnd: 10_000, serial: 'SER300003', pin: '111122223333' },
    { provider: new card.MockCardProvider() })).rejects.toThrow('invalid idempotency key');

  const k = key();
  const before = balance(customerId);
  const first = await card.submitCardTopup(customerId,
    { cardType: 'viettel', denominationVnd: 10_000, serial: 'SER300003', pin: '111122223333' },
    { idempotencyKey: k, provider: new card.MockCardProvider() });
  const replay = await card.submitCardTopup(customerId,
    { cardType: 'viettel', denominationVnd: 10_000, serial: 'SER300003', pin: '111122223333' },
    { idempotencyKey: k, provider: new card.MockCardProvider() });
  expect(replay.id).toBe(first.id);
  expect(balance(customerId)).toBe(before + 8_200);
  // Cùng thẻ, key mới -> chặn trùng.
  await expect(card.submitCardTopup(customerId,
    { cardType: 'viettel', denominationVnd: 10_000, serial: 'SER300003', pin: '111122223333' },
    { idempotencyKey: key(), provider: new card.MockCardProvider() }))
    .rejects.toThrow('card already submitted');
});

test('callback replay + poll race chỉ credit đúng một lần', async () => {
  const mock = new card.MockCardProvider();
  const pending = await card.submitCardTopup(customerId,
    { cardType: 'vinaphone', denominationVnd: 100_000, serial: 'SER400004', pin: '555566669999' },
    { idempotencyKey: key(), provider: mock });
  expect(pending.status).toBe('pending');
  const before = balance(customerId);
  mock.checkResults.set(pending.id, { status: 'credited', providerRef: 'mock-x', actualDenominationVnd: 100_000 });
  const cb = () => card.processCardCallback({ request_id: pending.id, status: 1, amount: 100_000, trans_id: 'tx-1' });
  const [poll, callback] = await Promise.all([
    card.reconcileCardTopup(pending.id, { provider: mock }),
    Promise.resolve().then(cb),
  ]);
  const replay = cb();
  expect([poll.applied, callback.applied].filter(Boolean).length).toBe(1);
  expect(replay.applied).toBe(false);
  expect(balance(customerId)).toBe(before + 82_000);
  const credits = database().query<{ cnt: number }, [string]>(
    "SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE reference_type = 'card_topup' AND reference_id = ?",
  ).get(pending.id)?.cnt;
  expect(credits).toBe(1);
});

test('sai mệnh giá vào needs_review, admin duyệt credit có audit; staff thường bị chặn', async () => {
  const mock = new card.MockCardProvider();
  const pending = await card.submitCardTopup(customerId,
    { cardType: 'zing', denominationVnd: 100_000, serial: 'SER500005', pin: '777788889999' },
    { idempotencyKey: key(), provider: mock });
  const outcome = card.applyCardProviderResult(pending.id,
    { status: 'wrong_amount', providerRef: 'tx-2', actualDenominationVnd: 50_000 });
  expect(outcome.status).toBe('needs_review');
  const before = balance(customerId);
  expect(() => card.resolveCardTopupByAdmin(
    { topupId: pending.id, adminId: staffId, action: 'credit', note: 'staff thử duyệt' },
  )).toThrow('quản trị tối cao');
  const resolved = card.resolveCardTopupByAdmin(
    { topupId: pending.id, adminId, action: 'credit', note: 'Thẻ thực tế 50k, ghi nhận 82% của 50k', creditVndOverride: 41_000 },
  );
  expect(resolved).toEqual({ status: 'credited', creditedVnd: 41_000 });
  expect(balance(customerId)).toBe(before + 41_000);
  const audit = database().query<{ action: string; detail: string }, [string]>(
    "SELECT action, detail FROM admin_audit_logs WHERE target_type = 'card_topup' AND target_id = ?",
  ).get(pending.id);
  expect(audit?.action).toContain('thẻ cào');
  expect(audit?.detail).not.toContain('777788889999');
  // Duyệt lại không credit thêm.
  expect(() => card.resolveCardTopupByAdmin(
    { topupId: pending.id, adminId, action: 'credit', note: 'duyệt lại lần hai' },
  )).toThrow('đã được ghi nhận');
  expect(balance(customerId)).toBe(before + 41_000);
});

test('admin reject thẻ pending không credit và có audit', async () => {
  card.resetCardTopupRateLimits();
  const pending = await card.submitCardTopup(customerId,
    { cardType: 'garena', denominationVnd: 20_000, serial: 'SER600006', pin: '121212129999' },
    { idempotencyKey: key(), provider: new card.MockCardProvider() });
  const before = balance(customerId);
  const resolved = card.resolveCardTopupByAdmin(
    { topupId: pending.id, adminId, action: 'reject', note: 'Cổng báo thẻ không tồn tại' },
  );
  expect(resolved.status).toBe('rejected');
  expect(balance(customerId)).toBe(before);
});

test('rate limit theo tài khoản', async () => {
  card.resetCardTopupRateLimits();
  const mock = new card.MockCardProvider();
  for (let i = 0; i < card.CARD_SUBMIT_LIMIT_PER_ACCOUNT; i += 1) {
    await card.submitCardTopup(customerId,
      { cardType: 'vcoin', denominationVnd: 10_000, serial: `SER7${10000 + i}`, pin: `34343434${1000 + i}` },
      { idempotencyKey: key(), provider: mock });
  }
  await expect(card.submitCardTopup(customerId,
    { cardType: 'vcoin', denominationVnd: 10_000, serial: 'SER799999', pin: '343434349999' },
    { idempotencyKey: key(), provider: mock })).rejects.toThrow('rate limited');
  card.resetCardTopupRateLimits();
});

test('mock tắt ở production trừ khi env bật tường minh; settings DB không đủ', () => {
  const settings = {
    enabled: true, mode: 'mock' as const, base_url: '', partner_id: '', api_key: '', callback_secret: '',
  };
  expect(card.resolveCardProviderConfig({ NODE_ENV: 'production' }, settings)).toBeNull();
  expect(card.resolveCardProviderConfig({ NODE_ENV: 'production', MICAHOST_CARD_MOCK: '1' }, settings)?.kind).toBe('mock');
  expect(card.resolveCardProviderConfig({}, settings)?.kind).toBe('mock');
  expect(card.resolveCardProviderConfig({ NODE_ENV: 'production' },
    { ...settings, enabled: false })).toBeNull();
  // HTTP thiếu key -> unavailable, không rơi về mock.
  expect(card.resolveCardProviderConfig({},
    { enabled: true, mode: 'http', base_url: 'https://gw.example.test', partner_id: 'p', api_key: '', callback_secret: '' }))
    .toBeNull();
});

test('callback signature: HMAC đúng qua, sai/thiếu secret ở prod bị chặn', () => {
  const body = JSON.stringify({ request_id: 'x', status: 1 });
  const secret = 'callback-secret-test-123456';
  const sig = createHmac('sha256', secret).update(body).digest('hex');
  const settings = {
    enabled: true, mode: 'http' as const, base_url: 'https://gw.example.test',
    partner_id: 'p', api_key: 'k', callback_secret: secret,
  };
  expect(card.verifyCardCallbackSignature(body, sig, {}, settings)).toBe(true);
  expect(card.verifyCardCallbackSignature(body, `sha256=${sig}`, {}, settings)).toBe(true);
  expect(card.verifyCardCallbackSignature(body, 'deadbeef', {}, settings)).toBe(false);
  expect(card.verifyCardCallbackSignature(body, null, {}, settings)).toBe(false);
  const noSecret = { ...settings, callback_secret: '' };
  expect(card.verifyCardCallbackSignature(body, null, { NODE_ENV: 'production' }, noSecret)).toBe(false);
  // Thiếu NODE_ENV không còn là "dev": fail-closed trừ dev/test tường minh.
  expect(card.verifyCardCallbackSignature(body, null, {}, noSecret)).toBe(false);
  expect(card.verifyCardCallbackSignature(body, null, { NODE_ENV: 'test' }, noSecret)).toBe(true);
  expect(card.verifyCardCallbackSignature(body, null, { MICAHOST_CARD_MOCK: '1' }, noSecret)).toBe(true);
  expect(card.verifyCardCallbackSignature(body, null,
    { NODE_ENV: 'production', MICAHOST_CARD_MOCK: '1' }, noSecret)).toBe(false);
});

test('settings cổng thẻ mã hoá key at-rest, chỉ full admin sửa', () => {
  expect(() => card.saveCardTopupSettings({ enabled: true, mode: 'mock' }, staffId))
    .toThrow('quản trị tối cao');
  card.saveCardTopupSettings({
    enabled: true, mode: 'http', base_url: 'https://gw.example.test',
    partner_id: 'partner-1', api_key: 'super-secret-api-key', callback_secret: 'cb-secret-1234567890',
  }, adminId);
  const raw = database().query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key = 'card_topup_settings_v1'",
  ).get()!.value;
  expect(raw).not.toContain('super-secret-api-key');
  expect(raw).not.toContain('cb-secret-1234567890');
  expect(card.getCardTopupSettings().api_key).toBe('super-secret-api-key');
  // Về mock đang bật: callback các test sau cần provider resolved.
  card.saveCardTopupSettings({ enabled: true, mode: 'mock', base_url: '', partner_id: '' }, adminId);
});

test('HTTP provider ký md5 đúng mẫu charging v2 và map status', async () => {
  const seen: Record<string, string>[] = [];
  const provider = new card.HttpCardProvider(
    { kind: 'http', baseUrl: 'https://gw.example.test', partnerId: 'pid', apiKey: 'pkey', callbackSecret: '' },
    (async (_url: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)));
      return Response.json({ status: 99, trans_id: 'tx-9' });
    }) as typeof fetch,
  );
  const result = await provider.submit({
    requestId: 'req-1', cardType: 'viettel', serial: 'SER1', pin: 'PIN1', denominationVnd: 20_000,
  });
  expect(result).toMatchObject({ status: 'pending', providerRef: 'tx-9' });
  const { createHash } = await import('node:crypto');
  const expectedSign = createHash('md5')
    .update('pkey' + 'PIN1' + 'charging' + 'pid' + 'req-1' + 'SER1' + 'VIETTEL').digest('hex');
  expect(seen[0].sign).toBe(expectedSign);
  expect(card.mapChargingStatus(1)).toBe('credited');
  expect(card.mapChargingStatus(2)).toBe('wrong_amount');
  expect(card.mapChargingStatus(3)).toBe('rejected');
});

test('bulk credit: thẻ rõ mệnh giá ghi nhận một lượt, thẻ sai mệnh giá bị bỏ qua riêng', async () => {
  card.resetCardTopupRateLimits();
  const mock = new card.MockCardProvider();
  const clear1 = await card.submitCardTopup(customerId,
    { cardType: 'viettel', denominationVnd: 50_000, serial: 'SERBULK001', pin: '111122229999' },
    { idempotencyKey: key(), provider: mock });
  const clear2 = await card.submitCardTopup(customerId,
    { cardType: 'mobifone', denominationVnd: 20_000, serial: 'SERBULK002', pin: '333344449999' },
    { idempotencyKey: key(), provider: mock });
  const wrong = await card.submitCardTopup(customerId,
    { cardType: 'zing', denominationVnd: 100_000, serial: 'SERBULK003', pin: '555566669999' },
    { idempotencyKey: key(), provider: mock });
  card.applyCardProviderResult(wrong.id,
    { status: 'wrong_amount', providerRef: 'tx-bulk' });
  const before = balance(customerId);
  const result = card.resolveCardTopupsBulkByAdmin({
    topupIds: [clear1.id, clear2.id, wrong.id, clear1.id],
    adminId,
    note: 'Đã đối soát cổng thẻ, ghi nhận vào ví khách.',
  });
  // Trùng id bị dedupe; thẻ sai mệnh giá không tự ghi nhận theo khai báo.
  expect(result.credited).toBe(2);
  expect(result.failed).toBe(1);
  expect(result.creditedVnd).toBe(41_000 + 16_400);
  expect(balance(customerId)).toBe(before + 41_000 + 16_400);
  const wrongRow = database().query<{ status: string }, [string]>(
    'SELECT status FROM card_topups WHERE id = ?',
  ).get(wrong.id);
  expect(wrongRow?.status).toBe('needs_review');
  // Staff thường bulk cũng bị chặn từng thẻ, không credit đồng nào.
  const staffResult = card.resolveCardTopupsBulkByAdmin({
    topupIds: [wrong.id], adminId: staffId, note: 'staff thử bulk duyệt thẻ',
  });
  expect(staffResult).toMatchObject({ credited: 0, failed: 1, creditedVnd: 0, alreadyCredited: 0, truncated: 0 });
});

test('needs_review + callback rejected vẫn ở hàng admin, không thành terminal', async () => {
  card.resetCardTopupRateLimits();
  const mock = new card.MockCardProvider();
  const pending = await card.submitCardTopup(customerId,
    { cardType: 'viettel', denominationVnd: 100_000, serial: 'SERREV001', pin: '121234349999' },
    { idempotencyKey: key(), provider: mock });
  card.applyCardProviderResult(pending.id,
    { status: 'wrong_amount', providerRef: 'tx-rev', actualDenominationVnd: 50_000 });
  const before = balance(customerId);
  const cb = card.processCardCallback(
    { request_id: pending.id, status: 3, amount: 50_000, trans_id: 'tx-rev-2' });
  expect(cb.topupStatus).toBe('needs_review');
  expect(card.getCardTopup(pending.id)?.status).toBe('needs_review');
  expect(card.listAdminCardTopups('open', 100).some((r) => r.id === pending.id)).toBe(true);
  expect(balance(customerId)).toBe(before);
  // Callback sau báo đúng mệnh giá khai báo nhưng trái actual đã ghi:
  // không tự credit đủ, vẫn needs_review và actual cũ không bị ghi đè.
  const cb2 = card.processCardCallback(
    { request_id: pending.id, status: 1, amount: 100_000, trans_id: 'tx-rev-3' });
  expect(cb2.topupStatus).toBe('needs_review');
  expect(card.getCardTopup(pending.id)?.actual_denomination_vnd).toBe(50_000);
  expect(balance(customerId)).toBe(before);
});

test('callback request_id viết hoa vẫn khớp; status/amount méo kiểu không thành tiền', async () => {
  card.resetCardTopupRateLimits();
  const mock = new card.MockCardProvider();
  const pending = await card.submitCardTopup(customerId,
    { cardType: 'mobifone', denominationVnd: 20_000, serial: 'SERUPPER01', pin: '565678789999' },
    { idempotencyKey: key(), provider: mock });
  const before = balance(customerId);
  // status=true / amount="2e4" không được ép kiểu thành credited.
  const forged = card.processCardCallback(
    { request_id: pending.id, status: true, amount: '2e4' } as never);
  expect(forged.topupStatus).toBe('pending');
  expect(balance(customerId)).toBe(before);
  const cb = card.processCardCallback(
    { request_id: pending.id.toUpperCase(), status: 1, amount: 20_000, trans_id: 'tx-upper' });
  expect(cb).toMatchObject({ ok: true, applied: true, topupStatus: 'credited' });
  expect(balance(customerId)).toBe(before + 16_400);
});

test('thêm env pepper sau khi có dữ liệu vẫn chặn thẻ trùng', async () => {
  card.resetCardTopupRateLimits();
  const mock = new card.MockCardProvider();
  await card.submitCardTopup(customerId,
    { cardType: 'vinaphone', denominationVnd: 10_000, serial: 'SERPEPPER1', pin: '909090901234' },
    { idempotencyKey: key(), provider: mock });
  await expect(card.submitCardTopup(customerId,
    { cardType: 'vinaphone', denominationVnd: 10_000, serial: 'SERPEPPER1', pin: '909090901234' },
    {
      idempotencyKey: key(), provider: mock,
      env: { MICAHOST_CARD_HASH_PEPPER: 'env-pepper-added-later-0123456789abcdef' },
    })).rejects.toThrow('card already submitted');
});

test('bật HTTP thiếu callback secret đủ dài bị chặn', () => {
  const prevEnvSecret = process.env.MICAHOST_CARD_CALLBACK_SECRET;
  delete process.env.MICAHOST_CARD_CALLBACK_SECRET;
  try {
    expect(() => card.saveCardTopupSettings({
      enabled: true, mode: 'http', base_url: 'https://gw.example.test',
      partner_id: 'partner-1', api_key: 'super-secret-api-key', callback_secret: 'short',
    }, adminId)).toThrow('callback secret');
  } finally {
    if (prevEnvSecret === undefined) delete process.env.MICAHOST_CARD_CALLBACK_SECRET;
    else process.env.MICAHOST_CARD_CALLBACK_SECRET = prevEnvSecret;
    card.saveCardTopupSettings({ enabled: true, mode: 'mock', base_url: '', partner_id: '' }, adminId);
  }
});

test('actual sai mệnh giá + callback credited thiếu amount không credit theo khai báo', async () => {
  card.resetCardTopupRateLimits();
  const mock = new card.MockCardProvider();
  const pending = await card.submitCardTopup(customerId,
    { cardType: 'viettel', denominationVnd: 100_000, serial: 'SERACT001', pin: '135713579999' },
    { idempotencyKey: key(), provider: mock });
  card.applyCardProviderResult(pending.id,
    { status: 'wrong_amount', providerRef: 'tx-act', actualDenominationVnd: 10_000 });
  const before = balance(customerId);
  const cb = card.processCardCallback({ request_id: pending.id, status: 1, trans_id: 'tx-act-2' });
  expect(cb.topupStatus).toBe('needs_review');
  expect(card.getCardTopup(pending.id)?.reject_reason).toBe('wrong_amount');
  expect(balance(customerId)).toBe(before);
});

test('kill-switch env tắt mọi đường provider; response provider hỏng JSON bị sanitize', async () => {
  const settings = {
    enabled: true, mode: 'http' as const, base_url: 'https://gw.example.test',
    partner_id: 'p', api_key: 'k', callback_secret: 'x'.repeat(20),
  };
  expect(card.resolveCardProviderConfig(
    { MICAHOST_CARD_PROVIDER_URL: 'https://gw.example.test', MICAHOST_CARD_ENABLED: '0' }, settings,
  )).toBeNull();
  expect(card.resolveCardProviderConfig(
    { MICAHOST_CARD_MOCK: '1', MICAHOST_CARD_ENABLED: 'false' }, settings,
  )).toBeNull();
  const provider = new card.HttpCardProvider(
    { kind: 'http', baseUrl: 'https://gw.example.test', partnerId: 'pid', apiKey: 'pkey', callbackSecret: '' },
    (async () => new Response('not-json{secret-body', { status: 200 })) as unknown as typeof fetch,
  );
  await expect(provider.check({ requestId: 'req-x', providerRef: '' }))
    .rejects.toThrow('card provider bad response');
});

test('trần dò PIN theo serial và pending quá 72h chuyển admin', async () => {
  card.resetCardTopupRateLimits();
  const db = database();
  const serialHash = card.hashCardSecret('serial', 'viettel', 'SERGUESS01');
  for (let i = 0; i < card.CARD_SERIAL_REJECTED_MAX_PER_DAY; i += 1) {
    db.query(`INSERT INTO card_topups (id, account_id, provider, card_type, denomination_vnd,
        credit_bps, credit_vnd, serial_hash, serial_last4, pin_hash, pin_last4, status,
        reject_reason, created_at, updated_at)
      VALUES (?, ?, 'http', 'viettel', 10000, 8200, 8200, ?, 'SS01', ?, '0000', 'rejected',
        'invalid_or_used', ?, ?)`)
      .run(crypto.randomUUID(), customerId, serialHash, `guess-pin-${i}`, Date.now(), Date.now());
  }
  const guesserId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role) VALUES ('card-guesser@example.test', 'test', 'customer')",
  ).run().lastInsertRowid);
  await expect(card.submitCardTopup(guesserId,
    { cardType: 'viettel', denominationVnd: 10_000, serial: 'SERGUESS01', pin: '246824681234' },
    { idempotencyKey: key(), provider: new card.MockCardProvider() }))
    .rejects.toThrow('rate limited');

  const oldId = crypto.randomUUID();
  const old = Date.now() - card.CARD_PENDING_MAX_AGE_MS - 60_000;
  db.query(`INSERT INTO card_topups (id, account_id, provider, card_type, denomination_vnd,
      credit_bps, credit_vnd, serial_hash, serial_last4, pin_hash, pin_last4, status,
      created_at, updated_at)
    VALUES (?, ?, 'mock', 'viettel', 10000, 8200, 8200, ?, 'OLD1', ?, '9999', 'pending', ?, ?)`)
    .run(oldId, customerId, `old-serial-${oldId}`, `old-pin-${oldId}`, old, old);
  await card.reconcilePendingCardTopups(50, { provider: new card.MockCardProvider() });
  expect(card.getCardTopup(oldId)).toMatchObject({
    status: 'needs_review', reject_reason: 'pending_timeout',
  });
});
