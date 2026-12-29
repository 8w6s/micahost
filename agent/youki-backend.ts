/**
 * youki direct runtime backend for Mica Agent (opt-in test backend).
 *
 * Proven on the Muse VM 2026-12-27 (youki 0.9.0): Alpine rootfs +
 * bind-mounted JRE + real Paper Minecraft reaching "Done" inside the
 * container. This backend generates an OCI bundle per egg server and
 * drives the youki CLI directly — no Docker daemon involved.
 *
 * VM-proven workarounds baked into the bundle (see agent/README.md):
 * - Host network namespace (no network ns): the VM has no
 *   CAP_NET_ADMIN/RAW, netns loopback stays down and veth/ping fail,
 *   so container ports ARE host ports. No network isolation.
 * - No sysfs mount (EPERM on this VM), no devices cgroup (BPF EPERM),
 *   no systemd cgroup manager, no cgroup resource limits (the cpu
 *   controller is missing here) — RAM/CPU quotas are NOT enforced.
 * - Readonly prepared rootfs + rw bind of the server directory,
 *   optional ro JRE bind at /jre, resolv.conf bind for DNS.
 * - Minimal caps, noNewPrivileges, masked/readonly /proc paths.
 *
 * Console stdin is a pipe held by the agent process that spawned the
 * container; after an agent restart the container keeps running but
 * stdin commands are unavailable (stop falls back to SIGTERM).
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface YoukiBundleOptions {
  name: string;
  /** Prepared rootfs directory (e.g. extracted Alpine). Readonly. */
  rootfs: string;
  /** Host server directory bound rw at mountPoint. */
  serverDir: string;
  mountPoint: string; // /home/container or /mnt/server (installer)
  cwd: string;
  args: string[];
  env: Record<string, string>;
  hostname: string;
  /** Optional host JRE directory bound ro at /jre; PATH is prefixed. */
  jreDir?: string;
  resolvConf?: string;
  /** Prepared /etc copy (with resolv.conf) bound ro over /etc when the
   *  rootfs has no /etc/resolv.conf placeholder to bind onto. */
  etcDir?: string;
  /** Join this pre-created network namespace (isolated mode). Absent
   *  = host network (VM degradation). */
  networkNamespace?: string;
  /** cgroup v2 limits via OCI linux.resources. Only set when the
   *  node probe proved enforcement is possible. */
  limits?: {
    cpuPercent: number;
    ramMb: number;
    pidsLimit: number;
    cgroupsPath: string;
  };
}

/** F3 seccomp: Docker-default-style denylist profile. Default-allow
 *  with the dangerous syscalls Docker blocks (mount/ptrace/bpf/keyctl/
 *  module loading/clock+hostname setting/…) returning EPERM, so game
 *  servers keep working while container-escape primitives are cut.
 *  Architecture is the host arch only — a mismatched arch entry can
 *  make libseccomp refuse the whole profile. */
export function defaultSeccompProfile(
  arch: string = process.arch,
): Record<string, unknown> {
  const ociArch = arch === 'arm64' ? 'SCMP_ARCH_AARCH64' : 'SCMP_ARCH_X86_64';
  return {
    defaultAction: 'SCMP_ACT_ALLOW',
    architectures: [ociArch],
    syscalls: [{
      names: [
        'mount', 'umount', 'umount2', 'pivot_root',
        'ptrace', 'process_vm_readv', 'process_vm_writev',
        'bpf', 'perf_event_open', 'keyctl', 'add_key', 'request_key',
        'init_module', 'finit_module', 'delete_module',
        'kexec_load', 'kexec_file_load', 'reboot', 'swapon', 'swapoff',
        'sethostname', 'setdomainname', 'settimeofday', 'clock_settime',
        'adjtimex', 'clock_adjtime', 'iopl', 'ioperm', 'open_by_handle_at',
        'name_to_handle_at', 'fanotify_init', 'lookup_dcookie',
        'quotactl', 'nfsservctl', 'create_module', 'get_kernel_syms',
        'query_module', 'sysfs', 'uselib', 'acct', 'vhangup',
        'setns', 'unshare', 'stime', 'ustat', 'vm86', 'vm86old', '_sysctl',
      ],
      action: 'SCMP_ACT_ERRNO',
      errnoRet: 1, // EPERM
    }],
  };
}

const CAPS = [
  'CAP_AUDIT_WRITE', 'CAP_CHOWN', 'CAP_DAC_OVERRIDE', 'CAP_FOWNER',
  'CAP_KILL', 'CAP_NET_BIND_SERVICE', 'CAP_SETGID', 'CAP_SETUID',
];

/** Pure OCI bundle config for one egg server/installer. */
export function buildOciConfig(opts: YoukiBundleOptions): Record<string, unknown> {
  const env = { ...opts.env };
  if (opts.jreDir) {
    env.PATH = `/jre/bin:${env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'}`;
    if (!env.JAVA_HOME) env.JAVA_HOME = '/jre';
  }
  if (!env.PATH) env.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  if (!env.TERM) env.TERM = 'xterm';
  const mounts: Array<Record<string, unknown>> = [
    { destination: '/proc', type: 'proc', source: 'proc' },
    {
      destination: '/dev', type: 'tmpfs', source: 'tmpfs',
      options: ['nosuid', 'strictatime', 'mode=755', 'size=65536k'],
    },
    {
      destination: '/dev/pts', type: 'devpts', source: 'devpts',
      options: ['nosuid', 'noexec', 'newinstance', 'ptmxmode=0666', 'mode=0620', 'gid=5'],
    },
    {
      destination: '/dev/shm', type: 'tmpfs', source: 'shm',
      options: ['nosuid', 'noexec', 'nodev', 'mode=1777', 'size=65536k'],
    },
    {
      destination: '/dev/mqueue', type: 'mqueue', source: 'mqueue',
      options: ['nosuid', 'noexec', 'nodev'],
    },
    // Deliberately NO /sys sysfs mount: EPERM on the proven VM, and
    // game servers do not need it.
    {
      destination: opts.mountPoint, type: 'bind', source: opts.serverDir,
      options: ['rbind', 'rw', 'nosuid', 'nodev'],
    },
  ];
  if (opts.jreDir) {
    mounts.push({
      destination: '/jre', type: 'bind', source: opts.jreDir,
      options: ['rbind', 'ro'],
    });
  }
  if (opts.etcDir) {
    mounts.push({
      destination: '/etc', type: 'bind', source: opts.etcDir,
      options: ['rbind', 'ro'],
    });
  } else if (opts.resolvConf) {
    mounts.push({
      destination: '/etc/resolv.conf', type: 'bind', source: opts.resolvConf,
      options: ['rbind', 'ro'],
    });
  }
  return {
    ociVersion: '1.0.2-dev',
    root: { path: 'rootfs', readonly: true },
    mounts,
    process: {
      terminal: false,
      user: { uid: 0, gid: 0 },
      args: opts.args,
      env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
      cwd: opts.cwd,
      capabilities: { bounding: CAPS, effective: CAPS, permitted: CAPS },
      // Proven bundle value: raising hard above the host hard limit
      // (4096 on this VM) fails container creation with EPERM.
      rlimits: [{ type: 'RLIMIT_NOFILE', hard: 1024, soft: 1024 }],
      noNewPrivileges: true,
    },
    hostname: opts.hostname,
    annotations: { 'mica.managed': 'true', 'mica.server': opts.name, 'mica.runtime': 'youki' },
    linux: {
      // Isolated mode joins the pre-created netns (veth+bridge+nft,
      // see youki-network.ts). Host mode omits the network namespace
      // entirely (VM cannot bring netns loopback up).
      namespaces: [
        { type: 'pid' }, { type: 'ipc' }, { type: 'uts' }, { type: 'mount' },
        ...(opts.networkNamespace
          ? [{ type: 'network', path: opts.networkNamespace }]
          : []),
        ...(opts.limits ? [{ type: 'cgroup' }] : []),
      ],
      ...(opts.limits ? {
        cgroupsPath: opts.limits.cgroupsPath,
        resources: {
          // OCI linux.resources -> cgroup v2 cpu.max/memory.max/
          // pids.max + devices deny-all (BPF) on a real root node.
          cpu: {
            quota: Math.round((opts.limits.cpuPercent / 100) * 100_000),
            period: 100_000,
          },
          memory: {
            limit: opts.limits.ramMb * 1024 * 1024,
            swap: opts.limits.ramMb * 1024 * 1024, // no swap beyond RAM
          },
          pids: { limit: opts.limits.pidsLimit },
          devices: [{ allow: false, access: 'rwm' }],
        },
      } : {}),
      seccomp: defaultSeccompProfile(),
      maskedPaths: [
        '/proc/acpi', '/proc/asound', '/proc/kcore', '/proc/keys',
        '/proc/latency_stats', '/proc/timer_list', '/proc/timer_stats',
        '/proc/sched_debug', '/proc/scsi',
      ],
      readonlyPaths: [
        '/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys',
        '/proc/sysrq-trigger',
      ],
    },
  };
}

/** Write bundle dir: config.json + rootfs symlink to prepared rootfs. */
export function writeBundle(bundleDir: string, opts: YoukiBundleOptions): void {
  // Bughunt19: config.json carries the full env (incl. secrets).
  fs.mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(bundleDir, 0o700); } catch { /* best effort */ }
  const link = path.join(bundleDir, 'rootfs');
  try {
    const lst = fs.lstatSync(link);
    if (!lst.isSymbolicLink()) throw new Error(`bundle rootfs exists and is not a symlink: ${link}`);
    if (fs.readlinkSync(link) !== opts.rootfs) {
      fs.rmSync(link, { force: true });
      fs.symlinkSync(opts.rootfs, link);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') fs.symlinkSync(opts.rootfs, link);
    else throw error;
  }
  // A readonly rootfs without /etc/resolv.conf cannot receive the DNS
  // bind mount (destination cannot be created): bind a prepared copy
  // of rootfs/etc with resolv.conf injected instead. Proven necessary
  // with the Alpine rootfs, which ships no resolv.conf placeholder.
  let effective = opts;
  if (opts.resolvConf && !fs.existsSync(path.join(opts.rootfs, 'etc/resolv.conf'))) {
    const etcDir = path.join(bundleDir, 'etc');
    fs.rmSync(etcDir, { recursive: true, force: true });
    fs.cpSync(path.join(opts.rootfs, 'etc'), etcDir, { recursive: true });
    fs.copyFileSync(opts.resolvConf, path.join(etcDir, 'resolv.conf'));
    effective = { ...opts, etcDir };
  }
  const configPath = path.join(bundleDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(buildOciConfig(effective), null, 2), { mode: 0o600 });
  try { fs.chmodSync(configPath, 0o600); } catch { /* best effort */ }
}

export interface YoukiState {
  status: string; // running | stopped | created | unknown
  pid: number;
}

interface ChildEntry {
  child: ChildProcess;
  startedAt: number;
  exitCode: number | null;
}

export class YoukiRunner {
  private children = new Map<string, ChildEntry>();

  constructor(
    private bin: string,
    private stateDir: string,
  ) {}

  private cli(args: string[], timeoutMs = 15_000): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(this.bin, ['--root', this.stateDir, ...args],
        { timeout: timeoutMs, maxBuffer: 256 * 1024 },
        (error, stdout, stderr) => resolve({
          code: error && typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code : error ? 1 : 0,
          stdout: String(stdout ?? ''), stderr: String(stderr ?? ''),
        }));
    });
  }

  async version(): Promise<string | null> {
    const r = await new Promise<{ code: number; stdout: string }>((resolve) => {
      execFile(this.bin, ['--version'], { timeout: 5_000 }, (error, stdout) =>
        resolve({ code: error ? 1 : 0, stdout: String(stdout ?? '') }));
    });
    return r.code === 0 ? r.stdout.trim().split('\n')[0] : null;
  }

  async state(id: string): Promise<YoukiState | null> {
    const entry = this.children.get(id);
    if (entry && entry.exitCode === null) {
      const r = await this.cli(['state', id]);
      if (r.code === 0) {
        try {
          const parsed = JSON.parse(r.stdout) as { status?: string; pid?: number };
          return { status: parsed.status ?? 'running', pid: Number(parsed.pid ?? 0) };
        } catch { /* fall through */ }
      }
      return { status: 'running', pid: entry.child.pid ?? 0 };
    }
    const r = await this.cli(['state', id]);
    if (r.code !== 0) return null;
    try {
      const parsed = JSON.parse(r.stdout) as { status?: string; pid?: number };
      return { status: parsed.status ?? 'unknown', pid: Number(parsed.pid ?? 0) };
    } catch {
      return null;
    }
  }

  /** Spawn `youki run` detached from the request, stdin pipe retained
   *  for console commands, stdout/stderr appended to the log file. */
  async run(id: string, bundleDir: string, logFile: string): Promise<void> {
    const existing = await this.state(id);
    if (existing?.status === 'running') throw new Error(`container ${id} already running`);
    if (existing) await this.cli(['delete', '-f', id]).catch(() => null);
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    const logFd = fs.openSync(logFile, 'a', 0o600);
    try { fs.fchmodSync(logFd, 0o600); } catch { /* best effort */ }
    const child = spawn(this.bin, ['--root', this.stateDir, 'run', '-b', bundleDir, id], {
      stdio: ['pipe', logFd, logFd],
      detached: false,
    });
    fs.closeSync(logFd);
    const entry: ChildEntry = { child, startedAt: Date.now(), exitCode: null };
    this.children.set(id, entry);
    child.on('exit', (code) => {
      entry.exitCode = code ?? 1;
      // Release youki state so the next start is clean; log + bundle stay.
      void this.cli(['delete', '-f', id]).catch(() => null);
    });
    child.on('error', () => { entry.exitCode = 1; });
    // Give youki a moment to create the container; surface instant
    // failures (bad bundle/rootfs) to the caller instead of 201+dead.
    await new Promise((resolve) => setTimeout(resolve, 750));
    if (entry.exitCode !== null) {
      const tail = this.logTail(logFile, 20);
      throw new Error(`youki run ${id} exited (${entry.exitCode})${tail ? `: ${tail.slice(-400)}` : ''}`);
    }
  }

  /** Foreground run for the egg installer: wait for exit, return code. */
  async runForeground(
    id: string, bundleDir: string, logFile: string, timeoutMs: number,
  ): Promise<number> {
    await this.run(id, bundleDir, logFile);
    const entry = this.children.get(id)!;
    const code = await Promise.race([
      new Promise<number>((resolve) => entry.child.once('exit', (c) => resolve(c ?? 1))),
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), timeoutMs)),
    ]);
    if (code === -1) {
      await this.kill(id, 'KILL').catch(() => null);
      throw new Error(`youki installer ${id} timed out after ${timeoutMs}ms`);
    }
    return code;
  }

  sendCommand(id: string, line: string): boolean {
    const entry = this.children.get(id);
    if (!entry || entry.exitCode !== null || !entry.child.stdin?.writable) return false;
    entry.child.stdin.write(`${line}\n`);
    return true;
  }

  async kill(id: string, signal: string): Promise<void> {
    const r = await this.cli(['kill', id, signal]);
    if (r.code !== 0) {
      const entry = this.children.get(id);
      if (entry && entry.exitCode === null) entry.child.kill(signal as NodeJS.Signals);
    }
  }

  async waitExit(id: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const entry = this.children.get(id);
      if (entry && entry.exitCode !== null) return true;
      const st = await this.state(id);
      if (!st || st.status !== 'running') return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }

  async remove(id: string): Promise<void> {
    const entry = this.children.get(id);
    if (entry && entry.exitCode === null) {
      await this.kill(id, 'KILL').catch(() => null);
      await this.waitExit(id, 5_000).catch(() => false);
    }
    await this.cli(['delete', '-f', id]).catch(() => null);
    this.children.delete(id);
  }

  logTail(logFile: string, tailLines: number): string {
    try {
      const stat = fs.statSync(logFile);
      const readBytes = Math.min(stat.size, 256 * 1024);
      const fd = fs.openSync(logFile, 'r');
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, stat.size - readBytes);
      fs.closeSync(fd);
      return buf.toString('utf8').split('\n').slice(-tailLines).join('\n');
    } catch {
      return '';
    }
  }

  /** RSS + CPU of the container init process tree via /proc. */
  async stats(id: string): Promise<{ pid: number; rssBytes: number; cpuSeconds: number; pids: number }> {
    const st = await this.state(id);
    const rootPid = st?.pid ?? 0;
    if (!rootPid) return { pid: 0, rssBytes: 0, cpuSeconds: 0, pids: 0 };
    // Build ppid map once, then walk the tree.
    const ppid = new Map<number, number>();
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
        const close = stat.lastIndexOf(')');
        const fields = stat.slice(close + 2).split(' ');
        ppid.set(Number(entry), Number(fields[1]));
      } catch { /* process vanished */ }
    }
    const tree = [rootPid];
    for (let i = 0; i < tree.length; i++) {
      for (const [pid, parent] of ppid) if (parent === tree[i]) tree.push(pid);
    }
    let rssBytes = 0;
    let cpuTicks = 0;
    for (const pid of tree) {
      try {
        const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
        const rss = /VmRSS:\s+(\d+) kB/.exec(status);
        if (rss) rssBytes += Number(rss[1]) * 1024;
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        cpuTicks += Number(fields[11]) + Number(fields[12]); // utime+stime
      } catch { /* vanished */ }
    }
    return { pid: rootPid, rssBytes, cpuSeconds: cpuTicks / 100, pids: tree.length };
  }
}

/** Egg installer entrypoints name the install image's shell (ash for
 *  Alpine). The prepared rootfs may be a different libc family (the
 *  proven Minecraft rootfs is Debian/glibc for the JRE, no ash):
 *  resolve the entrypoint inside the rootfs, falling back to sh. */
export function resolveEntrypoint(rootfs: string, entrypoint: string): string {
  const name = entrypoint.split('/').pop() ?? entrypoint;
  for (const dir of ['bin', 'usr/bin', 'usr/local/bin']) {
    if (fs.existsSync(path.join(rootfs, dir, name))) return `/${dir}/${name}`;
  }
  if (fs.existsSync(path.join(rootfs, 'bin/sh'))) return '/bin/sh';
  return entrypoint;
}
