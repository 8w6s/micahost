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
    if (typeof task.bytesTotal === 'number' && task.bytesTotal > 0
      && task.state !== 'error' && task.state !== 'cancelled') {
      hasBytes = true;
      bytesTotal += task.bytesTotal;
      bytesDone += Math.min(task.bytesDone ?? 0, task.bytesTotal);
    }
  }
  agg.active = agg.queued + agg.running;
  agg.percent = hasBytes && bytesTotal > 0
    ? Math.max(0, Math.min(100, (bytesDone / bytesTotal) * 100))
    : null;
  /* A single active task's own percent wins over the byte aggregate:
     a modpack row reports file-count percent (137/412 = 33%) while
     its bytes would give 53% — header and row must agree. */
  const activeTasks = tasks.filter((t) => !isTerminal(t.state));
  if (activeTasks.length === 1 && activeTasks[0].percent != null) {
    agg.percent = activeTasks[0].percent;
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
    Object.assign(task, patch);
    if (patch.state && isTerminal(patch.state) && !task.finishedAt) {
      task.finishedAt = Date.now();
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
    if (this.tasks.some((t) => t.sample)) return false;
    const agg = this.aggregate();
    if (!agg.allTerminal) return false;
    const lastFinish = Math.max(
      ...this.tasks.map((t) => t.finishedAt ?? t.startedAt));
    if (now - lastFinish < DONE_LINGER_MS) return false;
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.state === 'error');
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

export interface UploadCandidate { name: string; size: number }

export interface PreflightResult<T extends UploadCandidate> {
  accepted: T[];
  rejected: Array<{ file: T; reason: 'too-large' }>;
}

/** Reject oversize files before any byte is sent (handshake maxBytes). */
export function preflightUploads<T extends UploadCandidate>(
  files: readonly T[],
  maxBytes: number,
): PreflightResult<T> {
  const accepted: T[] = [];
  const rejected: PreflightResult<T>['rejected'] = [];
  for (const file of files) {
    if (maxBytes > 0 && file.size > maxBytes) {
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
    this.ema = this.ema === 0 ? instant : this.ema * 0.65 + instant * 0.35;
    this.lastLoaded = loaded;
    this.lastAt = now;
  }

  /** Bytes/second, 0 until measurable. */
  speed(): number { return this.ema; }

  /** Seconds remaining, or null when speed is unknown/unstable. */
  etaSeconds(remainingBytes: number): number | null {
    if (this.ema <= 0 || remainingBytes <= 0) return null;
    const eta = remainingBytes / this.ema;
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
 * Bounded-concurrency queue: one failure never kills the batch, and
 * items sharing a key (same file name) never run at the same time.
 * Results are settled-style, in input order.
 */
export async function runQueue<T, R>(
  items: readonly T[],
  options: { concurrency: number; keyOf?: (item: T) => string },
  run: (item: T, index: number) => Promise<R>,
): Promise<Array<
  { status: 'fulfilled'; value: R } | { status: 'rejected'; reason: unknown }
>> {
  const results: Array<
    { status: 'fulfilled'; value: R } | { status: 'rejected'; reason: unknown }
  > = new Array(items.length);
  const pending = items.map((item, index) => ({ item, index }));
  const runningKeys = new Set<string>();
  let running = 0;
  const concurrency = Math.max(1, options.concurrency);

  await new Promise<void>((resolveAll) => {
    const pump = () => {
      if (!pending.length && running === 0) { resolveAll(); return; }
      for (let i = 0; i < pending.length && running < concurrency;) {
        const { item, index } = pending[i];
        const key = options.keyOf?.(item);
        if (key !== undefined && runningKeys.has(key)) { i += 1; continue; }
        pending.splice(i, 1);
        running += 1;
        if (key !== undefined) runningKeys.add(key);
        run(item, index).then(
          (value) => { results[index] = { status: 'fulfilled', value }; },
          (reason) => { results[index] = { status: 'rejected', reason }; },
        ).finally(() => {
          running -= 1;
          if (key !== undefined) runningKeys.delete(key);
          pump();
        });
      }
    };
    pump();
  });
  return results;
}

/* ------------------------------------------------------------------ */
/* Server op-progress record (shape mirrored in server/op-progress.ts) */
/* ------------------------------------------------------------------ */

export interface OpProgressRecord {
  kind: 'addon' | 'modpack' | 'backup-create' | 'backup-restore';
  /** Machine phase id; the client maps it to localized copy. */
  phase: string;
  label?: string;
  filesDone?: number;
  filesTotal?: number;
  bytesDone?: number;
  bytesTotal?: number;
  startedAt: number;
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
  if (record.kind === 'backup-create'
    && typeof record.bytesDone === 'number' && record.bytesDone > 0) {
    bits.push(fmt(g.ttBackupWritten, { size: sizeText(record.bytesDone) }));
  } else if (typeof record.bytesDone === 'number'
    && typeof record.bytesTotal === 'number' && record.bytesTotal > 0
    && record.phase === 'pack-files') {
    bits.push(`${sizeText(record.bytesDone)} / ${sizeText(record.bytesTotal)}`);
  } else if (typeof record.bytesTotal === 'number' && record.bytesTotal > 0
    && (record.phase === 'downloading' || record.phase === 'pack-download'
      || record.phase === 'writing' || record.phase === 'restore-safety')) {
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
    startedAt: record.startedAt,
  };
}
