import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isForbiddenPayloadPath } from './micasnap-format';

/**
 * Found by the real-Minecraft .micasnap run (2026-12-27, Paper 26.3):
 * the paper egg installScript still used api.papermc.io/v2, which
 * Paper sunset ("This API version has been sunset"), and `|| true`
 * swallowed the failed download — provisioning reported success with
 * no server.jar. The script must use the Fill v3 API, verify the
 * sha256 Fill publishes, honour SERVER_SOFTWARE, and fail loudly.
 * The same run showed world/session.lock riding inside .micasnap.
 */

const egg = JSON.parse(readFileSync(
  join(import.meta.dir, '..', 'eggs', 'minecraft-paper.mica.json'), 'utf8'));
/* Assertions run on executable lines only (comments explain history). */
const script: string = (egg.installScript as string)
  .split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');

test('paper egg installScript uses Fill v3, not the sunset v2 API', () => {
  expect(script).not.toContain('api.papermc.io/v2');
  expect(script).toContain('fill.papermc.io/v3/projects/');
  /* Bughunt37: builds/latest can be ALPHA/BETA; stable channel only. */
  expect(script).not.toContain('/builds/latest');
  expect(script).toContain('builds?channel=STABLE&limit=1');
});

test('paper egg installScript verifies sha256 and fails loudly', () => {
  expect(script).toContain('set -eu');
  expect(script).toContain('sha256sum -c -');
  /* No error-swallowing on the download path. */
  expect(script).not.toContain('|| true');
  expect(script).toContain('[ ! -s "$TMP" ]');
});

test('paper egg installScript honours SERVER_SOFTWARE', () => {
  expect(script).toContain('SERVER_SOFTWARE');
  expect(script).toContain('paper|folia');
  expect(script).toContain('api.purpurmc.org/v2/purpur/');
});

test('session.lock never rides in a .micasnap payload', () => {
  expect(isForbiddenPayloadPath('world/session.lock')).toBe(true);
  expect(isForbiddenPayloadPath('world/dimensions/minecraft/overworld/session.lock')).toBe(true);
  expect(isForbiddenPayloadPath('SESSION.LOCK')).toBe(true);
  expect(isForbiddenPayloadPath('world/level.dat')).toBe(false);
  expect(isForbiddenPayloadPath('plugins/Chunky/config.yml')).toBe(false);
});
