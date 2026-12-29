import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  accumulateEgress, allocateYoukiHostPorts, assertYoukiNetworkAllowed,
  directoryUsageDetailed, diskInodeLimit, diskQuotaEnforcedFor,
  diskQuotaVerdict, egressResetMinimumBytes, freshEgressState,
  isBlockedAgentEnvKey, isReservedHostPort, normalizeCreateInput,
  runDiskQuotaSweep, startupHeredocPlaceholder, substituteStartup,
} from './agent';
import {
  applyNetwork, ipCommands, nftBridgeRules, planNetwork,
  type ExecFn,
} from './youki-network';
import { buildOciConfig, defaultSeccompProfile } from './youki-backend';

const egg = {
  schema: 'mica-egg/1', id: 'test', startup: 'run {{SERVER_NAME}}',
  dockerImages: { main: 'alpine:3.19' },
  variables: [{ envVariable: 'SERVER_NAME', defaultValue: 'smp', rules: 'nullable|string' }],
};

describe('F1 disk quota sampler', () => {
  test('detailed usage counts bytes + entries, truncation flagged', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-disk-'));
    fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(4096));
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'b.bin'), Buffer.alloc(4096));
    const usage = directoryUsageDetailed(dir);
    expect(usage.entries).toBe(3);
    expect(usage.bytes).toBeGreaterThanOrEqual(8192);
    expect(usage.truncated).toBe(false);
    expect(directoryUsageDetailed(dir, 1).truncated).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('verdict: bytes, inodes, no-quota; inode limit derived + capped', () => {
    expect(diskQuotaVerdict({ bytes: 2 * 1024 * 1024, entries: 3, truncated: false }, 1).reason).toBe('bytes');
    expect(diskQuotaVerdict({ bytes: 10, entries: 999_999, truncated: false }, 1024).reason).toBe('inodes');
    expect(diskQuotaVerdict({ bytes: 10, entries: 3, truncated: true }, 1024).overQuota).toBe(true);
    expect(diskQuotaVerdict({ bytes: 10, entries: 3, truncated: false }, 0).overQuota).toBe(false);
    expect(diskInodeLimit(100)).toBe(20_000);
    expect(diskInodeLimit(1024)).toBe(65_536);
    expect(diskInodeLimit(1024 * 1024)).toBe(250_000);
    // Honest flag: enforced only when the sampler actually runs.
    expect(diskQuotaEnforcedFor(1024, 60_000)).toBe(true);
    expect(diskQuotaEnforcedFor(1024, 0)).toBe(false);
    expect(diskQuotaEnforcedFor(0, 60_000)).toBe(false);
  });

  test('sweep stops running over-quota servers, only samples stopped ones', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-disk-'));
    fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(2 * 1024 * 1024));
    const stopped: string[] = [];
    const samples = await runDiskQuotaSweep([
      { name: 'over-running', dir, diskMb: 1, running: true },
      { name: 'over-stopped', dir, diskMb: 1, running: false },
      { name: 'no-quota', dir, diskMb: 0, running: true },
    ], async (entry) => { stopped.push(entry.name); });
    expect(stopped).toEqual(['over-running']);
    expect(samples).toHaveLength(2);
    expect(samples[0].overQuota).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('F3 youki isolation', () => {
  const plan = planNetwork('smp-1', 7, [
    { containerPort: 25565, hostPort: 25599, protocol: 'tcp' },
  ]);

  test('veth is an isolated bridge port before it goes up', () => {
    const flat = ipCommands(plan).map((a) => a.join(' '));
    const isolated = flat.indexOf(`ip link set dev ${plan.vethHost} isolated on`);
    const up = flat.indexOf(`ip link set ${plan.vethHost} up`);
    expect(isolated).toBeGreaterThan(-1);
    expect(isolated).toBeLessThan(up);
    expect(nftBridgeRules(plan)[0]).toContain('bridge mica_bridge forward');
    expect(nftBridgeRules(plan)[0]).toContain('drop comment "mica-smp-1-bridge-isolation"');
  });

  test('applyNetwork verifies isolation and fails closed with teardown', async () => {
    const calls: string[] = [];
    const exec: ExecFn = async (argv) => {
      const line = argv.join(' ');
      calls.push(line);
      if (line.startsWith('nft -a list table bridge')) {
        return { code: 0, stdout: 'drop comment "mica-smp-1-bridge-isolation" # handle 3', stderr: '' };
      }
      if (line.startsWith('nft -a list table inet')) {
        return { code: 0, stdout: 'drop comment "mica-smp-1-isolation" # handle 4', stderr: '' };
      }
      if (line.startsWith('ip -d link show')) {
        return { code: 0, stdout: `${plan.vethHost}: <BROADCAST> isolated on`, stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    await applyNetwork(plan, 'eth0', exec);
    expect(calls.some((c) => c.includes('add table bridge mica_bridge'))).toBe(true);
    expect(calls.some((c) => c.includes('isolated on'))).toBe(true);

    // Verification failure (no bridge isolation) tears the veth down.
    const failCalls: string[] = [];
    const failExec: ExecFn = async (argv) => {
      const line = argv.join(' ');
      failCalls.push(line);
      if (line.startsWith('nft -a list')) return { code: 1, stdout: '', stderr: 'no table' };
      return { code: 0, stdout: '', stderr: '' };
    };
    await expect(applyNetwork(plan, 'eth0', failExec)).rejects.toThrow(/isolation verification/);
    expect(failCalls).toContain(`ip link set dev ${plan.vethHost} down`);
    expect(failCalls).toContain(`ip link del ${plan.vethHost}`);
  });

  test('seccomp denylist profile is in the OCI bundle', () => {
    const profile = defaultSeccompProfile('x64') as any;
    expect(profile.defaultAction).toBe('SCMP_ACT_ALLOW');
    expect(profile.architectures).toEqual(['SCMP_ARCH_X86_64']);
    expect(profile.syscalls[0].names).toContain('mount');
    expect(profile.syscalls[0].names).toContain('ptrace');
    expect(profile.syscalls[0].names).toContain('bpf');
    const cfg = buildOciConfig({
      name: 'smp-1', rootfs: '/opt/rootfs', serverDir: '/data/smp-1',
      mountPoint: '/home/container', cwd: '/home/container',
      args: ['/bin/sh'], env: {}, hostname: 'mica-smp-1',
    }) as any;
    expect(cfg.linux.seccomp.defaultAction).toBe('SCMP_ACT_ALLOW');
  });

  test('host-network refused on sold-services nodes', () => {
    expect(() => assertYoukiNetworkAllowed('host', true)).toThrow(/host-network/);
    expect(() => assertYoukiNetworkAllowed('isolated', true)).not.toThrow();
    expect(() => assertYoukiNetworkAllowed('host', false)).not.toThrow();
  });
});

describe('F6 egress counter reset minimum charge', () => {
  const t0 = Date.UTC(2026, 11, 10);

  test('unexplained reset charges at least elapsed x shaped rate', () => {
    let state = freshEgressState({ name: 'bot-1', mbps: 5, quotaGb: 50, cycleAnchorDay: 1, now: t0 });
    state = accumulateEgress(state, { txBytes: 1000, rxBytes: 0 }, t0).state;
    const r = accumulateEgress(state, { txBytes: 10, rxBytes: 0 }, t0 + 60_000);
    expect(r.counterReset).toBe(true);
    expect(r.txDelta).toBe(egressResetMinimumBytes(5, t0, t0 + 60_000));
    expect(r.txDelta).toBe(37_500_000);
    expect(r.state.counterResets).toBe(1);
    // Elapsed cap: a day-long outage charges at most 5 minutes.
    expect(egressResetMinimumBytes(5, t0, t0 + 86_400_000))
      .toBe(egressResetMinimumBytes(5, t0, t0 + 300_000));
  });

  test('explained reset (sampled on clean stop) charges only the new counter', () => {
    let state = freshEgressState({ name: 'bot-1', mbps: 5, quotaGb: 50, cycleAnchorDay: 1, now: t0 });
    state = accumulateEgress(state, { txBytes: 1000, rxBytes: 0 }, t0).state;
    state = { ...state, resetExpected: true };
    const r = accumulateEgress(state, { txBytes: 10, rxBytes: 0 }, t0 + 60_000);
    expect(r.txDelta).toBe(10);
    expect(r.state.counterResets ?? 0).toBe(0);
    expect(r.state.resetExpected).toBe(false);
  });
});

describe('F7 env + hostPort denylists', () => {
  test('loader/interpreter env keys blocked', () => {
    for (const key of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'NODE_OPTIONS',
      'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS',
      'PYTHONSTARTUP', 'BASH_ENV', 'DYLD_INSERT_LIBRARIES']) {
      expect(isBlockedAgentEnvKey(key)).toBe(true);
    }
    expect(isBlockedAgentEnvKey('SERVER_NAME')).toBe(false);
    const base = {
      name: 'smp-1', egg, resources: { cpu: 100, ramMb: 1024, diskMb: 1024 },
      ports: [{ containerPort: 25565, protocol: 'tcp' }],
    };
    expect(() => normalizeCreateInput({ ...base, env: { LD_PRELOAD: '/tmp/x.so' } }))
      .toThrow(/not allowed/);
    expect(() => normalizeCreateInput({ ...base, env: { NODE_OPTIONS: '--require /tmp/x' } }))
      .toThrow(/not allowed/);
    expect(() => normalizeCreateInput({
      ...base,
      egg: { ...egg, variables: [{ envVariable: 'JAVA_TOOL_OPTIONS', defaultValue: '-javaagent:/tmp/x', rules: '' }] },
    })).toThrow(/not allowed/);
  });

  test('reserved host ports refused (agent, docker, db, privileged)', () => {
    for (const port of [22, 2375, 3306, 5432, 6379, 9710]) {
      expect(isReservedHostPort(port, 9710)).toBe(true);
    }
    expect(isReservedHostPort(25565, 9710)).toBe(false);
    expect(isReservedHostPort(9999, 9999)).toBe(true); // configured agent port
    const base = {
      name: 'smp-1', egg, resources: { cpu: 100, ramMb: 1024, diskMb: 1024 },
    };
    expect(() => normalizeCreateInput({
      ...base, ports: [{ containerPort: 25565, hostPort: 9710, protocol: 'tcp' }],
    })).toThrow(/reserved/);
    // youki host-network: container port is the host port.
    expect(() => allocateYoukiHostPorts(
      [{ containerPort: 9710, protocol: 'tcp' }],
      { isolated: false, taken: new Set() },
    )).toThrow(/reserved/);
    expect(() => allocateYoukiHostPorts(
      [{ containerPort: 25565, hostPort: 3306, protocol: 'tcp' }],
      { isolated: true, taken: new Set() },
    )).toThrow(/reserved/);
  });
});

describe('F8 heredoc placeholder rejection (agent copy)', () => {
  test('placeholder in heredoc body rejected, plain startup fine', () => {
    expect(startupHeredocPlaceholder('cat <<EOF\n{{SERVER_NAME}}\nEOF')).toBe(true);
    expect(startupHeredocPlaceholder('run {{SERVER_NAME}}')).toBe(false);
    expect(() => substituteStartup('cat <<EOF\n{{SERVER_NAME}}\nEOF', { SERVER_NAME: 'x' }))
      .toThrow(/heredoc/);
    expect(substituteStartup('run {{SERVER_NAME}}', { SERVER_NAME: 'smp' })).toBe('run smp');
  });
});
