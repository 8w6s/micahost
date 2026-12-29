import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  INSTALL_MARKER,
  normalizeCreateInput,
  youkiRestartDecision,
  YOUKI_RESTART_MAX,
  YOUKI_RESTART_WINDOW_MS,
} from '../agent/agent';

/* Bughunt54: adversarial hunt on update/maintenance/version-freeze.
 * Comp21 published: install once at provisioning, no auto game update,
 * no fixed maintenance window/notice hours, no scheduled restart
 * cycle, crash/node restart starts the server again. This round found
 * the code did not fully back that copy:
 * 1. .mica-installed was deletable via the file manager (every egg
 *    denylist is empty) -> next recreate silently re-ran install and
 *    jumped the game version.
 * 2. Marker write was best-effort -> same silent re-install later.
 * 3. youki backend had no crash/boot restart at all (Docker game
 *    containers get unless-stopped; youki has no daemon).
 * 4. DayZ blurb/description implied Micahost scheduled restarts.
 * 5. SLA wording implied a maintenance schedule exists. */

const root = join(import.meta.dir, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const agent = read('agent/agent.ts');

describe('install-once marker cannot be removed through the panel', () => {
  test('normalize always denylists the marker, even with empty egg denylist', () => {
    const n = normalizeCreateInput({
      name: 'hunt54',
      egg: {
        schema: 'mica-egg/1',
        id: 'rust',
        dockerImages: { default: 'alpine:3.19' },
        startup: './run.sh',
        variables: [],
        fileDenylist: [],
      },
      resources: { cpu: 100, ramMb: 1024 },
      ports: [],
      env: {},
    });
    expect(n.fileDenylist).toContain(INSTALL_MARKER);
    expect(INSTALL_MARKER).toBe('.mica-installed');
  });

  test('fileOpts unions the marker for metas written before this round', () => {
    expect(agent).toContain('denylist: [...new Set([INSTALL_MARKER, ...server.meta.fileDenylist])]');
  });

  test('marker write failure fails provisioning on both drivers', () => {
    expect(agent).not.toContain('marker is best-effort');
    expect(agent).not.toContain('marker best-effort');
    expect(agent.split('install marker could not be written').length - 1).toBe(2);
  });
});

describe('youki crash/boot restart matches unless-stopped copy', () => {
  test('decision: only desired-running + not-running restarts, capped', () => {
    const now = 1_000_000_000;
    expect(youkiRestartDecision(undefined, false, [], now).restart).toBe(false);
    expect(youkiRestartDecision(false, false, [], now).restart).toBe(false);
    expect(youkiRestartDecision(true, true, [], now).restart).toBe(false);
    expect(youkiRestartDecision(true, false, [], now).restart).toBe(true);
    const capped = Array.from({ length: YOUKI_RESTART_MAX }, (_, i) => now - i * 1000);
    expect(youkiRestartDecision(true, false, capped, now).restart).toBe(false);
    // Old attempts fall out of the window.
    const stale = capped.map((t) => t - YOUKI_RESTART_WINDOW_MS - 1);
    expect(youkiRestartDecision(true, false, stale, now).restart).toBe(true);
  });

  test('desired state is persisted on create/power/delete and swept at boot', () => {
    expect(agent).toContain('desiredRunning: n.start');
    expect(agent).toContain("setDesiredRunning(server, action === 'start' || action === 'restart')");
    expect(agent).toContain('setDesiredRunning(server, false)');
    expect(agent).toContain('youkiRestoreSweep');
    // Docker parity anchor: game containers unless-stopped, code capped.
    expect(agent).toContain("{ Name: 'unless-stopped' }");
    expect(agent).toContain("MaximumRetryCount: n.limits.restartMaxRetry");
  });
});

describe('copy no longer implies scheduled restarts / maintenance schedule', () => {
  test('DayZ blurb + description say restarts are manual (VI+EN)', () => {
    expect(read('server/games-catalog.ts')).toContain('tự restart định kỳ trong panel');
    expect(read('eggs/dayz.mica.json')).toContain('Micahost không có lịch restart tự động');
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(en).toContain('restart it periodically yourself in the panel');
    expect(en).toContain('Micahost has no scheduled restart cycle');
    expect(en).not.toContain('scheduled restarts and persistence backups are operational musts');
  });

  test('SLA wording does not imply a maintenance schedule', () => {
    expect(read('src/lib/locales/legal-vi.ts')).not.toContain('ngoài lịch bảo trì');
    expect(read('src/lib/locales/legal-en.ts')).not.toContain('Scheduled maintenance announced in advance');
    // The announced-maintenance exclusion itself is unchanged.
    expect(read('src/lib/locales/legal-vi.ts')).toContain('bảo trì có thông báo trước');
    expect(read('src/lib/locales/legal-en.ts')).toContain('Maintenance announced in advance');
  });
});
