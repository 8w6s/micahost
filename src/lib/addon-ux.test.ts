import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import {
  addonDeepLinkSearch, buildPreviewSeed, filterPreviewHits,
  parseAddonDeepLink, pickLatestInstallable, slugifySubdomain, versionKey,
} from './addon-ux';

test('deep link: kind/source/q parsed, invalid values fall back', () => {
  const kinds = ['mod', 'modpack', 'datapack', 'resourcepack'];
  expect(parseAddonDeepLink('?tab=addons&kind=modpack&q=create', {
    kinds, defaultKind: 'mod',
  })).toEqual({ kind: 'modpack', source: 'modrinth', query: 'create' });
  // Legacy preview param.
  expect(parseAddonDeepLink('?tab=addons&addons=modpack', {
    kinds, defaultKind: 'mod',
  }).kind).toBe('modpack');
  // Kind the profile does not offer -> default (modpack when installed).
  expect(parseAddonDeepLink('?kind=plugin', {
    kinds, defaultKind: 'modpack',
  }).kind).toBe('modpack');
  // Legacy ?source=hangar deep links degrade to Modrinth, no crash.
  expect(parseAddonDeepLink('?kind=plugin&source=hangar&q=via', {
    kinds: ['plugin', 'datapack'], defaultKind: 'plugin',
  })).toEqual({ kind: 'plugin', source: 'modrinth', query: 'via' });
});

test('deep link: writing state preserves other params, omits defaults', () => {
  expect(addonDeepLinkSearch('?tab=addons&lang=en', {
    kind: 'modpack', source: 'modrinth', query: 'create', defaultKind: 'mod',
  })).toBe('?tab=addons&lang=en&kind=modpack&q=create');
  expect(addonDeepLinkSearch('?tab=addons&kind=modpack&addons=modpack', {
    kind: 'mod', source: 'modrinth', query: '', defaultKind: 'mod',
  })).toBe('?tab=addons');
  // Legacy source param is dropped when writing state back.
  expect(addonDeepLinkSearch('?tab=addons&source=hangar', {
    kind: 'plugin', source: 'modrinth', query: '', defaultKind: 'plugin',
  })).toBe('?tab=addons');
});

test('pickLatestInstallable prefers release, skips blocked', () => {
  const versions = [
    { versionId: 'b', versionType: 'beta', installable: true },
    { versionId: 'r', versionType: 'release', installable: true },
    { versionId: 'x', versionType: 'release', installable: false },
  ];
  expect(pickLatestInstallable(versions)?.versionId).toBe('r');
  expect(pickLatestInstallable([versions[0]])?.versionId).toBe('b');
  expect(pickLatestInstallable([])).toBeNull();
});

/* UX M2: preview seed — every hit has a version list under the exact
   lookup key, and kind/source filtering tells the truth. */
test('preview seed: version keys match lookup for every hit', () => {
  for (const variant of ['paper', 'modded'] as const) {
    const seed = buildPreviewSeed('vi', variant);
    const versionMap = new Map(seed.versions);
    for (const h of seed.hits) {
      const versions = versionMap.get(versionKey(h.source, h.kind, h.projectId));
      expect(versions?.length).toBeGreaterThan(0);
    }
    // Modpack versions specifically (the stuck-loading repro).
    if (variant === 'modded') {
      expect(versionMap.get('modrinth:modpack:projCreate')?.[0].versionName)
        .toBe('2.1.0');
    }
  }
});

test('preview seed: kind toggles show matching hits only, all Modrinth', () => {
  const paper = buildPreviewSeed('vi', 'paper');
  const datapacks = filterPreviewHits(paper.hits, {
    kind: 'datapack', source: 'modrinth', query: '',
  });
  expect(datapacks.length).toBeGreaterThan(0);
  expect(datapacks.every((h) => h.kind === 'datapack')).toBe(true);
  const plugins = filterPreviewHits(paper.hits, {
    kind: 'plugin', source: 'modrinth', query: '',
  });
  expect(plugins.length).toBeGreaterThan(0);
  expect(plugins.every((h) => h.source === 'modrinth')).toBe(true);
  expect(paper.hits.every((h) => h.source === 'modrinth')).toBe(true);
  expect(filterPreviewHits(paper.hits, {
    kind: 'plugin', source: 'modrinth', query: 'luck',
  }).map((h) => h.title)).toEqual(['LuckPerms']);
  const modded = buildPreviewSeed('en', 'modded');
  expect(filterPreviewHits(modded.hits, {
    kind: 'modpack', source: 'modrinth', query: '',
  }).every((h) => h.kind === 'modpack')).toBe(true);
});

test('slugifySubdomain: VI names, punctuation, length rules', () => {
  expect(slugifySubdomain('Survival SMP')).toBe('survival-smp');
  expect(slugifySubdomain('Máy chủ của Minh!')).toBe('may-chu-cua-minh');
  expect(slugifySubdomain('Đảo Sinh Tồn #1')).toBe('dao-sinh-ton-1');
  expect(slugifySubdomain('ab')).toBe('');
  expect(slugifySubdomain('!!!')).toBe('');
  expect(slugifySubdomain('a'.repeat(40))).toHaveLength(32);
});
