/**
 * In-memory progress record for long server-side operations
 * (addon/modpack install, backup create/restore), read through the
 * existing `addons` / `game-backups` state endpoints and polled by
 * the panel task tray every 2s.
 *
 * Advisory only: a panel restart loses it, exactly like the install
 * lock state today. No DB schema, no SSE. Records form a per-service
 * stack so a nested op (the pre-restore safety backup inside a
 * restore) shows its own bytes, then the outer op reappears.
 *
 * Terminal outcome (bughunt12 M1): when an op finishes, its record
 * moves to a per-service outcome slot kept for OUTCOME_TTL_MS with
 * outcome done/error. A watcher in another tab therefore learns the
 * real result instead of guessing from the record's disappearance —
 * disappearance without a matching outcome means "unknown" (panel
 * restart, stale expiry), never success.
 *
 * Percent honesty: producers only fill filesDone/filesTotal or
 * bytesDone/bytesTotal when both sides are real (modpack plan,
 * known artifact size). Backup create has no knowable total, so it
 * reports bytesDone only and the client shows bytes + elapsed.
 */

export type OpProgressKind =
  | 'addon' | 'modpack' | 'backup-create' | 'backup-restore'
  | 'snap-export' | 'snap-import' | 'world-import';

export interface OpProgressRecord {
  /** Unique per op instance; watchers match outcomes by id. */
  id: string;
  kind: OpProgressKind;
  /** Machine phase id; the client maps it to localized copy. */
  phase: string;
  label?: string;
  filesDone?: number;
  filesTotal?: number;
  bytesDone?: number;
  bytesTotal?: number;
  startedAt: number;
  /** Last phase/byte update; staleness is measured from here so a
   *  long-but-active op (>2h restore) never expires mid-flight. */
  updatedAt: number;
  /** Set only on the terminal outcome copy. */
  outcome?: 'done' | 'error';
  /** User-facing failure message, when the error carried one. */
  error?: string;
  finishedAt?: number;
}

export interface OpProgressHandle {
  update(patch: Partial<Omit<OpProgressRecord,
    'id' | 'kind' | 'startedAt' | 'updatedAt' | 'outcome' | 'finishedAt'>>): void;
  /** Remove without recording an outcome (result unknown to watchers). */
  clear(): void;
  /** Record the terminal outcome and remove from the running stack. */
  finish(outcome: 'done' | 'error', error?: unknown): void;
}

/** A record with no update for this long is treated as abandoned. */
const STALE_MS = 2 * 60 * 60_000;
/** How long a finished op's outcome stays readable for watchers. */
export const OP_OUTCOME_TTL_MS = 10 * 60_000;

const stacks = new Map<string, OpProgressRecord[]>();
const outcomes = new Map<string, OpProgressRecord>();
let seq = 0;

/* Round9 memory bound: expiry was only applied when the SAME service
   was read again, so outcomes/stacks for services that finished (or
   were deleted) and never polled again accumulated for the life of
   the process — one entry per service ever operated on. Sweep
   opportunistically once either map grows past a small threshold;
   only already-expired outcomes and fully-stale stacks are dropped,
   never a live record. */
const SWEEP_THRESHOLD = 512;
function sweepExpired(now: number): void {
  if (outcomes.size > SWEEP_THRESHOLD) {
    for (const [serviceId, outcome] of outcomes) {
      if (now - (outcome.finishedAt ?? 0) > OP_OUTCOME_TTL_MS) {
        outcomes.delete(serviceId);
      }
    }
  }
  if (stacks.size > SWEEP_THRESHOLD) {
    for (const [serviceId, stack] of stacks) {
      const live = stack.filter((record) => now - record.updatedAt <= STALE_MS);
      if (!live.length) stacks.delete(serviceId);
      else if (live.length !== stack.length) stacks.set(serviceId, live);
    }
  }
}

function removeFromStack(serviceId: string, record: OpProgressRecord): void {
  const current = stacks.get(serviceId);
  if (!current) return;
  const index = current.indexOf(record);
  if (index >= 0) current.splice(index, 1);
  if (!current.length) stacks.delete(serviceId);
}

/** Only typed user errors (code + status) expose their message to
 *  watchers; unexpected failures stay generic so internals (paths,
 *  node endpoints) never ride the outcome slot. */
function outcomeErrorMessage(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const err = error as { code?: unknown; status?: unknown; message?: unknown };
  if (typeof err.code !== 'string' || typeof err.status !== 'number') {
    return undefined;
  }
  return typeof err.message === 'string' && err.message.trim()
    ? err.message.trim().slice(0, 300)
    : undefined;
}

export function beginOpProgress(
  serviceId: string,
  init: Omit<OpProgressRecord, 'id' | 'startedAt' | 'updatedAt'>
    & { startedAt?: number },
  options: { deferUntilUpdate?: boolean } = {},
): OpProgressHandle {
  const now = Date.now();
  sweepExpired(now);
  seq += 1;
  const record: OpProgressRecord = {
    ...init,
    id: `op-${now.toString(36)}-${seq}`,
    startedAt: init.startedAt ?? now,
    updatedAt: init.startedAt ?? now,
  };
  /* Deferred records (backup create) stay invisible until the first
     real update, so a validation-rejected attempt never flashes a
     running record over another op (bughunt12 L10). A deferred op
     that finishes without ever updating records no outcome either:
     its caller already holds the result. */
  let pushed = false;
  let settled = false;
  const push = () => {
    // Bughunt16: a stale-pruned record must reappear on its next update;
    // the old pushed flag kept long ops invisible forever after pruning.
    const stack = stacks.get(serviceId) ?? [];
    if (!stack.includes(record)) stack.push(record);
    stacks.set(serviceId, stack);
    pushed = true;
  };
  if (!options.deferUntilUpdate) push();
  return {
    update(patch) {
      if (settled) return;
      push();
      Object.assign(record, patch);
      record.updatedAt = Date.now();
    },
    clear() {
      if (settled) return;
      settled = true;
      removeFromStack(serviceId, record);
    },
    finish(outcome, error) {
      if (settled) return;
      settled = true;
      removeFromStack(serviceId, record);
      if (!pushed) return;
      outcomes.set(serviceId, {
        ...record,
        outcome,
        error: outcome === 'error' ? outcomeErrorMessage(error) : undefined,
        finishedAt: Date.now(),
      });
    },
  };
}

/** Run `run` with a progress record; the terminal outcome (done or
 *  error) is recorded for watchers before the result propagates. */
export async function withOpProgress<T>(
  serviceId: string,
  init: Omit<OpProgressRecord, 'id' | 'startedAt' | 'updatedAt'>,
  run: (progress: OpProgressHandle) => Promise<T>,
  options: { deferUntilUpdate?: boolean } = {},
): Promise<T> {
  const progress = beginOpProgress(serviceId, init, options);
  try {
    const result = await run(progress);
    progress.finish('done');
    return result;
  } catch (error) {
    progress.finish('error', error);
    throw error;
  }
}

/**
 * Top-of-stack running record for a service, or null. Returns a copy.
 * Stale entries are dropped individually — one abandoned record must
 * not delete a still-active op below it in the stack.
 */
export function getOpProgress(
  serviceId: string, now = Date.now(),
): OpProgressRecord | null {
  const stack = stacks.get(serviceId);
  if (!stack?.length) return null;
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (now - stack[i].updatedAt > STALE_MS) stack.splice(i, 1);
  }
  if (!stack.length) {
    stacks.delete(serviceId);
    return null;
  }
  return { ...stack[stack.length - 1] };
}

/** Latest terminal outcome for a service, kept OP_OUTCOME_TTL_MS. */
export function getOpOutcome(
  serviceId: string, now = Date.now(),
): OpProgressRecord | null {
  const outcome = outcomes.get(serviceId);
  if (!outcome) return null;
  if (now - (outcome.finishedAt ?? 0) > OP_OUTCOME_TTL_MS) {
    outcomes.delete(serviceId);
    return null;
  }
  return { ...outcome };
}

/**
 * Merge the record + outcome into an existing state-endpoint payload.
 * This is the whole endpoint change: `addons` and `game-backups`
 * responses gain `opProgress` / `opOutcome` fields (null when idle).
 */
export function withOpProgressField<T extends Record<string, unknown>>(
  state: T, serviceId: string,
): T & {
  opProgress: OpProgressRecord | null;
  opOutcome: OpProgressRecord | null;
} {
  return {
    ...state,
    opProgress: getOpProgress(serviceId),
    opOutcome: getOpOutcome(serviceId),
  };
}

export function clearOpProgressForTests(): void {
  stacks.clear();
  outcomes.clear();
}
