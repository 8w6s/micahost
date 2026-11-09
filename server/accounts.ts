import { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export type Role = 'customer' | 'admin';
export interface Account { id: number; email: string; role: Role }

const sessionSeconds = 7 * 24 * 60 * 60;
const hashOptions = { algorithm: 'argon2id', memoryCost: 65536, timeCost: 2 } as const;
let db: Database | undefined;
let dummyHash: Promise<string> | undefined;

function database() {
  if (db) return db;
  const path = process.env.MICAHOST_DB ?? resolve('data', 'micahost.sqlite');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  db = new Database(path, { create: true, strict: true });
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY NOT NULL,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
  `);
  return db;
}

export function normalizeEmail(value: string) {
  return value.trim().toLowerCase();
}

export function validEmail(email: string) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function validNewPassword(password: string) {
  return password.length >= 12 && password.length <= 128;
}

export async function createAccount(email: string, password: string, role: Role) {
  email = normalizeEmail(email);
  if (!validEmail(email) || !validNewPassword(password)) throw new Error('invalid account');
  const hash = await Bun.password.hash(password, hashOptions);
  return database().query<Account, [string, string, Role]>(`
    INSERT INTO accounts (email, password_hash, role) VALUES (?, ?, ?)
    ON CONFLICT(email) DO NOTHING RETURNING id, email, role
  `).get(email, hash, role);
}

export async function authenticate(email: string, password: string): Promise<Account | null> {
  const row = database().query<Account & { password_hash: string }, [string]>(`
    SELECT id, email, role, password_hash FROM accounts WHERE email = ?
  `).get(normalizeEmail(email));
  const hash = row?.password_hash ?? await (dummyHash ??= Bun.password.hash(randomBytes(32).toString('hex'), hashOptions));
  if (!await Bun.password.verify(password, hash) || !row) return null;
  return { id: row.id, email: row.email, role: row.role };
}

function tokenHash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function startSession(accountId: number) {
  const token = randomBytes(32).toString('hex');
  const now = Date.now();
  const store = database();
  store.query('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  store.query('INSERT INTO sessions VALUES (?, ?, ?)').run(tokenHash(token), accountId, now + sessionSeconds * 1000);
  return { token, maxAge: sessionSeconds };
}

export function sessionAccount(token: string | undefined) {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  return database().query<Account, [string, number]>(`
    SELECT accounts.id, accounts.email, accounts.role
    FROM sessions JOIN accounts ON accounts.id = sessions.account_id
    WHERE token_hash = ? AND expires_at > ?
  `).get(tokenHash(token), Date.now());
}

export function endSession(token: string | undefined) {
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    database().query('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
  }
}

export function dashboard(role: Role) {
  return role === 'admin' ? '/quan-tri/' : '/khach-hang/';
}
