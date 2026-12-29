import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import * as agent from './agent';
import {
  applyEgressShaping,
  buildContainerSpec,
  buildInstallerSpec,
  buildNftApplyCommands,
  buildTcApplyCommands,
  freshEgressState,
  normalizeCreateInput,
  removeEgressShaping,
  type EgressExec,
} from './agent';

const egg = {
  schema: 'mica-egg/1', id: 'discord-bot-node',
  dockerImages: { d: 'debian@sha256:f3581b726059847d7b8f3f6b060e35c226aedd8d0b66970371b279f4777ce726' }, startup: 'node index.js',
  variables: [], mica: { tags: ['code-hosting', 'outbound-only'], ports: [], files: {} },
  installScript: 'timeout 300 npm install --ignore-scripts',
  installContainer: 'debian@sha256:f3581b726059847d7b8f3f6b060e35c226aedd8d0b66970371b279f4777ce726', installEntrypoint: 'bash',
};
const limits = {
  user: '10001:10001', readonlyRootfs: true, tmpfsMb: 64, pidsLimit: 64,
  capAdd: [] as string[], restartMaxRetry: 5, nofileSoft: 512,
  egressMbps: 5, egressQuotaGbPerMonth: 50, egressCycleAnchorDay: 1, labels: {},
};
const create = (over: Record<string, unknown> = {}) => normalizeCreateInput({
  name: 'srv-r5', egg, resources: { cpu: 25, ramMb: 512, diskMb: 2048 },
  ports: [], limits, ...over,
});

describe('round5 agent code sandbox ceilings', () => {
  test('code limits cannot ride along with game-scale resources/ports', () => {
    expect(() => create({ resources: { cpu: 6400, ramMb: 512, diskMb: 2048 } })).toThrow();
    expect(() => create({ resources: { cpu: 25, ramMb: 1_048_576, diskMb: 2048 } })).toThrow();
    expect(() => create({ resources: { cpu: 25, ramMb: 512, diskMb: 0 } })).toThrow();
    expect(() => create({ resources: { cpu: 25, ramMb: 512, diskMb: 10_485_760 } })).toThrow();
    expect(() => create({
      ports: Array.from({ length: 16 }, (_, i) => ({ containerPort: 3000 + i, protocol: 'tcp' })),
    })).toThrow();
    expect(() => create({ limits: { ...limits, egressMbps: 1000 } })).toThrow();
    expect(() => create({ limits: { ...limits, egressQuotaGbPerMonth: 100_000 } })).toThrow();
    expect(() => create({ limits: { ...limits, pidsLimit: 4096 } })).toThrow();
    expect(() => create({ limits: { ...limits, nofileSoft: 16_384 } })).toThrow();
    expect(() => create({ limits: { ...limits, tmpfsMb: 1024 } })).toThrow();
    expect(() => create({ limits: { ...limits, user: '1000:1000' } })).toThrow();
    // Top tier (Pro) still provisions.
    const pro = create({
      resources: { cpu: 200, ramMb: 4096, diskMb: 20_480 },
      ports: [{ containerPort: 3000, protocol: 'tcp' }],
      limits: {
        ...limits, tmpfsMb: 512, pidsLimit: 512, nofileSoft: 4096,
        egressMbps: 50, egressQuotaGbPerMonth: 600, restartMaxRetry: 10,
      },
    });
    expect(pro.resources.cpu).toBe(200);
  });

  test('process limits: nofile hard is the cap, core dumps off, shm bounded, init reaps', () => {
    const spec = buildContainerSpec(create(), {
      serverDir: '/tmp/srv-r5', networkName: 'mica-srv-r5', diskQuota: false,
    }) as any;
    expect(spec.HostConfig.Ulimits).toContainEqual({ Name: 'nofile', Soft: 512, Hard: 512 });
    expect(spec.HostConfig.Ulimits).toContainEqual({ Name: 'core', Soft: 0, Hard: 0 });
    expect(spec.HostConfig.ShmSize).toBe(64 * 1024 * 1024);
    expect(spec.HostConfig.Init).toBe(true);
    expect(spec.HostConfig.Tmpfs['/tmp']).toContain('nodev');
    const installer = buildInstallerSpec(create(), { dir: '/tmp/srv-r5', network: 'mica-srv-r5' }) as any;
    expect(installer.HostConfig.Ulimits).toContainEqual({ Name: 'nofile', Soft: 512, Hard: 512 });
    expect(installer.HostConfig.Ulimits).toContainEqual({ Name: 'core', Soft: 0, Hard: 0 });
    expect(installer.HostConfig.ShmSize).toBe(64 * 1024 * 1024);
  });
});

describe('round5 egress destination guard + ingress shaping', () => {
  test('nft chain drops private/metadata/SMTP destinations before the rate rule', () => {
    const cmds = buildNftApplyCommands({ name: 'bot-r5', ip: '172.20.0.2', ip6: 'fd00::2', mbps: 5 });
    const text = cmds.map((c) => c.join(' '));
    const guardIdx = text.findIndex((t) => t.includes('169.254.0.0/16') && t.endsWith('drop'));
    const limitIdx = text.findIndex((t) => t.includes('limit rate over'));
    expect(guardIdx).toBeGreaterThanOrEqual(0);
    expect(guardIdx).toBeLessThan(limitIdx);
    expect(text.some((t) => t.includes('10.0.0.0/8') && t.includes('172.16.0.0/12')
      && t.includes('192.168.0.0/16') && t.includes('100.64.0.0/10'))).toBe(true);
    expect(text.some((t) => t.includes('ip6 daddr') && t.includes('fc00::/7')
      && t.includes('fe80::/10') && t.endsWith('drop'))).toBe(true);
    expect(text.some((t) => t.includes('tcp dport 25') && t.endsWith('drop'))).toBe(true);
    // Host-destined traffic never traverses forward: an input-hook jump
    // must police container -> host/gateway too.
    expect(text.some((t) => t.includes('hook input'))).toBe(true);
    expect(text.some((t) => t.includes("'input'") || t.includes(' input ') && t.includes('jump'))).toBe(true);
    // Ingress (container RX) policer jump by destination address.
    expect(text.some((t) => t.includes('ip daddr 172.20.0.2') && t.includes('jump'))).toBe(true);
  });

  test('tc shapes both directions: IFB for TX, veth root HTB for RX', () => {
    const cmds = buildTcApplyCommands({ veth: 'vethr5', ifb: 'mifbr5', mbps: 5 });
    const text = cmds.map((c) => c.join(' '));
    expect(text.some((t) => t.includes('dev vethr5 root') && t.includes('htb'))).toBe(true);
    expect(text.some((t) => t.includes('dev mifbr5') && t.includes('rate 5mbit'))).toBe(true);
  });

  test('tc apply also installs the nft destination guard; remove cleans it', async () => {
    const calls: string[][] = [];
    const exec: EgressExec = async (argv) => {
      calls.push(argv);
      if (argv[0] === 'nsenter') return { code: 0, stdout: '2: eth0@if7: <UP>', stderr: '' };
      if (argv.join(' ') === 'ip -o link show') return { code: 0, stdout: '7: vethr5@if2: <UP>', stderr: '' };
      if (argv.join(' ').startsWith('nft -a list')) return { code: 0, stdout: 'chain forward { }', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const cap = { available: true, reason: 'ok', tc: true, nft: true };
    const status = await applyEgressShaping({
      name: 'bot-r5', mbps: 5, pid: 4242, ip: '172.20.0.2', capability: cap, exec, now: 1000,
    }) as any;
    expect(status.applied).toBe(true);
    expect(status.method).toBe('tc-htb');
    expect(status.guard).toBe(true);
    expect(calls.map((c) => c.join(' ')).some((t) => t.includes('169.254.0.0/16'))).toBe(true);
    calls.length = 0;
    await removeEgressShaping({ name: 'bot-r5', veth: 'vethr5', capability: cap, exec });
    const removed = calls.map((c) => c.join(' '));
    expect(removed.some((t) => t.includes('list chain inet mica_egress input'))).toBe(true);
    expect(removed.some((t) => t.includes('flush chain') && t.includes('g_'))).toBe(true);
  });

  test('installer bytes charge the monthly meter (period-aware, saturating)', () => {
    const charge = (agent as any).chargeEgressBytes as
      ((s: unknown, b: { txBytes: number; rxBytes: number }, now: number) => any) | undefined;
    expect(typeof charge).toBe('function');
    const t0 = Date.UTC(2026, 11, 10);
    let state = freshEgressState({ name: 'bot-r5', mbps: 5, quotaGb: 50, cycleAnchorDay: 1, now: t0 });
    state = charge!(state, { txBytes: 1_000_000, rxBytes: 2_000_000 }, t0);
    expect(state.txBytesPeriod).toBe(1_000_000);
    expect(state.rxBytesPeriod).toBe(2_000_000);
    // Next period: installer charge lands in the new period, old total gone.
    state = charge!(state, { txBytes: 500, rxBytes: 0 }, Date.UTC(2027, 0, 10));
    expect(state.txBytesPeriod).toBe(500);
    expect(state.throttledMbps).toBeNull();
  });
});
