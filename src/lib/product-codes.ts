/**
 * Mã sản phẩm micahost — nguồn sự thật duy nhất (quy luật cấm hardcode).
 *
 * Định dạng: `M*-xX`
 *   M  = Micahost (cố định)
 *   *  = chữ dịch vụ (G game, C code/bot, H hosting ứng dụng, V VPS)
 *   x  = mã nhóm sản phẩm trong dịch vụ (một chữ số 0–9)
 *   X  = thứ tự trong nhóm (một chữ số 0–9, tối đa 10 sản phẩm/nhóm)
 *
 * Ví dụ: MG-01 = dịch vụ game, nhóm 0, thứ tự 1.
 *
 * Mã được cấp một lần và lưu bền trong `catalog_products.product_code`;
 * đổi tên/giá/cấu hình không đổi mã. Module này chỉ định nghĩa định dạng,
 * bảng chữ dịch vụ, cách xác định nhóm và bộ cấp mã trống tiếp theo —
 * không nơi nào khác được tự ghép chuỗi mã.
 */

export const PRODUCT_CODE_PATTERN = /^M([GCHV])-([0-9])([0-9])$/;

export type ProductServiceLetter = 'G' | 'C' | 'H' | 'V';

export interface ProductCodeParts {
  service: ProductServiceLetter;
  group: number;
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
  const { service, group, order } = parts;
  if (!/^[GCHV]$/.test(service)
    || !Number.isInteger(group) || group < 0 || group > 9
    || !Number.isInteger(order) || order < 0 || order > 9) {
    throw new Error(`invalid product code parts: ${service}-${group}${order}`);
  }
  return `M${service}-${group}${order}`;
}

export function parseProductCode(code: string | null | undefined): ProductCodeParts | null {
  const match = typeof code === 'string' ? PRODUCT_CODE_PATTERN.exec(code.trim().toUpperCase()) : null;
  if (!match) return null;
  return {
    service: match[1] as ProductServiceLetter,
    group: Number(match[2]),
    order: Number(match[3]),
  };
}

export function isProductCode(code: string | null | undefined): boolean {
  return parseProductCode(code) !== null;
}

/**
 * Cấp mã trống đầu tiên trong nhóm của sản phẩm. Nếu nhóm đã đầy
 * (10 sản phẩm), tràn sang nhóm trống tiếp theo trong cùng dịch vụ;
 * hết cả 100 mã của dịch vụ thì ném lỗi rõ ràng thay vì trùng mã.
 */
export function nextProductCode(existing: Iterable<string | null | undefined>, input: ProductCodeInput): string {
  const service = productServiceLetter(input);
  const taken = new Set<string>();
  for (const code of existing) {
    const parsed = parseProductCode(code);
    if (parsed) taken.add(formatProductCode(parsed));
  }
  const startGroup = productGroup(input);
  for (let offset = 0; offset <= 9; offset += 1) {
    const group = (startGroup + offset) % 10;
    for (let order = 0; order <= 9; order += 1) {
      const candidate = formatProductCode({ service, group, order });
      if (!taken.has(candidate)) return candidate;
    }
  }
  throw new Error(`product code space exhausted for service M${service}`);
}

/** Nhãn đọc nhanh cho nhân viên: "MG-01 · Server game · nhóm 0 · thứ tự 1". */
export function describeProductCode(code: string | null | undefined, lang: 'vi' | 'en' = 'vi'): string | null {
  const parsed = parseProductCode(code);
  if (!parsed) return null;
  const label = PRODUCT_SERVICE_LABELS[parsed.service][lang];
  return lang === 'en'
    ? `${formatProductCode(parsed)} · ${label} · group ${parsed.group} · #${parsed.order}`
    : `${formatProductCode(parsed)} · ${label} · nhóm ${parsed.group} · thứ tự ${parsed.order}`;
}
