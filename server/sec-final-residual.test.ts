import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DOCKER_FILE_CAP_BYTES,
  DOCKER_READ_SCRIPT,
  buildTarArchive,
  parseTarFirstFile,
  readDockerFile,
} from './docker';
import type { InfraNode } from './shop';

/**
 * Final residual audit. Highest residual patched: the
 * docker-direct confined editor read used the archive API, whose
 * daemon-side path resolution left a tenant-raceable symlink-swap
 * window between the guard exec and the daemon opening the path
 * (read outside the confine root). Confined reads are now fd-pinned
 * exec reads (guard + open + /proc/self/fd verify + base64), and the
 * archive API is only used for unconfined own-container reads.
 */

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-sec9-'));
  const app = path.join(root, 'app');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(app, 'world'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  return { root, app, outside };
}

const runScript = (
  args: string[],
  env: Record<string, string> = {},
) => {
  const proc = Bun.spawnSync(['/bin/sh', '-c', DOCKER_READ_SCRIPT, 'sh', ...args], {
    env: { ...process.env, ...env },
  });
  return {
    out: new TextDecoder().decode(proc.stdout)
      + new TextDecoder().decode(proc.stderr),
    code: proc.exitCode,
  };
};

describe('final-residual: fd-pinned confined read script', () => {
  test('exact bytes via base64, including non-UTF8 and empty files', () => {
    const f = fixture();
    try {
      const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x61, 0x0d, 0x0a, 0x80]);
      fs.writeFileSync(path.join(f.app, 'world', 'bin.dat'), bytes);
      const r = runScript([path.join(f.app, 'world', 'bin.dat'), f.app]);
      expect(r.code).toBe(0);
      expect(Buffer.from(r.out.trim(), 'base64')).toEqual(bytes);

      fs.writeFileSync(path.join(f.app, 'world', 'empty.txt'), '');
      const empty = runScript([path.join(f.app, 'world', 'empty.txt'), f.app]);
      expect(empty.code).toBe(0);
      expect(empty.out.trim()).toBe('');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  test('symlink swap AFTER the open cannot redirect the fd', () => {
    const f = fixture();
    try {
      const target = path.join(f.app, 'world', 'config.yml');
      fs.writeFileSync(target, 'inside');
      // Shim `base64` (invoked after the fd is opened+verified) to
      // swap the path for a symlink to the outside secret, then run
      // the real base64. The read must still yield the opened inode.
      const shimDir = path.join(f.root, 'shim');
      fs.mkdirSync(shimDir);
      fs.writeFileSync(path.join(shimDir, 'base64'), [
        '#!/bin/sh',
        'rm -f "$MICA_SWAP_TARGET"',
        'ln -s "$MICA_SWAP_SECRET" "$MICA_SWAP_TARGET"',
        'exec /usr/bin/base64 "$@"',
        '',
      ].join('\n'), { mode: 0o755 });
      const r = runScript([target, f.app], {
        PATH: `${shimDir}:${process.env.PATH ?? ''}`,
        MICA_SWAP_TARGET: target,
        MICA_SWAP_SECRET: path.join(f.outside, 'secret.txt'),
      });
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true); // swap landed
      expect(r.code).toBe(0);
      expect(Buffer.from(r.out.trim(), 'base64').toString()).toBe('inside');
      expect(r.out).not.toContain(Buffer.from('secret').toString('base64'));
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  test('fd target outside the root is refused (__ESCAPE__, no bytes)', () => {
    const f = fixture();
    try {
      const target = path.join(f.app, 'world', 'config.yml');
      fs.writeFileSync(target, 'inside');
      // Simulate the swap landing between guard and open: the opened
      // fd resolves outside the root (readlink shim reports it).
      const shimDir = path.join(f.root, 'shim');
      fs.mkdirSync(shimDir);
      fs.writeFileSync(path.join(shimDir, 'readlink'), [
        '#!/bin/sh',
        `echo ${JSON.stringify(path.join(f.outside, 'secret.txt'))}`,
        '',
      ].join('\n'), { mode: 0o755 });
      const r = runScript([target, f.app], {
        PATH: `${shimDir}:${process.env.PATH ?? ''}`,
      });
      expect(r.code).toBe(42);
      expect(r.out).toContain('__ESCAPE__');
      expect(r.out).not.toContain(Buffer.from('inside').toString('base64'));
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  test('unverifiable fd fails closed (__NO_FD__), missing/dir is 43', () => {
    const f = fixture();
    try {
      const target = path.join(f.app, 'world', 'config.yml');
      fs.writeFileSync(target, 'inside');
      const shimDir = path.join(f.root, 'shim');
      fs.mkdirSync(shimDir);
      fs.writeFileSync(path.join(shimDir, 'readlink'),
        '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const r = runScript([target, f.app], {
        PATH: `${shimDir}:${process.env.PATH ?? ''}`,
      });
      expect(r.code).toBe(44);
      expect(r.out).toContain('__NO_FD__');
      expect(r.out).not.toContain(Buffer.from('inside').toString('base64'));

      expect(runScript([path.join(f.app, 'world', 'nope.txt'), f.app]).code)
        .toBe(43);
      expect(runScript([path.join(f.app, 'world'), f.app]).code).toBe(43);
      fs.symlinkSync(f.outside, path.join(f.app, 'link'));
      const linked = runScript([path.join(f.app, 'link', 'secret.txt'), f.app]);
      expect(linked.code).toBe(42);
      expect(linked.out).not.toContain(
        Buffer.from('secret').toString('base64'));
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
});

/** Minimal mock daemon: exec runs locally with /app mapped to a temp
 *  dir; archive GET serves a tar like the real daemon. */
function mockDaemon(root: string) {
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
      if (pathname.endsWith('/archive') && req.method === 'GET') {
        const target = url.searchParams.get('path') ?? '';
        calls.push(`archive-get:${target}`);
        const local = substitute(target);
        if (!fs.existsSync(local) || !fs.statSync(local).isFile()) {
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

describe('final-residual: readDockerFile confinement boundary', () => {
  test('confined read: exec only, exact version; symlink/missing/oversize refused', async () => {
    const f = fixture();
    const mock = mockDaemon(f.root);
    try {
      fs.writeFileSync(path.join(f.app, 'world', 'config.yml'), 'a: 1\r\n');
      const result = await readDockerFile(
        mock.node, 'c1', '/app/world/config.yml', { confineRoot: '/app' });
      expect(result.content).toBe('a: 1\r\n');
      expect(result.version).toBe(
        createHash('sha256').update('a: 1\r\n').digest('hex'));
      expect(mock.calls.some((c) => c.startsWith('archive-get:'))).toBe(false);

      fs.symlinkSync(f.outside, path.join(f.app, 'link'));
      await expect(readDockerFile(
        mock.node, 'c1', '/app/link/secret.txt', { confineRoot: '/app' },
      )).rejects.toMatchObject({ status: 403 });
      await expect(readDockerFile(
        mock.node, 'c1', '/etc/passwd', { confineRoot: '/app' },
      )).rejects.toMatchObject({ status: 403 });
      await expect(readDockerFile(
        mock.node, 'c1', '/app/world/nope.txt', { confineRoot: '/app' },
      )).rejects.toMatchObject({ status: 404 });

      fs.writeFileSync(
        path.join(f.app, 'world', 'big.txt'),
        Buffer.alloc(DOCKER_FILE_CAP_BYTES + 1, 0x61));
      await expect(readDockerFile(
        mock.node, 'c1', '/app/world/big.txt', { confineRoot: '/app' },
      )).rejects.toMatchObject({ status: 413 });
      expect(mock.calls.some((c) => c.startsWith('archive-get:'))).toBe(false);
    } finally {
      mock.server.stop(true);
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  });

  test('unconfined own-container read still uses the archive API', async () => {
    const f = fixture();
    const mock = mockDaemon(f.root);
    try {
      fs.writeFileSync(path.join(f.app, 'world', 'config.yml'), 'a: 1');
      const result = await readDockerFile(
        mock.node, 'c1', '/app/world/config.yml');
      expect(result.content).toBe('a: 1');
      expect(mock.calls).toContain('archive-get:/app/world/config.yml');
      // parseTarFirstFile stays the strict archive parser (round8).
      expect(parseTarFirstFile(
        buildTarArchive('config.yml', new TextEncoder().encode('a: 1')),
        'config.yml')).not.toBeNull();
    } finally {
      mock.server.stop(true);
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  });

  test('audit doc records the final audit and the remaining ranked residuals', () => {
    const doc = fs.readFileSync(
      path.join(import.meta.dir, '..', 'docs', 'security-audit-2026-12-29.md'),
      'utf8');
    expect(doc).toContain('Final residual audit');
    expect(doc).toContain('fd-pinned');
    // The archive-read residual is closed, not still listed as known.
    expect(doc).not.toContain(
      'Docker archive-read daemon resolution race (one round trip).');
    for (const residual of [
      'DNS-rebinding',
      'Disk sampler is reactive',
      'Seccomp is denylist',
      'Bridge isolation',
    ]) {
      expect(doc).toContain(residual);
    }
  });
});
