import { beforeEach, describe, expect, test } from 'bun:test';
import {
  beginOpProgress, clearOpProgressForTests, getOpProgress,
  withOpProgress, withOpProgressField,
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
    expect(idle).toEqual({ installBusy: false, opProgress: null });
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
