/**
 * GSP licensing guardrails (docs/licensing.md).
 *
 * "GSP" = game server provider: Micahost charging money to host a game
 * server. Whether that is allowed depends on each publisher's terms, and
 * the answers differ per game — Factorio's terms expressly allow a
 * commercial headless-server service, Minecraft/Rust/Garry's Mod/Project
 * Zomboid allow charging under their publishers' conditions, Valheim/
 * ARK Evolved/7 Days to Die/V Rising forbid rent/commercial use without
 * consent, Terraria/Core Keeper/Palworld/Satisfactory have no clear
 * commercial hosting permission we could verify, and FiveM/CS2/DayZ/Sons
 * of the Forest are held pending their own terms review.
 *
 * This registry is the single source of truth for the sale guardrails
 * (publish, catalog save, order, session, waitlist, interest). Each game
 * egg mirrors its status in a `gsp:<status>` tag for the storefront and
 * PTDL export; a test keeps tag and registry in sync. Changing a game's
 * status means editing both after re-checking the publisher's terms —
 * there is deliberately no admin override: a quota override must never
 * bypass a licensing hold.
 *
 * This is an operational guardrail, not legal advice. Statuses record
 * what the publisher's public terms said when checked (see
 * docs/licensing.md for sources); they do not claim a game is
 * "license-clean" beyond that.
 */

export type GspStatus =
  /** Publisher terms expressly allow commercial server hosting. */
  | 'allowed'
  /** Charging is allowed only while the publisher's conditions hold. */
  | 'allowed-conditions'
  /** Terms forbid rent/commercial use without prior written consent. */
  | 'consent-required'
  /** No clear commercial-hosting permission found in publisher terms. */
  | 'unverified'
  /** Held from managed sale pending terms/technical review. */
  | 'held'
  /** Not reviewed yet. Sellable only with an admin warning, never
   *  presented to customers as reviewed or license-clean. */
  | 'unreviewed';

export type GspInterestPolicy =
  /** Interest counts toward the precommit gate like any other plan. */
  | 'normal'
  /** Interest may be registered as a demand signal while consent /
   *  verification is pending, but it must NOT count toward the node
   *  precommit gate and must not be notified until the game is sellable
   *  and published. */
  | 'demand-only'
  /** No interest registration: the game is not being prepared for sale. */
  | 'closed';

export interface GspPolicy {
  status: GspStatus;
  /** May a product for this game be published / ordered / session-booked? */
  sellable: boolean;
  interest: GspInterestPolicy;
  /** Short VI label for storefront chips (EN lives in surfaces-en). */
  labelVi: string;
  /** Plain VI customer notice (EN lives in surfaces-en). */
  noticeVi: string;
  /** VI admin reason: why blocked/warned and what unblocks it. */
  adminReasonVi: string;
}

export const GSP_POLICIES: Record<GspStatus, GspPolicy> = {
  allowed: {
    status: 'allowed',
    sellable: true,
    interest: 'normal',
    labelVi: 'Nhà phát hành cho phép bán hosting',
    noticeVi: 'Điều khoản của nhà phát hành cho phép dùng bản server headless miễn phí để chạy dịch vụ thương mại cho người chơi.',
    adminReasonVi: 'Điều khoản nhà phát hành cho phép bán hosting thương mại (kiểm chứng trong docs/licensing.md).',
  },
  'allowed-conditions': {
    status: 'allowed-conditions',
    sellable: true,
    interest: 'normal',
    labelVi: 'Bán được theo điều kiện của nhà phát hành',
    noticeVi: 'Thu tiền server được phép khi giữ đúng điều kiện của nhà phát hành cho game này; Micahost không bán lợi thế pay-to-win mặc định.',
    adminReasonVi: 'Chỉ bán khi giữ đúng điều kiện của nhà phát hành cho game này. Xem docs/licensing.md.',
  },
  'consent-required': {
    status: 'consent-required',
    sellable: false,
    interest: 'demand-only',
    labelVi: 'Chưa mở bán — chờ đồng ý của nhà phát hành',
    noticeVi: 'Chưa mở bán: điều khoản của nhà phát hành không cho thuê/dùng thương mại khi chưa có đồng ý bằng văn bản. Bạn vẫn đăng ký quan tâm được để Micahost biết nhu cầu; chưa thu tiền, không giữ chỗ, và chỉ báo khi thật sự mở bán được.',
    adminReasonVi: 'EULA cấm rent/commercial use khi chưa có prior written consent: không xuất bản/đặt hàng/thuê buổi. Chỉ mở khi có đồng ý bằng văn bản rồi đổi trạng thái trong server/gsp-licensing.ts + tag egg.',
  },
  unverified: {
    status: 'unverified',
    sellable: false,
    interest: 'demand-only',
    labelVi: 'Chưa mở bán — đang xác nhận quyền bán',
    noticeVi: 'Chưa mở bán: Micahost chưa xác nhận được điều khoản bán hosting của nhà phát hành nên chưa bán game này. Bạn vẫn đăng ký quan tâm được để Micahost biết nhu cầu; chưa thu tiền, không giữ chỗ, và chỉ báo khi thật sự mở bán được.',
    adminReasonVi: 'Chưa xác nhận được quyền bán hosting thương mại trong điều khoản nhà phát hành (không phải "sạch giấy phép"): không xuất bản/đặt hàng/thuê buổi tới khi kiểm chứng xong rồi đổi trạng thái trong server/gsp-licensing.ts + tag egg.',
  },
  held: {
    status: 'held',
    sellable: false,
    interest: 'closed',
    labelVi: 'Chưa mở bán',
    noticeVi: 'Chưa mở bán: game này đang tạm giữ khỏi danh mục bán của Micahost trong lúc rà soát điều khoản/kỹ thuật, nên chưa nhận đăng ký quan tâm.',
    adminReasonVi: 'Đang giữ khỏi bán quản lý (held) chờ rà soát điều khoản/kỹ thuật: không xuất bản/đặt hàng/thuê buổi/đăng ký quan tâm. Mở lại bằng cách đổi trạng thái trong server/gsp-licensing.ts + tag egg sau rà soát.',
  },
  unreviewed: {
    status: 'unreviewed',
    sellable: true,
    interest: 'normal',
    labelVi: 'Chưa rà soát điều khoản bán hosting',
    noticeVi: '',
    adminReasonVi: 'Chưa rà soát điều khoản bán hosting thương mại của nhà phát hành: nên kiểm chứng trước khi mở bán (docs/licensing.md).',
  },
};

export interface GspRegistryEntry {
  status: GspStatus;
  /** Publisher whose terms decide this. */
  publisher: string;
  /** One-line basis, no legal conclusion beyond the cited terms. */
  basis: string;
  /** Primary terms URL checked (see docs/licensing.md). */
  sourceUrl: string;
  /** Per-game admin warning (conditions differ per publisher). */
  adminWarningVi?: string;
  checkedAt: string;
}

/**
 * Reviewed games only. A game egg absent here is `unreviewed`.
 * Checked 2026-12-27 against the primary terms in docs/licensing.md.
 */
export const GSP_REGISTRY: Record<string, GspRegistryEntry> = {
  factorio: {
    status: 'allowed',
    publisher: 'Wube Software',
    basis: 'Terms expressly allow using the free headless server to run a commercial service providing servers to players (Wube may ask for cessation if an issue arises).',
    sourceUrl: 'https://www.factorio.com/terms-of-service',
    checkedAt: '2026-12-27',
  },
  'minecraft-paper': {
    status: 'allowed-conditions',
    publisher: 'Mojang / Microsoft',
    basis: 'EULA bars commercial use without permission; Usage Guidelines grant hosting/charging permission under conditions (same access price for everyone, genuine paid copies, own/control the server, no pay-to-win defaults).',
    sourceUrl: 'https://www.minecraft.net/en-us/eula',
    adminWarningVi: 'Chỉ bán khi giữ điều kiện Mojang: giá truy cập như nhau cho mọi người, online-mode/tài khoản thật, không mặc định pay-to-win. Xem docs/licensing.md.',
    checkedAt: '2026-12-27',
  },
  'minecraft-modded': {
    status: 'allowed-conditions',
    publisher: 'Mojang / Microsoft',
    basis: 'Same Minecraft EULA + Usage Guidelines conditions as minecraft-paper; mod licenses are separate and remain the operator\'s responsibility.',
    sourceUrl: 'https://www.minecraft.net/en-us/eula',
    adminWarningVi: 'Chỉ bán khi giữ điều kiện Mojang: giá truy cập như nhau cho mọi người, online-mode/tài khoản thật, không mặc định pay-to-win. Xem docs/licensing.md.',
    checkedAt: '2026-12-27',
  },
  'minecraft-bedrock': {
    status: 'allowed-conditions',
    publisher: 'Mojang / Microsoft',
    basis: 'Same Minecraft EULA + Usage Guidelines conditions as minecraft-paper (official Bedrock dedicated server).',
    sourceUrl: 'https://www.minecraft.net/en-us/eula',
    adminWarningVi: 'Chỉ bán khi giữ điều kiện Mojang: giá truy cập như nhau cho mọi người, online-mode/tài khoản thật, không mặc định pay-to-win. Xem docs/licensing.md.',
    checkedAt: '2026-12-27',
  },
  valheim: {
    status: 'consent-required',
    publisher: 'Coffee Stain Publishing (Iron Gate)',
    basis: 'EULA 5.2.1 forbids share/rent/resell or commercial use; 5.2.4 forbids public/commercial use without prior written consent. Sell only when consent is confirmed.',
    sourceUrl: 'https://www.valheim.com/eula/',
    checkedAt: '2026-12-27',
  },
  terraria: {
    status: 'unverified',
    publisher: 'Re-Logic',
    basis: 'No clear commercial-hosting permission found in Re-Logic terms we could verify; tModLoader terms cover tModLoader itself, not Terraria commercial hosting. Not license-clean.',
    sourceUrl: 'https://re-logic.com/terms-of-use',
    checkedAt: '2026-12-27',
  },
  'core-keeper': {
    status: 'unverified',
    publisher: 'Pugstorm / Fireshine Games',
    basis: 'Dedicated server tool is free/anonymous, but no clear commercial-hosting permission found in publisher terms we could verify. Not license-clean.',
    sourceUrl: '', // no primary commercial-hosting terms verified
    checkedAt: '2026-12-27',
  },
  fivem: {
    status: 'held',
    publisher: 'Rockstar / Cfx.re',
    basis: 'Creator Platform License + authorized-host rules: only authorized hosts may sell FiveM servers and monetization is restricted (Tebex-only etc.). Held until Micahost is an authorized host / terms reviewed.',
    sourceUrl: 'https://fivem.net/terms',
    checkedAt: '2026-12-27',
  },
  cs2: {
    status: 'held',
    publisher: 'Valve',
    basis: 'Held pending GSLT/commercial-hosting terms review (GSLT token alone is not a commercial hosting permission we have verified).',
    sourceUrl: '', // held pending review; GSLT terms not yet verified as commercial permission
    checkedAt: '2026-12-27',
  },
  dayz: {
    status: 'held',
    publisher: 'Bohemia Interactive',
    basis: 'DayZ Server EULA: non-commercial use only, no rent/resell/commercial use without permission; monetisation needs Bohemia approval. Held until permission path is confirmed.',
    sourceUrl: 'https://store.steampowered.com/eula/223350_eula_0',
    checkedAt: '2026-12-27',
  },
  'sons-of-the-forest': {
    status: 'held',
    publisher: 'Endnight Games',
    basis: 'Held pending commercial-hosting terms review; Windows-only server via Wine is also unverified in Micahost.',
    sourceUrl: '', // held pending review; no primary terms verified yet
    checkedAt: '2026-12-27',
  },
  // Round 2 (2026-12-27): remaining catalog games reviewed.
  rust: {
    status: 'allowed-conditions',
    publisher: 'Facepunch Studios',
    basis: 'Community Server and Hosting Guidelines (updated 2025-07-15): community servers may be monetised, incl. charging a fee/subscription for use, while fairly labelled unofficial, Facepunch DLC stays freely accessible to owners and is never granted to non-owners, and the underlying game is not distributed. Permission is at Facepunch discretion and may be withdrawn.',
    sourceUrl: 'https://facepunch.com/legal/servers',
    adminWarningVi: 'Chỉ bán theo điều kiện Facepunch: ghi rõ server không chính thức, không chặn DLC của người đã mua và không cấp DLC cho người chưa mua, không phân phối game gốc. Xem docs/licensing.md.',
    checkedAt: '2026-12-27',
  },
  'garrys-mod': {
    status: 'allowed-conditions',
    publisher: 'Facepunch Studios',
    basis: 'Same Facepunch Community Server and Hosting Guidelines as rust (Garry\'s Mod is named in them): monetising community servers incl. fee/subscription is allowed under the unofficial-labelling and DLC conditions. The customer GSLT token (license:gslt) is a separate Steam requirement, not itself the hosting permission.',
    sourceUrl: 'https://facepunch.com/legal/servers',
    adminWarningVi: 'Chỉ bán theo điều kiện Facepunch: ghi rõ server không chính thức, không chặn/cấp sai DLC, không phân phối game gốc; khách vẫn cần GSLT token riêng. Xem docs/licensing.md.',
    checkedAt: '2026-12-27',
  },
  'project-zomboid': {
    status: 'allowed-conditions',
    publisher: 'The Indie Stone',
    basis: 'Terms section 4.1: a server owner charging those who play on it is fine; 4.2: no charging for specific items/mods/gameplay made exclusively for that server and, beyond server access, no monetising any aspect of the game. Relied on that specific server clause, not the general commercial-use rule; ask The Indie Stone if in doubt.',
    sourceUrl: 'https://store.steampowered.com//eula/108600_eula_1',
    adminWarningVi: 'Chỉ thu tiền truy cập/hosting server theo điều khoản The Indie Stone: không bán item/mod/gameplay độc quyền cho server, không pay-to-win. Xem docs/licensing.md.',
    checkedAt: '2026-12-27',
  },
  palworld: {
    status: 'unverified',
    publisher: 'Pocketpair',
    basis: 'No clear commercial-hosting/server-monetisation permission found in Pocketpair terms we could verify; the EULA licenses personal, non-commercial use and does not address paid hosting. Not license-clean; ask Pocketpair in writing before selling.',
    sourceUrl: 'https://eula.pocketpair.jp/palworld',
    checkedAt: '2026-12-27',
  },
  satisfactory: {
    status: 'unverified',
    publisher: 'Coffee Stain Studios / Publishing',
    basis: 'Dedicated server tool is free/anonymous, but no clear commercial-hosting permission found in Coffee Stain terms we could verify (a partner rent-a-server link is not a general permission we have verified). Not license-clean.',
    sourceUrl: '', // no primary commercial-hosting terms verified
    checkedAt: '2026-12-27',
  },
  'ark-evolved': {
    status: 'consent-required',
    publisher: 'Studio Wildcard',
    basis: 'Terms/EULA grant a personal, non-transferable licence and state you may not rent, lease or lend the Software Product; no commercial-hosting permission verified. Sell only with written consent from Studio Wildcard.',
    sourceUrl: 'https://playark.com/ark-survival-evolved-terms-of-use/',
    checkedAt: '2026-12-27',
  },
  '7-days-to-die': {
    status: 'consent-required',
    publisher: 'The Fun Pimps',
    basis: 'EULA (updated 2025-11-04): personal non-commercial use, no commercially exploiting the Software, no rent/lease/sell without express prior written consent; server donations are allowed but server owners may not charge. Sell only with written consent.',
    sourceUrl: 'https://7daystodie.com/eula',
    checkedAt: '2026-12-27',
  },
  'v-rising': {
    status: 'consent-required',
    publisher: 'Stunlock Studios',
    basis: 'EULA (updated 2026-04-15): personal entertainment licence; section 7(a) bars using the Services commercially or for a third party\'s benefit except as the EULA permits, and no paid-hosting permission is granted. Sell only with written consent. (Wine runtime is separately unverified.)',
    sourceUrl: 'https://store.steampowered.com//eula/1604030_eula_1',
    checkedAt: '2026-12-27',
  },
};

const GSP_STATUSES = new Set<string>(Object.keys(GSP_POLICIES));

export function isGspStatus(value: string): value is GspStatus {
  return GSP_STATUSES.has(value);
}

/** Status for an egg id; unknown/custom game products are unreviewed. */
export function gspStatusForEggId(eggId: string | null | undefined): GspStatus {
  if (!eggId) return 'unreviewed';
  return GSP_REGISTRY[eggId]?.status ?? 'unreviewed';
}

/** Status from egg tags (`gsp:<status>`), null when the tag is absent/bad. */
export function gspStatusFromTags(tags: string[] | null | undefined): GspStatus | null {
  const raw = tags?.find((tag) => tag.startsWith('gsp:'))?.slice(4) ?? '';
  return isGspStatus(raw) ? raw : null;
}

export function gspPolicyForEggId(eggId: string | null | undefined): GspPolicy {
  return GSP_POLICIES[gspStatusForEggId(eggId)];
}

export function isGspSellable(eggId: string | null | undefined): boolean {
  return gspPolicyForEggId(eggId).sellable;
}

/**
 * Admin block reason for publishing/ordering a non-sellable game, or null
 * when sellable. `name` is the product/game name shown to the admin.
 */
export function gspBlockReasonVi(eggId: string | null | undefined, name?: string): string | null {
  const policy = gspPolicyForEggId(eggId);
  if (policy.sellable) return null;
  const prefix = name ? `${name}: ` : '';
  return `${prefix}bị chặn giấy phép — ${policy.labelVi.toLowerCase()}. ${policy.adminReasonVi} Không có override cho chặn giấy phép.`;
}

/** Admin warning for sellable-but-flagged games (conditions/unreviewed). */
export function gspWarningVi(eggId: string | null | undefined): string | null {
  const policy = gspPolicyForEggId(eggId);
  if (!policy.sellable) return null;
  if (policy.status === 'allowed') return null;
  return (eggId ? GSP_REGISTRY[eggId]?.adminWarningVi : undefined) ?? policy.adminReasonVi;
}

/* Round9: gate/quota scans call this per waitlist/interest/service
   row with the same handful of product provision_config strings —
   JSON.parse per row was the cost. Bounded memo keyed by the raw
   string (oversized configs are never cached). */
const eggIdCache = new Map<string, string>();
const EGG_ID_CACHE_CAP = 256;

/** Egg id from a provision_config JSON string/object, '' when absent. */
export function eggIdFromProvisionConfig(raw: unknown): string {
  if (typeof raw === 'string' && raw.length <= 8192) {
    const cached = eggIdCache.get(raw);
    if (cached !== undefined) return cached;
    const value = eggIdFromProvisionConfigUncached(raw);
    if (eggIdCache.size >= EGG_ID_CACHE_CAP) {
      const oldest = eggIdCache.keys().next().value;
      if (oldest !== undefined) eggIdCache.delete(oldest);
    }
    eggIdCache.set(raw, value);
    return value;
  }
  return eggIdFromProvisionConfigUncached(raw);
}

function eggIdFromProvisionConfigUncached(raw: unknown): string {
  let cfg: Record<string, unknown> = {};
  if (typeof raw === 'string') {
    try { cfg = JSON.parse(raw || '{}') ?? {}; } catch { cfg = {}; }
  } else if (raw && typeof raw === 'object') {
    cfg = raw as Record<string, unknown>;
  }
  for (const candidate of [cfg.eggId, cfg.codeEggId]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().toLowerCase();
    }
  }
  return '';
}
