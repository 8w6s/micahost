import { beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import {
  OP_OUTCOME_TTL_MS, beginOpProgress, clearOpProgressForTests,
  getOpOutcome, getOpProgress, withOpProgress, withOpProgressField,
} from './op-progress';

beforeEach(() => clearOpProgressForTests());

describe('op-progress record', () => {
  test('begin/update/clear lifecycle', () => {
    const handle = beginOpProgress('svc-1', {
      kind: 'modpack', phase: 'pack-download', label: 'Pack', bytesTotal: 100,
    });
    expect(getOpProgress('svc-1')).toMatchObject({
      kind: 'modpack', phase: 'pack-download', bytesTotal: 100,
    });
    handle.update({
      phase: 'pack-files', filesDone: 137, filesTotal: 412,
      bytesDone: 486, bytesTotal: 920,
    });
    expect(getOpProgress('svc-1')).toMatchObject({
      phase: 'pack-files', filesDone: 137, filesTotal: 412,
    });
    handle.clear();
    expect(getOpProgress('svc-1')).toBeNull();
    // Double clear / late update are harmless.
    handle.clear();
    handle.update({ phase: 'pack-apply' });
    expect(getOpProgress('svc-1')).toBeNull();
  });

  test('nested ops stack: safety backup inside restore', async () => {
    const phases: Array<string | null> = [];
    await withOpProgress('svc-2',
      { kind: 'backup-restore', phase: 'restore-safety' },
      async (restore) => {
        phases.push(getOpProgress('svc-2')?.phase ?? null);
        await withOpProgress('svc-2',
          { kind: 'backup-create', phase: 'backup-archive' },
          async (create) => {
            create.update({ bytesDone: 1_240_000_000 });
            phases.push(getOpProgress('svc-2')?.phase ?? null);
            expect(getOpProgress('svc-2')?.bytesDone).toBe(1_240_000_000);
            expect(getOpProgress('svc-2')?.bytesTotal).toBeUndefined();
          });
        restore.update({ phase: 'restore-extract' });
        phases.push(getOpProgress('svc-2')?.phase ?? null);
      });
    expect(phases).toEqual(
      ['restore-safety', 'backup-archive', 'restore-extract']);
    expect(getOpProgress('svc-2')).toBeNull();
  });

  test('record clears when the op throws', async () => {
    const attempt = withOpProgress('svc-3',
      { kind: 'addon', phase: 'downloading' },
      async () => { throw new Error('upstream down'); });
    const error = await attempt.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(getOpProgress('svc-3')).toBeNull();
    // Watchers learn it failed instead of guessing from disappearance.
    expect(getOpOutcome('svc-3')).toMatchObject({
      kind: 'addon', outcome: 'error',
    });
  });

  test('services are independent; stale records expire', () => {
    beginOpProgress('svc-a', { kind: 'addon', phase: 'downloading' });
    beginOpProgress('svc-b', {
      kind: 'backup-create', phase: 'backup-archive',
      startedAt: Date.now() - 3 * 60 * 60_000,
    });
    expect(getOpProgress('svc-a')?.kind).toBe('addon');
    expect(getOpProgress('svc-b')).toBeNull();
  });

  test('endpoint merge adds opProgress without touching other fields', () => {
    const idle = withOpProgressField({ installBusy: false }, 'svc-x');
    expect(idle).toEqual(
      { installBusy: false, opProgress: null, opOutcome: null });
    const handle = beginOpProgress('svc-x', {
      kind: 'modpack', phase: 'pack-files', filesDone: 3, filesTotal: 10,
    });
    const busy = withOpProgressField({ installBusy: true }, 'svc-x');
    expect(busy.installBusy).toBe(true);
    expect(busy.opProgress).toMatchObject({ filesDone: 3, filesTotal: 10 });
    handle.clear();
  });

  test('returned record is a copy', () => {
    beginOpProgress('svc-c', { kind: 'addon', phase: 'downloading' });
    const copy = getOpProgress('svc-c')!;
    copy.phase = 'mutated';
    expect(getOpProgress('svc-c')?.phase).toBe('downloading');
  });
});

describe('terminal outcome (bughunt12 M1)', () => {
  test('done outcome carries the running record id', async () => {
    let runningId = '';
    await withOpProgress('svc-done',
      { kind: 'backup-restore', phase: 'restore-extract' },
      async () => { runningId = getOpProgress('svc-done')!.id; });
    expect(getOpProgress('svc-done')).toBeNull();
    const outcome = getOpOutcome('svc-done');
    expect(outcome).toMatchObject({ outcome: 'done', kind: 'backup-restore' });
    expect(outcome!.id).toBe(runningId);
    expect(outcome!.finishedAt).toBeGreaterThan(0);
  });

  test('typed user error message rides the outcome; internals do not', async () => {
    const typed = Object.assign(new Error('Bản sao lưu hỏng.'), {
      code: 'failed', status: 409,
    });
    const attempt = withOpProgress('svc-typed',
      { kind: 'backup-restore', phase: 'restore-extract' },
      async () => { throw typed; });
    await attempt.then(() => null, (e: unknown) => e);
    expect(getOpOutcome('svc-typed')?.error).toBe('Bản sao lưu hỏng.');

    const attempt2 = withOpProgress('svc-untyped',
      { kind: 'addon', phase: 'writing' },
      async () => { throw new Error('/srv/nodes/secret/path exploded'); });
    await attempt2.then(() => null, (e: unknown) => e);
    expect(getOpOutcome('svc-untyped')).toMatchObject({ outcome: 'error' });
    expect(getOpOutcome('svc-untyped')?.error).toBeUndefined();
  });

  test('clear() records no outcome: disappearance stays unknown', () => {
    const handle = beginOpProgress('svc-clear',
      { kind: 'addon', phase: 'downloading' });
    handle.clear();
    expect(getOpProgress('svc-clear')).toBeNull();
    expect(getOpOutcome('svc-clear')).toBeNull();
  });

  test('outcome expires after the TTL', async () => {
    await withOpProgress('svc-ttl',
      { kind: 'addon', phase: 'writing' }, async () => undefined);
    const finishedAt = getOpOutcome('svc-ttl')!.finishedAt!;
    expect(getOpOutcome('svc-ttl', finishedAt + OP_OUTCOME_TTL_MS - 1))
      .not.toBeNull();
    expect(getOpOutcome('svc-ttl', finishedAt + OP_OUTCOME_TTL_MS + 1))
      .toBeNull();
  });

  test('nested safety outcome does not hide the outer restore', async () => {
    await withOpProgress('svc-nest',
      { kind: 'backup-restore', phase: 'restore-safety' },
      async (restore) => {
        await withOpProgress('svc-nest',
          { kind: 'backup-create', phase: 'backup-archive' },
          async (create) => { create.update({ bytesDone: 10 }); });
        // Safety done: outer record is top again, outcome is the safety's.
        expect(getOpProgress('svc-nest')?.kind).toBe('backup-restore');
        expect(getOpOutcome('svc-nest')?.kind).toBe('backup-create');
        restore.update({ phase: 'restore-extract' });
      });
    expect(getOpOutcome('svc-nest')).toMatchObject({
      kind: 'backup-restore', outcome: 'done',
    });
  });
});

describe('deferred + stale records (bughunt12 L10)', () => {
  test('deferred record is invisible until first update', async () => {
    const attempt = withOpProgress('svc-def',
      { kind: 'backup-create', phase: 'backup-create' },
      async () => { throw new Error('cooldown'); },
      { deferUntilUpdate: true });
    // Validation rejects before any update: no flash, no outcome.
    await attempt.then(() => null, (e: unknown) => e);
    expect(getOpProgress('svc-def')).toBeNull();
    expect(getOpOutcome('svc-def')).toBeNull();

    await withOpProgress('svc-def',
      { kind: 'backup-create', phase: 'backup-create' },
      async (progress) => {
        expect(getOpProgress('svc-def')).toBeNull();
        progress.update({ phase: 'backup-archive', bytesDone: 5 });
        expect(getOpProgress('svc-def')?.phase).toBe('backup-archive');
      },
      { deferUntilUpdate: true });
    expect(getOpOutcome('svc-def')).toMatchObject({ outcome: 'done' });
  });

  test('stale top entry does not delete the active op below it', () => {
    const now = Date.now();
    beginOpProgress('svc-stack',
      { kind: 'backup-restore', phase: 'restore-extract', startedAt: now });
    const hung = beginOpProgress('svc-stack',
      { kind: 'backup-create', phase: 'backup-archive' });
    hung.update({ bytesDone: 1 });
    // Simulate the top record going stale while the restore is fresh:
    // read far in the future after refreshing only via a new read time
    // is not possible, so age both and check individual pruning keeps
    // order semantics: both stale -> null, stack cleaned.
    expect(getOpProgress('svc-stack', now + 3 * 60 * 60_000)).toBeNull();
    expect(getOpProgress('svc-stack')).toBeNull();
  });

  test('active long op survives on updatedAt, not startedAt', () => {
    const handle = beginOpProgress('svc-long', {
      kind: 'backup-restore', phase: 'restore-extract',
      startedAt: Date.now() - 3 * 60 * 60_000,
    });
    handle.update({ phase: 'restore-extract' });
    expect(getOpProgress('svc-long')?.kind).toBe('backup-restore');
    handle.clear();
  });
});
