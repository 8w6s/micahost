import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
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
  // Round7: report double-submit replays instead of erroring.
  expect(recipes.reportRecipe({ recipeId: view.recipe.id, reporterAccountId: friendId }))
    .toEqual({ reportCount: 1, hidden: false, alreadyReported: true });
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

/* ------------------------------------------------------------------ */
/* Hangar artifact resolution — gated legacy (mock HTTP)               */
/* New recipes reject Hangar; already-published ones still install,   */
/* seeded directly in DB below to simulate pre-retirement publishes.  */
/* ------------------------------------------------------------------ */

const HANGAR_BYTES = 'viaversion-jar-bytes';
const HANGAR_SHA = sha(HANGAR_BYTES);

function hangarPayload(name: string, overrides: Record<string, unknown> = {}) {
  return {
    schema: 'mica-recipe/1',
    name,
    description: 'Paper + ViaVersion từ Hangar.',
    baseEggId: 'minecraft-paper',
    runtimeVersion: '26.3',
    tags: ['smp'],
    artifacts: [{
      kind: 'plugin', name: 'ViaVersion',
      source: { type: 'hangar', projectId: 'ViaVersion', versionId: '5.9.0' },
      fileName: 'ViaVersion-5.9.0.jar', sha256: HANGAR_SHA,
    }],
    configOverrides: {},
    variables: { MINECRAFT_VERSION: '26.3' },
    ...overrides,
  };
}

async function seedLegacyHangarRecipe(
  ownerAccountId: number, payloadObj: ReturnType<typeof hangarPayload>,
) {
  const { parseRecipe, recipeContentHash } = await import('./egg-recipe');
  const payload = parseRecipe(payloadObj, { allowLegacyHangar: true });
  recipes.ensureEggRecipeTables();
  const db = database();
  const id = crypto.randomUUID();
  const now = Date.now();
  db.query(`INSERT INTO egg_recipes
    (id, owner_account_id, name, description, base_egg_id, tags, visibility,
     current_version, forked_from_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'public', 1, NULL, ?, ?)`)
    .run(id, ownerAccountId, payload.name, payload.description, payload.baseEggId,
      JSON.stringify(payload.tags), now, now);
  db.query(`INSERT INTO egg_recipe_versions
    (recipe_id, version, payload, share_code, content_hash, changelog, created_at)
    VALUES (?, 1, ?, ?, ?, 'legacy seed', ?)`)
    /* Pre-retirement rows carry a share code encoded back then;
       views must no longer surface it (bughunt10 L3). */
    .run(id, JSON.stringify(payload), 'MICA1.legacy-seed.00000000',
      recipeContentHash(payload), now);
  return recipes.getRecipe(id, null)!;
}

function hangarVersionJson(overrides: Record<string, unknown> = {}) {
  return {
    id: 24546, name: '5.9.0', visibility: 'public', projectId: 31,
    downloads: {
      PAPER: {
        downloadUrl: 'https://hangarcdn.papermc.io/plugins/ViaVersion/ViaVersion/versions/5.9.0/PAPER/ViaVersion-5.9.0.jar',
        externalUrl: null,
        fileInfo: { name: 'ViaVersion-5.9.0.jar', sizeBytes: HANGAR_BYTES.length, sha256Hash: HANGAR_SHA },
      },
    },
    ...overrides,
  };
}

function hangarArtifact() {
  return {
    kind: 'plugin' as const, name: 'ViaVersion',
    source: { type: 'hangar' as const, projectId: 'ViaVersion', versionId: '5.9.0' },
    fileName: 'ViaVersion-5.9.0.jar', sha256: HANGAR_SHA,
  };
}

function mockHangarHttp(versionJson: unknown, bytes = HANGAR_BYTES) {
  const calls: Array<{ url: string; allowedHosts?: ReadonlySet<string> }> = [];
  const fetchHttp = async (url: string, _cap: number, allowedHosts?: ReadonlySet<string>) => {
    calls.push({ url, allowedHosts });
    if (url.startsWith('https://hangar.papermc.io/api/v1/')) {
      return new TextEncoder().encode(JSON.stringify(versionJson));
    }
    if (url.startsWith('https://hangarcdn.papermc.io/')) {
      return new TextEncoder().encode(bytes);
    }
    throw new Error(`unexpected mock HTTP url ${url}`);
  };
  return { calls, fetchHttp };
}

function freshOwner(email: string): number {
  return Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, full_name) VALUES (?, 'test', 'customer', 'Hangar Owner')",
  ).run(email).lastInsertRowid);
}

function restoreDefaultDeps() {
  recipes.setRecipeInstallDepsForTests({
    downloadArtifact: async (artifact) => new TextEncoder().encode(
      `luckperms-${artifact.source.versionId}`),
    provision: async (serviceId) => {
      database().query("UPDATE services SET status = 'active' WHERE id = ?").run(serviceId);
    },
    installFiles: async (input) => { installedFiles.push(input); },
  });
}

test('Hangar resolve: PAPER download on allowlisted CDN with matching fileInfo hash', () => {
  const resolved = recipes.resolveHangarDownload(hangarArtifact(), hangarVersionJson());
  expect(resolved.platform).toBe('PAPER');
  expect(resolved.downloadUrl).toContain('https://hangarcdn.papermc.io/');
  expect(resolved.sha256).toBe(HANGAR_SHA);
  expect(resolved.sizeBytes).toBe(HANGAR_BYTES.length);
});

test('Hangar resolve failures are clear pre-charge errors', () => {
  const artifact = hangarArtifact();
  // No PAPER file (Velocity-only version).
  expect(() => recipes.resolveHangarDownload(artifact, hangarVersionJson({
    downloads: { VELOCITY: (hangarVersionJson().downloads as any).PAPER },
  }))).toThrow('không có file cho nền tảng PAPER');
  // External-only download: refused, author should use a URL source.
  expect(() => recipes.resolveHangarDownload(artifact, hangarVersionJson({
    downloads: { PAPER: { downloadUrl: null, externalUrl: 'https://example.com/x.jar', fileInfo: null } },
  }))).toThrow('externalUrl');
  // Non-allowlisted download host.
  expect(() => recipes.resolveHangarDownload(artifact, hangarVersionJson({
    downloads: { PAPER: {
      downloadUrl: 'https://evil.example.com/ViaVersion.jar', externalUrl: null,
      fileInfo: { name: 'ViaVersion-5.9.0.jar', sizeBytes: 10, sha256Hash: HANGAR_SHA },
    } },
  }))).toThrow('host Hangar cho phép');
  // Plain HTTP on the right host is still refused.
  expect(() => recipes.resolveHangarDownload(artifact, hangarVersionJson({
    downloads: { PAPER: {
      downloadUrl: 'http://hangarcdn.papermc.io/x.jar', externalUrl: null,
      fileInfo: { name: 'x.jar', sizeBytes: 10, sha256Hash: HANGAR_SHA },
    } },
  }))).toThrow('host Hangar cho phép');
  // fileInfo hash disagrees with the recipe pin.
  expect(() => recipes.resolveHangarDownload(artifact, hangarVersionJson({
    downloads: { PAPER: {
      downloadUrl: 'https://hangarcdn.papermc.io/x.jar', externalUrl: null,
      fileInfo: { name: 'x.jar', sizeBytes: 10, sha256Hash: sha('other-bytes') },
    } },
  }))).toThrow('không khớp sha256 đã ghim');
  // Missing fileInfo: no trustworthy hash to cross-check.
  expect(() => recipes.resolveHangarDownload(artifact, hangarVersionJson({
    downloads: { PAPER: {
      downloadUrl: 'https://hangarcdn.papermc.io/x.jar', externalUrl: null, fileInfo: null,
    } },
  }))).toThrow('fileInfo');
  // API returned a different version than pinned; non-public version.
  expect(() => recipes.resolveHangarDownload(artifact, hangarVersionJson({ name: '5.10.0', id: 999 })))
    .toThrow('khác bản ghim');
  expect(() => recipes.resolveHangarDownload(artifact, hangarVersionJson({ visibility: 'private' })))
    .toThrow('không công khai');
  // Oversized file refused from metadata, before downloading.
  expect(() => recipes.resolveHangarDownload(artifact, hangarVersionJson({
    downloads: { PAPER: {
      downloadUrl: 'https://hangarcdn.papermc.io/x.jar', externalUrl: null,
      fileInfo: { name: 'x.jar', sizeBytes: 65 * 1024 * 1024, sha256Hash: HANGAR_SHA },
    } },
  }))).toThrow('64MB');
});

test('artifact host allowlist: exact hosts only, https only', () => {
  expect(recipes.assertAllowedArtifactHost(
    'https://hangarcdn.papermc.io/a.jar', recipes.HANGAR_DOWNLOAD_HOSTS).hostname,
  ).toBe('hangarcdn.papermc.io');
  for (const bad of [
    'https://hangarcdn.papermc.io.evil.example/a.jar',
    'https://sub.hangarcdn.papermc.io/a.jar',
    'http://hangarcdn.papermc.io/a.jar',
    'https://user:pass@hangarcdn.papermc.io/a.jar',
    'https://hangarcdn.papermc.io:8443/a.jar',
    'not-a-url',
  ]) {
    expect(() => recipes.assertAllowedArtifactHost(bad, recipes.HANGAR_DOWNLOAD_HOSTS)).toThrow();
  }
});

test('Hangar download via mock HTTP: pinned API URL, allowlists, byte hash check', async () => {
  const { calls, fetchHttp } = mockHangarHttp(hangarVersionJson());
  const bytes = await recipes.downloadHangarArtifact(hangarArtifact(), fetchHttp);
  expect(new TextDecoder().decode(bytes)).toBe(HANGAR_BYTES);
  expect(calls.map((c) => c.url)).toEqual([
    'https://hangar.papermc.io/api/v1/projects/ViaVersion/versions/5.9.0',
    'https://hangarcdn.papermc.io/plugins/ViaVersion/ViaVersion/versions/5.9.0/PAPER/ViaVersion-5.9.0.jar',
  ]);
  expect(calls[0].allowedHosts).toBe(recipes.HANGAR_API_HOSTS);
  expect(calls[1].allowedHosts).toBe(recipes.HANGAR_DOWNLOAD_HOSTS);

  // Bytes that do not match the pinned sha256 are refused.
  const tampered = mockHangarHttp(hangarVersionJson(), 'tampered-jar-bytes!');
  await expect(recipes.downloadHangarArtifact(hangarArtifact(), tampered.fetchHttp))
    .rejects.toThrow('không khớp sha256 đã ghim');

  // Resolution failure (e.g. HTTP 404 from Hangar) is a clear error.
  const missing = async () => { throw new Error('Không tải được artifact (HTTP 404).'); };
  await expect(recipes.downloadHangarArtifact(hangarArtifact(), missing))
    .rejects.toThrow('Không tra được artifact ViaVersion trên Hangar (ViaVersion @ 5.9.0)');
});

test('use recipe with Hangar artifact: verified before charge, then installed', async () => {
  const owner = freshOwner('hangar-ok@example.test');
  const view = await seedLegacyHangarRecipe(owner, hangarPayload('Bản Hangar cài được'));
  const { calls, fetchHttp } = mockHangarHttp(hangarVersionJson());
  const installsBefore = installedFiles.length;
  recipes.setRecipeInstallDepsForTests({
    fetchHttp,
    provision: async (serviceId) => {
      database().query("UPDATE services SET status = 'active' WHERE id = ?").run(serviceId);
    },
    installFiles: async (input) => { installedFiles.push(input); },
  });
  try {
    setBalance(friendId, 200_000);
    const result = await recipes.useRecipe({
      recipeId: view.recipe.id, accountId: friendId, productId: PRODUCT_ID,
    });
    expect(result.amount).toBe(120_000);
    expect(balanceOf(friendId)).toBe(80_000);
    expect(calls).toHaveLength(2);
    expect(installedFiles.length).toBe(installsBefore + 1);
    const installed = installedFiles[installedFiles.length - 1] as any;
    expect(new TextDecoder().decode(installed.artifacts[0].bytes)).toBe(HANGAR_BYTES);
    expect(recipes.getRecipe(view.recipe.id, null)!.recipe.install_count).toBe(1);
  } finally { restoreDefaultDeps(); }
});

test('Hangar hash mismatch / resolution failure charge nothing (pre-charge ordering)', async () => {
  const owner = freshOwner('hangar-bad@example.test');
  const view = await seedLegacyHangarRecipe(owner, hangarPayload('Bản Hangar lệch hash'));
  const installsBefore = recipes.listMyInstalls(outsiderId).length;
  setBalance(outsiderId, 200_000);

  // fileInfo hash != recipe pin.
  const mismatch = mockHangarHttp(hangarVersionJson({
    downloads: { PAPER: {
      downloadUrl: 'https://hangarcdn.papermc.io/x.jar', externalUrl: null,
      fileInfo: { name: 'x.jar', sizeBytes: 10, sha256Hash: sha('someone-elses-jar') },
    } },
  }));
  recipes.setRecipeInstallDepsForTests({
    fetchHttp: mismatch.fetchHttp,
    provision: async () => { throw new Error('provision must not run before charge'); },
    installFiles: async () => { throw new Error('install must not run before charge'); },
  });
  try {
    await expect(recipes.useRecipe({
      recipeId: view.recipe.id, accountId: outsiderId, productId: PRODUCT_ID,
    })).rejects.toThrow('không khớp sha256 đã ghim');
    expect(balanceOf(outsiderId)).toBe(200_000);
    expect(recipes.listMyInstalls(outsiderId)).toHaveLength(installsBefore);
    // The jar itself was never downloaded: metadata mismatch stops first.
    expect(mismatch.calls).toHaveLength(1);

    // Hangar 404 during resolution: still no charge, no install row.
    recipes.setRecipeInstallDepsForTests({
      fetchHttp: async () => { throw new Error('Không tải được artifact (HTTP 404).'); },
      provision: async () => { throw new Error('provision must not run'); },
      installFiles: async () => { throw new Error('install must not run'); },
    });
    await expect(recipes.useRecipe({
      recipeId: view.recipe.id, accountId: outsiderId, productId: PRODUCT_ID,
    })).rejects.toThrow('Không tra được artifact');
    expect(balanceOf(outsiderId)).toBe(200_000);
    expect(recipes.listMyInstalls(outsiderId)).toHaveLength(installsBefore);
    expect(recipes.getRecipe(view.recipe.id, null)!.recipe.install_count).toBe(0);
  } finally { restoreDefaultDeps(); }
});

test('Hangar install failure after charge refunds in full (Modrinth parity)', async () => {
  const owner = freshOwner('hangar-refund@example.test');
  const view = await seedLegacyHangarRecipe(owner, hangarPayload('Bản Hangar lỗi cài'));
  const { fetchHttp } = mockHangarHttp(hangarVersionJson());
  recipes.setRecipeInstallDepsForTests({
    fetchHttp,
    provision: async (serviceId) => {
      database().query("UPDATE services SET status = 'active' WHERE id = ?").run(serviceId);
    },
    installFiles: async () => { throw new Error('agent write failed'); },
  });
  try {
    setBalance(friendId, 200_000);
    await expect(recipes.useRecipe({
      recipeId: view.recipe.id, accountId: friendId, productId: PRODUCT_ID,
    })).rejects.toThrow('Đã hoàn');
    expect(balanceOf(friendId)).toBe(200_000);
    expect(recipes.getRecipe(view.recipe.id, null)!.recipe.install_count).toBe(0);
    const failed = database().query<{ status: string }, [number]>(
      'SELECT status FROM egg_recipe_installs WHERE account_id = ? ORDER BY created_at DESC LIMIT 1',
    ).get(friendId);
    expect(failed?.status).toBe('failed');
  } finally { restoreDefaultDeps(); }
});

test('Hangar artifact on a non-Paper egg is refused before any HTTP or charge', async () => {
  const owner = freshOwner('hangar-cs2@example.test');
  const view = await seedLegacyHangarRecipe(
    owner, hangarPayload('Bản Hangar sai egg', { baseEggId: 'cs2', variables: {} }));
  database().query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('egg-test-cs2', 'hosting', 'game', 'CS2', '2 vCPU', '4 GB', '20 GB', 'Chơi', 120000, '["Singapore"]', 1, 0, ?, 0)
    ON CONFLICT(id) DO NOTHING`)
    .run(JSON.stringify({ eggId: 'cs2', dockerImage: 'test/cs2' }));
  let httpCalls = 0;
  recipes.setRecipeInstallDepsForTests({
    fetchHttp: async () => { httpCalls += 1; throw new Error('must not fetch'); },
    provision: async () => { throw new Error('must not provision'); },
    installFiles: async () => { throw new Error('must not install'); },
  });
  try {
    setBalance(friendId, 200_000);
    await expect(recipes.useRecipe({
      recipeId: view.recipe.id, accountId: friendId, productId: 'egg-test-cs2',
    })).rejects.toThrow('chỉ cài tự động được cho plugin của egg Minecraft Paper');
    expect(httpCalls).toBe(0);
    expect(balanceOf(friendId)).toBe(200_000);
  } finally { restoreDefaultDeps(); }
});

test('L1: artifact pre-charge errors map to 422 with detail, not generic 500', async () => {
  const { recipeErrorResponse } = await import('../src/pages/api/recipes/_shared');
  let externalError: unknown;
  try {
    recipes.resolveHangarDownload(hangarArtifact(), hangarVersionJson({
      downloads: { PAPER: { downloadUrl: null, externalUrl: 'https://example.com/x.jar', fileInfo: null } },
    }));
  } catch (error) { externalError = error; }
  expect(externalError).toBeInstanceOf(recipes.RecipeArtifactError);
  const response = recipeErrorResponse(externalError);
  expect(response.status).toBe(422);
  const body = await response.json() as { code: string; error: string; message: string };
  expect(body.code).toBe('recipe artifact unavailable');
  expect(body.error).toContain('externalUrl');
  expect(body.error).toContain('chưa trừ tiền');
  expect(body.message).not.toContain('externalUrl'); // localized generic by code
  // Unknown errors stay generic 500.
  const generic = recipeErrorResponse(new Error('boom-internal-detail'));
  expect(generic.status).toBe(500);
  const genericBody = await generic.json() as { code: string; error: string };
  expect(genericBody.code).toBe('generic');
  expect(genericBody.error).not.toContain('boom-internal-detail');
});

test('L2: insufficient balance is refused before any artifact download', async () => {
  const view = recipes.publishRecipe({ ownerAccountId: freshOwner('l2-empty@example.test'), payload: payload('Bản ví rỗng') });
  let downloads = 0;
  recipes.setRecipeInstallDepsForTests({
    downloadArtifact: async () => { downloads++; return new Uint8Array(); },
    provision: async () => { throw new Error('must not provision'); },
    installFiles: async () => { throw new Error('must not install'); },
  });
  try {
    setBalance(outsiderId, 1_000);
    await expect(recipes.useRecipe({
      recipeId: view.recipe.id, accountId: outsiderId, productId: PRODUCT_ID,
    })).rejects.toThrow('insufficient balance');
    expect(downloads).toBe(0);
    expect(balanceOf(outsiderId)).toBe(1_000);
  } finally { restoreDefaultDeps(); }
});

test('L2: overall download deadline bounds a slow-drip artifact, no charge', async () => {
  const view = recipes.publishRecipe({ ownerAccountId: freshOwner('l2-slow@example.test'), payload: payload('Bản tải chậm') });
  recipes.setRecipeInstallDepsForTests({
    downloadArtifact: () => new Promise<Uint8Array>(() => { /* never resolves */ }),
    downloadDeadlineMs: 50,
    provision: async () => { throw new Error('must not provision'); },
    installFiles: async () => { throw new Error('must not install'); },
  });
  try {
    setBalance(friendId, 200_000);
    const started = Date.now();
    await expect(recipes.useRecipe({
      recipeId: view.recipe.id, accountId: friendId, productId: PRODUCT_ID,
    })).rejects.toThrow('quá thời gian cho phép');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(balanceOf(friendId)).toBe(200_000);
  } finally { restoreDefaultDeps(); }
});

test('upstream UA identifies micahost; 429 backoff honours X-Ratelimit-Reset', async () => {
  expect(recipes.MICAHOST_USER_AGENT).toMatch(/^8w6s\/micahost\/\d+\.\d+\.\d+ \(.+\)$/);
  const err429 = new recipes.RecipeArtifactError('HTTP 429',
    { status: 429, rateLimitResetSeconds: 7 });
  expect(recipes.rateLimitWaitMs(err429)).toBe(7000);
  expect(recipes.rateLimitWaitMs(new Error('HTTP 404'))).toBeNull();
  expect(recipes.rateLimitWaitMs(new recipes.RecipeArtifactError('HTTP 429',
    { status: 429, rateLimitResetSeconds: 9999 }))).toBe(60_000);

  let calls = 0;
  const sleeps: number[] = [];
  const bytes = await recipes.fetchWithRateLimitBackoff(
    (async () => {
      calls += 1;
      if (calls === 1) throw err429;
      return new TextEncoder().encode('ok');
    }) as never,
    'https://api.modrinth.com/v2/version/x', 1024, recipes.MODRINTH_API_HOSTS,
    Date.now() + 120_000,
    async (ms: number) => { sleeps.push(ms); },
  );
  expect(new TextDecoder().decode(bytes)).toBe('ok');
  expect(sleeps).toEqual([7000]);

  // Wait that would cross the deadline: original 429 surfaces, no retry.
  calls = 0;
  const error = await recipes.fetchWithRateLimitBackoff(
    (async () => { calls += 1; throw err429; }) as never,
    'https://api.modrinth.com/v2/version/x', 1024, recipes.MODRINTH_API_HOSTS,
    Date.now() + 1000,
    async () => { throw new Error('must not sleep'); },
  ).then(() => null, (e: unknown) => e);
  expect(error).toBe(err429);
  expect(calls).toBe(1);
});

test('new hangar recipes rejected: publish/update/import/fork, clear error', async () => {
  const owner = freshOwner('hangar-reject@example.test');
  expect(() => recipes.publishRecipe({
    ownerAccountId: owner, payload: hangarPayload('Bản Hangar mới'),
  })).toThrow('hangar source retired');

  const legacy = await seedLegacyHangarRecipe(owner, hangarPayload('Bản Hangar đã đăng'));
  expect(() => recipes.updateRecipe({
    recipeId: legacy.recipe.id, ownerAccountId: owner,
    payload: hangarPayload('Bản Hangar đã đăng v2'),
  })).toThrow('hangar source retired');
  expect(() => recipes.forkRecipe({
    recipeId: legacy.recipe.id, accountId: friendId,
  })).toThrow('hangar source retired');
  expect(() => recipes.importRecipe({
    accountId: owner, json: JSON.stringify(hangarPayload('Bản Hangar nhập')),
  })).toThrow('hangar source retired');
  /* L3: legacy view surfaces no share code, and export refuses
     instead of emitting an un-importable artifact. */
  expect(legacy.share_code).toBe('');
  expect(() => recipes.exportRecipe(legacy.recipe.id, null))
    .toThrow('hangar source retired');

  /* API mapping: stable code with VI/EN copy, not a generic 500. */
  const { recipeErrorResponse } = await import('../src/pages/api/recipes/_shared');
  let caught: unknown;
  try {
    recipes.publishRecipe({ ownerAccountId: owner, payload: hangarPayload('Bản Hangar mới 2') });
  } catch (error) { caught = error; }
  const response = recipeErrorResponse(caught);
  expect(response.status).toBe(400);
  const body = await response.json() as { code: string; error: string };
  expect(body.code).toBe('recipe hangar retired');
  expect(body.error).toContain('Hangar đã ngừng');
});
