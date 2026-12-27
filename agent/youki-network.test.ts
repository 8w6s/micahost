import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import {
  canEnforceCgroup, canIsolateNetwork, containerIpFor, ipCommands,
  nftRules, planNetwork, probeCapabilities, splitNft,
} from './youki-network';
import { negotiateDockerApiVersion } from './agent';
import { buildOciConfig } from './youki-backend';

describe('youki network plan (real root node)', () => {
  const plan = planNetwork('smp-1', 7, [
    { containerPort: 25565, hostPort: 25599, protocol: 'tcp' },
    { containerPort: 25565, hostPort: 25599, protocol: 'udp' },
  ], 50);

  test('deterministic IPAM + short iface names', () => {
    expect(containerIpFor(1)).toBe('172.31.0.2');
    expect(plan.containerIp).toBe('172.31.0.8');
    expect(plan.vethHost.length).toBeLessThanOrEqual(15);
    expect(plan.netns).toBe('/run/netns/mica-smp-1');
  });

  test('ip commands build bridge, netns, veth, default route', () => {
    const flat = ipCommands(plan).map((a) => a.join(' '));
    expect(flat).toContain('ip link add mica0 type bridge');
    expect(flat).toContain('ip netns add mica-smp-1');
    expect(flat.some((c) => c.includes('route add default via 172.31.0.1'))).toBe(true);
  });

  test('nft rules isolate customers, DNAT ports, masquerade, limit egress', () => {
    const rules = nftRules(plan, 'eth0').join('\n');
    expect(rules).toContain('iifname "mica0" oifname "mica0"');
    expect(rules).toContain('drop comment "mica-smp-1-isolation"');
    expect(rules).toContain('tcp dport 25599 dnat ip to 172.31.0.8:25565');
    expect(rules).toContain('udp dport 25599 dnat ip to 172.31.0.8:25565');
    expect(rules).toContain('masquerade');
    expect(rules).toContain('limit rate over 6250000 bytes/second drop'); // 50 Mbps, not 50 MB/s (bughunt53)
    expect(splitNft('add rule inet mica forward drop comment "a b"'))
      .toEqual(['add', 'rule', 'inet', 'mica', 'forward', 'drop', 'comment', 'a b']);
  });
});

describe('node capability probe (honest degradation)', () => {
  test('VM-like node: degraded, cannot isolate or enforce', () => {
    const caps = probeCapabilities(
      (p) => p === '/proc/self/status' ? 'CapEff:\t0000000000000000\n'
        : p === '/sys/fs/cgroup/cgroup.controllers' ? 'memory pids\n' : null,
      () => false,
      0,
    );
    expect(caps.capNetAdmin).toBe(false);
    expect(canIsolateNetwork(caps)).toBe(false);
    expect(canEnforceCgroup(caps)).toBe(false);
    expect(caps.degraded.join(' ')).toContain('CAP_NET_ADMIN');
    expect(caps.degraded.join(' ')).toContain('cpu');
  });

  test('root node with caps + controllers can isolate and enforce', () => {
    const capEff = ((1n << 12n) | (1n << 21n)).toString(16).padStart(16, '0');
    const caps = probeCapabilities(
      (p) => p === '/proc/self/status' ? `CapEff:\t${capEff}\n`
        : p === '/sys/fs/cgroup/cgroup.controllers' ? 'cpuset cpu io memory pids\n' : null,
      () => true,
      0,
    );
    expect(canIsolateNetwork(caps)).toBe(true);
    // cgroupWritable probes the real /sys/fs/cgroup of this machine;
    // only assert the controller logic when writable here.
    if (caps.cgroupWritable) expect(canEnforceCgroup(caps)).toBe(true);
  });
});

describe('OCI bundle with limits + isolated netns', () => {
  test('linux.resources maps cpu/ram/pids/devices, netns joined by path', () => {
    const cfg = buildOciConfig({
      name: 'smp-1', rootfs: '/opt/rootfs', serverDir: '/data/smp-1',
      mountPoint: '/home/container', cwd: '/home/container',
      args: ['/bin/sh', '-c', 'java -jar server.jar'], env: {},
      hostname: 'mica-smp-1', networkNamespace: '/run/netns/mica-smp-1',
      limits: { cpuPercent: 200, ramMb: 2048, pidsLimit: 512, cgroupsPath: 'mica/smp-1' },
    }) as any;
    expect(cfg.linux.namespaces).toContainEqual({ type: 'network', path: '/run/netns/mica-smp-1' });
    expect(cfg.linux.cgroupsPath).toBe('mica/smp-1');
    expect(cfg.linux.resources.cpu).toEqual({ quota: 200_000, period: 100_000 });
    expect(cfg.linux.resources.memory.limit).toBe(2048 * 1024 * 1024);
    expect(cfg.linux.resources.pids.limit).toBe(512);
    expect(cfg.linux.resources.devices).toEqual([{ allow: false, access: 'rwm' }]);
  });
});

describe('Docker Engine API version negotiation', () => {
  test('clamps to the supported range, defaults when unknown', () => {
    expect(negotiateDockerApiVersion('1.56')).toBe('1.56');
    expect(negotiateDockerApiVersion('1.57')).toBe('1.57');
    expect(negotiateDockerApiVersion('1.99')).toBe('1.57');
    expect(negotiateDockerApiVersion('1.40')).toBe('1.44');
    expect(negotiateDockerApiVersion(null)).toBe('1.44');
    expect(negotiateDockerApiVersion('garbage')).toBe('1.44');
  });
});
