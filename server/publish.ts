import { randomUUID } from 'node:crypto';
import { database, hasStaffPermission, isFullAdmin } from './accounts';
import {
  getPricingConfig,
  monthlyPublishWarning,
  parseRamGb,
  assertPlanSpecTruth,
  payByPlayHourlyVnd,
  session3hPriceVnd,
  suggestedMonthlyPriceVnd,
} from './pricing';
import { recordAdminAudit } from './shop/coupons-audit';
import { gameEggById, isPinnedDockerImage } from './games-catalog';
import {
  eggIdFromProvisionConfig,
  gspBlockReasonVi,
  gspPolicyForEggId,
  gspWarningVi,
  type GspStatus,
} from './gsp-licensing';

export type { GspStatus } from './gsp-licensing';
import { imagePinStatus, type ImagePinStatus } from './image-pinning';
import { emailCustomerBilingual } from './notifications';
import { RateLimiter } from './rate-limit';

/**
 * Xuất bản gói tháng + quota node + waitlist (docs/pricing.md).
 *
 * Kinh tế node OVH 32GB: RAM bán được 28GB (trừ 4GB host), gói tháng 24/7
 * chỉ chiếm tối đa `quotaPercent` (mặc định 30%) RAM bán được — hết quota
 * thì khách vào waitlist, gợi ý giờ chơi có trần/buổi. Code/bot là filler
 * (RAM nhỏ, lấp lúc game ngủ) nên không tính quota tháng game; free tier
 * code lấy từ pool riêng ~5% RAM node (freePoolState), cũng không ăn vào
 * quota tháng. Vẫn xuất bản hàng loạt cùng màn hình này.
 *
 * Guardrail xuất bản (bulk, atomic):
 * - Giấy phép GSP (server/gsp-licensing.ts, docs/licensing.md): game
 *   consent-required/unverified/held chặn cứng xuất bản/đặt hàng/buổi/
 *   waitlist, không override được; interest demand-only không tính cổng
 *   pre-commit, held không nhận interest.
 * - Preset RAM > trần gói tháng (16GB, vd 32GB) hoặc >= RAM node: chặn cứng.
 * - Đã bán + đã giữ chỗ (waitlist đã báo) chạm quota, hoặc một gói lớn hơn
 *   phần quota còn lại: chặn trừ khi admin ghi lý do override (audit).
 * - Mọi thao tác cần quyền staff bit 0 (gói dịch vụ) + xác nhận + audit.
 *
 * Guardrail bán hàng: createOrder (server/shop/orders.ts) gọi
 * assertMonthlyQuotaForOrder trong transaction, và applyInvoicePaidTransition
 * kiểm tra LẠI khi tiền về (H1: đơn chưa thanh toán không giữ quota nên
 * nhiều đơn chờ có thể cùng qua lúc tạo; lúc thanh toán hết slot thì
 * cộng ví + vào waitlist thay vì cấp máy vượt quota). Chỉ service tháng
 * game còn hạn mới tính RAM đã bán (buổi chơi và pay-by-play không tính).
 */

export const PUBLISH_CONFIG_KEY = 'publish_config_v1';
/** "8,4 GB" thay vì "8.4GB" trong thông điệp quota (polish 4). */
const fmtGb = (gb: number) => `${gb.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} GB`;
/** Quyền staff quản lý gói dịch vụ (khớp sectionPermissionMap goi-dich-vu). */
export const PUBLISH_PERMISSION_BIT = 0;

export interface PublishConfig {
  /** Tổng RAM node bán gói tháng (GB). Nhiều node thì cộng dồn. */
  nodeRamGb: number;
  /** RAM dự phòng OS/Docker/Mica Agent trừ khỏi RAM bán được. */
  hostReserveRamGb: number;
  /** Quota RAM gói tháng game theo % RAM bán được (mặc định 30). */
  quotaPercent: number;
  /** Giữ slot cho khách waitlist đã được báo trong bao nhiêu giờ. */
  waitlistHoldHours: number;
  /** auto: gửi email thật nếu SMTP sẵn sàng, không thì ghi mock. */
  waitlistNotifyMode: 'auto' | 'mock' | 'off';
  /** Pool RAM free tier code theo % tổng RAM node (mặc định 5). */
  freePoolPercentOfNode: number;
}

export const DEFAULT_PUBLISH_CONFIG: PublishConfig = {
  nodeRamGb: 32,
  hostReserveRamGb: 4,
  quotaPercent: 30,
  waitlistHoldHours: 48,
  waitlistNotifyMode: 'auto',
  freePoolPercentOfNode: 5,
};

export class PublishError extends Error {
  code: string;
  details: string[];
  constructor(code: string, message: string, details: string[] = []) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function mergePublishConfig(raw: unknown): PublishConfig {
  const d = DEFAULT_PUBLISH_CONFIG;
  if (!raw || typeof raw !== 'object') return { ...d };
  const src = raw as Record<string, unknown>;
  const num = (v: unknown, fb: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : fb;
  };
  return {
    nodeRamGb: num(src.nodeRamGb, d.nodeRamGb, 4, 8192),
    hostReserveRamGb: num(src.hostReserveRamGb, d.hostReserveRamGb, 0, 512),
    quotaPercent: num(src.quotaPercent, d.quotaPercent, 1, 100),
    waitlistHoldHours: Math.trunc(num(src.waitlistHoldHours, d.waitlistHoldHours, 1, 24 * 30)),
    waitlistNotifyMode: src.waitlistNotifyMode === 'mock' || src.waitlistNotifyMode === 'off'
      ? src.waitlistNotifyMode
      : 'auto',
    freePoolPercentOfNode: num(src.freePoolPercentOfNode, d.freePoolPercentOfNode, 0, 25),
  };
}

export function getPublishConfig(): PublishConfig {
  try {
    const row = database().query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(PUBLISH_CONFIG_KEY);
    if (row) return mergePublishConfig(JSON.parse(row.value));
  } catch { /* DB chưa sẵn sàng: dùng mặc định */ }
  // Chưa cấu hình riêng: quota % lấy từ cấu hình giá admin đã đặt.
  return mergePublishConfig({ quotaPercent: getPricingConfig().monthlyQuotaPercentOfNode });
}

const publishSchemaReadyFor = new WeakSet<object>();
export function ensurePublishSchema(db = database()) {
  // Perf 2026-12-27: quotaState() calls this on every read (order page
  // renders it per plan); DDL parse per call is pure overhead once ready.
  if (publishSchemaReadyFor.has(db)) return;
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_waitlist (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES catalog_products(id) ON DELETE CASCADE,
      product_name TEXT NOT NULL,
      ram_gb REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting'
        CHECK (status IN ('waiting', 'notified', 'fulfilled', 'cancelled', 'expired')),
      notify_channel TEXT NOT NULL DEFAULT '',
      notified_at INTEGER,
      hold_until INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS plan_waitlist_active_unique
      ON plan_waitlist(account_id, product_id) WHERE status IN ('waiting', 'notified');
    CREATE INDEX IF NOT EXISTS plan_waitlist_queue
      ON plan_waitlist(product_id, status, created_at);
    CREATE INDEX IF NOT EXISTS plan_waitlist_account_product_status
      ON plan_waitlist(account_id, product_id, status, created_at);
    CREATE TABLE IF NOT EXISTS plan_interest (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES catalog_products(id) ON DELETE CASCADE,
      product_name TEXT NOT NULL,
      panel_type TEXT NOT NULL CHECK (panel_type IN ('game', 'code')),
      billing_type TEXT NOT NULL DEFAULT 'monthly'
        CHECK (billing_type IN ('monthly', 'session', 'hourly')),
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'notified', 'withdrawn')),
      notify_channel TEXT NOT NULL DEFAULT '',
      notified_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS plan_interest_active_unique
      ON plan_interest(account_id, product_id) WHERE status IN ('active', 'notified');
    CREATE INDEX IF NOT EXISTS plan_interest_queue
      ON plan_interest(product_id, status, created_at);
  `);
  publishSchemaReadyFor.add(db);
}

function tableExists(db: ReturnType<typeof database>, name: string): boolean {
  return Boolean(db.query<{ name: string }, [string]>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name));
}

export interface QuotaState {
  config: PublishConfig;
  sellableRamGb: number;
  quotaRamGb: number;
  /** RAM gói tháng game đã bán (service còn hạn, không tính buổi/pay-by-play). */
  soldRamGb: number;
  soldServiceCount: number;
  /** RAM code/bot đang chạy (filler, ngoài quota) để admin nhìn tổng node. */
  codeRamGb: number;
  /** RAM giữ cho waitlist đã báo còn trong thời gian giữ slot. */
  reservedRamGb: number;
  usedRamGb: number;
  remainingRamGb: number;
  /** % quota đã dùng (bán + giữ chỗ). */
  usedPercentOfQuota: number;
  /** % RAM bán được mà gói tháng đang chiếm. */
  usedPercentOfSellable: number;
  full: boolean;
  waitlistWaiting: number;
  waitlistNotified: number;
  /** Free tier code: pool ~5% RAM node, RAM đã dùng, số dịch vụ, còn lại. */
  freePoolRamGb: number;
  freeUsedRamGb: number;
  freeServiceCount: number;
  freeRemainingRamGb: number;
}

/**
 * Perf 2026-12-27: product ids whose provision_config carries a marker,
 * resolved once over the small catalog instead of json_extract() on every
 * service row (quota scans run per order-page render). LIKE is only a
 * prefilter; the parsed config decides, same semantics as json_extract.
 */
function productIdsWithConfig(
  db: ReturnType<typeof database>,
  marker: string,
  matches: (config: Record<string, unknown>) => boolean,
): string[] {
  const rows = db.query<{ id: string; provision_config: string | null }, [string]>(
    'SELECT id, provision_config FROM catalog_products WHERE provision_config LIKE ?',
  ).all(`%${marker}%`);
  const ids: string[] = [];
  for (const row of rows) {
    try {
      const config = JSON.parse(row.provision_config ?? '{}') as Record<string, unknown>;
      if (config && typeof config === 'object' && matches(config)) ids.push(row.id);
    } catch { /* config hỏng: json_extract cũ cũng trả NULL */ }
  }
  return ids;
}

const placeholders = (ids: string[]) => ids.map(() => '?').join(', ');

/** RAM free tier code đang chiếm (service còn hạn, tier 'free'). */
export function freePoolUsage(db = database(), now = Date.now()) {
  const freeIds = productIdsWithConfig(db, 'codeTier', (c) => c.codeTier === 'free');
  if (!freeIds.length) return { ramGb: 0, count: 0 };
  /* Round9: GROUP BY the spec string — distinct RAM labels are a
     handful, so quota scans stop materializing one row (and one
     regex parse) per service on every order-page/checkout read. */
  const rows = db.query<{ ram: string; cnt: number }, (number | string)[]>(`
    SELECT s.ram, COUNT(*) AS cnt FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE s.panel_type = 'code'
      AND s.status IN ('pending', 'provisioning', 'active', 'suspended')
      AND s.expires_at > ?
      AND o.product_id IN (${placeholders(freeIds)})
    GROUP BY s.ram
  `).all(now, ...freeIds);
  let ramGb = 0;
  let count = 0;
  for (const row of rows) {
    ramGb += (parseRamGb(row.ram) ?? 0) * row.cnt;
    count += row.cnt;
  }
  return { ramGb: round2(ramGb), count };
}

export interface FreePoolState {
  poolRamGb: number;
  usedRamGb: number;
  remainingRamGb: number;
  serviceCount: number;
  /** Số gói free 256MB còn mở được trong pool. */
  slotsLeft: number;
}

export function freePoolState(now = Date.now()): FreePoolState {
  const config = getPublishConfig();
  const poolRamGb = round2((config.nodeRamGb * config.freePoolPercentOfNode) / 100);
  const used = freePoolUsage(database(), now);
  const remainingRamGb = round2(Math.max(0, poolRamGb - used.ramGb));
  return {
    poolRamGb,
    usedRamGb: used.ramGb,
    remainingRamGb,
    serviceCount: used.count,
    slotsLeft: Math.floor(remainingRamGb / 0.25 + 1e-9),
  };
}

/**
 * Guard free tier khi tạo đơn (gọi trong transaction createOrder):
 * một dịch vụ free còn hạn mỗi tài khoản + tổng RAM free không vượt
 * pool ~5% node. Ném 'free pool full' / 'free tier already active'
 * để UI mời chờ slot hoặc nâng gói trả tiền.
 */
export function assertFreeTierForOrder(input: {
  accountId: number;
  ram: string;
  now?: number;
}) {
  const now = input.now ?? Date.now();
  const db = database();
  const freeIds = productIdsWithConfig(db, 'codeTier', (c) => c.codeTier === 'free');
  const mine = freeIds.length ? db.query<{ n: number }, (number | string)[]>(`
    SELECT COUNT(*) AS n FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE s.account_id = ? AND s.panel_type = 'code'
      AND s.status IN ('pending', 'provisioning', 'active', 'suspended')
      AND s.expires_at > ?
      AND o.product_id IN (${placeholders(freeIds)})
  `).get(input.accountId, now, ...freeIds)?.n ?? 0 : 0;
  if (mine > 0) throw new Error('free tier already active');
  const ramGb = parseRamGb(input.ram);
  if (ramGb === null) throw new Error('free pool full');
  const pool = freePoolState(now);
  if (pool.usedRamGb + ramGb > pool.poolRamGb + 1e-9) {
    throw new Error('free pool full');
  }
}

/** RAM đã bán theo dòng. Buổi chơi (rental_sessions) và pay-by-play loại trừ. */
export function soldMonthlyRam(db = database(), now = Date.now()) {
  const hasSessions = tableExists(db, 'rental_sessions');
  const hasSleep = tableExists(db, 'service_sleep_settings');
  const payByPlayIds = productIdsWithConfig(db, 'pay_by_play', (c) => c.billingType === 'pay_by_play');
  const rows = db.query<{ panel_type: string; ram: string; cnt: number }, (number | string)[]>(`
    SELECT s.panel_type, s.ram, COUNT(*) AS cnt
    FROM services s
    JOIN orders o ON o.id = s.order_id
    ${hasSleep ? 'LEFT JOIN service_sleep_settings ss ON ss.service_id = s.id' : ''}
    WHERE s.panel_type IN ('game', 'code')
      AND s.status IN ('pending', 'provisioning', 'active', 'suspended')
      AND s.expires_at > ?
      ${hasSessions ? 'AND NOT EXISTS (SELECT 1 FROM rental_sessions rs WHERE rs.service_id = s.id)' : ''}
      ${hasSleep ? "AND COALESCE(ss.billing_type, 'monthly') != 'pay_by_play'" : ''}
      ${payByPlayIds.length ? `AND o.product_id NOT IN (${placeholders(payByPlayIds)})` : ''}
    GROUP BY s.panel_type, s.ram
  `).all(now, ...payByPlayIds);
  let gameRamGb = 0;
  let gameCount = 0;
  let codeRamGb = 0;
  for (const row of rows) {
    const ram = (parseRamGb(row.ram) ?? 0) * row.cnt;
    if (row.panel_type === 'game') { gameRamGb += ram; gameCount += row.cnt; }
    else codeRamGb += ram;
  }
  return { gameRamGb: round2(gameRamGb), gameCount, codeRamGb: round2(codeRamGb) };
}

/**
 * Perf 2026-12-27: the order page asked quotaState() once per plan card
 * (x3 template calls each) and every call rescanned all services —
 * ~31s render at 56 game plans / 3k services. Render/read paths now
 * share a 2s snapshot via { snapshot: true } (order-page render only).
 * Every other caller — money paths (order assert, payment settle,
 * waitlist claim/join recheck), admin, publish — rescans by default,
 * so quota enforcement inside transactions stays exact. Explicit
 * historical/future `now` (tests) bypasses the snapshot too.
 */
const QUOTA_CACHE_TTL_MS = 2_000;
let quotaCache: { db: object; at: number; configKey: string; state: QuotaState } | null = null;

export function quotaState(now = Date.now(), opts: { snapshot?: boolean } = {}): QuotaState {
  const db = database();
  ensurePublishSchema(db);
  const config = getPublishConfig();
  const cacheable = Boolean(opts.snapshot) && Math.abs(now - Date.now()) <= QUOTA_CACHE_TTL_MS;
  const configKey = cacheable ? JSON.stringify(config) : '';
  if (cacheable && quotaCache && quotaCache.db === db
    && quotaCache.configKey === configKey
    && Date.now() - quotaCache.at <= QUOTA_CACHE_TTL_MS) {
    return quotaCache.state;
  }
  const sellableRamGb = Math.max(0, config.nodeRamGb - config.hostReserveRamGb);
  const quotaRamGb = round2((sellableRamGb * config.quotaPercent) / 100);
  const sold = soldMonthlyRam(db, now);
  // Bughunt24: a legacy notified hold for a licensing-held game can
  // never convert to an order — it must not eat monthly quota.
  const reservedRows = db.query<{
    ram: number; cnt: number; panel_type: string | null; provision_config: string | null;
  }, [number]>(
    `SELECT COALESCE(SUM(w.ram_gb), 0) AS ram, COUNT(*) AS cnt,
       cp.panel_type, cp.provision_config FROM plan_waitlist w
     LEFT JOIN catalog_products cp ON cp.id = w.product_id
     WHERE w.status = 'notified' AND w.hold_until > ?
     GROUP BY cp.panel_type, cp.provision_config`,
  ).all(now).filter((row) => row.panel_type !== 'game'
    || gspPolicyForEggId(eggIdFromProvisionConfig(row.provision_config)).sellable);
  const reserved = {
    ram: reservedRows.reduce((sum, row) => sum + row.ram, 0),
    cnt: reservedRows.reduce((sum, row) => sum + row.cnt, 0),
  };
  const waiting = db.query<{ cnt: number }, []>(
    "SELECT COUNT(*) AS cnt FROM plan_waitlist WHERE status = 'waiting'",
  ).get()?.cnt ?? 0;
  const reservedRamGb = round2(reserved?.ram ?? 0);
  const usedRamGb = round2(sold.gameRamGb + reservedRamGb);
  const remainingRamGb = round2(Math.max(0, quotaRamGb - usedRamGb));
  const free = freePoolState(now);
  const state: QuotaState = {
    config,
    sellableRamGb: round2(sellableRamGb),
    quotaRamGb,
    soldRamGb: sold.gameRamGb,
    soldServiceCount: sold.gameCount,
    codeRamGb: sold.codeRamGb,
    reservedRamGb,
    usedRamGb,
    remainingRamGb,
    usedPercentOfQuota: quotaRamGb > 0 ? round2((usedRamGb / quotaRamGb) * 100) : 100,
    usedPercentOfSellable: sellableRamGb > 0 ? round2((usedRamGb / sellableRamGb) * 100) : 100,
    full: remainingRamGb <= 0,
    waitlistWaiting: waiting,
    waitlistNotified: reserved?.cnt ?? 0,
    freePoolRamGb: free.poolRamGb,
    freeUsedRamGb: free.usedRamGb,
    freeServiceCount: free.serviceCount,
    freeRemainingRamGb: free.remainingRamGb,
  };
  if (cacheable) quotaCache = { db, at: Date.now(), configKey, state };
  return state;
}

/* ------------------------------------------------------------------ */
/* Cổng pre-commitment node đầu tiên (docs/pricing.md)                  */
/* ------------------------------------------------------------------ */

/**
 * Chi phí node đầu Rise-Game-1 Singapore ~2,07tr ₫/tháng gồm phân bổ
 * phí cài đặt 12 tháng (docs/pricing.md, kiểm chứng 2026-12-26).
 *
 * ⚠️ Cổng cũ "~60–70% chi phí node" bị rà soát độc lập (2026-12-28) chỉ
 * ra là quá lạc quan: nó cộng waitlist CHƯA TRẢ vào "cam kết" và so với
 * chi phí tháng đã phân bổ setup thay vì tiền mặt tháng đầu. Các trường
 * legacy bên dưới (committedMonthlyVnd/percentOfNodeCost/gateReached)
 * giữ nguyên để không vỡ readout cũ nhưng chỉ còn là số THAM KHẢO nhu
 * cầu. Cổng cứng quyết định đặt node là `hardGate`:
 *   tiền ĐÃ THU thật ≥ ngưỡng% × tiền mặt tháng đầu (gồm setup),
 *   VÀ node đích thật sự orderable ở Singapore lúc đó (stock watch,
 *   server/ovh/stock-watch.ts — ghép ở tầng admin, không tự đặt hàng).
 * Ngưỡng mặc định 100% là ĐỀ XUẤT chờ chủ shop duyệt, chưa phải quyết
 * định cuối (docs/launch-checklist.md mục 0).
 */
export const FIRST_NODE_MONTHLY_COST_VND = 2_070_000;
export const FIRST_NODE_GATE_LOW_PERCENT = 60;
export const FIRST_NODE_GATE_HIGH_PERCENT = 70;

export const COMMITMENT_GATE_CONFIG_KEY = 'commitment_gate_config_v1';

export interface CommitmentGateConfig {
  /** Nhãn node đích (hiển thị admin). */
  targetLabel: string;
  /** Giá thuê tháng + phí cài đặt của node đích (USD, chưa thuế). */
  monthlyUsd: number;
  setupUsd: number;
  usdVndRate: number;
  /** Thuế % cộng vào tiền mặt tháng đầu; null = chưa biết, readout ghi rõ chưa gồm thuế. */
  taxPercent: number | null;
  /** Ngưỡng cổng cứng: % tiền mặt tháng đầu phải đã thu. Đề xuất 100, chờ chủ shop duyệt. */
  thresholdPercent: number;
  /** RAM vật lý node đích (GB) — trần slot đợt đầu tính từ số này. */
  nodeRamGb: number;
  hostReserveRamGb: number;
  /** Quota gói tháng đợt đầu theo % RAM bán được (khớp publish quota). */
  firstWaveMonthlyQuotaPercent: number;
}

export const DEFAULT_COMMITMENT_GATE_CONFIG: CommitmentGateConfig = {
  targetLabel: 'RISE-GAME-1 @ Singapore (sgp)',
  monthlyUsd: 72,
  setupUsd: 72,
  usdVndRate: 26_500,
  taxPercent: null,
  thresholdPercent: 100,
  nodeRamGb: 32,
  hostReserveRamGb: 4,
  firstWaveMonthlyQuotaPercent: 30,
};

export function mergeCommitmentGateConfig(raw: unknown): CommitmentGateConfig {
  const d = DEFAULT_COMMITMENT_GATE_CONFIG;
  if (!raw || typeof raw !== 'object') return { ...d };
  const src = raw as Record<string, unknown>;
  const num = (v: unknown, fb: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : fb;
  };
  return {
    targetLabel: typeof src.targetLabel === 'string' && src.targetLabel.trim()
      ? src.targetLabel.trim().slice(0, 120)
      : d.targetLabel,
    monthlyUsd: num(src.monthlyUsd, d.monthlyUsd, 0, 100_000),
    setupUsd: num(src.setupUsd, d.setupUsd, 0, 100_000),
    usdVndRate: num(src.usdVndRate, d.usdVndRate, 1_000, 1_000_000),
    // Round12: an unparseable tax must read "unknown" (null), never
    // 0%-included — 0% silently lowered the first-month cash target.
    taxPercent: src.taxPercent === null || src.taxPercent === undefined
      || !Number.isFinite(Number(src.taxPercent))
      || Number(src.taxPercent) < 0 || Number(src.taxPercent) > 100
      ? null
      : Number(src.taxPercent),
    thresholdPercent: num(src.thresholdPercent, d.thresholdPercent, 1, 500),
    nodeRamGb: num(src.nodeRamGb, d.nodeRamGb, 4, 8192),
    hostReserveRamGb: num(src.hostReserveRamGb, d.hostReserveRamGb, 0, 512),
    firstWaveMonthlyQuotaPercent: num(
      src.firstWaveMonthlyQuotaPercent, d.firstWaveMonthlyQuotaPercent, 1, 100),
  };
}

export function getCommitmentGateConfig(): CommitmentGateConfig {
  return readCommitmentGateConfig().config;
}

/** Round12: a present-but-corrupt config row must not resurrect the
 *  proposed defaults as if decided (round11 corrupt-settings rule) —
 *  defaults are shown for display, but configCorrupt blocks the money
 *  gate until an admin re-saves the config. A missing row is the
 *  normal undecided/proposed state, not corruption. */
export function readCommitmentGateConfig(): { config: CommitmentGateConfig; configCorrupt: boolean } {
  let row: { value: string } | null;
  try {
    row = database().query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(COMMITMENT_GATE_CONFIG_KEY);
  } catch {
    return { config: { ...DEFAULT_COMMITMENT_GATE_CONFIG }, configCorrupt: true };
  }
  if (!row) return { config: { ...DEFAULT_COMMITMENT_GATE_CONFIG }, configCorrupt: false };
  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { config: { ...DEFAULT_COMMITMENT_GATE_CONFIG }, configCorrupt: true };
    }
    return { config: mergeCommitmentGateConfig(parsed), configCorrupt: false };
  } catch {
    return { config: { ...DEFAULT_COMMITMENT_GATE_CONFIG }, configCorrupt: true };
  }
}

/** Lưu cấu hình cổng cứng (chỉ quản trị tối cao, audit). Trước round12
 *  không có đường lưu nào ngoài sửa DB tay, nên thuế %/ngưỡng không
 *  bao giờ cấu hình được qua panel. Giá trị sai bị từ chối rõ ràng. */
export function saveCommitmentGateConfig(
  actorId: number,
  input: Partial<CommitmentGateConfig>,
): CommitmentGateConfig {
  if (!isFullAdmin(actorId)) {
    throw new PublishError('forbidden', 'Chỉ quản trị tối cao mới được sửa cấu hình cổng cam kết.');
  }
  const before = getCommitmentGateConfig();
  const cfg: CommitmentGateConfig = { ...before, ...input };
  const ranges: Array<[keyof CommitmentGateConfig, number, number]> = [
    ['monthlyUsd', 0, 100_000], ['setupUsd', 0, 100_000],
    ['usdVndRate', 1_000, 1_000_000], ['thresholdPercent', 1, 500],
    ['nodeRamGb', 4, 8192], ['hostReserveRamGb', 0, 512],
    ['firstWaveMonthlyQuotaPercent', 1, 100],
  ];
  for (const [key, min, max] of ranges) {
    const v = cfg[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
      throw new PublishError('invalid-config', `Giá trị ${key} không hợp lệ (${min}–${max}).`);
    }
  }
  if (cfg.monthlyUsd + cfg.setupUsd <= 0) {
    throw new PublishError('invalid-config', 'Giá thuê + phí cài đặt phải lớn hơn 0.');
  }
  if (cfg.taxPercent !== null
    && (!Number.isFinite(cfg.taxPercent) || cfg.taxPercent < 0 || cfg.taxPercent > 100)) {
    throw new PublishError('invalid-config', 'Thuế % không hợp lệ (0–100, hoặc để trống khi chưa biết).');
  }
  if (cfg.hostReserveRamGb >= cfg.nodeRamGb) {
    throw new PublishError('invalid-config', 'RAM dự phòng host phải nhỏ hơn tổng RAM node.');
  }
  cfg.targetLabel = String(cfg.targetLabel ?? '').trim().slice(0, 120) || before.targetLabel;
  database().query(
    `INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(COMMITMENT_GATE_CONFIG_KEY, JSON.stringify(cfg), Date.now());
  recordAdminAudit(actorId, 'Cập nhật cổng cam kết node đầu', 'quota', 'commitment_gate_config',
    `${cfg.targetLabel} · thuê US$${before.monthlyUsd}→${cfg.monthlyUsd} + setup US$${before.setupUsd}→${cfg.setupUsd} · ` +
    `tỷ giá ${before.usdVndRate}→${cfg.usdVndRate} · thuế ${before.taxPercent ?? 'chưa biết'}→${cfg.taxPercent ?? 'chưa biết'}% · ` +
    `ngưỡng ${before.thresholdPercent}→${cfg.thresholdPercent}% · node ${cfg.nodeRamGb}GB`);
  return cfg;
}

export interface HardGateState {
  config: CommitmentGateConfig;
  /**
   * Tiền ĐÃ THU thật cho dịch vụ (round12 định nghĩa chặt): hóa đơn
   * paid, chưa hoàn, trừ phần diff-credit đã trả lại ví; LOẠI nạp ví
   * (topup — tránh đếm trùng khi ví trả hóa đơn), hóa đơn DEMO, hóa
   * đơn admin tạo trực tiếp miễn phí (admin_direct — không tiền mặt),
   * và session_share không còn là tiền buổi thật (guest refund-hold /
   * extend hoàn ví / guest đã tính trong hóa đơn session lúc kích
   * hoạt — đếm cả hai là đếm trùng). Số dư ví hiện riêng ở
   * walletBalanceVnd (tham khảo). Interest/waitlist chưa trả không
   * bao giờ vào số này.
   */
  collectedVnd: number;
  collectedInvoiceCount: number;
  /** Số dư ví khách hiện tại (đã nạp chưa tiêu; có thể gồm tặng/hoàn) — tham khảo, không cộng cổng cứng. */
  walletBalanceVnd: number;
  /** Tiền mặt tháng đầu: (thuê + setup) × tỷ giá, cộng thuế nếu đã cấu hình. */
  firstMonthCashVnd: number;
  firstMonthExTaxVnd: number;
  taxIncluded: boolean;
  /** Số tiền đã thu cần đạt theo ngưỡng cấu hình. */
  thresholdVnd: number;
  /** % tiền mặt tháng đầu đã thu được. */
  percentOfFirstMonth: number;
  shortfallVnd: number;
  /** Chỉ phần tiền; còn cần stock orderable mới đủ điều kiện đặt node.
   *  Round12: false khi thuế chưa biết hoặc cấu hình hỏng, kể cả khi
   *  tiền đã thu chạm ngưỡng chưa thuế — đặt node theo số chưa thuế
   *  là thiếu đúng phần thuế lúc checkout. */
  moneyGateReached: boolean;
  /** Tiền đã chạm ngưỡng chưa thuế nhưng thuế % chưa cấu hình. */
  taxUnknownBlocksGate: boolean;
  /** Hàng cấu hình cổng trong DB hỏng/không đọc được. */
  configCorrupt: boolean;
  /** Trần slot đợt đầu theo RAM vật lý node đích. */
  sellableRamGb: number;
  firstWaveMonthlyRamCapGb: number;
  /** Ví dụ số slot gói tháng 4GB trong cap đợt đầu / trên toàn node. */
  firstWaveMonthlySlots4Gb: number;
  physicalSlots4Gb: number;
}

/** Toán cổng cứng thuần (test được không cần DB). */
export function computeHardGate(
  config: CommitmentGateConfig,
  collectedVnd: number,
  collectedInvoiceCount: number,
  walletBalanceVnd: number,
  configCorrupt = false,
): HardGateState {
  const exTax = Math.round((config.monthlyUsd + config.setupUsd) * config.usdVndRate);
  const taxIncluded = config.taxPercent !== null;
  const firstMonthCashVnd = taxIncluded
    ? Math.round(exTax * (1 + (config.taxPercent as number) / 100))
    : exTax;
  const thresholdVnd = Math.round((firstMonthCashVnd * config.thresholdPercent) / 100);
  const sellableRamGb = Math.max(0, config.nodeRamGb - config.hostReserveRamGb);
  const firstWaveMonthlyRamCapGb = round2(
    (sellableRamGb * config.firstWaveMonthlyQuotaPercent) / 100);
  return {
    config,
    collectedVnd: Math.round(collectedVnd),
    collectedInvoiceCount,
    walletBalanceVnd: Math.round(walletBalanceVnd),
    firstMonthCashVnd,
    firstMonthExTaxVnd: exTax,
    taxIncluded,
    thresholdVnd,
    percentOfFirstMonth: firstMonthCashVnd > 0
      ? round2((collectedVnd / firstMonthCashVnd) * 100)
      : 0,
    shortfallVnd: Math.max(0, thresholdVnd - Math.round(collectedVnd)),
    moneyGateReached: collectedVnd >= thresholdVnd && thresholdVnd > 0
      && taxIncluded && !configCorrupt,
    taxUnknownBlocksGate: collectedVnd >= thresholdVnd && thresholdVnd > 0 && !taxIncluded,
    configCorrupt,
    sellableRamGb: round2(sellableRamGb),
    firstWaveMonthlyRamCapGb,
    firstWaveMonthlySlots4Gb: Math.floor(firstWaveMonthlyRamCapGb / 4),
    physicalSlots4Gb: Math.floor(sellableRamGb / 4),
  };
}

export interface PrecommitGateState {
  nodeMonthlyCostVnd: number;
  gateLowVnd: number;
  gateHighVnd: number;
  /** Doanh thu tháng của service game/code còn hạn (đã cam kết thật). */
  soldMonthlyVnd: number;
  soldServiceCount: number;
  /** Tổng giá tháng các entry waitlist đang chờ/đã báo (nhu cầu chưa trả). */
  waitlistMonthlyVnd: number;
  waitlistEntryCount: number;
  waitlistAccountCount: number;
  committedMonthlyVnd: number;
  /** % chi phí node đã có cam kết (1 chữ số thập phân). */
  percentOfNodeCost: number;
  /** Còn thiếu bao nhiêu để chạm mốc dưới 60% (0 nếu đã đạt). */
  shortfallToGateLowVnd: number;
  gateReached: boolean;
  /**
   * Nhu cầu quan tâm trước mở bán (plan_interest), quy đổi tháng theo
   * giả định bảo thủ ở interestMonthlyEquivVnd. Đây KHÔNG phải tiền cam
   * kết: khách chưa trả, chưa giữ slot, rút bất cứ lúc nào. Chỉ để chủ
   * shop cân nhắc đặt node; không cộng vào committedMonthlyVnd.
   */
  interestMonthlyVnd: number;
  interestEntryCount: number;
  interestAccountCount: number;
  /**
   * Interest for games that are not sellable yet (consent-required /
   * unverified demand-only, plus any legacy held entries): shown for
   * demand visibility but EXCLUDED from interestMonthlyVnd and every
   * gate percentage — demand for a game Micahost cannot legally sell
   * must not justify ordering the first node.
   */
  interestExcludedMonthlyVnd: number;
  interestExcludedEntryCount: number;
  interestByPlan: Array<{
    productId: string;
    productName: string;
    billingType: InterestBillingType;
    count: number;
    monthlyVnd: number;
  }>;
  /** committed + interest (chỉ để tham khảo, nhãn rõ không phải cam kết). */
  committedPlusInterestMonthlyVnd: number;
  percentWithInterestOfNodeCost: number;
  shortfallWithInterestToGateLowVnd: number;
  /** Cổng cứng tiền đã thu vs tiền mặt tháng đầu (quyết định đặt node). */
  hardGate: HardGateState;
}

/**
 * Tổng nhu cầu đã cam kết so với cổng đặt node đầu tiên, cho admin đọc
 * một glance ở Admin → Xuất bản & quota. Chỉ đếm số thật trong DB:
 * service tháng còn hạn (cùng bộ lọc soldMonthlyRam: loại buổi chơi +
 * pay-by-play) cộng entry waitlist active theo giá tháng hiện tại của
 * gói; entry của khách đã có service cùng gói không đếm hai lần.
 */
export function precommitGateState(now = Date.now()): PrecommitGateState {
  const db = database();
  ensurePublishSchema(db);
  const hasSessions = tableExists(db, 'rental_sessions');
  const hasSleep = tableExists(db, 'service_sleep_settings');
  const sold = db.query<{ vnd: number | null; cnt: number }, [number]>(`
    SELECT COALESCE(SUM(o.monthly_price), 0) AS vnd, COUNT(*) AS cnt
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    ${hasSleep ? 'LEFT JOIN service_sleep_settings ss ON ss.service_id = s.id' : ''}
    WHERE s.panel_type IN ('game', 'code')
      AND s.status IN ('pending', 'provisioning', 'active', 'suspended')
      AND s.expires_at > ?
      ${hasSessions ? 'AND NOT EXISTS (SELECT 1 FROM rental_sessions rs WHERE rs.service_id = s.id)' : ''}
      ${hasSleep ? "AND COALESCE(ss.billing_type, 'monthly') != 'pay_by_play'" : ''}
      AND COALESCE(json_extract(cp.provision_config, '$.billingType'), '') <> 'pay_by_play'
  `).get(now);
  const waitlistRows = db.query<{
    account_id: number; monthly_price: number; panel_type: string;
    provision_config: string | null;
  }, [number, number]>(`
    SELECT w.account_id, cp.monthly_price, cp.panel_type, cp.provision_config
    FROM plan_waitlist w
    JOIN catalog_products cp ON cp.id = w.product_id
    JOIN accounts a ON a.id = w.account_id
    WHERE (w.status = 'waiting'
        OR (w.status = 'notified' AND (w.hold_until IS NULL OR w.hold_until > ?)))
      AND COALESCE(a.banned_at, 0) <= 0
      AND cp.monthly_price > 0
      AND NOT EXISTS (
        SELECT 1 FROM services s JOIN orders o ON o.id = s.order_id
        WHERE s.account_id = w.account_id AND o.product_id = w.product_id
          AND s.status IN ('pending', 'provisioning', 'active', 'suspended')
          AND s.expires_at > ?
          ${hasSessions ? 'AND NOT EXISTS (SELECT 1 FROM rental_sessions rs WHERE rs.service_id = s.id)' : ''}
      )
  `).all(now, now);
  // Bughunt24: legacy waitlist demand for a licensing-held game is the
  // same unsellable demand as demand-only interest — it must not count
  // as committed toward ordering the first node. It folds into the
  // excluded-demand readout below.
  let waitlistMonthlyVnd = 0;
  let waitlistEntryCount = 0;
  let waitlistExcludedMonthlyVnd = 0;
  let waitlistExcludedEntryCount = 0;
  const waitlistAccounts = new Set<number>();
  for (const row of waitlistRows) {
    if (row.panel_type === 'game'
      && !gspPolicyForEggId(eggIdFromProvisionConfig(row.provision_config)).sellable) {
      waitlistExcludedMonthlyVnd += row.monthly_price;
      waitlistExcludedEntryCount += 1;
      continue;
    }
    waitlistMonthlyVnd += row.monthly_price;
    waitlistEntryCount += 1;
    waitlistAccounts.add(row.account_id);
  }
  const soldMonthlyVnd = Math.round(sold?.vnd ?? 0);
  waitlistMonthlyVnd = Math.round(waitlistMonthlyVnd);
  const committedMonthlyVnd = soldMonthlyVnd + waitlistMonthlyVnd;
  // Interest: loại khách đã có service cùng gói hoặc đang waitlist cùng
  // gói (đã tính trong committed) để committed+interest không đếm trùng.
  const interestRows = db.query<InterestGateRow, [number, number]>(`
    SELECT i.account_id, i.product_id, i.product_name, i.billing_type,
           cp.panel_type, cp.ram, cp.monthly_price, cp.provision_config
    FROM plan_interest i
    JOIN catalog_products cp ON cp.id = i.product_id
    JOIN accounts a ON a.id = i.account_id
    WHERE i.status IN ('active', 'notified')
      AND COALESCE(a.banned_at, 0) <= 0
      AND NOT EXISTS (
        SELECT 1 FROM services s JOIN orders o ON o.id = s.order_id
        WHERE s.account_id = i.account_id AND o.product_id = i.product_id
          AND s.status IN ('pending', 'provisioning', 'active', 'suspended')
          AND s.expires_at > ?
          ${hasSessions ? 'AND NOT EXISTS (SELECT 1 FROM rental_sessions rs WHERE rs.service_id = s.id)' : ''}
      )
      AND NOT EXISTS (
        SELECT 1 FROM plan_waitlist w
        WHERE w.account_id = i.account_id AND w.product_id = i.product_id
          AND (w.status = 'waiting'
            OR (w.status = 'notified' AND (w.hold_until IS NULL OR w.hold_until > ?)))
      )
  `).all(now, now);
  let interestMonthlyVnd = 0;
  let interestExcludedMonthlyVnd = 0;
  let interestExcludedEntryCount = 0;
  const interestAccounts = new Set<number>();
  const byPlan = new Map<string, PrecommitGateState['interestByPlan'][number]>();
  for (const row of interestRows) {
    const equiv = interestMonthlyEquivVnd(row, row.billing_type);
    // GSP: demand-only/held interest never counts toward the gate.
    if (row.panel_type === 'game'
      && gspPolicyForEggId(eggIdFromProvisionConfig(row.provision_config)).interest !== 'normal') {
      interestExcludedMonthlyVnd += equiv;
      interestExcludedEntryCount += 1;
      continue;
    }
    interestMonthlyVnd += equiv;
    interestAccounts.add(row.account_id);
    const key = `${row.product_id}:${row.billing_type}`;
    const bucket = byPlan.get(key) ?? {
      productId: row.product_id, productName: row.product_name,
      billingType: row.billing_type, count: 0, monthlyVnd: 0,
    };
    bucket.count += 1;
    bucket.monthlyVnd += equiv;
    byPlan.set(key, bucket);
  }
  const committedPlusInterestMonthlyVnd = committedMonthlyVnd + interestMonthlyVnd;
  // Cổng cứng: chỉ tiền đã thu thật cho dịch vụ (round12). Cột
  // invoice_type/refunded_at/diff_credited_amount thêm bằng migration
  // nên kiểm tra tồn tại trước khi lọc (DB test tối thiểu có thể
  // thiếu). Loại: topup (đếm trùng khi ví trả hóa đơn), DEMO (tiền
  // giả), admin_direct (admin tạo miễn phí, không tiền mặt — báo cáo
  // tài chính đã loại từ trước, cổng cứng thì chưa), session_share
  // không còn là tiền buổi thật: payment refunded/wallet_credited
  // (escrow chờ hoàn khách / đã hoàn vào ví host — tiêu ví sau này
  // sẽ tính lại ở hóa đơn dịch vụ) và guest_share đã gộp trong hóa
  // đơn 'session' lúc kích hoạt (credited_at <= paid_at của hóa đơn
  // session; guest trả sau kích hoạt + QR gia hạn vẫn tính một lần
  // qua chính session_share). Trừ diff-credit đã trả lại ví.
  const invoiceCols = new Set(
    db.query<{ name: string }, []>('PRAGMA table_info(invoices)').all().map((c) => c.name));
  const hasOrders = tableExists(db, 'orders');
  const hasPayments = tableExists(db, 'payments');
  const hasSessionPayments = tableExists(db, 'rental_session_payments');
  const netAmount = invoiceCols.has('diff_credited_amount')
    ? 'MAX(i.amount - MAX(COALESCE(i.diff_credited_amount, 0), 0), 0)'
    : 'i.amount';
  const collected = tableExists(db, 'invoices')
    ? db.query<{ vnd: number | null; cnt: number }, []>(`
        SELECT COALESCE(SUM(${netAmount}), 0) AS vnd,
               COALESCE(SUM(CASE WHEN ${netAmount} > 0 THEN 1 ELSE 0 END), 0) AS cnt
        FROM invoices i
        ${hasOrders ? 'LEFT JOIN orders o ON o.id = i.order_id' : ''}
        WHERE i.status = 'paid' AND i.amount > 0
          ${invoiceCols.has('invoice_type') ? "AND COALESCE(i.invoice_type, 'service') <> 'topup'" : ''}
          ${invoiceCols.has('refunded_at') ? 'AND i.refunded_at IS NULL' : ''}
          ${hasOrders ? `AND COALESCE(o.product_id, '') NOT IN ('micahost-demo-vps', '__wallet_topup__')
            AND COALESCE(o.product_name, '') NOT LIKE 'DEMO %'
            AND COALESCE(o.panel_type, '') <> 'wallet'` : ''}
          ${hasPayments ? `AND NOT EXISTS (SELECT 1 FROM payments p
            WHERE p.invoice_id = i.id AND p.method = 'admin_direct'
              AND p.status = 'confirmed')` : ''}
          ${hasSessionPayments && hasSessions && invoiceCols.has('invoice_type') ? `AND NOT EXISTS (
            SELECT 1 FROM rental_session_payments rsp
            WHERE rsp.invoice_id = i.id
              AND COALESCE(i.invoice_type, 'service') = 'session_share'
              AND (rsp.status <> 'credited'
                OR (rsp.kind = 'guest_share' AND EXISTS (
                  SELECT 1 FROM rental_sessions rs
                  JOIN invoices si ON si.order_id = rs.order_id
                    AND COALESCE(si.invoice_type, 'service') = 'session'
                  WHERE rs.id = rsp.session_id
                    AND COALESCE(si.paid_at, 0) >= COALESCE(rsp.credited_at, 0)
                )))
          )` : ''}
      `).get()
    : null;
  const wallet = db.query<{ vnd: number | null }, []>(
    "SELECT COALESCE(SUM(balance), 0) AS vnd FROM accounts WHERE role = 'customer' AND balance > 0",
  ).get();
  const gateConfig = readCommitmentGateConfig();
  const hardGate = computeHardGate(
    gateConfig.config,
    collected?.vnd ?? 0,
    collected?.cnt ?? 0,
    wallet?.vnd ?? 0,
    gateConfig.configCorrupt,
  );
  const gateLowVnd = Math.round((FIRST_NODE_MONTHLY_COST_VND * FIRST_NODE_GATE_LOW_PERCENT) / 100);
  const gateHighVnd = Math.round((FIRST_NODE_MONTHLY_COST_VND * FIRST_NODE_GATE_HIGH_PERCENT) / 100);
  return {
    nodeMonthlyCostVnd: FIRST_NODE_MONTHLY_COST_VND,
    gateLowVnd,
    gateHighVnd,
    soldMonthlyVnd,
    soldServiceCount: sold?.cnt ?? 0,
    waitlistMonthlyVnd,
    waitlistEntryCount,
    waitlistAccountCount: waitlistAccounts.size,
    committedMonthlyVnd,
    percentOfNodeCost: round2((committedMonthlyVnd / FIRST_NODE_MONTHLY_COST_VND) * 100),
    shortfallToGateLowVnd: Math.max(0, gateLowVnd - committedMonthlyVnd),
    gateReached: committedMonthlyVnd >= gateLowVnd,
    interestMonthlyVnd,
    interestEntryCount: interestRows.length - interestExcludedEntryCount,
    interestExcludedMonthlyVnd: interestExcludedMonthlyVnd + Math.round(waitlistExcludedMonthlyVnd),
    interestExcludedEntryCount: interestExcludedEntryCount + waitlistExcludedEntryCount,
    interestAccountCount: interestAccounts.size,
    interestByPlan: [...byPlan.values()].sort((a, b) => b.monthlyVnd - a.monthlyVnd),
    committedPlusInterestMonthlyVnd,
    percentWithInterestOfNodeCost: round2(
      (committedPlusInterestMonthlyVnd / FIRST_NODE_MONTHLY_COST_VND) * 100),
    shortfallWithInterestToGateLowVnd: Math.max(0, gateLowVnd - committedPlusInterestMonthlyVnd),
    hardGate,
  };
}

/**
 * Gói RAM này còn bán được trong quota không. M3: chỉ trừ phần giữ chỗ
 * waitlist của chính khách cho ĐÚNG product đang mua, và không trừ quá
 * RAM của đơn — hold của gói khác không trợ giá cho đơn này.
 */
export function monthlySlotFits(
  ramGb: number,
  accountId?: number,
  now = Date.now(),
  productId?: string,
  opts: { snapshot?: boolean } = {},
): boolean {
  if (!Number.isFinite(ramGb) || ramGb <= 0) return false;
  const state = quotaState(now, opts);
  let ownReserved = 0;
  if (accountId && productId) {
    ownReserved = database().query<{ ram: number | null }, [number, string, number]>(
      `SELECT COALESCE(SUM(ram_gb), 0) AS ram FROM plan_waitlist
       WHERE account_id = ? AND product_id = ? AND status = 'notified' AND hold_until > ?`,
    ).get(accountId, productId, now)?.ram ?? 0;
  }
  ownReserved = Math.min(ownReserved, ramGb);
  return state.usedRamGb - ownReserved + ramGb <= state.quotaRamGb + 1e-9;
}

/**
 * Chặn tạo đơn tháng game khi quota đầy (gọi trong transaction createOrder).
 * Ném 'monthly quota full' để UI mời vào waitlist + gợi ý buổi/pay-by-play.
 */
export function assertMonthlyQuotaForOrder(input: {
  accountId: number;
  panelType: string;
  ram: string;
  productId?: string;
  provisionConfig?: { billingType?: string } | null;
}) {
  if (input.panelType !== 'game') return;
  if (input.provisionConfig?.billingType === 'pay_by_play') return;
  const ramGb = parseRamGb(input.ram);
  // L11: RAM không đọc được thì chặn (fail closed) thay vì bán không quota.
  if (ramGb === null) throw new Error('monthly quota full');
  if (!monthlySlotFits(ramGb, input.accountId, Date.now(), input.productId)) {
    throw new Error('monthly quota full');
  }
}

/**
 * H1/H2: kiểm tra quota tại thời điểm tiền về / cấp máy (delta RAM sắp
 * bán thêm). Trả false khi hết slot — caller cộng ví + waitlist.
 */
export function monthlyQuotaFitsDelta(input: {
  accountId: number;
  deltaRamGb: number;
  productId?: string;
  now?: number;
}): boolean {
  if (input.deltaRamGb <= 0) return true;
  return monthlySlotFits(input.deltaRamGb, input.accountId, input.now ?? Date.now(), input.productId);
}

/* ------------------------------------------------------------------ */
/* Danh sách ứng viên xuất bản                                          */
/* ------------------------------------------------------------------ */

export interface PublishCandidate {
  id: string;
  line: 'game' | 'code';
  /** Nhóm theo game/egg để duyệt hàng loạt. */
  group: string;
  name: string;
  cpu: string;
  ram: string;
  ramGb: number | null;
  disk: string;
  priceVnd: number | null;
  suggestedPriceVnd: number | null;
  enabled: boolean;
  isTemplate: boolean;
  locations: string[];
  warning: string | null;
  /** Chặn cứng xuất bản tháng (preset 32GB, giấy phép GSP...). */
  blockReason: string | null;
  /** GSP commercial-sale status of the egg (code plans: unreviewed). */
  gspStatus: GspStatus;
  /** VI GSP chip label for admin; null for code plans. */
  gspLabel: string | null;
  waitlistCount: number;
  interestCount: number;
  soldCount: number;
  /** Trạng thái pin Docker image của gói (digest/tag/floating + ngày resolve). */
  imagePin: ImagePinStatus | null;
  /** Bughunt27: enabled AND genuinely orderable (priced/free, located,
   *  pinned image, code egg, readable RAM, no block) — the admin
   *  "published" count/badge/filter must use this, not enabled=1. */
  orderable: boolean;
}

interface CandidateRow {
  id: string; panel_type: string; name: string; cpu: string; ram: string;
  disk: string; monthly_price: number | null; locations: string;
  enabled: number; is_template: number; provision_config: string | null;
  cpu_group?: string | null;
  network_spec?: string | null;
  use_case?: string | null;
}

export function publishBlockReason(ramGb: number | null, config = getPublishConfig()): string | null {
  if (ramGb === null) return 'Không đọc được RAM của gói — kiểm tra lại thông số trước khi xuất bản.';
  const maxRam = getPricingConfig().monthlyMaxRamGb;
  if (ramGb >= config.nodeRamGb) {
    return `Preset ${fmtGb(ramGb)} chiếm toàn bộ node ${fmtGb(config.nodeRamGb)}: không xuất bản gói tháng — chỉ bán theo buổi/pay-by-play có kiểm soát slot, hoặc chờ node lớn hơn.`;
  }
  if (ramGb > maxRam) {
    return `RAM ${fmtGb(ramGb)} vượt trần gói tháng ${fmtGb(maxRam)} trên node ${fmtGb(config.nodeRamGb)}: không xuất bản tháng, chỉ buổi/pay-by-play.`;
  }
  return null;
}

export function listPublishCandidates(): PublishCandidate[] {
  const db = database();
  ensurePublishSchema(db);
  const config = getPublishConfig();
  const pricing = getPricingConfig();
  const rows = db.query<CandidateRow, []>(`
    SELECT id, panel_type, name, cpu, ram, disk, monthly_price, locations,
           enabled, is_template, provision_config
    FROM catalog_products
    WHERE panel_type IN ('game', 'code')
      AND id NOT LIKE 'custom-%' AND name NOT LIKE 'DEMO %'
    ORDER BY CASE panel_type WHEN 'game' THEN 0 ELSE 1 END, name
  `).all();
  const waitlist = new Map(db.query<{ product_id: string; cnt: number }, []>(
    `SELECT product_id, COUNT(*) AS cnt FROM plan_waitlist
     WHERE status IN ('waiting', 'notified') GROUP BY product_id`,
  ).all().map((r) => [r.product_id, r.cnt]));
  const interest = new Map(db.query<{ product_id: string; cnt: number }, []>(
    `SELECT product_id, COUNT(*) AS cnt FROM plan_interest
     WHERE status IN ('active', 'notified') GROUP BY product_id`,
  ).all().map((r) => [r.product_id, r.cnt]));
  const sold = new Map(db.query<{ product_id: string; cnt: number }, [number]>(`
    SELECT o.product_id, COUNT(*) AS cnt FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE s.status IN ('pending', 'provisioning', 'active', 'suspended')
      AND s.expires_at > ?
    GROUP BY o.product_id
  `).all(Date.now()).map((r) => [r.product_id, r.cnt]));

  const candidates = rows.map((row) => {
    let prov: Record<string, unknown> = {};
    try { prov = JSON.parse(row.provision_config ?? '{}') ?? {}; } catch { prov = {}; }
    const eggId = String(prov.eggId ?? prov.codeEggId ?? '');
    const ramGb = parseRamGb(row.ram);
    const line = row.panel_type === 'code' ? 'code' as const : 'game' as const;
    let locations: string[] = [];
    try {
      const parsed = JSON.parse(row.locations);
      if (Array.isArray(parsed)) locations = parsed.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim());
    } catch { locations = []; }
    const gsp = line === 'game' ? gspPolicyForEggId(eggId) : null;
    const gspBlock = line === 'game' ? gspBlockReasonVi(eggId, row.name) : null;
    const ramBlock = line === 'game' ? publishBlockReason(ramGb, config) : null;
    const blockReason = [gspBlock, ramBlock].filter(Boolean).join(' ') || null;
    const imagePin = imagePinStatus(String(prov.dockerImage ?? prov.image ?? ''));
    return {
      id: row.id,
      line,
      group: eggId || row.id,
      name: row.name,
      cpu: row.cpu,
      ram: row.ram,
      ramGb,
      disk: row.disk,
      priceVnd: row.monthly_price,
      suggestedPriceVnd: line === 'game' && ramGb !== null
        ? suggestedMonthlyPriceVnd(ramGb, pricing, eggId || undefined)
        : row.monthly_price,
      enabled: row.enabled === 1,
      isTemplate: row.is_template === 1,
      locations,
      warning: [
        line === 'game' ? gspWarningVi(eggId) : null,
        // Bughunt24: relabelling a plan with a sellable eggId while
        // keeping another game's image/startup would defeat the
        // licensing registry — surface the mismatch to the admin
        // (warning only: a legitimately re-pinned digest also trips it).
        line === 'game' && eggId && gameEggById(eggId)
          && String(prov.dockerImage ?? prov.image ?? '')
          && !Object.values(gameEggById(eggId)!.dockerImages)
            .includes(String(prov.dockerImage ?? prov.image ?? ''))
          ? `Docker image của gói không khớp egg ${eggId} — kiểm tra gói không bị đổi nhãn egg trong khi vẫn chạy image game khác (giấy phép tính theo egg thật).`
          : null,
        line === 'game' && ramGb !== null
          ? monthlyPublishWarning(ramGb, pricing, config.nodeRamGb)
          : null,
      ].filter(Boolean).join(' ') || null,
      blockReason,
      gspStatus: gsp?.status ?? 'unreviewed',
      gspLabel: gsp ? gsp.labelVi : null,
      waitlistCount: waitlist.get(row.id) ?? 0,
      interestCount: interest.get(row.id) ?? 0,
      soldCount: sold.get(row.id) ?? 0,
      imagePin,
      orderable: !blockReason && ramGb !== null
        && imagePin !== null && imagePin.kind !== 'floating'
        && productSalesOpen({
          panel_type: row.panel_type, monthly_price: row.monthly_price,
          locations: row.locations, enabled: row.enabled,
          is_template: row.is_template, provision_config: row.provision_config,
        }),
    };
  });
  return candidates.sort((a, b) =>
    (a.line === b.line ? 0 : a.line === 'game' ? -1 : 1)
    || a.group.localeCompare(b.group)
    || (a.ramGb ?? 999) - (b.ramGb ?? 999)
    || a.name.localeCompare(b.name));
}

/* ------------------------------------------------------------------ */
/* Thao tác admin: giá inline, xuất bản/gỡ hàng loạt, cấu hình quota    */
/* ------------------------------------------------------------------ */

function assertPublishActor(actorId: number) {
  if (!hasStaffPermission(actorId, PUBLISH_PERMISSION_BIT)) {
    throw new PublishError('forbidden', 'Bạn không có quyền quản lý gói dịch vụ (xuất bản/quota).');
  }
}

function validPrice(price: unknown): price is number {
  return Number.isSafeInteger(price) && (price as number) >= 1_000 && (price as number) <= 100_000_000;
}

/**
 * M10: staff with only the publish bit may adjust prices, but a deep
 * discount (below half the suggested ladder price, or halving the current
 * price) is a money decision reserved for full admins.
 */
function assertPriceChangeAllowed(
  actorId: number,
  row: { name: string; panel_type: string; ram: string; monthly_price: number | null },
  price: number,
) {
  if (isFullAdmin(actorId)) return;
  const ramGb = parseRamGb(row.ram);
  // Code plans anchor on the approved tier ladder by RAM, not just the
  // current price — otherwise repeated halving walks the price to the
  // 1.000₫ minimum one "allowed" step at a time.
  const codeTierListVnd = ramGb === null ? null
    : ramGb <= 0.5 ? 9_000 : ramGb <= 1 ? 19_000 : ramGb <= 2 ? 39_000 : 69_000;
  const suggested = ramGb === null ? null
    : row.panel_type === 'game'
      ? suggestedMonthlyPriceVnd(ramGb, getPricingConfig())
      : row.panel_type === 'code' ? codeTierListVnd : null;
  const floor = Math.max(
    suggested ? Math.floor(suggested / 2) : 0,
    row.monthly_price ? Math.floor(row.monthly_price / 2) : 0,
  );
  if (floor > 0 && price < floor) {
    throw new PublishError(
      'price-floor',
      `${row.name}: giá ${price} ₫ thấp hơn sàn ${floor} ₫ (một nửa giá gợi ý/giá hiện tại). Giảm sâu cần quản trị tối cao.`,
    );
  }
}


/**
 * H1 (bughunt11): catalog editor saves must pass the same money guardrails
 * as bulk publish. `actorId=null` (no staff actor) is treated as NOT a full
 * admin, so deep discounts / quota overrides are refused. Quota is only
 * re-checked when the plan becomes visible or its RAM grows — renaming an
 * already-published plan while quota is full stays possible, but no edit
 * can newly publish, grow RAM, or cut price past the floor unchecked.
 */
export function assertCatalogSaveAllowed(
  actorId: number | null,
  input: {
    name: string; panelType: string; ram: string; price: number;
    previous: { monthly_price: number | null; ram: string; enabled: number } | null;
    overrideReason?: string;
    /** Egg gắn với gói game (provision_config.eggId) cho chặn giấy phép GSP. */
    eggId?: string | null;
  },
) {
  if (!validPrice(input.price)) {
    throw new PublishError('invalid-price', `${input.name}: giá mở bán phải từ 1.000–100.000.000 ₫/tháng.`);
  }
  const wasVisible = Boolean(input.previous?.enabled);
  const priceChanged = !input.previous || input.previous.monthly_price !== input.price;
  if (priceChanged || !wasVisible) {
    // assertPriceChangeAllowed needs a numeric actor; -1 is never full admin.
    assertPriceChangeAllowed(actorId ?? -1, {
      name: input.name, panel_type: input.panelType, ram: input.ram,
      monthly_price: input.previous?.monthly_price ?? null,
    }, input.price);
  }
  if (input.panelType !== 'game') return;
  // GSP licensing hold: no quota override or full-admin bypass. Saving a
  // draft (not visible) never reaches here, so admins can still prepare
  // or unpublish a held plan.
  const gspBlock = gspBlockReasonVi(input.eggId, input.name);
  if (gspBlock) throw new PublishError('license-blocked', gspBlock);
  const ramGb = parseRamGb(input.ram);
  const block = publishBlockReason(ramGb);
  if (block) throw new PublishError('blocked', `${input.name}: ${block}`);
  const prevRamGb = input.previous ? parseRamGb(input.previous.ram) : null;
  const ramGrew = prevRamGb === null || (ramGb !== null && ramGb > prevRamGb);
  if (wasVisible && !ramGrew) return;
  const quota = quotaState();
  const config = getPublishConfig();
  const reasons: string[] = [];
  if (quota.full) {
    reasons.push(`Quota tháng đã đầy: đã dùng ${fmtGb(quota.usedRamGb)} / ${fmtGb(quota.quotaRamGb)} (quota ${config.quotaPercent}% RAM bán được).`);
  } else if (ramGb !== null && ramGb > quota.remainingRamGb) {
    reasons.push(`${input.name} (${fmtGb(ramGb)}) lớn hơn quota tháng còn lại ${fmtGb(quota.remainingRamGb)} (đã dùng ${fmtGb(quota.usedRamGb)} / ${fmtGb(quota.quotaRamGb)}).`);
  }
  if (!reasons.length) return;
  const overrideReason = (input.overrideReason ?? '').trim();
  if (overrideReason.length < 8) {
    throw new PublishError('quota-override-required',
      'Vượt guardrail quota tháng: cần ghi lý do override (tối thiểu 8 ký tự) mới mở bán được.', reasons);
  }
  if (actorId === null || !isFullAdmin(actorId)) {
    throw new PublishError('forbidden', 'Chỉ quản trị tối cao mới được override guardrail quota tháng.', reasons);
  }
}

export interface BulkPublishItem { id: string; priceVnd?: number | null }

export interface BulkResult {
  published: string[];
  unpublished: string[];
  priceUpdated: string[];
  overrideUsed: boolean;
  quota: QuotaState;
}

/** Sửa giá inline cho một hoặc nhiều gói nháp/đã xuất bản (atomic + audit). */
export function bulkUpdatePrices(actorId: number, items: BulkPublishItem[]): BulkResult {
  assertPublishActor(actorId);
  const db = database();
  ensurePublishSchema(db);
  const seenIds = new Set<string>();
  const clean = items.filter((i) => {
    if (!i.id || i.priceVnd === undefined || i.priceVnd === null || seenIds.has(i.id)) return false;
    seenIds.add(i.id);
    return true;
  });
  if (!clean.length) throw new PublishError('empty', 'Chưa có giá nào để lưu.');
  if (clean.length > 200) throw new PublishError('too-many', 'Tối đa 200 gói mỗi lần.');
  const run = db.transaction(() => {
    const updated: string[] = [];
    for (const item of clean) {
      if (!validPrice(item.priceVnd)) {
        throw new PublishError('invalid-price', `Giá không hợp lệ cho gói ${item.id} (1.000–100.000.000 ₫).`);
      }
      const row = db.query<{ name: string; panel_type: string; ram: string; monthly_price: number | null }, [string]>(
        "SELECT name, panel_type, ram, monthly_price FROM catalog_products WHERE id = ? AND panel_type IN ('game', 'code')",
      ).get(item.id);
      if (!row) throw new PublishError('not-found', `Không tìm thấy gói ${item.id}.`);
      if (row.monthly_price === item.priceVnd) continue;
      assertPriceChangeAllowed(actorId, row, item.priceVnd);
      db.query('UPDATE catalog_products SET monthly_price = ?, updated_at = ? WHERE id = ?')
        .run(item.priceVnd, Date.now(), item.id);
      recordAdminAudit(actorId, 'Sửa giá gói (xuất bản)', 'product', item.id,
        `${row.name}: ${row.monthly_price ?? 'chưa có giá'} → ${item.priceVnd} ₫/tháng`);
      updated.push(item.id);
    }
    return updated;
  });
  const priceUpdated = run.immediate();
  return { published: [], unpublished: [], priceUpdated, overrideUsed: false, quota: quotaState() };
}

/**
 * Xuất bản hàng loạt (atomic): kiểm tra toàn bộ trước khi ghi — một gói
 * lỗi là không gói nào đổi trạng thái. `confirm` bắt buộc (hộp xác nhận UI).
 */
export function bulkPublish(actorId: number, items: BulkPublishItem[], options: {
  locations: string[];
  confirm: boolean;
  overrideReason?: string;
}): BulkResult {
  assertPublishActor(actorId);
  if (!options.confirm) {
    throw new PublishError('confirm-required', 'Cần xác nhận trước khi xuất bản hàng loạt.');
  }
  const locations = [...new Set(options.locations.map((l) => l.trim()).filter(Boolean))];
  if (!locations.length || locations.some((l) => l.length > 60)) {
    throw new PublishError('invalid-location', 'Chọn ít nhất một khu vực mở bán.');
  }
  const ids = [...new Set(items.map((i) => i.id).filter(Boolean))];
  if (!ids.length) throw new PublishError('empty', 'Chưa chọn gói nào để xuất bản.');
  if (ids.length > 200) throw new PublishError('too-many', 'Tối đa 200 gói mỗi lần xuất bản.');
  const priceById = new Map(items.map((i) => [i.id, i.priceVnd]));
  const db = database();
  ensurePublishSchema(db);
  const overrideReason = (options.overrideReason ?? '').trim().slice(0, 300);

  const run = db.transaction(() => {
    // L5: đọc quota/config trong transaction, không dùng bản chụp cũ.
    const config = getPublishConfig();
    const quota = quotaState();
    const errors: string[] = [];
    const quotaReasons: string[] = [];
    const plans: Array<{ id: string; name: string; line: string; ramGb: number | null; price: number; locations: string[] }> = [];
    for (const id of ids) {
      const row = db.query<CandidateRow, [string]>(
        'SELECT * FROM catalog_products WHERE id = ?',
      ).get(id);
      if (!row || !['game', 'code'].includes(row.panel_type)) {
        errors.push(`Không tìm thấy gói game/code: ${id}`);
        continue;
      }
      // Cổng pin image (như shop.saveCatalogProduct): gói mở bán không
      // được dùng tag trôi — runtime đổi dưới chân khách đã trả tiền.
      let provCfg: Record<string, unknown> = {};
      try { provCfg = JSON.parse(row.provision_config ?? '{}') ?? {}; } catch { provCfg = {}; }
      const image = String(provCfg.dockerImage ?? provCfg.image ?? '');
      // GSP licensing hold + pin gate are both reported (an admin fixing
      // one must not be surprised by the other); neither has an override.
      const productErrors: string[] = [];
      if (row.panel_type === 'game') {
        const gspBlock = gspBlockReasonVi(eggIdFromProvisionConfig(provCfg), row.name);
        if (gspBlock) productErrors.push(gspBlock);
      }
      // Bughunt27: publishing must not enable a plan createOrder /
      // provisioning then rejects — no image, code plan without a
      // code egg, or unreadable RAM (game RAM already blocks via
      // publishBlockReason; code RAM was unchecked).
      if (!image) {
        productErrors.push(`${row.name}: chưa có Docker image trong cấu hình cấp phát — gói xuất bản sẽ không cấp phát được. Sửa image của gói trước khi xuất bản.`);
      }
      if (row.panel_type === 'code' && !provCfg.codeEggId) {
        productErrors.push(`${row.name}: gói code/bot chưa gắn code egg — không cấp phát được. Gắn egg trước khi xuất bản.`);
      }
      if (parseRamGb(row.ram) === null) {
        productErrors.push(`${row.name}: không đọc được RAM của gói — kiểm tra lại thông số trước khi xuất bản.`);
      }
      // Bughunt50: same spec-truth gate as the catalog editor —
      // advertised cpu/ram/disk and any cpu_group model claim must
      // match provisioning (pinned node) before bulk publish.
      try {
        assertPlanSpecTruth({
          name: row.name, cpu: row.cpu, ram: row.ram, disk: row.disk,
          cpuGroup: row.cpu_group ?? '',
          infraNodeId: typeof provCfg.infraNodeId === 'string' ? provCfg.infraNodeId : null,
          panelType: row.panel_type,
          networkSpec: row.network_spec ?? '',
          useCase: row.use_case ?? '',
        });
      } catch (error) {
        productErrors.push(error instanceof Error ? error.message : `${row.name}: thông số gói chưa rõ.`);
      }
      if (image && !isPinnedDockerImage(image)) {
        productErrors.push(`${row.name}: Docker image "${image}" chưa pin digest/phiên bản cụ thể — chạy bun run images:pin -- --write rồi seed lại nháp, hoặc sửa image của gói trước khi xuất bản.`);
      }
      if (productErrors.length) {
        errors.push(...productErrors);
        continue;
      }
      const editedPrice = priceById.get(id);
      const price = editedPrice !== undefined && editedPrice !== null ? editedPrice : row.monthly_price;
      // Free tier code là gói 0 ₫ duy nhất được xuất bản (pool 5% node +
      // một gói/tài khoản chặn ở createOrder).
      const isFreeTier = row.panel_type === 'code' && provCfg.codeTier === 'free';
      if (!validPrice(price) && !(isFreeTier && price === 0)) {
        errors.push(`${row.name}: chưa có giá tháng hợp lệ (đặt giá trước khi xuất bản).`);
        continue;
      }
      if (editedPrice !== undefined && editedPrice !== null && editedPrice !== row.monthly_price) {
        try {
          assertPriceChangeAllowed(actorId, row, price);
        } catch (error) {
          errors.push(error instanceof Error ? error.message : `${row.name}: giá không được phép.`);
          continue;
        }
      }
      const ramGb = parseRamGb(row.ram);
      if (row.panel_type === 'game') {
        const block = publishBlockReason(ramGb, config);
        if (block) {
          errors.push(`${row.name}: ${block}`);
          continue;
        }
        if (ramGb !== null && ramGb > quota.remainingRamGb) {
          quotaReasons.push(
            `${row.name} (${fmtGb(ramGb)}) lớn hơn quota tháng còn lại ${fmtGb(quota.remainingRamGb)} ` +
            `(đã dùng ${fmtGb(quota.usedRamGb)} / ${fmtGb(quota.quotaRamGb)}, quota ${config.quotaPercent}% của ${fmtGb(quota.sellableRamGb)} RAM bán được).`,
          );
        }
      }
      let existing: string[] = [];
      try {
        const parsed = JSON.parse(row.locations);
        if (Array.isArray(parsed)) existing = parsed.filter((v) => typeof v === 'string');
      } catch { existing = []; }
      plans.push({
        id, name: row.name, line: row.panel_type, ramGb, price,
        locations: [...new Set([...existing, ...locations])],
      });
    }
    if (quota.full && plans.some((p) => p.line === 'game')) {
      quotaReasons.unshift(
        `Quota tháng đã đầy: đã bán ${fmtGb(quota.soldRamGb)} + giữ chỗ ${fmtGb(quota.reservedRamGb)} ` +
        `= ${fmtGb(quota.usedRamGb)} / ${fmtGb(quota.quotaRamGb)} (quota ${config.quotaPercent}% RAM bán được). ` +
        'Xuất bản thêm gói tháng lúc này chỉ tạo waitlist và nguy cơ bán lỗ.',
      );
    }
    if (errors.length) {
      throw new PublishError('blocked', 'Một số gói không xuất bản được — chưa gói nào bị thay đổi.', errors);
    }
    if (quotaReasons.length && overrideReason.length < 8) {
      throw new PublishError(
        'quota-override-required',
        'Vượt guardrail quota tháng: cần ghi lý do override (tối thiểu 8 ký tự) mới xuất bản được.',
        quotaReasons,
      );
    }
    // M10: override quota là quyết định tiền/node — chỉ quản trị tối cao.
    if (quotaReasons.length && !isFullAdmin(actorId)) {
      throw new PublishError(
        'forbidden',
        'Chỉ quản trị tối cao mới được override guardrail quota tháng.',
        quotaReasons,
      );
    }
    const now = Date.now();
    for (const plan of plans) {
      db.query(
        `UPDATE catalog_products
         SET enabled = 1, is_template = 0, monthly_price = ?, locations = ?, updated_at = ?
         WHERE id = ?`,
      ).run(plan.price, JSON.stringify(plan.locations), now, plan.id);
      recordAdminAudit(actorId, 'Xuất bản gói tháng', 'product', plan.id,
        `${plan.name} · ${plan.price} ₫/tháng · ${plan.locations.join(', ')}` +
        (quotaReasons.length ? ` · OVERRIDE quota: ${overrideReason}` : ''));
    }
    recordAdminAudit(actorId, 'Xuất bản hàng loạt', 'catalog', `${plans.length} gói`,
      `Quota trước khi xuất bản: dùng ${fmtGb(quota.usedRamGb)} / ${fmtGb(quota.quotaRamGb)} ` +
      `(node ${fmtGb(config.nodeRamGb)}, bán được ${fmtGb(quota.sellableRamGb)})` +
      (quotaReasons.length ? ` · OVERRIDE: ${overrideReason} · ${quotaReasons.join(' ')}` : ''));
    // L5: overrideUsed chỉ true khi thật sự có guardrail bị vượt.
    return { ids: plans.map((p) => p.id), overrideUsed: quotaReasons.length > 0 };
  });
  const outcome = run.immediate();
  return {
    published: outcome.ids,
    unpublished: [],
    priceUpdated: [],
    overrideUsed: outcome.overrideUsed,
    quota: quotaState(),
  };
}

/** Gỡ xuất bản hàng loạt (atomic + xác nhận + audit). Service đã bán không đổi. */
export function bulkUnpublish(actorId: number, idsInput: string[], options: { confirm: boolean }): BulkResult {
  assertPublishActor(actorId);
  if (!options.confirm) {
    throw new PublishError('confirm-required', 'Cần xác nhận trước khi gỡ xuất bản hàng loạt.');
  }
  const ids = [...new Set(idsInput.filter(Boolean))];
  if (!ids.length) throw new PublishError('empty', 'Chưa chọn gói nào để gỡ.');
  if (ids.length > 200) throw new PublishError('too-many', 'Tối đa 200 gói mỗi lần.');
  const db = database();
  ensurePublishSchema(db);
  const run = db.transaction(() => {
    const done: string[] = [];
    for (const id of ids) {
      const row = db.query<{ name: string; enabled: number }, [string]>(
        "SELECT name, enabled FROM catalog_products WHERE id = ? AND panel_type IN ('game', 'code')",
      ).get(id);
      if (!row) throw new PublishError('not-found', `Không tìm thấy gói ${id} — chưa gói nào bị thay đổi.`);
      if (row.enabled !== 1) continue;
      db.query('UPDATE catalog_products SET enabled = 0, updated_at = ? WHERE id = ?')
        .run(Date.now(), id);
      recordAdminAudit(actorId, 'Gỡ xuất bản gói', 'product', id,
        `${row.name} · khách đã mua không bị ảnh hưởng, khách mới vào waitlist/buổi/pay-by-play`);
      done.push(id);
    }
    if (done.length) {
      recordAdminAudit(actorId, 'Gỡ xuất bản hàng loạt', 'catalog', `${done.length} gói`, done.join(', '));
    }
    return done;
  });
  const unpublished = run.immediate();
  return { published: [], unpublished, priceUpdated: [], overrideUsed: false, quota: quotaState() };
}

/** Lưu cấu hình node/quota (audit). Nâng quota xong gọi notifyWaitlist riêng. */
export function savePublishConfig(actorId: number, input: Partial<PublishConfig>): PublishConfig {
  assertPublishActor(actorId);
  // M10: quota/node là đòn bẩy bán vượt node — chỉ quản trị tối cao.
  if (!isFullAdmin(actorId)) {
    throw new PublishError('forbidden', 'Chỉ quản trị tối cao mới được sửa cấu hình quota node.');
  }
  const before = getPublishConfig();
  // L5: giá trị sai bị từ chối rõ ràng, không âm thầm reset về mặc định.
  const ranges: Array<[keyof PublishConfig, number, number]> = [
    ['nodeRamGb', 4, 8192], ['hostReserveRamGb', 0, 512],
    ['quotaPercent', 1, 100], ['waitlistHoldHours', 1, 24 * 30],
    ['freePoolPercentOfNode', 0, 25],
  ];
  for (const [key, min, max] of ranges) {
    const v = input[key];
    if (v !== undefined && (!Number.isFinite(v) || (v as number) < min || (v as number) > max)) {
      throw new PublishError('invalid-config', `Giá trị ${key} không hợp lệ (${min}–${max}).`);
    }
  }
  if (input.waitlistNotifyMode !== undefined
    && !['auto', 'mock', 'off'].includes(input.waitlistNotifyMode)) {
    throw new PublishError('invalid-config', 'Chế độ báo waitlist không hợp lệ.');
  }
  const cfg = mergePublishConfig({ ...before, ...input });
  if (cfg.hostReserveRamGb >= cfg.nodeRamGb) {
    throw new PublishError('invalid-config', 'RAM dự phòng host phải nhỏ hơn tổng RAM node.');
  }
  database().query(
    `INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(PUBLISH_CONFIG_KEY, JSON.stringify(cfg), Date.now());
  recordAdminAudit(actorId, 'Cập nhật quota node', 'quota', 'publish_config',
    `Node ${before.nodeRamGb}→${cfg.nodeRamGb}GB · dự phòng ${before.hostReserveRamGb}→${cfg.hostReserveRamGb}GB · ` +
    `quota ${before.quotaPercent}→${cfg.quotaPercent}% · giữ slot waitlist ${cfg.waitlistHoldHours}h · báo tin: ${cfg.waitlistNotifyMode}`);
  return cfg;
}

/* ------------------------------------------------------------------ */
/* Waitlist                                                             */
/* ------------------------------------------------------------------ */

export interface WaitlistEntry {
  id: string;
  account_id: number;
  email?: string;
  product_id: string;
  product_name: string;
  ram_gb: number;
  status: 'waiting' | 'notified' | 'fulfilled' | 'cancelled' | 'expired';
  notify_channel: string;
  notified_at: number | null;
  hold_until: number | null;
  created_at: number;
  updated_at: number;
  position?: number;
}

function waitlistPosition(
  db: ReturnType<typeof database>,
  entry: { id: string; product_id: string; created_at: number },
): number {
  /* CI 2026-12-28 (run 52284188063): created_at is millisecond-granular,
     so two joins inside the same millisecond both counted zero entries
     ahead and both were told position 1. rowid is the insertion order
     and breaks the tie everywhere the queue is read (position, list,
     notify claim), keeping FIFO defined at any join speed. */
  const own = db.query<{ rowid: number }, [string]>(
    'SELECT rowid FROM plan_waitlist WHERE id = ?',
  ).get(entry.id);
  const ahead = own
    ? db.query<{ cnt: number }, [string, number, number, number]>(
      `SELECT COUNT(*) AS cnt FROM plan_waitlist
       WHERE product_id = ? AND status IN ('waiting', 'notified')
         AND (created_at < ? OR (created_at = ? AND rowid < ?))`,
    ).get(entry.product_id, entry.created_at, entry.created_at, own.rowid)?.cnt ?? 0
    : db.query<{ cnt: number }, [string, number]>(
      `SELECT COUNT(*) AS cnt FROM plan_waitlist
       WHERE product_id = ? AND status IN ('waiting', 'notified') AND created_at < ?`,
    ).get(entry.product_id, entry.created_at)?.cnt ?? 0;
  return ahead + 1;
}

/** L6: trần entry waitlist đang hoạt động mỗi tài khoản. */
export const WAITLIST_MAX_ACTIVE_PER_ACCOUNT = 3;

export function joinWaitlist(accountId: number, productId: string): WaitlistEntry {
  const db = database();
  ensurePublishSchema(db);
  const account = db.query<{ id: number; banned_at: number | null }, [number]>(
    'SELECT id, banned_at FROM accounts WHERE id = ?').get(accountId);
  if (!account || (account.banned_at !== null && account.banned_at > 0)) throw new PublishError('forbidden', 'Cần đăng nhập để vào danh sách chờ.');
  const product = db.query<CandidateRow, [string]>(
    `SELECT * FROM catalog_products WHERE id = ? AND panel_type = 'game'`,
  ).get(productId);
  if (!product) {
    throw new PublishError('not-found', 'Gói này chưa mở bán tháng nên chưa nhận danh sách chờ.');
  }
  let prov: Record<string, unknown> = {};
  try { prov = JSON.parse(product.provision_config ?? '{}') ?? {}; } catch { prov = {}; }
  if (prov.billingType === 'pay_by_play') {
    throw new PublishError('not-monthly', 'Gói pay-by-play không có quota tháng — bạn đặt được ngay.');
  }
  // GSP: a legacy/manually-enabled held plan must not collect a waitlist
  // slot hold for a game that cannot be sold.
  if (!gspPolicyForEggId(eggIdFromProvisionConfig(prov)).sellable) {
    throw new PublishError('license-blocked',
      'Game này chưa mở bán vì đang chờ xác nhận quyền bán từ nhà phát hành nên chưa nhận danh sách chờ.');
  }
  // Bughunt26: a legacy enabled template / location-less / image-less
  // row is rejected by createOrder, so it must not collect slot holds.
  if (!productSalesOpen(product)) {
    throw new PublishError('not-found', 'Gói này chưa mở bán tháng nên chưa nhận danh sách chờ.');
  }
  const ramGb = parseRamGb(product.ram);
  if (ramGb === null) throw new PublishError('invalid-plan', 'Gói chưa có thông số RAM hợp lệ.');
  const existing = db.query<WaitlistEntry, [number, string]>(
    `SELECT * FROM plan_waitlist WHERE account_id = ? AND product_id = ?
     AND status IN ('waiting', 'notified')`,
  ).get(accountId, productId);
  if (existing) return { ...existing, position: waitlistPosition(db, existing) };
  if (monthlySlotFits(ramGb, accountId, Date.now(), productId)) {
    throw new PublishError('slot-available', 'Quota tháng vẫn còn slot cho gói này — bạn đặt mua ngay được, không cần chờ.');
  }
  const now = Date.now();
  const id = randomUUID();
  // L6: cap + insert trong một transaction immediate; trùng do race thì
  // trả entry đã có thay vì ném lỗi SQLite thô.
  const run = db.transaction((): WaitlistEntry => {
    // L10 (bughunt13): recheck inside the transaction — a slot that freed
    // between the outer check and insert must not leave a waiting entry
    // that then gets a 48h hold for an available plan.
    if (monthlySlotFits(ramGb, accountId, Date.now(), productId)) {
      throw new PublishError('slot-available', 'Quota tháng vẫn còn slot cho gói này — bạn đặt mua ngay được, không cần chờ.');
    }
    const raced = db.query<WaitlistEntry, [number, string]>(
      `SELECT * FROM plan_waitlist WHERE account_id = ? AND product_id = ?
       AND status IN ('waiting', 'notified')`,
    ).get(accountId, productId);
    if (raced) return raced;
    const active = db.query<{ cnt: number }, [number]>(
      `SELECT COUNT(*) AS cnt FROM plan_waitlist
       WHERE account_id = ? AND status IN ('waiting', 'notified')`,
    ).get(accountId)?.cnt ?? 0;
    if (active >= WAITLIST_MAX_ACTIVE_PER_ACCOUNT) {
      throw new PublishError(
        'waitlist-cap',
        `Bạn đang chờ tối đa ${WAITLIST_MAX_ACTIVE_PER_ACCOUNT} gói. Hãy rời một hàng chờ trước khi vào hàng mới.`,
      );
    }
    db.query(
      `INSERT INTO plan_waitlist
         (id, account_id, product_id, product_name, ram_gb, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)`,
    ).run(id, accountId, productId, product.name, ramGb, now, now);
    return db.query<WaitlistEntry, [string]>('SELECT * FROM plan_waitlist WHERE id = ?').get(id)!;
  });
  let entry: WaitlistEntry;
  try {
    entry = run.immediate();
  } catch (error) {
    if (error instanceof PublishError) throw error;
    const raced = db.query<WaitlistEntry, [number, string]>(
      `SELECT * FROM plan_waitlist WHERE account_id = ? AND product_id = ?
       AND status IN ('waiting', 'notified')`,
    ).get(accountId, productId);
    if (!raced) throw error;
    entry = raced;
  }
  return { ...entry, position: waitlistPosition(db, entry) };
}

export function leaveWaitlist(accountId: number, productId: string): boolean {
  const db = database();
  ensurePublishSchema(db);
  return db.query(
    `UPDATE plan_waitlist SET status = 'cancelled', updated_at = ?
     WHERE account_id = ? AND product_id = ? AND status IN ('waiting', 'notified')`,
  ).run(Date.now(), accountId, productId).changes > 0;
}

/* Round9 N+1: position was two queries per listed entry (rowid
   lookup + COUNT of everyone ahead), so the 200-row admin queue ran
   ~400 queries each scanning the product queue. ROW_NUMBER over the
   same (created_at, rowid) FIFO order computes every position in
   the listing query itself; the window runs over the full queue
   before the outer filter/LIMIT, so positions stay global. */
const WAITLIST_POSITION_SQL = `ROW_NUMBER() OVER (
  PARTITION BY product_id ORDER BY created_at, rowid) AS position`;

export function myWaitlist(accountId: number): WaitlistEntry[] {
  const db = database();
  ensurePublishSchema(db);
  return db.query<WaitlistEntry & { _rowid: number }, [number]>(
    `SELECT * FROM (
       SELECT *, rowid AS _rowid, ${WAITLIST_POSITION_SQL}
       FROM plan_waitlist WHERE status IN ('waiting', 'notified')
     ) WHERE account_id = ? ORDER BY created_at, _rowid`,
  ).all(accountId).map(({ _rowid, ...e }) => e);
}

export function listWaitlistQueue(limit = 200): WaitlistEntry[] {
  const db = database();
  ensurePublishSchema(db);
  const safe = Math.max(1, Math.min(500, Math.trunc(limit) || 200));
  return db.query<WaitlistEntry & { _rowid: number }, [number]>(
    `SELECT * FROM (
       SELECT w.*, w.rowid AS _rowid, a.email,
         ROW_NUMBER() OVER (
           PARTITION BY w.product_id ORDER BY w.created_at, w.rowid) AS position
       FROM plan_waitlist w
       JOIN accounts a ON a.id = w.account_id
       WHERE w.status IN ('waiting', 'notified')
     ) ORDER BY created_at, _rowid LIMIT ?`,
  ).all(safe).map(({ _rowid, ...e }) => e);
}

/**
 * M5: chỉ đóng entry waitlist khi đơn đã THANH TOÁN/cấp máy (gọi trong
 * applyInvoicePaidTransition), không phải lúc tạo đơn chưa trả tiền.
 */
export function fulfillWaitlistForOrder(accountId: number, productId: string) {
  const db = database();
  ensurePublishSchema(db);
  db.query(
    `UPDATE plan_waitlist SET status = 'fulfilled', updated_at = ?
     WHERE account_id = ? AND product_id = ? AND status IN ('waiting', 'notified')`,
  ).run(Date.now(), accountId, productId);
}

/**
 * M5: đơn chưa thanh toán bị hủy/quá hạn — nếu hold của khách đã hết hạn
 * trong lúc chờ trả tiền, đưa entry về 'waiting' giữ nguyên created_at
 * (vị trí hàng) thay vì mất chỗ. Không làm gì nếu đang có entry active.
 */
export function restoreWaitlistAfterOrderCancel(accountId: number, productId: string) {
  const db = database();
  ensurePublishSchema(db);
  const active = db.query<{ id: string }, [number, string]>(
    `SELECT id FROM plan_waitlist WHERE account_id = ? AND product_id = ?
     AND status IN ('waiting', 'notified')`,
  ).get(accountId, productId);
  if (active) return;
  const expired = db.query<{ id: string }, [number, string]>(
    `SELECT id FROM plan_waitlist WHERE account_id = ? AND product_id = ?
     AND status = 'expired' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).get(accountId, productId);
  if (!expired) return;
  db.query(
    `UPDATE plan_waitlist
     SET status = 'waiting', notified_at = NULL, hold_until = NULL,
         notify_channel = '', updated_at = ?
     WHERE id = ? AND status = 'expired'`,
  ).run(Date.now(), expired.id);
}

/**
 * H1: tiền đã về nhưng quota đầy — đưa khách vào waitlist (nếu chưa có
 * entry active cho gói) để được báo khi có slot, tiền đã cộng ví.
 */
export function enqueueWaitlistForQuotaBlock(input: {
  accountId: number;
  productId: string;
  productName: string;
  ramGb: number;
  now?: number;
}): void {
  const db = database();
  ensurePublishSchema(db);
  const now = input.now ?? Date.now();
  const active = db.query<{ id: string }, [number, string]>(
    `SELECT id FROM plan_waitlist WHERE account_id = ? AND product_id = ?
     AND status IN ('waiting', 'notified')`,
  ).get(input.accountId, input.productId);
  if (active) return;
  try {
    db.query(
      `INSERT INTO plan_waitlist
         (id, account_id, product_id, product_name, ram_gb, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)`,
    ).run(randomUUID(), input.accountId, input.productId, input.productName, input.ramGb, now, now);
  } catch { /* race trùng entry active: đã có chỗ trong hàng */ }
}

export type WaitlistNotifier = (entry: WaitlistEntry) => Promise<boolean>;

/**
 * Hook khi có slot trống (service chấm dứt/hết hạn, nâng quota, admin bấm
 * kiểm tra): hết hạn giữ chỗ cũ, rồi báo theo thứ tự vào hàng cho những
 * gói vừa quota còn lại. Gói lớn chưa vừa thì bỏ qua lượt này (không chặn
 * gói nhỏ phía sau) nhưng vẫn giữ vị trí. Email thật khi SMTP sẵn sàng;
 * mode mock/off hoặc SMTP chưa cấu hình thì ghi nhận mock để admin thấy.
 */
export async function notifyWaitlistIfSlotFree(options: {
  productId?: string;
  notifier?: WaitlistNotifier;
  now?: number;
} = {}): Promise<WaitlistEntry[]> {
  const db = database();
  ensurePublishSchema(db);
  const now = options.now ?? Date.now();
  const config = getPublishConfig();
  if (config.waitlistNotifyMode === 'off' && !options.notifier) return [];
  // M4: mode mock thuần (admin chọn, không notifier thật) không giữ slot
  // của khách thật 48h cho một email không bao giờ gửi.
  if (config.waitlistNotifyMode === 'mock' && !options.notifier) return [];
  // Bughunt26: no container node = sales are not open; claiming a 48h
  // hold + "slot opened" mail then strands the customer at checkout.
  if (!hasEnabledInfraNode(db)) return [];

  // M4: claim trước trong transaction immediate (hết hạn hold cũ + kiểm
  // quota + UPDATE ... WHERE status='waiting' kiểm changes), email sau.
  // Hai lần chạy đồng thời không thể cùng báo vượt quota hay trùng entry.
  // Hunt65: a 'mock'/'pending' claim meant the email never left (SMTP
  // down, or the runner died between claim and send) — interest has
  // retried those since bughunt15/22, waitlist never did: the hold
  // shrank to 2h, expired, and the customer lost their queue place
  // with no email even after SMTP recovered. Retry while the hold is
  // still live, throttled 1h like interest; the slot is already
  // reserved in quota, so no quota re-check for the retry itself.
  const retryIds = new Set<string>();
  const retryBefore = now - 3_600_000;
  const claim = db.transaction((): WaitlistEntry[] => {
    db.query(
      `UPDATE plan_waitlist SET status = 'expired', updated_at = ?
       WHERE status = 'notified' AND hold_until IS NOT NULL AND hold_until <= ?`,
    ).run(now, now);
    const queueSql = `SELECT w.*, a.email, a.banned_at FROM plan_waitlist w JOIN accounts a ON a.id = w.account_id
       WHERE (w.status = 'waiting'
         OR (w.status = 'notified' AND w.notify_channel IN ('mock', 'pending')
             AND COALESCE(w.notified_at, 0) <= ? AND w.hold_until > ?))
       ${options.productId ? 'AND w.product_id = ?' : ''}
       ORDER BY w.created_at, w.rowid
       LIMIT 1000`;
    // Bounded scan: the whole waiting queue was materialized inside
    // this immediate (write-locked) transaction on every trigger,
    // even though at most 100 are claimed per run.
    const queue = options.productId
      ? db.query<WaitlistEntry & { banned_at: number | null }, [number, number, string]>(
          queueSql,
        ).all(retryBefore, now, options.productId)
      : db.query<WaitlistEntry & { banned_at: number | null }, [number, number]>(
          queueSql,
        ).all(retryBefore, now);
    const claimed: WaitlistEntry[] = [];
    // Quota once, then subtract claims in memory: quotaState() full-scans
    // services/waitlist, and per-entry calls inside this immediate
    // transaction held the SQLite write lock O(queue x services).
    const quota = quotaState(now);
    let claimedRamGb = 0;
    for (const entry of queue) {
      if (claimed.length >= 100) break; // batch cap; next trigger continues
      if (entry.banned_at !== null && entry.banned_at > 0) continue;
      const isRetry = entry.status === 'notified';
      if (!isRetry) {
        if (quota.usedRamGb + claimedRamGb + entry.ram_gb > quota.quotaRamGb + 1e-9) continue;
      }
      const product = db.query<CandidateRow, [string]>(
        'SELECT * FROM catalog_products WHERE id = ?',
      ).get(entry.product_id);
      // GSP + orderability: never hold a slot / notify for a plan
      // createOrder would reject (held game, template, no location…).
      if (!product || !productSalesOpen(product)) continue;
      const holdUntil = isRetry
        ? entry.hold_until
        : now + config.waitlistHoldHours * 3_600_000;
      const updated = isRetry
        ? db.query(
            `UPDATE plan_waitlist
             SET notify_channel = 'pending', notified_at = ?, updated_at = ?
             WHERE id = ? AND status = 'notified'
               AND notify_channel IN ('mock', 'pending')
               AND COALESCE(notified_at, 0) <= ? AND hold_until > ?`,
          ).run(now, now, entry.id, retryBefore, now)
        : db.query(
            `UPDATE plan_waitlist
             SET status = 'notified', notify_channel = 'pending', notified_at = ?, hold_until = ?, updated_at = ?
             WHERE id = ? AND status = 'waiting'`,
          ).run(now, holdUntil, now, entry.id);
      if (updated.changes !== 1) continue;
      if (!isRetry) claimedRamGb += entry.ram_gb;
      if (isRetry) retryIds.add(entry.id);
      const { banned_at: _bannedAt, ...waitlistEntry } = entry;
      claimed.push({
        ...waitlistEntry, status: 'notified', notify_channel: 'pending',
        notified_at: now, hold_until: holdUntil, updated_at: now,
      });
    }
    return claimed;
  });
  const claimed = claim.immediate();

  /* Bounded-concurrency dispatch: up to 100 claimed entries each
     awaited an SMTP send sequentially (15s socket timeout), so a
     dead SMTP server stalled the billing tick that called this
     for ~25 minutes. Entries are independent post-claim. */
  const notified: WaitlistEntry[] = new Array(claimed.length);
  let claimIndex = 0;
  await Promise.all(Array.from(
    { length: Math.min(4, claimed.length) },
    async () => {
      for (;;) {
        const index = claimIndex++;
        if (index >= claimed.length) return;
        const entry = claimed[index];
    let channel = 'mock';
    if (options.notifier) {
      channel = (await options.notifier(entry).catch(() => false)) ? 'email' : 'mock';
    } else if (config.waitlistNotifyMode === 'auto') {
      const sent = await emailCustomerBilingual(
        entry.account_id,
        `Đã có slot gói tháng ${entry.product_name}`,
        `A monthly-plan slot opened for ${entry.product_name}`,
        `Quota gói tháng đã có chỗ trống cho ${entry.product_name} (${entry.ram_gb}GB). ` +
        `Micahost giữ slot cho bạn ${config.waitlistHoldHours} giờ — đặt mua trong thời gian này để chắc chắn có máy. ` +
        'Nếu chưa cần, bạn vẫn chơi theo buổi hoặc pay-by-play như thường.',
        `The monthly-plan quota has a free slot for ${entry.product_name} (${entry.ram_gb}GB). ` +
        `Micahost holds the slot for you for ${config.waitlistHoldHours} hours - order within that window to secure your server. ` +
        'If you do not need it yet, session rental and pay-by-play still work as usual.',
        `/order/?type=game&plan=${encodeURIComponent(entry.product_id)}`,
      ).catch(() => false);
      // SMTP chưa sẵn sàng: kênh 'mock' ghi rõ chưa gửi email; khách vẫn
      // thấy banner "đã có slot" trong tài khoản nên hold vẫn có ý nghĩa.
      channel = sent ? 'email' : 'mock';
    }
    // L10 (bughunt13): email could not be sent (channel 'mock') — the
    // in-account banner still shows, but do not block the slot for the
    // full hold on a notice the customer may never see.
    // Hunt65: a retry that finally sends earns the full hold the
    // email promises (the mock-shortened 2h must not undercut it);
    // a retry that fails again keeps the existing hold — extending
    // it on every failed retry would block the slot forever while
    // SMTP stays down.
    const sentAt = Date.now();
    const finalHoldUntil = channel === 'mock'
      ? (retryIds.has(entry.id)
          ? entry.hold_until
          : Math.min(entry.hold_until ?? sentAt, sentAt + 2 * 3_600_000))
      // Full promised hold from when the email actually went out, not
      // from claim time (queue + SMTP latency ate into it).
      : Math.max(entry.hold_until ?? sentAt, sentAt + config.waitlistHoldHours * 3_600_000);
    db.query(
      `UPDATE plan_waitlist SET notify_channel = ?, hold_until = ?, updated_at = ?
       WHERE id = ? AND status = 'notified' AND notify_channel = 'pending'`,
    ).run(channel, finalHoldUntil, Date.now(), entry.id);
    const holdHours = Math.max(0, Math.round(((finalHoldUntil ?? now) - now) / 360_000) / 10);
    recordAdminAudit(null, 'Báo slot waitlist', 'waitlist', entry.product_id,
      `${entry.email ?? entry.account_id} · ${entry.product_name} (${entry.ram_gb}GB) · kênh ${channel} · giữ slot ${holdHours}h`);
    notified[index] = { ...entry, notify_channel: channel, hold_until: finalHoldUntil };
      }
    },
  ));
  return notified;
}

/* ------------------------------------------------------------------ */
/* Đăng ký quan tâm trước mở bán (pre-sale interest)                    */
/* ------------------------------------------------------------------ */

/**
 * Trước khi có node, waitlist không thu được nhu cầu (chỉ nhận khi gói
 * đã xuất bản + quota đầy). Interest là danh sách quan tâm tự do cho gói
 * nháp/đã xuất bản khi chưa mở bán thật: cần tài khoản, không thu tiền,
 * không giữ slot, rút bất cứ lúc nào, tối đa 3 gói/tài khoản. Admin đọc
 * nhu cầu quy đổi tháng ở cổng pre-commitment (tách riêng, không phải
 * tiền cam kết) để quyết định đặt node đầu. Khi node bật + gói xuất bản,
 * notifyInterestIfSalesOpen báo một lần (claim-first như waitlist) kèm
 * link đặt hàng thường — không tự trừ tiền.
 */
export type InterestBillingType = 'monthly' | 'session' | 'hourly';
export const INTEREST_MAX_ACTIVE_PER_ACCOUNT = 3;
/** Giả định quy đổi tháng (bảo thủ, ghi rõ ở admin/docs): buổi = 4 buổi
 *  3h/tháng; giờ chơi = 30 giờ thức/tháng (mức miễn phí đĩa). */
export const INTEREST_SESSIONS_PER_MONTH = 4;
export const INTEREST_HOURLY_HOURS_PER_MONTH = 30;

export interface InterestEntry {
  id: string;
  account_id: number;
  email?: string;
  product_id: string;
  product_name: string;
  panel_type: 'game' | 'code';
  billing_type: InterestBillingType;
  status: 'active' | 'notified' | 'withdrawn';
  notify_channel: string;
  notified_at: number | null;
  created_at: number;
  updated_at: number;
  /** Quy đổi tháng theo giá hiện tại (0 cho gói free). */
  monthlyEquivVnd: number;
  /** Gói đã xuất bản chưa (enabled=1; KHÔNG đủ để hứa "đã mở bán"). */
  productEnabled: boolean;
  /** Bughunt27: live "now on sale" truth — plan genuinely orderable
   *  (productSalesOpen) AND a container node is enabled right now.
   *  A notified entry whose node was disabled / plan broken after the
   *  notice must not keep promising an orderable plan. */
  salesOpen: boolean;
  /** GSP status of the plan's egg (code plans: unreviewed). */
  gspStatus: GspStatus;
  /** True when this interest is demand-only (game not sellable yet):
   *  excluded from the precommit gate, notified only once sellable. */
  demandOnly: boolean;
}

interface InterestGateRow {
  account_id: number;
  product_id: string;
  product_name: string;
  billing_type: InterestBillingType;
  panel_type: string;
  ram: string;
  monthly_price: number | null;
  provision_config: string | null;
}

function interestProvision(raw: string | null): Record<string, unknown> {
  try { return JSON.parse(raw ?? '{}') ?? {}; } catch { return {}; }
}

/**
 * Quy đổi một lượt quan tâm thành ₫/tháng theo giá HIỆN TẠI (như waitlist
 * tính theo giá tháng hiện tại): monthly = giá tháng của gói (nháp game
 * chưa đặt giá thì giá gợi ý theo RAM; free = 0); session = 4 × buổi 3h;
 * hourly = 30 × giá giờ thức. Không vượt giá tháng/trần cùng gói.
 */
export function interestMonthlyEquivVnd(
  product: { panel_type: string; ram: string; monthly_price: number | null; provision_config: string | null },
  billingType: InterestBillingType,
): number {
  const prov = interestProvision(product.provision_config);
  const ramGb = parseRamGb(product.ram);
  let monthly = product.monthly_price ?? 0;
  if (monthly <= 0 && product.panel_type === 'game' && ramGb !== null) {
    monthly = suggestedMonthlyPriceVnd(ramGb, getPricingConfig(),
      typeof prov.eggId === 'string' ? prov.eggId : undefined) ?? 0;
  }
  if (billingType === 'monthly' || product.panel_type !== 'game') return Math.max(0, monthly);
  if (ramGb === null) return 0;
  let equiv = 0;
  try {
    equiv = billingType === 'session'
      ? INTEREST_SESSIONS_PER_MONTH * session3hPriceVnd(ramGb, getPricingConfig(),
          typeof prov.session3hPriceVnd === 'number' ? prov.session3hPriceVnd : null)
      : INTEREST_HOURLY_HOURS_PER_MONTH * (typeof prov.hourlyPriceVnd === 'number' && prov.hourlyPriceVnd > 0
          ? prov.hourlyPriceVnd
          : payByPlayHourlyVnd(ramGb, getPricingConfig()));
  } catch { return 0; }
  return monthly > 0 ? Math.min(equiv, monthly) : equiv;
}

/** Đã có node container bật chưa — mốc "mở bán thật" cho interest/waitlist.
 *  Bughunt26: a proxmox-only node provisions VPS VMs, not game/code
 *  containers; counting it mailed "now on sale" for plans that could
 *  not provision and turned new interest away as already-open. */
export function hasEnabledInfraNode(db = database()): boolean {
  if (!tableExists(db, 'infra_nodes')) return false;
  return (db.query<{ cnt: number }, []>(
    "SELECT COUNT(*) AS cnt FROM infra_nodes WHERE enabled = 1 AND driver IN ('docker', 'mica-agent')",
  ).get()?.cnt ?? 0) > 0;
}

function parseProductLocations(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
        .map((v) => v.trim());
    }
  } catch { /* locations hỏng -> chưa mở bán */ }
  return [];
}

/**
 * Bughunt26: "sales open" for a plan means createOrder would accept it
 * (enabled, not a template, priced or free-tier code, has a location,
 * has a provision image / code egg, GSP-sellable for games). Interest
 * notify, the already-open refusal and waitlist holds all gate on
 * this; enabled=1 alone mailed dead order links for legacy rows.
 */
function productSalesOpen(row: {
  panel_type: string; monthly_price: number | null; locations: string;
  enabled: number; is_template: number; provision_config: string | null;
}): boolean {
  if (row.enabled !== 1 || row.is_template === 1) return false;
  if (!parseProductLocations(row.locations).length) return false;
  const prov = interestProvision(row.provision_config);
  const isFreeTier = row.panel_type === 'code' && prov.codeTier === 'free' && row.monthly_price === 0;
  if (!isFreeTier && !(row.monthly_price !== null && row.monthly_price > 0)) return false;
  if (!String(prov.dockerImage ?? prov.image ?? '').trim()) return false;
  if (row.panel_type === 'code') return Boolean(prov.codeEggId);
  if (row.panel_type === 'game') {
    return gspPolicyForEggId(eggIdFromProvisionConfig(prov)).sellable;
  }
  return false;
}

const interestRateLimiter = new RateLimiter();

function interestEntryView(
  row: Omit<InterestEntry, 'monthlyEquivVnd' | 'productEnabled' | 'salesOpen' | 'gspStatus' | 'demandOnly'> & {
    ram: string; monthly_price: number | null; provision_config: string | null; enabled: number;
    is_template?: number; locations?: string; banned_at?: number | null;
  },
  nodeOn: boolean = hasEnabledInfraNode(),
): InterestEntry {
  const {
    ram, monthly_price, provision_config, enabled,
    is_template: _isTemplate, locations: _locations, banned_at: _bannedAt, ...entry
  } = row;
  const gsp = entry.panel_type === 'game'
    ? gspPolicyForEggId(eggIdFromProvisionConfig(provision_config))
    : null;
  return {
    ...entry,
    gspStatus: gsp?.status ?? 'unreviewed',
    demandOnly: gsp ? gsp.interest !== 'normal' : false,
    monthlyEquivVnd: interestMonthlyEquivVnd(
      { panel_type: entry.panel_type, ram, monthly_price, provision_config }, entry.billing_type),
    productEnabled: enabled === 1,
    salesOpen: nodeOn && productSalesOpen({
      panel_type: entry.panel_type, monthly_price,
      locations: _locations ?? '[]', enabled,
      is_template: _isTemplate ?? 0, provision_config,
    }),
  };
}

const INTEREST_SELECT = `
  SELECT i.*, cp.ram, cp.monthly_price, cp.provision_config, cp.enabled,
         cp.is_template, cp.locations
  FROM plan_interest i JOIN catalog_products cp ON cp.id = i.product_id`;

/** Bughunt22: pay-by-play services have no monthly clock — expires_at
 *  in the past does not mean the owner stopped owning the plan. The
 *  owned check must treat converted/product-flagged pay-by-play as
 *  owned regardless of expires_at, or owners could re-register
 *  interest (and get a "now on sale" email) for a plan they run.
 *  Returns a JOIN + condition fragment; the condition takes one `?`
 *  (now). Sleep-settings table may not exist on a fresh DB. */
function ownedServiceSql(db: ReturnType<typeof database>): { join: string; live: string } {
  const sleepJoin = tableExists(db, 'service_sleep_settings')
    ? 'LEFT JOIN service_sleep_settings ss ON ss.service_id = s.id'
    : '';
  const sleepCond = sleepJoin ? " OR ss.billing_type = 'pay_by_play'" : '';
  // Bughunt26: a 3h session rental on the same plan is not monthly
  // ownership — it must not block monthly interest registration or
  // close the entry at notify time.
  const sessionCond = tableExists(db, 'rental_sessions')
    ? ' AND NOT EXISTS (SELECT 1 FROM rental_sessions rs WHERE rs.service_id = s.id)'
    : '';
  return {
    join: `${sleepJoin}
      LEFT JOIN catalog_products ocp ON ocp.id = o.product_id`,
    live: `((s.expires_at > ?${sleepCond}
      OR (json_valid(ocp.provision_config)
        AND json_extract(ocp.provision_config, '$.billingType') = 'pay_by_play'))${sessionCond})`,
  };
}

export function registerInterest(
  accountId: number,
  productId: string,
  billingType: InterestBillingType = 'monthly',
): InterestEntry {
  const db = database();
  ensurePublishSchema(db);
  const account = db.query<{ id: number; banned_at: number | null }, [number]>(
    'SELECT id, banned_at FROM accounts WHERE id = ?').get(accountId);
  if (!account || (account.banned_at !== null && account.banned_at > 0)) throw new PublishError('forbidden', 'Cần đăng nhập để đăng ký quan tâm.');
  if (!['monthly', 'session', 'hourly'].includes(billingType)) {
    throw new PublishError('invalid-billing', 'Cách trả không hợp lệ.');
  }
  const product = db.query<CandidateRow, [string]>(
    `SELECT * FROM catalog_products WHERE id = ? AND panel_type IN ('game', 'code')
     AND id NOT LIKE 'custom-%' AND name NOT LIKE 'DEMO %'`,
  ).get(productId);
  if (!product) throw new PublishError('not-found', 'Không tìm thấy gói này.');
  if (product.panel_type === 'code' && billingType !== 'monthly') {
    throw new PublishError('invalid-billing', 'Gói code/bot chỉ đăng ký quan tâm theo tháng.');
  }
  const prov = interestProvision(product.provision_config);
  // GSP interest policy: held games take no interest at all;
  // consent-required/unverified take demand-only interest (registered
  // here, excluded from the precommit gate, notified only once the
  // game is sellable and published — see docs/licensing.md).
  if (product.panel_type === 'game'
    && gspPolicyForEggId(eggIdFromProvisionConfig(prov)).interest === 'closed') {
    throw new PublishError('license-held',
      'Game này chưa mở bán và đang tạm giữ khỏi danh mục bán nên chưa nhận đăng ký quan tâm.');
  }
  const isFreeTier = product.panel_type === 'code' && prov.codeTier === 'free';
  const equiv = interestMonthlyEquivVnd(product, billingType);
  if (equiv <= 0 && !isFreeTier) {
    throw new PublishError('invalid-plan',
      billingType === 'monthly'
        ? 'Gói này không bán theo tháng (RAM vượt trần gói tháng) — đăng ký quan tâm theo buổi hoặc giờ chơi.'
        : 'Gói chưa có thông số/giá hợp lệ để đăng ký quan tâm.');
  }
  // Đã mở bán thật (node container bật + gói đặt hàng được): đặt hàng
  // luôn, không gom interest nữa — tránh thổi nhu cầu ảo sau khi đã
  // bán được. Bughunt24/26: a legacy-enabled licensing-held, template,
  // location-less or image-less plan is NOT open for sale even with a
  // node on — interest must still register instead of telling the
  // customer to order a plan createOrder rejects.
  if (productSalesOpen(product) && hasEnabledInfraNode(db)) {
    throw new PublishError('already-open', 'Gói này đã mở bán — bạn đặt hàng ngay được, không cần đăng ký quan tâm.');
  }
  const ownedSql = ownedServiceSql(db);
  const owned = db.query<{ cnt: number }, [number, string, number]>(`
    SELECT COUNT(*) AS cnt FROM services s JOIN orders o ON o.id = s.order_id
    ${ownedSql.join}
    WHERE s.account_id = ? AND o.product_id = ?
      AND s.status IN ('pending', 'provisioning', 'active', 'suspended')
      AND ${ownedSql.live}`).get(accountId, productId, Date.now())?.cnt ?? 0;
  if (owned > 0) {
    throw new PublishError('already-have', 'Bạn đang dùng gói này rồi.');
  }
  const existing = db.query<Parameters<typeof interestEntryView>[0], [number, string]>(
    `${INTEREST_SELECT} WHERE i.account_id = ? AND i.product_id = ?
     AND i.status IN ('active', 'notified')`,
  ).get(accountId, productId);
  if (existing && existing.billing_type === billingType) return interestEntryView(existing);
  // Chống spam đổi/đăng ký liên tục: 10 lượt/giờ/tài khoản (cap 3 gói
  // đang hoạt động vẫn là giới hạn chính).
  if (!interestRateLimiter.allow(`interest:${accountId}`, 10, 3_600_000)) {
    throw new PublishError('rate-limited', 'Bạn thao tác quá nhanh, thử lại sau ít phút.');
  }
  const now = Date.now();
  const run = db.transaction((): string => {
    const raced = db.query<{ id: string; billing_type: string }, [number, string]>(
      `SELECT id, billing_type FROM plan_interest
       WHERE account_id = ? AND product_id = ? AND status IN ('active', 'notified')`,
    ).get(accountId, productId);
    if (raced) {
      if (raced.billing_type !== billingType) {
        db.query('UPDATE plan_interest SET billing_type = ?, updated_at = ? WHERE id = ?')
          .run(billingType, now, raced.id);
      }
      return raced.id;
    }
    const active = db.query<{ cnt: number }, [number]>(
      `SELECT COUNT(*) AS cnt FROM plan_interest
       WHERE account_id = ? AND status IN ('active', 'notified')`,
    ).get(accountId)?.cnt ?? 0;
    if (active >= INTEREST_MAX_ACTIVE_PER_ACCOUNT) {
      throw new PublishError('interest-cap',
        `Bạn đang đăng ký quan tâm tối đa ${INTEREST_MAX_ACTIVE_PER_ACCOUNT} gói. Hãy rút một gói trước khi đăng ký gói mới.`);
    }
    const id = randomUUID();
    db.query(
      `INSERT INTO plan_interest
         (id, account_id, product_id, product_name, panel_type, billing_type, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    ).run(id, accountId, productId, product.name, product.panel_type, billingType, now, now);
    return id;
  });
  let id: string;
  try {
    id = run.immediate();
  } catch (error) {
    if (error instanceof PublishError) throw error;
    const raced = db.query<{ id: string }, [number, string]>(
      `SELECT id FROM plan_interest WHERE account_id = ? AND product_id = ?
       AND status IN ('active', 'notified')`,
    ).get(accountId, productId);
    if (!raced) throw error;
    id = raced.id;
  }
  const row = db.query<Parameters<typeof interestEntryView>[0], [string]>(
    `${INTEREST_SELECT} WHERE i.id = ?`,
  ).get(id)!;
  return interestEntryView(row);
}

export function withdrawInterest(accountId: number, productId: string): boolean {
  const db = database();
  ensurePublishSchema(db);
  return db.query(
    `UPDATE plan_interest SET status = 'withdrawn', updated_at = ?
     WHERE account_id = ? AND product_id = ? AND status IN ('active', 'notified')`,
  ).run(Date.now(), accountId, productId).changes > 0;
}

export function myInterests(accountId: number): InterestEntry[] {
  const db = database();
  ensurePublishSchema(db);
  const nodeOn = hasEnabledInfraNode(db);
  return db.query<Parameters<typeof interestEntryView>[0], [number]>(
    `${INTEREST_SELECT} WHERE i.account_id = ? AND i.status IN ('active', 'notified')
     ORDER BY i.created_at, i.rowid`,
  ).all(accountId).map((row) => interestEntryView(row, nodeOn));
}

/** Danh sách quan tâm cho admin (không public — tránh thổi nhu cầu). */
export function listInterestQueue(limit = 200): InterestEntry[] {
  const db = database();
  ensurePublishSchema(db);
  const safe = Math.max(1, Math.min(500, Math.trunc(limit) || 200));
  const nodeOn = hasEnabledInfraNode(db);
  return db.query<Parameters<typeof interestEntryView>[0] & { email: string }, [number]>(
    `SELECT i.*, a.email, cp.ram, cp.monthly_price, cp.provision_config, cp.enabled,
            cp.is_template, cp.locations
     FROM plan_interest i
     JOIN accounts a ON a.id = i.account_id
     JOIN catalog_products cp ON cp.id = i.product_id
     WHERE i.status IN ('active', 'notified')
     ORDER BY i.created_at, i.rowid LIMIT ?`,
  ).all(safe).map((row) => interestEntryView(row, nodeOn));
}

/**
 * M3 (bughunt15): a paid order closes the buyer's interest entry for
 * that plan (like fulfillWaitlistForOrder) — otherwise it stays
 * active/notified forever, eats one of the 3 interest slots, and can
 * still draw a "now on sale" email after the purchase.
 */
export function fulfillInterestForOrder(accountId: number, productId: string) {
  const db = database();
  ensurePublishSchema(db);
  db.query(
    `UPDATE plan_interest SET status = 'withdrawn', updated_at = ?
     WHERE account_id = ? AND product_id = ? AND status IN ('active', 'notified')`,
  ).run(Date.now(), accountId, productId);
}

export type InterestNotifier = (entry: InterestEntry) => Promise<boolean>;

/**
 * Mở bán thật (node bật + gói đã xuất bản): báo người đã đăng ký quan tâm
 * một lần duy nhất, claim-first trong transaction như waitlist nên chạy
 * lại/đồng thời không báo trùng. Email thật khi SMTP sẵn sàng; chưa có
 * SMTP thì kênh 'mock' ghi rõ, khách vẫn thấy thông báo trong tài khoản.
 * Chỉ gửi link đặt hàng thường — không tự trừ tiền, không giữ slot.
 */
export async function notifyInterestIfSalesOpen(options: {
  notifier?: InterestNotifier;
  now?: number;
} = {}): Promise<InterestEntry[]> {
  const db = database();
  ensurePublishSchema(db);
  const now = options.now ?? Date.now();
  const config = getPublishConfig();
  if (config.waitlistNotifyMode === 'off' && !options.notifier) return [];
  if (config.waitlistNotifyMode === 'mock' && !options.notifier) return [];
  if (!hasEnabledInfraNode(db)) return [];

  const ownedSql = ownedServiceSql(db);
  const claim = db.transaction((): InterestEntry[] => {
    // M3 (bughunt15): buyers who already own the plan are closed, not
    // notified — covers purchases that raced the notify trigger.
    // Bughunt22: pay-by-play owners count even past expires_at.
    db.query(
      `UPDATE plan_interest SET status = 'withdrawn', updated_at = ?
       WHERE status IN ('active', 'notified') AND EXISTS (
         SELECT 1 FROM services s JOIN orders o ON o.id = s.order_id
         ${ownedSql.join}
         WHERE s.account_id = plan_interest.account_id
           AND o.product_id = plan_interest.product_id
           AND s.status IN ('pending', 'provisioning', 'active', 'suspended')
           AND ${ownedSql.live})`,
    ).run(now, now);
    // M3 (bughunt15): a 'mock' claim means the email never left (SMTP
    // down at launch). Retry those on a later trigger (throttled 1h so
    // a flaky transport cannot spam); a real 'email' delivery is final.
    // Bughunt22: a 'pending' claim older than 1h means the runner died
    // between claim and send — it was stuck forever (never emailed,
    // never retried). Retry it the same way; at-least-once after 1h
    // beats silently never notifying.
    const queue = db.query<Parameters<typeof interestEntryView>[0] & { email: string }, [number]>(
      `SELECT i.*, a.email, a.banned_at, cp.ram, cp.monthly_price, cp.provision_config,
              cp.enabled, cp.is_template, cp.locations
       FROM plan_interest i
       JOIN accounts a ON a.id = i.account_id
       JOIN catalog_products cp ON cp.id = i.product_id
       WHERE cp.enabled = 1 AND (
         i.status = 'active'
         OR (i.status = 'notified' AND i.notify_channel IN ('mock', 'pending')
             AND COALESCE(i.notified_at, 0) <= ?))
       ORDER BY i.created_at, i.rowid
       LIMIT 1000`,
    ).all(now - 3_600_000);
    const claimed: InterestEntry[] = [];
    for (const row of queue) {
      if (claimed.length >= 100) break; // batch cap; next trigger continues
      if ((row.banned_at ?? 0) > 0) continue;
      // GSP + orderability (bughunt26): demand-only/held, template,
      // location-less or image-less plans are never notified "now on
      // sale" while createOrder would reject them. The entry stays
      // active and notifies once the plan is genuinely orderable.
      if (!productSalesOpen({
        panel_type: row.panel_type, monthly_price: row.monthly_price,
        locations: row.locations ?? '[]', enabled: row.enabled,
        is_template: row.is_template ?? 0, provision_config: row.provision_config,
      })) continue;
      const updated = db.query(
        `UPDATE plan_interest
         SET status = 'notified', notify_channel = 'pending', notified_at = ?, updated_at = ?
         WHERE id = ? AND (status = 'active'
           OR (status = 'notified' AND notify_channel IN ('mock', 'pending')
             AND COALESCE(notified_at, 0) <= ?))`,
      ).run(now, now, row.id, now - 3_600_000);
      if (updated.changes !== 1) continue;
      claimed.push(interestEntryView({
        ...row, status: 'notified', notify_channel: 'pending', notified_at: now, updated_at: now,
      }));
    }
    return claimed;
  });
  const claimed = claim.immediate();

  const notified: InterestEntry[] = new Array(claimed.length);
  let claimIndex = 0;
  await Promise.all(Array.from(
    { length: Math.min(4, claimed.length) },
    async () => {
      for (;;) {
        const index = claimIndex++;
        if (index >= claimed.length) return;
        const entry = claimed[index];
    const orderPath = `/order/?type=${entry.panel_type}&plan=${encodeURIComponent(entry.product_id)}`;
    let channel = 'mock';
    if (options.notifier) {
      channel = (await options.notifier(entry).catch(() => false)) ? 'email' : 'mock';
    } else if (config.waitlistNotifyMode === 'auto') {
      const sent = await emailCustomerBilingual(
        entry.account_id,
        `Đã mở bán ${entry.product_name}`,
        `${entry.product_name} is now on sale`,
        `Gói ${entry.product_name} mà bạn đăng ký quan tâm đã mở bán. ` +
        'Đăng ký quan tâm chưa thu tiền và không giữ slot — bạn đặt hàng khi sẵn sàng, ' +
        'giá và điều kiện hiện rõ ở trang đặt trước khi thanh toán.',
        `The ${entry.product_name} plan you registered interest in is now on sale. ` +
        'Registering interest charged nothing and held no slot - order when you are ready; ' +
        'price and terms are shown on the order page before payment.',
        orderPath,
      ).catch(() => false);
      channel = sent ? 'email' : 'mock';
    }
    db.query(
      `UPDATE plan_interest SET notify_channel = ?, updated_at = ?
       WHERE id = ? AND status = 'notified' AND notify_channel = 'pending'`,
    ).run(channel, Date.now(), entry.id);
    recordAdminAudit(null, 'Báo mở bán (quan tâm)', 'interest', entry.product_id,
      `${entry.email ?? entry.account_id} · ${entry.product_name} · ${entry.billing_type} · kênh ${channel}`);
    notified[index] = { ...entry, notify_channel: channel };
      }
    },
  ));
  return notified;
}
