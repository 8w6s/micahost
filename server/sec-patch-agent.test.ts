import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  chmodWithin,
  createBackupArchiveWithin,
  readFileWithin,
  restoreBackupArchiveWithin,
} from '../agent/agent';
import {
  DOCKER_CHMOD_SCRIPT,
  DOCKER_DELETE_SCRIPT,
  DOCKER_LIST_SCRIPT,
  DOCKER_MKDIR_SCRIPT,
  DOCKER_READ_SCRIPT,
  DOCKER_RENAME_REPLACE_SCRIPT,
  DOCKER_RENAME_SCRIPT,
  DOCKER_WRITE_APPEND_SCRIPT,
  DOCKER_WRITE_CREATE_SCRIPT,
  DOCKER_WRITE_PARENT_SCRIPT,
  SYMLINK_GUARD_SCRIPT,
  buildTarArchive,
  chmodDockerPath,
  deleteDockerPath,
  mkdirDockerPath,
  parseTarFirstFile,
  readDockerFile,
  renameDockerPath,
  writeDockerFileBytes,
} from './docker';
import {
  DEFAULT_SNAP_CAPS,
  filterTarGz,
  scanTarGz,
  tarEntryHeader,
  validateSnapManifest,
} from './micasnap-format';
import type { InfraNode } from './shop';

/**
 * Security patch cluster: FIFO hangs on customer paths, chmod symlink
 * TOCTOU, order-dependent file-under-file snap entries, and docker-direct
 * guard/operation TOCTOU (guard folded into the operation's exec script,
 * confined archive writes staged through the confine root).
 */

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-sec-agent-'));
  const serverDir = path.join(root, 'server');
  fs.mkdirSync(path.join(serverDir, 'world'), { recursive: true });
  return { root, serverDir };
}

function mkfifo(target: string) {
  execFileSync('mkfifo', [target]);
}

interface CraftEntry { name: string; type?: 'file' | 'dir'; data?: string }

function craftTarGz(entries: CraftEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '');
    const type = entry.type ?? 'file';
    parts.push(tarEntryHeader(
      entry.name, type === 'dir' ? 0 : data.length, 0o644, 0,
      type === 'dir' ? '5' : '0'));
    if (type === 'file') {
      const body = Buffer.alloc(Math.ceil(data.length / 512) * 512);
      data.copy(body);
      parts.push(body);
    }
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

describe('FIFO hang (agent customer paths)', () => {
  test('readFileWithin refuses a FIFO instead of blocking on open', () => {
    const f = fixture();
    try {
      mkfifo(path.join(f.serverDir, 'world', 'pipe'));
      expect(() => readFileWithin(f.serverDir, 'world/pipe'))
        .toThrow(/not a file/);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }, 5_000);

  test('chmodWithin refuses a FIFO, still chmods files and dirs, refuses symlink', () => {
    const f = fixture();
    try {
      mkfifo(path.join(f.serverDir, 'world', 'pipe'));
      expect(() => chmodWithin(f.serverDir, 'world/pipe', '777'))
        .toThrow(/not a regular file or directory/);
      fs.writeFileSync(path.join(f.serverDir, 'run.sh'), 'x');
      chmodWithin(f.serverDir, 'run.sh', '755');
      expect(fs.statSync(path.join(f.serverDir, 'run.sh')).mode & 0o777).toBe(0o755);
      chmodWithin(f.serverDir, 'world', '750');
      expect(fs.statSync(path.join(f.serverDir, 'world')).mode & 0o777).toBe(0o750);
      fs.symlinkSync(path.join(f.serverDir, 'run.sh'), path.join(f.serverDir, 'link.sh'));
      expect(() => chmodWithin(f.serverDir, 'link.sh', '777')).toThrow(/symlink/);
      expect(() => chmodWithin(f.serverDir, 'missing', '644')).toThrow(/not found/);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }, 5_000);

  test('backup skips a FIFO in the tree and completes', async () => {
    const f = fixture();
    try {
      fs.writeFileSync(path.join(f.serverDir, 'world', 'level.dat'), 'level');
      mkfifo(path.join(f.serverDir, 'world', 'pipe'));
      const result = createBackupArchiveWithin(f.serverDir, ['world']);
      const archive = await new Response(result.stream).arrayBuffer();
      expect(archive.byteLength).toBeGreaterThan(0);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }, 5_000);

  test('backup fails (not hangs) when a collected file is swapped for a FIFO', async () => {
    const f = fixture();
    try {
      const target = path.join(f.serverDir, 'world', 'level.dat');
      fs.writeFileSync(target, 'level');
      const result = createBackupArchiveWithin(f.serverDir, ['world']);
      // Production starts on first pull: swap after collection.
      fs.rmSync(target);
      mkfifo(target);
      await expect(new Response(result.stream).arrayBuffer())
        .rejects.toThrow(/no longer a regular file/);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }, 5_000);

  test('restore replaces a FIFO at the destination with a regular file', async () => {
    const f = fixture();
    try {
      mkfifo(path.join(f.serverDir, 'world', 'level.dat'));
      const archive = craftTarGz([{ name: 'world/level.dat', data: 'restored' }]);
      const result = await restoreBackupArchiveWithin(f.serverDir, archive, ['world']);
      expect(result.files).toBe(1);
      const restored = path.join(f.serverDir, 'world', 'level.dat');
      expect(fs.lstatSync(restored).isFile()).toBe(true);
      expect(fs.readFileSync(restored, 'utf8')).toBe('restored');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }, 5_000);
});

describe('file-under-file is order-independent', () => {
  test('agent restore pass 1 rejects descendants-then-file before clearing', async () => {
    const f = fixture();
    try {
      fs.writeFileSync(path.join(f.serverDir, 'world', 'keep.txt'), 'keep');
      const archive = craftTarGz([
        { name: 'world/a/b.txt', data: 'b' },
        { name: 'world/a', data: 'file-after-descendant' },
      ]);
      await expect(restoreBackupArchiveWithin(f.serverDir, archive, ['world']))
        .rejects.toThrow(/entries under it/);
      expect(fs.readFileSync(path.join(f.serverDir, 'world', 'keep.txt'), 'utf8'))
        .toBe('keep');
      // Dir ancestor arriving after its descendants stays legal.
      const ok = craftTarGz([
        { name: 'world/a/b.txt', data: 'b' },
        { name: 'world/a', type: 'dir' },
        { name: 'world', type: 'dir' },
      ]);
      const result = await restoreBackupArchiveWithin(f.serverDir, ok, ['world']);
      expect(result.files).toBe(1);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  test('snap scan/filter reject descendants-then-file, accept dir ancestors', async () => {
    const f = fixture();
    try {
      const bad = path.join(f.root, 'bad.tar.gz');
      fs.writeFileSync(bad, craftTarGz([
        { name: 'world/a/b.txt', data: 'b' },
        { name: 'world/a', data: 'x' },
      ]));
      await expect(scanTarGz(bad, DEFAULT_SNAP_CAPS)).rejects.toThrow();
      await expect(filterTarGz(
        bad, path.join(f.root, 'bad.out.tar.gz'), () => true, DEFAULT_SNAP_CAPS,
      )).rejects.toThrow();
      // Case-folded variant: WORLD/A/B then world/a as a file.
      const folded = path.join(f.root, 'folded.tar.gz');
      fs.writeFileSync(folded, craftTarGz([
        { name: 'WORLD/A/b.txt', data: 'b' },
        { name: 'world/a', data: 'x' },
      ]));
      await expect(scanTarGz(folded, DEFAULT_SNAP_CAPS)).rejects.toThrow();
      const ok = path.join(f.root, 'ok.tar.gz');
      fs.writeFileSync(ok, craftTarGz([
        { name: 'world/a/b.txt', data: 'b' },
        { name: 'world/a', type: 'dir' },
        { name: 'world', type: 'dir' },
      ]));
      const scanned = await scanTarGz(ok, DEFAULT_SNAP_CAPS);
      expect(scanned.entries).toHaveLength(3);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  test('snap manifest rejects descendants-then-file in either order', () => {
    const sha256 = (data: string) =>
      createHash('sha256').update(data).digest('hex');
    const file = (p: string, data: string) => ({
      path: p, type: 'file', size: Buffer.byteLength(data),
      sha256: sha256(data), mode: 0o644,
    });
    const dir = (p: string) => ({
      path: p, type: 'dir', size: 0, sha256: null, mode: 0o755,
    });
    const raw = (files: unknown[], totalBytes: number) => ({
      format: 'micasnap', version: 1,
      createdAt: new Date(Date.UTC(2026, 0, 15)).toISOString(),
      egg: { id: 'minecraft-paper', category: 'minecraft' },
      game: null, variables: {}, paths: ['world'], includedPaths: ['world'],
      worldIncluded: true, files, artifacts: [], modpack: null,
      excluded: { secretFiles: 0, redactedFiles: 0, unmanagedJars: [] },
      payload: {
        codec: 'tar+gzip', sizeBytes: 10, sha256: sha256('p'),
        entries: files.length, totalBytes,
      },
      service: { panelType: 'game', productName: 'Minecraft Paper' },
    });
    expect(() => validateSnapManifest(
      raw([file('world/a/b.txt', 'b'), file('world/a', 'x')], 2),
      DEFAULT_SNAP_CAPS)).toThrow();
    expect(() => validateSnapManifest(
      raw([file('world/a', 'x'), file('world/a/b.txt', 'b')], 2),
      DEFAULT_SNAP_CAPS)).toThrow();
    expect(() => validateSnapManifest(
      raw([file('world/a/b.txt', 'b'), dir('world/a'), dir('world')], 1),
      DEFAULT_SNAP_CAPS)).not.toThrow();
  });
});

describe('docker-direct guard folded into the operation exec', () => {
  function scriptFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-sec-docker-'));
    const app = path.join(root, 'app');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(app, 'world'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.writeFileSync(path.join(app, 'world', 'level.dat'), 'level');
    fs.symlinkSync(outside, path.join(app, 'link'));
    const run = (script: string, ...args: string[]) => {
      const proc = Bun.spawnSync(['/bin/sh', '-c', script, 'sh', ...args]);
      return {
        out: new TextDecoder().decode(proc.stdout)
          + new TextDecoder().decode(proc.stderr),
        code: proc.exitCode,
      };
    };
    return { root, app, outside, run };
  }

  test('chmod/delete/mkdir/list/read refuse symlinked components in-script', () => {
    const f = scriptFixture();
    try {
      const secret = path.join(f.outside, 'secret.txt');
      fs.chmodSync(secret, 0o600);
      let r = f.run(DOCKER_CHMOD_SCRIPT, path.join(f.app, 'link', 'secret.txt'), '777', f.app);
      expect(r.code).toBe(42);
      expect(fs.statSync(secret).mode & 0o777).toBe(0o600);
      r = f.run(DOCKER_CHMOD_SCRIPT, path.join(f.app, 'link'), '777', f.app);
      expect(r.code).toBe(42);
      r = f.run(DOCKER_CHMOD_SCRIPT, path.join(f.app, 'world', 'level.dat'), '640', f.app);
      expect(r.out).toContain('__OK__');
      expect(fs.statSync(path.join(f.app, 'world', 'level.dat')).mode & 0o777).toBe(0o640);

      r = f.run(DOCKER_DELETE_SCRIPT, path.join(f.app, 'link', 'secret.txt'), f.app);
      expect(r.code).toBe(42);
      expect(fs.existsSync(secret)).toBe(true);
      // Deleting the symlink itself is allowed and unlinks only the link.
      r = f.run(DOCKER_DELETE_SCRIPT, path.join(f.app, 'link'), f.app);
      expect(r.out).toContain('__OK__');
      expect(fs.existsSync(path.join(f.app, 'link'))).toBe(false);
      expect(fs.existsSync(secret)).toBe(true);
      fs.symlinkSync(f.outside, path.join(f.app, 'link'));

      r = f.run(DOCKER_MKDIR_SCRIPT, path.join(f.app, 'link', 'newdir'), f.app);
      expect(r.code).toBe(42);
      expect(fs.existsSync(path.join(f.outside, 'newdir'))).toBe(false);
      // Final-component symlink to a missing outside dir must not create it.
      fs.symlinkSync(path.join(f.outside, 'made'), path.join(f.app, 'dangling'));
      r = f.run(DOCKER_MKDIR_SCRIPT, path.join(f.app, 'dangling'), f.app);
      expect(r.code).toBe(42);
      expect(fs.existsSync(path.join(f.outside, 'made'))).toBe(false);
      r = f.run(DOCKER_MKDIR_SCRIPT, path.join(f.app, 'world', 'region'), f.app);
      expect(r.out).toContain('__OK__');
      expect(fs.existsSync(path.join(f.app, 'world', 'region'))).toBe(true);

      r = f.run(DOCKER_LIST_SCRIPT, path.join(f.app, 'link'), f.app);
      expect(r.code).toBe(42);
      r = f.run(DOCKER_READ_SCRIPT, path.join(f.app, 'link', 'secret.txt'), f.app);
      expect(r.code).toBe(42);
      expect(r.out).not.toContain('secret');
      r = f.run(DOCKER_READ_SCRIPT, path.join(f.app, 'world', 'level.dat'), f.app);
      // Fd-pinned read returns base64 of the exact bytes.
      expect(Buffer.from(r.out.trim(), 'base64').toString()).toBe('level');

      // Spaces/glob characters in the root and components stay literal.
      const spacedApp = path.join(f.root, 'app * dir');
      fs.mkdirSync(path.join(spacedApp, 'a b'), { recursive: true });
      fs.symlinkSync(f.outside, path.join(spacedApp, 'a b', 'link'));
      r = f.run(SYMLINK_GUARD_SCRIPT, path.join(spacedApp, 'a b', 'file'), spacedApp);
      expect(r.out).toContain('__OK__');
      r = f.run(
        SYMLINK_GUARD_SCRIPT, path.join(spacedApp, 'a b', 'link', 'secret.txt'),
        spacedApp);
      expect(r.code).toBe(42);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  test('rename guards both parents in-script; symlink itself can move', () => {
    const f = scriptFixture();
    try {
      let r = f.run(
        DOCKER_RENAME_SCRIPT,
        path.join(f.app, 'world', 'level.dat'),
        path.join(f.app, 'link', 'stolen.dat'),
        f.app);
      expect(r.code).toBe(42);
      expect(fs.existsSync(path.join(f.outside, 'stolen.dat'))).toBe(false);
      expect(fs.existsSync(path.join(f.app, 'world', 'level.dat'))).toBe(true);

      r = f.run(
        DOCKER_RENAME_SCRIPT,
        path.join(f.app, 'link'),
        path.join(f.app, 'moved-link'),
        f.app);
      expect(r.out).toContain('__OK__');
      expect(fs.lstatSync(path.join(f.app, 'moved-link')).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(f.outside, 'secret.txt'))).toBe(true);

      // Replace mode with a symlinked destination parent refuses too,
      // and the staging file survives for cleanup.
      fs.symlinkSync(f.outside, path.join(f.app, 'link'));
      fs.writeFileSync(path.join(f.app, '.mica-tmp-test'), 'staged');
      r = f.run(
        DOCKER_RENAME_REPLACE_SCRIPT,
        path.join(f.app, '.mica-tmp-test'),
        path.join(f.app, 'link', 'secret.txt'),
        f.app);
      expect(r.code).toBe(42);
      expect(fs.readFileSync(path.join(f.outside, 'secret.txt'), 'utf8')).toBe('secret');
      expect(fs.existsSync(path.join(f.app, '.mica-tmp-test'))).toBe(true);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  test('write parent/create/append scripts guard destination and staging', () => {
    const f = scriptFixture();
    try {
      let r = f.run(
        DOCKER_WRITE_PARENT_SCRIPT,
        path.join(f.app, 'link', 'evil.txt'),
        path.join(f.app, 'link'),
        f.app);
      expect(r.code).toBe(42);
      r = f.run(
        DOCKER_WRITE_PARENT_SCRIPT,
        path.join(f.app, 'world', 'sub', 'ok.txt'),
        path.join(f.app, 'world', 'sub'),
        f.app);
      expect(r.out).toContain('__OK__');
      expect(fs.existsSync(path.join(f.app, 'world', 'sub'))).toBe(true);

      // Noclobber create refuses a pre-planted symlink at the staging name.
      const staging = path.join(f.app, '.mica-tmp-planted');
      fs.symlinkSync(path.join(f.outside, 'secret.txt'), staging);
      r = f.run(DOCKER_WRITE_CREATE_SCRIPT, staging);
      expect(r.code).toBe(44);
      r = f.run(
        DOCKER_WRITE_APPEND_SCRIPT,
        Buffer.from('pwned').toString('base64'), staging);
      expect(r.code).toBe(42);
      expect(fs.readFileSync(path.join(f.outside, 'secret.txt'), 'utf8')).toBe('secret');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
});

/** Mock Docker daemon that actually executes exec scripts locally,
 *  mapping the container /app onto a temp dir, and simulates the archive
 *  API extracting into the requested path. */
function mockDaemon(root: string, opts: { archivePutStatus?: number } = {}) {
  const app = path.join(root, 'app');
  const calls: string[] = [];
  const execs = new Map<string, string[]>();
  const exitCodes = new Map<string, number>();
  let seq = 0;
  const substitute = (arg: string) =>
    arg === '/app' ? app : arg.startsWith('/app/') ? app + arg.slice(4) : arg;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname;
      if (req.method === 'POST' && pathname.endsWith('/exec')) {
        const body = await req.json() as { Cmd: string[] };
        const id = `e${seq++}`;
        execs.set(id, body.Cmd);
        calls.push('exec');
        return Response.json({ Id: id }, { status: 201 });
      }
      const startMatch = /^\/exec\/([^/]+)\/start$/.exec(pathname);
      if (req.method === 'POST' && startMatch) {
        const cmd = (execs.get(startMatch[1]) ?? []).map(substitute);
        const proc = Bun.spawnSync(cmd);
        exitCodes.set(startMatch[1], proc.exitCode ?? 1);
        if (cmd[4]) fs.rmSync(cmd[4], { force: true }); // pidfile
        return new Response(
          Buffer.concat([Buffer.from(proc.stdout), Buffer.from(proc.stderr)]));
      }
      const jsonMatch = /^\/exec\/([^/]+)\/json$/.exec(pathname);
      if (jsonMatch) {
        return Response.json({ ExitCode: exitCodes.get(jsonMatch[1]) ?? 0 });
      }
      if (pathname.endsWith('/archive')) {
        const target = url.searchParams.get('path') ?? '';
        if (req.method === 'PUT') {
          const bytes = new Uint8Array(await req.arrayBuffer());
          const name = new TextDecoder()
            .decode(bytes.subarray(0, 100)).replace(/\0.*$/, '');
          calls.push(`archive-put:${target}:${name}`);
          if (opts.archivePutStatus) {
            return new Response('no archive', { status: opts.archivePutStatus });
          }
          const content = parseTarFirstFile(bytes) ?? new Uint8Array();
          fs.writeFileSync(path.join(substitute(target), name), content);
          return new Response(null, { status: 200 });
        }
        calls.push(`archive-get:${target}`);
        const local = substitute(target);
        if (!fs.existsSync(local)) {
          return new Response('could not find the file', { status: 404 });
        }
        return new Response(
          buildTarArchive(path.basename(local), fs.readFileSync(local)) as BodyInit);
      }
      return Response.json({ message: 'unhandled' }, { status: 404 });
    },
  });
  const node = {
    id: 'n1', name: 'test', driver: 'docker',
    endpoint: `http://127.0.0.1:${server.port}`, auth_token: '',
  } as unknown as InfraNode;
  return { server, node, calls, app };
}

describe('docker-direct confined archive write/read (mock daemon)', () => {
  test('write stages through the confine root, then guarded rename', async () => {
    const f = fixture();
    const app = path.join(f.root, 'app');
    fs.mkdirSync(path.join(app, 'world'), { recursive: true });
    const mock = mockDaemon(f.root);
    try {
      await writeDockerFileBytes(
        mock.node, 'c1', '/app/world/config.yml',
        new TextEncoder().encode('a: 1'), { confineRoot: '/app' });
      expect(fs.readFileSync(path.join(app, 'world', 'config.yml'), 'utf8')).toBe('a: 1');
      const put = mock.calls.find((c) => c.startsWith('archive-put:'));
      expect(put).toStartWith('archive-put:/app:.mica-tmp-');
      // No staging file left behind in the root.
      expect(fs.readdirSync(app).filter((n) => n.startsWith('.mica-tmp-')))
        .toEqual([]);
    } finally {
      mock.server.stop(true);
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  });

  test('write through a symlinked parent is refused before any archive PUT', async () => {
    const f = fixture();
    const app = path.join(f.root, 'app');
    const outside = path.join(f.root, 'outside');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(app, 'link'));
    const mock = mockDaemon(f.root);
    try {
      await expect(writeDockerFileBytes(
        mock.node, 'c1', '/app/link/evil.txt',
        new TextEncoder().encode('evil'), { confineRoot: '/app' },
      )).rejects.toMatchObject({ status: 403 });
      expect(mock.calls.some((c) => c.startsWith('archive-put:'))).toBe(false);
      expect(fs.existsSync(path.join(outside, 'evil.txt'))).toBe(false);
    } finally {
      mock.server.stop(true);
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  });

  test('write falls back to base64 staging when the archive API is absent', async () => {
    const f = fixture();
    const app = path.join(f.root, 'app');
    fs.mkdirSync(path.join(app, 'world'), { recursive: true });
    const mock = mockDaemon(f.root, { archivePutStatus: 501 });
    try {
      const content = 'x'.repeat(40_000);
      await writeDockerFileBytes(
        mock.node, 'c1', '/app/world/big.txt',
        new TextEncoder().encode(content), { confineRoot: '/app' });
      expect(fs.readFileSync(path.join(app, 'world', 'big.txt'), 'utf8'))
        .toBe(content);
      expect(fs.readdirSync(app).filter((n) => n.startsWith('.mica-tmp-')))
        .toEqual([]);
    } finally {
      mock.server.stop(true);
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  });

  test('confined read never uses the archive API (fd-pinned exec)', async () => {
    const f = fixture();
    const app = path.join(f.root, 'app');
    fs.mkdirSync(path.join(app, 'world'), { recursive: true });
    fs.writeFileSync(path.join(app, 'world', 'config.yml'), 'a: 1');
    const mock = mockDaemon(f.root);
    try {
      const result = await readDockerFile(
        mock.node, 'c1', '/app/world/config.yml', { confineRoot: '/app' });
      expect(result.content).toBe('a: 1');
      expect(result.version).toBe(
        createHash('sha256').update('a: 1').digest('hex'));
      // No archive GET at all: the daemon-side path resolution was
      // the symlink-swap TOCTOU window.
      expect(mock.calls.some((c) => c.startsWith('archive-get:'))).toBe(false);
      expect(mock.calls).toContain('exec');
      // Symlinked read is refused by the guard, archive never touched.
      const outside = path.join(f.root, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
      fs.symlinkSync(outside, path.join(app, 'link'));
      const before = mock.calls.length;
      await expect(readDockerFile(
        mock.node, 'c1', '/app/link/secret.txt', { confineRoot: '/app' },
      )).rejects.toMatchObject({ status: 403 });
      expect(mock.calls.slice(before)
        .some((c) => c.startsWith('archive-get:'))).toBe(false);
    } finally {
      mock.server.stop(true);
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  });

  test('mkdir/delete/chmod/rename APIs pass the root into the single exec', async () => {
    const f = fixture();
    const app = path.join(f.root, 'app');
    const outside = path.join(f.root, 'outside');
    fs.mkdirSync(path.join(app, 'world'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.writeFileSync(path.join(app, 'world', 'level.dat'), 'level');
    fs.symlinkSync(outside, path.join(app, 'link'));
    const mock = mockDaemon(f.root);
    const opts = { confineRoot: '/app' };
    try {
      await expect(mkdirDockerPath(mock.node, 'c1', '/app/link/newdir', opts))
        .rejects.toMatchObject({ status: 403 });
      expect(fs.existsSync(path.join(outside, 'newdir'))).toBe(false);
      await mkdirDockerPath(mock.node, 'c1', '/app/world/region', opts);
      expect(fs.existsSync(path.join(app, 'world', 'region'))).toBe(true);

      await expect(deleteDockerPath(mock.node, 'c1', '/app/link/secret.txt', opts))
        .rejects.toMatchObject({ status: 403 });
      expect(fs.existsSync(path.join(outside, 'secret.txt'))).toBe(true);

      await expect(chmodDockerPath(mock.node, 'c1', '/app/link/secret.txt', '777', opts))
        .rejects.toMatchObject({ status: 403 });
      await chmodDockerPath(mock.node, 'c1', '/app/world/level.dat', '640', opts);
      expect(fs.statSync(path.join(app, 'world', 'level.dat')).mode & 0o777)
        .toBe(0o640);

      await expect(renameDockerPath(
        mock.node, 'c1', '/app/world/level.dat', '/app/link/stolen.dat', opts,
      )).rejects.toMatchObject({ status: 403 });
      expect(fs.existsSync(path.join(app, 'world', 'level.dat'))).toBe(true);
      await renameDockerPath(
        mock.node, 'c1', '/app/world/level.dat', '/app/world/level2.dat', opts);
      expect(fs.existsSync(path.join(app, 'world', 'level2.dat'))).toBe(true);
    } finally {
      mock.server.stop(true);
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  });
});
