import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// env-store resolves .env from cwd at import; import from a temp dir so
// the module cache cannot poison env-store.test.ts in a full-suite run.
const originalCwd = process.cwd();
process.chdir(mkdtempSync(join(tmpdir(), 'micahost-hunt14-')));
const { isBlockedEnvKey } = await import('./env-store');
process.chdir(originalCwd);
import { isDemoPreviewPath } from './demo-guard';
import { evaluateAgeGate, readAgeGateConfig } from './age-gate';
import { parseRecipe } from './egg-recipe';
import { safePackPath, sanitizePackServerProperties } from './modpack-installer';

/** Bughunt14: misc modules (recipes/modpack/world/telemetry/env/wake). */

test('env-store blocks money/auth/identity flags from the panel', () => {
  for (const key of [
    'MICAHOST_CARD_MOCK', 'MICAHOST_ALLOW_SEPAY_TEST', 'PAYPAL_MODE',
    'MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE', 'MICAHOST_TRUST_PROXY',
    'MICAHOST_TRUST_CLOUDFLARE', 'MICAHOST_OVH_ALLOW_ORDER',
    'MICAHOST_SHIBADB_LIB', 'MICAHOST_API_ALLOW_PUBLIC', 'HOST', 'PORT',
    'HTTPS_PROXY', 'MICAHOST_PROXMOX_URL', 'MICAHOST_SMTP_URL',
    'MICAHOST_CUSTOM_GAME_STARTUP', 'MICAHOST_CUSTOM_X_IMAGE',
  ]) {
    expect(isBlockedEnvKey(key)).toBe(true);
  }
  expect(isBlockedEnvKey('MICAHOST_ORIGIN')).toBe(false);
});

test('demo-guard sees through URL-encoded demo paths', () => {
  expect(isDemoPreviewPath('/panel/%64emo')).toBe(true);
  expect(isDemoPreviewPath('/panel/servers/%64emo/')).toBe(true);
  expect(isDemoPreviewPath('/panel/demo')).toBe(true);
  expect(isDemoPreviewPath('/panel/real-service')).toBe(false);
  expect(isDemoPreviewPath('/panel/%zz')).toBe(false);
});

test('age-gate fails closed on invalid config and NaN attestation', () => {
  const now = Date.now();
  const invalid = readAgeGateConfig({
    MICAHOST_MIN_AGE_REGISTER: '18', MICAHOST_MIN_AGE_PURCHASE: '13',
  });
  expect(evaluateAgeGate(invalid, 'purchase', { attestedMinAge: 13, attestedAt: now }).allowed).toBe(false);
  const config = readAgeGateConfig({
    MICAHOST_MIN_AGE_REGISTER: '13', MICAHOST_MIN_AGE_PURCHASE: '18',
  });
  expect(evaluateAgeGate(config, 'purchase', { attestedMinAge: Number.NaN, attestedAt: now }).allowed).toBe(false);
  expect(evaluateAgeGate(config, 'purchase', { attestedMinAge: 18, attestedAt: Number.NaN }).allowed).toBe(false);
  // Round12: a planted epoch attestation (attestedAt=1) is refused;
  // a real current attestation at the decided age passes.
  expect(evaluateAgeGate(config, 'purchase', { attestedMinAge: 18, attestedAt: 1 }).allowed).toBe(false);
  expect(evaluateAgeGate(config, 'purchase', { attestedMinAge: 18, attestedAt: now }).allowed).toBe(true);
});

const recipe = (over: Record<string, unknown>) => ({
  schema: 'mica-recipe/1', name: 'Test', description: '',
  tags: [], artifacts: [], configOverrides: {}, variables: {},
  ...over,
});

test('recipe ARK variables cannot inject ?ServerPassword options', () => {
  expect(() => parseRecipe(recipe({
    baseEggId: 'ark-evolved',
    variables: { MAP: 'TheIsland?ServerPassword=matkhau123' },
  }))).toThrow();
  expect(() => parseRecipe(recipe({
    baseEggId: 'ark-evolved',
    variables: { SERVER_NAME: 'x?ServerPassword=matkhau123' },
  }))).toThrow();
  expect(parseRecipe(recipe({
    baseEggId: 'ark-evolved',
    variables: { MAP: 'TheIsland', SERVER_NAME: 'Server cua toi' },
  })).variables.MAP).toBe('TheIsland');
});

test('recipe integer max applies even when max < 10', () => {
  expect(() => parseRecipe(recipe({
    baseEggId: 'sons-of-the-forest',
    variables: { MAX_PLAYERS: '999999' },
  }))).toThrow(/above maximum/);
});

test('recipe config cannot plant allocation/identity keys', () => {
  for (const key of ['server-ip', 'level-name', 'resource-pack',
    'require-resource-pack', 'management-server-port', 'op-permission-level']) {
    expect(() => parseRecipe(recipe({
      baseEggId: 'minecraft-paper',
      configOverrides: { 'server.properties': { [key]: 'x' } },
    }))).toThrow(/config key/);
  }
});

test('mrpack overrides cannot replace whole server config files', () => {
  for (const name of ['bukkit.yml', 'spigot.yml',
    'purpur.yml', 'commands.yml', 'permissions.yml']) {
    expect(safePackPath(name, { index: false })).toBeNull();
  }
  const cleaned = new TextDecoder().decode(sanitizePackServerProperties(
    new TextEncoder().encode(
      'motd=Hi\nonline-mode=false\nrcon.password=known\nserver-port=1\nlevel-name=plugins\n')));
  expect(cleaned).toContain('motd=Hi');
  expect(cleaned).not.toContain('online-mode');
  expect(cleaned).not.toContain('rcon.password');
  expect(cleaned).not.toContain('server-port');
  expect(cleaned).not.toContain('level-name');
  expect(safePackPath('config/example.toml', { index: false })).toBe('config/example.toml');
});
