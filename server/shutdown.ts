import { closeDatabase, database } from './accounts';
import { customerEmailQueueDrained, flushCustomerEmailBuffers } from './notifications';

/**
 * Đợt 23: graceful shutdown drain shared by the API process
 * (server/index.ts) and the Astro web process (src/middleware.ts).
 *
 * Before this, SIGTERM closed VNC + the HTTP app and exited: scheduler
 * ticks kept firing during the stop, in-flight ticks and queued
 * customer mail were cut mid-flight, the in-memory email outbox/log
 * buffers (<=50 rows each) were lost, and the WAL was left for the
 * next boot to replay.
 *
 * Contract: callers clear their intervals first, then drain named
 * tasks inside a fixed budget (Promise.race — a hung tick/mail send
 * cannot block systemd restart), flush the email buffers to the
 * durable outbox, checkpoint + close the DB, and exit. The hard cap
 * in each entrypoint still force-exits if even this hangs.
 */

export interface DrainTask {
  name: string;
  run: () => Promise<unknown>;
}

export interface DrainResult {
  /** Tasks that settled (fulfilled or rejected) within the budget. */
  settled: string[];
  /** Tasks still running when the budget expired. */
  timedOut: string[];
  /** Tasks that rejected within the budget. */
  failed: string[];
}

/** Run every task now; resolve when all settle or the budget ends,
 *  whichever comes first. Never rejects. */
export async function drainWithBudget(
  tasks: DrainTask[],
  budgetMs: number,
): Promise<DrainResult> {
  const settled = new Set<string>();
  const failed = new Set<string>();
  const running = tasks.map((task) => Promise.resolve()
    .then(task.run)
    .then(
      () => { settled.add(task.name); },
      () => { settled.add(task.name); failed.add(task.name); },
    ));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, budgetMs));
    timer.unref?.();
  });
  await Promise.race([Promise.all(running), budget]);
  if (timer) clearTimeout(timer);
  return {
    settled: tasks.filter((t) => settled.has(t.name)).map((t) => t.name),
    timedOut: tasks.filter((t) => !settled.has(t.name)).map((t) => t.name),
    failed: tasks.filter((t) => failed.has(t.name)).map((t) => t.name),
  };
}

/** Flush buffered mail to the durable outbox, then wait (within the
 *  caller's budget) for the queue to send what it can. Mail still
 *  queued at budget end stays persisted for the next boot. */
export function emailDrainTask(): DrainTask {
  return {
    name: 'email',
    run: async () => {
      flushCustomerEmailBuffers();
      await customerEmailQueueDrained();
    },
  };
}

/** Final buffer flush + WAL checkpoint + close. Best-effort: a busy
 *  checkpoint (the sibling web/API process still holding the DB)
 *  must not prevent close/exit. */
export function checkpointAndCloseDatabase(): void {
  try { flushCustomerEmailBuffers(); } catch { /* DB already gone */ }
  try {
    database().run('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch { /* busy/non-WAL: next boot replays, close still proceeds */ }
  try { closeDatabase(); } catch { /* already closed */ }
}
