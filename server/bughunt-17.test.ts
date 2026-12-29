import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  DEFAULT_SNAP_CAPS, buildSnapFile, canonicalSnapPath, filterTarGz,
  isSecretSnapPath, parseSnapFile, scanTarGz, validateSnapManifest,
  type SnapCaps, type SnapManifestDraft,
} from './micasnap-format';

/**
 * Bughunt 17: adversarial .micasnap format cases. Each test crafts the
 * archive/manifest by hand (checksums all consistent) so only the
 * specific guard under test can reject it.
 */

const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt17-'));
const sha256 = (data: string | Buffer) =>
  createHash('sha256').update(data).digest('hex');
let seq = 0;
const tmp = (suffix: string) => join(dir, `${seq++}${suffix}`);

interface CraftEntry {
  name: string;
  type?: 'file' | 'dir' | 'x' | 'g' | 'L';
  data?: Buffer;
  /** Header size lie: declare this size, write `data` padded to it. */
  declaredSize?: number;
  mode?: number;
}

function tarHeader(name: string, size: number, mode: number, typeflag: string): Buffer {
  const buf = Buffer.alloc(512);
  buf.write(name.slice(0, 100), 0, 100, 'utf8');
  const octal = (offset: number, length: number, value: number) => {
    buf.write(value.toString(8).padStart(length - 1, '0'), offset, length - 1, 'ascii');
  };
  octal(100, 8, mode);
  octal(124, 12, size);
  octal(136, 12, 0);
  buf.fill(0x20, 148, 156);
  buf.write(typeflag, 156, 1, 'ascii');
  buf.write('ustar\0', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;
  return buf;
}

function craftTarGz(entries: CraftEntry[]): string {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.data ?? Buffer.alloc(0);
    const size = entry.declaredSize ?? data.length;
    const typeflag = entry.type === 'dir' ? '5'
      : entry.type === 'x' || entry.type === 'g' || entry.type === 'L'
        ? entry.type : '0';
    parts.push(tarHeader(entry.name, size, entry.mode ?? 0o644, typeflag));
    const body = Buffer.alloc(Math.ceil(size / 512) * 512);
    data.copy(body);
    parts.push(body);
  }
  parts.push(Buffer.alloc(1024));
  const path = tmp('.tar.gz');
  writeFileSync(path, gzipSync(Buffer.concat(parts)));
  return path;
}

function manifestDraft(over: Partial<SnapManifestDraft> = {}): SnapManifestDraft {
  return {
    format: 'micasnap', version: 1,
    createdAt: new Date(Date.UTC(2026, 0, 15)).toISOString(),
    egg: { id: 'minecraft-paper', category: 'minecraft' },
    game: { version: '1.21.4', loader: 'paper' },
    variables: {}, paths: ['world'], includedPaths: ['world'],
    worldIncluded: true, files: [], artifacts: [], modpack: null,
    excluded: { secretFiles: 0, redactedFiles: 0, unmanagedJars: [] },
    payload: { codec: 'tar+gzip', entries: 0, totalBytes: 0 },
    service: { panelType: 'game', productName: 'Minecraft Paper' },
    ...over,
  };
}

const fileEntry = (path: string, content: string, mode = 0o644) => ({
  path, type: 'file' as const, size: Buffer.byteLength(content),
  sha256: sha256(content), mode,
});

async function craftSnap(
  payloadPath: string, draft: SnapManifestDraft, caps: SnapCaps = DEFAULT_SNAP_CAPS,
): Promise<string> {
  const out = tmp('.micasnap');
  await buildSnapFile(payloadPath, draft, out, caps);
  return out;
}

/* H1: duplicate payload entry must not mask a missing manifest file. */
test('H1 duplicate payload entry masking missing file is rejected', async () => {
  const payload = craftTarGz([
    { name: 'world/a.dat', data: Buffer.from('same-content') },
    { name: 'world/a.dat', data: Buffer.from('same-content') },
  ]);
  const files = [fileEntry('world/a.dat', 'same-content'),
    fileEntry('world/b.dat', 'same-content')];
  const snap = await craftSnap(payload, manifestDraft({
    files,
    payload: { codec: 'tar+gzip', entries: 2, totalBytes: 24 },
  }));
  await expect(parseSnapFile(snap, DEFAULT_SNAP_CAPS)).rejects.toThrow();
  await expect(scanTarGz(payload, DEFAULT_SNAP_CAPS)).rejects.toThrow(/trùng/);
});

/* H2: dir entry with a huge declared size is a gzip bomb. */
test('H2 dir entry size lie is rejected in scan and filter', async () => {
  const bomb = craftTarGz([
    { name: 'world/', type: 'dir', declaredSize: 8 * 1024 * 1024 },
    { name: 'world/a.dat', data: Buffer.from('x') },
  ]);
  const caps = { ...DEFAULT_SNAP_CAPS, maxTotalBytes: 1024 * 1024 };
  await expect(scanTarGz(bomb, caps)).rejects.toThrow();
  await expect(filterTarGz(bomb, tmp('.out.tar.gz'), () => true, caps))
    .rejects.toThrow();
});

/* H2: pax/global extended headers count toward the entry cap. */
test('H2 extended headers are capped', async () => {
  const entries: CraftEntry[] = [];
  for (let i = 0; i < 40; i++) {
    entries.push({ name: 'pax', type: 'g', data: Buffer.alloc(4096, 0x61) });
  }
  entries.push({ name: 'world/a.dat', data: Buffer.from('x') });
  const payload = craftTarGz(entries);
  const caps = { ...DEFAULT_SNAP_CAPS, maxEntries: 10, maxTotalBytes: 1024 * 1024 };
  await expect(scanTarGz(payload, caps)).rejects.toThrow();
  await expect(filterTarGz(payload, tmp('.out.tar.gz'), () => true, caps))
    .rejects.toThrow();
});

/* H2: decompressed bytes (incl. dropped entries) are capped in filter. */
test('H2 filter caps decompressed bytes of dropped entries', async () => {
  const payload = craftTarGz([
    { name: 'world/big.dat', data: Buffer.alloc(4 * 1024 * 1024) },
  ]);
  const caps = { ...DEFAULT_SNAP_CAPS, maxTotalBytes: 1024 * 1024 };
  await expect(filterTarGz(payload, tmp('.out.tar.gz'), () => false, caps))
    .rejects.toThrow();
});

/* H3: secret denylist covers key files and secrets/ segments. */
test('H3 secret path denylist expansion', () => {
  for (const path of [
    'config/id_ed25519', 'id_ecdsa', 'id_dsa', '.npmrc', 'plugins/x/.npmrc',
    '.pypirc', '.netrc', 'keystore.jks', 'cert.ppk', 'vault.kdbx',
    'auth.json', 'secrets/db.txt', 'plugins/x/secrets/config.yml',
    '.ssh/config', '.aws/credentials', 'app.keystore',
  ]) {
    expect(isSecretSnapPath(path)).toBe(true);
  }
  for (const path of [
    'world/level.dat', 'plugins/Essentials/config.yml', 'id_ed25519.pub',
    'server.properties', 'config/paper-world-defaults.yml',
  ]) {
    expect(isSecretSnapPath(path)).toBe(false);
  }
});

/* H3: known secret keys inside config content are redacted at export. */
test('H3 config content secrets are redacted by filterTarGz', async () => {
  const payload = craftTarGz([
    {
      name: 'server.properties',
      data: Buffer.from('motd=hello\nrcon.password=hunter2-secret\nlevel-name=world\n'),
    },
    {
      name: 'plugins/DiscordSRV/config.yml',
      data: Buffer.from('BotToken: "discord-token-value"\nChannel: general\n'),
    },
    {
      name: 'plugins/AuthMe/config.yml',
      data: Buffer.from('backend: MYSQL\nmySQLPassword: db-pass-value\nmySQLHost: localhost\n'),
    },
    { name: 'world/level.dat', data: Buffer.from('level-bytes') },
  ]);
  const out = tmp('.filtered.tar.gz');
  const result = await filterTarGz(payload, out, () => true, DEFAULT_SNAP_CAPS);
  const text = gunzipSync(readFileSync(out)).toString('utf8');
  expect(text).not.toContain('hunter2-secret');
  expect(text).not.toContain('discord-token-value');
  expect(text).not.toContain('db-pass-value');
  expect(text).toContain('motd=hello');
  expect(text).toContain('Channel: general');
  expect(text).toContain('mySQLHost: localhost');
  expect(text).toContain('level-bytes');
  expect(result.redactedFiles).toBe(3);
  /* Manifest entries must describe the redacted bytes actually written. */
  const scanned = await scanTarGz(out, DEFAULT_SNAP_CAPS);
  expect(scanned.entries).toEqual(result.entries.map(
    ({ mtimeMs: _m, ...e }) => expect.objectContaining(e)));
});

/* M3: artifact manifest consistency. */
test('M3 artifact duplicates and bad target/file/size are rejected', () => {
  const artifact = {
    source: 'modrinth', kind: 'plugin', projectId: 'abc123',
    projectSlug: 'x', projectName: 'X', versionId: 'v1', versionName: '1',
    fileName: 'X.jar', targetDir: 'plugins',
    sha256: sha256('jar'), sha512: null, sizeBytes: 100,
  };
  const base = manifestDraft({
    artifacts: [artifact] as SnapManifestDraft['artifacts'],
    payload: { codec: 'tar+gzip', entries: 0, totalBytes: 0 },
  });
  const raw = () => JSON.parse(JSON.stringify({
    ...base, payload: { ...base.payload, sizeBytes: 10, sha256: sha256('p') },
  }));
  expect(() => validateSnapManifest(raw(), DEFAULT_SNAP_CAPS)).not.toThrow();

  const dup = raw();
  dup.artifacts = [artifact, { ...artifact, versionId: 'v2' }];
  expect(() => validateSnapManifest(dup, DEFAULT_SNAP_CAPS)).toThrow();

  for (const patch of [
    { targetDir: 'world' }, { targetDir: 'plugins/sub' },
    { fileName: '..' }, { fileName: '.env' }, { fileName: 'X.zip' },
    { sizeBytes: 0 }, { sizeBytes: 512 * 1024 * 1024 },
  ]) {
    const bad = raw();
    bad.artifacts = [{ ...artifact, ...patch }];
    expect(() => validateSnapManifest(bad, DEFAULT_SNAP_CAPS)).toThrow();
  }
  const datapack = raw();
  datapack.artifacts = [{
    ...artifact, kind: 'datapack', fileName: 'pack.zip',
    targetDir: 'myworld/datapacks',
  }];
  expect(() => validateSnapManifest(datapack, DEFAULT_SNAP_CAPS)).not.toThrow();
});

/* M4: case/unicode collisions, drive/reserved/trailing-dot paths. */
test('M4 path collisions and unsafe segments are rejected', () => {
  expect(canonicalSnapPath('C:/world/a.dat')).toBeNull();
  expect(canonicalSnapPath('world/CON')).toBeNull();
  expect(canonicalSnapPath('world/nul.txt')).toBeNull();
  expect(canonicalSnapPath('world/a.dat ')).toBeNull();
  expect(canonicalSnapPath('world/a.')).toBeNull();
  expect(canonicalSnapPath('world/level.dat')).toBe('world/level.dat');

  const files = [fileEntry('world/A.dat', 'x'), fileEntry('world/a.dat', 'x')];
  const raw = JSON.parse(JSON.stringify(manifestDraft({
    files,
    payload: {
      codec: 'tar+gzip', entries: 2, totalBytes: 2,
      sizeBytes: 10, sha256: sha256('p'),
    } as SnapManifestDraft['payload'],
  })));
  expect(() => validateSnapManifest(raw, DEFAULT_SNAP_CAPS)).toThrow();
});

/* M4: payload mode must match manifest; exec bit refused. */
test('M4 mode mismatch and executable payload are rejected', async () => {
  const payload = craftTarGz([
    { name: 'world/runme', data: Buffer.from('elf-bytes'), mode: 0o777 },
  ]);
  const files = [fileEntry('world/runme', 'elf-bytes', 0o644)];
  const snap = await craftSnap(payload, manifestDraft({
    files, payload: { codec: 'tar+gzip', entries: 1, totalBytes: 9 },
  }));
  await expect(parseSnapFile(snap, DEFAULT_SNAP_CAPS)).rejects.toThrow();

  const execFiles = [fileEntry('world/runme', 'elf-bytes', 0o755)];
  const raw = JSON.parse(JSON.stringify(manifestDraft({
    files: execFiles,
    payload: {
      codec: 'tar+gzip', entries: 1, totalBytes: 9,
      sizeBytes: 10, sha256: sha256('p'),
    } as SnapManifestDraft['payload'],
  })));
  expect(() => validateSnapManifest(raw, DEFAULT_SNAP_CAPS)).toThrow();
});

/* M4: export filter strips exec bits so own exports stay importable. */
test('M4 filter strips executable bits from payload files', async () => {
  const payload = craftTarGz([
    { name: 'world/runme', data: Buffer.from('elf-bytes'), mode: 0o777 },
  ]);
  const out = tmp('.filtered.tar.gz');
  const result = await filterTarGz(payload, out, () => true, DEFAULT_SNAP_CAPS);
  expect(result.entries[0].mode & 0o111).toBe(0);
});

/* M5: variable values with shell meta / leading dash are rejected. */
test('M5 variable argument injection values are rejected', () => {
  const rawWith = (variables: Record<string, string>) => JSON.parse(
    JSON.stringify(manifestDraft({
      variables,
      payload: {
        codec: 'tar+gzip', entries: 0, totalBytes: 0,
        sizeBytes: 10, sha256: sha256('p'),
      } as SnapManifestDraft['payload'],
    })));
  expect(() => validateSnapManifest(
    rawWith({ MOTD: 'hello world' }), DEFAULT_SNAP_CAPS)).not.toThrow();
  for (const value of ['$(id)', 'a;b', '-Xmx8G', '--add-opens=java.base/x=ALL-UNNAMED', 'a|b', '`id`']) {
    expect(() => validateSnapManifest(
      rawWith({ JVM_ARGS: value }), DEFAULT_SNAP_CAPS)).toThrow();
  }
});

test('cleanup', () => {
  rmSync(dir, { recursive: true, force: true });
});
