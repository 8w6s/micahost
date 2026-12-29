import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { database } from './accounts';
import {
  getDbBackendState, mirrorSqliteToShibadb, openNativeShibadb,
  setDbBackendMode, verifyShibadbMirror, type KvAdapter,
} from './db-backend';

const dir = mkdtempSync(join(tmpdir(), 'mica-db-backend-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');

function fakeAdapter(): KvAdapter & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    put: (ns, key, value) => { store.set(`${ns}\0${key}`, value); },
    get: (ns, key) => store.get(`${ns}\0${key}`) ?? null,
    count: (ns) => [...store.keys()].filter((key) => key.startsWith(`${ns}\0`)).length,
    backup: () => {},
    close: () => {},
  };
}

describe('db backend beta', () => {
  beforeAll(() => { database(); });
  afterAll(() => { delete process.env.MICAHOST_DB; });

  test('defaults to sqlite and rejects unknown modes', () => {
    expect(getDbBackendState().mode).toBe('sqlite');
    expect(() => setDbBackendMode('mysql')).toThrow();
    expect(setDbBackendMode('sqlite').mode).toBe('sqlite');
  });

  test('enabling beta without native library fails closed', () => {
    const saved = process.env.MICAHOST_SHIBADB_LIB;
    delete process.env.MICAHOST_SHIBADB_LIB;
    try {
      if (!getDbBackendState().nativeAvailable) {
        expect(() => setDbBackendMode('shibadb-beta')).toThrow(/native/);
        expect(getDbBackendState().mode).toBe('sqlite');
      }
    } finally {
      if (saved) process.env.MICAHOST_SHIBADB_LIB = saved;
    }
  });

  test('mirror writes every table as documents and verifies', () => {
    database().run("INSERT OR IGNORE INTO shop_settings (key, value, updated_at) VALUES ('probe', 'x', 1)");
    const adapter = fakeAdapter();
    const report = mirrorSqliteToShibadb(adapter);
    expect(report.verified).toBe(true);
    expect(report.totalRows).toBeGreaterThan(0);
    expect(report.checksum).toHaveLength(64);
    expect(adapter.count('shop_settings')).toBeGreaterThan(0);
    const verify = verifyShibadbMirror(adapter);
    expect(verify.ok).toBe(true);
    // Injection-shaped data stays inert data in the KV store.
    database().run("INSERT OR IGNORE INTO shop_settings (key, value, updated_at) VALUES ('evil', ?, 1)",
      ["'; DROP TABLE accounts; --"]);
    const again = mirrorSqliteToShibadb(adapter);
    expect(again.verified).toBe(true);
    const accounts = database().query<{ n: number }, []>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='accounts'",
    ).get();
    expect(accounts?.n).toBe(1);
  });

  test('native shibadb round-trip when library is present', () => {
    if (!getDbBackendState().nativeAvailable) return;
    const path = join(dir, 'native.shiba');
    const kv = openNativeShibadb(path);
    kv.put('users', 'alice', '{"role":"admin"}');
    expect(kv.get('users', 'alice')).toBe('{"role":"admin"}');
    expect(kv.count('users')).toBe(1);
    kv.backup(join(dir, 'native-backup.shiba'));
    kv.close();
    const reopened = openNativeShibadb(path);
    expect(reopened.get('users', 'alice')).toBe('{"role":"admin"}');
    reopened.close();
  });
});
