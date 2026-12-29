import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  AgentError,
  readFileWithin,
  restoreBackupArchiveWithin,
  writeFileWithin,
} from './agent';

/**
 * Security round 8 (file editor stale overwrite + archive restore):
 * - editor writes carry an expected-content version; a stale tab must
 *   not clobber a newer save / game rewrite, and must not resurrect a
 *   deleted file;
 * - create-only writes must not truncate an existing file;
 * - restore refuses duplicate file entries (last-wins masking),
 *   oversized pax/longname headers (buffered whole in RAM), pax
 *   records that change extraction semantics (size/linkpath/sparse),
 *   and extended-header floods beyond the entry cap.
 */

const enc = new TextEncoder();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mica-sec8-agent-'));

describe('editor stale overwrite (agent)', () => {
  test('read returns a content version; matching expected version saves', () => {
    const root = tmpRoot();
    writeFileWithin(root, 'server.properties', enc.encode('motd=v1\n'));
    const read = readFileWithin(root, 'server.properties');
    expect(read.sha256).toBe(sha('motd=v1\n'));
    const result = writeFileWithin(root, 'server.properties', enc.encode('motd=v2\n'), {
      expectedSha256: read.sha256,
    });
    expect(result.sha256).toBe(sha('motd=v2\n'));
    expect(fs.readFileSync(path.join(root, 'server.properties'), 'utf8')).toBe('motd=v2\n');
  });

  test('stale tab save is refused 409 and newer content survives', () => {
    const root = tmpRoot();
    writeFileWithin(root, 'config.yml', enc.encode('a: 1\n'));
    const staleVersion = readFileWithin(root, 'config.yml').sha256;
    // Another tab / the game rewrites the file meanwhile.
    writeFileWithin(root, 'config.yml', enc.encode('a: 2\nimportant: true\n'));
    let error: unknown;
    try {
      writeFileWithin(root, 'config.yml', enc.encode('a: 1-edited\n'), {
        expectedSha256: staleVersion,
      });
    } catch (e) { error = e; }
    expect(error).toBeInstanceOf(AgentError);
    expect((error as AgentError).status).toBe(409);
    expect(fs.readFileSync(path.join(root, 'config.yml'), 'utf8'))
      .toBe('a: 2\nimportant: true\n');
  });

  test('stale save does not resurrect a deleted file', () => {
    const root = tmpRoot();
    writeFileWithin(root, 'gone.txt', enc.encode('x'));
    const version = readFileWithin(root, 'gone.txt').sha256;
    fs.rmSync(path.join(root, 'gone.txt'));
    expect(() => writeFileWithin(root, 'gone.txt', enc.encode('y'), {
      expectedSha256: version,
    })).toThrow(AgentError);
    expect(fs.existsSync(path.join(root, 'gone.txt'))).toBe(false);
  });

  test('create-only (exclusive) refuses to truncate an existing file', () => {
    const root = tmpRoot();
    writeFileWithin(root, 'config.yml', enc.encode('secret: keep\n'));
    let error: unknown;
    try {
      writeFileWithin(root, 'config.yml', enc.encode(''), { exclusive: true });
    } catch (e) { error = e; }
    expect((error as AgentError).status).toBe(409);
    expect(fs.readFileSync(path.join(root, 'config.yml'), 'utf8')).toBe('secret: keep\n');
    // Creating a genuinely new file still works and reports its version.
    const created = writeFileWithin(root, 'new.txt', enc.encode(''), { exclusive: true });
    expect(created.sha256).toBe(sha(''));
  });

  test('malformed expected version is refused, not ignored', () => {
    const root = tmpRoot();
    writeFileWithin(root, 'a.txt', enc.encode('a'));
    expect(() => writeFileWithin(root, 'a.txt', enc.encode('b'), {
      expectedSha256: 'not-a-hash',
    })).toThrow(AgentError);
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('a');
  });
});

/* --- tar fixtures --- */

function tarEntry(name: string, data: Buffer, type = '0'): Buffer {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'utf8');
  const oct = (off: number, len: number, v: number) => {
    h.write(v.toString(8).padStart(len - 1, '0'), off, 'ascii');
  };
  oct(100, 8, 0o644); oct(108, 8, 0); oct(116, 8, 0);
  oct(124, 12, data.length); oct(136, 12, 0);
  h.fill(0x20, 148, 156);
  h.write(type, 156, 'ascii');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0'), 148, 'ascii');
  h[154] = 0; h[155] = 0x20;
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([h, data, pad]);
}

function paxEntry(records: string[]): Buffer {
  const body = records.map((r) => {
    const rec = ` ${r}\n`;
    const bytes = Buffer.byteLength(rec);
    let len = bytes + String(bytes).length;
    while (String(len).length + bytes !== len) len = String(len).length + bytes;
    return `${len}${rec}`;
  }).join('');
  return tarEntry('pax-header', Buffer.from(body), 'x');
}

const archive = (...parts: Buffer[]) =>
  gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));

async function restoreError(root: string, bytes: Uint8Array, opts = {}) {
  try {
    await restoreBackupArchiveWithin(root, bytes, ['world'], opts);
  } catch (error) {
    expect(error).toBeInstanceOf(AgentError);
    return error as AgentError;
  }
  throw new Error('restore unexpectedly succeeded');
}

describe('archive restore hardening (agent)', () => {
  test('duplicate file entries are refused before anything is cleared', async () => {
    const root = tmpRoot();
    fs.mkdirSync(path.join(root, 'world'));
    fs.writeFileSync(path.join(root, 'world/level.dat'), 'original');
    const error = await restoreError(root, archive(
      tarEntry('world/level.dat', Buffer.from('first')),
      tarEntry('world/level.dat', Buffer.from('second-wins')),
    ));
    expect(error.status).toBe(400);
    expect(fs.readFileSync(path.join(root, 'world/level.dat'), 'utf8')).toBe('original');
  });

  test('oversized pax header is refused instead of buffered whole', async () => {
    const root = tmpRoot();
    const error = await restoreError(root, archive(
      tarEntry('pax-header', Buffer.alloc(2 * 1024 * 1024, 0x61), 'x'),
      tarEntry('world/level.dat', Buffer.from('x')),
    ));
    expect(error.status).toBe(400);
  });

  test('pax size/linkpath/sparse records are refused (parser differential)', async () => {
    for (const record of ['size=999999', 'linkpath=/etc/passwd', 'GNU.sparse.size=999999']) {
      const root = tmpRoot();
      const error = await restoreError(root, archive(
        paxEntry(['path=world/level.dat', record]),
        tarEntry('world/level.dat', Buffer.from('tiny')),
      ));
      expect(error.status).toBe(400);
      expect(fs.existsSync(path.join(root, 'world/level.dat'))).toBe(false);
    }
  });

  test('benign pax path + mtime records still restore', async () => {
    const root = tmpRoot();
    const result = await restoreBackupArchiveWithin(root, archive(
      paxEntry(['path=world/level.dat', 'mtime=1700000000.5']),
      tarEntry('world/level.dat', Buffer.from('lvl')),
    ), ['world']);
    expect(result.files).toBe(1);
    expect(fs.readFileSync(path.join(root, 'world/level.dat'), 'utf8')).toBe('lvl');
  });

  test('extended-header flood counts toward the entry cap', async () => {
    const root = tmpRoot();
    const parts: Buffer[] = [];
    for (let i = 0; i < 50; i++) parts.push(paxEntry(['comment=flood']));
    parts.push(tarEntry('world/level.dat', Buffer.from('x')));
    const error = await restoreError(root, archive(...parts), { maxEntries: 10 });
    expect(error.status).toBe(413);
  });
});
