import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  installerEnv,
  normalizeCreateInput,
  restoreBackupArchiveWithin,
  writeFileWithin,
} from './agent';
import { normalizeWakeConfigWithReport } from './wake-proxy';
import { Ipam, nftRules, teardownNetwork } from './youki-network';

const paperEgg = JSON.parse(
  fs.readFileSync(path.join(import.meta.dir, '..', 'eggs', 'minecraft-paper.mica.json'), 'utf8'),
);

function tarEntry(name: string, body: string, typeflag = '0'): Buffer {
  const data = Buffer.from(body);
  const head = Buffer.alloc(512);
  head.write(name, 0, 100);
  head.write('0000644\0', 100, 8);
  head.write('0000000\0', 108, 8);
  head.write('0000000\0', 116, 8);
  head.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12);
  head.write('00000000000\0', 136, 12);
  head.write('        ', 148, 8);
  head.write(typeflag, 156, 1);
  head.write('ustar\0', 257, 6);
  let sum = 0;
  for (const byte of head) sum += byte;
  head.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return Buffer.concat([head, padded]);
}

function archiveOf(entries: Buffer[]): Uint8Array {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

describe('bughunt19 agent/deploy', () => {
  test('reserved host ports are refused at the agent', () => {
    for (const hostPort of [22, 443, 2375, 9710]) {
      expect(() => normalizeCreateInput({
        egg: paperEgg, name: 'smp',
        resources: { cpu: 100, ramMb: 1024, diskMb: 1024 },
        ports: [{ containerPort: 25565, hostPort }],
      })).toThrow(/reserved/);
    }
  });

  test('installer env filter drops widened secret keys', () => {
    const env = installerEnv({
      APIKEY: 'x', DATABASE_URL: 'postgres://u:p@h/db', WEBHOOK_URL: 'x',
      SESSION_ID: 'x', JWT_SECRET: 'x', DSN: 'x', SERVER_PORT: '25565',
    });
    expect(Object.keys(env)).toEqual(['SERVER_PORT']);
  });

  test('writeFileWithin preserves mode of the replaced file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-bh19-'));
    try {
      const target = path.join(root, 'run.sh');
      fs.writeFileSync(target, 'old', { mode: 0o750 });
      fs.chmodSync(target, 0o750);
      writeFileWithin(root, 'run.sh', new TextEncoder().encode('new'));
      expect(fs.statSync(target).mode & 0o777).toBe(0o750);
      expect(fs.readFileSync(target, 'utf8')).toBe('new');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('empty restore archive is refused and live data survives', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-bh19-'));
    try {
      fs.mkdirSync(path.join(root, 'world'));
      fs.writeFileSync(path.join(root, 'world', 'level.dat'), 'live');
      await expect(restoreBackupArchiveWithin(
        root, archiveOf([]), ['world'], {})).rejects.toThrow(/empty/);
      expect(fs.readFileSync(path.join(root, 'world', 'level.dat'), 'utf8')).toBe('live');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('restore path missing from archive is refused, clearPaths exempt', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-bh19-'));
    try {
      fs.mkdirSync(path.join(root, 'world'));
      fs.writeFileSync(path.join(root, 'world', 'level.dat'), 'live');
      fs.mkdirSync(path.join(root, 'world_nether'));
      fs.writeFileSync(path.join(root, 'world_nether', 'data.dat'), 'imported');
      const archive = archiveOf([tarEntry('world/level.dat', 'before')]);
      /* Coverage guard still bites for a plain restore path. */
      await expect(restoreBackupArchiveWithin(
        root, archive, ['world', 'world_nether'], {}))
        .rejects.toThrow(/does not contain path: world_nether/);
      expect(fs.readFileSync(path.join(root, 'world', 'level.dat'), 'utf8')).toBe('live');
      expect(fs.existsSync(path.join(root, 'world_nether', 'data.dat'))).toBe(true);
      /* Rollback shape: absent-before path as clearPaths is removed,
         covered path is restored. */
      await restoreBackupArchiveWithin(
        root, archive, ['world'], { clearPaths: ['world_nether'] });
      expect(fs.readFileSync(path.join(root, 'world', 'level.dat'), 'utf8')).toBe('before');
      expect(fs.existsSync(path.join(root, 'world_nether'))).toBe(false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('reverse-order file/dir conflict is refused before clearing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-bh19-'));
    try {
      fs.mkdirSync(path.join(root, 'world'));
      fs.writeFileSync(path.join(root, 'world', 'level.dat'), 'live');
      const archive = archiveOf([
        tarEntry('world/a/b', 'x'),
        tarEntry('world/a', 'y'),
      ]);
      await expect(restoreBackupArchiveWithin(
        root, archive, ['world'], {})).rejects.toThrow(/entries under it/);
      expect(fs.readFileSync(path.join(root, 'world', 'level.dat'), 'utf8')).toBe('live');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('wake config refuses reserved backend/listen ports', () => {
    const { config, rejected } = normalizeWakeConfigWithReport({
      version: 1, nodeId: 'node-1',
      panelCallbackUrl: 'https://panel.example/cb',
      listenPort: 25565,
      services: [{
        serviceId: 'svc-1', hostname: 'play.example.com',
        backendHost: '127.0.0.1', backendPort: 9710, state: 'awake',
      }],
    });
    expect(config.services).toEqual([]);
    expect(rejected[0]?.reason).toMatch(/backendPort/);
  });

  test('youki nft rules deny private egress and host input', () => {
    const rules = nftRules({
      name: 'srv', index: 1, bridge: 'mica0', containerIp: '172.31.0.2',
      gateway: '172.31.0.1', vethHost: 'mv-srv-1', vethPeer: 'mv-srv-1p',
      netns: '/run/netns/mica-srv', ports: [], egressMbps: 0,
    } as never, 'eth0');
    expect(rules.some((r) => r.includes('egress-deny-private'))).toBe(true);
    expect(rules.some((r) => r.includes('input') && r.includes('input-deny'))).toBe(true);
  });

  test('teardown only deletes exact-tag rules (srv vs srv-2)', async () => {
    const deleted: string[] = [];
    const listing = [
      'ip saddr 172.31.0.2 drop comment "mica-srv-egress" # handle 11',
      'ip saddr 172.31.0.3 drop comment "mica-srv-2-egress" # handle 12',
    ].join('\n');
    await teardownNetwork({ name: 'srv', vethHost: 'mv-srv-1' } as never, async (argv) => {
      if (argv.includes('list')) return { code: 0, stdout: listing, stderr: '' };
      deleted.push(argv.join(' '));
      return { code: 0, stdout: '', stderr: '' };
    });
    expect(deleted.some((d) => d.includes('handle 11'))).toBe(true);
    expect(deleted.some((d) => d.includes('handle 12'))).toBe(false);
  });

  test('corrupt IPAM file fails closed instead of re-issuing IPs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-bh19-'));
    try {
      const file = path.join(root, 'ipam.json');
      fs.writeFileSync(file, '{corrupt');
      expect(() => new Ipam(file).allocate('srv')).toThrow();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
