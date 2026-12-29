/**
 * Catalog game hot VN — đọc trực tiếp Mica Egg trong `eggs/*.mica.json`.
 *
 * Egg là nguồn sự thật duy nhất cho cấu hình (preset, cổng, icon/màu, cờ
 * tính năng). Metadata hiển thị thêm (thể loại, số người, auto-sleep,
 * session-rental, license) mã hoá trong `mica.tags` theo tiền tố
 * `genre:` / `players:` / `sleep:` / `session:` / `license:` / `tier:` /
 * `steam:` / `gsp:` (trạng thái bán thương mại, server/gsp-licensing.ts)
 * để không phát minh schema mới — xem docs/games-catalog.md + docs/licensing.md.
 * Module này chỉ giữ thứ tự hiển thị + câu giới thiệu ngắn cho storefront.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { validateMicaEgg, type MicaEgg } from './mica-egg';
import {
  getPricingConfig,
  monthlyPublishWarning,
  parseRamGb,
  payByPlayHourlyVnd,
  sessionPriceForRamVnd,
  suggestedMonthlyPriceVnd,
  type PricingConfig,
} from './pricing';
import {
  GSP_POLICIES,
  gspBlockReasonVi,
  gspStatusForEggId,
  gspWarningVi,
  type GspStatus,
} from './gsp-licensing';

export type { GspStatus } from './gsp-licensing';

export interface GameCatalogEntry {
  egg: MicaEgg;
  slug: string;
  title: string;
  blurb: string;
  genre: string;
  genreLabel: string;
  playersLabel: string;
  maxPlayers: number;
  sleep: string;
  sleepLabel: string;
  session: string;
  sessionLabel: string;
  license: string;
  licenseLabel: string | null;
  /** GSP commercial-sale status (server/gsp-licensing.ts, egg tag gsp:*). */
  gspStatus: GspStatus;
  /** VI chip label; null for unreviewed (admin-only flag, no customer claim). */
  gspLabel: string | null;
  /** Plain VI customer notice; null when there is nothing to disclose. */
  gspNotice: string | null;
  /** False = must not be published/ordered/session-booked (licensing hold). */
  gspSellable: boolean;
  tier: 'top' | 'second';
  steamApp: string | null;
}

const GENRE_LABELS: Record<string, string> = {
  sandbox: 'Sandbox',
  survival: 'Sinh tồn',
  fps: 'Bắn súng',
  roleplay: 'Roleplay',
  factory: 'Xây dựng / nhà máy',
};

const SLEEP_LABELS: Record<string, string> = {
  query: 'Tự ngủ tốt (đếm người qua query)',
  log: 'Tự ngủ được (đếm người qua log console)',
  'rest-api': 'Tự ngủ được qua REST API (cân nhắc base/Pal)',
  rcon: 'Tự ngủ tốt (hỏi người qua RCON, auto-pause)',
  'txadmin-http': 'Cân nhắc tự ngủ (txAdmin/DB roleplay)',
  'query-caution': 'Cân nhắc tự ngủ (thế giới vẫn vận hành)',
  'telnet-caution': 'Cân nhắc tự ngủ (thời gian/horde vẫn trôi)',
  'https-api-caution': 'Cân nhắc tự ngủ (nhà máy vẫn chạy)',
  none: 'Không tự ngủ (raid/wipe vẫn diễn ra)',
};

const SESSION_LABELS: Record<string, string> = {
  yes: 'Thuê theo buổi: hợp',
  caution: 'Thuê theo buổi: cân nhắc',
  no: 'Thuê theo buổi: không hợp',
};

const LICENSE_LABELS: Record<string, string> = {
  gslt: 'Cần GSLT token Steam (miễn phí)',
  'fivem-key': 'Cần license key Cfx.re (miễn phí tới giới hạn slot)',
  'steam-own-game': 'Cần tài khoản Steam sở hữu game để tải server',
  eula: 'Chấp nhận EULA Minecraft khi tạo server',
};

/** Thứ tự + giới thiệu storefront. Egg không có trong danh sách vẫn hiện ở cuối. */
const DISPLAY: Array<{ id: string; title: string; blurb: string }> = [
  { id: 'minecraft-paper', title: 'Minecraft Java — Paper/Folia/Purpur', blurb: 'SMP plugin, thêm Geyser để điện thoại Bedrock vào cùng world.' },
  { id: 'minecraft-modded', title: 'Minecraft Modded', blurb: 'Mặc định Fabric (Forge/NeoForge theo gói/công thức) cho modpack — cả nhóm cài đúng mod như server.' },
  { id: 'minecraft-bedrock', title: 'Minecraft Bedrock', blurb: 'Server chính thức cho điện thoại, Windows và console, nhẹ hơn bản Java.' },
  { id: 'terraria', title: 'Terraria / tModLoader', blurb: 'Mặc định Terraria vanilla; tModLoader (Calamity) theo gói/công thức.' },
  { id: 'palworld', title: 'Palworld', blurb: 'Bắt Pal, xây base co-op; cần nhiều RAM.' },
  { id: 'rust', title: 'Rust', blurb: 'Survival PvP theo chu kỳ wipe hàng tháng, plugin Oxide/Carbon.' },
  { id: 'ark-evolved', title: 'ARK: Survival Evolved', blurb: 'Thuần hóa khủng long, cluster nhiều map; RAM tính theo map.' },
  { id: 'valheim', title: 'Valheim', blurb: 'Co-op Viking tối đa 10 người trong world riêng.' },
  { id: 'project-zomboid', title: 'Project Zomboid', blurb: 'Sinh tồn zombie Build 42, mod qua Workshop, Knox County.' },
  { id: 'cs2', title: 'Counter-Strike 2', blurb: 'Server 5v5/retake/community, tick 64 + subtick, cần GSLT token.' },
  { id: 'fivem', title: 'FiveM Roleplay', blurb: 'GTA V roleplay với txAdmin, ESX/Qbox và MariaDB.' },
  { id: 'garrys-mod', title: "Garry's Mod", blurb: 'DarkRP, TTT, Prop Hunt; addon qua Workshop.' },
  { id: 'dayz', title: 'DayZ', blurb: 'Chernarus, persistence, BattlEye; tự restart định kỳ trong panel.' },
  { id: '7-days-to-die', title: '7 Days to Die', blurb: 'Xây base chống horde đêm thứ bảy, map RWG theo RAM.' },
  { id: 'satisfactory', title: 'Satisfactory', blurb: 'Nhà máy tự động hóa chạy 24/7 kể cả khi cả nhóm offline.' },
  { id: 'factorio', title: 'Factorio', blurb: 'Headless, Space Age; megabase tính theo UPS.' },
  { id: 'v-rising', title: 'V Rising', blurb: 'Ma cà rồng xây lâu đài (Windows-only, chạy Wine trên Linux).' },
  { id: 'sons-of-the-forest', title: 'Sons of the Forest', blurb: 'Co-op kinh dị tối đa 8 người (Windows-only, chạy Wine).' },
  { id: 'core-keeper', title: 'Core Keeper', blurb: 'Đào hầm, xây base 2D tối đa 8 người, vào bằng Game ID.' },
];

function eggsDir(): string | null {
  // import.meta.dir có ở Bun nhưng undefined khi Astro/Vite SSR chạy bằng Node.
  const metaDir = (import.meta as { dir?: string }).dir;
  const candidates = [
    resolve(process.cwd(), 'eggs'),
    ...(metaDir ? [join(metaDir, '..', 'eggs'), join(metaDir, '..', '..', 'eggs')] : []),
  ];
  return candidates.find((dir) => existsSync(dir)) ?? null;
}

let cache: MicaEgg[] | null = null;

/** Nạp mọi egg game (bỏ egg bot/web), đã validate; egg lỗi bị loại kèm cảnh báo. */
export function loadGameEggs(force = false): MicaEgg[] {
  if (cache && !force) return cache;
  const dir = eggsDir();
  if (!dir) return [];
  const eggs: MicaEgg[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.mica.json')).sort()) {
    try {
      const egg = JSON.parse(readFileSync(join(dir, file), 'utf8')) as MicaEgg;
      if (egg.mica?.category !== 'game' && egg.mica?.category !== 'minecraft') continue;
      const errors = validateMicaEgg(egg);
      if (errors.length) {
        console.warn(`[games-catalog] bỏ qua ${file}: ${errors.join('; ')}`);
        continue;
      }
      /* Security round5: duplicate egg ids diverged — gameCatalog's
         Map kept the last file, gameEggById's find kept the first,
         so storefront and provisioning could run different eggs.
         First file wins everywhere; later duplicates are dropped. */
      if (eggs.some((existing) => existing.id === egg.id)) {
        console.warn(`[games-catalog] bỏ qua ${file}: trùng id ${egg.id}`);
        continue;
      }
      eggs.push(egg);
    } catch (error) {
      console.warn(`[games-catalog] không đọc được ${file}:`, error);
    }
  }
  cache = eggs;
  return eggs;
}

const tagValue = (egg: MicaEgg, prefix: string) =>
  egg.mica.tags.find((tag) => tag.startsWith(`${prefix}:`))?.slice(prefix.length + 1) ?? '';

export function gameCatalog(): GameCatalogEntry[] {
  const byId = new Map(loadGameEggs().map((egg) => [egg.id, egg]));
  const ordered = [
    ...DISPLAY.map((d) => ({ ...d, egg: byId.get(d.id) })).filter((d) => d.egg),
    ...[...byId.values()]
      .filter((egg) => !DISPLAY.some((d) => d.id === egg.id))
      .map((egg) => ({ id: egg.id, title: egg.name, blurb: egg.description, egg })),
  ] as Array<{ id: string; title: string; blurb: string; egg: MicaEgg }>;

  return ordered.map(({ title, blurb, egg }) => {
    const genre = tagValue(egg, 'genre') || 'survival';
    const players = tagValue(egg, 'players');
    const maxPlayers = Number(players.split('-').pop()) || 0;
    const sleep = tagValue(egg, 'sleep') || 'none';
    const session = tagValue(egg, 'session') || 'caution';
    const license = tagValue(egg, 'license') || 'none';
    const gspStatus = gspStatusForEggId(egg.id);
    const gsp = GSP_POLICIES[gspStatus];
    return {
      egg,
      slug: egg.id,
      title,
      blurb,
      genre,
      genreLabel: GENRE_LABELS[genre] ?? genre,
      playersLabel: players ? `${players.replace('-', '–')} người` : '',
      maxPlayers,
      sleep,
      sleepLabel: SLEEP_LABELS[sleep] ?? sleep,
      session,
      sessionLabel: SESSION_LABELS[session] ?? session,
      license,
      licenseLabel: LICENSE_LABELS[license] ?? null,
      gspStatus,
      gspLabel: gspStatus === 'unreviewed' ? null : gsp.labelVi,
      gspNotice: gsp.noticeVi || null,
      gspSellable: gsp.sellable,
      tier: tagValue(egg, 'tier') === 'second' ? 'second' : 'top',
      steamApp: tagValue(egg, 'steam') || null,
    };
  });
}

/**
 * Bughunt50: the shipped player-slot default for a game, derived from
 * the egg itself. Comp18 said "no per-plan slot cap" without naming
 * the default a buyer actually receives: startup-arg games (CS2 10,
 * Palworld 16, Rust 50…) keep that number until a recipe/plan config
 * sets MAX_PLAYERS at provisioning — the panel has no startup-variable
 * editor — while template/config games start at the template value
 * and can be edited in the panel file manager. Minecraft Java has no
 * MAX_PLAYERS variable; the game default is 20 in server.properties.
 *
 * Bughunt51: a MAX_PLAYERS variable that neither the startup command
 * nor a config template consumes (7DTD, Core Keeper, Zomboid,
 * V-Rising) presets nothing — the game ships its own default and a
 * plan/recipe env value never reaches it. Mode 'unwired' must not
 * print the egg number as a shipped default. Valheim's 10 is a hard
 * game cap ('fixed'), not a config-editable default.
 */
export type SlotMode = 'startup' | 'config' | 'unwired' | 'fixed';
export interface SlotInfo { defaultMax: number; mode: SlotMode }

export function defaultSlotInfo(egg: MicaEgg): SlotInfo | null {
  const variable = egg.variables.find((v) => v.envVariable === 'MAX_PLAYERS');
  if (variable) {
    const defaultMax = Number(variable.defaultValue);
    if (!Number.isInteger(defaultMax) || defaultMax < 1) return null;
    const templates = JSON.stringify(egg.mica.files?.templates ?? {});
    const mode: SlotMode = egg.startup.includes('{{MAX_PLAYERS}}') ? 'startup'
      : templates.includes('{{MAX_PLAYERS}}') ? 'config'
      : 'unwired';
    return { defaultMax, mode };
  }
  if (egg.id === 'minecraft-paper' || egg.id === 'minecraft-modded') {
    return { defaultMax: 20, mode: 'config' };
  }
  if (egg.id === 'valheim') return { defaultMax: 10, mode: 'fixed' };
  return null;
}

/** Ux17: plain shipped-slot label for cards/hero/panel, next to any
 *  player-range guidance (the range alone read as the slot sold). */
export function slotDefaultText(info: SlotInfo | null, lang: string): string | null {
  if (!info) return null;
  if (lang === 'en') {
    if (info.mode === 'unwired') {
      return 'Player maximum is set by the game config file; Micahost does not preset it';
    }
    if (info.mode === 'fixed') return `Max ${info.defaultMax} players (game limit)`;
    return info.mode === 'startup'
      ? `Ships with max ${info.defaultMax} players, set at provisioning`
      : `Ships with max ${info.defaultMax} players, editable in the config file`;
  }
  if (info.mode === 'unwired') {
    return 'Số người tối đa do tệp cấu hình của game quyết định; Micahost không đặt sẵn';
  }
  if (info.mode === 'fixed') return `Tối đa ${info.defaultMax} người (giới hạn của game)`;
  return info.mode === 'startup'
    ? `Cấp phát mặc định tối đa ${info.defaultMax} người, đặt lúc cấp phát`
    : `Cấp phát mặc định tối đa ${info.defaultMax} người, sửa trong tệp cấu hình`;
}

/**
 * Bughunt51: the slot maximum a provisioned service actually got.
 * A plan/recipe MAX_PLAYERS env value only counts when the egg
 * consumes it (startup arg or config template); for Paper/Valheim/
 * unwired eggs the env never reaches the game, so the shipped/game
 * value stands and unwired/null eggs report no number at all.
 */
export function slotInfoForEgg(
  egg: MicaEgg | null | undefined,
  env: Record<string, string>,
): { max: number; mode: SlotMode; fromPlan: boolean } | null {
  if (!egg) return null;
  const info = defaultSlotInfo(egg);
  if (!info || info.mode === 'unwired') return null;
  const wired = egg.variables.some((v) => v.envVariable === 'MAX_PLAYERS')
    && (info.mode === 'startup' || info.mode === 'config');
  const planned = Number(env.MAX_PLAYERS);
  const fromPlan = wired && Number.isInteger(planned) && planned >= 1
    && planned !== info.defaultMax;
  return {
    max: wired && Number.isInteger(planned) && planned >= 1 ? planned : info.defaultMax,
    mode: info.mode,
    fromPlan,
  };
}

/** Ux17: group-size filter ceiling. Config-editable games can be
 *  raised past the shipped default, so the guidance range stands;
 *  startup-set and fixed-cap games cannot be raised in the panel,
 *  so the shipped/game maximum is the honest ceiling. */
export function effectiveMaxPlayers(egg: MicaEgg, rangeMax: number): number {
  const info = defaultSlotInfo(egg);
  return info?.mode === 'startup' || info?.mode === 'fixed' ? info.defaultMax : rangeMax;
}

/** Short storefront name: "Minecraft Java — Paper/Folia/Purpur" -> "Minecraft Java". */
export const gameShortTitle = (title: string) => title.split(' — ')[0];

/**
 * Comp6 (2026-12-27): entry pricing of the lineup Micahost may actually
 * sell after the GSP licensing rounds, derived from the smallest preset
 * of each sellable game + the live pricing config. Home/games hero copy
 * anchors on this instead of a generic 4GB figure: the sellable entry is
 * Factorio/Garry's Mod 2GB, and a hardcoded anchor both hides that entry
 * and drifts when the pricing config changes. License-held games never
 * contribute a price here.
 */
export function sellableLineupEntry(cfg: PricingConfig = getPricingConfig()) {
  const sellable = gameCatalog().filter(
    (g) => g.gspSellable && g.egg.mica.resourcePresets.length > 0);
  const entries = sellable.map((g) => {
    // Bughunt25: smallest preset by RAM, not by file order — an egg
    // listing presets largest-first must not raise the entry price.
    const ramGb = Math.min(...g.egg.mica.resourcePresets.map((p) => p.ramMb)) / 1024;
    return {
      slug: g.slug,
      shortTitle: gameShortTitle(g.title),
      ramGb,
      hourlyVnd: payByPlayHourlyVnd(ramGb, cfg),
      session3hVnd: sessionPriceForRamVnd(ramGb, 3, cfg),
    };
  });
  const minHourlyVnd = entries.length ? Math.min(...entries.map((e) => e.hourlyVnd)) : 0;
  const minSession3hVnd = entries.length ? Math.min(...entries.map((e) => e.session3hVnd)) : 0;
  return {
    entries,
    minHourlyVnd,
    minSession3hVnd,
    entryTitles: entries.filter((e) => e.hourlyVnd === minHourlyVnd).map((e) => e.shortTitle),
    sellableTitles: entries.map((e) => e.shortTitle),
  };
}

/** Structural subset of a catalog product row (server/shop.ts
 *  CatalogProduct) — kept local so this module stays importable from
 *  shop.ts without a cycle. */
export interface LineupProductLike {
  id: string;
  panel_type: string;
  enabled: number;
  is_template: number;
  monthly_price: number | null;
  ram: string;
  locations?: string[];
  location_remaining?: Record<string, number | null> | null;
  provision_config: {
    billingType?: string;
    eggId?: string;
    dockerImage?: string;
    image?: string;
    session3hPriceVnd?: number;
    hourlyPriceVnd?: number;
  } | null;
}

/**
 * Bughunt25: entry pricing that is actually buyable right now, derived
 * from published catalog products (per-product overrides included) —
 * the comp6 hero anchored on draft preset prices and dropped its
 * "draft" label when ANY plan (even hosting-only, or only Rust 8GB)
 * was published, advertising a live 200 ₫/h / 8.000 ₫ session that
 * nobody could buy. Session-live mirrors listSessionProducts
 * (enabled, non-template, monthly_price > 0, sellable egg, real
 * location, provisionable Docker image — bughunt27: imageless /
 * location-less rows set a live session price nobody could book);
 * hourly-live needs the same. Template/custom/disabled/license-held
 * rows and unreadable RAM never contribute. Null = not live; callers
 * fall back to the draft lineup entry WITH its draft label.
 */
export function liveLineupEntry(
  products: LineupProductLike[],
  cfg: PricingConfig = getPricingConfig(),
) {
  const titles = new Map(
    gameCatalog().filter((g) => g.gspSellable)
      .map((g) => [g.slug, gameShortTitle(g.title)]));
  const posInt = (v: unknown) =>
    Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= 100_000_000
      ? (v as number) : null;
  const session: Array<{ title: string; price: number }> = [];
  const hourly: Array<{ title: string; price: number }> = [];
  for (const p of products) {
    if (p.panel_type !== 'game' || p.enabled !== 1 || p.is_template === 1
      || p.id.startsWith('custom-') || (p.monthly_price ?? 0) <= 0) continue;
    const title = titles.get(p.provision_config?.eggId ?? '');
    const ramGb = parseRamGb(p.ram);
    if (!title || ramGb === null) continue;
    if (!p.locations?.some((loc) => loc.trim())) continue;
    if (!(p.provision_config?.dockerImage || p.provision_config?.image)) continue;
    // Out of stock everywhere (every tracked location at 0) is not
    // buyable; untracked (null/absent) locations stay sellable.
    const remaining = p.location_remaining
      ? Object.values(p.location_remaining)
      : [];
    if (remaining.length && remaining.every((v) => v === 0)) continue;
    session.push({
      title,
      price: posInt(p.provision_config?.session3hPriceVnd)
        ?? sessionPriceForRamVnd(ramGb, 3, cfg),
    });
    // Hourly anchor only from pay-by-play plans: a monthly-only plan's
    // derived hourly figure is a price nobody can actually buy at.
    if (p.provision_config?.billingType === 'pay_by_play') {
      hourly.push({
        title,
        price: posInt(p.provision_config?.hourlyPriceVnd)
          ?? payByPlayHourlyVnd(ramGb, cfg),
      });
    }
  }
  const minOf = (list: Array<{ title: string; price: number }>) =>
    list.length ? Math.min(...list.map((e) => e.price)) : null;
  const minSession3hVnd = minOf(session);
  const minHourlyVnd = minOf(hourly);
  const titlesAt = (list: Array<{ title: string; price: number }>, min: number | null) =>
    [...new Set(list.filter((e) => e.price === min).map((e) => e.title))];
  return {
    minSession3hVnd,
    minHourlyVnd,
    entryTitles: titlesAt(hourly, minHourlyVnd),
    sessionTitles: titlesAt(session, minSession3hVnd),
  };
}

/** Full egg JSON by id for provisioning (install script, variables,
 *  ports, denylist, stop command — bughunt4 H3). */
export function gameEggById(id: string | null | undefined): MicaEgg | null {
  if (!id) return null;
  return loadGameEggs().find((egg) => egg.id === id) ?? null;
}

export function gameBySlug(slug: string): GameCatalogEntry | null {
  return gameCatalog().find((game) => game.slug === slug) ?? null;
}

/** L3: startup commands may legitimately exceed the old 500-char cap. */
export const PROVISION_STARTUP_MAX_LENGTH = 2000;

/**
 * L3: an image is pinned only by digest or a specific version tag
 * (major.minor or finer). Floating tags (`:latest`, `:debian`, `:java_25`,
 * `:22-slim`, `:1`, no tag) can change under a sold product at any pull.
 */
export function isPinnedDockerImage(image: string): boolean {
  const value = image.trim();
  if (!value) return false;
  if (/@sha256:[a-f0-9]{64}$/i.test(value)) return true;
  const lastSlash = value.lastIndexOf('/');
  const lastColon = value.lastIndexOf(':');
  if (lastColon <= lastSlash) return false;
  if (value.includes('@')) return false; // malformed digest (valid handled above)
  const tag = value.slice(lastColon + 1);
  if (!tag || /latest/i.test(tag)) return false;
  // Version must lead the tag: nightly-1.2 / 1.2-latest are floating.
  return /^v?\d+\.\d+(\.\d+)?([-.][a-z0-9.]+)?$/i.test(tag);
}

export function unpinnedImageWarning(image: string): string | null {
  if (!image || isPinnedDockerImage(image)) return null;
  return `Docker image "${image}" chưa pin digest/phiên bản cụ thể; hãy pin @sha256:… hoặc tag major.minor trước khi mở bán.`;
}

export interface GameDraftProduct {
  id: string;
  name: string;
  cpu: string;
  ram: string;
  disk: string;
  useCase: string;
  allocations: number;
  databases: number;
  /** Giá tháng premium gợi ý (pricing-2026-12-26 mục 4.1); null = preset
   *  >16GB không xuất bản gói tháng trên node 32GB. Draft vẫn enabled=0,
   *  admin duyệt/sửa trước khi mở bán. */
  suggestedMonthlyPriceVnd: number | null;
  /** Cảnh báo quota/node cho admin (32GB preset, 16GB chiếm nửa node). */
  publishWarning: string | null;
  provisionConfig: { eggId: string; dockerImage: string; startup: string; port?: number };
}

const slugify = (value: string) =>
  value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'preset';

const fmtCpu = (cpuPercent: number) => `${(cpuPercent / 100).toString().replace(/\.0$/, '')} vCPU`;
const fmtGb = (mb: number) => `${Math.round(mb / 1024)} GB`;

/**
 * Sản phẩm nháp (draft) cho từng preset của từng egg: kèm giá tháng gợi ý
 * theo thang premium (CS2 + phụ phí disk 50k), admin duyệt/sửa và mở bán
 * sau. Seed INSERT OR IGNORE + chỉ điền giá khi còn NULL nên không bao giờ
 * ghi đè giá/trạng thái admin đã sửa.
 */
export function gameDraftProducts(): GameDraftProduct[] {
  const cfg = getPricingConfig();
  return gameCatalog().flatMap(({ egg, title }) =>
    egg.mica.resourcePresets.map((preset) => {
      const primary = egg.mica.ports.find((port) => port.primary);
      const defaultPort = Number(primary?.description?.match(/(\d{2,5})/)?.[1]) || undefined;
      const dockerImage = Object.values(egg.dockerImages)[0] ?? '';
      const startupTooLong = egg.startup.length > PROVISION_STARTUP_MAX_LENGTH;
      const warnings = [
        gspBlockReasonVi(egg.id) ?? gspWarningVi(egg.id),
        monthlyPublishWarning(preset.ramMb / 1024, cfg),
        unpinnedImageWarning(dockerImage),
        startupTooLong
          ? `Startup của egg dài ${egg.startup.length} ký tự, vượt giới hạn ${PROVISION_STARTUP_MAX_LENGTH}; rút gọn trước khi mở bán (không tự cắt).`
          : null,
      ].filter(Boolean);
      return {
        id: `game-${egg.id}-${slugify(preset.name)}`.slice(0, 60),
        name: `${title} — ${preset.name}`.slice(0, 80),
        cpu: fmtCpu(preset.cpu),
        ram: fmtGb(preset.ramMb),
        disk: fmtGb(preset.diskMb),
        useCase: egg.description.slice(0, 240),
        // Bughunt46: databases/extra-port quotas are legacy fields the
        // panel does not deliver (comp16); egg ports publish by egg
        // declaration, not by quota. Seed 0 so nothing sells them.
        allocations: 0,
        databases: 0,
        suggestedMonthlyPriceVnd: suggestedMonthlyPriceVnd(preset.ramMb / 1024, cfg, egg.id),
        publishWarning: warnings.length ? warnings.join(' ') : null,
        provisionConfig: {
          eggId: egg.id,
          dockerImage,
          startup: egg.startup.slice(0, PROVISION_STARTUP_MAX_LENGTH),
          ...(defaultPort ? { port: defaultPort } : {}),
        },
      };
    }),
  );
}
