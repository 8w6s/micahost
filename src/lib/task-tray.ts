/**
 * Task tray model (upload-progress redesign, 2026-12-26).
 *
 * One client-side store for long operations in the panel: file uploads,
 * addon/modpack installs, backup create/restore, update-check. The tray
 * UI (components/ui/TaskTray.astro) renders whatever producers put here;
 * producers live in GameServerPanel / AddonInstaller.
 *
 * Honesty rules baked into the model:
 * - `percent` is only set when numerator and denominator are both real
 *   (XHR bytes, plan file counts). Phase-only work leaves it null and
 *   the UI shows phase + bytes-so-far + elapsed instead of a fake bar.
 * - Error tasks never auto-hide; done tasks linger briefly (see
 *   pruneTerminal) so the result can be read.
 * - Cancel exists only where it is real (upload XHR abort / queued
 *   files). Server-side installs/backups get no cancel callback.
 *
 * Decisions from the inventory open questions:
 * - Upload concurrency = 2. The byte-quota window (256MB/10min) is
 *   check-and-add in one synchronous step per request, and agent PUTs
 *   to distinct paths are independent. Same-name files in one batch
 *   are serialized by key so two writes never race one path.
 * - Poll cadence = 2s against the existing `addons` / `game-backups`
 *   state endpoints. Both fall under the panel default rate limit
 *   (240/min per account+service+action), so two tabs polling at 2s
 *   (60/min) stay well inside budget.
 * - Tray z-index = 940: above page content and the mobile tab bar
 *   (z-40), below the drop overlay (950), editor (1000) and file
 *   context menu (1100). Confirm dialogs are native <dialog> top
 *   layer, so they always sit above the tray.
 */

export type TaskState = 'queued' | 'running' | 'done' | 'error' | 'cancelled';
export type TaskKind =
  | 'upload' | 'install' | 'modpack' | 'backup' | 'restore' | 'update-check';

export interface TrayTask {
  id: string;
  kind: TaskKind;
  title: string;
  state: TaskState;
  /** Localized phase label, e.g. "Đang ghi lên node…". */
  phase?: string;
  /** 0–100, only when honestly computable; null/undefined = phase only. */
  percent?: number | null;
  /** Localized detail line: bytes, speed, ETA, file counts. */
  detail?: string;
  /** Localized standing note, e.g. leave-page honesty copy. */
  note?: string;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  bytesDone?: number;
  bytesTotal?: number;
  filesDone?: number;
  filesTotal?: number;
  cancel?: () => void;
  retry?: () => void;
  /** Preview/demo sample task: never blocks unload, never auto-prunes. */
  sample?: boolean;
}

export const UPLOAD_CONCURRENCY = 2;
export const OP_POLL_MS = 2_000;
/** Done/cancelled tasks auto-hide this long after ALL tasks are terminal. */
export const DONE_LINGER_MS = 8_000;

const TERMINAL: ReadonlySet<TaskState> = new Set(['done', 'error', 'cancelled']);
export const isTerminal = (state: TaskState) => TERMINAL.has(state);

export interface TaskAggregate {
  total: number;
  active: number;
  queued: number;
  running: number;
  done: number;
  errors: number;
  /** Byte-weighted percent across tasks that report real bytes, else null. */
  percent: number | null;
  allTerminal: boolean;
  hasError: boolean;
}

export function aggregateTasks(tasks: readonly TrayTask[]): TaskAggregate {
  let bytesDone = 0;
  let bytesTotal = 0;
  let hasBytes = false;
  const agg: TaskAggregate = {
    total: tasks.length, active: 0, queued: 0, running: 0,
    done: 0, errors: 0, percent: null,
    allTerminal: tasks.length > 0, hasError: false,
  };
  for (const task of tasks) {
    if (task.state === 'queued') agg.queued += 1;
    if (task.state === 'running') agg.running += 1;
    if (task.state === 'done') agg.done += 1;
    if (task.state === 'error') { agg.errors += 1; agg.hasError = true; }
    if (!isTerminal(task.state)) agg.allTerminal = false;
    /* Only tasks with BOTH real byte counts enter the aggregate.
       Phase-only producers set bytesTotal alone (known artifact size,
       unknown progress); counting them invented a 0% header and
       dragged real uploads toward zero (bughunt12 M2). Error and
       cancelled bytes stay in both sides: dropping them when a big
       upload failed made the header jump forward as if work had
       completed. Their bytesDone is frozen at failure time. */
    if (typeof task.bytesTotal === 'number' && task.bytesTotal > 0
      && typeof task.bytesDone === 'number') {
      hasBytes = true;
      bytesTotal += task.bytesTotal;
      bytesDone += Math.min(Math.max(task.bytesDone, 0), task.bytesTotal);
    }
  }
  agg.active = agg.queued + agg.running;
  agg.percent = hasBytes && bytesTotal > 0
    ? Math.max(0, Math.min(100, (bytesDone / bytesTotal) * 100))
    : null;
  /* A single active task's own percent wins over the byte aggregate:
     a modpack row reports file-count percent (137/412 = 33%) while
     its bytes would give 53% — header and row must agree. A single
     phase-only task keeps percent null (phase + elapsed topline). */
  const activeTasks = tasks.filter((t) => !isTerminal(t.state));
  const byteTasks = tasks.filter((t) =>
    typeof t.bytesTotal === 'number' && t.bytesTotal > 0
    && typeof t.bytesDone === 'number');
  if (activeTasks.length === 1
    && byteTasks.every((t) => t.id === activeTasks[0].id)) {
    agg.percent = activeTasks[0].percent ?? null;
  } else if (activeTasks.some((t) => t.percent == null)) {
    /* Mixed batch: some active work has no honest percent, so a
       byte-only header number would claim to cover all of it.
       Show phase/elapsed instead of a scoped percent. */
    agg.percent = null;
  }
  return agg;
}

export type TaskListener = (tasks: readonly TrayTask[]) => void;

export class TaskStore {
  private tasks: TrayTask[] = [];
  private listeners = new Set<TaskListener>();

  list(): readonly TrayTask[] { return this.tasks; }
  get(id: string): TrayTask | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  subscribe(listener: TaskListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit() {
    const snapshot = [...this.tasks];
    for (const listener of this.listeners) listener(snapshot);
  }

  upsert(task: TrayTask): TrayTask {
    const index = this.tasks.findIndex((t) => t.id === task.id);
    if (index >= 0) this.tasks[index] = task;
    else this.tasks.push(task);
    this.emit();
    return task;
  }

  patch(id: string, patch: Partial<TrayTask>): TrayTask | undefined {
    const task = this.get(id);
    if (!task) return undefined;
    const wasTerminal = isTerminal(task.state);
    Object.assign(task, patch);
    if (patch.state && isTerminal(patch.state)) {
      /* Fresh finish (or terminal -> terminal, e.g. error -> cancelled)
         restarts the linger clock. */
      if (!wasTerminal || patch.finishedAt === undefined) {
        task.finishedAt = patch.finishedAt ?? Date.now();
      }
    } else if (patch.state && wasTerminal) {
      /* Retry reuses the task: clear the old finish so the result
         lingers normally, and restart elapsed from the retry (L1). */
      task.finishedAt = undefined;
      if (patch.startedAt === undefined) task.startedAt = Date.now();
    }
    this.emit();
    return task;
  }

  remove(id: string): void {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    if (this.tasks.length !== before) this.emit();
  }

  /** Drop done/cancelled tasks (errors stay until dismissed). */
  clearFinished(): void {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter(
      (t) => t.state !== 'done' && t.state !== 'cancelled');
    if (this.tasks.length !== before) this.emit();
  }

  clearAll(): void {
    if (!this.tasks.length) return;
    this.tasks = [];
    this.emit();
  }

  aggregate(): TaskAggregate { return aggregateTasks(this.tasks); }

  /** Uploads die with the page; installs/backups run server-side. */
  hasActiveUpload(): boolean {
    return this.tasks.some(
      (t) => t.kind === 'upload' && !t.sample && !isTerminal(t.state));
  }

  /**
   * Auto-hide rule: once every task is terminal and the last finish is
   * older than DONE_LINGER_MS, done/cancelled tasks are pruned. Error
   * tasks are never pruned. Returns true when something was removed.
   */
  pruneTerminal(now = Date.now()): boolean {
    if (!this.tasks.length) return false;
    /* Sample tasks never prune, but they must not block pruning real
       tasks that coexist with them (bughunt12 L11). */
    const real = this.tasks.filter((t) => !t.sample);
    if (!real.length) return false;
    if (real.some((t) => !isTerminal(t.state))) return false;
    const lastFinish = Math.max(
      ...real.map((t) => t.finishedAt ?? t.startedAt));
    if (now - lastFinish < DONE_LINGER_MS) return false;
    const before = this.tasks.length;
    this.tasks = this.tasks.filter(
      (t) => t.sample || t.state === 'error');
    if (this.tasks.length !== before) { this.emit(); return true; }
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Browser singleton: producers and the tray may be bundled as        */
/* separate Astro scripts, so the store lives on window.              */
/* ------------------------------------------------------------------ */

declare global {
  interface Window { __micaTaskTray?: TaskStore }
}

export function getTaskTrayStore(): TaskStore {
  if (typeof window === 'undefined') return new TaskStore();
  if (!window.__micaTaskTray) {
    window.__micaTaskTray = new TaskStore();
    /* beforeunload guard: only uploads block leaving (they die with
       the page). Installs/backups continue server-side and the tray
       rehydrates from the state endpoints on return. */
    window.addEventListener('beforeunload', (event) => {
      if (window.__micaTaskTray?.hasActiveUpload()) event.preventDefault();
    });
  }
  return window.__micaTaskTray;
}

/* ------------------------------------------------------------------ */
/* Upload helpers                                                      */
/* ------------------------------------------------------------------ */

export interface UploadCandidate {
  name: string;
  size: number;
  /** Dropped folder (detected via DataTransferItem entry), not a file. */
  isDirectory?: boolean;
}

export interface PreflightResult<T extends UploadCandidate> {
  accepted: T[];
  rejected: Array<{ file: T; reason: 'too-large' | 'directory' }>;
}

/** Reject oversize files before any byte is sent (handshake maxBytes). */
export function preflightUploads<T extends UploadCandidate>(
  files: readonly T[],
  maxBytes: number,
): PreflightResult<T> {
  const accepted: T[] = [];
  const rejected: PreflightResult<T>['rejected'] = [];
  for (const file of files) {
    if (file.isDirectory) {
      rejected.push({ file, reason: 'directory' });
    } else if (maxBytes > 0 && file.size > maxBytes) {
      rejected.push({ file, reason: 'too-large' });
    } else {
      accepted.push(file);
    }
  }
  return { accepted, rejected };
}

/** Smoothed transfer speed (EMA over XHR progress events). */
export class SpeedTracker {
  private lastLoaded = 0;
  private lastAt: number | null = null;
  private ema = 0;

  sample(loaded: number, now: number): void {
    if (this.lastAt === null) {
      this.lastLoaded = loaded;
      this.lastAt = now;
      return;
    }
    const dt = (now - this.lastAt) / 1000;
    if (dt < 0.15) return; // too close together: jitter, keep last mark
    const instant = Math.max(0, (loaded - this.lastLoaded) / dt);
    /* Weight by elapsed time: after a long stall the next sample must
       dominate the pre-stall EMA instead of blending with it. */
    const alpha = Math.min(0.9, Math.max(0.35, dt / 3));
    this.ema = this.ema === 0 ? instant : this.ema * (1 - alpha) + instant * alpha;
    this.lastLoaded = loaded;
    this.lastAt = now;
  }

  /**
   * Bytes/second, 0 until measurable. With `now`, the reading decays
   * during a stall (no progress events arrive to decay it) and reads
   * unknown after 5s without a sample instead of freezing optimistic
   * (bughunt12 L4).
   */
  speed(now?: number): number {
    if (this.ema <= 0) return 0;
    if (now === undefined || this.lastAt === null) return this.ema;
    const idleMs = now - this.lastAt;
    if (idleMs > 5_000) return 0;
    if (idleMs <= 0) return this.ema;
    return this.ema * Math.exp(-idleMs / 3_000);
  }

  /** Seconds remaining, or null when speed is unknown/unstable. */
  etaSeconds(remainingBytes: number, now?: number): number | null {
    const speed = this.speed(now);
    if (speed <= 0 || remainingBytes <= 0) return null;
    const eta = remainingBytes / speed;
    return Number.isFinite(eta) ? eta : null;
  }
}

/** "0:07" / "1:24" / "1:02:03" elapsed clock for minute-scale tasks. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Real percent or null — never invent a denominator. */
export function percentOf(done: number, total: number): number | null {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, (done / total) * 100));
}

/**
 * Read the server's error body from an XHR response. The panel API
 * returns { error, message, code }; prefer the human message so a 413
 * quota/limit reason reaches the user instead of a generic rejection.
 */
export function parseUploadErrorBody(responseText: string): string | null {
  if (!responseText) return null;
  try {
    const body = JSON.parse(responseText) as Record<string, unknown>;
    for (const key of ['message', 'error']) {
      const value = body[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  } catch { /* not JSON */ }
  return null;
}

/**
 * One bounded-concurrency queue per panel. Batches, retries and later
 * drops all enqueue into the SAME instance, so the concurrency cap
 * and same-key (same file name) serialization hold across batches —
 * a second batch or a retry can never race a same-name sibling or
 * push total concurrency past the cap (bughunt12 M4). One failure
 * never kills the queue; the key is released either way.
 */
export class UploadQueue {
  private pending: Array<{
    key: string | undefined;
    run: () => Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
  }> = [];
  private runningKeys = new Set<string>();
  private running = 0;
  private readonly concurrency: number;

  constructor(concurrency: number) {
    this.concurrency = Math.max(1, concurrency);
  }

  get activeCount(): number { return this.running + this.pending.length; }

  enqueue<T>(key: string | undefined, run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        key,
        run: run as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.pump();
    });
  }

  private pump(): void {
    for (let i = 0; i < this.pending.length && this.running < this.concurrency;) {
      const item = this.pending[i];
      if (item.key !== undefined && this.runningKeys.has(item.key)) {
        i += 1;
        continue;
      }
      this.pending.splice(i, 1);
      this.running += 1;
      if (item.key !== undefined) this.runningKeys.add(item.key);
      item.run().then(item.resolve, item.reject).finally(() => {
        this.running -= 1;
        if (item.key !== undefined) this.runningKeys.delete(item.key);
        this.pump();
      });
    }
  }
}

/**
 * Bounded-concurrency batch helper on top of UploadQueue. Results
 * are settled-style, in input order.
 */
export async function runQueue<T, R>(
  items: readonly T[],
  options: { concurrency: number; keyOf?: (item: T) => string },
  run: (item: T, index: number) => Promise<R>,
): Promise<Array<
  { status: 'fulfilled'; value: R } | { status: 'rejected'; reason: unknown }
>> {
  const queue = new UploadQueue(options.concurrency);
  return Promise.all(items.map((item, index) =>
    queue.enqueue(options.keyOf?.(item), () => run(item, index)).then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason: unknown) => ({ status: 'rejected' as const, reason }),
    )));
}

/** Poll delay with backoff: 2s, 4s, 8s, … capped at 30s. One
 *  transient failure must neither kill polling nor hammer a 429. */
export function nextPollDelay(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return OP_POLL_MS;
  return Math.min(30_000, OP_POLL_MS * 2 ** consecutiveFailures);
}

/* ------------------------------------------------------------------ */
/* Server op-progress record (shape mirrored in server/op-progress.ts) */
/* ------------------------------------------------------------------ */

export interface OpProgressRecord {
  /** Unique per op instance; watchers match outcomes by id. */
  id: string;
  kind: 'addon' | 'modpack' | 'backup-create' | 'backup-restore'
    | 'snap-export' | 'snap-import' | 'world-import';
  /** Machine phase id; the client maps it to localized copy. */
  phase: string;
  label?: string;
  filesDone?: number;
  filesTotal?: number;
  bytesDone?: number;
  bytesTotal?: number;
  startedAt: number;
  updatedAt?: number;
  /** Set only on the terminal outcome copy (opOutcome field). */
  outcome?: 'done' | 'error';
  error?: string;
  finishedAt?: number;
}

/** Kind guards: each producer claims only its own records, so a
 *  backup never spawns a duplicate "install" task and vice versa
 *  (bughunt12 M3). */
export const isAddonOpRecord = (
  record: OpProgressRecord | null | undefined,
): record is OpProgressRecord =>
  record?.kind === 'addon' || record?.kind === 'modpack';
export const isBackupOpRecord = (
  record: OpProgressRecord | null | undefined,
): record is OpProgressRecord =>
  record?.kind === 'backup-create' || record?.kind === 'backup-restore'
  || record?.kind === 'snap-export' || record?.kind === 'snap-import'
  || record?.kind === 'world-import';

/**
 * A watched record disappeared (or was replaced): the terminal
 * outcome decides done vs error, matched by record id. No matching
 * outcome = unknown (panel restart, stale expiry, outcome TTL) —
 * never report success on disappearance alone (bughunt12 M1).
 */
export function resolveOpDisappearance(
  claimedId: string | null | undefined,
  outcome: OpProgressRecord | null | undefined,
): 'done' | 'error' | 'unknown' {
  if (!claimedId || !outcome || outcome.id !== claimedId) return 'unknown';
  return outcome.outcome === 'done' ? 'done' : 'error';
}

/**
 * Percent for a server op: file-count based when both counts are real
 * (modpack staging), byte based when both byte counts are real,
 * otherwise null (phase + elapsed only).
 */
export function opPercent(record: OpProgressRecord): number | null {
  if (typeof record.filesDone === 'number'
    && typeof record.filesTotal === 'number') {
    return percentOf(record.filesDone, record.filesTotal);
  }
  if (typeof record.bytesDone === 'number'
    && typeof record.bytesTotal === 'number') {
    return percentOf(record.bytesDone, record.bytesTotal);
  }
  return null;
}

const PHASE_KEYS: Record<string, string> = {
  resolving: 'ttPhaseResolving',
  downloading: 'ttPhaseDownloading',
  verifying: 'ttPhaseVerifying',
  writing: 'ttPhaseWriting',
  removing: 'ttPhaseRemoving',
  'pack-download': 'ttPhasePackDownload',
  'pack-files': 'ttPhasePackFiles',
  'pack-snapshot': 'ttPhasePackSnapshot',
  'pack-apply': 'ttPhasePackApply',
  'pack-commit': 'ttPhasePackCommit',
  'backup-create': 'ttPhaseBackupCreate',
  'backup-flush': 'ttPhaseBackupFlush',
  'backup-archive': 'ttPhaseBackupArchive',
  'restore-safety': 'ttPhaseRestoreSafety',
  'restore-stop': 'ttPhaseRestoreStop',
  'restore-extract': 'ttPhaseRestoreExtract',
  'snap-flush': 'ttPhaseMsnapFlush',
  'snap-archive': 'ttPhaseMsnapArchive',
  'snap-pack': 'ttPhaseMsnapPack',
  'snap-verify': 'ttPhaseMsnapVerify',
  'snap-safety': 'ttPhaseMsnapSafety',
  'snap-stop': 'ttPhaseMsnapStop',
  'snap-extract': 'ttPhaseMsnapExtract',
  'snap-addons': 'ttPhaseMsnapAddons',
  'snap-rollback': 'ttPhaseMsnapRollback',
  'world-verify': 'ttPhaseWorldVerify',
  'world-convert': 'ttPhaseWorldConvert',
  'world-safety': 'ttPhaseWorldSafety',
  'world-stop': 'ttPhaseWorldStop',
  'world-extract': 'ttPhaseWorldExtract',
  'world-rollback': 'ttPhaseWorldRollback',
};

/**
 * Map a server op-progress record to tray task fields with localized
 * phase/detail copy. `g` is the panel.game locale dict; `sizeText`
 * formats bytes in the active locale.
 */
export function opTaskPatch(
  record: OpProgressRecord,
  g: Record<string, string>,
  sizeText: (bytes: number) => string,
): Partial<TrayTask> {
  const fmt = (template: string, vars: Record<string, string>) =>
    (template || '').replace(/\{(\w+)\}/g, (m, key) => vars[key] ?? m);
  const phase = g[PHASE_KEYS[record.phase] ?? ''] ?? record.phase;
  const bits: string[] = [];
  if (typeof record.filesDone === 'number'
    && typeof record.filesTotal === 'number' && record.filesTotal > 0) {
    bits.push(fmt(g.ttFilesProgress, {
      done: String(record.filesDone), total: String(record.filesTotal),
    }));
  }
  if ((record.kind === 'backup-create' || record.kind === 'snap-export')
    && typeof record.bytesDone === 'number' && record.bytesDone > 0) {
    bits.push(fmt(g.ttBackupWritten, { size: sizeText(record.bytesDone) }));
  } else if (typeof record.bytesDone === 'number'
    && typeof record.bytesTotal === 'number' && record.bytesTotal > 0
    && (record.phase === 'pack-files' || record.phase === 'world-convert')) {
    bits.push(`${sizeText(record.bytesDone)} / ${sizeText(record.bytesTotal)}`);
  } else if (typeof record.bytesTotal === 'number' && record.bytesTotal > 0
    && (record.phase === 'downloading' || record.phase === 'pack-download'
      || record.phase === 'writing')) {
    bits.push(sizeText(record.bytesTotal));
  }
  return {
    phase,
    detail: bits.join(' · ') || undefined,
    percent: opPercent(record),
    bytesDone: record.bytesDone,
    bytesTotal: record.bytesTotal,
    filesDone: record.filesDone,
    filesTotal: record.filesTotal,
    /* No startedAt: a nested record (safety backup inside restore)
       must not restart the task's elapsed clock. Producers set
       startedAt when creating the task. */
  };
}
