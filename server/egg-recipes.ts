import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { database } from './accounts';
import {
  provisionedVersionLabelFromJson, recipeProvisionedVersionLabel,
  type RecipeVersionPayload,
} from './version-profile';
import { isBlockedCodeEnvKey } from './code-hosting';
import { parseJavaProperties } from './java-properties';
import { isNonPublicIpAddress } from './ip-ranges';
import {
  mkdirDockerPath,
  readDockerFile,
  writeDockerFile,
  writeDockerFileBytes,
} from './docker';
import {
  ARTIFACT_TARGET_DIRS,
  buildInstallPlan,
  decodeShareCode,
  encodeShareCode,
  exportRecipeJson,
  hasLegacyHangarArtifacts,
  normalizeTag,
  parseRecipe,
  recipeContentHash,
  verifyArtifactBytes,
  type InstallPlanStep,
  type MicaRecipe,
  type RecipeArtifact,
} from './egg-recipe';
import {
  mkdirAgentPath,
  readAgentFile,
  runContainerCorePower,
  writeAgentFile,
  writeAgentFileBytes,
} from './mica-agent';
import { autoProvisionService, getInfraNodeWithToken } from './shop';
import { idempotencyFingerprint, runIdempotent, runIdempotentSync } from './idempotency';
import { assertMonthlyQuotaForOrder } from './publish';
import { assertLocationStock, locationRemaining, resolveStockedLocation } from './location-stock';
import {
  UpstreamThrottleBusy,
  expireUpstreamCooldown,
  noteUpstreamCooldown,
  resetUpstreamThrottleForTests,
  throttledUpstream,
  upstreamSpacingMs,
} from './upstream-throttle';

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
 * - "Dùng công thức này" (H7): gói phải khớp egg gốc; artifact được tải +
 *   kiểm tra sha256 TRƯỚC khi trừ ví; cấp phát xong thì dừng container, ghi
 *   artifact/config qua file API rồi khởi động lại. Bất kỳ bước nào lỗi sau
 *   khi trừ tiền đều hoàn ví tự động và install_count chỉ tăng khi cài xong.
 */

export const RECIPE_REPORT_AUTO_HIDE = 3;
export const RECIPE_MAX_PER_ACCOUNT = 50;
export const RECIPE_PUBLISH_PER_HOUR = 10;
export const RECIPE_MAX_VERSIONS = 20;
/** M7: only reports from accounts at least this old count toward auto-hide. */
export const RECIPE_REPORT_MIN_ACCOUNT_AGE_MS = 7 * 86_400_000;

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
  appeal_at?: number | null;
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

let tablesReadyFor: ReturnType<typeof database> | null = null;
export function ensureEggRecipeTables() {
  const db = database();
  if (tablesReadyFor === db) return;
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
    CREATE TABLE IF NOT EXISTS service_env_overrides (
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (service_id, key)
    );
  `);
  const recipeColumns = new Set(
    db.query<{ name: string }, []>('PRAGMA table_info(egg_recipes)').all().map((r) => r.name),
  );
  if (!recipeColumns.has('appeal_at')) db.run('ALTER TABLE egg_recipes ADD COLUMN appeal_at INTEGER');
  tablesReadyFor = db;
}

/* Round8: public author name prefers the chosen username over
   full_name — OAuth sign-in stores the provider real name there, so
   publishing a recipe used to expose it even when the account had a
   username. full_name remains the fallback display name. */
const AUTHOR_NAME_SQL = `
  CASE
    WHEN TRIM(COALESCE(a.username, '')) <> '' THEN a.username
    WHEN TRIM(COALESCE(a.full_name, '')) <> '' THEN a.full_name
    ELSE 'Người dùng Micahost'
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
  const payload = parseRecipe(
    JSON.parse(versionRow.payload), { allowLegacyHangar: true });
  return {
    recipe: row,
    tags: parseTags(row.tags),
    version,
    payload,
    /* Legacy Hangar recipes have no importable share code (L3):
       surface none instead of a code import would reject. */
    share_code: hasLegacyHangarArtifacts(payload) ? '' : versionRow.share_code,
    content_hash: versionRow.content_hash,
    versions,
    is_owner: viewerAccountId !== null && viewerAccountId === row.owner_account_id,
  };
}

/** Ai xem được: public = mọi người; private/hidden = chủ hoặc admin. */
function canView(row: EggRecipeRow, viewer: { id: number; role: string; isFullAdmin?: boolean } | null): boolean {
  if (row.visibility === 'public') return true;
  // H10: private/hidden recipes of others are full-admin only.
  return viewer !== null && (viewer.id === row.owner_account_id || viewer.isFullAdmin === true);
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
  // M7: caps apply to publish, fork and import alike.
  const total = db.query<{ n: number }, [number]>(
    'SELECT COUNT(*) AS n FROM egg_recipes WHERE owner_account_id = ?',
  ).get(input.ownerAccountId)?.n ?? 0;
  if (total >= RECIPE_MAX_PER_ACCOUNT) throw new Error('too many recipes');
  const recent = db.query<{ n: number }, [number, number]>(
    'SELECT COUNT(*) AS n FROM egg_recipes WHERE owner_account_id = ? AND created_at > ?',
  ).get(input.ownerAccountId, input.now - 3_600_000)?.n ?? 0;
  if (recent >= RECIPE_PUBLISH_PER_HOUR) throw new Error('publish rate limited');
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
  idempotencyKey?: string;
}): RecipeView {
  // Round7: publish/import/update carried no idempotency key while
  // fork/use did — a double-submit or retry duplicated recipes.
  if (input.idempotencyKey) return runIdempotentSync(
    { accountId: input.ownerAccountId, action: 'recipe-publish', key: input.idempotencyKey,
      fingerprint: idempotencyFingerprint([
        parseRecipe(input.payload), input.visibility ?? 'public',
      ]) },
    () => publishRecipe({ ...input, idempotencyKey: undefined }),
  );
  ensureEggRecipeTables();
  const payload = parseRecipe(input.payload);
  /* Round6: attribution was client-asserted — publish a pack claiming
     "remix of <official> by Micahost Support" with a dangling recipe
     id and the gallery rendered it as fact. Only forkRecipe (server
     snapshot) and verified import may set attribution. */
  delete payload.attribution;
  const db = database();
  const now = input.now ?? Date.now();
  const run = db.transaction(() => {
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
  /** Round7 stale-tab guard: version the editor was opened at. */
  expectedVersion?: number;
  idempotencyKey?: string;
}): RecipeView {
  if (input.idempotencyKey) return runIdempotentSync(
    { accountId: input.ownerAccountId, action: 'recipe-update', key: input.idempotencyKey,
      fingerprint: idempotencyFingerprint([
        input.recipeId, input.expectedVersion ?? null, parseRecipe(input.payload),
        input.changelog ?? '', input.visibility ?? null,
      ]) },
    () => updateRecipe({ ...input, idempotencyKey: undefined }),
  );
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
    // Round7: two tabs editing the same version — the second save is
    // based on stale content and must not silently overwrite the
    // first tab's new version.
    if (input.expectedVersion !== undefined
      && input.expectedVersion !== row.current_version) {
      throw new Error('recipe changed');
    }
    // Round6: attribution carries over from the current version (the
    // fork snapshot); a client-supplied one is never accepted, so an
    // update cannot rewrite who the pack claims to remix.
    delete payload.attribution;
    const currentVersion = getVersionRow(db, row.id, row.current_version);
    if (currentVersion) {
      try {
        const prior = parseRecipe(JSON.parse(currentVersion.payload), { allowLegacyHangar: true });
        if (prior.attribution) payload.attribution = prior.attribution;
      } catch { /* legacy payload unreadable: drop attribution */ }
    }
    // M7: owner may update a hidden recipe (appeal); it stays hidden until
    // an admin unhides it — updating never republishes it.
    const version = row.current_version + 1;
    db.query(`INSERT INTO egg_recipe_versions
      (recipe_id, version, payload, share_code, content_hash, changelog, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, version, JSON.stringify(payload), encodeShareCode(payload),
        recipeContentHash(payload), changelog || `Phiên bản ${version}`, now);
    const nextVisibility = row.visibility === 'hidden' ? 'hidden' : (input.visibility ?? row.visibility);
    db.query(`UPDATE egg_recipes
      SET name = ?, description = ?, base_egg_id = ?, tags = ?, current_version = ?,
          visibility = ?, appeal_at = ?, updated_at = ?
      WHERE id = ?`)
      .run(payload.name, payload.description, payload.baseEggId, JSON.stringify(payload.tags),
        version, nextVisibility, row.visibility === 'hidden' ? now : (row.appeal_at ?? null), now, row.id);
    // M7: prune old versions beyond the cap (never current, never installed).
    db.query(`DELETE FROM egg_recipe_versions
      WHERE recipe_id = ? AND version <> ?
        AND version NOT IN (SELECT version FROM egg_recipe_installs WHERE recipe_id = ?)
        AND version NOT IN (
          SELECT version FROM egg_recipe_versions WHERE recipe_id = ?
          ORDER BY version DESC LIMIT ?
        )`).run(row.id, version, row.id, row.id, RECIPE_MAX_VERSIONS);
    return getRecipeRow(db, row.id)!;
  });
  const row = run.immediate();
  return toView(db, row, row.current_version, input.ownerAccountId)!;
}

export function getRecipe(
  recipeId: string,
  viewer: { id: number; role: string; isFullAdmin?: boolean } | null,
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
  // L6: filter in SQL (tag via json_each, query via escaped LIKE) instead of
  // scanning the first 200 rows in memory.
  const where = ["r.visibility = 'public'"];
  const params: Array<string | number> = [];
  if (query.baseEggId) { where.push('r.base_egg_id = ?'); params.push(query.baseEggId); }
  const tag = query.tag ? normalizeTag(query.tag) : '';
  if (tag) {
    where.push('EXISTS (SELECT 1 FROM json_each(r.tags) WHERE value = ?)');
    params.push(tag);
  }
  const q = (query.q ?? '').trim().toLowerCase();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(`(lower(r.name) LIKE ? ESCAPE '\\' OR lower(r.description) LIKE ? ESCAPE '\\'
      OR lower(r.tags) LIKE ? ESCAPE '\\' OR lower(${AUTHOR_NAME_SQL}) LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like);
  }
  const rows = db.query<EggRecipeRow, Array<string | number>>(`
    SELECT r.*, ${AUTHOR_NAME_SQL} AS author_name
    FROM egg_recipes r JOIN accounts a ON a.id = r.owner_account_id
    WHERE ${where.join(' AND ')}
    ORDER BY ${order} LIMIT ?
  `).all(...params, limit);
  return rows
    .map((row) => toView(db, row, row.current_version, null))
    .filter((view): view is RecipeView => view !== null);
}

export function listGalleryTags(): Array<{ tag: string; count: number }> {
  ensureEggRecipeTables();
  return database().query<{ tag: string; count: number }, []>(`
    SELECT je.value AS tag, COUNT(*) AS count
    FROM egg_recipes r, json_each(r.tags) je
    WHERE r.visibility = 'public'
    GROUP BY je.value
    ORDER BY count DESC, tag ASC
    LIMIT 24
  `).all();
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
  idempotencyKey?: string;
}): RecipeView {
  if (input.idempotencyKey) return runIdempotentSync(
    { accountId: input.accountId, action: 'recipe-fork', key: input.idempotencyKey,
      fingerprint: idempotencyFingerprint([input.recipeId, input.version ?? null]) },
    () => forkRecipe({ ...input, idempotencyKey: undefined }),
  );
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
    const payload = parseRecipe(JSON.parse(versionRow.payload), { allowLegacyHangar: true });
    /* Fork creates a new recipe: Hangar artifacts must migrate to
       Modrinth/URL first (already-published original still installs). */
    if (payload.artifacts.some((artifact) => artifact.source.type === 'hangar')) {
      throw new Error('invalid recipe: hangar source retired');
    }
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
  idempotencyKey?: string;
}): RecipeView {
  if (input.idempotencyKey) return runIdempotentSync(
    { accountId: input.accountId, action: 'recipe-import', key: input.idempotencyKey,
      fingerprint: idempotencyFingerprint([
        input.shareCode ? `share:${input.shareCode}` : `json:${input.json ?? ''}`,
      ]) },
    () => importRecipe({ ...input, idempotencyKey: undefined }),
  );
  ensureEggRecipeTables();
  const payload = input.shareCode
    ? decodeShareCode(input.shareCode)
    : parseRecipe(JSON.parse(input.json ?? 'null'));
  const db = database();
  const now = input.now ?? Date.now();
  const run = db.transaction(() => {
    // L6: bogus forkedFromRecipeId must not FK-500; drop the dangling
    // reference. Round6: the attribution snapshot itself was trusted
    // verbatim, so a forged share code imported as "remix by Micahost
    // Support". Re-derive it from the source row when it exists
    // (name/author/current version), strip it when it does not.
    let forkedFromId = payload.attribution?.forkedFromRecipeId ?? null;
    const source = forkedFromId ? getRecipeRow(db, forkedFromId) : null;
    if (!source) {
      forkedFromId = null;
      delete payload.attribution;
    } else {
      const claimedVersion = payload.attribution?.forkedFromVersion;
      payload.attribution = {
        forkedFromName: source.name,
        forkedFromAuthor: source.author_name,
        forkedFromRecipeId: source.id,
        forkedFromVersion: claimedVersion !== undefined
          && Number.isSafeInteger(claimedVersion)
          && claimedVersion >= 1 && claimedVersion <= source.current_version
          ? claimedVersion : source.current_version,
      };
    }
    return insertRecipe(db, {
    ownerAccountId: input.accountId,
    payload,
    visibility: 'private',
    forkedFromId,
    changelog: 'Nhập từ mã chia sẻ',
    now,
    });
  });
  const row = run.immediate();
  return toView(db, row, 1, input.accountId)!;
}

export function exportRecipe(
  recipeId: string,
  viewer: { id: number; role: string; isFullAdmin?: boolean } | null,
  version?: number,
): { shareCode: string; json: string; fileName: string } {
  const view = getRecipe(recipeId, viewer, version);
  if (!view) throw new Error('recipe not found');
  if (hasLegacyHangarArtifacts(view.payload)) {
    throw new Error('invalid recipe: hangar source retired');
  }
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
}): { reportCount: number; hidden: boolean; alreadyReported?: boolean } {
  ensureEggRecipeTables();
  const db = database();
  const now = input.now ?? Date.now();
  const reason = (input.reason ?? '').trim().replace(/\s+/g, ' ').slice(0, 300);
  if (/[<>]/.test(reason)) throw new Error('invalid reason');
  const run = db.transaction(() => {
    const row = getRecipeRow(db, input.recipeId);
    if (!row) throw new Error('recipe not found');
    if (row.owner_account_id === input.reporterAccountId) throw new Error('cannot report own recipe');
    if (row.visibility !== 'public') {
      // Round7: the report that auto-hid the recipe replays cleanly
      // on double-submit instead of 404ing its own success.
      const mine = db.query<{ id: string }, [string, number]>(
        'SELECT id FROM egg_recipe_reports WHERE recipe_id = ? AND reporter_account_id = ?',
      ).get(row.id, input.reporterAccountId);
      if (!mine) throw new Error('recipe not found');
      const existingCount = db.query<{ n: number }, [string]>(
        'SELECT COUNT(*) AS n FROM egg_recipe_reports WHERE recipe_id = ?',
      ).get(row.id)?.n ?? 0;
      return { reportCount: existingCount, hidden: true, alreadyReported: true };
    }
    const inserted = db.query(`INSERT OR IGNORE INTO egg_recipe_reports
      (id, recipe_id, reporter_account_id, reason, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(randomUUID(), row.id, input.reporterAccountId, reason, now);
    if (inserted.changes === 0) {
      // Round7: report double-submit replays the recorded report
      // instead of erroring — the desired state already holds.
      const existingCount = db.query<{ n: number }, [string]>(
        'SELECT COUNT(*) AS n FROM egg_recipe_reports WHERE recipe_id = ?',
      ).get(row.id)?.n ?? 0;
      return {
        reportCount: existingCount,
        hidden: false,
        alreadyReported: true,
      };
    }
    const count = db.query<{ n: number }, [string]>(
      'SELECT COUNT(*) AS n FROM egg_recipe_reports WHERE recipe_id = ?',
    ).get(row.id)?.n ?? 0;
    // M7: fresh throwaway accounts cannot auto-hide a recipe; their reports
    // are recorded for admins but only aged accounts count toward the threshold.
    const weighted = db.query<{ n: number }, [string, number]>(
      `SELECT COUNT(*) AS n FROM egg_recipe_reports rep
       JOIN accounts a ON a.id = rep.reporter_account_id
       WHERE rep.recipe_id = ? AND a.created_at <= ?`,
    ).get(row.id, now - RECIPE_REPORT_MIN_ACCOUNT_AGE_MS)?.n ?? 0;
    const hidden = weighted >= RECIPE_REPORT_AUTO_HIDE;
    db.query('UPDATE egg_recipes SET report_count = ?, visibility = ?, updated_at = ? WHERE id = ?')
      .run(count, hidden ? 'hidden' : row.visibility, now, row.id);
    return { reportCount: count, hidden };
  });
  return run.immediate();
}

/** Ẩn/hiện lại: admin ẩn bất kỳ công thức; chủ tự ẩn công thức của mình. */
export function setRecipeVisibility(input: {
  recipeId: string;
  actor: { id: number; role: string; isFullAdmin?: boolean };
  visibility: RecipeVisibility;
  now?: number;
  /** Round7 stale-tab guard: visibility the toggle was rendered with. */
  expectedVisibility?: RecipeVisibility;
}): RecipeView {
  ensureEggRecipeTables();
  const db = database();
  const now = input.now ?? Date.now();
  const run = db.transaction(() => {
    const row = getRecipeRow(db, input.recipeId);
    if (!row) throw new Error('recipe not found');
    const isOwner = row.owner_account_id === input.actor.id;
    const isAdmin = input.actor.isFullAdmin === true;
    if (!isOwner && !isAdmin) throw new Error('owner only');
    // Bughunt14: hidden is a moderation state, not a visibility the
    // owner can walk out of — hidden -> private -> public used to erase
    // it. Only an admin moves a hidden recipe anywhere; the owner's
    // appeal path is updateRecipe (stays hidden, sets appeal_at).
    if (row.visibility === 'hidden' && !isAdmin) {
      throw new Error('recipe hidden');
    }
    if (input.expectedVisibility !== undefined
      && input.expectedVisibility !== row.visibility
      && input.visibility !== row.visibility) {
      throw new Error('recipe changed');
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
  location_remaining: Record<string, number | null>;
  egg_id: string | null;
  /** Bughunt49: identity this purchase provisions — plan config with
   *  the recipe's identity variables as overrides when a payload is
   *  given, else the plan's own version/type. */
  version_label: string | null;
}

function productEggId(provisionConfig: string | null): string | null {
  if (!provisionConfig) return null;
  try {
    const cfg = JSON.parse(provisionConfig) as Record<string, unknown>;
    const eggId = typeof cfg.eggId === 'string' ? cfg.eggId : typeof cfg.codeEggId === 'string' ? cfg.codeEggId : '';
    return eggId || null;
  } catch { return null; }
}

function parseProvisionCfg(raw: string | null) {
  if (!raw) return null;
  try {
    const cfg = JSON.parse(raw) as Record<string, unknown>;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;
    return {
      eggId: typeof cfg.eggId === 'string' ? cfg.eggId : null,
      env: typeof cfg.env === 'string' ? cfg.env : undefined,
      environmentJson: typeof cfg.environmentJson === 'string'
        ? cfg.environmentJson : undefined,
    };
  } catch { return null; }
}

/** Products that can actually run a recipe: game products whose provision
 *  config is bound to the recipe's base egg (H7 — no more charging for a
 *  Minecraft server from a Discord-bot recipe). */
export function listRecipeProducts(
  baseEggId?: string,
  payload?: RecipeVersionPayload,
): RecipeProductOption[] {
  ensureEggRecipeTables();
  const rows = database().query<{
    id: string; name: string; cpu: string; ram: string; disk: string;
    monthly_price: number; locations: string; provision_config: string | null;
    location_stock: string | null;
  }, []>(`
    SELECT id, name, cpu, ram, disk, monthly_price, locations, provision_config, location_stock FROM catalog_products
    WHERE panel_type = 'game' AND enabled = 1 AND is_template = 0 AND monthly_price > 0
    ORDER BY monthly_price ASC, name ASC
  `).all();
  return rows
    .map((row) => {
      let locations: string[] = [];
      try {
        const parsed = JSON.parse(row.locations) as unknown;
        if (Array.isArray(parsed)) locations = parsed.filter((v): v is string => typeof v === 'string');
      } catch { /* locations hỏng -> rỗng */ }
      const { provision_config, location_stock, ...rest } = row;
      return {
        ...rest, locations,
        location_remaining: locationRemaining(database(), row.id, locations, location_stock),
        egg_id: productEggId(provision_config),
        version_label: payload
          ? recipeProvisionedVersionLabel(payload, parseProvisionCfg(provision_config))
          : provisionedVersionLabelFromJson(provision_config),
      };
    })
    .filter((row) => !baseEggId || row.egg_id === baseEggId);
}

export interface UseRecipeResult {
  installId: string;
  orderId: string;
  serviceId: string;
  version: number;
  amount: number;
  serviceStatus: string;
}

/* ------------------------------------------------------------------ */
/* Artifact download (pre-charge) + install execution                  */
/* ------------------------------------------------------------------ */

export const ARTIFACT_MAX_BYTES = 64 * 1024 * 1024;
const ARTIFACT_TOTAL_MAX_BYTES = 192 * 1024 * 1024;
/** L2 (bughunt6): overall deadline for the whole pre-charge artifact
 *  download phase (not per hop), so a slow-drip set of 64 artifacts
 *  cannot hold the request + idempotency slot indefinitely. */
export const RECIPE_ARTIFACT_DOWNLOAD_DEADLINE_MS = 180_000;

/**
 * Pre-charge artifact resolution/download failure (Hangar external-only
 * version, hash mismatch, non-Paper egg, unreachable source, deadline).
 * L1 (bughunt6): typed so the API layer maps it to a 4xx with the
 * detail preserved instead of a generic 500 — the customer was never
 * charged and the message says why.
 */
export class RecipeArtifactError extends Error {
  /** Upstream HTTP status when the failure came from a response. */
  public readonly status?: number;
  /** X-Ratelimit-Reset (seconds) on a 429, when upstream sent it. */
  public readonly rateLimitResetSeconds?: number;
  constructor(
    message: string,
    opts: { status?: number; rateLimitResetSeconds?: number } = {},
  ) {
    super(message);
    this.name = 'RecipeArtifactError';
    this.status = opts.status;
    this.rateLimitResetSeconds = opts.rateLimitResetSeconds;
  }
}

/**
 * Identifying User-Agent for every upstream registry/CDN fetch.
 * Modrinth requires a unique UA (recommended form
 * `github_username/project_name/version (contact)`) and may block
 * library-only agents; Hangar asks for a meaningful UA too. The
 * contact is the public repo until micahost has a public domain.
 */
export const MICAHOST_USER_AGENT =
  '8w6s/micahost/0.1.0 (+https://github.com/8w6s/micahost)';

/** 429 backoff wait: honour X-Ratelimit-Reset, clamped to [1s, 60s];
 *  5s default when upstream sent no reset header. Null = not a 429. */
export function rateLimitWaitMs(error: unknown): number | null {
  const message = error instanceof Error ? error.message : '';
  /* Only upstream-fetch errors count: other error types carry a
     `status` field meaning our own HTTP response status (e.g. the
     installer's queue-full 429), which must not trigger a retry. */
  const upstream429 = (error instanceof RecipeArtifactError && error.status === 429)
    || /HTTP 429/.test(message);
  if (!upstream429) return null;
  const reset = (error as { rateLimitResetSeconds?: unknown })?.rateLimitResetSeconds;
  const seconds = typeof reset === 'number' && Number.isFinite(reset) && reset > 0
    ? reset : 5;
  return Math.min(60_000, Math.max(1_000, Math.ceil(seconds * 1000)));
}

const sleepMs = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One retry after a 429, waiting out X-Ratelimit-Reset (clamped).
 * The wait never crosses the caller's deadline: if it would, the
 * original 429 surfaces immediately instead of burning the budget.
 *
 * Bughunt10 M5: registry API calls (api.modrinth.com /
 * hangar.papermc.io — recipe artifact resolution) go through the
 * shared per-host start-spacing + cooldown in
 * server/upstream-throttle.ts, the same budget the panel installer
 * uses, instead of firing unspaced (a 64-artifact recipe was 64
 * back-to-back /v2/version/ calls). A 429 here cools the host down
 * for every queued caller, and a cooldown noted elsewhere delays
 * this call's slot. CDN/URL artifact downloads are not API calls
 * and keep their own download-slot budget in the installer.
 */
const REGISTRY_API_HOSTS = new Set(['api.modrinth.com', 'hangar.papermc.io']);
export async function fetchWithRateLimitBackoff(
  fetchHttp: ArtifactHttpFetch,
  url: string, cap: number, allowedHosts?: ReadonlySet<string>, deadlineAt?: number,
  sleep: (ms: number) => Promise<void> = sleepMs,
  opts: { spacingMs?: number } = {},
): Promise<Uint8Array> {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { /* fetcher rejects */ }
  const spaced = REGISTRY_API_HOSTS.has(host);
  const attempt = async (): Promise<Uint8Array> => {
    if (!spaced) return fetchHttp(url, cap, allowedHosts, deadlineAt);
    const maxWaitMs = deadlineAt !== undefined
      ? Math.max(0, Math.min(30_000, deadlineAt - Date.now()))
      : 30_000;
    try {
      return await throttledUpstream(host, {
        spacingMs: opts.spacingMs ?? upstreamSpacingMs(host),
        maxQueue: 64,
        maxWaitMs,
      }, () => fetchHttp(url, cap, allowedHosts, deadlineAt));
    } catch (error) {
      if (error instanceof UpstreamThrottleBusy) {
        throw new RecipeArtifactError(
          'Nguồn artifact đang giới hạn tốc độ, chờ một lúc rồi thử lại; chưa trừ tiền.',
          { status: 429 });
      }
      throw error;
    }
  };
  try {
    return await attempt();
  } catch (error) {
    const wait = rateLimitWaitMs(error);
    if (wait === null) throw error;
    const notedUntil = spaced ? noteUpstreamCooldown(host, wait) : 0;
    if (deadlineAt !== undefined && Date.now() + wait >= deadlineAt) throw error;
    await sleep(wait);
    if (spaced) expireUpstreamCooldown(host, notedUntil);
    return attempt();
  }
}
const BLOCKED_CONFIG_BASENAMES = new Set([
  'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json',
  'eula.txt', 'usercache.json',
]);

export type ArtifactHttpFetch = (
  url: string, cap: number, allowedHosts?: ReadonlySet<string>, deadlineAt?: number,
) => Promise<Uint8Array>;

export interface RecipeInstallDeps {
  downloadArtifact?: (
    artifact: RecipeArtifact, ctx: { baseEggId: string },
  ) => Promise<Uint8Array>;
  /** Test seam for the DNS-pinned HTTPS fetch (mock HTTP, no live calls). */
  fetchHttp?: ArtifactHttpFetch;
  /** Test seam: shrink the overall artifact-download deadline (L2). */
  downloadDeadlineMs?: number;
  /** Test seam: registry API start-spacing (tests may set 0). */
  upstreamSpacingMs?: number;
  provision?: (serviceId: string, accountId: number) => Promise<unknown>;
  installFiles?: (input: {
    serviceId: string;
    payload: MicaRecipe;
    artifacts: Array<{ artifact: RecipeArtifact; bytes: Uint8Array }>;
  }) => Promise<void>;
}
let recipeInstallDeps: RecipeInstallDeps = {};
export function setRecipeInstallDepsForTests(deps: RecipeInstallDeps | null) {
  recipeInstallDeps = deps ?? {};
  resetUpstreamThrottleForTests();
}

function isPrivateIp(ip: string): boolean {
  const host = ip.toLowerCase().replace(/^\[|\]$/g, '');
  // M9: shared non-public range check; any other literal IPv6 is also
  // refused (recipes use DNS names).
  return isNonPublicIpAddress(host) || isIP(host) === 6;
}

/** Resolve + validate; returns the validated public IPs to pin (M6). */
export async function resolvePublicHttpsTarget(raw: string): Promise<{ url: URL; addresses: string[] }> {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password
    || (url.port && url.port !== '443')) {
    throw new Error('Nguồn artifact phải là HTTPS cổng 443 công khai.');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home')) {
    throw new Error('Nguồn artifact trỏ tới host nội bộ.');
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Nguồn artifact trỏ tới IP nội bộ.');
    return { url, addresses: [host] };
  }
  const addresses = await lookup(host, { all: true }).catch(() => []);
  if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
    throw new Error('Nguồn artifact phân giải tới địa chỉ nội bộ hoặc không phân giải được.');
  }
  return { url, addresses: addresses.map((a) => a.address) };
}

interface PinnedResponse {
  status: number;
  location: string | null;
  body: Uint8Array;
  contentType: string | null;
  etag: string | null;
  rateLimitResetSeconds: number | null;
}

/**
 * HTTPS GET with DNS pinned to the validated addresses (M6 anti-rebinding):
 * the custom lookup returns only IPs that passed isPrivateIp, while TLS
 * SNI / Host still use the original hostname.
 */
function fetchPinnedOnce(
  url: URL, addresses: string[], cap: number, timeoutMs = 60_000, deadlineAt?: number,
  extraHeaders: Record<string, string> = {},
): Promise<PinnedResponse> {
  return new Promise((resolvePromise, reject) => {
    const req = httpsRequest(url, {
      method: 'GET',
      headers: {
        'user-agent': MICAHOST_USER_AGENT, 'accept-encoding': 'identity',
        ...extraHeaders,
      },
      timeout: timeoutMs,
      lookup: ((_hostname: string, options: unknown, callback: unknown) => {
        const cb = (typeof options === 'function' ? options : callback) as
          (err: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;
        const wantAll = typeof options === 'object' && options !== null
          && (options as { all?: boolean }).all === true;
        if (wantAll) {
          cb(null, addresses.map((address) => ({ address, family: isIP(address) })));
        } else {
          cb(null, addresses[0], isIP(addresses[0]));
        }
      }) as never,
    }, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > cap) {
          req.destroy(new RecipeArtifactError('Artifact vượt giới hạn 64MB; chưa trừ tiền.'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const resetRaw = res.headers['x-ratelimit-reset'];
        const reset = typeof resetRaw === 'string' ? Number(resetRaw) : NaN;
        resolvePromise({
          status: res.statusCode ?? 0,
          location: typeof res.headers.location === 'string' ? res.headers.location : null,
          body: Buffer.concat(chunks),
          contentType: typeof res.headers['content-type'] === 'string'
            ? res.headers['content-type'] : null,
          etag: typeof res.headers.etag === 'string' ? res.headers.etag : null,
          rateLimitResetSeconds: Number.isFinite(reset) && reset > 0 ? reset : null,
        });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new RecipeArtifactError('Tải artifact quá thời gian; chưa trừ tiền.')));
    req.on('error', reject);
    /* M3 (bughunt8): total deadline, not just socket inactivity — a
       slow-drip upstream (1 byte per timeout window) must not hold
       the request (and the installer throttle slot) forever. */
    if (deadlineAt !== undefined) {
      const budget = deadlineAt - Date.now();
      if (budget <= 0) {
        req.destroy(new RecipeArtifactError('Tải artifact quá thời gian cho phép; chưa trừ tiền.'));
      } else {
        const timer = setTimeout(() => {
          req.destroy(new RecipeArtifactError('Tải artifact quá thời gian cho phép; chưa trừ tiền.'));
        }, budget);
        timer.unref?.();
        const clear = () => clearTimeout(timer);
        req.on('close', clear);
        req.on('error', clear);
      }
    }
    req.end();
  });
}

/**
 * Host allowlist for registry-sourced artifacts (Modrinth/Hangar): the
 * initial URL and every redirect hop must stay on an allowlisted host, on
 * top of the public-HTTPS + DNS-pinning checks. Throws before any request
 * to a non-allowlisted host is made.
 */
export function assertAllowedArtifactHost(raw: string, allowedHosts: ReadonlySet<string>): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new RecipeArtifactError('URL artifact không hợp lệ; chưa trừ tiền.'); }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password
    || (url.port && url.port !== '443') || !allowedHosts.has(host)) {
    throw new RecipeArtifactError(`Host tải artifact "${host}" không nằm trong danh sách cho phép; chưa trừ tiền.`);
  }
  return url;
}

export interface ArtifactFetchMeta {
  status: number;
  bytes: Uint8Array;
  contentType: string | null;
  etag: string | null;
}

/**
 * Same allowlisted/DNS-pinned/capped fetch, but returns response
 * metadata (status/content-type/etag) for callers that validate or
 * revalidate content (Modrinth image cache proxy). 2xx and 304
 * resolve; other statuses throw RecipeArtifactError carrying the
 * status (+ X-Ratelimit-Reset on 429) so callers can back off.
 */
export async function fetchArtifactWithMeta(
  url: string, cap: number, allowedHosts?: ReadonlySet<string>, deadlineAt?: number,
  opts: {
    headers?: Record<string, string>;
    /** Bughunt10 L2: re-validate every URL (initial + each redirect
     *  hop) beyond the host allowlist — e.g. the image proxy
     *  re-asserts the Modrinth image path so a CDN redirect to a
     *  different path is never cached under the requested URL.
     *  Return false to refuse before any request to that hop. */
    validateUrl?: (url: string) => boolean;
  } = {},
): Promise<ArtifactFetchMeta> {
  /* M3: one total deadline across DNS + every redirect hop + body.
     Callers without an explicit deadline (metadata-sized fetches)
     get 60s total; artifact callers pass their own budget. */
  const totalDeadlineAt = deadlineAt ?? Date.now() + 60_000;
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    if (allowedHosts) assertAllowedArtifactHost(current, allowedHosts);
    if (opts.validateUrl && !opts.validateUrl(current)) {
      throw new RecipeArtifactError(
        'Nguồn artifact chuyển hướng tới đường dẫn không cho phép; chưa trừ tiền.');
    }
    const remaining = totalDeadlineAt - Date.now();
    if (remaining <= 0) {
      throw new RecipeArtifactError('Tải artifact quá thời gian cho phép; chưa trừ tiền.');
    }
    const target = await resolvePublicHttpsTarget(current);
    if (totalDeadlineAt - Date.now() <= 0) {
      throw new RecipeArtifactError('Tải artifact quá thời gian cho phép; chưa trừ tiền.');
    }
    const res = await fetchPinnedOnce(
      target.url, target.addresses, cap, 60_000, totalDeadlineAt, opts.headers,
    );
    if (res.status === 304) {
      return { status: 304, bytes: res.body, contentType: res.contentType, etag: res.etag };
    }
    if (res.status >= 300 && res.status < 400) {
      if (!res.location) throw new RecipeArtifactError('Nguồn artifact chuyển hướng không hợp lệ; chưa trừ tiền.');
      current = new URL(res.location, current).toString();
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new RecipeArtifactError(
        `Không tải được artifact (HTTP ${res.status}); chưa trừ tiền.`,
        {
          status: res.status,
          rateLimitResetSeconds: res.rateLimitResetSeconds ?? undefined,
        },
      );
    }
    return { status: res.status, bytes: res.body, contentType: res.contentType, etag: res.etag };
  }
  throw new RecipeArtifactError('Nguồn artifact chuyển hướng quá nhiều lần; chưa trừ tiền.');
}

/**
 * Host-allowlisted, DNS-pinned, size-capped HTTPS GET shared with the
 * panel modpack/plugin installer (server/modpack-installer.ts) so both
 * paths enforce identical artifact-download safety.
 */
export async function fetchArtifactCapped(
  url: string, cap: number, allowedHosts?: ReadonlySet<string>, deadlineAt?: number,
): Promise<Uint8Array> {
  const meta = await fetchArtifactWithMeta(url, cap, allowedHosts, deadlineAt);
  if (meta.status === 304) {
    throw new RecipeArtifactError('Không tải được artifact (HTTP 304); chưa trừ tiền.',
      { status: 304 });
  }
  return meta.bytes;
}

/* ------------------------------------------------------------------ */
/* Hangar artifact resolution (gated legacy: already-published        */
/* recipes only — new recipes reject Hangar in parseRecipe)           */
/*                                                                     */
/* Facts verified 2026-12-26 against the public OpenAPI document      */
/* (https://hangar.papermc.io/v3/api-docs) + live read-only smoke;    */
/* see docs/egg-recipes.md. Anonymous access covers public projects;  */
/* rate limit 20 requests / 5s; meaningful User-Agent requested.      */
/* GET /api/v1/projects/{slug}/versions/{nameOrId} returns            */
/* downloads[PLATFORM] = { downloadUrl, externalUrl,                  */
/* fileInfo: { name, sha256Hash, sizeBytes } }. Hosted files live on  */
/* hangarcdn.papermc.io; externalUrl versions redirect off-Hangar     */
/* (303) and are refused here — authors use a URL source instead.     */
/* ------------------------------------------------------------------ */

export const HANGAR_API_HOSTS: ReadonlySet<string> = new Set(['hangar.papermc.io']);
export const HANGAR_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'hangar.papermc.io', 'hangarcdn.papermc.io',
]);
export const MODRINTH_API_HOSTS: ReadonlySet<string> = new Set(['api.modrinth.com']);
export const MODRINTH_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'api.modrinth.com', 'cdn.modrinth.com',
]);
/** Hangar platforms are PAPER/WATERFALL/VELOCITY; the only matching base
 *  egg today is Minecraft Paper, so resolution pins the PAPER file. */
export const HANGAR_PLATFORM = 'PAPER';
export const HANGAR_BASE_EGG_ID = 'minecraft-paper';

export interface HangarResolvedArtifact {
  downloadUrl: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  platform: typeof HANGAR_PLATFORM;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Validate a Hangar version payload against the recipe's pinned artifact.
 * Pure (no I/O) so tests mock the HTTP layer. Every failure is a clear
 * pre-charge error: wrong version, no PAPER file, external-only download,
 * non-allowlisted host, or fileInfo hash/size disagreeing with the pin.
 */
export function resolveHangarDownload(
  artifact: RecipeArtifact, versionJson: unknown,
): HangarResolvedArtifact {
  const fail = (why: string): never => {
    throw new RecipeArtifactError(`Artifact ${artifact.name} từ Hangar: ${why}; chưa trừ tiền.`);
  };
  if (!versionJson || typeof versionJson !== 'object' || Array.isArray(versionJson)) {
    fail('phản hồi phiên bản không hợp lệ');
  }
  const version = versionJson as Record<string, unknown>;
  if (typeof version.visibility === 'string' && version.visibility !== 'public') {
    fail('phiên bản không công khai');
  }
  const pinned = artifact.source.versionId ?? '';
  const nameMatches = version.name === pinned
    || (typeof version.id === 'number' && String(version.id) === pinned);
  if (!nameMatches) {
    fail(`Hangar trả phiên bản "${String(version.name ?? '?')}" khác bản ghim "${pinned}"`);
  }
  const downloads = version.downloads;
  if (!downloads || typeof downloads !== 'object' || Array.isArray(downloads)) {
    fail('phiên bản không có file tải');
  }
  const entry = (downloads as Record<string, unknown>)[HANGAR_PLATFORM];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    fail(`phiên bản không có file cho nền tảng ${HANGAR_PLATFORM} (Paper)`);
  }
  const { downloadUrl, externalUrl, fileInfo } = entry as Record<string, unknown>;
  if (typeof downloadUrl !== 'string' || !downloadUrl) {
    fail(typeof externalUrl === 'string' && externalUrl
      ? 'phiên bản chỉ có link tải ngoài Hangar (externalUrl) nên không cài tự động được; hãy dùng nguồn URL HTTPS'
      : 'phiên bản không có link tải trên Hangar');
  }
  try {
    assertAllowedArtifactHost(downloadUrl as string, HANGAR_DOWNLOAD_HOSTS);
  } catch {
    fail('link tải không nằm trên host Hangar cho phép (hangar.papermc.io/hangarcdn.papermc.io)');
  }
  if (!fileInfo || typeof fileInfo !== 'object' || Array.isArray(fileInfo)) {
    fail('Hangar không cung cấp thông tin file (fileInfo) để đối chiếu sha256');
  }
  const info = fileInfo as Record<string, unknown>;
  const sha256 = typeof info.sha256Hash === 'string' ? info.sha256Hash.toLowerCase() : '';
  if (!SHA256_HEX_RE.test(sha256)) fail('Hangar không cung cấp sha256 hợp lệ cho file');
  if (sha256 !== artifact.sha256) {
    fail('sha256 trên Hangar không khớp sha256 đã ghim trong công thức');
  }
  const sizeBytes = typeof info.sizeBytes === 'number' ? info.sizeBytes : 0;
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    fail('Hangar không cung cấp kích thước file hợp lệ');
  }
  if (sizeBytes > ARTIFACT_MAX_BYTES) fail('file vượt giới hạn 64MB');
  if (artifact.sizeBytes && artifact.sizeBytes !== sizeBytes) {
    fail('kích thước file trên Hangar không khớp kích thước đã ghim');
  }
  const fileName = typeof info.name === 'string' && info.name ? info.name : artifact.fileName;
  return { downloadUrl: downloadUrl as string, fileName, sha256, sizeBytes, platform: HANGAR_PLATFORM };
}

/**
 * Resolve + download a Hangar artifact, verifying the pinned sha256 on the
 * downloaded bytes as well (useRecipe re-verifies; defence in depth, and
 * parity with the Modrinth path which is verified before charging).
 */
export async function downloadHangarArtifact(
  artifact: RecipeArtifact,
  fetchHttp: ArtifactHttpFetch = fetchArtifactCapped,
  deadlineAt?: number,
): Promise<Uint8Array> {
  const slug = artifact.source.projectId ?? '';
  const versionId = artifact.source.versionId ?? '';
  const metaUrl = 'https://hangar.papermc.io/api/v1/projects/'
    + `${encodeURIComponent(slug)}/versions/${encodeURIComponent(versionId)}`;
  let meta: Uint8Array;
  try {
    meta = await fetchWithRateLimitBackoff(
      fetchHttp, metaUrl, 2 * 1024 * 1024, HANGAR_API_HOSTS, deadlineAt,
      sleepMs, { spacingMs: recipeInstallDeps.upstreamSpacingMs });
  } catch (error) {
    const why = error instanceof Error ? error.message : 'lỗi không xác định';
    throw new RecipeArtifactError(
      `Không tra được artifact ${artifact.name} trên Hangar (${slug} @ ${versionId}): ${why} Chưa trừ tiền.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(meta));
  } catch {
    throw new RecipeArtifactError(`Artifact ${artifact.name} từ Hangar: phản hồi không phải JSON; chưa trừ tiền.`);
  }
  const resolved = resolveHangarDownload(artifact, parsed);
  let bytes: Uint8Array;
  try {
    bytes = await fetchHttp(resolved.downloadUrl, ARTIFACT_MAX_BYTES, HANGAR_DOWNLOAD_HOSTS, deadlineAt);
  } catch (error) {
    if (error instanceof RecipeArtifactError) throw error;
    const why = error instanceof Error ? error.message : 'lỗi không xác định';
    throw new RecipeArtifactError(
      `Không tải được artifact ${artifact.name} từ Hangar: ${why} Chưa trừ tiền.`,
    );
  }
  if (bytes.byteLength !== resolved.sizeBytes || !verifyArtifactBytes(artifact, bytes)) {
    throw new RecipeArtifactError(`Artifact ${artifact.name} tải từ Hangar không khớp sha256 đã ghim; chưa trừ tiền.`);
  }
  return bytes;
}

async function downloadArtifactDefault(
  artifact: RecipeArtifact, baseEggId: string, deadlineAt?: number,
): Promise<Uint8Array> {
  const fetchHttp = recipeInstallDeps.fetchHttp ?? fetchArtifactCapped;
  if (artifact.source.type === 'url') {
    return fetchHttp(artifact.source.url!, ARTIFACT_MAX_BYTES, undefined, deadlineAt);
  }
  if (artifact.source.type === 'modrinth') {
    let meta: Uint8Array;
    try {
      meta = await fetchWithRateLimitBackoff(
        fetchHttp,
        `https://api.modrinth.com/v2/version/${encodeURIComponent(artifact.source.versionId!)}`,
        1024 * 1024,
        MODRINTH_API_HOSTS,
        deadlineAt,
        sleepMs,
        { spacingMs: recipeInstallDeps.upstreamSpacingMs },
      );
    } catch (error) {
      const why = error instanceof Error ? error.message : 'lỗi không xác định';
      throw new RecipeArtifactError(
        `Không tra được artifact ${artifact.name} trên Modrinth `
        + `(versionId "${artifact.source.versionId}" phải là mã phiên bản Modrinth `
        + `dạng AbC123xY, không phải tên phiên bản): ${why} Chưa trừ tiền.`);
    }
    let parsed: {
      id?: string;
      project_id?: string;
      files?: Array<{ url?: string; primary?: boolean; filename?: string }>;
    };
    try {
      parsed = JSON.parse(new TextDecoder().decode(meta)) as typeof parsed;
    } catch {
      throw new RecipeArtifactError(`Artifact ${artifact.name} từ Modrinth: phản hồi không phải JSON; chưa trừ tiền.`);
    }
    // Bughunt14: the version must belong to the project the recipe
    // advertises — otherwise a trusted projectId can front a jar from
    // an unrelated project (hash pin only proves the author's bytes).
    // projectId may be a slug, so resolve it before comparing ids.
    if (parsed.project_id && artifact.source.projectId
      && parsed.project_id !== artifact.source.projectId) {
      let resolvedId = '';
      try {
        const projectMeta = await fetchWithRateLimitBackoff(
          fetchHttp,
          `https://api.modrinth.com/v2/project/${encodeURIComponent(artifact.source.projectId)}`,
          1024 * 1024, MODRINTH_API_HOSTS, deadlineAt, sleepMs,
          { spacingMs: recipeInstallDeps.upstreamSpacingMs },
        );
        resolvedId = (JSON.parse(new TextDecoder().decode(projectMeta)) as { id?: string }).id ?? '';
      } catch { /* unresolved slug falls through to refusal below */ }
      if (resolvedId !== parsed.project_id) {
        throw new RecipeArtifactError(
          `Artifact ${artifact.name} từ Modrinth: phiên bản không thuộc dự án đã khai; chưa trừ tiền.`);
      }
    }
    if (parsed.id !== artifact.source.versionId) {
      throw new RecipeArtifactError(
        `Artifact ${artifact.name} từ Modrinth: mã phiên bản không khớp bản ghim `
        + '(versionId phải là mã phiên bản Modrinth, không phải tên phiên bản như 5.4.141); chưa trừ tiền.');
    }
    const file = parsed.files?.find((f) => f.primary) ?? parsed.files?.[0];
    if (!file?.url) {
      throw new RecipeArtifactError(`Không tìm thấy file Modrinth cho ${artifact.name}; chưa trừ tiền.`);
    }
    return fetchHttp(file.url, ARTIFACT_MAX_BYTES, MODRINTH_DOWNLOAD_HOSTS, deadlineAt);
  }
  // Hangar: PAPER-platform plugin jars for the Minecraft Paper base egg
  // only. Anything else is refused BEFORE charging (and before any HTTP).
  if (baseEggId !== HANGAR_BASE_EGG_ID || artifact.kind !== 'plugin') {
    throw new RecipeArtifactError(
      `Artifact ${artifact.name} từ Hangar chỉ cài tự động được cho plugin của egg Minecraft Paper; `
      + 'công thức này dùng egg/loại artifact khác nên chưa thể dùng lúc này. Chưa trừ tiền.',
    );
  }
  return downloadHangarArtifact(artifact, fetchHttp, deadlineAt);
}

/** YAML scalar for a recipe value. Plain-safe scalars (words, bools,
 *  numbers) stay plain so their YAML type is preserved; anything that
 *  could change structure — flow mapping/sequence, comment, anchor/
 *  alias/tag, nested mapping, leading indicator — is double-quoted
 *  (JSON string syntax is a valid YAML double-quoted scalar), so a
 *  shared recipe value can never inject config structure. */
function yamlScalar(value: string): string {
  const plainSafe = value.length > 0
    && value === value.trim()
    && !/^[-?:,[\]{}#&*!|>'"%@`]/.test(value)
    && !/:(\s|$)/.test(value)
    && !/\s#/.test(value)
    && !/[\[\]{},]/.test(value)
    && !/[\u0000-\u001f\u007f]/.test(value);
  return plainSafe ? value : JSON.stringify(value);
}

/** Java-properties value: backslashes are escapes there (a trailing
 *  one continues the value onto the next line, swallowing that key),
 *  so literal backslashes are doubled and a leading space/#/! —
 *  which the parser would trim or read as a comment — is escaped. */
function propertiesValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/^([ #!])/, '\\$1');
}

export function mergeConfigContent(path: string, existing: string, values: Record<string, string>): string {
  if (path.endsWith('.json')) {
    let obj: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(existing || '{}') as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>;
    } catch { obj = {}; }
    for (const [k, v] of Object.entries(values)) obj[k] = v;
    return `${JSON.stringify(obj, null, 2)}\n`;
  }
  const isYaml = path.endsWith('.yml') || path.endsWith('.yaml');
  const isToml = path.endsWith('.toml');
  const render = (k: string, v: string) => isYaml ? `${k}: ${yamlScalar(v)}`
    : isToml ? `${k} = ${JSON.stringify(v)}`
    : path.endsWith('.properties') ? `${k}=${propertiesValue(v)}`
    : `${k}=${v}`;
  if (path.endsWith('.properties')) {
    /* Security round5: replace by decoded Java-properties key and
       drop EVERY existing occurrence. The old text scan missed
       encoded keys (`motd\u003dold`) and left duplicates behind an
       appended plain key, so Java's last-duplicate-wins read the
       stale value instead of the merged one. */
    const wanted = new Map(
      Object.entries(values).map(([k, v]) => [k.toLowerCase(), [k, v] as const]));
    const placed = new Set<string>();
    const out: string[] = [];
    for (const line of parseJavaProperties(existing)) {
      const hit = line.key !== null ? wanted.get(line.key.toLowerCase()) : undefined;
      if (hit) {
        if (!placed.has(hit[0])) {
          out.push(render(hit[0], hit[1]));
          placed.add(hit[0]);
        }
        continue;
      }
      out.push(line.raw);
    }
    for (const [k, v] of Object.entries(values)) {
      if (!placed.has(k)) out.push(render(k, v));
    }
    return `${out.join('\n').replace(/\n+$/, '')}\n`;
  }
  const lines = existing ? existing.split(/\r?\n/) : [];
  const seen = new Set<string>();
  const out = lines.map((line) => {
    const match = isYaml
      ? line.match(/^([A-Za-z0-9._-]+)\s*:/)
      : line.match(/^\s*([A-Za-z0-9._-]+)\s*=/);
    if (match && match[1] in values) {
      seen.add(match[1]);
      return render(match[1], values[match[1]]);
    }
    return line;
  });
  for (const [k, v] of Object.entries(values)) {
    if (!seen.has(k)) out.push(render(k, v));
  }
  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}

async function installFilesDefault(input: {
  serviceId: string;
  payload: MicaRecipe;
  artifacts: Array<{ artifact: RecipeArtifact; bytes: Uint8Array }>;
}): Promise<void> {
  const db = database();
  const svc = db.query<{ docker_container_id: string | null; infra_node_id: string | null }, [string]>(
    'SELECT docker_container_id, infra_node_id FROM services WHERE id = ?',
  ).get(input.serviceId);
  if (!svc?.docker_container_id || !svc.infra_node_id) {
    throw new Error('Server chưa gắn container/node nên chưa cài được công thức.');
  }
  const node = getInfraNodeWithToken(svc.infra_node_id);
  if (!node) throw new Error('Node hạ tầng không còn tồn tại.');
  const containerId = svc.docker_container_id;
  const agent = node.driver === 'mica-agent';
  // Stop first so the server does not overwrite config/artifacts on shutdown.
  await runContainerCorePower(node, containerId, 'stop').catch(() => undefined);
  let installed = false;
  try {
    for (const { artifact, bytes } of input.artifacts) {
      const dir = ARTIFACT_TARGET_DIRS[artifact.kind];
      const rel = `${dir}/${artifact.fileName}`;
      if (agent) {
        await mkdirAgentPath(node, containerId, dir).catch(() => undefined);
        await writeAgentFileBytes(node, containerId, rel, bytes);
      } else {
        await mkdirDockerPath(node, containerId, `/app/${dir}`, { confineRoot: '/app' }).catch(() => undefined);
        await writeDockerFileBytes(node, containerId, `/app/${rel}`, bytes, { confineRoot: '/app' });
      }
    }
    for (const [path, values] of Object.entries(input.payload.configOverrides)) {
      let existing = '';
      try {
        existing = agent
          ? (await readAgentFile(node, containerId, path)).content
          : (await readDockerFile(node, containerId, `/app/${path}`, { confineRoot: '/app' })).content;
      } catch { existing = ''; }
      const merged = mergeConfigContent(path, existing, values);
      if (agent) await writeAgentFile(node, containerId, path, merged);
      else await writeDockerFile(node, containerId, `/app/${path}`, merged, { confineRoot: '/app' });
    }
    installed = true;
  } finally {
    // Bughunt14: only restart after a fully successful install. On
    // failure the caller refunds + suspends; starting here ran the
    // half-installed server for free until the next suspend sweep.
    if (installed) await runContainerCorePower(node, containerId, 'start');
  }
}

function refundRecipeInstall(input: {
  installId: string; serviceId: string; accountId: number; amount: number; reason: string; now: number;
}) {
  const db = database();
  const run = db.transaction(() => {
    const claimed = db.query(
      "UPDATE egg_recipe_installs SET status = 'failed' WHERE id = ? AND status IN ('pending', 'provisioning')",
    ).run(input.installId);
    if (claimed.changes !== 1) return;
    db.query('UPDATE accounts SET balance = COALESCE(balance, 0) + ? WHERE id = ?')
      .run(input.amount, input.accountId);
    const balanceAfter = db.query<{ balance: number }, [number]>(
      'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
    ).get(input.accountId)?.balance ?? input.amount;
    db.query(`INSERT INTO wallet_transactions
      (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
      VALUES (?, ?, 'refund', ?, ?, 'egg_recipe', ?, ?, ?)`)
      .run(randomUUID(), input.accountId, input.amount, balanceAfter, input.installId,
        `Hoàn tiền công thức: ${input.reason}`.slice(0, 300), input.now);
    db.query(`UPDATE services SET status = 'suspended',
      status_note = 'Cài công thức thất bại, đã hoàn tiền vào ví'
      WHERE id = ? AND status IN ('pending', 'provisioning', 'active', 'failed')`)
      .run(input.serviceId);
    try {
      db.query(`INSERT INTO service_events (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
        VALUES (?, NULL, 'status', 'pending', 'suspended', ?, ?)`)
        .run(input.serviceId, `Cài công thức thất bại (${input.reason}); đã hoàn ${input.amount} ₫ vào ví`.slice(0, 400), input.now);
    } catch { /* best-effort */ }
  });
  run.immediate();
}

/**
 * Một chạm "dùng công thức này" (H7): kiểm tra egg khớp + tải/kiểm tra
 * artifact trước khi trừ ví; trừ ví, cấp phát, cài artifact/config/biến;
 * lỗi ở bất kỳ bước sau trừ tiền nào cũng hoàn ví tự động.
 */
export async function useRecipe(input: {
  recipeId: string;
  accountId: number;
  productId: string;
  version?: number;
  location?: string;
  now?: number;
  idempotencyKey?: string;
}): Promise<UseRecipeResult> {
  if (input.idempotencyKey) return runIdempotent(
    { accountId: input.accountId, action: 'recipe-use', key: input.idempotencyKey,
      fingerprint: idempotencyFingerprint([input.recipeId, input.productId, input.version ?? null, input.location ?? '']) },
    () => useRecipe({ ...input, idempotencyKey: undefined }),
  );
  ensureEggRecipeTables();
  const db = database();
  const now = input.now ?? Date.now();

  /* Phase 1 (no charge): resolve recipe/product, validate installability,
     download + sha256-verify every artifact. */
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
  const payload = parseRecipe(JSON.parse(versionRow.payload), { allowLegacyHangar: true });
  const plan: InstallPlanStep[] = buildInstallPlan(payload);
  void plan;

  for (const key of Object.keys(payload.variables)) {
    if (isBlockedCodeEnvKey(key) || /(TOKEN|SECRET|PASSWORD|API_KEY)$/.test(key)) {
      throw new Error(`invalid recipe: biến ${key} không được phép đặt tự động`);
    }
  }
  for (const path of Object.keys(payload.configOverrides)) {
    const base = path.split('/').pop() ?? path;
    if (BLOCKED_CONFIG_BASENAMES.has(base.toLowerCase())) {
      throw new Error(`invalid recipe: không được ghi đè ${base}`);
    }
  }

  const product = db.query<{
    id: string; name: string; kind: string; cpu: string; ram: string; disk: string;
    monthly_price: number | null; locations: string; provision_config: string | null;
  }, [string]>(`
    SELECT id, name, kind, cpu, ram, disk, monthly_price, locations, provision_config FROM catalog_products
    WHERE id = ? AND panel_type = 'game' AND enabled = 1 AND is_template = 0 AND monthly_price > 0
  `).get(input.productId);
  if (!product || !product.monthly_price) throw new Error('product unavailable');
  if (productEggId(product.provision_config) !== payload.baseEggId) {
    throw new RecipeArtifactError(`Gói đã chọn không chạy egg gốc "${payload.baseEggId}" của công thức; hãy chọn gói khớp egg. Chưa trừ tiền.`);
  }
  let locations: string[] = [];
  try {
    const parsed = JSON.parse(product.locations) as unknown;
    if (Array.isArray(parsed)) locations = parsed.filter((v): v is string => typeof v === 'string');
  } catch { /* bỏ qua */ }
  // Bughunt45: recipe-use is a monthly purchase — sold-out/invalid
  // location is refused before any download or debit, never a
  // silent locations[0] substitution.
  const location = resolveStockedLocation(db, product.id, locations, input.location, now);
  // H2: recipe-use tạo service tháng game nên chịu quota như đơn thường.
  // Kiểm sớm trước khi tải artifact, và kiểm lại trong transaction trừ ví.
  let productProv: { billingType?: string } | null = null;
  try { productProv = JSON.parse(product.provision_config ?? '{}'); } catch { productProv = null; }
  assertMonthlyQuotaForOrder({
    accountId: input.accountId, panelType: 'game', ram: product.ram,
    productId: product.id, provisionConfig: productProv,
  });

  // L2 (bughunt6): balance gate BEFORE any download — an empty-wallet
  // account must not burn panel bandwidth / Hangar rate budget pulling
  // up to 192MB for an install that can never charge. Phase 2 still
  // re-checks atomically inside the debit transaction (race-safe).
  const balance = db.query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
  ).get(input.accountId)?.balance ?? 0;
  if (balance < product.monthly_price) throw new Error('insufficient balance');
  // Pinned sizes are known up front: refuse an over-cap set before
  // downloading a single byte (downloaded sizes re-checked below).
  const pinnedTotal = payload.artifacts.reduce(
    (sum, artifact) => sum + (artifact.sizeBytes ?? 0), 0,
  );
  if (pinnedTotal > ARTIFACT_TOTAL_MAX_BYTES
    || payload.artifacts.some((a) => (a.sizeBytes ?? 0) > ARTIFACT_MAX_BYTES)) {
    throw new RecipeArtifactError('Tổng artifact vượt giới hạn cài đặt; chưa trừ tiền.');
  }

  const deadlineAt = Date.now()
    + (recipeInstallDeps.downloadDeadlineMs ?? RECIPE_ARTIFACT_DOWNLOAD_DEADLINE_MS);
  const download = recipeInstallDeps.downloadArtifact
    ?? ((artifact: RecipeArtifact) => downloadArtifactDefault(artifact, payload.baseEggId, deadlineAt));
  const artifacts: Array<{ artifact: RecipeArtifact; bytes: Uint8Array }> = [];
  let totalBytes = 0;
  for (const artifact of payload.artifacts) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      throw new RecipeArtifactError(
        `Tải artifact ${artifact.name} quá thời gian cho phép; chưa trừ tiền.`,
      );
    }
    let bytes: Uint8Array;
    try {
      // Overall deadline race (L2): even a download seam that ignores
      // per-hop timeouts cannot hold the request past the deadline.
      bytes = await Promise.race([
        download(artifact, { baseEggId: payload.baseEggId }),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new RecipeArtifactError(
            `Tải artifact ${artifact.name} quá thời gian cho phép; chưa trừ tiền.`,
          )), remaining).unref?.();
        }),
      ]);
    } catch (error) {
      if (error instanceof RecipeArtifactError) throw error;
      const why = error instanceof Error ? error.message : 'lỗi không xác định';
      throw new RecipeArtifactError(
        `Không tải được artifact ${artifact.name}: ${why} Chưa trừ tiền.`,
      );
    }
    if (!verifyArtifactBytes(artifact, bytes)) {
      throw new RecipeArtifactError(`Artifact ${artifact.name} không khớp sha256 đã ghim; chưa trừ tiền.`);
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > ARTIFACT_TOTAL_MAX_BYTES) {
      throw new RecipeArtifactError('Tổng artifact vượt giới hạn cài đặt; chưa trừ tiền.');
    }
    artifacts.push({ artifact, bytes });
  }

  /* Phase 2: charge + create order/invoice/service/install (pending). */
  const amount = product.monthly_price;
  const run = db.transaction(() => {
    assertMonthlyQuotaForOrder({
      accountId: input.accountId, panelType: 'game', ram: product.ram,
      productId: product.id, provisionConfig: productProv,
    });
    assertLocationStock(db, product.id, location, Date.now());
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
    const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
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
    for (const [key, value] of Object.entries(payload.variables)) {
      db.query('INSERT OR REPLACE INTO service_env_overrides (service_id, key, value) VALUES (?, ?, ?)')
        .run(serviceId, key, value);
    }
    db.query(`INSERT INTO wallet_transactions
      (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
      VALUES (?, ?, 'payment', ?, ?, 'egg_recipe', ?, ?, ?)`)
      .run(randomUUID(), input.accountId, -amount, balanceAfter, row.id,
        `Dùng công thức "${payload.name}" v${version} (${product.name}, 1 tháng)`, now);
    db.query(`INSERT INTO egg_recipe_installs
      (id, recipe_id, version, content_hash, account_id, product_id, order_id, service_id, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'provisioning', ?)`)
      .run(installId, row.id, version, versionRow.content_hash, input.accountId,
        product.id, orderId, serviceId, now);
    db.query(`INSERT INTO service_events
      (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
      VALUES (?, ?, 'created', NULL, 'pending', ?, ?)`)
      .run(serviceId, input.accountId,
        `Cài từ công thức "${payload.name}" v${version} (egg gốc ${payload.baseEggId}, hash ${versionRow.content_hash.slice(0, 12)}…): ${artifacts.length} artifact đã tải + khớp sha256, đang cấp phát và cài đặt.`,
        now);
    return { installId, orderId, serviceId, version, amount };
  });
  const outcome = run.immediate();

  /* Phase 3: provision + install; any failure refunds in full (H6). */
  try {
    const provision = recipeInstallDeps.provision
      ?? ((serviceId: string, accountId: number) => autoProvisionService(serviceId, accountId, false));
    await provision(outcome.serviceId, input.accountId);
    const svc = db.query<{ status: string }, [string]>(
      'SELECT status FROM services WHERE id = ?',
    ).get(outcome.serviceId);
    if (!svc || svc.status !== 'active') {
      throw new Error('chưa cấp phát được server (chưa có node/cấu hình phù hợp)');
    }
    const installFiles = recipeInstallDeps.installFiles ?? installFilesDefault;
    await installFiles({ serviceId: outcome.serviceId, payload, artifacts });
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'lỗi cài đặt không xác định';
    refundRecipeInstall({
      installId: outcome.installId, serviceId: outcome.serviceId,
      accountId: input.accountId, amount, reason, now: Date.now(),
    });
    throw new Error(`Cài công thức thất bại (${reason}). Đã hoàn ${new Intl.NumberFormat('vi-VN').format(amount)} ₫ vào ví.`);
  }

  db.query("UPDATE egg_recipe_installs SET status = 'active' WHERE id = ?").run(outcome.installId);
  db.query('UPDATE egg_recipes SET install_count = install_count + 1, updated_at = ? WHERE id = ?')
    .run(Date.now(), row.id);
  const serviceStatus = db.query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',
  ).get(outcome.serviceId)?.status ?? 'active';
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
