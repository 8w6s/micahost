/**
 * Mã sản phẩm micahost — nguồn sự thật duy nhất (quy luật cấm hardcode).
 *
 * Định dạng: `M*-xRRX`
 *   M  = Micahost (cố định)
 *   *  = chữ dịch vụ (G game, C code/bot, H hosting ứng dụng, V VPS)
 *   x  = mã nhóm sản phẩm trong dịch vụ (một chữ số 0–9)
 *   RR = mã vùng hai chữ số theo phân cấp: chữ đầu là khu vực,
 *        chữ sau là thành phố trong khu vực (8 = châu Á, 81 = Singapore)
 *   X  = thứ tự trong nhóm + vùng (một chữ số 0–9)
 *
 * Ví dụ: MC-0811 = code/bot, nhóm 0, vùng 81 (Singapore, châu Á), thứ tự 1.
 *
 * Mã được cấp một lần và lưu bền trong `catalog_products.product_code`;
 * đổi tên/giá/cấu hình không đổi mã. Module này chỉ định nghĩa định dạng,
 * bảng chữ dịch vụ, bảng vùng, cách xác định nhóm và bộ cấp mã trống
 * tiếp theo — không nơi nào khác được tự ghép chuỗi mã.
 */

export const PRODUCT_CODE_PATTERN = /^M([GCHV])-([0-9])([0-9]{2})([0-9])$/;
/** Định dạng cũ M*-xX (chưa có vùng); chỉ để migrate, không cấp mới. */
export const LEGACY_PRODUCT_CODE_PATTERN = /^M([GCHV])-([0-9])([0-9])$/;

export type ProductServiceLetter = 'G' | 'C' | 'H' | 'V';

export interface ProductCodeParts {
  service: ProductServiceLetter;
  group: number;
  /** Mã vùng hai chữ số, ví dụ '81' = Singapore (châu Á). */
  region: string;
  order: number;
}

/** Chữ dịch vụ theo panel_type/kind của catalog. */
export const PRODUCT_SERVICE_LETTERS: Record<string, ProductServiceLetter> = {
  game: 'G',
  code: 'C',
  web: 'H',
  hosting: 'H',
  vps: 'V',
};

export const PRODUCT_SERVICE_LABELS: Record<ProductServiceLetter, { vi: string; en: string }> = {
  G: { vi: 'Server game', en: 'Game server' },
  C: { vi: 'Code / Bot', en: 'Code / Bot' },
  H: { vi: 'Hosting ứng dụng', en: 'App hosting' },
  V: { vi: 'VPS', en: 'VPS' },
};

export interface ProductRegion {
  /** Chữ số khu vực: 8 châu Á, 1 Bắc Mỹ, 4 châu Âu. */
  area: string;
  areaLabel: { vi: string; en: string };
  city: { vi: string; en: string };
  /** Tên location trong catalog khớp với vùng này. */
  locations: string[];
}

/**
 * Bảng vùng tập trung: mã hai chữ số = khu vực + thành phố.
 * Thêm vùng mới chỉ sửa bảng này (và danh sách location nếu cần).
 */
export const PRODUCT_REGIONS: Record<string, ProductRegion> = {
  '81': {
    area: '8', areaLabel: { vi: 'châu Á', en: 'Asia' },
    city: { vi: 'Singapore', en: 'Singapore' },
    locations: ['Singapore, SG', 'Singapore'],
  },
  '82': {
    area: '8', areaLabel: { vi: 'châu Á', en: 'Asia' },
    city: { vi: 'Tokyo', en: 'Tokyo' },
    locations: ['Tokyo, JP', 'Tokyo'],
  },
  '83': {
    area: '8', areaLabel: { vi: 'châu Á', en: 'Asia' },
    city: { vi: 'Hà Nội', en: 'Hanoi' },
    locations: ['Hà Nội, VN', 'Hà Nội', 'Hanoi, VN', 'Hanoi'],
  },
  '11': {
    area: '1', areaLabel: { vi: 'Bắc Mỹ', en: 'North America' },
    city: { vi: 'Los Angeles', en: 'Los Angeles' },
    locations: ['Los Angeles, US', 'Los Angeles'],
  },
  '41': {
    area: '4', areaLabel: { vi: 'châu Âu', en: 'Europe' },
    city: { vi: 'Frankfurt', en: 'Frankfurt' },
    locations: ['Frankfurt, DE', 'Frankfurt'],
  },
};

/** Vùng mặc định khi sản phẩm chưa gắn location: Singapore (node đầu). */
export const DEFAULT_PRODUCT_REGION = '81';

export function productRegion(locations?: string[] | string | null): string {
  const list = Array.isArray(locations) ? locations : locations ? [locations] : [];
  for (const location of list) {
    const clean = location.trim().toLocaleLowerCase('vi');
    for (const [code, region] of Object.entries(PRODUCT_REGIONS)) {
      if (region.locations.some((name) => name.toLocaleLowerCase('vi') === clean)) return code;
    }
  }
  return DEFAULT_PRODUCT_REGION;
}

/**
 * Nhóm game theo họ game (egg id -> mã nhóm). Mỗi nhóm tối đa 10 sản phẩm
 * (thứ tự 0–9); hiện mỗi egg có 3 preset nên nhóm chứa tối đa 3 egg.
 * Egg game mới chưa khai báo ở đây rơi vào nhóm dự phòng cuối cùng và
 * phải được bổ sung vào bảng này khi mở bán chính thức.
 */
export const GAME_PRODUCT_GROUPS: Record<string, number> = {
  // 0 — Minecraft
  'minecraft-paper': 0,
  'minecraft-bedrock': 0,
  'minecraft-modded': 0,
  // 1 — Sinh tồn PvP
  rust: 1,
  'ark-evolved': 1,
  dayz: 1,
  // 2 — Sinh tồn co-op
  valheim: 2,
  'sons-of-the-forest': 2,
  '7-days-to-die': 2,
  // 3 — Co-op / sandbox nhẹ
  palworld: 3,
  'core-keeper': 3,
  terraria: 3,
  // 4 — Sandbox / RP / FPS
  'garrys-mod': 4,
  fivem: 4,
  cs2: 4,
  // 5 — Xây dựng / tự động hóa
  satisfactory: 5,
  factorio: 5,
  // 6 — Zombie / RPG
  'project-zomboid': 6,
  'v-rising': 6,
};

/** Nhóm dự phòng cho egg game chưa khai báo nhóm. */
export const GAME_PRODUCT_GROUP_FALLBACK = 9;

/**
 * Nhóm code/bot theo tier giới hạn: mỗi tier là một nhóm, thứ tự là
 * egg trong tier đó (hiện 10 egg nên vừa đúng 0–9).
 */
export const CODE_PRODUCT_GROUPS: Record<string, number> = {
  free: 0,
  mini: 1,
  standard: 2,
  plus: 3,
  pro: 4,
};

/** Hosting ứng dụng và VPS hiện mỗi loại một nhóm 0. */
export const DEFAULT_PRODUCT_GROUP = 0;

export interface ProductCodeInput {
  panelType?: string | null;
  kind?: string | null;
  eggId?: string | null;
  codeTier?: string | null;
  /** Location của sản phẩm để suy ra mã vùng; thiếu thì vùng mặc định. */
  locations?: string[] | string | null;
  /** Mã vùng tường minh (thắng locations) khi đã biết chắc. */
  region?: string | null;
  /** Nhóm tường minh (đổi vùng giữ nguyên nhóm cũ). */
  group?: number | null;
}

export function productServiceLetter(input: ProductCodeInput): ProductServiceLetter {
  const key = input.panelType && input.panelType !== 'web'
    ? input.panelType
    : input.kind === 'vps' || input.panelType === 'vps'
      ? 'vps'
      : input.panelType ?? input.kind ?? 'web';
  return PRODUCT_SERVICE_LETTERS[key] ?? 'H';
}

export function productGroup(input: ProductCodeInput): number {
  const service = productServiceLetter(input);
  if (service === 'G') {
    return (input.eggId ? GAME_PRODUCT_GROUPS[input.eggId] : undefined) ?? GAME_PRODUCT_GROUP_FALLBACK;
  }
  if (service === 'C') {
    return (input.codeTier ? CODE_PRODUCT_GROUPS[input.codeTier] : undefined) ?? DEFAULT_PRODUCT_GROUP;
  }
  return DEFAULT_PRODUCT_GROUP;
}

export function formatProductCode(parts: ProductCodeParts): string {
  const { service, group, region, order } = parts;
  if (!/^[GCHV]$/.test(service)
    || !Number.isInteger(group) || group < 0 || group > 9
    || !PRODUCT_REGIONS[region]
    || !Number.isInteger(order) || order < 0 || order > 9) {
    throw new Error(`invalid product code parts: ${service}-${group}${region}${order}`);
  }
  return `M${service}-${group}${region}${order}`;
}

export function parseProductCode(code: string | null | undefined): ProductCodeParts | null {
  if (typeof code !== 'string') return null;
  const clean = code.trim().toUpperCase();
  const match = PRODUCT_CODE_PATTERN.exec(clean);
  if (match) {
    if (!PRODUCT_REGIONS[match[3]]) return null;
    return {
      service: match[1] as ProductServiceLetter,
      group: Number(match[2]),
      region: match[3],
      order: Number(match[4]),
    };
  }
  // Mã cũ chưa có vùng: hiểu là vùng mặc định để migrate sang định dạng mới.
  const legacy = LEGACY_PRODUCT_CODE_PATTERN.exec(clean);
  if (legacy) {
    return {
      service: legacy[1] as ProductServiceLetter,
      group: Number(legacy[2]),
      region: DEFAULT_PRODUCT_REGION,
      order: Number(legacy[3]),
    };
  }
  return null;
}

export function isProductCode(code: string | null | undefined): boolean {
  return typeof code === 'string' && PRODUCT_CODE_PATTERN.test(code.trim().toUpperCase())
    && parseProductCode(code) !== null;
}

export function isLegacyProductCode(code: string | null | undefined): boolean {
  return typeof code === 'string' && LEGACY_PRODUCT_CODE_PATTERN.test(code.trim().toUpperCase());
}

/**
 * Cấp mã trống đầu tiên trong nhóm + vùng của sản phẩm. Nếu nhóm đã đầy
 * (10 sản phẩm), tràn sang nhóm trống tiếp theo trong cùng dịch vụ + vùng;
 * hết cả 100 mã của dịch vụ tại vùng đó thì ném lỗi rõ ràng thay vì trùng.
 */
export function nextProductCode(existing: Iterable<string | null | undefined>, input: ProductCodeInput): string {
  const service = productServiceLetter(input);
  const region = input.region && PRODUCT_REGIONS[input.region]
    ? input.region
    : productRegion(input.locations);
  const taken = new Set<string>();
  for (const code of existing) {
    const parsed = parseProductCode(code);
    if (parsed) taken.add(formatProductCode(parsed));
  }
  const startGroup = input.group != null && Number.isInteger(input.group) && input.group >= 0 && input.group <= 9
    ? input.group
    : productGroup(input);
  for (let offset = 0; offset <= 9; offset += 1) {
    const group = (startGroup + offset) % 10;
    for (let order = 0; order <= 9; order += 1) {
      const candidate = formatProductCode({ service, group, region, order });
      if (!taken.has(candidate)) return candidate;
    }
  }
  throw new Error(`product code space exhausted for service M${service} region ${region}`);
}

/** Nhãn đọc nhanh cho nhân viên: "MC-0811 · Code / Bot · nhóm 0 · Singapore (châu Á 81) · thứ tự 1". */
export function describeProductCode(code: string | null | undefined, lang: 'vi' | 'en' = 'vi'): string | null {
  const parsed = parseProductCode(code);
  if (!parsed) return null;
  const label = PRODUCT_SERVICE_LABELS[parsed.service][lang];
  const region = PRODUCT_REGIONS[parsed.region];
  const regionLabel = `${region.city[lang]} (${region.areaLabel[lang]} ${parsed.region})`;
  return lang === 'en'
    ? `${formatProductCode(parsed)} · ${label} · group ${parsed.group} · ${regionLabel} · #${parsed.order}`
    : `${formatProductCode(parsed)} · ${label} · nhóm ${parsed.group} · ${regionLabel} · thứ tự ${parsed.order}`;
}

/* ------------------------------------------------------------------ */
/* Thuật toán mã động: encode / decode / validate                      */
/* Bảng dịch vụ, vùng và nhóm ở trên là nguồn sự thật duy nhất;       */
/* thêm dịch vụ/vùng/nhóm mới chỉ sửa bảng, thuật toán không đổi.     */
/* ------------------------------------------------------------------ */

/** Encode các thành phần thành mã, ví dụ {C,0,'81',1} -> "MC-0811". */
export const encodeProductCode = formatProductCode;

/** Decode mã thành thành phần; mã cũ M*-xX decode với vùng mặc định. */
export const decodeProductCode = parseProductCode;

export interface ProductCodeValidation {
  valid: boolean;
  /** Thành phần đã decode khi hợp lệ (kể cả mã cũ). */
  parts: ProductCodeParts | null;
  /** Mã cũ M*-xX chưa có vùng, cần migrate. */
  legacy: boolean;
  /** Mã chuẩn hóa theo định dạng hiện hành khi decode được. */
  normalized: string | null;
  error: string | null;
}

/** Validate mã: đúng định dạng, chữ dịch vụ và vùng có trong bảng. */
export function validateProductCode(code: string | null | undefined): ProductCodeValidation {
  const legacy = isLegacyProductCode(code);
  const parts = parseProductCode(code);
  if (!parts) {
    return {
      valid: false, parts: null, legacy,
      normalized: null,
      error: typeof code === 'string' && code.trim()
        ? `invalid product code: ${code}`
        : 'empty product code',
    };
  }
  return {
    valid: !legacy,
    parts,
    legacy,
    normalized: formatProductCode(parts),
    error: legacy ? 'legacy product code without region, migration required' : null,
  };
}

/** Tên ngắn dùng chung cho mọi mã định danh sản phẩm. */
export const encodeId = encodeProductCode;
export const decodeId = decodeProductCode;
export const validateId = validateProductCode;
