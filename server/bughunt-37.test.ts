import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_SNAP_CAPS, isForbiddenPayloadPath, validateSnapManifest,
} from './micasnap-format';

/**
 * Bughunt 37 — adversarial pass over the ux11/mcreal surfaces
 * (subdomain, world-import, backups, paper egg, .micasnap portability).
 * Each test pins a place where the recent fix stopped one step short:
 * the header kept a dead address, limited staff got live buttons that
 * only 403, Fill `builds/latest` can be an ALPHA build, session.lock
 * as a directory rode in a snap, and allocation ports travelled in
 * snap variables to a service with a different allocation.
 */

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const panel = read('src/components/GameServerPanel.astro');
const card = read('src/components/GameSubdomainCard.astro');
const wake = read('src/pages/wake/[token].astro');
const egg = JSON.parse(read('eggs/minecraft-paper.mica.json'));
const script: string = (egg.installScript as string)
  .split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');

describe('bughunt37 H1: header/wake address follows the same ready rule as the card', () => {
  test('SSR header only promotes a synced, provider-backed address', () => {
    expect(panel).toContain('subdomainView?.providerConfigured');
    expect(panel).toContain('data-raw-address');
  });

  test('client render reverts the header when the address stops being ready', () => {
    /* Rename/release/error after a synced claim used to leave the old
       fqdn in the header with a live copy button. */
    expect(panel).toContain('dataset.rawAddress');
    expect(panel).not.toContain(
      "if (claimed && v.syncStatus === 'synced' && v.address) {");
  });

  test('wake page does not hand friends an unsynced-provider address', () => {
    expect(wake).toContain('providerConfigured');
  });
});

describe('bughunt37 H2: limited staff see disabled manage buttons, not 403s', () => {
  test('panel carries can-manage and gates backups/snap/world-import renders', () => {
    expect(panel).toContain('data-can-manage');
    expect(panel).toContain("root.dataset.canManage === 'true'");
    expect(panel).toContain('!bkCanManage');
  });

  test('subdomain card claim/rename/release respect canManage', () => {
    expect(card).toContain('canManage');
    expect(panel).toContain('canManage={canManageService}');
  });

  test('rename is disabled while term-ineligible, with the reason in-card', () => {
    expect(card).toContain('renameCooling || !v.eligible');
    expect(card).toContain('data-sub-ineligible-claimed');
    expect(panel).toContain('!canManage || !v.eligible');
  });

  test('client render syncs claim input and release with eligibility', () => {
    expect(panel).toContain("[data-sub-unclaimed] [data-sub-input]");
    expect(panel).toContain("[data-sub-release]");
  });
});

describe('bughunt37 H3: paper egg install is stable-channel and jarfile-true', () => {
  test('Fill query filters to STABLE instead of builds/latest (can be ALPHA)', () => {
    expect(script).not.toContain('/builds/latest');
    expect(script).toContain('channel=STABLE');
    expect(egg.mica.update.channel).toBe('stable');
  });

  test('Fill requests carry a descriptive User-Agent', () => {
    expect(script).toContain('UA="micahost-egg-installer/');
    expect(script).toContain('-U "$UA"');
  });

  test('install honours SERVER_JARFILE and validates the version', () => {
    expect(script).toContain('SERVER_JARFILE');
    expect(script).toContain('MINECRAFT_VERSION');
    expect(script).toMatch(/case "\$MINECRAFT_VERSION" in/);
  });

  test('download lands via a temp file so a failed reinstall keeps the old jar', () => {
    expect(script).toContain('.tmp');
    expect(script).toContain('mv ');
  });
});

describe('bughunt37 H4: .micasnap portability — session.lock subtree + allocation ports', () => {
  test('session.lock as a directory segment is forbidden, not just as a file', () => {
    expect(isForbiddenPayloadPath('world/session.lock/evil.dat')).toBe(true);
    expect(isForbiddenPayloadPath('world/SESSION.LOCK/evil.dat')).toBe(true);
    expect(isForbiddenPayloadPath('world/session.lock')).toBe(true);
    expect(isForbiddenPayloadPath('world/level.dat')).toBe(false);
  });

  const manifestWith = (patch: Record<string, unknown>) => ({
    format: 'micasnap', version: 1, createdAt: new Date().toISOString(),
    egg: { id: 'minecraft-paper', category: 'minecraft' }, game: null,
    variables: {}, paths: ['world'], includedPaths: ['world'],
    worldIncluded: true, files: [], artifacts: [], modpack: null,
    excluded: { secretFiles: 0, redactedFiles: 0, unmanagedJars: [] },
    payload: {
      codec: 'tar+gzip', sizeBytes: 10,
      sha256: 'a'.repeat(64), entries: 0, totalBytes: 0,
    },
    service: { panelType: 'game', productName: 'Minecraft Paper' },
    ...patch,
  });

  test('manifest with a session.lock directory entry is refused', () => {
    const raw = manifestWith({
      payload: {
        codec: 'tar+gzip', sizeBytes: 10,
        sha256: 'a'.repeat(64), entries: 1, totalBytes: 0,
      },
      files: [{
        path: 'world/session.lock', type: 'dir', size: 0,
        sha256: null, mode: 0o755,
      }],
    });
    expect(() => validateSnapManifest(raw, DEFAULT_SNAP_CAPS)).toThrow();
  });

  test('allocation port variables never travel in a snap', () => {
    const raw = manifestWith({
      variables: {
        SERVER_PORT: '28015', QUERY_PORT: '28017', PORT: '3000',
        RCON_PORT: '28016', MOTD: 'hello',
      },
    });
    const manifest = validateSnapManifest(raw, DEFAULT_SNAP_CAPS);
    expect(manifest.variables).toEqual({ MOTD: 'hello' });
    const snap = read('server/micasnap.ts');
    expect(snap).toContain('isSnapAllocationVariable');
  });
});
