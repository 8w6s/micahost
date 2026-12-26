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
 * Percent honesty: producers only fill filesDone/filesTotal or
 * bytesDone/bytesTotal when both sides are real (modpack plan,
 * known artifact size). Backup create has no knowable total, so it
 * reports bytesDone only and the client shows bytes + elapsed.
 */

export type OpProgressKind =
  | 'addon' | 'modpack' | 'backup-create' | 'backup-restore';

export interface OpProgressRecord {
  kind: OpProgressKind;
  /** Machine phase id; the client maps it to localized copy. */
  phase: string;
  label?: string;
  filesDone?: number;
  filesTotal?: number;
  bytesDone?: number;
  bytesTotal?: number;
  startedAt: number;
}

export interface OpProgressHandle {
  update(patch: Partial<Omit<OpProgressRecord, 'kind' | 'startedAt'>>): void;
  clear(): void;
}

/** A record older than this is treated as abandoned (hung op). */
const STALE_MS = 2 * 60 * 60_000;

const stacks = new Map<string, OpProgressRecord[]>();

export function beginOpProgress(
  serviceId: string,
  init: Omit<OpProgressRecord, 'startedAt'> & { startedAt?: number },
): OpProgressHandle {
  const record: OpProgressRecord = {
    ...init, startedAt: init.startedAt ?? Date.now(),
  };
  const stack = stacks.get(serviceId) ?? [];
  stack.push(record);
  stacks.set(serviceId, stack);
  let cleared = false;
  return {
    update(patch) {
      if (cleared) return;
      Object.assign(record, patch);
    },
    clear() {
      if (cleared) return;
      cleared = true;
      const current = stacks.get(serviceId);
      if (!current) return;
      const index = current.indexOf(record);
      if (index >= 0) current.splice(index, 1);
      if (!current.length) stacks.delete(serviceId);
    },
  };
}

/** Run `run` with a progress record that always clears on exit. */
export async function withOpProgress<T>(
  serviceId: string,
  init: Omit<OpProgressRecord, 'startedAt'>,
  run: (progress: OpProgressHandle) => Promise<T>,
): Promise<T> {
  const progress = beginOpProgress(serviceId, init);
  try {
    return await run(progress);
  } finally {
    progress.clear();
  }
}

/** Top-of-stack record for a service, or null. Returns a copy. */
export function getOpProgress(
  serviceId: string, now = Date.now(),
): OpProgressRecord | null {
  const stack = stacks.get(serviceId);
  if (!stack?.length) return null;
  const record = stack[stack.length - 1];
  if (now - record.startedAt > STALE_MS) {
    stacks.delete(serviceId);
    return null;
  }
  return { ...record };
}

/**
 * Merge the record into an existing state-endpoint payload. This is
 * the whole endpoint change: `addons` and `game-backups` responses
 * gain an `opProgress` field (null when idle).
 */
export function withOpProgressField<T extends Record<string, unknown>>(
  state: T, serviceId: string,
): T & { opProgress: OpProgressRecord | null } {
  return { ...state, opProgress: getOpProgress(serviceId) };
}

export function clearOpProgressForTests(): void {
  stacks.clear();
}
