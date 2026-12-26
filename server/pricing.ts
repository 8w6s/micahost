import { database, isFullAdmin } from './accounts';

/**
 * Định giá mặc định theo nghiên cứu thị trường VN + margin node OVH
 * (micahost-review/pricing-2026-12-26.md, chốt 2026-12-26).
 *
 * Kinh tế cốt lõi: node Rise-Game-1 32GB ~2.067tr ₫/tháng, RAM bán được
 * 28GB -> chi phí 73,8k/GB-tháng khi đầy 100%, trong khi thị trường VN bán
 * gói tháng 7,5–28k/GB. Gói tháng 24/7 vì thế là dòng phụ giá premium +
 * giới hạn quota; session (buổi + chia tiền) là dòng gánh node; pay-by-play
 * giữ chân/lấp giờ thấp điểm; code là filler lấp RAM lúc game ngủ.
 *
 * Mọi số ở đây là MẶC ĐỊNH admin sửa được (shop_settings key
 * `pricing_config_v1`, form ở Admin > Mã giảm giá & giá). Tiền: số nguyên
 * VND. Override theo từng sản phẩm (provision_config) luôn thắng mặc định.
 */

export interface PricingConfig {
  /** Giá buổi 3h theo RAM (sàn 20k cho tier nhỏ nhất). */
  session3hVnd: { le4Gb: number; gb6To8: number; gb12: number; gb16: number };
  /** Buổi 5h = hệ số này × buổi 3h (làm tròn lên nghìn). */
  session5hFactor: number;
  /** Gia hạn +1h trong buổi theo RAM — KHÔNG chạm sàn buổi 20k. */
  sessionExtendHourlyVnd: { le4Gb: number; gb6To8: number; gb12: number; gb16: number };
  /** Chiết khấu gói buổi (bps): 5/10/20 buổi. */
  bundleDiscountBps: { sessions5: number; sessions10: number; sessions20: number };
  /** Pay-by-play: ₫/GB-giờ thức (4GB = 800 ₫/giờ). */
  payByPlayPerGbHourVnd: number;
  /** Phí giữ đĩa/world khi ngủ: nền + theo GB (4GB = 5.000 ₫/tháng). */
  diskFeeBaseMonthlyVnd: number;
  diskFeePerGbMonthlyVnd: number;
  /** Miễn phí đĩa nếu tháng (30 ngày lăn) thức >= số giờ này. */
  diskWaiverAwakeHoursMonthly: number;
  /** Thang giá tháng premium gợi ý theo RAM GB (draft, admin duyệt). */
  monthlyLadderVnd: Record<string, number>;
  /** Phụ phí disk CS2 (100GB+/server) cộng vào giá tháng. */
  cs2DiskSurchargeMonthlyVnd: number;
  /** RAM tối đa còn bán gói tháng trên node 32GB; trên mức này không xuất bản tháng. */
  monthlyMaxRamGb: number;
  /** Quota RAM gói tháng tối đa theo % RAM node (hết slot -> waitlist). */
  monthlyQuotaPercentOfNode: number;
  /** Nạp ví VietQR từ mức này được tặng thêm % số dư. */
  topupBonusMinVnd: number;
  topupBonusBps: number;
  /** Thẻ cào (khi mở): ghi nhận % mệnh giá vào ví (chiết khấu cổng ~18%). */
  cardTopupCreditBps: number;
  /** Mốc nạp ví gợi ý trong UI chia tiền (một QR thay vì nhiều QR nhỏ). */
  splitBillTopupPushVnd: number;
  promo: {
    firstSessionEnabled: boolean;
    /** Buổi đầu (<=4GB, 3h) giá này, một lần/tài khoản. */
    firstSessionVnd: number;
    /** Mã tháng đầu gói game -% (coupon THANGDAU25, một lần/tài khoản). */
    firstMonthDiscountPercent: number;
    /** Code Mini tháng đầu (coupon CODEMINI9K -> còn giá này) / trial. */
    codeMiniFirstMonthVnd: number;
    codeMiniTrialDays: number;
    /** Hoàn tiền đơn đầu trong số giờ này về ví. */
    refundWindowHours: number;
  };
}

export const DEFAULT_PRICING_CONFIG: PricingConfig = {
  session3hVnd: { le4Gb: 20_000, gb6To8: 25_000, gb12: 35_000, gb16: 45_000 },
  session5hFactor: 1.5,
  sessionExtendHourlyVnd: { le4Gb: 5_000, gb6To8: 7_000, gb12: 10_000, gb16: 13_000 },
  bundleDiscountBps: { sessions5: 500, sessions10: 1_000, sessions20: 1_500 },
  payByPlayPerGbHourVnd: 200,
  diskFeeBaseMonthlyVnd: 1_000,
  diskFeePerGbMonthlyVnd: 1_000,
  diskWaiverAwakeHoursMonthly: 30,
  monthlyLadderVnd: {
    '2': 79_000, '3': 115_000, '4': 149_000, '6': 219_000,
    '8': 289_000, '10': 359_000, '12': 429_000, '16': 569_000,
  },
  cs2DiskSurchargeMonthlyVnd: 50_000,
  monthlyMaxRamGb: 16,
  monthlyQuotaPercentOfNode: 30,
  topupBonusMinVnd: 100_000,
  topupBonusBps: 200,
  cardTopupCreditBps: 8_200,
  splitBillTopupPushVnd: 50_000,
  promo: {
    firstSessionEnabled: true,
    firstSessionVnd: 9_000,
    firstMonthDiscountPercent: 25,
    codeMiniFirstMonthVnd: 9_000,
    codeMiniTrialDays: 7,
    refundWindowHours: 72,
  },
};

export const PRICING_CONFIG_KEY = 'pricing_config_v1';

/** Mã coupon promo seed sẵn (admin bật/tắt trong trang mã giảm giá). */
export const PROMO_COUPON_FIRST_MONTH = 'THANGDAU25';
export const PROMO_COUPON_CODE_MINI = 'CODEMINI9K';
export const PROMO_COUPON_CODES = [PROMO_COUPON_FIRST_MONTH, PROMO_COUPON_CODE_MINI] as const;

const posInt = (value: unknown, fallback: number, max = 100_000_000) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= max ? n : fallback;
};
const nonNegInt = (value: unknown, fallback: number, max = 100_000_000) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 && n <= max ? n : fallback;
};

/** Gộp config admin lưu (JSON từng phần) lên mặc định, validate từng số. */
export function mergePricingConfig(raw: unknown): PricingConfig {
  const d = DEFAULT_PRICING_CONFIG;
  if (!raw || typeof raw !== 'object') return structuredClone(d);
  const src = raw as Record<string, any>;
  const tier = (v: any, fb: PricingConfig['session3hVnd']) => {
    const le4Gb = posInt(v?.le4Gb, fb.le4Gb);
    const gb6To8 = Math.max(le4Gb, posInt(v?.gb6To8, fb.gb6To8));
    const gb12 = Math.max(gb6To8, posInt(v?.gb12, fb.gb12));
    const gb16 = Math.max(gb12, posInt(v?.gb16, fb.gb16));
    return { le4Gb, gb6To8, gb12, gb16 };
  };
  const ladder: Record<string, number> = { ...d.monthlyLadderVnd };
  if (src.monthlyLadderVnd && typeof src.monthlyLadderVnd === 'object') {
    for (const [gb, price] of Object.entries(src.monthlyLadderVnd)) {
      // L11: bậc mới với giá hỏng bị bỏ qua, không tạo entry undefined/NaN.
      if (/^\d{1,3}$/.test(gb) && Number(gb) >= 1 && Number(gb) <= 128) {
        const valid = posInt(price, 0);
        if (valid > 0) ladder[gb] = valid;
      }
    }
  }
  // L11: thang giá tháng không giảm khi RAM tăng (16GB không rẻ hơn 4GB).
  {
    let floor = 0;
    for (const gb of Object.keys(ladder).map(Number).sort((a, b) => a - b)) {
      floor = Math.max(floor, ladder[String(gb)]);
      ladder[String(gb)] = floor;
    }
  }
  const factor = Number(src.session5hFactor);
  return {
    session3hVnd: tier(src.session3hVnd, d.session3hVnd),
    session5hFactor: Number.isFinite(factor) && factor >= 1 && factor <= 3 ? factor : d.session5hFactor,
    sessionExtendHourlyVnd: tier(src.sessionExtendHourlyVnd, d.sessionExtendHourlyVnd),
    bundleDiscountBps: {
      sessions5: nonNegInt(src.bundleDiscountBps?.sessions5, d.bundleDiscountBps.sessions5, 9_000),
      sessions10: nonNegInt(src.bundleDiscountBps?.sessions10, d.bundleDiscountBps.sessions10, 9_000),
      sessions20: nonNegInt(src.bundleDiscountBps?.sessions20, d.bundleDiscountBps.sessions20, 9_000),
    },
    payByPlayPerGbHourVnd: posInt(src.payByPlayPerGbHourVnd, d.payByPlayPerGbHourVnd, 100_000),
    diskFeeBaseMonthlyVnd: nonNegInt(src.diskFeeBaseMonthlyVnd, d.diskFeeBaseMonthlyVnd),
    diskFeePerGbMonthlyVnd: nonNegInt(src.diskFeePerGbMonthlyVnd, d.diskFeePerGbMonthlyVnd),
    diskWaiverAwakeHoursMonthly: nonNegInt(
      src.diskWaiverAwakeHoursMonthly, d.diskWaiverAwakeHoursMonthly, 744),
    monthlyLadderVnd: ladder,
    cs2DiskSurchargeMonthlyVnd: nonNegInt(src.cs2DiskSurchargeMonthlyVnd, d.cs2DiskSurchargeMonthlyVnd),
    monthlyMaxRamGb: posInt(src.monthlyMaxRamGb, d.monthlyMaxRamGb, 128),
    monthlyQuotaPercentOfNode: posInt(src.monthlyQuotaPercentOfNode, d.monthlyQuotaPercentOfNode, 100),
    topupBonusMinVnd: Math.max(1_000, posInt(src.topupBonusMinVnd, d.topupBonusMinVnd)),
    // M10: trần bonus nạp ví 10% (trước 50% — staff/compromised account
    // không thể mint số dư qua nạp hộ). Giá trị cũ cao hơn bị kẹp xuống.
    topupBonusBps: Math.min(1_000, nonNegInt(src.topupBonusBps, d.topupBonusBps, 5_000)),
    cardTopupCreditBps: posInt(src.cardTopupCreditBps, d.cardTopupCreditBps, 10_000),
    splitBillTopupPushVnd: nonNegInt(src.splitBillTopupPushVnd, d.splitBillTopupPushVnd),
    promo: {
      firstSessionEnabled: src.promo?.firstSessionEnabled !== false,
      firstSessionVnd: posInt(src.promo?.firstSessionVnd, d.promo.firstSessionVnd),
      firstMonthDiscountPercent: posInt(
        src.promo?.firstMonthDiscountPercent, d.promo.firstMonthDiscountPercent, 90),
      codeMiniFirstMonthVnd: posInt(src.promo?.codeMiniFirstMonthVnd, d.promo.codeMiniFirstMonthVnd),
      codeMiniTrialDays: nonNegInt(src.promo?.codeMiniTrialDays, d.promo.codeMiniTrialDays, 90),
      refundWindowHours: posInt(src.promo?.refundWindowHours, d.promo.refundWindowHours, 24 * 30),
    },
  };
}

export function getPricingConfig(): PricingConfig {
  try {
    const row = database().query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(PRICING_CONFIG_KEY);
    return mergePricingConfig(row ? JSON.parse(row.value) : null);
  } catch {
    return structuredClone(DEFAULT_PRICING_CONFIG);
  }
}

export function savePricingConfig(input: unknown, actorId?: number): PricingConfig {
  // M10: cấu hình giá là quyết định tiền — chỉ quản trị tối cao khi có actor.
  if (actorId !== undefined && !isFullAdmin(actorId)) {
    throw new Error('Chỉ quản trị tối cao mới được sửa cấu hình giá.');
  }
  // L5: trường có mặt nhưng sai kiểu/giá trị bị từ chối, không reset mặc định.
  if (input && typeof input === 'object') {
    const src = input as Record<string, unknown>;
    const numericKeys = [
      'session5hFactor', 'payByPlayPerGbHourVnd', 'diskFeeBaseMonthlyVnd',
      'diskFeePerGbMonthlyVnd', 'diskWaiverAwakeHoursMonthly',
      'cs2DiskSurchargeMonthlyVnd', 'monthlyMaxRamGb', 'monthlyQuotaPercentOfNode',
      'topupBonusMinVnd', 'topupBonusBps', 'cardTopupCreditBps', 'splitBillTopupPushVnd',
    ];
    for (const key of numericKeys) {
      if (src[key] !== undefined && !Number.isFinite(Number(src[key]))) {
        throw new Error(`Giá trị cấu hình giá ${key} không hợp lệ.`);
      }
    }
    if (src.topupBonusBps !== undefined && Number(src.topupBonusBps) > 1_000) {
      throw new Error('Bonus nạp ví tối đa 10%.');
    }
    // L3 (bughunt11): out-of-range present values are rejected, never
    // silently reset/clamped to defaults (validation behavior only).
    const range = (label: string, value: unknown, min: number, max: number) => {
      if (value === undefined) return;
      const n = Number(value);
      if (!Number.isFinite(n) || n < min || n > max) {
        throw new Error(`Giá trị cấu hình giá ${label} ngoài khoảng ${min}–${max}.`);
      }
    };
    range('session5hFactor', src.session5hFactor, 1, 3);
    range('payByPlayPerGbHourVnd', src.payByPlayPerGbHourVnd, 1, 100_000);
    range('diskFeeBaseMonthlyVnd', src.diskFeeBaseMonthlyVnd, 0, 100_000_000);
    range('diskFeePerGbMonthlyVnd', src.diskFeePerGbMonthlyVnd, 0, 100_000_000);
    range('diskWaiverAwakeHoursMonthly', src.diskWaiverAwakeHoursMonthly, 0, 744);
    range('cs2DiskSurchargeMonthlyVnd', src.cs2DiskSurchargeMonthlyVnd, 0, 100_000_000);
    range('monthlyMaxRamGb', src.monthlyMaxRamGb, 1, 128);
    range('monthlyQuotaPercentOfNode', src.monthlyQuotaPercentOfNode, 1, 100);
    range('topupBonusMinVnd', src.topupBonusMinVnd, 1_000, 100_000_000);
    range('topupBonusBps', src.topupBonusBps, 0, 1_000);
    range('cardTopupCreditBps', src.cardTopupCreditBps, 1, 10_000);
    range('splitBillTopupPushVnd', src.splitBillTopupPushVnd, 0, 100_000_000);
    const groupRanges: Record<string, [number, number]> = {
      session3hVnd: [1, 100_000_000],
      sessionExtendHourlyVnd: [1, 100_000_000],
      bundleDiscountBps: [0, 9_000],
    };
    for (const [group, [min, max]] of Object.entries(groupRanges)) {
      const value = src[group];
      if (value && typeof value === 'object') {
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
          range(`${group}.${key}`, entry, min, max);
        }
      }
    }
    if (src.promo && typeof src.promo === 'object') {
      const promo = src.promo as Record<string, unknown>;
      range('promo.firstSessionVnd', promo.firstSessionVnd, 1, 100_000_000);
      range('promo.firstMonthDiscountPercent', promo.firstMonthDiscountPercent, 1, 90);
      range('promo.codeMiniFirstMonthVnd', promo.codeMiniFirstMonthVnd, 1, 100_000_000);
      range('promo.codeMiniTrialDays', promo.codeMiniTrialDays, 0, 90);
      range('promo.refundWindowHours', promo.refundWindowHours, 1, 24 * 30);
    }
    if (src.monthlyLadderVnd && typeof src.monthlyLadderVnd === 'object') {
      for (const [gb, price] of Object.entries(src.monthlyLadderVnd as Record<string, unknown>)) {
        if (!/^\d{1,3}$/.test(gb) || Number(gb) < 1 || Number(gb) > 128) {
          throw new Error(`Bậc thang giá tháng ${gb}GB không hợp lệ.`);
        }
        range(`monthlyLadderVnd.${gb}`, price, 1, 100_000_000);
      }
    }
    // Nested numeric groups get the same reject-don't-reset treatment.
    for (const group of ['session3hVnd', 'sessionExtendHourlyVnd', 'bundleDiscountBps', 'promo']) {
      const value = src[group];
      if (value && typeof value === 'object') {
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
          if (typeof entry === 'boolean') continue;
          if (entry !== undefined && !Number.isFinite(Number(entry))) {
            throw new Error(`Giá trị cấu hình giá ${group}.${key} không hợp lệ.`);
          }
        }
      }
    }
  }
  const cfg = mergePricingConfig(input);
  const db = database();
  const run = db.transaction(() => {
    db.query(
      'INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).run(PRICING_CONFIG_KEY, JSON.stringify(cfg), Date.now());
    // M7: đồng bộ coupon promo seed sẵn theo cấu hình mới (giữ nguyên
    // trạng thái bật/tắt admin đã chọn), tránh giá hiển thị lệch giá thật.
    const hasCoupons = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'coupons'",
    ).get();
    if (hasCoupons) {
      db.query(
        `UPDATE coupons SET discount_type = 'percent', discount_value = ?, description = ?
         WHERE code = ?`,
      ).run(
        cfg.promo.firstMonthDiscountPercent,
        `Tháng đầu gói game giảm ${cfg.promo.firstMonthDiscountPercent}% (một lần/tài khoản, trong quota slot tháng; gia hạn giá đầy đủ)`,
        PROMO_COUPON_FIRST_MONTH,
      );
      // L3: base price comes from the live Code Mini catalog plan, not a
      // hardcoded 19k that drifts when the plan is repriced.
      const codeMiniBase = db.query<{ monthly_price: number | null }, []>(
        `SELECT monthly_price FROM catalog_products
         WHERE panel_type = 'code' AND monthly_price > 0
           AND (id LIKE '%mini%' OR name LIKE '%Mini%')
         ORDER BY monthly_price ASC LIMIT 1`,
      ).get()?.monthly_price ?? 19_000;
      if (cfg.promo.codeMiniFirstMonthVnd >= codeMiniBase) {
        throw new Error('Giá Code Mini tháng đầu phải thấp hơn giá gói Code Mini hiện tại.');
      }
      db.query(
        `UPDATE coupons SET discount_type = 'fixed', discount_value = ?, description = ?
         WHERE code = ?`,
      ).run(
        Math.max(1, codeMiniBase - cfg.promo.codeMiniFirstMonthVnd),
        `Code Mini tháng đầu còn ${new Intl.NumberFormat('vi-VN').format(cfg.promo.codeMiniFirstMonthVnd)} ₫ (một lần/tài khoản)`,
        PROMO_COUPON_CODE_MINI,
      );
    }
  });
  run.immediate();
  return cfg;
}

/**
 * RAM của gói -> GB (số thực). Nhận chuỗi spec ("4 GB", "512 MB", "1GB")
 * hoặc số GB. Không đọc được -> null (caller quyết định fallback).
 */
export function parseRamGb(ram: string | number | null | undefined): number | null {
  if (typeof ram === 'number') return Number.isFinite(ram) && ram > 0 ? ram : null;
  if (!ram) return null;
  // L11: "2x4 GB" / "4 GB x2" là 8GB, không phải 4GB.
  const multi = /(\d+)\s*[x×]\s*([\d]+(?:[.,]\d+)?)\s*(GB|MB|G|M)\b/i.exec(ram)
    ?? /([\d]+(?:[.,]\d+)?)\s*(GB|MB|G|M)\s*[x×]\s*(\d+)\b/i.exec(ram);
  if (multi) {
    const isCountFirst = /^\d+\s*[x×]/i.test(multi[0]);
    const count = Number(isCountFirst ? multi[1] : multi[3]);
    const each = Number((isCountFirst ? multi[2] : multi[1]).replace(',', '.'));
    const unit = isCountFirst ? multi[3] : multi[2];
    if (!Number.isFinite(count) || !Number.isFinite(each) || count <= 0 || each <= 0) return null;
    const total = count * each;
    return /^m/i.test(unit) ? total / 1024 : total;
  }
  const match = /([\d]+(?:[.,]\d+)?)\s*(GB|MB|G|M)\b/i.exec(ram);
  if (!match) return null;
  const value = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0) return null;
  return /^m/i.test(match[2]) ? value / 1024 : value;
}

function tierPrice(tiers: PricingConfig['session3hVnd'], ramGb: number): number {
  if (ramGb <= 4) return tiers.le4Gb;
  if (ramGb <= 8) return tiers.gb6To8;
  if (ramGb <= 12) return tiers.gb12;
  if (ramGb <= 16) return tiers.gb16;
  // Trên 16GB (vd preset 32GB): cộng thêm mỗi 4GB một bậc 12GB->16GB,
  // chỉ bán theo buổi/pay-by-play có admission, không bán tháng.
  const step = Math.max(1_000, tiers.gb16 - tiers.gb12);
  return tiers.gb16 + Math.ceil((ramGb - 16) / 4) * step;
}

/** Giá buổi 3h theo RAM. Override admin theo sản phẩm thắng mặc định. */
export function session3hPriceVnd(
  ram: string | number,
  cfg: PricingConfig = getPricingConfig(),
  override3hVnd?: number | null,
): number {
  if (override3hVnd && Number.isSafeInteger(override3hVnd) && override3hVnd > 0) {
    return override3hVnd;
  }
  const ramGb = parseRamGb(ram);
  if (ramGb === null) throw new Error('invalid ram');
  return tierPrice(cfg.session3hVnd, ramGb);
}

/**
 * Giá buổi theo RAM + số giờ: block 3h là chuẩn, 5h = 1,5× (25k -> 38k,
 * 35k -> 53k, 45k -> 68k sau làm tròn lên nghìn). Giờ khác tỉ lệ theo
 * block 3h, tối thiểu một block (không bán buổi 1h rẻ hơn sàn).
 */
export function sessionPriceForRamVnd(
  ram: string | number,
  hours: number,
  cfg: PricingConfig = getPricingConfig(),
  override3hVnd?: number | null,
): number {
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > 12) {
    throw new Error('invalid duration');
  }
  const base = session3hPriceVnd(ram, cfg, override3hVnd);
  if (hours <= 3) return base;
  const factor = hours === 5 ? cfg.session5hFactor : hours / 3;
  return Math.ceil((base * factor) / 1000) * 1000;
}

/** Gia hạn trong buổi: giá/giờ theo RAM (5–13k), không chạm sàn buổi. */
export function sessionExtendPriceVnd(
  ram: string | number,
  extraHours: number,
  cfg: PricingConfig = getPricingConfig(),
  overrideHourlyVnd?: number | null,
): number {
  if (!Number.isSafeInteger(extraHours) || extraHours < 1 || extraHours > 12) {
    throw new Error('invalid duration');
  }
  if (overrideHourlyVnd && Number.isSafeInteger(overrideHourlyVnd) && overrideHourlyVnd > 0) {
    return overrideHourlyVnd * extraHours;
  }
  const ramGb = parseRamGb(ram);
  if (ramGb === null) throw new Error('invalid ram');
  return tierPrice(cfg.sessionExtendHourlyVnd, ramGb) * extraHours;
}

/** Pay-by-play: 200 ₫/GB-giờ (256MB=50, 512MB=100, 1GB=200, 4GB=800). */
export function payByPlayHourlyVnd(
  ram: string | number,
  cfg: PricingConfig = getPricingConfig(),
): number {
  const ramGb = parseRamGb(ram);
  if (ramGb === null) throw new Error('invalid ram');
  return Math.max(1, Math.round(cfg.payByPlayPerGbHourVnd * ramGb));
}

/**
 * Phí đĩa/world khi ngủ mỗi tháng: 1k nền + 1k/GB
 * (2GB=3k, 4GB=5k, 6GB=7k, 8GB=9k, 12GB=13k, 16GB=17k).
 * Miễn khi thức >= diskWaiverAwakeHoursMonthly giờ/30 ngày (sleep.ts).
 */
export function diskFeeMonthlyForRamVnd(
  ram: string | number,
  cfg: PricingConfig = getPricingConfig(),
): number {
  const ramGb = parseRamGb(ram);
  if (ramGb === null) throw new Error('invalid ram');
  return cfg.diskFeeBaseMonthlyVnd + Math.round(cfg.diskFeePerGbMonthlyVnd * ramGb);
}

/**
 * Giá tháng premium gợi ý theo thang RAM; RAM giữa các bậc nội suy tuyến
 * tính làm tròn lên nghìn. Trên monthlyMaxRamGb (16GB) trả null: preset
 * 32GB không xuất bản gói tháng trên node 32GB. CS2 cộng phụ phí disk.
 */
export function suggestedMonthlyPriceVnd(
  ram: string | number,
  cfg: PricingConfig = getPricingConfig(),
  eggId?: string | null,
): number | null {
  const ramGb = parseRamGb(ram);
  if (ramGb === null || ramGb > cfg.monthlyMaxRamGb) return null;
  const points = Object.entries(cfg.monthlyLadderVnd)
    .map(([gb, price]) => [Number(gb), price] as const)
    .sort((a, b) => a[0] - b[0]);
  let price: number;
  if (ramGb <= points[0][0]) {
    price = points[0][1];
  } else if (ramGb >= points[points.length - 1][0]) {
    price = points[points.length - 1][1];
  } else {
    const hi = points.findIndex(([gb]) => gb >= ramGb);
    const [gbLo, priceLo] = points[hi - 1];
    const [gbHi, priceHi] = points[hi];
    price = Math.ceil((priceLo + ((priceHi - priceLo) * (ramGb - gbLo)) / (gbHi - gbLo)) / 1000) * 1000;
  }
  if (eggId === 'cs2') price += cfg.cs2DiskSurchargeMonthlyVnd;
  return price;
}

/** Cảnh báo admin khi gói tháng vượt khả năng node (32GB preset, quota). */
export function monthlyPublishWarning(
  ram: string | number,
  cfg: PricingConfig = getPricingConfig(),
  nodeRamGb = 32,
): string | null {
  const ramGb = parseRamGb(ram);
  if (ramGb === null) return null;
  if (ramGb > cfg.monthlyMaxRamGb) {
    return `RAM ${ramGb}GB vượt trần gói tháng ${cfg.monthlyMaxRamGb}GB: không xuất bản gói tháng trên node ${nodeRamGb}GB (chiếm toàn bộ node) — chỉ bán theo buổi/pay-by-play có kiểm soát slot, hoặc báo giá riêng.`;
  }
  if (ramGb > nodeRamGb / 2) {
    return `Gói ${ramGb}GB chiếm hơn nửa node ${nodeRamGb}GB: chỉ mở khi có node 64GB hoặc slot tháng còn trống thật (quota tháng ≤${cfg.monthlyQuotaPercentOfNode}% RAM node, hết slot thì waitlist + gợi ý buổi/pay-by-play).`;
  }
  return null;
}

/** Tặng thêm số dư khi nạp ví VietQR đạt mốc (mặc định +2% từ 100k). */
export function topupBonusVnd(
  amountVnd: number,
  channel: string,
  cfg: PricingConfig = getPricingConfig(),
): number {
  if (channel !== 'vietqr') return 0;
  if (!Number.isSafeInteger(amountVnd) || amountVnd < cfg.topupBonusMinVnd) return 0;
  return Math.floor((amountVnd * cfg.topupBonusBps) / 10_000);
}

/** Thẻ cào: số ghi nhận vào ví = 82% mệnh giá (hiển thị trước khi nạp). */
export function cardTopupCreditVnd(
  faceValueVnd: number,
  cfg: PricingConfig = getPricingConfig(),
): number {
  if (!Number.isSafeInteger(faceValueVnd) || faceValueVnd <= 0) return 0;
  return Math.floor((faceValueVnd * cfg.cardTopupCreditBps) / 10_000);
}
