import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  accumulateEgress,
  applyEgressShaping,
  buildNftApplyCommands,
  buildNftRemoveCommands,
  buildTcApplyCommands,
  buildTcRemoveCommands,
  detectEgressCapability,
  egressPeriodFor,
  freshEgressState,
  hasCapNetAdmin,
  ifbNameFor,
  normalizeLimits,
  parseEth0IfLink,
  parseHostIfaceByIndex,
  parseNftJumpHandle,
  readEgressStateFile,
  removeEgressShaping,
  validateEgressMbps,
  writeEgressStateFile,
  type EgressExec,
} from './agent';

const CAP_NET_ADMIN_HEX = (1n << 12n).toString(16);

function mockExec(handler: (argv: string[]) => { code: number; stdout?: string; stderr?: string }) {
  const calls: string[][] = [];
  const exec: EgressExec = async (argv) => {
    calls.push(argv);
    const r = handler(argv);
    return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return { calls, exec };
}

describe('egress command building + validation', () => {
  test('tc HTB via IFB: ingress redirect, class rate/ceil, fq_codel', () => {
    const cmds = buildTcApplyCommands({ veth: 'vethabc123', ifb: ifbNameFor('bot-1'), mbps: 5 });
    expect(cmds[0]).toEqual(['ip', 'link', 'add', 'dev', ifbNameFor('bot-1'), 'type', 'ifb']);
    expect(cmds).toContainEqual(['tc', 'qdisc', 'replace', 'dev', 'vethabc123', 'handle', 'ffff:', 'ingress']);
    const cls = cmds.find((c) => c[1] === 'class')!;
    expect(cls).toContain('5mbit');
    expect(cls.join(' ')).toContain('rate 5mbit ceil 5mbit');
    expect(cmds[cmds.length - 1]).toContain('fq_codel');
    // No shell metacharacters can appear: every token is a plain word.
    for (const cmd of cmds) for (const tok of cmd) expect(tok).not.toMatch(/[;&|`$()<>]/);
  });

  test('injection-shaped iface/rate/name are refused before any command', () => {
    expect(() => buildTcApplyCommands({ veth: 'eth0; rm -rf /', ifb: 'mifb12345678', mbps: 5 })).toThrow();
    expect(() => buildTcApplyCommands({ veth: 'veth1', ifb: '$(reboot)', mbps: 5 })).toThrow();
    expect(() => buildTcApplyCommands({ veth: 'veth1', ifb: 'mifb12345678', mbps: 0 })).toThrow();
    expect(() => buildTcApplyCommands({ veth: 'veth1', ifb: 'mifb12345678', mbps: 5.5 })).toThrow();
    expect(() => buildNftApplyCommands({ name: 'bot-1', ip: '10.0.0.1; drop', mbps: 5 })).toThrow();
    expect(() => buildNftApplyCommands({ name: '../evil', ip: '10.0.0.2', mbps: 5 })).toThrow();
    expect(() => validateEgressMbps('5;id')).toThrow();
    expect(() => validateEgressMbps(1001)).toThrow();
    expect(validateEgressMbps(1)).toBe(1);
  });

  test('nft policer: per-container chain, bytes/second limit, tagged jump', () => {
    const cmds = buildNftApplyCommands({ name: 'bot-1', ip: '172.18.0.2', mbps: 10 });
    const limit = cmds.find((c) => c.includes('limit'))!;
    expect(limit.join(' ')).toContain('limit rate over 1250000 bytes/second');
    expect(limit[limit.length - 1]).toBe('drop');
    const jump = cmds[cmds.length - 1];
    expect(jump).toContain('172.18.0.2');
    expect(jump.join(' ')).toMatch(/comment "mica-egress:[0-9a-f]{11}"/);
    const remove = buildNftRemoveCommands({ name: 'bot-1', jumpHandle: 42 });
    expect(remove[0]).toEqual(['nft', 'delete', 'rule', 'inet', 'mica_egress', 'forward', 'handle', '42']);
    expect(() => buildNftRemoveCommands({ name: 'bot-1', jumpHandle: -1 })).toThrow();
  });

  test('tc remove tolerates missing veth (container already gone)', () => {
    expect(buildTcRemoveCommands({ veth: null, ifb: 'mifb12345678' }))
      .toEqual([['ip', 'link', 'del', 'dev', 'mifb12345678']]);
  });

  test('veth discovery parsers', () => {
    expect(parseEth0IfLink('2: eth0@if7: <BROADCAST,MULTICAST,UP> mtu 1500')).toBe(7);
    expect(parseEth0IfLink('garbage')).toBeNull();
    const links = '1: lo: <LOOPBACK>\n7: vethabc123@if2: <BROADCAST>\n8: docker0: <BROADCAST>';
    expect(parseHostIfaceByIndex(links, 7)).toBe('vethabc123');
    expect(parseHostIfaceByIndex(links, 99)).toBeNull();
    expect(parseHostIfaceByIndex(links, 0)).toBeNull();
  });

  test('nft jump handle lookup by comment tag', () => {
    const listing = [
      'table inet mica_egress {',
      '\tchain forward {',
      '\t\tip saddr 172.18.0.2 jump c_deadbeef comment "mica-egress:deadbeef" # handle 17',
      '\t}',
      '}',
    ].join('\n');
    // Hash is name-derived; a different name must not match.
    expect(parseNftJumpHandle(listing, 'other-bot')).toBeNull();
  });
});

describe('egress capability detection', () => {
  test('flag off is a recorded no-op, no exec at all', async () => {
    const { calls, exec } = mockExec(() => ({ code: 0 }));
    const cap = await detectEgressCapability({ enabled: false, exec, capEffHex: CAP_NET_ADMIN_HEX });
    expect(cap).toEqual({ available: false, reason: 'disabled', tc: false, nft: false });
    expect(calls.length).toBe(0);
  });

  test('missing CAP_NET_ADMIN blocks even with tools present', async () => {
    const { exec } = mockExec(() => ({ code: 0 }));
    const cap = await detectEgressCapability({ enabled: true, exec, capEffHex: '0' });
    expect(cap.available).toBe(false);
    expect(cap.reason).toBe('no-cap-net-admin');
    expect(hasCapNetAdmin(CAP_NET_ADMIN_HEX)).toBe(true);
    expect(hasCapNetAdmin('')).toBe(false);
    expect(hasCapNetAdmin('zz')).toBe(false);
  });

  test('tc path preferred; nft-only fallback; missing tools recorded', async () => {
    const all = mockExec(() => ({ code: 0 }));
    expect(await detectEgressCapability({ enabled: true, exec: all.exec, capEffHex: CAP_NET_ADMIN_HEX }))
      .toEqual({ available: true, reason: 'ok', tc: true, nft: true });

    const nftOnly = mockExec((argv) => ({ code: argv[0] === 'nft' ? 0 : 1 }));
    expect(await detectEgressCapability({ enabled: true, exec: nftOnly.exec, capEffHex: CAP_NET_ADMIN_HEX }))
      .toEqual({ available: true, reason: 'nft-only', tc: false, nft: true });

    const none = mockExec(() => ({ code: 127, stderr: 'not found' }));
    const cap = await detectEgressCapability({ enabled: true, exec: none.exec, capEffHex: CAP_NET_ADMIN_HEX });
    expect(cap.available).toBe(false);
    expect(cap.reason).toBe('missing-tc');
  });
});

describe('apply/remove shaping with mocked exec', () => {
  const tcCap = { available: true, reason: 'ok', tc: true, nft: true };

  test('apply discovers veth via nsenter and runs tc sequence', async () => {
    const { calls, exec } = mockExec((argv) => {
      if (argv[0] === 'nsenter') return { code: 0, stdout: '2: eth0@if7: <UP> mtu 1500' };
      if (argv.join(' ') === 'ip -o link show') return { code: 0, stdout: '7: vethxyz@if2: <UP>' };
      return { code: 0 };
    });
    const status = await applyEgressShaping({
      name: 'bot-1', mbps: 5, pid: 4242, ip: '172.18.0.2', capability: tcCap, exec, now: 1000,
    });
    expect(status.applied).toBe(true);
    expect(status.method).toBe('tc-htb');
    expect(status.veth).toBe('vethxyz');
    expect(calls[0]).toEqual(['nsenter', '-t', '4242', '-n', 'ip', '-o', 'link', 'show', 'dev', 'eth0']);
    expect(calls.some((c) => c[0] === 'tc' && c.includes('htb'))).toBe(true);
  });

  test('tc failure falls back to nft policer', async () => {
    const { exec } = mockExec((argv) => {
      if (argv[0] === 'nsenter') return { code: 0, stdout: '2: eth0@if7: <UP>' };
      if (argv.join(' ') === 'ip -o link show') return { code: 0, stdout: '7: vethxyz@if2: <UP>' };
      if (argv[0] === 'tc') return { code: 1, stderr: 'RTNETLINK answers: Operation not supported' };
      if (argv.join(' ').startsWith('nft -a list')) return { code: 0, stdout: 'chain forward { }' };
      return { code: 0 };
    });
    const status = await applyEgressShaping({
      name: 'bot-1', mbps: 5, pid: 4242, ip: '172.18.0.2', capability: tcCap, exec,
    });
    expect(status.applied).toBe(true);
    expect(status.method).toBe('nft-limit');
  });

  test('unavailable capability is a no-op with recorded reason, zero exec', async () => {
    const { calls, exec } = mockExec(() => ({ code: 0 }));
    const status = await applyEgressShaping({
      name: 'bot-1', mbps: 5, pid: 1, ip: '10.0.0.2',
      capability: { available: false, reason: 'disabled', tc: false, nft: false }, exec,
    });
    expect(status.applied).toBe(false);
    expect(status.reason).toBe('disabled');
    expect(calls.length).toBe(0);
  });

  test('missing pid / veth recorded, never throws', async () => {
    const { exec } = mockExec(() => ({ code: 1, stderr: 'nope' }));
    const noPid = await applyEgressShaping({
      name: 'bot-1', mbps: 5, pid: null, ip: null,
      capability: { available: true, reason: 'ok', tc: true, nft: false }, exec,
    });
    expect(noPid).toMatchObject({ applied: false, reason: 'no-container-pid' });
    const noVeth = await applyEgressShaping({
      name: 'bot-1', mbps: 5, pid: 99, ip: null,
      capability: { available: true, reason: 'ok', tc: true, nft: false }, exec,
    });
    expect(noVeth).toMatchObject({ applied: false, reason: 'veth-not-found' });
  });

  test('remove deletes ingress qdisc + ifb + nft chain, tolerating missing', async () => {
    const { calls, exec } = mockExec((argv) => {
      if (argv.join(' ').startsWith('nft -a list')) return { code: 1, stderr: 'no chain' };
      return { code: 1, stderr: 'Cannot find device' };
    });
    const status = await removeEgressShaping({
      name: 'bot-1', veth: 'vethxyz', capability: tcCap, exec,
    });
    expect(status.applied).toBe(false);
    expect(status.reason).toBe('removed');
    expect(calls.some((c) => c.join(' ') === 'tc qdisc del dev vethxyz ingress')).toBe(true);
    expect(calls.some((c) => c[0] === 'ip' && c.includes('del'))).toBe(true);
  });
});

describe('monthly accounting', () => {
  const t0 = Date.UTC(2026, 11, 10, 0, 0, 0); // 2026-12-10 07:00 VN

  test('period anchored to service cycle day (VN time)', () => {
    const p = egressPeriodFor(t0, 15);
    expect(p.key).toBe('2026-11-15');
    expect(p.start).toBe(Date.UTC(2026, 10, 15) - 7 * 3_600_000);
    expect(p.end).toBe(Date.UTC(2026, 11, 15) - 7 * 3_600_000);
    expect(egressPeriodFor(Date.UTC(2026, 11, 15, 0, 0, 0), 15).key).toBe('2026-12-15');
    // Anchor clamped to 28; year rollover.
    expect(egressPeriodFor(Date.UTC(2027, 0, 5), 31).key).toBe('2026-12-28');
    expect(egressPeriodFor(t0, 1).key).toBe('2026-12-01');
  });

  test('accumulates deltas, counter reset counts from zero', () => {
    let state = freshEgressState({ name: 'bot-1', mbps: 5, quotaGb: 50, cycleAnchorDay: 1, now: t0 });
    let r = accumulateEgress(state, { txBytes: 1000, rxBytes: 500 }, t0);
    expect(r.txDelta).toBe(0); // first sample is the baseline
    state = r.state;
    r = accumulateEgress(state, { txBytes: 3000, rxBytes: 900 }, t0 + 60_000);
    expect(r.txDelta).toBe(2000);
    expect(r.state.txBytesPeriod).toBe(2000);
    // F6: unexplained counter reset (recreate/crash without a clean
    // sample-on-exit) charges at least elapsed x shaped rate
    // (60s x 5Mbps), never just the new counter — restart-cycling
    // must not be a quota dodge.
    r = accumulateEgress(r.state, { txBytes: 700, rxBytes: 100 }, t0 + 120_000);
    expect(r.counterReset).toBe(true);
    expect(r.txDelta).toBe(37_500_000);
    expect(r.state.txBytesPeriod).toBe(2000 + 37_500_000);
    expect(r.state.counterResets).toBe(1);
  });

  test('period rollover resets totals and clears throttle', () => {
    let state = freshEgressState({ name: 'bot-1', mbps: 5, quotaGb: 50, cycleAnchorDay: 15, now: t0 });
    state = accumulateEgress(state, { txBytes: 0, rxBytes: 0 }, t0).state;
    state = { ...accumulateEgress(state, { txBytes: 60 * 1024 ** 3, rxBytes: 0 }, t0 + 1000).state, throttledMbps: 1 };
    expect(state.txBytesPeriod).toBe(60 * 1024 ** 3);
    const next = Date.UTC(2026, 11, 20); // past the 15th anchor
    const r = accumulateEgress(state, { txBytes: 60 * 1024 ** 3 + 1234, rxBytes: 0 }, next);
    expect(r.periodRolled).toBe(true);
    expect(r.state.txBytesPeriod).toBe(0); // L9: pre-rollover delta not attributed to new period
    expect(r.state.throttledMbps).toBeNull();
    expect(r.state.periodKey).toBe('2026-12-15');
  });

  test('bogus counter jump is capped; totals saturate, never wrap', () => {
    let state = freshEgressState({ name: 'bot-1', mbps: 5, quotaGb: 50, cycleAnchorDay: 1, now: t0 });
    state = accumulateEgress(state, { txBytes: 0, rxBytes: 0 }, t0).state;
    const r = accumulateEgress(state, { txBytes: Number.MAX_SAFE_INTEGER, rxBytes: 0 }, t0 + 1000);
    expect(r.txDelta).toBeLessThanOrEqual(1024 ** 4);
    const huge = { ...r.state, txBytesPeriod: Number.MAX_SAFE_INTEGER - 10, lastTxCounter: 0 };
    const r2 = accumulateEgress(huge, { txBytes: Number.MAX_SAFE_INTEGER, rxBytes: 0 }, t0 + 2000);
    expect(r2.state.txBytesPeriod).toBe(Number.MAX_SAFE_INTEGER);
  });

  test('state file round-trips atomically; torn file reads as missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-egress-'));
    const file = path.join(dir, 'bot-1.json');
    const state = freshEgressState({ name: 'bot-1', mbps: 10, quotaGb: 100, cycleAnchorDay: 15, now: t0 });
    writeEgressStateFile(file, { ...state, txBytesPeriod: 12345, throttledMbps: 1 });
    const back = readEgressStateFile(file)!;
    expect(back.txBytesPeriod).toBe(12345);
    expect(back.throttledMbps).toBe(1);
    expect(back.cycleAnchorDay).toBe(15);
    fs.writeFileSync(file, '{"name":');
    expect(readEgressStateFile(file)).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('limits carry cycle anchor, validated 1..28', () => {
    const base = { user: '10001:10001', pidsLimit: 64, egressMbps: 5, egressQuotaGbPerMonth: 50 };
    expect(normalizeLimits({ ...base, egressCycleAnchorDay: 15 })!.egressCycleAnchorDay).toBe(15);
    expect(normalizeLimits(base)!.egressCycleAnchorDay).toBe(1);
    expect(() => normalizeLimits({ ...base, egressCycleAnchorDay: 29 })).toThrow();
    expect(() => normalizeLimits({ ...base, egressCycleAnchorDay: 0 })).toThrow();
  });
});
