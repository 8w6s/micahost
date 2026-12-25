import { describe, expect, test } from 'bun:test';
import {
  buildTarArchive,
  parseTarFirstFile,
  readResponseCapped,
  validateConsoleCommand,
  dockerStorageOptSupported,
  parseStorageOptMb,
  resolveDiskQuotaMb,
  updateDockerContainerLimits,
  DockerEngineError,
} from './docker';
import type { InfraNode } from './shop';

describe('tar archive for Docker archive API (H1)', () => {
  test('round-trips a file larger than the old ~360 byte limit', () => {
    const content = new TextEncoder().encode('key=value\n'.repeat(500)); // 5KB
    const archive = buildTarArchive('config.yml', content);
    const parsed = parseTarFirstFile(archive);
    expect(parsed).not.toBeNull();
    expect(new TextDecoder().decode(parsed!)).toBe(new TextDecoder().decode(content));
  });

  test('round-trips exactly 1MB', () => {
    const content = new Uint8Array(1024 * 1024).fill(97);
    const parsed = parseTarFirstFile(buildTarArchive('big.properties', content));
    expect(parsed?.length).toBe(1024 * 1024);
  });

  test('rejects path traversal in file name', () => {
    expect(() => buildTarArchive('../evil', new Uint8Array())).toThrow(DockerEngineError);
  });

  test('empty archive parses to null', () => {
    expect(parseTarFirstFile(new Uint8Array(1024))).toBeNull();
  });
});

describe('output cap (C2)', () => {
  test('caps stored bytes and flags truncation', async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024).fill(120));
      },
    });
    const { bytes, truncated } = await readResponseCapped(new Response(body), 256 * 1024);
    expect(bytes.length).toBe(256 * 1024);
    expect(truncated).toBe(true);
  });

  test('small body passes through untruncated', async () => {
    const { bytes, truncated } = await readResponseCapped(new Response('hello'), 1024);
    expect(new TextDecoder().decode(bytes)).toBe('hello');
    expect(truncated).toBe(false);
  });
});

describe('console command validation (C1)', () => {
  test('accepts normal game commands', () => {
    expect(validateConsoleCommand('say hello world')).toBe('say hello world');
    expect(validateConsoleCommand('op Steve')).toBe('op Steve');
  });

  test('rejects control characters and newlines (no smuggled second line)', () => {
    expect(() => validateConsoleCommand('say hi\nstop')).toThrow(DockerEngineError);
    expect(() => validateConsoleCommand('say \x1b[31mhi')).toThrow(DockerEngineError);
    expect(() => validateConsoleCommand('')).toThrow(DockerEngineError);
    expect(() => validateConsoleCommand('x'.repeat(501))).toThrow(DockerEngineError);
  });
});

describe('disk quota (StorageOpt)', () => {
  test('supported only on quota-capable drivers; overlay2 needs xfs backing', () => {
    expect(dockerStorageOptSupported({ Driver: 'overlay2', DriverStatus: [['Backing Filesystem', 'xfs']] }).supported).toBe(true);
    expect(dockerStorageOptSupported({ Driver: 'overlay2', DriverStatus: [['Backing Filesystem', 'extfs']] }).supported).toBe(false);
    expect(dockerStorageOptSupported({ Driver: 'btrfs' }).supported).toBe(true);
    expect(dockerStorageOptSupported({ Driver: 'vfs' }).supported).toBe(false);
    expect(dockerStorageOptSupported({ Driver: 'aufs' }).supported).toBe(false);
    expect(dockerStorageOptSupported(null).supported).toBe(false);
    expect(dockerStorageOptSupported({}).supported).toBe(false);
  });

  test('plan disk is the default, env can override, disable, or force', () => {
    expect(resolveDiskQuotaMb(10240, {})).toEqual({ diskMb: 10240, force: false });
    expect(resolveDiskQuotaMb(undefined, {})).toEqual({ diskMb: 0, force: false });
    expect(resolveDiskQuotaMb(10240, { MICAHOST_DOCKER_DISK_MB: '2048' }).diskMb).toBe(2048);
    expect(resolveDiskQuotaMb(10240, { MICAHOST_DOCKER_DISK_QUOTA: 'off' }).diskMb).toBe(0);
    expect(resolveDiskQuotaMb(10240, { MICAHOST_DOCKER_DISK_QUOTA: 'force' })).toEqual({ diskMb: 10240, force: true });
  });
});

describe('container limit update (paid upgrade)', () => {
  test('parseStorageOptMb handles docker size strings', () => {
    expect(parseStorageOptMb('10240m')).toBe(10240);
    expect(parseStorageOptMb('10g')).toBe(10240);
    expect(parseStorageOptMb('10737418240')).toBe(10240);
    expect(parseStorageOptMb(undefined)).toBeNull();
    expect(parseStorageOptMb('bogus')).toBeNull();
  });

  test('update applies Memory/NanoCpus and reports disk quota mismatch', async () => {
    const calls: Array<{ method: string; path: string; body: any }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === 'POST' ? await req.json().catch(() => null) : null;
        calls.push({ method: req.method, path: url.pathname, body });
        if (url.pathname.endsWith('/json')) {
          return Response.json({ Id: 'c1', HostConfig: { StorageOpt: { size: '10240m' } } });
        }
        return Response.json({ Warnings: [] });
      },
    });
    try {
      const node = {
        id: 'n1', name: 'test', driver: 'docker',
        endpoint: `http://127.0.0.1:${server.port}`, auth_token: '',
      } as unknown as InfraNode;
      const same = await updateDockerContainerLimits(node, 'c1', {
        memoryMb: 4096, nanoCpus: 2_000_000_000, diskMb: 10240,
      });
      expect(same.diskPending).toBe(false);
      const update = calls.find((c) => c.path.endsWith('/update'));
      expect(update?.body.Memory).toBe(4096 * 1024 * 1024);
      expect(update?.body.MemorySwap).toBe(4096 * 1024 * 1024);
      expect(update?.body.NanoCpus).toBe(2_000_000_000);

      const grown = await updateDockerContainerLimits(node, 'c1', {
        memoryMb: 4096, nanoCpus: 2_000_000_000, diskMb: 20480,
      });
      expect(grown.diskPending).toBe(true);
      expect(grown.currentDiskMb).toBe(10240);
    } finally {
      server.stop(true);
    }
  });
});
