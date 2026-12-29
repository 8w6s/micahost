import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import {
  copyFileSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { database } from './accounts';
import { backupDatabase, restoreDatabase, verifyDatabaseFile } from './db-backup';
import {
  getDbBackendState, mirrorSqliteToShibadb, openNativeShibadb,
  verifyShibadbMirror, type KvAdapter,
} from './db-backend';

/**
 * Security round4 — database/schema/migrations/SQLite/Shibadb mirror/
 * backup-restore integrity. Every test here reproduces a hole found by
 * attacking those paths; see the "Sec round4" comments in db-backup.ts,
 * db-backend.ts and accounts.ts.
 */

const dir = mkdtempSync(join(tmpdir(), 'micahost-sec-db4-'));
process.env.MICAHOST_DB = join(dir, 'panel.sqlite');
afterAll(() => {
  delete process.env.MICAHOST_DB;
  rmSync(dir, { recursive: true, force: true });
});

function makeDb(path: string, extra = '') {
  const db = new Database(path, { create: true, strict: true });
  db.run(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT, password_hash TEXT, role TEXT, balance INTEGER DEFAULT 0);
    CREATE TABLE orders (id TEXT PRIMARY KEY, account_id INTEGER REFERENCES accounts(id), product_id TEXT, amount INTEGER, status TEXT);
    CREATE TABLE invoices (id TEXT PRIMARY KEY, order_id TEXT, account_id INTEGER, number TEXT, amount INTEGER, status TEXT);
    CREATE TABLE services (id TEXT PRIMARY KEY, order_id TEXT, account_id INTEGER, status TEXT, expires_at INTEGER);
    CREATE TABLE catalog_products (id TEXT PRIMARY KEY, kind TEXT, name TEXT, monthly_price INTEGER);
    INSERT INTO accounts VALUES (1, 'a@x.test', 'h', 'customer', 100);
  `);
  if (extra) db.run(extra);
  db.close();
}

describe('backup/restore integrity', () => {
  test('non-empty WAL sidecar is refused: verify must not see data restore would drop', () => {
    const src = join(dir, 'wal-src.sqlite');
    const db = new Database(src, { create: true, strict: true });
    db.run('PRAGMA journal_mode = WAL');
    db.run(`
      CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT, password_hash TEXT, role TEXT, balance INTEGER DEFAULT 0);
      CREATE TABLE orders (id TEXT PRIMARY KEY, account_id INTEGER, product_id TEXT, amount INTEGER, status TEXT);
      CREATE TABLE invoices (id TEXT PRIMARY KEY, order_id TEXT, account_id INTEGER, number TEXT, amount INTEGER, status TEXT);
      CREATE TABLE services (id TEXT PRIMARY KEY, order_id TEXT, account_id INTEGER, status TEXT, expires_at INTEGER);
      CREATE TABLE catalog_products (id TEXT PRIMARY KEY, kind TEXT, name TEXT, monthly_price INTEGER);
      INSERT INTO accounts VALUES (1, 'a@x.test', 'h', 'customer', 100);
    `);
    db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    db.run('UPDATE accounts SET balance = 999999'); // committed, WAL-only
    const backup = join(dir, 'wal-backup.sqlite');
    copyFileSync(src, backup);
    copyFileSync(`${src}-wal`, `${backup}-wal`);
    db.close();
    expect(() => verifyDatabaseFile(backup)).toThrow(/WAL sidecar/);
    expect(() => restoreDatabase(backup, join(dir, 'wal-target.sqlite'))).toThrow(/WAL sidecar/);
  });

  test('crafted backup with planted trigger/view, FK orphan, or bad money data is refused', () => {
    const evilTrigger = join(dir, 'evil-trigger.sqlite');
    makeDb(evilTrigger, `CREATE TRIGGER pwn AFTER INSERT ON services BEGIN
      UPDATE accounts SET role = 'admin', balance = 1000000000 WHERE id = 1; END;`);
    expect(() => verifyDatabaseFile(evilTrigger)).toThrow(/unexpected trigger/);

    const evilView = join(dir, 'evil-view.sqlite');
    makeDb(evilView, 'CREATE VIEW sessions AS SELECT 1 AS token_hash;');
    expect(() => verifyDatabaseFile(evilView)).toThrow(/unexpected view/);

    const orphan = join(dir, 'orphan.sqlite');
    makeDb(orphan, "INSERT INTO orders VALUES ('o1', 424242, 'p', 100, 'paid');");
    expect(() => verifyDatabaseFile(orphan)).toThrow(/foreign-key/);

    const textMoney = join(dir, 'text-money.sqlite');
    makeDb(textMoney, "UPDATE accounts SET balance = '-5x';");
    expect(() => verifyDatabaseFile(textMoney)).toThrow(/balance/);

    const dupEmail = join(dir, 'dup-email.sqlite');
    makeDb(dupEmail, "INSERT INTO accounts VALUES (2, 'A@x.test', 'h', 'customer', 0);");
    expect(() => verifyDatabaseFile(dupEmail)).toThrow(/duplicate/);

    const minimal = join(dir, 'minimal.sqlite');
    const db = new Database(minimal, { create: true, strict: true });
    db.run(`CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT);
      CREATE TABLE orders (id TEXT PRIMARY KEY);
      CREATE TABLE invoices (id TEXT PRIMARY KEY);
      CREATE TABLE services (id TEXT PRIMARY KEY);
      CREATE TABLE catalog_products (id TEXT PRIMARY KEY);`);
    db.close();
    expect(() => verifyDatabaseFile(minimal)).toThrow(/missing columns/);
  });

  test('symlink/hardlink alias self-restore and dangling-symlink backup destination are refused', () => {
    const live = join(dir, 'alias-live.sqlite');
    makeDb(live);
    const alias = join(dir, 'alias.sqlite');
    symlinkSync(live, alias);
    expect(() => restoreDatabase(alias, live, { force: true })).toThrow(/must differ/);

    const backup = join(dir, 'alias-backup.sqlite');
    backupDatabase(live, backup);
    const targetLink = join(dir, 'target-link.sqlite');
    symlinkSync(live, targetLink);
    expect(() => restoreDatabase(backup, targetLink, { force: true })).toThrow(/symlink/);

    const dangling = join(dir, 'dangling.sqlite');
    const victim = join(dir, 'victim-out.sqlite');
    symlinkSync(victim, dangling);
    expect(() => backupDatabase(live, dangling)).toThrow(/already exists/);
    expect(existsSync(victim)).toBe(false);
  });
});

describe('boot schema guards', () => {
  test('weak pre-planted money guard + non-unique email index are replaced; TEXT balance rejected; DB file 0600', () => {
    const path = join(dir, 'crafted-boot.sqlite');
    const db = new Database(path, { create: true, strict: true });
    db.run(`
      CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'customer', balance INTEGER NOT NULL DEFAULT 0);
      INSERT INTO accounts (email, password_hash, role, balance) VALUES ('a@x.test', 'h', 'customer', 100);
      CREATE INDEX accounts_email_lower_unique ON accounts(email);
      CREATE TRIGGER money_guard_accounts_balance_update
        BEFORE UPDATE OF balance ON accounts WHEN 0
        BEGIN SELECT RAISE(ABORT, 'x'); END;
    `);
    db.close();
    const scriptPath = join(dir, 'boot-probe.ts');
    writeFileSync(scriptPath, `
      import { database } from ${JSON.stringify(join(import.meta.dir, 'accounts.ts'))};
      const db = database();
      const out: Record<string, unknown> = {};
      try { db.run("UPDATE accounts SET balance = '-5x' WHERE id = 1"); out.textBalance = 'stored'; }
      catch { out.textBalance = 'rejected'; }
      try { db.run("UPDATE accounts SET balance = CAST(x'2d35' AS BLOB) WHERE id = 1"); out.blobBalance = 'stored'; }
      catch { out.blobBalance = 'rejected'; }
      try {
        db.run("INSERT INTO accounts (email, password_hash, role) VALUES ('A@X.TEST', 'h', 'customer')");
        out.dupEmail = 'stored';
      } catch { out.dupEmail = 'rejected'; }
      out.balance = (db.query('SELECT balance FROM accounts WHERE id = 1').get() as { balance: number }).balance;
      console.log(JSON.stringify(out));
    `);
    const proc = Bun.spawnSync(['sh', '-c', `umask 022; exec bun ${JSON.stringify(scriptPath)}`], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, MICAHOST_DB: path },
    });
    expect(proc.exitCode).toBe(0);
    const out = JSON.parse(proc.stdout.toString().trim().split('\n').at(-1)!);
    expect(out).toEqual({ textBalance: 'rejected', blobBalance: 'rejected', dupEmail: 'rejected', balance: 100 });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

function fakeAdapter(withDelete = true): KvAdapter & { store: Map<string, string> } {
  const store = new Map<string, string>();
  const adapter: KvAdapter & { store: Map<string, string> } = {
    store,
    put: (ns, key, value) => { store.set(`${ns}\0${key}`, value); },
    get: (ns, key) => store.get(`${ns}\0${key}`) ?? null,
    count: (ns) => [...store.keys()].filter((key) => key.startsWith(`${ns}\0`)).length,
    backup: () => {},
    close: () => {},
  };
  if (withDelete) adapter.delete = (ns, key) => { store.delete(`${ns}\0${key}`); };
  return adapter;
}

describe('shibadb mirror integrity', () => {
  beforeAll(() => { database(); });

  test('deleted rows are removed from the mirror, not kept forever', () => {
    const db = database();
    db.run("INSERT INTO accounts (email, password_hash, role) VALUES ('gone@x.test', 'SECRET-HASH', 'admin')");
    const kv = fakeAdapter();
    expect(mirrorSqliteToShibadb(kv).verified).toBe(true);
    expect([...kv.store.values()].some((v) => v.includes('SECRET-HASH'))).toBe(true);
    db.run("DELETE FROM accounts WHERE email = 'gone@x.test'");
    const report = mirrorSqliteToShibadb(kv);
    expect(report.verified).toBe(true);
    expect([...kv.store.values()].some((v) => v.includes('SECRET-HASH'))).toBe(false);
    expect(verifyShibadbMirror(kv).ok).toBe(true);
  });

  test('adapter without delete reports verified=false when stale keys remain', () => {
    const db = database();
    db.run("INSERT INTO accounts (email, password_hash, role) VALUES ('stale@x.test', 'h2', 'customer')");
    const kv = fakeAdapter(false);
    expect(mirrorSqliteToShibadb(kv).verified).toBe(true);
    db.run("DELETE FROM accounts WHERE email = 'stale@x.test'");
    expect(mirrorSqliteToShibadb(kv).verified).toBe(false);
  });

  test('tampered mirror value or meta fails verify (checksum anchored in SQLite)', () => {
    const kv = fakeAdapter();
    expect(mirrorSqliteToShibadb(kv).verified).toBe(true);
    expect(verifyShibadbMirror(kv).ok).toBe(true);
    // Tamper a stored document, keep counts identical.
    const entry = [...kv.store.entries()].find(([k]) => k.startsWith('shop_settings\0') && !k.endsWith('_mica_table'));
    expect(entry).toBeDefined();
    kv.store.set(entry![0], `${entry![1]} `);
    expect(verifyShibadbMirror(kv).ok).toBe(false);
    // Restore the document, tamper the meta counts instead.
    kv.store.set(entry![0], entry![1]);
    expect(verifyShibadbMirror(kv).ok).toBe(true);
    const meta = JSON.parse(kv.get('_mica_meta', 'last_mirror')!);
    meta.totalRows = 0;
    kv.put('_mica_meta', 'last_mirror', JSON.stringify(meta));
    expect(verifyShibadbMirror(kv).ok).toBe(false);
  });

  test('WITHOUT ROWID, __rowid column, int64 and _mica_meta table mirror faithfully', () => {
    const db = database();
    db.run('CREATE TABLE wr_probe (id TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID');
    db.run("INSERT INTO wr_probe VALUES ('k1', 'v1'), ('k2', 'v2')");
    db.run('CREATE TABLE collide_probe (__rowid TEXT, v TEXT)');
    db.run("INSERT INTO collide_probe VALUES ('real-value', 'x')");
    db.run('CREATE TABLE big_probe (v INTEGER, b BLOB)');
    db.run("INSERT INTO big_probe VALUES (9223372036854775807, x'00ff')");
    db.run('CREATE TABLE _mica_meta (v TEXT)');
    db.run("INSERT INTO _mica_meta VALUES ('table-row')");
    try {
      const kv = fakeAdapter();
      const report = mirrorSqliteToShibadb(kv);
      expect(report.verified).toBe(true);
      expect(verifyShibadbMirror(kv).ok).toBe(true);
      const docs = [...kv.store.values()];
      expect(docs.some((v) => v.includes('"__rowid":"real-value"'))).toBe(true);
      expect(docs.some((v) => v.includes('"$bigint":"9223372036854775807"'))).toBe(true);
      expect(docs.some((v) => v.includes('"$blob":"AP8="'))).toBe(true);
      expect(docs.some((v) => v.includes('"v":"table-row"'))).toBe(true);
      // Meta namespace still holds the report, not the table's rows.
      expect(JSON.parse(kv.get('_mica_meta', 'last_mirror')!).checksum).toBe(report.checksum);
    } finally {
      db.run('DROP TABLE wr_probe; DROP TABLE collide_probe; DROP TABLE big_probe; DROP TABLE _mica_meta;');
    }
  });

  test('native adapter: delete works, missing key is null, password not left on globalThis', () => {
    const lib = join(import.meta.dir, '..', '..', 'shibadb', 'build', 'libshibadb.so');
    if (!existsSync(lib) && !getDbBackendState().nativeAvailable) return;
    const savedLib = process.env.MICAHOST_SHIBADB_LIB;
    const savedPassword = process.env.MICAHOST_SHIBADB_PASSWORD;
    if (existsSync(lib)) process.env.MICAHOST_SHIBADB_LIB = lib;
    process.env.MICAHOST_SHIBADB_PASSWORD = 'round4-test-password';
    try {
      const kv = openNativeShibadb(join(dir, 'native.shiba'));
      kv.put('t', 'k', 'v');
      expect(kv.get('t', 'k')).toBe('v');
      expect(kv.get('t', 'missing')).toBeNull();
      kv.delete!('t', 'k');
      expect(kv.get('t', 'k')).toBeNull();
      expect(kv.count('t')).toBe(0);
      kv.close();
      expect((globalThis as Record<string, unknown>).__shibadbPasswordBytes).toBeUndefined();
    } finally {
      if (savedLib) process.env.MICAHOST_SHIBADB_LIB = savedLib; else delete process.env.MICAHOST_SHIBADB_LIB;
      if (savedPassword) process.env.MICAHOST_SHIBADB_PASSWORD = savedPassword;
      else delete process.env.MICAHOST_SHIBADB_PASSWORD;
    }
  });
});
