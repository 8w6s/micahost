/**
 * Real-node network isolation for the youki backend.
 *
 * On a root node (Oracle/OVH VPS) each server gets its own network
 * namespace joined by a veth pair to the mica0 bridge, DNAT for the
 * published host ports, masquerade egress, and nftables rules that
 * drop bridge-to-bridge traffic (customer isolation) while allowing
 * established replies and outbound egress. This mirrors the Docker
 * bridge model with current primitives: iproute2 netns/veth and an
 * `inet` nftables table (no iptables legacy chains).
 *
 * On the Muse VM none of this is possible (no CAP_NET_ADMIN/RAW,
 * netns loopback stays down), so the backend stays in host-network
 * mode there and reports the degradation honestly. Isolated mode is
 * opt-in (MICA_AGENT_YOUKI_NETWORK=isolated) and fails closed when
 * the capability probe says the node cannot do it.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface PortMapping {
  containerPort: number;
  hostPort: number;
  protocol: 'tcp' | 'udp';
}

export interface NetworkPlan {
  name: string;
  netns: string; // /run/netns/mica-<name>
  vethHost: string;
  vethPeer: string;
  containerIp: string;
  bridge: string;
  subnet: string;
  gateway: string;
  ports: PortMapping[];
  egressMbps: number;
}

export const BRIDGE = 'mica0';
export const SUBNET = '172.31.0.0/16';
export const GATEWAY = '172.31.0.1';

/** Deterministic container IP from an allocation index (1..65000). */
export function containerIpFor(index: number): string {
  if (!Number.isInteger(index) || index < 1 || index > 65000) {
    throw new Error(`youki network index out of range: ${index}`);
  }
  const host = index + 1; // .0.1 is the gateway
  return `172.31.${Math.floor(host / 256)}.${host % 256}`;
}

export function planNetwork(
  name: string, index: number, ports: PortMapping[], egressMbps = 0,
): NetworkPlan {
  const short = name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'srv';
  return {
    name,
    netns: `/run/netns/mica-${name}`,
    // Interface names are capped at 15 chars by the kernel.
    vethHost: `mv-${short}-${index % 1000}`,
    vethPeer: `mc-${short}-${index % 1000}`,
    containerIp: containerIpFor(index),
    bridge: BRIDGE, subnet: SUBNET, gateway: GATEWAY,
    ports, egressMbps,
  };
}

/** ip(8) argv sequence to build bridge + netns + veth. Idempotent
 *  steps are marked so re-running after a crash converges. */
export function ipCommands(plan: NetworkPlan): string[][] {
  return [
    ['ip', 'link', 'add', plan.bridge, 'type', 'bridge'],
    ['ip', 'addr', 'add', `${plan.gateway}/16`, 'dev', plan.bridge],
    ['ip', 'link', 'set', plan.bridge, 'up'],
    ['ip', 'netns', 'add', `mica-${plan.name}`],
    ['ip', 'link', 'add', plan.vethHost, 'type', 'veth', 'peer', 'name', plan.vethPeer],
    ['ip', 'link', 'set', plan.vethPeer, 'netns', `mica-${plan.name}`],
    ['ip', 'link', 'set', plan.vethHost, 'master', plan.bridge],
    // F3: bridge port isolation — the kernel itself refuses to forward
    // frames between isolated ports, so tenant-to-tenant L2 traffic
    // dies even if nft/br_netfilter is misconfigured. Set before up.
    ['ip', 'link', 'set', 'dev', plan.vethHost, 'isolated', 'on'],
    ['ip', 'link', 'set', plan.vethHost, 'up'],
    ['ip', '-n', `mica-${plan.name}`, 'link', 'set', 'lo', 'up'],
    ['ip', '-n', `mica-${plan.name}`, 'link', 'set', plan.vethPeer, 'name', 'eth0'],
    ['ip', '-n', `mica-${plan.name}`, 'addr', 'add', `${plan.containerIp}/16`, 'dev', 'eth0'],
    ['ip', '-n', `mica-${plan.name}`, 'link', 'set', 'eth0', 'up'],
    ['ip', '-n', `mica-${plan.name}`, 'route', 'add', 'default', 'via', plan.gateway],
  ];
}

export function ipTeardownCommands(plan: NetworkPlan): string[][] {
  return [
    ['ip', 'link', 'del', plan.vethHost],
    ['ip', 'netns', 'del', `mica-${plan.name}`],
  ];
}

/** nftables ruleset fragment for one server. Loaded with `nft -f -`;
 *  the table/chains are created by ensureNftTable(). Rules carry a
 *  comment tag so teardown can find them by handle. */
export function nftRules(plan: NetworkPlan, wanIface: string): string[] {
  const tag = `mica-${plan.name}`;
  const rules: string[] = [
    // Customer isolation: bridge-to-bridge is dropped, always.
    `add rule inet mica forward iifname "${plan.bridge}" oifname "${plan.bridge}" ip saddr ${plan.containerIp} drop comment "${tag}-isolation"`,
    // Bughunt19: never reach host/LAN/cloud-metadata from a container.
    // Placed before the egress accept; established replies are handled
    // by the shared established rule, DNAT replies by dnat-fwd below.
    `add rule inet mica forward iifname "${plan.bridge}" ip saddr ${plan.containerIp} ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 127.0.0.0/8 } drop comment "${tag}-egress-deny-private"`,
    `add rule inet mica input iifname "${plan.bridge}" ip saddr ${plan.containerIp} drop comment "${tag}-input-deny"`,
    // Egress to the internet (optionally rate-limited per server).
    // Bughunt53: egressMbps is megabits/s; nft mbytes/second would
    // silently allow 8x the sold rate.
    plan.egressMbps > 0
      ? `add rule inet mica forward iifname "${plan.bridge}" oifname "${wanIface}" ip saddr ${plan.containerIp} limit rate over ${Math.round(plan.egressMbps * 1_000_000 / 8)} bytes/second drop comment "${tag}-egress-limit"`
      : '',
    `add rule inet mica forward iifname "${plan.bridge}" oifname "${wanIface}" ip saddr ${plan.containerIp} accept comment "${tag}-egress"`,
    // Published ports: DNAT in, established/DNAT replies back.
    ...plan.ports.map((p) =>
      `add rule inet mica prerouting iifname "${wanIface}" ${p.protocol} dport ${p.hostPort} dnat ip to ${plan.containerIp}:${p.containerPort} comment "${tag}-dnat-${p.protocol}-${p.hostPort}"`),
    `add rule inet mica forward oifname "${plan.bridge}" ip daddr ${plan.containerIp} ct status dnat accept comment "${tag}-dnat-fwd"`,
    // Masquerade container egress behind the host address.
    `add rule inet mica postrouting ip saddr ${plan.containerIp} oifname "${wanIface}" masquerade comment "${tag}-masq"`,
  ];
  return rules.filter(Boolean);
}

/** F3: bridged frames do not traverse the inet forward hook unless
 *  br_netfilter is loaded (bridge-nf-call-iptables=1). The bridge
 *  family hook always sees them, so customer isolation is enforced
 *  there too — belt and braces with port isolation above. */
export const NFT_BRIDGE_SETUP = [
  'add table bridge mica_bridge',
  'add chain bridge mica_bridge forward { type filter hook forward priority -10; policy accept; }',
];

export function nftBridgeRules(plan: NetworkPlan): string[] {
  return [
    `add rule bridge mica_bridge forward iifname "${plan.bridge}" oifname "${plan.bridge}" drop comment "mica-${plan.name}-bridge-isolation"`,
  ];
}

export const NFT_TABLE_SETUP = [
  'add table inet mica',
  'add chain inet mica forward { type filter hook forward priority -10; policy accept; }',
  'add chain inet mica prerouting { type nat hook prerouting priority dstnat; policy accept; }',
  'add chain inet mica postrouting { type nat hook postrouting priority srcnat; policy accept; }',
  'add chain inet mica input { type filter hook input priority -10; policy accept; }',
  // Established/related replies for every container, once.
  'add rule inet mica forward ct state established,related accept comment "mica-established"',
];

export type ExecFn = (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const defaultExec: ExecFn = (argv) => new Promise((resolve) => {
  execFile(argv[0], argv.slice(1), { timeout: 15_000, maxBuffer: 256 * 1024 },
    (error, stdout, stderr) => resolve({
      code: error && typeof (error as { code?: unknown }).code === 'number'
        ? (error as { code: number }).code : error ? 1 : 0,
      stdout: String(stdout ?? ''), stderr: String(stderr ?? ''),
    }));
});

export interface NodeCapabilities {
  root: boolean;
  capNetAdmin: boolean;
  capSysAdmin: boolean;
  ipBinary: boolean;
  nftBinary: boolean;
  cgroupV2: boolean;
  cgroupControllers: string[];
  cgroupWritable: boolean;
  systemdCgroup: boolean;
  /** br_netfilter loaded + bridge-nf-call-iptables=1 (inet forward
   *  hook sees bridged frames). Not required when nft bridge-family
   *  rules + port isolation are applied, but reported honestly. */
  brNetfilter: boolean;
  degraded: string[];
}

/** Probe what this node can really enforce. Never guesses success:
 *  every missing capability lands in `degraded` with a reason. */
export function probeCapabilities(
  readFile: (p: string) => string | null = (p) => {
    try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
  },
  exists: (p: string) => boolean = (p) => fs.existsSync(p),
  uid: number = process.getuid?.() ?? -1,
): NodeCapabilities {
  const degraded: string[] = [];
  const root = uid === 0;
  if (!root) degraded.push('not running as root');
  const status = readFile('/proc/self/status') ?? '';
  const capEff = /CapEff:\s+([0-9a-fA-F]+)/.exec(status)?.[1] ?? '0';
  const caps = BigInt(`0x${capEff}`);
  const capNetAdmin = (caps & (1n << 12n)) !== 0n; // CAP_NET_ADMIN
  const capSysAdmin = (caps & (1n << 21n)) !== 0n; // CAP_SYS_ADMIN
  if (!capNetAdmin) degraded.push('no CAP_NET_ADMIN (netns/veth/nft unavailable)');
  if (!capSysAdmin) degraded.push('no CAP_SYS_ADMIN');
  const ipBinary = exists('/usr/sbin/ip') || exists('/sbin/ip') || exists('/usr/bin/ip');
  const nftBinary = exists('/usr/sbin/nft') || exists('/sbin/nft') || exists('/usr/bin/nft');
  if (!ipBinary) degraded.push('iproute2 (ip) not installed');
  if (!nftBinary) degraded.push('nftables (nft) not installed');
  const controllersRaw = readFile('/sys/fs/cgroup/cgroup.controllers');
  const cgroupV2 = controllersRaw !== null;
  const cgroupControllers = controllersRaw?.trim().split(/\s+/).filter(Boolean) ?? [];
  if (!cgroupV2) degraded.push('cgroup v2 unified hierarchy not mounted');
  for (const needed of ['cpu', 'memory', 'pids']) {
    if (cgroupV2 && !cgroupControllers.includes(needed)) {
      degraded.push(`cgroup controller missing: ${needed}`);
    }
  }
  let cgroupWritable = false;
  try {
    fs.accessSync('/sys/fs/cgroup', fs.constants.W_OK);
    cgroupWritable = true;
  } catch { /* read-only or absent */ }
  if (cgroupV2 && !cgroupWritable) degraded.push('/sys/fs/cgroup not writable');
  const systemdCgroup = exists('/run/systemd/system');
  const brNetfilter = (readFile('/proc/sys/net/bridge/bridge-nf-call-iptables') ?? '').trim() === '1';
  return {
    root, capNetAdmin, capSysAdmin, ipBinary, nftBinary,
    cgroupV2, cgroupControllers, cgroupWritable, systemdCgroup,
    brNetfilter, degraded,
  };
}

export function canIsolateNetwork(caps: NodeCapabilities): boolean {
  return caps.root && caps.capNetAdmin && caps.ipBinary && caps.nftBinary;
}

export function canEnforceCgroup(caps: NodeCapabilities): boolean {
  return caps.cgroupV2 && caps.cgroupWritable
    && ['cpu', 'memory', 'pids'].every((c) => caps.cgroupControllers.includes(c));
}

/** Verify the isolation rules actually landed (F3): port isolation
 *  is in ipCommands, but a kernel without bridge port isolation or
 *  an nft without the bridge family must fail closed, not silently
 *  run tenants on a shared L2. */
export async function verifyNetworkIsolation(
  plan: NetworkPlan, exec: ExecFn = defaultExec,
): Promise<void> {
  const bridge = await exec(['nft', '-a', 'list', 'table', 'bridge', 'mica_bridge']);
  if (bridge.code !== 0 || !bridge.stdout.includes(`mica-${plan.name}-bridge-isolation`)) {
    throw new Error(
      'network isolation verification failed: bridge-family drop rule missing '
      + '(nft bridge family unavailable and br_netfilter not proven)');
  }
  const inet = await exec(['nft', '-a', 'list', 'table', 'inet', 'mica']);
  if (inet.code !== 0 || !inet.stdout.includes(`mica-${plan.name}-isolation`)) {
    throw new Error('network isolation verification failed: inet isolation rule missing');
  }
  const link = await exec(['ip', '-d', 'link', 'show', 'dev', plan.vethHost]);
  if (link.code !== 0 || !/isolated on/.test(link.stdout)) {
    throw new Error(
      `network isolation verification failed: ${plan.vethHost} is not an isolated bridge port`);
  }
}

/** Apply a network plan. Throws with the failing command on error —
 *  isolated mode must fail closed, never silently fall back. On any
 *  failure the veth is torn down so a half-configured (potentially
 *  un-isolated) port never stays attached to the bridge. */
export async function applyNetwork(
  plan: NetworkPlan, wanIface: string, exec: ExecFn = defaultExec,
): Promise<void> {
  try {
    for (const argv of ipCommands(plan)) {
      const r = await exec(argv);
      // "File exists" is convergence, not failure (bridge/addr/netns).
      if (r.code !== 0 && !/File exists|already exists/i.test(r.stderr)) {
        throw new Error(`network setup failed: ${argv.join(' ')}: ${r.stderr.trim()}`);
      }
    }
    for (const line of [...NFT_TABLE_SETUP, ...NFT_BRIDGE_SETUP]) {
      const r = await exec(['nft', ...splitNft(line)]);
      if (r.code !== 0 && !/File exists/i.test(r.stderr)) {
        throw new Error(`nft setup failed: ${line}: ${r.stderr.trim()}`);
      }
    }
    // De-dupe on re-apply (crash convergence): drop this server's old
    // rules first so restarts do not stack duplicates.
    await teardownNetworkRules(plan, exec).catch(() => null);
    for (const line of [...nftRules(plan, wanIface), ...nftBridgeRules(plan)]) {
      const r = await exec(['nft', ...splitNft(line)]);
      if (r.code !== 0) throw new Error(`nft rule failed: ${line}: ${r.stderr.trim()}`);
    }
    await verifyNetworkIsolation(plan, exec);
  } catch (error) {
    // Fail closed: isolate + down + delete the host veth and netns.
    await exec(['ip', 'link', 'set', 'dev', plan.vethHost, 'isolated', 'on']).catch(() => null);
    await exec(['ip', 'link', 'set', 'dev', plan.vethHost, 'down']).catch(() => null);
    for (const argv of ipTeardownCommands(plan)) {
      await exec(argv).catch(() => null);
    }
    throw error;
  }
}

/** Split an nft rule line respecting quoted strings. */
export function splitNft(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) out.push(m[1] ?? m[2]);
  return out;
}

/** Remove this server's nft rules (inet + bridge tables, by exact
 *  comment tag). Used by teardown and by applyNetwork de-dupe. */
export async function teardownNetworkRules(
  plan: NetworkPlan, exec: ExecFn = defaultExec,
): Promise<void> {
  const bridgeListed = await exec(['nft', '-a', 'list', 'table', 'bridge', 'mica_bridge']);
  if (bridgeListed.code === 0) {
    for (const line of bridgeListed.stdout.split('\n')) {
      if (!line.includes(`comment "mica-${plan.name}-bridge-isolation"`)) continue;
      const handle = /# handle (\d+)/.exec(line)?.[1];
      if (handle) {
        await exec(['nft', 'delete', 'rule', 'bridge', 'mica_bridge', 'forward', 'handle', handle])
          .catch(() => null);
      }
    }
  }
  const listed = await exec(['nft', '-a', 'list', 'table', 'inet', 'mica']);
  if (listed.code === 0) {
    for (const line of listed.stdout.split('\n')) {
      // Bughunt19: exact tag match — substring teardown of server
      // "srv" also deleted rules of "srv-2".
      const tagRe = new RegExp(`comment "mica-${plan.name.replace(/[.*+?^${'{}'}()|[\]\\]/g, '\\$&')}-(isolation|egress-deny-private|input-deny|egress-limit|egress|dnat-fwd|dnat-(tcp|udp)-[0-9]+|masq)"`);
      if (!tagRe.test(line)) continue;
      const handle = /# handle (\d+)/.exec(line)?.[1];
      const chain = /chain (\w+)/.exec(line)?.[1];
      // Chain name is on the enclosing block, not the rule line; the
      // rule keywords identify it instead.
      const inferred = line.includes('dnat') && line.includes('dport')
        ? 'prerouting' : line.includes('masquerade') ? 'postrouting'
        : line.includes('input-deny') ? 'input' : 'forward';
      if (handle) {
        await exec(['nft', 'delete', 'rule', 'inet', 'mica', chain ?? inferred, 'handle', handle])
          .catch(() => null);
      }
    }
  }
}

/** Remove this server's nft rules (by comment tag) + netns/veth. */
export async function teardownNetwork(
  plan: NetworkPlan, exec: ExecFn = defaultExec,
): Promise<void> {
  await teardownNetworkRules(plan, exec);
  for (const argv of ipTeardownCommands(plan)) {
    await exec(argv).catch(() => null);
  }
}

/** Persistent IPAM: index per server name in a JSON file. */
export class Ipam {
  constructor(private file: string) {}
  private load(): Record<string, number> {
    let raw: string;
    try { raw = fs.readFileSync(this.file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    // Bughunt19: a corrupt IPAM file used to reset to {} and re-issue
    // indexes/IPs already in use. Fail closed instead.
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`ipam file corrupt: ${this.file}`);
    }
    return parsed as Record<string, number>;
  }
  private save(map: Record<string, number>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  allocate(name: string): number {
    const map = this.load();
    if (map[name]) return map[name];
    const used = new Set(Object.values(map));
    let index = 1;
    while (used.has(index)) index++;
    map[name] = index;
    this.save(map);
    return index;
  }
  release(name: string): void {
    const map = this.load();
    delete map[name];
    try { this.save(map); } catch { /* gone */ }
  }
}
