import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-eggs-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let recipes: typeof import('./egg-recipes');
let authorId: number;
let friendId: number;
let outsiderId: number;
let adminId: number;
const installedFiles: Array<{ serviceId: string; artifacts: unknown[] }> = [];

const PRODUCT_ID = 'egg-test-game';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function payload(name = 'SMP nhóm bạn', versionId = '5.4.141') {
  return {
    schema: 'mica-recipe/1',
    name,
    description: 'Paper + LuckPerms cho nhóm bạn.',
    baseEggId: 'minecraft-paper',
    runtimeVersion: '26.3',
    tags: ['smp', 'sinh-ton'],
    artifacts: [{
      kind: 'plugin', name: 'LuckPerms',
      source: { type: 'modrinth', projectId: 'luckperms', versionId },
      fileName: `LuckPerms-${versionId}.jar`, sha256: sha(`luckperms-${versionId}`),
    }],
    configOverrides: { 'server.properties': { 'max-players': '20' } },
    variables: { MINECRAFT_VERSION: '26.3' },
  };
}

function setBalance(accountId: number, balance: number) {
  database().query('UPDATE accounts SET balance = ? WHERE id = ?').run(balance, accountId);
}
function balanceOf(accountId: number): number {
  return database().query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
  ).get(accountId)?.balance ?? 0;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  recipes = await import('./egg-recipes');
  const db = database();
  const insert = db.query(
    "INSERT INTO accounts (email, password_hash, role, full_name) VALUES (?, 'test', ?, ?)",
  );
  authorId = Number(insert.run('author@example.test', 'customer', 'Tác Giả').lastInsertRowid);
  friendId = Number(insert.run('friend@example.test', 'customer', 'Bạn Bè').lastInsertRowid);
  outsiderId = Number(insert.run('outsider@example.test', 'customer', 'Người Ngoài').lastInsertRowid);
  adminId = Number(insert.run('admin@example.test', 'admin', 'Admin').lastInsertRowid);
  // H2: recipe-use chịu quota tháng — fixture nới quota để test cài đặt
  // không phụ thuộc trần node mặc định.
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('publish_config_v1', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify({ nodeRamGb: 256, hostReserveRamGb: 4, quotaPercent: 100, waitlistHoldHours: 48, waitlistNotifyMode: 'auto' }), Date.now());
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', 'Minecraft Nhóm', '2 vCPU', '4 GB', '20 GB', 'Chơi nhóm', 120000, '["Singapore"]', 1, 0, ?, 0)`)
    .run(PRODUCT_ID, JSON.stringify({ eggId: 'minecraft-paper', dockerImage: 'test/paper' }));
  // H7 install deps: artifact bytes match the pinned sha in payload();
  // provision activates the service; installFiles records what was written.
  recipes.setRecipeInstallDepsForTests({
    downloadArtifact: async (artifact) => new TextEncoder().encode(
      `luckperms-${artifact.source.versionId}`),
    provision: async (serviceId) => {
      database().query("UPDATE services SET status = 'active' WHERE id = ?").run(serviceId);
    },
    installFiles: async (input) => { installedFiles.push(input); },
  });
});

afterAll(() => {
  recipes.setRecipeInstallDepsForTests(null);
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('publish -> gallery search/tags -> detail with share code', () => {
  const view = recipes.publishRecipe({ ownerAccountId: authorId, payload: payload() });
  expect(view.recipe.visibility).toBe('public');
  expect(view.version).toBe(1);
  expect(view.share_code.startsWith('MICA1.')).toBe(true);

  const gallery = recipes.listGallery({ q: 'luckperms' });
  expect(gallery.map((item) => item.recipe.id)).toContain(view.recipe.id);
  expect(recipes.listGallery({ tag: 'sinh-ton' }).length).toBeGreaterThan(0);
  expect(recipes.listGallery({ tag: 'khong-co' })).toHaveLength(0);
  expect(recipes.listGalleryTags().some((item) => item.tag === 'smp')).toBe(true);

  const detail = recipes.getRecipe(view.recipe.id, null);
  expect(detail?.payload.artifacts[0].source.projectId).toBe('luckperms');
  expect(detail?.is_owner).toBe(false);
});

test('only the owner can edit; editing creates a new version', () => {
  const view = recipes.publishRecipe({ ownerAccountId: authorId, payload: payload('Bản sửa đổi') });
  expect(() => recipes.updateRecipe({
    recipeId: view.recipe.id, ownerAccountId: friendId, payload: payload('Cướp công thức'),
  })).toThrow('owner only');

  const v2 = recipes.updateRecipe({
    recipeId: view.recipe.id, ownerAccountId: authorId,
    payload: payload('Bản sửa đổi', '5.5.0'), changelog: 'Cập nhật LuckPerms',
  });
  expect(v2.version).toBe(2);
  expect(v2.payload.artifacts[0].source.versionId).toBe('5.5.0');
  // v1 vẫn đọc được nguyên trạng.
  const v1 = recipes.getRecipe(view.recipe.id, null, 1);
  expect(v1?.payload.artifacts[0].source.versionId).toBe('5.4.141');
  expect(v1?.versions.map((item) => item.version)).toEqual([2, 1]);
});

test('private recipes are invisible to others; hidden recipes are not installable', async () => {
  const priv = recipes.publishRecipe({
    ownerAccountId: authorId, payload: payload('Bản riêng tư'), visibility: 'private',
  });
  expect(recipes.getRecipe(priv.recipe.id, null)).toBeNull();
  expect(recipes.getRecipe(priv.recipe.id, { id: friendId, role: 'customer' })).toBeNull();
  expect(recipes.getRecipe(priv.recipe.id, { id: authorId, role: 'customer' })).not.toBeNull();
  expect(recipes.listGallery({ q: 'riêng tư' })).toHaveLength(0);
  await expect(recipes.useRecipe({
    recipeId: priv.recipe.id, accountId: friendId, productId: PRODUCT_ID,
  })).rejects.toThrow('recipe not found');

  const pub = recipes.publishRecipe({ ownerAccountId: authorId, payload: payload('Bản bị ẩn') });
  recipes.setRecipeVisibility({
    recipeId: pub.recipe.id, actor: { id: adminId, role: 'admin', isFullAdmin: true }, visibility: 'hidden',
  });
  expect(recipes.getRecipe(pub.recipe.id, null)).toBeNull();
  setBalance(friendId, 500_000);
  await expect(recipes.useRecipe({
    recipeId: pub.recipe.id, accountId: friendId, productId: PRODUCT_ID,
  })).rejects.toThrow('recipe not found');
  // Chủ cũng không cài bản đang bị kiểm duyệt ẩn.
  await expect(recipes.useRecipe({
    recipeId: pub.recipe.id, accountId: authorId, productId: PRODUCT_ID,
  })).rejects.toThrow('recipe hidden');
  // Người ngoài không tự hiện lại được; admin thì được.
  expect(() => recipes.setRecipeVisibility({
    recipeId: pub.recipe.id, actor: { id: authorId, role: 'customer' }, visibility: 'public',
  })).toThrow('recipe hidden');
  recipes.setRecipeVisibility({
    recipeId: pub.recipe.id, actor: { id: adminId, role: 'admin', isFullAdmin: true }, visibility: 'public',
  });
  expect(recipes.getRecipe(pub.recipe.id, null)).not.toBeNull();
});

test('fork keeps attribution and starts private under the forker', () => {
  const source = recipes.publishRecipe({ ownerAccountId: authorId, payload: payload('Bản gốc hay') });
  const fork = recipes.forkRecipe({ recipeId: source.recipe.id, accountId: friendId });
  expect(fork.recipe.owner_account_id).toBe(friendId);
  expect(fork.recipe.visibility).toBe('private');
  expect(fork.recipe.forked_from_id).toBe(source.recipe.id);
  expect(fork.payload.name).toContain('(remix)');
  expect(fork.payload.attribution).toEqual({
    forkedFromName: 'Bản gốc hay',
    forkedFromAuthor: 'Tác Giả',
    forkedFromRecipeId: source.recipe.id,
    forkedFromVersion: 1,
  });
  // Fork bản riêng tư của người khác bị chặn.
  const priv = recipes.publishRecipe({
    ownerAccountId: authorId, payload: payload('Không fork được'), visibility: 'private',
  });
  expect(() => recipes.forkRecipe({ recipeId: priv.recipe.id, accountId: friendId }))
    .toThrow('recipe not found');
});

test('import share code creates a private copy; export round-trips', () => {
  const source = recipes.publishRecipe({ ownerAccountId: authorId, payload: payload('Bản chia sẻ mã') });
  const exported = recipes.exportRecipe(source.recipe.id, null);
  expect(exported.fileName.endsWith('.mica-recipe.json')).toBe(true);
  const imported = recipes.importRecipe({ accountId: friendId, shareCode: exported.shareCode });
  expect(imported.recipe.owner_account_id).toBe(friendId);
  expect(imported.recipe.visibility).toBe('private');
  expect(imported.payload.name).toBe('Bản chia sẻ mã');
  expect(imported.content_hash).toBe(source.content_hash);
  expect(() => recipes.importRecipe({ accountId: friendId, shareCode: 'MICA1.sai.ma' })).toThrow();
});

test('use recipe: wallet pays, artifacts installed, version pinned against later v2', async () => {
  const view = recipes.publishRecipe({ ownerAccountId: authorId, payload: payload('Bản để cài') });
  setBalance(friendId, 200_000);
  const installsBefore = installedFiles.length;
  const result = await recipes.useRecipe({
    recipeId: view.recipe.id, accountId: friendId, productId: PRODUCT_ID, version: 1,
  });
  expect(result.amount).toBe(120_000);
  expect(result.version).toBe(1);
  expect(result.serviceStatus).toBe('active');
  expect(installedFiles.length).toBe(installsBefore + 1);
  expect(installedFiles[installedFiles.length - 1].artifacts).toHaveLength(1);
  expect(balanceOf(friendId)).toBe(80_000);

  const service = database().query<{ status: string; panel_type: string }, [string]>(
    'SELECT status, panel_type FROM services WHERE id = ?',
  ).get(result.serviceId);
  expect(service).toEqual({ status: 'active', panel_type: 'game' });
  const install = database().query<{ version: number; content_hash: string }, [string]>(
    'SELECT version, content_hash FROM egg_recipe_installs WHERE id = ?',
  ).get(result.installId);
  expect(install?.version).toBe(1);
  expect(install?.content_hash).toBe(view.content_hash);

  // Tác giả ra v2: bản cài vẫn ghim v1 + hash v1.
  recipes.updateRecipe({
    recipeId: view.recipe.id, ownerAccountId: authorId, payload: payload('Bản để cài', '9.9.9'),
  });
  const after = database().query<{ version: number; content_hash: string }, [string]>(
    'SELECT version, content_hash FROM egg_recipe_installs WHERE id = ?',
  ).get(result.installId);
  expect(after).toEqual(install!);
  expect(recipes.getRecipe(view.recipe.id, null)?.version).toBe(2);
  expect(recipes.listMyInstalls(friendId)[0].version).toBe(1);
});

test('use recipe with insufficient balance charges nothing', async () => {
  const view = recipes.publishRecipe({ ownerAccountId: authorId, payload: payload('Bản đắt') });
  setBalance(outsiderId, 1_000);
  await expect(recipes.useRecipe({
    recipeId: view.recipe.id, accountId: outsiderId, productId: PRODUCT_ID,
  })).rejects.toThrow('insufficient balance');
  expect(balanceOf(outsiderId)).toBe(1_000);
  expect(recipes.listMyInstalls(outsiderId)).toHaveLength(0);
});

test('reports auto-hide after distinct reporters; owner cannot report own', () => {
  const view = recipes.publishRecipe({ ownerAccountId: authorId, payload: payload('Bản đáng ngờ') });
  expect(() => recipes.reportRecipe({ recipeId: view.recipe.id, reporterAccountId: authorId }))
    .toThrow('cannot report own recipe');
  expect(recipes.reportRecipe({ recipeId: view.recipe.id, reporterAccountId: friendId, reason: 'plugin lạ' }))
    .toEqual({ reportCount: 1, hidden: false });
  expect(() => recipes.reportRecipe({ recipeId: view.recipe.id, reporterAccountId: friendId }))
    .toThrow('already reported');
  recipes.reportRecipe({ recipeId: view.recipe.id, reporterAccountId: outsiderId });
  const third = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, full_name) VALUES ('third@example.test', 'test', 'customer', 'Người Ba')",
  ).run().lastInsertRowid);
  expect(recipes.reportRecipe({ recipeId: view.recipe.id, reporterAccountId: third }))
    .toEqual({ reportCount: 3, hidden: true });
  expect(recipes.getRecipe(view.recipe.id, null)).toBeNull();
  expect(recipes.listGallery({ q: 'đáng ngờ' })).toHaveLength(0);
});

test('publish rate limit per account', () => {
  const spammer = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, full_name) VALUES ('spam@example.test', 'test', 'customer', 'Spam')",
  ).run().lastInsertRowid);
  for (let i = 0; i < recipes.RECIPE_PUBLISH_PER_HOUR; i += 1) {
    recipes.publishRecipe({ ownerAccountId: spammer, payload: payload(`Spam ${i}`) });
  }
  expect(() => recipes.publishRecipe({ ownerAccountId: spammer, payload: payload('Spam nữa') }))
    .toThrow('publish rate limited');
});


test('H7: egg mismatch and provision failure charge nothing / refund fully', async () => {
  const view = recipes.publishRecipe({ ownerAccountId: outsiderId, payload: payload('Bản khớp egg') });
  setBalance(friendId, 200_000);
  // Product bound to a different egg.
  database().query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('egg-test-bedrock', 'hosting', 'game', 'Bedrock', '2 vCPU', '4 GB', '20 GB', 'Chơi', 120000, '["Singapore"]', 1, 0, ?, 0)
    ON CONFLICT(id) DO NOTHING`)
    .run(JSON.stringify({ eggId: 'minecraft-bedrock', dockerImage: 'test/bedrock' }));
  await expect(recipes.useRecipe({
    recipeId: view.recipe.id, accountId: friendId, productId: 'egg-test-bedrock',
  })).rejects.toThrow('không chạy egg gốc');
  expect(balanceOf(friendId)).toBe(200_000);

  // Provision failure after charge: automatic full refund, no install count.
  const countBefore = recipes.getRecipe(view.recipe.id, null)!.recipe.install_count;
  recipes.setRecipeInstallDepsForTests({
    downloadArtifact: async (artifact) => new TextEncoder().encode(`luckperms-${artifact.source.versionId}`),
    provision: async () => { /* service stays pending */ },
    installFiles: async () => {},
  });
  await expect(recipes.useRecipe({
    recipeId: view.recipe.id, accountId: friendId, productId: PRODUCT_ID,
  })).rejects.toThrow('Đã hoàn');
  expect(balanceOf(friendId)).toBe(200_000);
  expect(recipes.getRecipe(view.recipe.id, null)!.recipe.install_count).toBe(countBefore);
  const failed = database().query<{ status: string }, [number]>(
    'SELECT status FROM egg_recipe_installs WHERE account_id = ? ORDER BY created_at DESC LIMIT 1',
  ).get(friendId);
  expect(failed?.status).toBe('failed');
});

test('H10: limited staff cannot moderate or view private recipes of others', () => {
  const view = recipes.publishRecipe({ ownerAccountId: outsiderId, payload: payload('Bản kiểm duyệt') });
  expect(() => recipes.setRecipeVisibility({
    recipeId: view.recipe.id,
    actor: { id: adminId, role: 'admin', isFullAdmin: false },
    visibility: 'hidden',
  })).toThrow('owner only');
  const priv = recipes.publishRecipe({
    ownerAccountId: outsiderId, payload: payload('Bản riêng kiểm duyệt'), visibility: 'private',
  });
  expect(recipes.getRecipe(priv.recipe.id, { id: adminId, role: 'admin' })).toBeNull();
  expect(recipes.getRecipe(priv.recipe.id, { id: adminId, role: 'admin', isFullAdmin: true })).not.toBeNull();
});


test('M7/L6: fork/import caps, fresh-account reports, bogus fork import, version pruning', () => {
  // Fresh accounts do not auto-hide.
  const owner = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, full_name) VALUES ('m7owner@example.test', 'test', 'customer', 'M7')",
  ).run().lastInsertRowid);
  const view = recipes.publishRecipe({ ownerAccountId: owner, payload: payload('Bản bị báo cáo mới') });
  for (let i = 0; i < 3; i += 1) {
    const fresh = Number(database().query(
      "INSERT INTO accounts (email, password_hash, role, full_name, created_at) VALUES (?, 'test', 'customer', 'Mới', ?)",
    ).run(`fresh${i}@example.test`, Date.now()).lastInsertRowid);
    const result = recipes.reportRecipe({ recipeId: view.recipe.id, reporterAccountId: fresh });
    expect(result.hidden).toBe(false);
  }
  expect(recipes.getRecipe(view.recipe.id, null)).not.toBeNull();
  // Owner can update a hidden recipe (appeal) without republishing.
  recipes.setRecipeVisibility({
    recipeId: view.recipe.id, actor: { id: adminId, role: 'admin', isFullAdmin: true }, visibility: 'hidden',
  });
  const appealed = recipes.updateRecipe({
    recipeId: view.recipe.id, ownerAccountId: owner, payload: payload('Bản đã sửa khi ẩn'),
  });
  expect(appealed.recipe.visibility).toBe('hidden');
  expect(appealed.recipe.appeal_at).toBeTruthy();

  // Import with bogus forkedFromRecipeId: no FK error, attribution kept.
  const bogus = payload('Bản nhập fork lạ');
  (bogus as Record<string, unknown>).attribution = {
    forkedFromName: 'Gốc', forkedFromAuthor: 'Ai đó', forkedFromRecipeId: crypto.randomUUID(),
  };
  const imported = recipes.importRecipe({ accountId: friendId, json: JSON.stringify(bogus) });
  expect(imported.recipe.forked_from_id).toBeNull();

  // Fork respects the hourly creation cap.
  const capper = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, full_name) VALUES ('capper@example.test', 'test', 'customer', 'Cap')",
  ).run().lastInsertRowid);
  const publicSource = recipes.publishRecipe({ ownerAccountId: owner, payload: payload('Bản công khai để fork') });
  for (let i = 0; i < recipes.RECIPE_PUBLISH_PER_HOUR; i += 1) {
    recipes.forkRecipe({ recipeId: publicSource.recipe.id, accountId: capper });
  }
  expect(() => recipes.forkRecipe({ recipeId: publicSource.recipe.id, accountId: capper }))
    .toThrow('publish rate limited');

  // Version pruning keeps at most RECIPE_MAX_VERSIONS.
  const versioned = recipes.publishRecipe({ ownerAccountId: owner, payload: payload('Bản nhiều version') });
  for (let i = 0; i < recipes.RECIPE_MAX_VERSIONS + 5; i += 1) {
    recipes.updateRecipe({
      recipeId: versioned.recipe.id, ownerAccountId: owner,
      payload: payload(`Bản nhiều version ${i}`),
    });
  }
  const count = database().query<{ n: number }, [string]>(
    'SELECT COUNT(*) AS n FROM egg_recipe_versions WHERE recipe_id = ?',
  ).get(versioned.recipe.id)?.n;
  expect(count).toBeLessThanOrEqual(recipes.RECIPE_MAX_VERSIONS);
});

test('M8: use/fork idempotency keys replay without double charge/copy', async () => {
  const owner = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, full_name) VALUES ('m8recipe@example.test', 'test', 'customer', 'M8 Recipe')",
  ).run().lastInsertRowid);
  const view = recipes.publishRecipe({ ownerAccountId: owner, payload: payload('Bản idempotent') });
  setBalance(friendId, 300_000);
  recipes.setRecipeInstallDepsForTests({
    downloadArtifact: async (artifact) => new TextEncoder().encode(`luckperms-${artifact.source.versionId}`),
    provision: async (serviceId) => {
      database().query("UPDATE services SET status = 'active' WHERE id = ?").run(serviceId);
    },
    installFiles: async () => {},
  });
  const first = await recipes.useRecipe({
    recipeId: view.recipe.id, accountId: friendId, productId: PRODUCT_ID,
    idempotencyKey: 'm8-recipe-use-1',
  });
  const balanceAfterFirst = balanceOf(friendId);
  const again = await recipes.useRecipe({
    recipeId: view.recipe.id, accountId: friendId, productId: PRODUCT_ID,
    idempotencyKey: 'm8-recipe-use-1',
  });
  expect(again.installId).toBe(first.installId);
  expect(balanceOf(friendId)).toBe(balanceAfterFirst);
  const fork1 = recipes.forkRecipe({
    recipeId: view.recipe.id, accountId: friendId, idempotencyKey: 'm8-recipe-fork-1',
  });
  const fork2 = recipes.forkRecipe({
    recipeId: view.recipe.id, accountId: friendId, idempotencyKey: 'm8-recipe-fork-1',
  });
  expect(fork2.recipe.id).toBe(fork1.recipe.id);
});
