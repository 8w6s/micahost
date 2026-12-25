import { createHash } from 'node:crypto';
import { database } from './accounts';

/**
 * M8: idempotency keys for money-moving POSTs. A key is claimed (pending)
 * before execution; a concurrent duplicate gets 'idempotency in progress',
 * a later duplicate replays the stored result/error without re-debiting,
 * and the same key with a different request fingerprint is a conflict.
 * Clients generate one key per user intent, keep it across network-error
 * retries, and rotate it after any completed HTTP response.
 */

const schemaReadyFor = new WeakSet<object>();
export function ensureIdempotencySchema(db: ReturnType<typeof database>): void {
  if (schemaReadyFor.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS money_idempotency (
    account_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
    result_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, action, idempotency_key)
  )`);
  schemaReadyFor.add(db);
}

export function idempotencyFingerprint(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export interface IdempotentInput {
  accountId: number;
  action: string;
  key?: string | null;
  fingerprint: string;
  now?: number;
}

type Claim<T> = { kind: 'run' } | { kind: 'replay'; value: T };

function claim<T>(input: IdempotentInput): Claim<T> {
  const db = database();
  ensureIdempotencySchema(db);
  const now = input.now ?? Date.now();
  const run = db.transaction((): Claim<T> => {
    const existing = db.query<{
      fingerprint: string; status: string; result_json: string | null;
    }, [number, string, string]>(
      `SELECT fingerprint, status, result_json FROM money_idempotency
       WHERE account_id = ? AND action = ? AND idempotency_key = ?`,
    ).get(input.accountId, input.action, input.key!);
    if (!existing) {
      db.query(`INSERT INTO money_idempotency
        (account_id, action, idempotency_key, fingerprint, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?)`)
        .run(input.accountId, input.action, input.key!, input.fingerprint, now, now);
      return { kind: 'run' };
    }
    if (existing.fingerprint !== input.fingerprint) throw new Error('idempotency conflict');
    if (existing.status === 'pending') throw new Error('idempotency in progress');
    const stored = existing.result_json ? JSON.parse(existing.result_json) as unknown : null;
    if (existing.status === 'failed') {
      const message = (stored as { error?: string } | null)?.error ?? 'request failed';
      throw new Error(message);
    }
    return { kind: 'replay', value: stored as T };
  });
  return run.immediate();
}

function settle(input: IdempotentInput, status: 'completed' | 'failed', payload: unknown): void {
  const db = database();
  ensureIdempotencySchema(db);
  db.query(`UPDATE money_idempotency SET status = ?, result_json = ?, updated_at = ?
    WHERE account_id = ? AND action = ? AND idempotency_key = ? AND status = 'pending'`)
    .run(status, JSON.stringify(payload ?? null), Date.now(),
      input.accountId, input.action, input.key!);
}

function validKey(key: string | null | undefined): key is string {
  return typeof key === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(key);
}

export function runIdempotentSync<T>(input: IdempotentInput, fn: () => T): T {
  if (input.key === undefined || input.key === null || input.key === '') return fn();
  if (!validKey(input.key)) throw new Error('invalid idempotency key');
  const claimed = claim<T>(input);
  if (claimed.kind === 'replay') return claimed.value;
  try {
    const value = fn();
    settle(input, 'completed', value);
    return value;
  } catch (error) {
    settle(input, 'failed', { error: error instanceof Error ? error.message : 'request failed' });
    throw error;
  }
}

export async function runIdempotent<T>(input: IdempotentInput, fn: () => Promise<T>): Promise<T> {
  if (input.key === undefined || input.key === null || input.key === '') return fn();
  if (!validKey(input.key)) throw new Error('invalid idempotency key');
  const claimed = claim<T>(input);
  if (claimed.kind === 'replay') return claimed.value;
  try {
    const value = await fn();
    settle(input, 'completed', value);
    return value;
  } catch (error) {
    settle(input, 'failed', { error: error instanceof Error ? error.message : 'request failed' });
    throw error;
  }
}

/** Extract key from JSON body (`idempotency_key`) or Idempotency-Key header. */
export function idempotencyKeyFrom(
  body: Record<string, unknown> | null | undefined,
  request?: Request,
): string | undefined {
  const fromBody = body?.idempotency_key;
  if (typeof fromBody === 'string' && fromBody) return fromBody;
  const fromHeader = request?.headers.get('idempotency-key');
  return fromHeader || undefined;
}
