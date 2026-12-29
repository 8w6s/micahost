import { createHash, randomUUID } from 'node:crypto';
import { database } from './accounts';

/**
 * Idempotency keys for money-moving POSTs (bug-hunt round 3 M8/M9).
 *
 * A key is claimed (pending) before execution; a concurrent duplicate
 * gets 'idempotency in progress' (clients MUST keep the same key and
 * retry, never rotate on 409), a later duplicate replays the stored
 * result without re-debiting, and the same key with a different request
 * fingerprint is a conflict.
 *
 * Pending rows carry a lease: async executions heartbeat `updated_at`,
 * so a pending row older than the lease means the executor crashed and
 * the next retry may take over instead of being stuck forever. Most
 * wrapped actions re-check their own state (already-paid, balance,
 * quota) inside their transaction, which bounds the takeover risk.
 *
 * Transient failures (insufficient balance, quota full, payment
 * pending...) are NOT cached: the claim is released so the same key can
 * succeed after the customer tops up. Other failures replay for 1 hour;
 * completed results replay for 30 days; rows are pruned opportunistically
 * and key creation is rate-limited per account.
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
  db.run('CREATE INDEX IF NOT EXISTS money_idempotency_account_created ON money_idempotency(account_id, created_at)');
  // Owner token per claim: after a lease takeover the old executor must
  // not settle/release/heartbeat the new owner's claim.
  const cols = db.query<{ name: string }, []>('PRAGMA table_info(money_idempotency)').all();
  if (!cols.some((c) => c.name === 'claim_token')) {
    db.run('ALTER TABLE money_idempotency ADD COLUMN claim_token TEXT');
  }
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

export const IDEMPOTENCY_PENDING_LEASE_MS = 5 * 60_000;
export const IDEMPOTENCY_FAILED_TTL_MS = 60 * 60_000;
export const IDEMPOTENCY_COMPLETED_TTL_MS = 30 * 86_400_000;
const MAX_KEYS_PER_ACCOUNT_PER_HOUR = 200;

/** Failures worth retrying with the same key once state changes. */
const TRANSIENT_ERRORS = new Set([
  'insufficient balance',
  'monthly quota full',
  'payment pending',
  'checkout unavailable',
  'product unavailable',
  'game provisioning unavailable',
  'too many collecting sessions',
  // B9: cap/stock refusals clear when state changes — never cache them
  // as permanent failures for the same idempotency key.
  'too many active sessions',
  'too many bundles',
  'session full',
  'already paid',
  'payment syncing',
  // Rate-limit/cap refusals clear with time; caching them as failed
  // replayed the refusal for 1h to clients told to keep the same key.
  'card topup rate limited',
  'card topup daily cap',
  'session not active',
  'bundle exhausted',
  // Round7 non-payment recipe flows: caps clear with time/state and
  // a stale-version refusal must not poison the key for an hour.
  'too many recipes',
  'publish rate limited',
  'recipe changed',
]);

type Claim<T> = { kind: 'run'; token: string } | { kind: 'replay'; value: T };

function claim<T>(input: IdempotentInput): Claim<T> {
  const db = database();
  ensureIdempotencySchema(db);
  const now = input.now ?? Date.now();
  const run = db.transaction((): Claim<T> => {
    // Opportunistic prune (account-scoped): completed >30d, failed >1h.
    db.query(
      `DELETE FROM money_idempotency WHERE account_id = ? AND (
         (status = 'completed' AND updated_at < ?)
         OR (status = 'failed' AND updated_at < ?))`,
    ).run(input.accountId, now - IDEMPOTENCY_COMPLETED_TTL_MS, now - IDEMPOTENCY_FAILED_TTL_MS);
    const existing = db.query<{
      fingerprint: string; status: string; result_json: string | null; updated_at: number;
    }, [number, string, string]>(
      `SELECT fingerprint, status, result_json, updated_at FROM money_idempotency
       WHERE account_id = ? AND action = ? AND idempotency_key = ?`,
    ).get(input.accountId, input.action, input.key!);
    if (!existing) {
      const recent = db.query<{ cnt: number }, [number, number]>(
        'SELECT COUNT(*) AS cnt FROM money_idempotency WHERE account_id = ? AND created_at > ?',
      ).get(input.accountId, now - 3_600_000)?.cnt ?? 0;
      if (recent >= MAX_KEYS_PER_ACCOUNT_PER_HOUR) {
        throw new Error('too many idempotency keys');
      }
      const token = randomUUID();
      db.query(`INSERT INTO money_idempotency
        (account_id, action, idempotency_key, fingerprint, status, created_at, updated_at, claim_token)
        VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`)
        .run(input.accountId, input.action, input.key!, input.fingerprint, now, now, token);
      return { kind: 'run', token };
    }
    if (existing.fingerprint !== input.fingerprint) throw new Error('idempotency conflict');
    if (existing.status === 'pending') {
      if (now - existing.updated_at <= IDEMPOTENCY_PENDING_LEASE_MS) {
        throw new Error('idempotency in progress');
      }
      // Lease expired: previous executor is presumed crashed; take over
      // with a fresh owner token so the old executor can no longer
      // settle/release/heartbeat this claim if it turns out alive.
      const token = randomUUID();
      db.query(
        `UPDATE money_idempotency SET updated_at = ?, claim_token = ?
         WHERE account_id = ? AND action = ? AND idempotency_key = ? AND status = 'pending'`,
      ).run(now, token, input.accountId, input.action, input.key!);
      return { kind: 'run', token };
    }
    let stored: unknown = null;
    if (existing.result_json) {
      try {
        stored = JSON.parse(existing.result_json) as unknown;
      } catch {
        /* Round11: a corrupt result row (partial write, manual edit,
           restore skew) threw a raw SyntaxError at every retry for
           the whole 30-day replay window. The action's outcome is
           already decided: completed must never re-run (money), so
           replay a generic success marker; failed replays a generic
           failure. Neither re-executes. */
        if (existing.status === 'failed') throw new Error('request failed');
        return { kind: 'replay', value: { ok: true, idempotentReplay: true } as T };
      }
    }
    if (existing.status === 'failed') {
      const message = (stored as { error?: string } | null)?.error ?? 'request failed';
      throw new Error(message);
    }
    return { kind: 'replay', value: stored as T };
  });
  return run.immediate();
}

function settle(input: IdempotentInput, token: string, status: 'completed' | 'failed', payload: unknown): void {
  const db = database();
  ensureIdempotencySchema(db);
  let resultJson: string;
  try {
    resultJson = JSON.stringify(payload ?? null);
  } catch {
    /* Round11: a non-serializable result (BigInt/circular) made
       settle throw on both attempts, leaving the claim pending —
       after the lease expired a retry re-executed the money action.
       Persist a generic marker instead; replay must never re-run. */
    resultJson = JSON.stringify(status === 'completed'
      ? { ok: true, idempotentReplay: true }
      : { error: 'request failed' });
  }
  db.query(`UPDATE money_idempotency SET status = ?, result_json = ?, updated_at = ?
    WHERE account_id = ? AND action = ? AND idempotency_key = ? AND status = 'pending' AND claim_token = ?`)
    .run(status, resultJson, Date.now(),
      input.accountId, input.action, input.key!, token);
}

function releaseClaim(input: IdempotentInput, token: string): void {
  const db = database();
  ensureIdempotencySchema(db);
  db.query(`DELETE FROM money_idempotency
    WHERE account_id = ? AND action = ? AND idempotency_key = ? AND status = 'pending' AND claim_token = ?`)
    .run(input.accountId, input.action, input.key!, token);
}

/**
 * M8: settle must not turn a committed money action into a retryable
 * failure. Retry once; if it still fails, log and keep the outcome —
 * the pending lease lets a later duplicate reconcile instead of the
 * client rotating keys and paying twice.
 */
function settleBestEffort(
  input: IdempotentInput,
  token: string,
  status: 'completed' | 'failed',
  payload: unknown,
): void {
  try {
    settle(input, token, status, payload);
  } catch {
    try {
      settle(input, token, status, payload);
    } catch (error) {
      console.error('idempotency settle failed', input.action, error);
    }
  }
}

function handleFailure(input: IdempotentInput, token: string, error: unknown): never {
  const message = error instanceof Error ? error.message : 'request failed';
  // B9: 'location out of stock: <region>' carries a suffix — prefix match.
  if (TRANSIENT_ERRORS.has(message) || message.startsWith('location out of stock')
    || message.startsWith('card topup rate limited')) {
    try { releaseClaim(input, token); } catch { /* lease will expire */ }
  } else {
    settleBestEffort(input, token, 'failed', { error: message });
  }
  throw error;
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
    settleBestEffort(input, claimed.token, 'completed', value);
    return value;
  } catch (error) {
    return handleFailure(input, claimed.token, error);
  }
}

export async function runIdempotent<T>(input: IdempotentInput, fn: () => Promise<T>): Promise<T> {
  if (input.key === undefined || input.key === null || input.key === '') return fn();
  if (!validKey(input.key)) throw new Error('invalid idempotency key');
  const claimed = claim<T>(input);
  if (claimed.kind === 'replay') return claimed.value;
  // Heartbeat the pending lease while async work (artifact download,
  // provisioning) runs, so a slow-but-alive execution is never taken over.
  const heartbeat = setInterval(() => {
    try {
      database().query(
        `UPDATE money_idempotency SET updated_at = ?
         WHERE account_id = ? AND action = ? AND idempotency_key = ? AND status = 'pending' AND claim_token = ?`,
      ).run(Date.now(), input.accountId, input.action, input.key!, claimed.token);
    } catch { /* best effort */ }
  }, 30_000);
  heartbeat.unref?.();
  try {
    const value = await fn();
    settleBestEffort(input, claimed.token, 'completed', value);
    return value;
  } catch (error) {
    return handleFailure(input, claimed.token, error);
  } finally {
    clearInterval(heartbeat);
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

/** M9: money POSTs must carry a key; missing key is a client bug (400). */
export function requireIdempotencyKey(
  body: Record<string, unknown> | null | undefined,
  request?: Request,
): string {
  const key = idempotencyKeyFrom(body, request);
  if (!validKey(key)) throw new Error('invalid idempotency key');
  return key;
}
