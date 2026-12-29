import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// env-store resolves .env from process.cwd() at import time, so import it from inside a temp dir.
const originalCwd = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'micahost-env-'));
const envPath = join(dir, '.env');
let store: typeof import('./env-store');

beforeAll(async () => {
  // Pin the target file explicitly: module cache order in a shared
  // test process must not decide which .env this suite writes.
  process.env.MICAHOST_ENV_FILE = envPath;
  process.chdir(dir);
  store = await import('./env-store');
  process.chdir(originalCwd);
});

afterAll(() => {
  delete process.env.MICAHOST_ENV_FILE;
  for (const key of ['MICA_TEST_A', 'MICA_TEST_B', 'MICA_TEST_C', 'MICA_TEST_D', 'MICA_TEST_E']) delete process.env[key];
  rmSync(dir, { recursive: true, force: true });
});

test('writes .env with 0600 permissions', () => {
  writeFileSync(envPath, 'EXISTING=1\n', { mode: 0o644 });
  store.upsertEnvEntry('MICA_TEST_A', 'value');
  // Windows does not expose POSIX mode bits through stat().
  if (process.platform !== 'win32') {
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
  }
  expect(store.readEnvEntries().some((entry) => entry.key === 'MICA_TEST_A')).toBe(true);
});

test('rejects invalid keys and values with newlines', () => {
  expect(() => store.upsertEnvEntry('1BAD', 'x')).toThrow();
  expect(() => store.upsertEnvEntry('BAD-KEY', 'x')).toThrow();
  expect(() => store.upsertEnvEntry('A', 'x')).toThrow();
  expect(() => store.upsertEnvEntry('MICA_TEST_B', 'line1\nline2')).toThrow();
  expect(() => store.upsertEnvEntry('MICA_TEST_B', 'line1\rline2')).toThrow();
  expect(() => store.upsertEnvEntry('MICA_TEST_B', 'nul\0')).toThrow();
});

const tricky: Record<string, string> = {
  MICA_TEST_B: 'C:\\path\\to\\n\\t\\\\file',
  MICA_TEST_C: `it's "quoted"`,
  MICA_TEST_D: '$HOME/literal ${HOME}',
  MICA_TEST_E: 'value # not a comment',
};

test('roundtrips tricky values through readEnvEntries', () => {
  for (const [key, value] of Object.entries(tricky)) store.upsertEnvEntry(key, value);
  const entries = new Map(store.readEnvEntries().map((entry) => [entry.key, entry]));
  for (const [key, value] of Object.entries(tricky)) {
    expect(entries.get(key)?.value).toBe(value);
    expect(entries.get(key)?.masked).not.toContain(value);
  }
  expect(entries.get('EXISTING')?.value).toBe('1');
});

test('roundtrips tricky values through Bun .env loader', () => {
  const script = `console.log(JSON.stringify({ ${Object.keys(tricky).map((k) => `${k}: process.env.${k}`).join(', ')} }))`;
  const cleanEnv: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
  const result = Bun.spawnSync([process.execPath, '-e', script], { cwd: dir, env: cleanEnv });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual(tricky);
});

test('deletes entries', () => {
  store.deleteEnvEntry('MICA_TEST_A');
  expect(store.readEnvEntries().some((entry) => entry.key === 'MICA_TEST_A')).toBe(false);
  expect(process.env.MICA_TEST_A).toBeUndefined();
});

test('blocks code-execution / loader / trust-chain variables', () => {
  for (const key of ['NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'PATH', 'BUN_CONFIG_VERBOSE_FETCH', 'MICAHOST_UPDATE_PUBLIC_KEY', 'node_options']) {
    expect(store.isBlockedEnvKey(key)).toBe(true);
    expect(() => store.upsertEnvEntry(key, 'x')).toThrow();
    expect(() => store.deleteEnvEntry(key)).toThrow();
  }
  expect(store.isBlockedEnvKey('MICAHOST_ORIGIN')).toBe(false);
  store.upsertEnvEntry('MICA_TEST_OK', 'fine');
  expect(store.readEnvEntries().find((e) => e.key === 'MICA_TEST_OK')?.masked).toBe('••••••••');
  delete process.env.MICA_TEST_OK;
});
