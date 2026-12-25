import { randomUUID } from 'node:crypto';
import { database } from './accounts';
import {
  decodeShareCode,
  encodeShareCode,
  exportRecipeJson,
  normalizeTag,
  parseRecipe,
  recipeContentHash,
  type MicaRecipe,
} from './egg-recipe';
import { autoProvisionService } from './shop';

/**
 * Thư viện công thức egg cộng đồng (docs/unique-roadmap.md mục 3).
 *
 * - Đăng công thức cần đăng nhập; chỉ chủ sở hữu sửa được, mỗi lần sửa là
 *   một phiên bản mới (v1, v2, ...) — bản cài đã ghim v1 không bị ảnh hưởng
 *   khi tác giả ra v2 (egg_recipe_installs lưu version + content_hash).
 * - Hiển thị: public (thư viện), private (chỉ chủ), hidden (kiểm duyệt:
 *   admin ẩn, hoặc tự ẩn khi đủ REPORT_AUTO_HIDE báo cáo từ người khác nhau).
 *   Công thức hidden/private không cài được bởi người ngoài.
 * - Fork/remix giữ ghi nguồn (attribution snapshot tên + tác giả + version).
 * - "Dùng công thức này": chọn gói game, trả bằng ví -> tạo order/invoice/
 *   service thật + gọi autoProvisionService; chưa có node/cấu hình cấp phát
 *   thì service giữ pending như luồng buổi chơi. Kế hoạch cài artifact
 *   (tải + kiểm tra sha256) ghi vào service_events để node/admin thực thi;
 *   prototype chưa tải file thật từ Modrinth/Hangar.
 */

export const RECIPE_REPORT_AUTO_HIDE = 3;
export const RECIPE_MAX_PER_ACCOUNT = 50;
export const RECIPE_PUBLISH_PER_HOUR = 10;

export type RecipeVisibility = 'public' | 'private' | 'hidden';

export interface EggRecipeRow {
  id: string;
  owner_account_id: number;
  name: string;
  description: string;
  base_egg_id: string;
  tags: string;
  visibility: RecipeVisibility;
  current_version: number;
  forked_from_id: string | null;
  install_count: number;
  report_count: number;
  created_at: number;
  updated_at: number;
  author_name: string;
}

export interface RecipeVersionRow {
  recipe_id: string;
  version: number;
  payload: string;
  share_code: string;
  content_hash: string;
  changelog: string;
  created_at: number;
}

export interface RecipeView {
  recipe: EggRecipeRow;
  tags: string[];
  version: number;
  payload: MicaRecipe;
  share_code: string;
  content_hash: string;
  versions: Array<{ version: number; changelog: string; created_at: number; content_hash: string }>;
  is_owner: boolean;
}

let tablesReady = false;
export function ensureEggRecipeTables() {
  if (tablesReady) return;
  const db = database();
  db.run(`
    CREATE TABLE IF NOT EXISTS egg_recipes (
      id TEXT PRIMARY KEY,
      owner_account_id INTEGER NOT NULL REFERENCES accounts(id),
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      base_egg_id TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      visibility TEXT NOT NULL DEFAULT 'public'
        CHECK (visibility IN ('public', 'private', 'hidden')),
      current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
      forked_from_id TEXT REFERENCES egg_recipes(id),
      install_count INTEGER NOT NULL DEFAULT 0 CHECK (install_count >= 0),
      report_count INTEGER NOT NULL DEFAULT 0 CHECK (report_count >= 0),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS egg_recipes_gallery
      ON egg_recipes(visibility, install_count DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS egg_recipes_owner
      ON egg_recipes(owner_account_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS egg_recipe_versions (
      recipe_id TEXT NOT NULL REFERENCES egg_recipes(id) ON DELETE CASCADE,
      version INTEGER NOT NULL CHECK (version >= 1),
      payload TEXT NOT NULL,
      share_code TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      changelog TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (recipe_id, version)
    );
    CREATE TABLE IF NOT EXISTS egg_recipe_reports (
      id TEXT PRIMARY KEY,
      recipe_id TEXT NOT NULL REFERENCES egg_recipes(id) ON DELETE CASCADE,
      reporter_account_id INTEGER NOT NULL REFERENCES accounts(id),
      reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      UNIQUE (recipe_id, reporter_account_id)
    );
    CREATE TABLE IF NOT EXISTS egg_recipe_installs (
      id TEXT PRIMARY KEY,
      recipe_id TEXT NOT NULL REFERENCES egg_recipes(id),
      version INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      product_id TEXT NOT NULL,
      order_id TEXT REFERENCES orders(id),
      service_id TEXT REFERENCES services(id),
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'provisioning', 'active', 'failed')),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS egg_recipe_installs_account
      ON egg_recipe_installs(account_id, created_at DESC);
  `);
  tablesReady = true;
}

const AUTHOR_NAME_SQL = `
  CASE
    WHEN TRIM(COALESCE(a.full_name, '')) <> '' THEN a.full_name
    WHEN TRIM(COALESCE(a.username, '')) <> '' THEN a.username
    ELSE substr(a.email, 1, instr(a.email, '@') - 1)
  END`;

function getRecipeRow(db: ReturnType<typeof database>, recipeId: string): EggRecipeRow | null {
  return db.query<EggRecipeRow, [string]>(`
    SELECT r.*, ${AUTHOR_NAME_SQL} AS author_name
    FROM egg_recipes r JOIN accounts a ON a.id = r.owner_account_id
    WHERE r.id = ?
  `).get(recipeId) ?? null;
}

function getVersionRow(
  db: ReturnType<typeof database>, recipeId: string, version: number,
): RecipeVersionRow | null {
  return db.query<RecipeVersionRow, [string, number]>(
    'SELECT * FROM egg_recipe_versions WHERE recipe_id = ? AND version = ?',
  ).get(recipeId, version) ?? null;
}

function parseTags(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch { return []; }
}

function toView(
  db: ReturnType<typeof database>, row: EggRecipeRow, version: number, viewerAccountId: number | null,
): RecipeView | null {
  const versionRow = getVersionRow(db, row.id, version);
  if (!versionRow) return null;
  const versions = db.query<{ version: number; changelog: string; created_at: number; content_hash: string }, [string]>(
    'SELECT version, changelog, created_at, content_hash FROM egg_recipe_versions WHERE recipe_id = ? ORDER BY version DESC',
  ).all(row.id);
  return {
    recipe: row,
    tags: parseTags(row.tags),
    version,
    payload: parseRecipe(JSON.parse(versionRow.payload)),
    share_code: versionRow.share_code,
    content_hash: versionRow.content_hash,
    versions,
    is_owner: viewerAccountId !== null && viewerAccountId === row.owner_account_id,
  };
}

/** Ai xem được: public = mọi người; private/hidden = chủ hoặc admin. */
function canView(row: EggRecipeRow, viewer: { id: number; role: string } | null): boolean {
  if (row.visibility === 'public') return true;
  return viewer !== null && (viewer.id === row.owner_account_id || viewer.role === 'admin');
}

function insertRecipe(
  db: ReturnType<typeof database>,
  input: {
    ownerAccountId: number;
    payload: MicaRecipe;
    visibility: RecipeVisibility;
    forkedFromId: string | null;
    changelog: string;
    now: number;
  },
): EggRecipeRow {
  const id = randomUUID();
  db.query(`INSERT INTO egg_recipes
    (id, owner_account_id, name, description, base_egg_id, tags, visibility,
     current_version, forked_from_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`)
    .run(id, input.ownerAccountId, input.payload.name, input.payload.description,
      input.payload.baseEggId, JSON.stringify(input.payload.tags), input.visibility,
      input.forkedFromId, input.now, input.now);
  db.query(`INSERT INTO egg_recipe_versions
    (recipe_id, version, payload, share_code, content_hash, changelog, created_at)
    VALUES (?, 1, ?, ?, ?, ?, ?)`)
    .run(id, JSON.stringify(input.payload), encodeShareCode(input.payload),
      recipeContentHash(input.payload), input.changelog, input.now);
  return getRecipeRow(db, id)!;
}

export function publishRecipe(input: {
  ownerAccountId: number;
  payload: unknown;
  visibility?: 'public' | 'private';
  now?: number;
}): RecipeView {
  ensureEggRecipeTables();
  const payload = parseRecipe(input.payload);
  const db = database();
  const now = input.now ?? Date.now();
  const run = db.transaction(() => {
    const total = db.query<{ n: number }, [number]>(
      'SELECT COUNT(*) AS n FROM egg_recipes WHERE owner_account_id = ?',
    ).get(input.ownerAccountId)?.n ?? 0;
    if (total >= RECIPE_MAX_PER_ACCOUNT) throw new Error('too many recipes');
    const recent = db.query<{ n: number }, [number, number]>(
      'SELECT COUNT(*) AS n FROM egg_recipes WHERE owner_account_id = ? AND created_at > ?',
    ).get(input.ownerAccountId, now - 3_600_000)?.n ?? 0;
    if (recent >= RECIPE_PUBLISH_PER_HOUR) throw new Error('publish rate limited');
    return insertRecipe(db, {
      ownerAccountId: input.ownerAccountId,
      payload,
      visibility: input.visibility === 'private' ? 'private' : 'public',
      forkedFromId: null,
      changelog: 'Phiên bản đầu tiên',
      now,
    });
  });
  const row = run.immediate();
  return toView(db, row, 1, input.ownerAccountId)!;
}

/** Sửa công thức = ra phiên bản mới; bản cài ghim version cũ không đổi. Chỉ chủ. */
export function updateRecipe(input: {
  recipeId: string;
  ownerAccountId: number;
  payload: unknown;
  changelog?: string;
  visibility?: 'public' | 'private';
  now?: number;
}): RecipeView {
  ensureEggRecipeTables();
  const payload = parseRecipe(input.payload);
  const db = database();
  const now = input.now ?? Date.now();
  const changelog = (input.changelog ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);
  if (/[<>]/.test(changelog)) throw new Error('invalid changelog');
  const run = db.transaction(() => {
    const row = getRecipeRow(db, input.recipeId);
    if (!row) throw new Error('recipe not found');
    if (row.owner_account_id !== input.ownerAccountId) throw new Error('owner only');
    if (row.visibility === 'hidden') throw new Error('recipe hidden');
    const version = row.current_version + 1;
    db.query(`INSERT INTO egg_recipe_versions
      (recipe_id, version, payload, share_code, content_hash, changelog, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, version, JSON.stringify(payload), encodeShareCode(payload),
        recipeContentHash(payload), changelog || `Phiên bản ${version}`, now);
    db.query(`UPDATE egg_recipes
      SET name = ?, description = ?, base_egg_id = ?, tags = ?, current_version = ?,
          visibility = ?, updated_at = ?
      WHERE id = ?`)
      .run(payload.name, payload.description, payload.baseEggId, JSON.stringify(payload.tags),
        version, input.visibility ?? row.visibility, now, row.id);
    return getRecipeRow(db, row.id)!;
  });
  const row = run.immediate();
  return toView(db, row, row.current_version, input.ownerAccountId)!;
}

export function getRecipe(
  recipeId: string,
  viewer: { id: number; role: string } | null,
  version?: number,
): RecipeView | null {
  ensureEggRecipeTables();
  const db = database();
  const row = getRecipeRow(db, recipeId);
  if (!row || !canView(row, viewer)) return null;
  const wanted = version !== undefined && Number.isSafeInteger(version) && version >= 1
    ? version : row.current_version;
  return toView(db, row, wanted, viewer?.id ?? null);
}

export interface GalleryQuery {
  q?: string;
  tag?: string;
  baseEggId?: string;
  sort?: 'popular' | 'newest';
  limit?: number;
}

export function listGallery(query: GalleryQuery = {}): Array<RecipeView> {
  ensureEggRecipeTables();
  const db = database();
  const limit = Math.min(60, Math.max(1, query.limit ?? 30));
  const order = query.sort === 'newest'
    ? 'r.created_at DESC' : 'r.install_count DESC, r.updated_at DESC';
  const rows = db.query<EggRecipeRow, []>(`
    SELECT r.*, ${AUTHOR_NAME_SQL} AS author_name
    FROM egg_recipes r JOIN accounts a ON a.id = r.owner_account_id
    WHERE r.visibility = 'public'
    ORDER BY ${order} LIMIT 200
  `).all();
  const q = (query.q ?? '').trim().toLowerCase();
  const tag = query.tag ? normalizeTag(query.tag) : '';
  return rows
    .filter((row) => {
      if (query.baseEggId && row.base_egg_id !== query.baseEggId) return false;
      const tags = parseTags(row.tags);
      if (tag && !tags.includes(tag)) return false;
      if (q) {
        const haystack = `${row.name} ${row.description} ${tags.join(' ')} ${row.author_name}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    })
    .slice(0, limit)
    .map((row) => toView(db, row, row.current_version, null))
    .filter((view): view is RecipeView => view !== null);
}

export function listGalleryTags(): Array<{ tag: string; count: number }> {
  ensureEggRecipeTables();
  const rows = database().query<{ tags: string }, []>(
    "SELECT tags FROM egg_recipes WHERE visibility = 'public'",
  ).all();
  const counts = new Map<string, number>();
  for (const row of rows) {
    for (const tag of parseTags(row.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    .slice(0, 24);
}

export function listMyRecipes(accountId: number): RecipeView[] {
  ensureEggRecipeTables();
  const db = database();
  const rows = db.query<EggRecipeRow, [number]>(`
    SELECT r.*, ${AUTHOR_NAME_SQL} AS author_name
    FROM egg_recipes r JOIN accounts a ON a.id = r.owner_account_id
    WHERE r.owner_account_id = ? ORDER BY r.updated_at DESC LIMIT 100
  `).all(accountId);
  return rows
    .map((row) => toView(db, row, row.current_version, accountId))
    .filter((view): view is RecipeView => view !== null);
}

/** Fork/remix: bản sao thuộc về người fork, giữ ghi nguồn, mặc định private để sửa trước khi đăng. */
export function forkRecipe(input: {
  recipeId: string;
  accountId: number;
  version?: number;
  now?: number;
}): RecipeView {
  ensureEggRecipeTables();
  const db = database();
  const now = input.now ?? Date.now();
  const run = db.transaction(() => {
    const source = getRecipeRow(db, input.recipeId);
    if (!source) throw new Error('recipe not found');
    const viewer = db.query<{ role: string }, [number]>(
      'SELECT role FROM accounts WHERE id = ?',
    ).get(input.accountId);
    if (!canView(source, { id: input.accountId, role: viewer?.role ?? 'customer' })) {
      throw new Error('recipe not found');
    }
    if (source.visibility === 'hidden' && source.owner_account_id !== input.accountId) {
      throw new Error('recipe hidden');
    }
    const version = input.version !== undefined && input.version >= 1
      ? input.version : source.current_version;
    const versionRow = getVersionRow(db, source.id, version);
    if (!versionRow) throw new Error('recipe version not found');
    const payload = parseRecipe(JSON.parse(versionRow.payload));
    payload.name = `${payload.name} (remix)`.slice(0, 80);
    payload.attribution = {
      forkedFromName: source.name,
      forkedFromAuthor: source.author_name,
      forkedFromRecipeId: source.id,
      forkedFromVersion: version,
    };
    return insertRecipe(db, {
      ownerAccountId: input.accountId,
      payload,
      visibility: 'private',
      forkedFromId: source.id,
      changelog: `Fork từ "${source.name}" v${version} của ${source.author_name}`,
      now,
    });
  });
  const row = run.immediate();
  return toView(db, row, 1, input.accountId)!;
}

/** Nhập mã chia sẻ / JSON thành công thức private của người nhập. */
export function importRecipe(input: {
  accountId: number;
  shareCode?: string;
  json?: string;
  now?: number;
}): RecipeView {
  ensureEggRecipeTables();
  const payload = input.shareCode
    ? decodeShareCode(input.shareCode)
    : parseRecipe(JSON.parse(input.json ?? 'null'));
  const db = database();
  const now = input.now ?? Date.now();
  const run = db.transaction(() => insertRecipe(db, {
    ownerAccountId: input.accountId,
    payload,
    visibility: 'private',
    forkedFromId: payload.attribution?.forkedFromRecipeId ?? null,
    changelog: 'Nhập từ mã chia sẻ',
    now,
  }));
  const row = run.immediate();
  return toView(db, row, 1, input.accountId)!;
}

export function exportRecipe(
  recipeId: string,
  viewer: { id: number; role: string } | null,
  version?: number,
): { shareCode: string; json: string; fileName: string } {
  const view = getRecipe(recipeId, viewer, version);
  if (!view) throw new Error('recipe not found');
  const slug = view.payload.name.toLowerCase().normalize('NFD')
    .replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'recipe';
  return {
    shareCode: view.share_code,
    json: exportRecipeJson(view.payload),
    fileName: `${slug}.mica-recipe.json`,
  };
}

/** Báo cáo công thức; đủ số báo cáo từ người khác nhau thì tự ẩn chờ kiểm duyệt. */
export function reportRecipe(input: {
  recipeId: string;
  reporterAccountId: number;
  reason?: string;
  now?: number;
}): { reportCount: number; hidden: boolean } {
  ensureEggRecipeTables();
  const db = database();
  const now = input.now ?? Date.now();
  const reason = (input.reason ?? '').trim().replace(/\s+/g, ' ').slice(0, 300);
  if (/[<>]/.test(reason)) throw new Error('invalid reason');
  const run = db.transaction(() => {
    const row = getRecipeRow(db, input.recipeId);
    if (!row || row.visibility !== 'public') throw new Error('recipe not found');
    if (row.owner_account_id === input.reporterAccountId) throw new Error('cannot report own recipe');
    const inserted = db.query(`INSERT OR IGNORE INTO egg_recipe_reports
      (id, recipe_id, reporter_account_id, reason, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(randomUUID(), row.id, input.reporterAccountId, reason, now);
    if (inserted.changes === 0) throw new Error('already reported');
    const count = db.query<{ n: number }, [string]>(
      'SELECT COUNT(*) AS n FROM egg_recipe_reports WHERE recipe_id = ?',
    ).get(row.id)?.n ?? 0;
    const hidden = count >= RECIPE_REPORT_AUTO_HIDE;
    db.query('UPDATE egg_recipes SET report_count = ?, visibility = ?, updated_at = ? WHERE id = ?')
      .run(count, hidden ? 'hidden' : row.visibility, now, row.id);
    return { reportCount: count, hidden };
  });
  return run.immediate();
}

/** Ẩn/hiện lại: admin ẩn bất kỳ công thức; chủ tự ẩn công thức của mình. */
export function setRecipeVisibility(input: {
  recipeId: string;
  actor: { id: number; role: string };
  visibility: RecipeVisibility;
  now?: number;
}): RecipeView {
  ensureEggRecipeTables();
  const db = database();
  const now = input.now ?? Date.now();
  const run = db.transaction(() => {
    const row = getRecipeRow(db, input.recipeId);
    if (!row) throw new Error('recipe not found');
    const isOwner = row.owner_account_id === input.actor.id;
    const isAdmin = input.actor.role === 'admin';
    if (!isOwner && !isAdmin) throw new Error('owner only');
    if (row.visibility === 'hidden' && input.visibility !== 'hidden' && !isAdmin) {
      throw new Error('recipe hidden');
    }
    db.query('UPDATE egg_recipes SET visibility = ?, updated_at = ? WHERE id = ?')
      .run(input.visibility, now, row.id);
    return getRecipeRow(db, row.id)!;
  });
  const row = run.immediate();
  return toView(db, row, row.current_version, input.actor.id)!;
}

export interface RecipeProductOption {
  id: string;
  name: string;
  cpu: string;
  ram: string;
  disk: string;
  monthly_price: number;
  locations: string[];
}

export function listRecipeProducts(): RecipeProductOption[] {
  ensureEggRecipeTables();
  const rows = database().query<{
    id: string; name: string; cpu: string; ram: string; disk: string;
    monthly_price: number; locations: string;
  }, []>(`
    SELECT id, name, cpu, ram, disk, monthly_price, locations FROM catalog_products
    WHERE panel_type = 'game' AND enabled = 1 AND is_template = 0 AND monthly_price > 0
    ORDER BY monthly_price ASC, name ASC
  `).all();
  return rows.map((row) => {
    let locations: string[] = [];
    try {
      const parsed = JSON.parse(row.locations) as unknown;
      if (Array.isArray(parsed)) locations = parsed.filter((v): v is string => typeof v === 'string');
    } catch { /* locations hỏng -> rỗng */ }
    return { ...row, locations };
  });
}

export interface UseRecipeResult {
  installId: string;
  orderId: string;
  serviceId: string;
  version: number;
  amount: number;
  serviceStatus: string;
}

/**
 * Một chạm "dùng công thức này": trả tháng đầu bằng ví, tạo order/invoice/
 * service game thật, ghim đúng version + content_hash, rồi gọi cấp phát.
 * Chưa có node/cấu hình thì service pending (degrade như buổi chơi).
 */
export function useRecipe(input: {
  recipeId: string;
  accountId: number;
  productId: string;
  version?: number;
  location?: string;
  now?: number;
}): UseRecipeResult {
  ensureEggRecipeTables();
  const db = database();
  const now = input.now ?? Date.now();
  const run = db.transaction(() => {
    const row = getRecipeRow(db, input.recipeId);
    if (!row) throw new Error('recipe not found');
    const viewer = db.query<{ role: string }, [number]>(
      'SELECT role FROM accounts WHERE id = ?',
    ).get(input.accountId);
    if (!canView(row, { id: input.accountId, role: viewer?.role ?? 'customer' })) {
      throw new Error('recipe not found');
    }
    if (row.visibility === 'hidden') throw new Error('recipe hidden');
    const version = input.version !== undefined && input.version >= 1
      ? input.version : row.current_version;
    const versionRow = getVersionRow(db, row.id, version);
    if (!versionRow) throw new Error('recipe version not found');
    const payload = parseRecipe(JSON.parse(versionRow.payload));

    const product = db.query<{
      id: string; name: string; kind: string; cpu: string; ram: string; disk: string;
      monthly_price: number | null; locations: string;
    }, [string]>(`
      SELECT id, name, kind, cpu, ram, disk, monthly_price, locations FROM catalog_products
      WHERE id = ? AND panel_type = 'game' AND enabled = 1 AND is_template = 0 AND monthly_price > 0
    `).get(input.productId);
    if (!product || !product.monthly_price) throw new Error('product unavailable');
    let locations: string[] = [];
    try {
      const parsed = JSON.parse(product.locations) as unknown;
      if (Array.isArray(parsed)) locations = parsed.filter((v): v is string => typeof v === 'string');
    } catch { /* bỏ qua */ }
    const location = input.location && locations.includes(input.location)
      ? input.location : locations[0] ?? '';

    const amount = product.monthly_price;
    const debited = db.query(
      'UPDATE accounts SET balance = COALESCE(balance, 0) - ? WHERE id = ? AND COALESCE(balance, 0) >= ?',
    ).run(amount, input.accountId, amount);
    if (debited.changes !== 1) throw new Error('insufficient balance');
    const balanceAfter = db.query<{ balance: number }, [number]>(
      'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
    ).get(input.accountId)?.balance ?? 0;

    const orderId = randomUUID();
    const invoiceId = randomUUID();
    const serviceId = randomUUID();
    const installId = randomUUID();
    const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().slice(0, 6).toUpperCase()}`;
    const periodEnd = now + 30 * 86_400_000;
    db.query(`INSERT INTO orders
      (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk,
       term_months, monthly_price, amount, status, created_at, billing_anchor_at)
      VALUES (?, ?, ?, ?, ?, 'game', ?, ?, ?, ?, 1, ?, ?, 'provisioning', ?, ?)`)
      .run(orderId, input.accountId, product.id,
        `${product.name} · Công thức ${payload.name} v${version}`,
        product.kind, location || 'Công thức egg', product.cpu, product.ram, product.disk,
        amount, amount, now, now);
    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, invoice_type, term_months,
       due_at, paid_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'paid', 'service', 1, ?, ?, ?, ?)`)
      .run(invoiceId, orderId, input.accountId, number, amount, now, now, now, periodEnd);
    db.query(`INSERT INTO services
      (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk,
       status, display_name, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, 'game', ?, ?, ?, ?, 'pending', ?, ?, ?)`)
      .run(serviceId, orderId, input.accountId,
        `${product.name} · ${payload.name}`, product.kind, location || 'Công thức egg',
        product.cpu, product.ram, product.disk, payload.name, now, periodEnd);
    db.query(`INSERT INTO wallet_transactions
      (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
      VALUES (?, ?, 'payment', ?, ?, 'egg_recipe', ?, ?, ?)`)
      .run(randomUUID(), input.accountId, -amount, balanceAfter, row.id,
        `Dùng công thức "${payload.name}" v${version} (${product.name}, 1 tháng)`, now);
    db.query(`INSERT INTO egg_recipe_installs
      (id, recipe_id, version, content_hash, account_id, product_id, order_id, service_id, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
      .run(installId, row.id, version, versionRow.content_hash, input.accountId,
        product.id, orderId, serviceId, now);
    db.query('UPDATE egg_recipes SET install_count = install_count + 1, updated_at = ? WHERE id = ?')
      .run(now, row.id);
    const artifactNote = payload.artifacts.length
      ? payload.artifacts.map((a) => `${a.name}@${a.source.versionId ?? a.source.url} sha256:${a.sha256.slice(0, 12)}…`).join(', ')
      : 'không có plugin/mod kèm theo';
    db.query(`INSERT INTO service_events
      (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
      VALUES (?, ?, 'created', NULL, 'pending', ?, ?)`)
      .run(serviceId, input.accountId,
        `Cài từ công thức "${payload.name}" v${version} (egg gốc ${payload.baseEggId}, hash ${versionRow.content_hash.slice(0, 12)}…): ${artifactNote}. Node tải artifact và kiểm tra sha256 trước khi đặt file; chỉ install script của egg gốc được chạy.`,
        now);
    return { installId, orderId, serviceId, version, amount };
  });
  const outcome = run.immediate();
  void autoProvisionService(outcome.serviceId, input.accountId, false).catch(() => undefined);
  const serviceStatus = db.query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',
  ).get(outcome.serviceId)?.status ?? 'pending';
  return { ...outcome, serviceStatus };
}

export function listMyInstalls(accountId: number) {
  ensureEggRecipeTables();
  return database().query<{
    id: string; recipe_id: string; recipe_name: string; version: number;
    service_id: string | null; status: string; created_at: number;
  }, [number]>(`
    SELECT i.id, i.recipe_id, r.name AS recipe_name, i.version, i.service_id, i.status, i.created_at
    FROM egg_recipe_installs i JOIN egg_recipes r ON r.id = i.recipe_id
    WHERE i.account_id = ? ORDER BY i.created_at DESC LIMIT 50
  `).all(accountId);
}
