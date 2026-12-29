import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  applyEgressShaping,
  createBackupArchiveWithin,
  egressNameHash,
  freshEgressState,
  parseNftJumpRules,
  readEgressStateFile,
  removeEgressShaping,
  restoreBackupArchiveWithin,
  shapingNeedsReapply,
  writeEgressStateFile,
  type EgressExec,
  type EgressShapingStatus,
} from './agent';

function mockExec(handler: (argv: string[]) => { code: number; stdout?: string; stderr?: string }) {
  const calls: string[][] = [];
  const exec: EgressExec = async (argv) => {
    calls.push(argv);
    const r = handler(argv);
    return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return { calls, exec };
}
const joined = (calls: string[][]) => calls.map((c) => c.join(' '));

describe('M3: crash-restart identity detection', () => {
  const applied: EgressShapingStatus = {
    applied: true, method: 'tc-htb', rateMbps: 1, reason: '',
    veth: 'vethold', ifb: 'mifbx', pid: 111, ip: '172.18.0.2', guard: true, updatedAt: 1,
  };
  test('same identity + rate: no re-apply', () => {
    expect(shapingNeedsReapply(applied, { pid: 111, ip: '172.18.0.2' }, 1)).toBe(false);
  });
  test('pid change (crash-restart, fresh veth) forces re-apply', () => {
    expect(shapingNeedsReapply(applied, { pid: 222, ip: '172.18.0.2' }, 1)).toBe(true);
  });
  test('ip change / rate change / legacy state without identity force re-apply', () => {
    expect(shapingNeedsReapply(applied, { pid: 111, ip: '172.18.0.9' }, 1)).toBe(true);
    expect(shapingNeedsReapply(applied, { pid: 111, ip: '172.18.0.2' }, 5)).toBe(true);
    const legacy = { ...applied, pid: undefined, ip: undefined };
    expect(shapingNeedsReapply(legacy, { pid: 111, ip: '172.18.0.2' }, 1)).toBe(true);
    expect(shapingNeedsReapply({ ...applied, applied: false }, { pid: 111, ip: '172.18.0.2' }, 1)).toBe(true);
  });
});

describe('M8: nft stale IP + method transitions', () => {
  const nftCap = { available: true, reason: 'nft-only', tc: false, nft: true };
  const tcCap = { available: true, reason: 'ok', tc: true, nft: true };

  test('stale-IP jump rule is deleted and replaced with current IP', async () => {
    const hash = egressNameHash('bot-1');
    const listing = [
      '\t\tip saddr 172.18.0.2 jump c_x comment "mica-egress:' + hash + '" # handle 17',
    ].join('\n');
    expect(parseNftJumpRules(listing, 'bot-1')).toEqual([{ handle: 17, address: '172.18.0.2', direction: 'saddr', target: 'c_x' }]);
    const { calls, exec } = mockExec((argv) => {
      if (argv.join(' ').startsWith('nft -a list')) return { code: 0, stdout: listing };
      if (argv[0] === 'nsenter') return { code: 0, stdout: '2: eth0@if7: <UP>' };
      if (argv.join(' ') === 'ip -o link show') return { code: 0, stdout: '7: vethnew@if2: <UP>' };
      return { code: 0 };
    });
    const status = await applyEgressShaping({
      name: 'bot-1', mbps: 1, pid: 222, ip: '172.18.0.9', capability: nftCap, exec,
    });
    expect(status.applied).toBe(true);
    expect(status.method).toBe('nft-limit');
    expect(status.ip).toBe('172.18.0.9');
    expect(status.pid).toBe(222);
    const lines = joined(calls);
    expect(lines).toContain('nft delete rule inet mica_egress forward handle 17');
    expect(lines.some((l) => l.includes('ip saddr 172.18.0.9 jump'))).toBe(true);
    // tc cleanup attempted too (previous method may have left redirect).
    expect(lines.some((l) => l.startsWith('tc qdisc del dev vethnew ingress'))).toBe(true);
  });

  test('current-IP jump rule is kept, not duplicated', async () => {
    const hash = egressNameHash('bot-1');
    // Round5: wanted jumps are forward saddr->c, input saddr->c and
    // forward daddr->r (RX); a complete current set is kept as-is.
    const forwardListing = [
      `ip saddr 172.18.0.9 jump c_${hash} comment "mica-egress:${hash}" # handle 21`,
      `ip daddr 172.18.0.9 jump r_${hash} comment "mica-egress:${hash}" # handle 22`,
    ].join('\n');
    const inputListing = `ip saddr 172.18.0.9 jump c_${hash} comment "mica-egress:${hash}" # handle 23`;
    const { calls, exec } = mockExec((argv) => {
      if (argv.join(' ').startsWith('nft -a list')) {
        return { code: 0, stdout: argv.includes('input') ? inputListing : forwardListing };
      }
      return { code: 0 };
    });
    const status = await applyEgressShaping({
      name: 'bot-1', mbps: 5, pid: 222, ip: '172.18.0.9', previousVeth: 'vethold',
      capability: nftCap, exec,
    });
    expect(status.applied).toBe(true);
    const lines = joined(calls);
    expect(lines.some((l) => l.includes('delete rule'))).toBe(false);
    expect(lines.some((l) => l.includes('add rule') && l.includes('jump'))).toBe(false);
  });

  test('nft -> tc transition removes the nft policer after tc is live', async () => {
    const hash = egressNameHash('bot-1');
    const listing = `ip saddr 172.18.0.2 jump c_x comment "mica-egress:${hash}" # handle 17`;
    const { calls, exec } = mockExec((argv) => {
      if (argv[0] === 'nsenter') return { code: 0, stdout: '2: eth0@if7: <UP>' };
      if (argv.join(' ') === 'ip -o link show') return { code: 0, stdout: '7: vethnew@if2: <UP>' };
      if (argv.join(' ').startsWith('nft -a list')) return { code: 0, stdout: listing };
      return { code: 0 };
    });
    const status = await applyEgressShaping({
      name: 'bot-1', mbps: 100, pid: 222, ip: '172.18.0.2', capability: tcCap, exec,
    });
    expect(status.method).toBe('tc-htb');
    const lines = joined(calls);
    const tcIdx = lines.findIndex((l) => l.includes('htb'));
    const nftDeleteIdx = lines.findIndex((l) => l.includes('nft delete rule'));
    expect(tcIdx).toBeGreaterThanOrEqual(0);
    expect(nftDeleteIdx).toBeGreaterThan(tcIdx); // no unshaped window
    expect(lines.some((l) => l.startsWith('nft flush chain'))).toBe(true);
  });

  test('tc -> nft fallback removes IFB redirect after nft is live', async () => {
    const { calls, exec } = mockExec((argv) => {
      if (argv[0] === 'nsenter') return { code: 0, stdout: '2: eth0@if7: <UP>' };
      if (argv.join(' ') === 'ip -o link show') return { code: 0, stdout: '7: vethnew@if2: <UP>' };
      if (argv[0] === 'tc' && argv[1] === 'qdisc' && argv[2] === 'replace') {
        return { code: 1, stderr: 'Operation not supported' };
      }
      if (argv.join(' ').startsWith('nft -a list')) return { code: 0, stdout: 'chain forward { }' };
      return { code: 0 };
    });
    const status = await applyEgressShaping({
      name: 'bot-1', mbps: 5, pid: 222, ip: '172.18.0.2', capability: tcCap, exec,
    });
    expect(status.method).toBe('nft-limit');
    const lines = joined(calls);
    expect(lines).toContain('tc qdisc del dev vethnew ingress');
    expect(lines.some((l) => l.startsWith('ip link del dev mifb'))).toBe(true);
  });

  test('remove attempts cleanup even when capability is unavailable', async () => {
    const { calls, exec } = mockExec(() => ({ code: 1, stderr: 'not found' }));
    const status = await removeEgressShaping({
      name: 'bot-1', veth: 'vethold',
      capability: { available: false, reason: 'disabled', tc: false, nft: false }, exec,
    });
    expect(status.applied).toBe(false);
    expect(status.reason).toBe('disabled');
    const lines = joined(calls);
    expect(lines.some((l) => l.startsWith('tc qdisc del'))).toBe(true);
    expect(lines.some((l) => l.startsWith('ip link del'))).toBe(true);
    expect(lines.some((l) => l.startsWith('nft'))).toBe(true);
  });
});

describe('L9/L6: state identity, archive depth + conflicts', () => {
  test('state file with mismatched embedded name is refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-bh5-'));
    const file = path.join(dir, 'bot-1.json');
    const state = freshEgressState({
      name: 'bot-2', mbps: 5, quotaGb: 50, cycleAnchorDay: 1, now: Date.now(),
    });
    writeEgressStateFile(file, state);
    expect(readEgressStateFile(file, 'bot-1')).toBeNull();
    expect(readEgressStateFile(file, 'bot-2')?.name).toBe('bot-2');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('archive walk refuses excessive directory depth', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-bh5-deep-'));
    let current = path.join(dir, 'world');
    fs.mkdirSync(current, { recursive: true });
    for (let i = 0; i < 70; i++) {
      current = path.join(current, 'd');
      fs.mkdirSync(current);
    }
    fs.writeFileSync(path.join(current, 'f.txt'), 'x');
    expect(() => createBackupArchiveWithin(dir, ['world'])).toThrow(/depth/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function tarEntry(name: string, type: '0' | '5', data = ''): Buffer {
    const buf = Buffer.alloc(512);
    buf.write(name, 0, 100, 'utf8');
    const octal = (offset: number, length: number, value: number) => {
      buf.write(value.toString(8).padStart(length - 1, '0'), offset, length - 1, 'ascii');
    };
    octal(100, 8, 0o644); octal(108, 8, 0); octal(116, 8, 0);
    octal(124, 12, Buffer.byteLength(data)); octal(136, 12, 0);
    buf.fill(0x20, 148, 156);
    buf.write(type, 156, 1, 'ascii');
    buf.write('ustar\0', 257, 6, 'ascii');
    buf.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const byte of buf) sum += byte;
    buf.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
    buf[154] = 0; buf[155] = 0x20;
    const body = Buffer.from(data);
    const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
    return Buffer.concat([buf, body, pad]);
  }

  test('restore rejects file/dir conflict archive before touching live files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-bh5-conflict-'));
    fs.mkdirSync(path.join(dir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'world', 'keep.txt'), 'keep-me');
    const tar = Buffer.concat([
      tarEntry('world/a', '0', 'file-data'),
      tarEntry('world/a/b', '0', 'under-a-file'),
      Buffer.alloc(1024),
    ]);
    await expect(restoreBackupArchiveWithin(dir, gzipSync(tar), ['world']))
      .rejects.toThrow(/under a file|both file and directory/);
    // Live data untouched (pass-1 validation).
    expect(fs.readFileSync(path.join(dir, 'world', 'keep.txt'), 'utf8')).toBe('keep-me');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
