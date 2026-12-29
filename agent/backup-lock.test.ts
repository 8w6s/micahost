import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { receiveRestoreUpload, withServerLock, writeFileWithin } from './agent';

const agentSource = fs.readFileSync(path.join(import.meta.dir, 'agent.ts'), 'utf8');

describe('đợt23 agent lock + restore upload', () => {
  test('PUT /files/content and POST /command run inside withServerLock with re-resolve', () => {
    const put = agentSource.slice(
      agentSource.indexOf("rest === '/files/content' && req.method === 'PUT'"),
      agentSource.indexOf("rest === '/files/chmod'"),
    );
    expect(put).toContain('withServerLock(known.name');
    expect(put).toContain('writeFile(\n        await resolveManaged(id)');
    const command = agentSource.slice(
      agentSource.indexOf("rest === '/command' && req.method === 'POST'"),
      agentSource.indexOf("rest === '/resources'"),
    );
    expect(command).toContain('withServerLock(known.name');
    expect(command).toContain('sendCommand(await resolveManaged(id)');
  });

  test('a queued file write does not cross a held server lock (restore)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-agent-lock-'));
    try {
      let releaseRestore!: () => void;
      const restoreGate = new Promise<void>((resolve) => { releaseRestore = resolve; });
      const order: string[] = [];
      // Restore holds the lock first.
      const restore = withServerLock('lock-srv', async () => {
        order.push('restore-start');
        await restoreGate;
        order.push('restore-end');
      });
      // The PUT queues behind it instead of writing through.
      const put = withServerLock('lock-srv', () => {
        order.push('put-write');
        return writeFileWithin(dir, 'server.properties', new TextEncoder().encode('motd=x'));
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(order).toEqual(['restore-start']);
      expect(fs.existsSync(path.join(dir, 'server.properties'))).toBe(false);
      releaseRestore();
      await restore;
      await put;
      expect(order).toEqual(['restore-start', 'restore-end', 'put-write']);
      expect(fs.readFileSync(path.join(dir, 'server.properties'), 'utf8')).toBe('motd=x');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('restore upload write error rejects instead of unhandled error/hang', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-agent-upload-'));
    try {
      // Parent dir does not exist: createWriteStream errors async
      // (ENOSPC class) while bytes are being pumped.
      const tmp = path.join(dir, 'missing', 'restore.tar.gz');
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(64 * 1024).fill(1));
          controller.enqueue(new Uint8Array(64 * 1024).fill(2));
          controller.close();
        },
      });
      await expect(receiveRestoreUpload(body, tmp, 1024 * 1024)).rejects.toThrow();
      expect(fs.existsSync(tmp)).toBe(false);
      // Happy path still streams to disk.
      const okTmp = path.join(dir, 'ok.tar.gz');
      const okBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('archive-bytes'));
          controller.close();
        },
      });
      expect(await receiveRestoreUpload(okBody, okTmp, 1024)).toBe(13);
      expect(fs.readFileSync(okTmp, 'utf8')).toBe('archive-bytes');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
