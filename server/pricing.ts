import { database, isFullAdmin } from './accounts';

/**
 * Định giá ĐÃ DUYỆT 2026-12-26 (chủ shop chốt "ok" theo khung đề xuất;
 * điểm giá cụ thể + lý do ở docs/pricing.md).
 *
 * Mô hình chính: trả theo giờ chơi thật (server thức mới tính tiền, tự ngủ
 * khi trống) với TRẦN 30 ngày lăn — chạm trần thì ngừng tính tiền, chơi
 * tiếp miễn phí tới khi cửa sổ 30 ngày trượt qua (server/shop/sleep.ts).
 * Trần = giá gói tháng cùng RAM, nên gói tháng 24/7 không bao giờ rẻ hơn
 * trần giờ chơi; tháng là lựa chọn "bật luôn, khỏi nghĩ", vẫn giới hạn
 * quota RAM node. Buổi chơi là gói nhóm trọn gói (chia tiền VietQR, giữ
 * slot giờ cao điểm), giá neo theo giờ chơi cùng RAM. Code/bot là filler
 * lấp RAM lúc game ngủ; free tier code lấy từ pool ~5% RAM node
 * (server/publish.ts).
 *
 * Mọi số ở đây là MẶC ĐỊNH admin sửa được (shop_settings key
 * `pricing_config_v1`, form ở Admin > Mã giảm giá & giá). DB đã lưu cấu
 * hình cũ thì cấu hình đã lưu vẫn thắng — seed/mặc định mới không ghi đè
 * giá admin đã đặt; operator áp giá duyệt bằng preset trong form admin
 * (xem ghi chú migration ở docs/pricing.md). Tiền: số nguyên VND.
 * Override theo từng sản phẩm (provision_config) luôn thắng mặc định.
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
  /** Pay-by-play: giá giờ thức theo RAM GB (4GB = 360 ₫/giờ). RAM giữa
   *  các bậc nội suy tuyến tính; dưới bậc nhỏ nhất tính theo ₫/GB của bậc
   *  đó; trên bậc lớn nhất cộng thêm theo GB (xem payByPlayHourlyVnd). */
  hourlyLadderVnd: Record<string, number>;
  /** Trần chi tiêu giờ chơi + phí đĩa trong 30 ngày lăn theo RAM GB.
   *  Chạm trần: ngừng tính tiền, chơi tiếp. Bằng thang giá tháng. */
  monthlyCapLadderVnd: Record<string, number>;
  /** Phí giữ đĩa/world khi ngủ: nền + theo GB (4GB = 5.000 ₫/tháng). */
  diskFeeBaseMonthlyVnd: number;
  diskFeePerGbMonthlyVnd: number;
  /** Miễn phí đĩa nếu tháng (30 ngày lăn) thức >= số giờ này. */
  diskWaiverAwakeHoursMonthly: number;
  /** Thang giá tháng 24/7 theo RAM GB — mặc định bằng trần 30 ngày. */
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
    /** Code Mini tháng đầu (coupon CODEMINI50 -> còn giá này) / trial. */
    codeMiniFirstMonthVnd: number;
    codeMiniTrialDays: number;
  };
}

export const DEFAULT_PRICING_CONFIG: PricingConfig = {
  // Buổi 3h neo theo giờ chơi: ≤4GB 8k (~7,4× 3h×360₫ — trọn gói nhóm,
  // chia 4 = 2k/người), 6–8GB 14k, 12GB 20k, 16GB 26k.
  session3hVnd: { le4Gb: 8_000, gb6To8: 14_000, gb12: 20_000, gb16: 26_000 },
  session5hFactor: 1.5,
  sessionExtendHourlyVnd: { le4Gb: 2_000, gb6To8: 3_500, gb12: 5_000, gb16: 6_500 },
  bundleDiscountBps: { sessions5: 500, sessions10: 1_000, sessions20: 1_500 },
  // 40₫ phí cố định/giờ + 80₫/GB tới 12GB; 16GB giảm theo lượng còn
  // 1.240₫. Mọi bậc chia hết cho 4 nên block 15 phút là số nguyên đẹp.
  hourlyLadderVnd: {
    '2': 200, '3': 280, '4': 360, '6': 520,
    '8': 680, '10': 840, '12': 1_000, '16': 1_240,
  },
  // Trần hòa vốn ~248–275 giờ thức/30 ngày tùy bậc (docs/pricing.md).
  monthlyCapLadderVnd: {
    '2': 55_000, '3': 75_000, '4': 95_000, '6': 135_000,
    '8': 169_000, '10': 209_000, '12': 249_000, '16': 319_000,
  },
  diskFeeBaseMonthlyVnd: 1_000,
  diskFeePerGbMonthlyVnd: 1_000,
  diskWaiverAwakeHoursMonthly: 30,
  monthlyLadderVnd: {
    '2': 55_000, '3': 75_000, '4': 95_000, '6': 135_000,
    '8': 169_000, '10': 209_000, '12': 249_000, '16': 319_000,
  },
  cs2DiskSurchargeMonthlyVnd: 50_000,
  monthlyMaxRamGb: 16,
  monthlyQuotaPercentOfNode: 30,
  topupBonusMinVnd: 100_000,
  topupBonusBps: 200,
  cardTopupCreditBps: 8_200,
  splitBillTopupPushVnd: 20_000,
  promo: {
    firstSessionEnabled: true,
    firstSessionVnd: 4_000,
    firstMonthDiscountPercent: 25,
    codeMiniFirstMonthVnd: 4_500,
    codeMiniTrialDays: 7,
  },
};

export const PRICING_CONFIG_KEY = 'pricing_config_v1';

/** Mã coupon promo seed sẵn (admin bật/tắt trong trang mã giảm giá). */
export const PROMO_COUPON_FIRST_MONTH = 'THANGDAU25';
/** Mini nay niêm yết 9.000 ₫/tháng nên mã cũ CODEMINI9K (giảm cố định
 *  10.000 ₫) đã hết ý nghĩa: mã mới giảm 50% tháng đầu còn 4.500 ₫.
 *  Seed tắt mã cũ trên DB hiện hữu (server/shop.ts seedPromoCoupons). */
export const PROMO_COUPON_CODE_MINI = 'CODEMINI50';
export const PROMO_COUPON_CODE_MINI_RETIRED = 'CODEMINI9K';
/** Giá niêm yết Code Mini (512MB) — khớp CODE_TIERS[0] ở code-hosting.ts;
 *  để ở đây tránh vòng import pricing <-> code-hosting. */
export const CODE_MINI_LIST_VND = 9_000;
export const PROMO_COUPON_CODES = [PROMO_COUPON_FIRST_MONTH, PROMO_COUPON_CODE_MINI] as const;

/** Pay-by-run giờ thức theo tier code/bot (docs/pricing.md mục code):
 *  Mini 25 · Standard 50 · Plus 100 · Pro 175 ₫/giờ, trần 30 ngày =
 *  giá tháng của gói. Nguồn duy nhất: CODE_TIERS (code-hosting.ts) và
 *  metering tự ngủ (shop/sleep.ts) cùng đọc bảng này — trước đây
 *  metering rơi xuống thang giờ game theo RAM (512MB = 50₫/h, gấp đôi
 *  giá niêm yết 25₫/h) vì provision_config nháp không mang hourly. */
export const CODE_TIER_HOURLY_VND: Record<string, number> = {
  free: 0, mini: 25, standard: 50, plus: 100, pro: 175,
};
export function codeTierHourlyVnd(tierId: string | null | undefined): number | null {
  if (!tierId) return null;
  const v = CODE_TIER_HOURLY_VND[tierId];
  return typeof v === 'number' ? v : null;
}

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
  const mergeLadder = (raw: unknown, defaults: Record<string, number>) => {
    const ladder: Record<string, number> = { ...defaults };
    if (raw && typeof raw === 'object') {
      for (const [gb, price] of Object.entries(raw as Record<string, unknown>)) {
        // L11: bậc mới với giá hỏng bị bỏ qua, không tạo entry undefined/NaN.
        if (/^\d{1,3}$/.test(gb) && Number(gb) >= 1 && Number(gb) <= 128) {
          const valid = posInt(price, 0);
          if (valid > 0) ladder[gb] = valid;
        }
      }
    }
    // L11: thang giá không giảm khi RAM tăng (16GB không rẻ hơn 4GB).
    let floor = 0;
    for (const gb of Object.keys(ladder).map(Number).sort((a, b) => a - b)) {
      floor = Math.max(floor, ladder[String(gb)]);
      ladder[String(gb)] = floor;
    }
    return ladder;
  };
  const ladder = mergeLadder(src.monthlyLadderVnd, d.monthlyLadderVnd);
  const hourlyLadder = mergeLadder(src.hourlyLadderVnd, d.hourlyLadderVnd);
  const capLadder = mergeLadder(src.monthlyCapLadderVnd, d.monthlyCapLadderVnd);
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
    hourlyLadderVnd: hourlyLadder,
    monthlyCapLadderVnd: capLadder,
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
      // L11 (bughunt13): refundWindowHours knob removed (was unenforced);
      // old stored values are ignored.
    },
  };
}

export function getPricingConfig(): PricingConfig {
  try {
    const row = database().query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(PRICING_CONFIG_KEY);
    if (!row) return mergePricingConfig(null);
    const parsed: unknown = JSON.parse(row.value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('pricing config is not an object');
    }
    return mergePricingConfig(parsed);
  } catch {
    /* Round11: a present-but-corrupt pricing row must not resurrect
       giveaway defaults an admin may have turned off (first-session
       promo, top-up bonus). Prices fall back to defaults so checkout
       keeps working; money-giving knobs fail closed. A missing row
       (fresh install) still gets full defaults above. */
    const cfg = structuredClone(DEFAULT_PRICING_CONFIG);
    cfg.topupBonusBps = 0;
    cfg.promo = { ...cfg.promo, firstSessionEnabled: false, firstMonthDiscountPercent: 0, codeMiniTrialDays: 0 };
    return cfg;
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
      'session5hFactor', 'diskFeeBaseMonthlyVnd',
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
      // Money/bps/percent fields are integers; a fractional value used
      // to pass range then silently merge back to the default.
      const integer = label !== 'session5hFactor';
      if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isSafeInteger(n))) {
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
    }
    for (const ladderKey of ['monthlyLadderVnd', 'hourlyLadderVnd', 'monthlyCapLadderVnd'] as const) {
      const ladder = src[ladderKey];
      if (ladder && typeof ladder === 'object') {
        for (const [gb, price] of Object.entries(ladder as Record<string, unknown>)) {
          if (!/^\d{1,3}$/.test(gb) || Number(gb) < 1 || Number(gb) > 128) {
            throw new Error(`Bậc thang giá ${ladderKey} ${gb}GB không hợp lệ.`);
          }
          range(`${ladderKey}.${gb}`, price, 1, 100_000_000);
        }
      }
    }
    // Nested numeric groups get the same reject-don't-reset treatment.
    for (const group of ['session3hVnd', 'sessionExtendHourlyVnd', 'bundleDiscountBps', 'promo', 'extendTiersVnd', 'hourlyLadderVnd', 'monthlyCapLadderVnd', 'monthlyLadderVnd']) {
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
      // hardcoded list price that drifts when the plan is repriced.
      const codeMiniBase = db.query<{ monthly_price: number | null }, []>(
        `SELECT monthly_price FROM catalog_products
         WHERE panel_type = 'code' AND monthly_price > 0 AND enabled = 1
           AND (id LIKE '%mini%' OR name LIKE '%Mini%')
         ORDER BY monthly_price ASC LIMIT 1`,
      ).get()?.monthly_price ?? CODE_MINI_LIST_VND;
      if (cfg.promo.codeMiniFirstMonthVnd >= codeMiniBase) {
        throw new Error('Giá Code Mini tháng đầu phải thấp hơn giá gói Code Mini hiện tại.');
      }
      // Fixed discount lands exactly on the advertised price; a rounded
      // percent drifted by a few đồng when the base was not round.
      db.query(
        `UPDATE coupons SET discount_type = 'fixed', discount_value = ?, description = ?
         WHERE code = ?`,
      ).run(
        codeMiniBase - cfg.promo.codeMiniFirstMonthVnd,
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
/** Round7: spec strings are admin/planted input; an unbounded digit
 *  run ("999999999 GB", count×each overflow) fed tier/ladder pricing
 *  past safe-integer VND. No sellable node exceeds this. */
export const MAX_PARSED_RAM_GB = 4096;
const capRamGb = (gb: number): number => Math.min(MAX_PARSED_RAM_GB, gb);

export function parseRamGb(ram: string | number | null | undefined): number | null {
  if (typeof ram === 'number') return Number.isFinite(ram) && ram > 0 ? capRamGb(ram) : null;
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
    return capRamGb(/^m/i.test(unit) ? total / 1024 : total);
  }
  const match = /([\d]+(?:[.,]\d+)?)\s*(GB|MB|G|M)\b/i.exec(ram);
  if (!match) return null;
  const value = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0) return null;
  return capRamGb(/^m/i.test(match[2]) ? value / 1024 : value);
}

/** Parse a CPU spec to cores. Percent-style specs ("50%") mean a fraction
 *  of one core (Pterodactyl convention), not 50 cores. */
export function parseSpecCores(cpu: string): number {
  // Bughunt50: the number attached to the unit wins. Decimal commas
  // ("0,5 vCPU") used to collapse to 1 core, and model-first text
  // ("Xeon E5-2680 v4 · 2 vCPU", "4 threads · 2 vCPU") provisioned
  // the model/thread number instead of the advertised vCPU count.
  const num = (raw: string) => Number(raw.replace(',', '.'));
  const percent = /(\d+(?:[.,]\d+)?)\s*%/.exec(cpu);
  if (percent) {
    return Math.max(0.1, Math.min(64, num(percent[1]) / 100 || 0.1));
  }
  const attached = /(\d+(?:[.,]\d+)?)\s*(?:vcpu|vcore|cores?|cpu)\b/i.exec(cpu);
  const m = attached ?? /(\d+(?:[.,]\d+)?)/.exec(cpu);
  const val = m ? num(m[1]) : 1;
  return Math.max(0.1, Math.min(64, val || 1));
}

export function parseSpecMb(value: string, fallbackMb: number): number {
  // Bughunt50: provisioning must parse the same number pricing does.
  // parseRamGb already handles decimal commas and "2x4 GB"; the old
  // first-number parse provisioned 1 GB for "1,5 GB" and 2 GB for
  // "2x4 GB" while the buyer paid for 1.5/8 GB. TB stays supported
  // for disk specs; no hidden 256 MB floor above a small plan.
  const tb = /(\d+(?:[.,]\d+)?)\s*tb\b/i.exec(value);
  if (tb) return Math.max(1, Math.round(Number(tb[1].replace(',', '.')) * 1024 * 1024));
  const gb = parseRamGb(value);
  if (gb !== null) return Math.max(1, Math.round(gb * 1024));
  const unitless = /^(\d+(?:[.,]\d+)?)$/.exec(value.trim());
  if (unitless) return Math.max(1, Math.round(Number(unitless[1].replace(',', '.')) * 1024));
  return fallbackMb;
}

/** Bughunt50: a plan may only open for sale when the advertised
 * cpu/ram/disk strings parse to exactly the limits provisioning will
 * apply (agent bounds: cpu 10..6400%, ram 64..1048576 MB), and a
 * cpu_group CPU-model claim is backed by a pinned node — placement
 * otherwise matches only location + capacity, so the model printed
 * on the order page would be a CPU the buyer may not get. */
export function assertPlanSpecTruth(input: {
  name: string; cpu: string; ram: string; disk: string;
  cpuGroup?: string; infraNodeId?: string | null; panelType?: string;
  networkSpec?: string; useCase?: string;
}): void {
  const cores = parseSpecCores(input.cpu);
  if (!/(\d+(?:[.,]\d+)?)\s*(%|vcpu|vcore|cores?|cpu)\b/i.test(input.cpu)
    || cores < 0.1 || cores > 64) {
    throw new Error(`${input.name}: CPU "${input.cpu}" chưa rõ số vCPU cấp phát (ghi dạng "2 vCPU" hoặc "200%", 0,1–64 vCPU) — chưa mở bán được.`);
  }
  const ramMb = parseSpecMb(input.ram, 0);
  if (parseRamGb(input.ram) === null || ramMb < 64 || ramMb > 1024 * 1024) {
    throw new Error(`${input.name}: RAM "${input.ram}" chưa rõ dung lượng cấp phát (ghi dạng "4 GB"/"512 MB", 64 MB–1 TB) — chưa mở bán được.`);
  }
  const diskMb = parseSpecMb(input.disk, 0);
  if (diskMb <= 0) {
    throw new Error(`${input.name}: đĩa "${input.disk}" chưa rõ dung lượng cấp phát (ghi dạng "50 GB") — chưa mở bán được.`);
  }
  // Bughunt50: a plan name promising "N slot" sells a slot count no
  // mechanism guarantees per plan (shipped MAX_PLAYERS default is
  // per-game, panel has no startup-variable editor).
  if (/\d+\s*slot/i.test(input.name)) {
    throw new Error(`${input.name}: tên gói hứa số slot cụ thể nhưng slot không bán theo gói (mặc định theo game, panel chưa sửa được biến khởi động) — đổi tên gói trước khi mở bán.`);
  }
  // VPS cpu_group is the ordered machine's hardware grouping
  // (preorder/Proxmox template), not a container placement claim.
  if (input.panelType !== 'vps' && (input.cpuGroup ?? '').trim() && !(input.infraNodeId ?? '').trim()) {
    throw new Error(`${input.name}: nhóm CPU "${(input.cpuGroup ?? '').trim()}" công bố model CPU nhưng gói chưa ghim node (infraNodeId) — placement không khớp model, chưa mở bán được. Ghim node đúng model hoặc bỏ nhóm CPU.`);
  }
  // Bughunt53: network_spec is a public port-speed claim with the same
  // placement problem as cpu_group — without a pinned node the buyer
  // can land on a node whose connection was never verified for that
  // figure. "Unlimited/unmetered" traffic is never true here (the
  // node connection is shared and the provider can quota/throttle the
  // whole node), so it cannot be published in any field that renders
  // on the order page, VPS included.
  const networkSpec = (input.networkSpec ?? '').trim();
  const unlimitedTraffic = /(unlimited|unmetered|không giới hạn)/i;
  if (networkSpec && unlimitedTraffic.test(networkSpec)) {
    throw new Error(`${input.name}: băng thông mạng "${networkSpec}" hứa lưu lượng không giới hạn nhưng đường truyền node dùng chung và nhà cung cấp có thể đặt quota/bóp cả node — bỏ chữ không giới hạn/unlimited/unmetered trước khi mở bán.`);
  }
  const publicText = `${input.name} ${input.useCase ?? ''}`;
  if (/(unlimited|unmetered|không giới hạn)[^.]{0,40}(bandwidth|traffic|băng thông|lưu lượng)|(bandwidth|traffic|băng thông|lưu lượng)[^.]{0,40}(unlimited|unmetered|không giới hạn)/i.test(publicText)) {
    throw new Error(`${input.name}: tên/mô tả gói hứa băng thông/lưu lượng không giới hạn nhưng đường truyền node dùng chung và nhà cung cấp có thể đặt quota/bóp cả node — sửa tên/mô tả trước khi mở bán.`);
  }
  if (input.panelType !== 'vps' && networkSpec && !(input.infraNodeId ?? '').trim()) {
    throw new Error(`${input.name}: băng thông mạng "${networkSpec}" công bố tốc độ cổng nhưng gói chưa ghim node (infraNodeId) — placement không đảm bảo đúng node đã xác nhận tốc độ đó, chưa mở bán được. Ghim node đã đo/xác nhận hoặc bỏ băng thông mạng.`);
  }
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
 * Giá buổi theo RAM + số giờ: block 3h là chuẩn, 5h = 1,5× (8k -> 12k,
 * 14k -> 21k, 26k -> 39k). Giờ khác tỉ lệ theo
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

/** Gia hạn trong buổi: giá/giờ theo RAM (2–6,5k), không chạm sàn buổi. */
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

function ladderPoints(ladder: Record<string, number>): Array<readonly [number, number]> {
  return Object.entries(ladder)
    .map(([gb, price]) => [Number(gb), price] as const)
    .sort((a, b) => a[0] - b[0]);
}

/** Nội suy thang giá theo RAM: giữa bậc tuyến tính; dưới bậc nhỏ nhất
 *  theo đơn giá/GB của bậc đó; trên bậc lớn nhất cộng đơn giá/GB của
 *  đoạn cuối. Làm tròn tới đồng nguyên gần nhất. */
export function ladderPriceVnd(ladder: Record<string, number>, ramGb: number): number {
  const points = ladderPoints(ladder);
  const [firstGb, firstPrice] = points[0];
  const [lastGb, lastPrice] = points[points.length - 1];
  if (ramGb <= firstGb) return Math.max(1, Math.round((firstPrice / firstGb) * ramGb));
  if (ramGb >= lastGb) {
    const [prevGb, prevPrice] = points[points.length - 2] ?? [0, 0];
    const perGb = lastGb > prevGb ? (lastPrice - prevPrice) / (lastGb - prevGb) : lastPrice / lastGb;
    return Math.round(lastPrice + perGb * (ramGb - lastGb));
  }
  const hi = points.findIndex(([gb]) => gb >= ramGb);
  const [gbLo, priceLo] = points[hi - 1];
  const [gbHi, priceHi] = points[hi];
  return Math.round(priceLo + ((priceHi - priceLo) * (ramGb - gbLo)) / (gbHi - gbLo));
}

/**
 * Pay-by-play: giá giờ thức theo thang RAM (2GB=200, 4GB=360, 8GB=680,
 * 16GB=1.240 ₫/giờ; 512MB=50, 1GB=100 theo đơn giá bậc 2GB).
 */
export function payByPlayHourlyVnd(
  ram: string | number,
  cfg: PricingConfig = getPricingConfig(),
): number {
  const ramGb = parseRamGb(ram);
  if (ramGb === null) throw new Error('invalid ram');
  return ladderPriceVnd(cfg.hourlyLadderVnd, ramGb);
}

/**
 * Trần chi tiêu 30 ngày lăn (giờ chơi + phí đĩa) theo RAM: 4GB=95k,
 * 8GB=169k, 16GB=319k. Đây là trần mặc định của pay-by-play khi khách
 * không tự đặt trần ngân sách riêng (server/shop/sleep.ts).
 */
export function monthlyCapVnd(
  ram: string | number,
  cfg: PricingConfig = getPricingConfig(),
): number {
  const ramGb = parseRamGb(ram);
  if (ramGb === null) throw new Error('invalid ram');
  return ladderPriceVnd(cfg.monthlyCapLadderVnd, ramGb);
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
 * Giá tháng 24/7 gợi ý theo thang RAM (= trần 30 ngày cùng RAM); RAM
 * giữa các bậc nội suy tuyến tính làm tròn lên nghìn. Trên
 * monthlyMaxRamGb (16GB) trả null: preset 32GB không xuất bản gói tháng
 * trên node 32GB. CS2 cộng phụ phí disk.
 */
export function suggestedMonthlyPriceVnd(
  ram: string | number,
  cfg: PricingConfig = getPricingConfig(),
  eggId?: string | null,
): number | null {
  const ramGb = parseRamGb(ram);
  if (ramGb === null || ramGb > cfg.monthlyMaxRamGb) return null;
  let price = Math.ceil(ladderPriceVnd(cfg.monthlyLadderVnd, ramGb) / 1000) * 1000;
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
