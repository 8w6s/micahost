import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import {
  DONE_LINGER_MS, SpeedTracker, TaskStore, UploadQueue, aggregateTasks,
  formatElapsed, isAddonOpRecord, isBackupOpRecord, nextPollDelay,
  opPercent, parseUploadErrorBody, percentOf, preflightUploads,
  resolveOpDisappearance, runQueue,
  type OpProgressRecord, type TrayTask,
} from './task-tray';

const task = (patch: Partial<TrayTask>): TrayTask => ({
  id: 't1', kind: 'upload', title: 'a.zip', state: 'running',
  startedAt: 1_000, ...patch,
});

describe('task store', () => {
  test('upsert/patch/remove and listeners', () => {
    const store = new TaskStore();
    const seen: number[] = [];
    const off = store.subscribe((tasks) => seen.push(tasks.length));
    store.upsert(task({}));
    store.patch('t1', { percent: 40, bytesDone: 40, bytesTotal: 100 });
    expect(store.get('t1')?.percent).toBe(40);
    store.patch('t1', { state: 'done' });
    expect(store.get('t1')?.finishedAt).toBeGreaterThan(0);
    store.remove('t1');
    expect(store.list()).toHaveLength(0);
    off();
    store.upsert(task({ id: 't2' }));
    expect(seen).toEqual([1, 1, 1, 0]);
  });

  test('aggregate is byte-weighted; error bytes stay frozen in', () => {
    const agg = aggregateTasks([
      task({ id: 'a', percent: 50, bytesDone: 50, bytesTotal: 100 }),
      task({ id: 'b', state: 'queued', percent: 0, bytesDone: 0, bytesTotal: 100 }),
      task({ id: 'c', state: 'error', bytesDone: 90, bytesTotal: 100 }),
      task({ id: 'd', state: 'done', bytesDone: 100, bytesTotal: 100 }),
    ]);
    // (50+0+90+100)/400 — dropping the error would jump the header.
    expect(agg.percent).toBeCloseTo(60);
    expect(agg.active).toBe(2);
    expect(agg.hasError).toBe(true);
    expect(agg.allTerminal).toBe(false);
  });

  test('phase-only tasks yield null aggregate percent', () => {
    const agg = aggregateTasks([
      task({ kind: 'backup', phase: 'Đang tạo sao lưu', bytesDone: 500 }),
    ]);
    expect(agg.percent).toBeNull();
  });

  test('pruneTerminal keeps errors forever, prunes done after linger', () => {
    const store = new TaskStore();
    const now = Date.now();
    store.upsert(task({ id: 'ok', state: 'done', finishedAt: now }));
    store.upsert(task({ id: 'bad', state: 'error', finishedAt: now }));
    expect(store.pruneTerminal(now + DONE_LINGER_MS - 1)).toBe(false);
    expect(store.pruneTerminal(now + DONE_LINGER_MS + 1)).toBe(true);
    expect(store.list().map((t) => t.id)).toEqual(['bad']);
    // Still error-only: nothing more to prune.
    expect(store.pruneTerminal(now + DONE_LINGER_MS * 10)).toBe(false);
    expect(store.list()).toHaveLength(1);
  });

  test('pruneTerminal does nothing while a task is active', () => {
    const store = new TaskStore();
    store.upsert(task({ id: 'ok', state: 'done', finishedAt: 0 }));
    store.upsert(task({ id: 'run', state: 'running' }));
    expect(store.pruneTerminal(Date.now() + DONE_LINGER_MS * 10)).toBe(false);
    expect(store.list()).toHaveLength(2);
  });

  test('hasActiveUpload only for non-terminal uploads', () => {
    const store = new TaskStore();
    store.upsert(task({ kind: 'install', state: 'running' }));
    expect(store.hasActiveUpload()).toBe(false);
    store.upsert(task({ id: 'u', kind: 'upload', state: 'queued' }));
    expect(store.hasActiveUpload()).toBe(true);
    store.patch('u', { state: 'cancelled' });
    expect(store.hasActiveUpload()).toBe(false);
  });
});

describe('preflight', () => {
  test('rejects oversize before sending, keeps the rest', () => {
    const files = [
      { name: 'small.jar', size: 10 },
      { name: 'huge.zip', size: 200 },
      { name: 'exact.zip', size: 100 },
    ];
    const { accepted, rejected } = preflightUploads(files, 100);
    expect(accepted.map((f) => f.name)).toEqual(['small.jar', 'exact.zip']);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].file.name).toBe('huge.zip');
    expect(rejected[0].reason).toBe('too-large');
  });

  test('unknown maxBytes accepts everything', () => {
    expect(preflightUploads([{ name: 'a', size: 10 ** 9 }], 0).rejected)
      .toHaveLength(0);
  });
});

describe('speed / eta / elapsed', () => {
  test('EMA speed and ETA', () => {
    const tracker = new SpeedTracker();
    tracker.sample(0, 0);
    tracker.sample(1_000_000, 1000);
    expect(tracker.speed()).toBeCloseTo(1_000_000);
    tracker.sample(2_000_000, 2000);
    expect(tracker.etaSeconds(3_000_000)).toBeCloseTo(3);
    expect(tracker.etaSeconds(0)).toBeNull();
  });

  test('no speed before two samples', () => {
    const tracker = new SpeedTracker();
    tracker.sample(500, 100);
    expect(tracker.speed()).toBe(0);
    expect(tracker.etaSeconds(500)).toBeNull();
  });

  test('formatElapsed', () => {
    expect(formatElapsed(7_000)).toBe('0:07');
    expect(formatElapsed(84_000)).toBe('1:24');
    expect(formatElapsed(3_723_000)).toBe('1:02:03');
    expect(formatElapsed(-5)).toBe('0:00');
  });

  test('percentOf never invents a denominator', () => {
    expect(percentOf(1, 0)).toBeNull();
    expect(percentOf(150, 100)).toBe(100);
    expect(percentOf(25, 100)).toBe(25);
  });
});

describe('runQueue', () => {
  test('one failure does not kill the batch; order preserved', async () => {
    const ran: number[] = [];
    const results = await runQueue([1, 2, 3, 4], { concurrency: 2 },
      async (n) => {
        ran.push(n);
        if (n === 2) throw new Error('bad file');
        return n * 10;
      });
    expect(ran.sort()).toEqual([1, 2, 3, 4]);
    expect(results.map((r) => r.status)).toEqual(
      ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    expect(results[0]).toEqual({ status: 'fulfilled', value: 10 });
  });

  test('concurrency cap and same-key serialization', async () => {
    let active = 0;
    let peak = 0;
    const activeKeys = new Set<string>();
    let keyClash = false;
    const items = ['a', 'a', 'b', 'c', 'a'];
    await runQueue(items, { concurrency: 2, keyOf: (k) => k }, async (key) => {
      if (activeKeys.has(key)) keyClash = true;
      activeKeys.add(key);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      activeKeys.delete(key);
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(keyClash).toBe(false);
  });

  test('cancelled item rejects, siblings continue (retry is caller-side)', async () => {
    const results = await runQueue(['x', 'y'], { concurrency: 1 },
      async (name) => {
        if (name === 'x') {
          const err = new Error('cancelled');
          err.name = 'AbortError';
          throw err;
        }
        return name;
      });
    expect(results[0].status).toBe('rejected');
    expect(results[1]).toEqual({ status: 'fulfilled', value: 'y' });
  });
});

describe('error body + op percent', () => {
  test('parseUploadErrorBody prefers human message', () => {
    expect(parseUploadErrorBody('{"error":"panel.uploadTooLarge","message":"Tệp quá lớn."}'))
      .toBe('Tệp quá lớn.');
    expect(parseUploadErrorBody('{"error":"Hạn mức tải lên đã hết."}'))
      .toBe('Hạn mức tải lên đã hết.');
    expect(parseUploadErrorBody('<html>502</html>')).toBeNull();
    expect(parseUploadErrorBody('')).toBeNull();
  });

  test('opPercent: files first, bytes second, else null', () => {
    const base = { id: 'op-0', kind: 'modpack' as const, phase: 'download-files', startedAt: 0 };
    expect(opPercent({ ...base, filesDone: 137, filesTotal: 412 }))
      .toBeCloseTo(33.25, 1);
    expect(opPercent({ ...base, bytesDone: 50, bytesTotal: 200 })).toBe(25);
    expect(opPercent({ ...base, bytesDone: 500 })).toBeNull();
    expect(opPercent({ ...base, filesDone: 0, filesTotal: 0 })).toBeNull();
  });
});

import { opTaskPatch } from './task-tray';

describe('opTaskPatch', () => {
  const g = {
    ttPhasePackFiles: 'Đang tải tệp của modpack',
    ttPhaseWorldConvert: 'Đang giải nén và kiểm tra world',
    ttPhaseBackupArchive: 'Đang đóng gói sao lưu',
    ttPhaseDownloading: 'Đang tải tệp…',
    ttFilesProgress: '{done}/{total} tệp',
    ttBackupWritten: 'đã ghi {size}',
  };
  const size = (n: number) => `${(n / 1024 ** 2).toFixed(0)} MB`;

  test('modpack staging: phase + counts + real percent', () => {
    const patch = opTaskPatch({
      id: 'op-1', kind: 'modpack', phase: 'pack-files', startedAt: 5,
      filesDone: 137, filesTotal: 412,
      bytesDone: 486 * 1024 ** 2, bytesTotal: 920 * 1024 ** 2,
    }, g, size);
    expect(patch.phase).toBe('Đang tải tệp của modpack');
    expect(patch.detail).toBe('137/412 tệp · 486 MB / 920 MB');
    expect(patch.percent).toBeCloseTo(33.25, 1);
    // Nested records must not restart the elapsed clock.
    expect(patch.startedAt).toBeUndefined();
  });

  test('backup create: bytes-so-far, never a percent', () => {
    const patch = opTaskPatch({
      id: 'op-2', kind: 'backup-create', phase: 'backup-archive', startedAt: 5,
      bytesDone: 1240 * 1024 ** 2,
    }, g, size);
    expect(patch.detail).toBe('đã ghi 1240 MB');
    expect(patch.percent).toBeNull();
  });

  test('world import convert: phase + counts + real percent', () => {
    const patch = opTaskPatch({
      id: 'op-w', kind: 'world-import', phase: 'world-convert', startedAt: 5,
      filesDone: 40, filesTotal: 80,
      bytesDone: 100 * 1024 ** 2, bytesTotal: 200 * 1024 ** 2,
    }, g, size);
    expect(patch.phase).toBe('Đang giải nén và kiểm tra world');
    expect(patch.detail).toBe('40/80 tệp · 100 MB / 200 MB');
    expect(patch.percent).toBe(50);
  });

  test('addon download: size known, percent stays null until staged counts', () => {
    const patch = opTaskPatch({
      id: 'op-3', kind: 'addon', phase: 'downloading', startedAt: 5,
      bytesTotal: 40 * 1024 ** 2,
    }, g, size);
    expect(patch.detail).toBe('40 MB');
    expect(patch.percent).toBeNull();
  });
});

describe('aggregate header percent', () => {
  test('single active task percent wins over byte aggregate', () => {
    const agg = aggregateTasks([
      task({
        kind: 'modpack', percent: 33,
        bytesDone: 486, bytesTotal: 920, filesDone: 137, filesTotal: 412,
      }),
    ]);
    expect(agg.percent).toBe(33);
  });

  test('sample tasks are never pruned', () => {
    const store = new TaskStore();
    store.upsert(task({ state: 'done', sample: true, finishedAt: 0 }));
    expect(store.pruneTerminal(Date.now() + DONE_LINGER_MS * 10)).toBe(false);
    expect(store.list()).toHaveLength(1);
  });
});

describe('aggregate honesty (bughunt12 M2)', () => {
  test('phase-only task with bytesTotal alone invents no 0%', () => {
    const agg = aggregateTasks([
      task({ kind: 'install', phase: 'Đang tải tệp…', percent: null, bytesTotal: 1000 }),
    ]);
    expect(agg.percent).toBeNull();
  });

  test('upload + phase-only addon: header percent null, not skewed', () => {
    const agg = aggregateTasks([
      task({ id: 'u', percent: 50, bytesDone: 500, bytesTotal: 1000 }),
      task({
        id: 'i', kind: 'install', percent: null, bytesTotal: 1000,
      }),
    ]);
    expect(agg.percent).toBeNull();
  });

  test('big upload erroring does not jump the header forward', () => {
    const before = aggregateTasks([
      task({ id: 'big', percent: 10, bytesDone: 100, bytesTotal: 1000 }),
      task({ id: 'small', percent: 90, bytesDone: 90, bytesTotal: 100 }),
    ]);
    const after = aggregateTasks([
      task({ id: 'big', state: 'error', bytesDone: 100, bytesTotal: 1000 }),
      task({ id: 'small', percent: 90, bytesDone: 90, bytesTotal: 100 }),
    ]);
    expect(after.percent).toBeCloseTo(before.percent!);
  });

  test('two uploads keep the byte-weighted percent', () => {
    const agg = aggregateTasks([
      task({ id: 'a', percent: 50, bytesDone: 50, bytesTotal: 100 }),
      task({ id: 'b', state: 'queued', percent: 0, bytesDone: 0, bytesTotal: 300 }),
    ]);
    expect(agg.percent).toBeCloseTo(12.5);
  });
});

describe('retry task reuse (bughunt12 L1)', () => {
  test('error -> queued clears finishedAt and resets startedAt', () => {
    const store = new TaskStore();
    const t0 = Date.now() - 60_000;
    store.upsert(task({ state: 'error', startedAt: t0, finishedAt: t0 + 1000 }));
    store.patch('t1', { state: 'queued' });
    const retried = store.get('t1')!;
    expect(retried.finishedAt).toBeUndefined();
    expect(retried.startedAt).toBeGreaterThan(t0 + 1000);
    store.patch('t1', { state: 'done' });
    // Result lingers the full window instead of pruning instantly.
    expect(store.pruneTerminal(Date.now() + DONE_LINGER_MS - 1)).toBe(false);
    expect(store.pruneTerminal(Date.now() + DONE_LINGER_MS + 1)).toBe(true);
  });

  test('sample tasks do not block pruning real tasks (L11)', () => {
    const store = new TaskStore();
    store.upsert(task({ id: 's', state: 'running', sample: true }));
    store.upsert(task({ id: 'r', state: 'done', finishedAt: 0 }));
    expect(store.pruneTerminal(DONE_LINGER_MS + 1)).toBe(true);
    expect(store.list().map((t) => t.id)).toEqual(['s']);
  });
});

describe('speed stall decay (bughunt12 L4)', () => {
  test('speed decays during a stall and reads unknown after 5s', () => {
    const tracker = new SpeedTracker();
    tracker.sample(0, 0);
    tracker.sample(1_000_000, 1000);
    expect(tracker.speed(1000)).toBeCloseTo(1_000_000);
    expect(tracker.speed(4000)).toBeLessThan(400_000);
    expect(tracker.speed(11_000)).toBe(0);
    expect(tracker.etaSeconds(9_000_000, 11_000)).toBeNull();
  });
});

describe('preflight folders (bughunt12 L15)', () => {
  test('dropped folder is rejected as directory, empty file is not', () => {
    const { accepted, rejected } = preflightUploads([
      { name: 'world', size: 0, isDirectory: true },
      { name: 'empty.txt', size: 0 },
    ], 100);
    expect(accepted.map((f) => f.name)).toEqual(['empty.txt']);
    expect(rejected[0].reason).toBe('directory');
  });
});

describe('shared upload queue (bughunt12 M4)', () => {
  test('retry/second batch respect cap and same-key across enqueues', async () => {
    const queue = new UploadQueue(2);
    let active = 0;
    let peak = 0;
    const activeKeys = new Set<string>();
    let clash = false;
    const job = (key: string) => queue.enqueue(key, async () => {
      if (activeKeys.has(key)) clash = true;
      activeKeys.add(key);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      activeKeys.delete(key);
      return key;
    });
    // Batch 1, then a "retry" + second batch enqueued while running.
    const first = [job('world.zip'), job('a.jar')];
    const second = [job('world.zip'), job('b.jar'), job('world.zip')];
    await Promise.all([...first, ...second]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(clash).toBe(false);
    expect(queue.activeCount).toBe(0);
  });

  test('a failed job releases its key for the retry', async () => {
    const queue = new UploadQueue(1);
    const failed = queue.enqueue('x.zip', async () => {
      throw new Error('boom');
    }).then(() => null, (e: unknown) => e);
    const retried = queue.enqueue('x.zip', async () => 'ok');
    expect(await failed).toBeInstanceOf(Error);
    expect(await retried).toBe('ok');
  });
});

describe('op outcome + kind guards (bughunt12 M1/M3/M7)', () => {
  const record = (patch: Partial<OpProgressRecord>): OpProgressRecord => ({
    id: 'op-9', kind: 'addon', phase: 'writing', startedAt: 0, ...patch,
  });

  test('disappearance resolves only via matching outcome id', () => {
    expect(resolveOpDisappearance('op-9',
      record({ outcome: 'done' }))).toBe('done');
    expect(resolveOpDisappearance('op-9',
      record({ outcome: 'error' }))).toBe('error');
    expect(resolveOpDisappearance('op-9', null)).toBe('unknown');
    expect(resolveOpDisappearance('op-9',
      record({ id: 'op-other', outcome: 'done' }))).toBe('unknown');
    expect(resolveOpDisappearance(null,
      record({ outcome: 'done' }))).toBe('unknown');
  });

  test('kind guards split addon vs backup records', () => {
    expect(isAddonOpRecord(record({ kind: 'modpack' }))).toBe(true);
    expect(isAddonOpRecord(record({ kind: 'backup-create' }))).toBe(false);
    expect(isBackupOpRecord(record({ kind: 'backup-restore' }))).toBe(true);
    expect(isBackupOpRecord(record({ kind: 'world-import' }))).toBe(true);
    expect(isAddonOpRecord(record({ kind: 'world-import' }))).toBe(false);
    expect(isBackupOpRecord(record({ kind: 'addon' }))).toBe(false);
    expect(isAddonOpRecord(null)).toBe(false);
  });

  test('poll backoff grows and caps', () => {
    expect(nextPollDelay(0)).toBe(2_000);
    expect(nextPollDelay(1)).toBe(4_000);
    expect(nextPollDelay(3)).toBe(16_000);
    expect(nextPollDelay(10)).toBe(30_000);
  });
});
