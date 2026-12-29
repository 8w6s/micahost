import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import {
  buildTarArchive,
  parseTarFirstFile,
  readResponseCapped,
  validateConsoleCommand,
  dockerStorageOptSupported,
  parseStorageOptMb,
  resolveDiskQuotaMb,
  updateDockerContainerLimits,
  provisionDockerContainer,
  runDockerContainerPower,
  sendDockerConsoleCommand,
  isInterruptStopCommand,
  SYMLINK_GUARD_SCRIPT,
  SSH_KEY_SYNC_SCRIPT,
  DockerEngineError,
  validateDockerLimits,
  execDockerArgv,
  readDockerFile,
  scanDockerPullStream,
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


describe('provision idempotency + isolation (medium #16/#29)', () => {
  function mockDaemon(handlers: Record<string, (req: Request) => Response | Promise<Response>>) {
    const calls: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        calls.push(`${req.method} ${url.pathname}`);
        const key = `${req.method} ${url.pathname}`;
        if (handlers[key]) return handlers[key](req);
        if (url.pathname === '/info') return Response.json({ Driver: 'vfs' });
        if (url.pathname.startsWith('/images/create')) return new Response('{}');
        if (url.pathname.endsWith('/start')) return new Response(null, { status: 204 });
        if (url.pathname.endsWith('/json')) {
          return Response.json({
            Id: 'c-new', Name: '/mica-srv1', State: { Status: 'running', Running: true },
            Config: { Image: 'alpine', Labels: { 'mica.managed': 'true', 'mica.name': 'mica-srv1' } },
            HostConfig: { Memory: 0 }, NetworkSettings: { IPAddress: '172.20.0.2', Ports: {}, Networks: {} },
          });
        }
        if (url.pathname.endsWith('/stats')) {
          return Response.json({ cpu_stats: {}, precpu_stats: {}, memory_stats: {}, networks: {} });
        }
        return Response.json({ message: 'unhandled ' + key }, { status: 404 });
      },
    });
    const node = {
      id: 'n1', name: 'test', driver: 'docker',
      endpoint: `http://127.0.0.1:${server.port}`, auth_token: '',
    } as unknown as InfraNode;
    return { server, node, calls };
  }

  test('network 409 is reused; container name conflict removes orphan and recreates', async () => {
    let createAttempts = 0;
    const { server, node, calls } = mockDaemon({
      'POST /networks/create': () => Response.json({ message: 'already exists' }, { status: 409 }),
      'GET /networks/mica-mica-srv1': () => Response.json({ Driver: 'bridge', Labels: { 'mica.managed': 'true' } }),
      'POST /containers/create': () => {
        createAttempts++;
        return createAttempts === 1
          ? Response.json({ message: 'name conflict' }, { status: 409 })
          : Response.json({ Id: 'c-new' }, { status: 201 });
      },
      'DELETE /containers/c-new': () => new Response(null, { status: 204 }),
    });
    try {
      const result = await provisionDockerContainer(node, {
        name: 'mica-srv1', image: 'alpine', memoryMb: 512, nanoCpus: 1e9, diskMb: 10240,
      });
      expect(result.containerId).toBe('c-new');
      /* vfs driver cannot enforce StorageOpt: reported, not silent. */
      expect(result.diskQuotaEnforced).toBe(false);
      expect(createAttempts).toBe(2);
      expect(calls).toContain('DELETE /containers/c-new');
    } finally {
      server.stop(true);
    }
  });

  test('network failure aborts instead of falling back to shared bridge', async () => {
    const { server, node } = mockDaemon({
      'POST /networks/create': () => Response.json({ message: 'daemon exploded' }, { status: 500 }),
    });
    try {
      await expect(provisionDockerContainer(node, {
        name: 'mica-srv2', image: 'alpine', memoryMb: 512, nanoCpus: 1e9,
      })).rejects.toThrow(DockerEngineError);
    } finally {
      server.stop(true);
    }
  });

  test('symlink guard script flags symlinked components, passes clean paths', async () => {
    const { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'mica-guard-'));
    try {
      mkdirSync(join(root, 'app', 'world'), { recursive: true });
      writeFileSync(join(root, 'app', 'world', 'level.dat'), 'x');
      symlinkSync('/etc', join(root, 'app', 'link'));
      const run = (target: string) => {
        const proc = Bun.spawnSync(['/bin/sh', '-c', SYMLINK_GUARD_SCRIPT, 'sh', target, join(root, 'app')]);
        return new TextDecoder().decode(proc.stdout);
      };
      expect(run(join(root, 'app', 'world', 'level.dat'))).toContain('__OK__');
      expect(run(join(root, 'app', 'link', 'passwd'))).toContain('__SYMLINK__');
      expect(run('/etc/passwd')).toContain('__ESCAPE__');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('ssh sync script uses a managed block and argv keys, never appends blindly', () => {
    expect(SSH_KEY_SYNC_SCRIPT).toContain('mica managed ssh key');
    expect(SSH_KEY_SYNC_SCRIPT).not.toContain('>> /root/.ssh/authorized_keys');
    expect(SSH_KEY_SYNC_SCRIPT).toContain('base64 -d');
  });
});

describe('^C interrupt stop (bughunt14 M3)', () => {
  test('isInterruptStopCommand variants', () => {
    expect(isInterruptStopCommand('^C')).toBe(true);
    expect(isInterruptStopCommand(' ^c^C ')).toBe(true);
    expect(isInterruptStopCommand('stop')).toBe(false);
    expect(isInterruptStopCommand(undefined)).toBe(false);
  });

  function fakeDaemon(stopSignal: string | undefined) {
    const calls: string[] = [];
    let running = true;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        calls.push(`${req.method} ${url.pathname}${url.search}`);
        if (url.pathname.endsWith('/json')) {
          return Response.json({
            Id: 'c1', State: { Running: running },
            Config: { OpenStdin: true, AttachStdin: true, StopSignal: stopSignal, Labels: {} },
          });
        }
        if (url.pathname.endsWith('/kill')) { running = false; return new Response(null, { status: 204 }); }
        if (url.pathname.endsWith('/stop') || url.pathname.endsWith('/start')) {
          running = url.pathname.endsWith('/start');
          return new Response(null, { status: 204 });
        }
        return Response.json({ message: 'unhandled' }, { status: 404 });
      },
    });
    const node = {
      id: 'n1', name: 'test', driver: 'docker',
      endpoint: `http://127.0.0.1:${server.port}`, auth_token: '',
    } as unknown as InfraNode;
    return { server, node, calls };
  }

  test('stop on a SIGINT container sends kill?signal=SIGINT, never plain stop', async () => {
    const { server, node, calls } = fakeDaemon('SIGINT');
    try {
      await runDockerContainerPower(node, 'c1', 'stop');
      expect(calls).toContain('POST /containers/c1/kill?signal=SIGINT');
      expect(calls.some((c) => c.includes('/stop'))).toBe(false);
    } finally { server.stop(true); }
  });

  test('restart interrupts then starts', async () => {
    const { server, node, calls } = fakeDaemon('SIGINT');
    try {
      await runDockerContainerPower(node, 'c1', 'restart');
      const killIdx = calls.findIndex((c) => c.includes('kill?signal=SIGINT'));
      const startIdx = calls.findIndex((c) => c.endsWith('/start'));
      expect(killIdx).toBeGreaterThanOrEqual(0);
      expect(startIdx).toBeGreaterThan(killIdx);
    } finally { server.stop(true); }
  });

  test('plain container keeps Docker stop with grace', async () => {
    const { server, node, calls } = fakeDaemon(undefined);
    try {
      await runDockerContainerPower(node, 'c1', 'stop');
      expect(calls).toContain('POST /containers/c1/stop?t=10');
      expect(calls.some((c) => c.includes('kill'))).toBe(false);
    } finally { server.stop(true); }
  });

  test('console-typed ^C signals SIGINT instead of stdin text', async () => {
    const { server, node, calls } = fakeDaemon(undefined);
    try {
      await sendDockerConsoleCommand(node, 'c1', '^C');
      expect(calls).toContain('POST /containers/c1/kill?signal=SIGINT');
      expect(calls.some((c) => c.includes('/attach'))).toBe(false);
    } finally { server.stop(true); }
  });
});

describe('docker bughunt đợt 6', () => {
  test('validateDockerLimits rejects NaN/Infinity (would serialize to null = unlimited)', () => {
    expect(() => validateDockerLimits(Number.NaN, 1e9)).toThrow(DockerEngineError);
    expect(() => validateDockerLimits(512, Number.POSITIVE_INFINITY)).toThrow(DockerEngineError);
    expect(() => validateDockerLimits(-1, 1e9)).toThrow(DockerEngineError);
    expect(validateDockerLimits(512, 1e9)).toEqual({ memoryBytes: 512 * 1024 * 1024, nanoCpus: 1e9 });
  });

  test('scanDockerPullStream catches errorDetail-only lines', async () => {
    const body = new Response('{"errorDetail":{"message":"manifest unknown"}}\n').body;
    expect(await scanDockerPullStream(body)).toBe('manifest unknown');
  });

  test('exec requireSuccess throws on non-zero exit; exitCode surfaced otherwise', async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/exec')) return Response.json({ Id: 'e1' }, { status: 201 });
        if (url.pathname === '/exec/e1/start') return new Response('boom');
        if (url.pathname === '/exec/e1/json') return Response.json({ ExitCode: 3, Pid: 99999 });
        return Response.json({ message: 'x' }, { status: 404 });
      },
    });
    try {
      const node = { id: 'n1', name: 't', driver: 'docker', endpoint: `http://127.0.0.1:${server.port}`, auth_token: '' } as unknown as InfraNode;
      const res = await execDockerArgv(node, 'c1', ['false']);
      expect(res.exitCode).toBe(3);
      await expect(execDockerArgv(node, 'c1', ['false'], { requireSuccess: true })).rejects.toThrow(DockerEngineError);
    } finally { server.stop(true); }
  });

  test('readDockerFile refuses directory paths', async () => {
    const node = { id: 'n1', name: 't', driver: 'docker', endpoint: 'http://127.0.0.1:1', auth_token: '' } as unknown as InfraNode;
    await expect(readDockerFile(node, 'c1', '/app')).rejects.toMatchObject({ status: 400 });
    await expect(readDockerFile(node, 'c1', '')).rejects.toMatchObject({ status: 400 });
  });

  test('update limits reports diskPending when no quota exists at all', async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/json')) return Response.json({ Id: 'c1', HostConfig: {} });
        return Response.json({ Warnings: [] });
      },
    });
    try {
      const node = { id: 'n1', name: 't', driver: 'docker', endpoint: `http://127.0.0.1:${server.port}`, auth_token: '' } as unknown as InfraNode;
      const res = await updateDockerContainerLimits(node, 'c1', { memoryMb: 1024, nanoCpus: 1e9, diskMb: 10240 });
      expect(res.diskPending).toBe(true);
      expect(res.currentDiskMb).toBeNull();
    } finally { server.stop(true); }
  });
});

describe('endpoint law (authz-backlog)', () => {
  const nodeAt = (endpoint: string) => ({
    id: 'n1', name: 't', driver: 'docker', endpoint, auth_token: 'secret-token',
  } as unknown as InfraNode);

  test('docker driver refuses metadata literal and plain-http public host before fetch', async () => {
    await expect(runDockerContainerPower(nodeAt('https://169.254.169.254'), 'c1', 'start'))
      .rejects.toThrow(/metadata/);
    await expect(runDockerContainerPower(nodeAt('https://metadata.google.internal'), 'c1', 'start'))
      .rejects.toThrow(/metadata/);
    await expect(runDockerContainerPower(nodeAt('http://docker.example.test:2375'), 'c1', 'start'))
      .rejects.toThrow(/https/);
    await expect(runDockerContainerPower(nodeAt('https://user:pass@docker.example.test'), 'c1', 'start'))
      .rejects.toThrow(/Docker endpoint/);
  });
});
