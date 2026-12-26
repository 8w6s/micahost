/**
 * Pure UX logic for the one-click addon installer tab (UX audit2):
 * deep-link state, latest-version pick, preview seed + filtering,
 * subdomain slug suggestion. Kept out of the .astro component so the
 * behaviour is unit-tested (addon-ux.test.ts) instead of only eyeballed.
 */

export type AddonKindName = 'plugin' | 'mod' | 'modpack' | 'datapack' | 'resourcepack';
/** Modrinth is the only install/search source (Hangar retired
 *  2026-12-26; legacy installed rows keep source='hangar' in DB). */
export type AddonSourceName = 'modrinth';

export const versionKey = (source: string, kind: string, projectId: string) =>
  `${source}:${kind}:${projectId}`;

/** Latest installable version, preferring a release build (mirrors the
 *  server update-check pick so "Cài bản mới nhất" and "Có bản x" agree). */
export function pickLatestInstallable<T extends {
  installable?: boolean; versionType?: string;
}>(versions: T[]): T | null {
  const installable = versions.filter((v) => v.installable);
  return installable.find((v) => /release/i.test(v.versionType ?? ''))
    ?? installable[0] ?? null;
}

/* ------------------------------------------------------------------ */
/* Deep link: ?tab=addons&kind=modpack&q=vault                         */
/* ------------------------------------------------------------------ */

export interface AddonDeepLink { kind: string; source: string; query: string }

export function parseAddonDeepLink(
  search: string,
  opts: {
    kinds: string[];
    /** Default kind when the URL does not name a valid one (e.g.
     *  'modpack' when a pack is installed, else the first kind). */
    defaultKind: string;
  },
): AddonDeepLink {
  const params = new URLSearchParams(search);
  /* Legacy preview param (?addons=modpack) still honoured. */
  const rawKind = params.get('kind')
    ?? (params.get('addons') === 'modpack' ? 'modpack' : null);
  const kind = rawKind && opts.kinds.includes(rawKind) ? rawKind : opts.defaultKind;
  /* ?source=hangar deep links from before the Modrinth-canonical
     consolidation degrade gracefully to Modrinth, never crash. */
  const query = (params.get('q') ?? '').slice(0, 80);
  return { kind, source: 'modrinth', query };
}

/** Write kind/source/q back into the URL without a navigation, keeping
 *  every other param (tab, lang, …). Defaults are omitted to keep the
 *  shared URL short. */
export function addonDeepLinkSearch(
  currentSearch: string,
  state: AddonDeepLink & { defaultKind: string },
): string {
  const params = new URLSearchParams(currentSearch);
  params.delete('addons');
  if (state.kind && state.kind !== state.defaultKind) params.set('kind', state.kind);
  else params.delete('kind');
  /* Source is always Modrinth now; drop any legacy ?source= param. */
  params.delete('source');
  if (state.query.trim()) params.set('q', state.query.trim());
  else params.delete('q');
  const text = params.toString();
  return text ? `?${text}` : '';
}

/* ------------------------------------------------------------------ */
/* Preview seed (demo surface must teach correct behaviour, UX M2)     */
/* ------------------------------------------------------------------ */

export interface PreviewHit {
  source: AddonSourceName; kind: AddonKindName; projectId: string;
  slug: string; title: string; author: string; downloads: number;
  follows: number; description: string; categories: string[];
  iconUrl: null; featuredGalleryUrl: null; color: number | null;
  installedVersion: string | null;
  installedViaLegacy: boolean;
}

export interface PreviewSeed {
  profile: {
    eggId: string; mcVersion: string; loader: string;
    kinds: AddonKindName[]; modpack?: boolean;
  };
  installed: Array<Record<string, unknown>>;
  modpack: Record<string, unknown> | null;
  modpackUpdate: Record<string, unknown> | null;
  updates: Array<[string, Record<string, unknown>]>;
  hits: PreviewHit[];
  versions: Array<[string, Array<Record<string, unknown>>]>;
}

const hit = (
  _lang: 'vi' | 'en',
  partial: Omit<PreviewHit,
    'iconUrl' | 'featuredGalleryUrl' | 'color' | 'installedVersion' | 'installedViaLegacy' | 'follows'>
    & { installedVersion?: string | null; installedViaLegacy?: boolean; follows?: number; color?: number | null },
): PreviewHit => ({
  source: partial.source, kind: partial.kind, projectId: partial.projectId,
  slug: partial.slug, title: partial.title, author: partial.author,
  downloads: partial.downloads, follows: partial.follows ?? 1_000,
  description: partial.description,
  categories: partial.categories, iconUrl: null, featuredGalleryUrl: null,
  color: partial.color ?? null,
  installedVersion: partial.installedVersion ?? null,
  installedViaLegacy: partial.installedViaLegacy ?? false,
});

/** One generic installable version per hit so every preview card's
 *  version list (and latest button state) resolves — no stuck loading. */
function seedVersions(
  hits: PreviewHit[],
  overrides: Record<string, Array<Record<string, unknown>>>,
): PreviewSeed['versions'] {
  return hits.map((h) => {
    const key = versionKey(h.source, h.kind, h.projectId);
    if (overrides[key]) return [key, overrides[key]];
    const versionName = h.installedVersion ?? '1.0.0';
    return [key, [{
      source: h.source, kind: h.kind, projectId: h.projectId,
      versionId: `ver-${h.projectId}`, versionName, versionType: 'release',
      publishedAt: '2026-12-10T00:00:00Z', downloads: 10_000,
      fileName: `${h.slug}-${versionName}.${h.kind === 'modpack' ? 'mrpack' : h.kind === 'plugin' || h.kind === 'mod' ? 'jar' : 'zip'}`,
      sizeBytes: 1_000_000, gameVersions: [], loaders: [],
      dependencies: [], installable: true, blockedReason: null,
    }]];
  });
}

export function buildPreviewSeed(
  lang: 'vi' | 'en',
  variant: 'paper' | 'modded',
): PreviewSeed {
  const datapacks = [
    hit(lang, {
      source: 'modrinth', kind: 'datapack', projectId: 'projTerra', slug: 'terralith-sample',
      title: lang === 'en' ? 'Terralith (sample)' : 'Terralith (mẫu)', author: 'Sample Team', downloads: 640_000,
      categories: ['worldgen'], description: lang === 'en' ? 'Sample datapack: new terrain for survival worlds.' : 'Datapack mẫu: địa hình mới cho world sinh tồn.',
    }),
    hit(lang, {
      source: 'modrinth', kind: 'datapack', projectId: 'projAdv', slug: 'advancements-sample',
      title: lang === 'en' ? 'Advancements+ (sample)' : 'Advancements+ (mẫu)', author: 'Sample Team', downloads: 210_000,
      categories: ['advancements'], description: lang === 'en' ? 'Sample datapack: hundreds of extra advancements to hunt together.' : 'Datapack mẫu: thêm hàng trăm thành tựu để cả nhóm săn.',
    }),
  ];
  const resourcepacks = [
    hit(lang, {
      source: 'modrinth', kind: 'resourcepack', projectId: 'projCozyPx', slug: 'cozy-pixels',
      title: 'Cozy Pixels 32x', author: 'Sample Team', downloads: 380_000,
      categories: ['32x'], description: lang === 'en' ? 'Sample resource pack: warm textures, easy on the eyes while building.' : 'Resource pack mẫu: texture ấm, dễ nhìn khi xây nhà.',
    }),
    hit(lang, {
      source: 'modrinth', kind: 'resourcepack', projectId: 'projClearGlass', slug: 'clear-glass',
      title: 'Clear Glass', author: 'Sample Team', downloads: 150_000,
      categories: ['16x'], description: lang === 'en' ? 'Sample resource pack: clean borderless glass.' : 'Resource pack mẫu: kính trong suốt, không viền rối mắt.',
    }),
  ];

  if (variant === 'modded') {
    const hits = [
      hit(lang, {
        source: 'modrinth', kind: 'modpack', projectId: 'projCozy', slug: 'cozy-pack',
        title: 'Cozy Pack', author: 'Cozy Team', downloads: 2_400_000, follows: 18_000,
        categories: ['fabric', 'optimization'], installedVersion: '1.4.2',
        description: lang === 'en' ? 'Cozy farming + building pack tuned for small friend servers.' : 'Pack nông trại + xây dựng ấm cúng, tối ưu cho server nhóm bạn nhỏ.',
      }),
      hit(lang, {
        source: 'modrinth', kind: 'modpack', projectId: 'projCreate', slug: 'create-astral',
        title: 'Create: Astral', author: 'Laskyyy', downloads: 1_900_000, follows: 9_500,
        categories: ['fabric', 'technology'],
        description: lang === 'en' ? 'Create machinery with a space progression and custom recipes.' : 'Máy móc Create với tiến trình vũ trụ và công thức tuỳ biến.',
      }),
      hit(lang, {
        source: 'modrinth', kind: 'modpack', projectId: 'projProm', slug: 'prominence',
        title: 'Prominence II', author: 'ElocinDev', downloads: 3_100_000, follows: 22_000,
        categories: ['fabric', 'adventure'],
        description: lang === 'en' ? 'RPG pack with quests, bosses and skill trees for co-op.' : 'Pack RPG với nhiệm vụ, boss và cây kỹ năng cho chơi co-op.',
      }),
      hit(lang, {
        source: 'modrinth', kind: 'mod', projectId: 'projSodium', slug: 'sodium',
        title: 'Sodium', author: 'jellysquid3', downloads: 5_600_000,
        categories: ['optimization'], installedVersion: '0.6.0',
        description: lang === 'en' ? 'Rendering optimisation mod for smoother co-op play.' : 'Mod tối ưu render, server đỡ lag khi nhiều người chơi.',
      }),
      hit(lang, {
        source: 'modrinth', kind: 'mod', projectId: 'projLithium', slug: 'lithium',
        title: 'Lithium', author: 'jellysquid3', downloads: 4_100_000,
        categories: ['optimization'],
        description: lang === 'en' ? 'Game-logic optimisation mod that lowers server CPU load.' : 'Mod tối ưu logic game, giảm tải CPU cho server.',
      }),
      ...datapacks, ...resourcepacks,
    ];
    return {
      profile: {
        eggId: 'minecraft-modded', mcVersion: '1.21.1', loader: 'fabric',
        kinds: ['mod', 'modpack', 'datapack', 'resourcepack'],
        modpack: true,
      },
      modpack: {
        id: 'sample-pack', project_id: 'projCozy', project_slug: 'cozy-pack',
        project_name: 'Cozy Pack', version_id: 'verCozy1', version_name: '1.4.2',
        mc_version: '1.21.1', loader: 'fabric', loader_version: '0.16.9',
        file_count: 87, total_bytes: 412_000_000,
        prev_snapshot_path: '.mica-modpack-prev-a1b2c3d4',
      },
      modpackUpdate: {
        installId: 'sample-pack', updateAvailable: true,
        latestVersionId: 'verCozy2', latestVersionName: '1.5.0',
      },
      installed: [{
        id: 'sample-sodium', source: 'modrinth', kind: 'mod', project_id: 'projSodium',
        project_slug: 'sodium', project_name: 'Sodium', version_id: 'ver-projSodium',
        version_name: '0.6.0', file_name: 'sodium-fabric-0.6.0.jar', target_dir: 'mods',
        sha256: 'b2c3d4e5f6a7b8c9', size_bytes: 1_100_000,
        filePresent: true, fileSizeMatches: true,
      }],
      updates: [],
      hits,
      versions: seedVersions(hits, {
        [versionKey('modrinth', 'modpack', 'projCreate')]: [{
          source: 'modrinth', kind: 'modpack', projectId: 'projCreate',
          versionId: 'verCreate1', versionName: '2.1.0', versionType: 'release',
          publishedAt: '2026-12-15T00:00:00Z', downloads: 210_000,
          fileName: 'create-astral-2.1.0.mrpack', sizeBytes: 18_400_000,
          gameVersions: ['1.21.1'], loaders: ['fabric'], dependencies: [],
          installable: true, blockedReason: null,
        }],
        [versionKey('modrinth', 'modpack', 'projCozy')]: [{
          source: 'modrinth', kind: 'modpack', projectId: 'projCozy',
          versionId: 'verCozy2', versionName: '1.5.0', versionType: 'release',
          publishedAt: '2026-12-18T00:00:00Z', downloads: 90_000,
          fileName: 'cozy-pack-1.5.0.mrpack', sizeBytes: 20_000_000,
          gameVersions: ['1.21.1'], loaders: ['fabric'], dependencies: [],
          installable: true, blockedReason: null,
        }],
      }),
    };
  }

  const hits = [
    hit(lang, {
      source: 'modrinth', kind: 'plugin', projectId: 'projLP', slug: 'luckperms',
      title: 'LuckPerms', author: 'Luck', downloads: 4_800_000, follows: 12_000,
      categories: ['paper', 'spigot'], installedVersion: '5.4.141', color: 0x2e7d5b,
      description: lang === 'en' ? 'Permissions plugin with web editor, groups and contexts.' : 'Plugin phân quyền với trình sửa web, nhóm và ngữ cảnh.',
    }),
    hit(lang, {
      source: 'modrinth', kind: 'plugin', projectId: 'projEss', slug: 'essentialsx',
      title: 'EssentialsX', author: 'EssentialsX Team', downloads: 2_900_000, follows: 8_400,
      categories: ['paper', 'bukkit'], color: 0xb3541e,
      description: lang === 'en' ? 'Core commands: homes, kits, economy hooks, teleport.' : 'Lệnh cốt lõi: home, kit, kinh tế, dịch chuyển.',
    }),
    hit(lang, {
      source: 'modrinth', kind: 'plugin', projectId: 'projGS', slug: 'geyser',
      title: 'Geyser', author: 'GeyserMC', downloads: 1_700_000, follows: 6_100,
      categories: ['paper'],
      description: lang === 'en' ? 'Let Bedrock / phone players join your Java server.' : 'Cho người chơi Bedrock / điện thoại vào cùng server Java.',
    }),
    hit(lang, {
      source: 'modrinth', kind: 'plugin', projectId: 'projDyn', slug: 'dynmap',
      title: 'Dynmap', author: 'mikeprimm', downloads: 980_000, follows: 3_200,
      categories: ['paper', 'spigot'],
      description: lang === 'en' ? 'Live web map of your world for the whole group.' : 'Bản đồ web trực tiếp của world cho cả nhóm xem.',
    }),
    hit(lang, {
      source: 'modrinth', kind: 'plugin', projectId: 'projVV', slug: 'viaversion',
      title: 'ViaVersion', author: 'ViaVersion Team', downloads: 3_300_000,
      categories: ['paper'], installedVersion: '5.9.0', installedViaLegacy: true,
      description: lang === 'en' ? 'Let players on other Minecraft versions join.' : 'Cho người chơi khác phiên bản Minecraft vào cùng server.',
    }),
    hit(lang, {
      source: 'modrinth', kind: 'plugin', projectId: 'projVB', slug: 'viabackwards',
      title: 'ViaBackwards', author: 'ViaVersion Team', downloads: 1_200_000,
      categories: ['paper'],
      description: lang === 'en' ? 'Let older clients join newer servers.' : 'Cho client cũ vào server phiên bản mới hơn.',
    }),
    ...datapacks, ...resourcepacks,
  ];
  return {
    profile: {
      eggId: 'minecraft-paper', mcVersion: '1.21.4', loader: 'paper',
      kinds: ['plugin', 'datapack', 'resourcepack'],
    },
    modpack: null,
    modpackUpdate: null,
    /* ViaVersion row is a legacy Hangar install: preview teaches the
       legacy label + remove-only state, while search hits are all
       Modrinth (no Hangar hits in the seed). */
    installed: [
      {
        id: 'sample-lp', source: 'modrinth', kind: 'plugin', project_id: 'projLP',
        project_slug: 'luckperms', project_name: 'LuckPerms', version_id: 'ver-projLP',
        version_name: '5.4.141', file_name: 'LuckPerms-Bukkit-5.4.141.jar',
        target_dir: 'plugins', sha256: 'a1b2c3d4e5f6a7b8c9d0', size_bytes: 1_450_000,
        filePresent: true, fileSizeMatches: true,
      },
      {
        id: 'sample-vv', source: 'hangar', kind: 'plugin', project_id: 'ViaVersion',
        project_slug: 'viaversion', project_name: 'ViaVersion', version_id: '5.9.0',
        version_name: '5.9.0', file_name: 'ViaVersion-5.9.0.jar', target_dir: 'plugins',
        sha256: 'f6e5d4c3b2a19876', size_bytes: 5_200_000,
        filePresent: true, fileSizeMatches: true,
      },
    ],
    updates: [['sample-lp', {
      installId: 'sample-lp', updateAvailable: true,
      latestVersionId: 'verLP2', latestVersionName: '5.5.0',
    }]],
    hits,
    versions: seedVersions(hits, {
      [versionKey('modrinth', 'plugin', 'projEss')]: [{
        source: 'modrinth', kind: 'plugin', projectId: 'projEss', versionId: 'verEss1',
        versionName: '2.21.1', versionType: 'release', publishedAt: '2026-12-10T00:00:00Z',
        downloads: 120_000, fileName: 'EssentialsX-2.21.1.jar', sizeBytes: 4_100_000,
        gameVersions: ['1.21.4'], loaders: ['paper'],
        dependencies: [{ name: 'Vault', projectId: 'projVault', required: true, type: 'required', installed: false }],
        installable: true, blockedReason: null,
      }],
      [versionKey('modrinth', 'plugin', 'projLP')]: [{
        source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP2',
        versionName: '5.5.0', versionType: 'release', publishedAt: '2026-12-20T00:00:00Z',
        downloads: 200_000, fileName: 'LuckPerms-Bukkit-5.5.0.jar', sizeBytes: 1_500_000,
        gameVersions: ['1.21.4'], loaders: ['paper'], dependencies: [],
        installable: true, blockedReason: null,
      }],
    }),
  };
}

/** Preview search honours kind + query, exactly like the real API —
 *  the demo must not show plugin hits under a Datapack tab (M2).
 *  Source is always Modrinth; the field stays for call-site shape. */
export function filterPreviewHits(
  hits: PreviewHit[],
  state: { kind: string; source: string; query: string },
): PreviewHit[] {
  const q = state.query.trim().toLowerCase();
  return hits.filter((h) => h.kind === state.kind
    && (!q || h.title.toLowerCase().includes(q)
      || h.description.toLowerCase().includes(q)));
}

/* ------------------------------------------------------------------ */
/* Subdomain slug suggestion from the server display name              */
/* ------------------------------------------------------------------ */

export function slugifySubdomain(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd').replace(/\u0110/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return slug.length >= 3 ? slug : '';
}
