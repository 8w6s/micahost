import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  AgentError,
  applyConfigFiles,
  buildContainerSpec,
  canonicalSegments,
  chmodWithin,
  directoryUsageBytes,
  computeStats,
  createBackupArchiveWithin,
  normalizeBackupPaths,
  restoreBackupArchiveWithin,
  deleteWithin,
  demuxDockerLogs,
  isInterruptStopCommand,
  listFilesWithin,
  mkdirWithin,
  normalizeCreateInput,
  readFileWithin,
  renameWithin,
  resolveWithin,
  substituteConfigValue,
  substituteStartup,
  writeFileWithin,
} from './agent';

const bunBotEgg = JSON.parse(
  fs.readFileSync(path.join(import.meta.dir, '..', 'eggs', 'bun-bot.mica.json'), 'utf8'),
);
const paperEgg = JSON.parse(
  fs.readFileSync(path.join(import.meta.dir, '..', 'eggs', 'minecraft-paper.mica.json'), 'utf8'),
);

describe('normalizeCreateInput', () => {
  test('bun-bot egg: defaults, startup substitution, primary port env', () => {
    const n = normalizeCreateInput({
      egg: bunBotEgg,
      name: 'bot-1',
      resources: { cpu: 50, ramMb: 512, diskMb: 2048 },
      ports: [{ containerPort: 3000 }],
    });
    // Image đã pin digest trong egg (docs/image-pinning.md): agent giữ nguyên ref.
    expect(n.image).toBe(Object.values(bunBotEgg.dockerImages)[0] as string);
    expect(n.image).toMatch(/^oven\/bun:1@sha256:[a-f0-9]{64}$/);
    expect(n.startup).toBe('bun run index.ts');
    expect(n.env.SERVER_PORT).toBe('3000');
    expect(n.env.STARTUP).toBe('bun run index.ts');
    expect(n.start).toBe(true);
  });

  test('env override wins over egg default; image by label', () => {
    const n = normalizeCreateInput({
      egg: paperEgg,
      name: 'smp',
      imageLabel: 'Java 21',
      env: { SERVER_JARFILE: 'paper.jar' },
      resources: { cpu: 200, ramMb: 4096, diskMb: 20480 },
      ports: [{ containerPort: 25565 }, { containerPort: 25565, protocol: 'udp' }],
      start: false,
    });
    // Image đã pin digest trong egg (docs/image-pinning.md) — ref đầy đủ.
    expect(n.image).toMatch(/^ghcr\.io\/pterodactyl\/yolks:java_21@sha256:[0-9a-f]{64}$/);
    expect(n.startup).toContain('-jar paper.jar nogui');
    expect(n.templates['eula.txt']).toBe('eula=true\n');
    expect(n.start).toBe(false);
  });

  test('rejects arbitrary image, bad name, bad resources, unknown startup var', () => {
    const base = { egg: bunBotEgg, name: 'ok', resources: { cpu: 50, ramMb: 512, diskMb: 1 } };
    expect(() => normalizeCreateInput({ ...base, image: 'alpine:latest' })).toThrow(AgentError);
    expect(() => normalizeCreateInput({ ...base, name: '../evil' })).toThrow(AgentError);
    expect(() => normalizeCreateInput({ ...base, resources: { cpu: 1, ramMb: 512 } })).toThrow(AgentError);
    expect(() => normalizeCreateInput({ ...base, env: { 'bad-key': 'x' } })).toThrow(AgentError);
    const egg = { ...bunBotEgg, startup: 'run {{NOPE}}' };
    expect(() => normalizeCreateInput({ ...base, egg })).toThrow(/unknown variable/);
  });

  test('substituteStartup handles server.build.default.port', () => {
    expect(substituteStartup('port {{server.build.default.port}}', {}, 25565)).toBe('port 25565');
  });
});

describe('buildContainerSpec', () => {
  test('quotas, caps, log rotation, network, bind, stdin', () => {
    const n = normalizeCreateInput({
      egg: bunBotEgg, name: 'bot-1',
      resources: { cpu: 50, ramMb: 512, diskMb: 2048 },
      ports: [{ containerPort: 3000, hostPort: 13000 }],
    });
    const spec = buildContainerSpec(n, { serverDir: '/data/bot-1', networkName: 'mica-bot-1', diskQuota: false }) as any;
    expect(spec.OpenStdin).toBe(true);
    expect(spec.AttachStdin).toBe(true);
    expect(spec.Entrypoint).toEqual(['/bin/sh', '-c']);
    expect(spec.Cmd).toEqual(['bun run index.ts']);
    expect(spec.Labels['mica.managed']).toBe('true');
    expect(spec.HostConfig.Memory).toBe(512 * 1024 * 1024);
    expect(spec.HostConfig.MemorySwap).toBe(spec.HostConfig.Memory);
    expect(spec.HostConfig.NanoCpus).toBe(500_000_000);
    expect(spec.HostConfig.PidsLimit).toBe(512);
    expect(spec.HostConfig.CapDrop).toEqual(['ALL']);
    expect(spec.HostConfig.SecurityOpt).toEqual(['no-new-privileges:true']);
    expect(spec.HostConfig.LogConfig.Config).toEqual({ 'max-size': '10m', 'max-file': '3' });
    expect(spec.HostConfig.NetworkMode).toBe('mica-bot-1');
    expect(spec.HostConfig.Binds).toEqual(['/data/bot-1:/home/container:rw,nosuid,nodev']);
    expect(spec.HostConfig.PortBindings).toEqual({ '3000/tcp': [{ HostPort: '13000' }] });
    expect(spec.HostConfig.StorageOpt).toBeUndefined();
  });

  test('bridge fallback omits NetworkMode; disk quota opt-in', () => {
    const n = normalizeCreateInput({
      egg: bunBotEgg, name: 'bot-2', resources: { cpu: 100, ramMb: 512, diskMb: 2048 },
    });
    const spec = buildContainerSpec(n, { serverDir: '/data/bot-2', networkName: null, diskQuota: true }) as any;
    expect(spec.HostConfig.NetworkMode).toBeUndefined();
    expect(spec.HostConfig.StorageOpt).toEqual({ size: '2048m' });
  });
});

describe('resolveWithin', () => {
  test('rejects traversal and absolute paths, allows nested', () => {
    expect(resolveWithin('/data/s', 'plugins/a.jar')).toBe('/data/s/plugins/a.jar');
    expect(resolveWithin('/data/s', '.')).toBe('/data/s');
    expect(resolveWithin('/data/s', 'a/../b')).toBe('/data/s/b');
    expect(() => resolveWithin('/data/s', '../evil')).toThrow(AgentError);
    expect(() => resolveWithin('/data/s', 'a/../../evil')).toThrow(AgentError);
    expect(() => resolveWithin('/data/s', '/etc/passwd')).toThrow(AgentError);
  });
});

describe('computeStats / demuxDockerLogs', () => {
  test('cpu/memory/network math', () => {
    const stats = computeStats({
      cpu_stats: { cpu_usage: { total_usage: 2e9 }, system_cpu_usage: 1e11, online_cpus: 2 },
      precpu_stats: { cpu_usage: { total_usage: 1e9 }, system_cpu_usage: 9.9e10 },
      memory_stats: { usage: 200 * 1024 * 1024, limit: 512 * 1024 * 1024, stats: { inactive_file: 50 * 1024 * 1024 } },
      networks: { eth0: { rx_bytes: 100, tx_bytes: 50 } },
      pids_stats: { current: 7 },
    }) as any;
    expect(stats.cpuPercent).toBe(200); // (1e9/1e9)*2*100
    expect(stats.memoryUsedBytes).toBe(150 * 1024 * 1024);
    expect(stats.networkRxBytes).toBe(100);
    expect(stats.pids).toBe(7);
  });

  test('demux strips frame headers, plain text untouched', () => {
    const payload = new TextEncoder().encode('hello\n');
    const framed = new Uint8Array(8 + payload.length);
    framed[0] = 1;
    framed[7] = payload.length;
    framed.set(payload, 8);
    expect(new TextDecoder().decode(demuxDockerLogs(framed))).toBe('hello\n');
    expect(new TextDecoder().decode(demuxDockerLogs(payload))).toBe('hello\n');
  });

  test('symlink escape is detectable via realpath containment inputs', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-agent-test-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-agent-out-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
    fs.symlinkSync(outside, path.join(base, 'link'));
    const resolved = resolveWithin(base, 'link/secret.txt');
    const real = fs.realpathSync(resolved);
    expect(real.startsWith(fs.realpathSync(base) + path.sep)).toBe(false);
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe('fd-anchored file operations (symlink race)', () => {
  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-agent-files-'));
    const dataDir = path.join(root, 'servers');
    const serverDir = path.join(dataDir, 'srv1');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(serverDir, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    return { root, dataDir, serverDir, outside, opts: { containWithin: dataDir } };
  }
  const cleanup = (root: string) => fs.rmSync(root, { recursive: true, force: true });

  test('write creates nested dirs and round-trips; denylist sees through ..', () => {
    const f = fixture();
    try {
      const opts = { ...f.opts, denylist: ['.env'] };
      writeFileWithin(f.serverDir, 'plugins/config.yml', new TextEncoder().encode('a: 1'), opts);
      expect(new TextDecoder().decode(readFileWithin(f.serverDir, 'plugins/config.yml', opts).content)).toBe('a: 1');
      expect(canonicalSegments('foo/../.env')).toEqual(['.env']);
      expect(() => writeFileWithin(f.serverDir, 'foo/../.env', new TextEncoder().encode('x'), opts))
        .toThrow(/denylisted/);
      expect(() => readFileWithin(f.serverDir, 'x/../../.env', opts)).toThrow(AgentError);
      expect(fs.existsSync(path.join(f.serverDir, '.env'))).toBe(false);
    } finally { cleanup(f.root); }
  });

  test('pre-planted symlink parent cannot redirect write/mkdir outside', () => {
    const f = fixture();
    try {
      fs.symlinkSync(f.outside, path.join(f.serverDir, 'link'));
      expect(() => writeFileWithin(f.serverDir, 'link/pwned.txt', new TextEncoder().encode('x'), f.opts))
        .toThrow(AgentError);
      expect(() => writeFileWithin(f.serverDir, 'link/sub/pwned.txt', new TextEncoder().encode('x'), f.opts))
        .toThrow(AgentError);
      expect(() => mkdirWithin(f.serverDir, 'link/newdir', f.opts)).toThrow(AgentError);
      expect(fs.existsSync(path.join(f.outside, 'pwned.txt'))).toBe(false);
      expect(fs.existsSync(path.join(f.outside, 'sub'))).toBe(false);
      expect(fs.existsSync(path.join(f.outside, 'newdir'))).toBe(false);
    } finally { cleanup(f.root); }
  });

  test('symlink file target refused for read/write; delete unlinks the link only', () => {
    const f = fixture();
    try {
      fs.symlinkSync(path.join(f.outside, 'secret.txt'), path.join(f.serverDir, 'link.txt'));
      expect(() => readFileWithin(f.serverDir, 'link.txt', f.opts)).toThrow(AgentError);
      expect(() => writeFileWithin(f.serverDir, 'link.txt', new TextEncoder().encode('x'), f.opts))
        .toThrow(/symlink/);
      deleteWithin(f.serverDir, 'link.txt', f.opts);
      expect(fs.readFileSync(path.join(f.outside, 'secret.txt'), 'utf8')).toBe('secret');
    } finally { cleanup(f.root); }
  });

  test('rename/mkdir/delete/list stay inside; rename refuses overwrite', () => {
    const f = fixture();
    try {
      mkdirWithin(f.serverDir, 'world/region', f.opts);
      writeFileWithin(f.serverDir, 'world/level.dat', new TextEncoder().encode('lvl'), f.opts);
      renameWithin(f.serverDir, 'world/level.dat', 'world/level2.dat', f.opts);
      expect(listFilesWithin(f.serverDir, 'world', f.opts).entries.map((e) => e.name))
        .toEqual(['region', 'level2.dat']);
      writeFileWithin(f.serverDir, 'world/other.dat', new TextEncoder().encode('o'), f.opts);
      expect(() => renameWithin(f.serverDir, 'world/other.dat', 'world/level2.dat', f.opts))
        .toThrow(/already exists/);
      fs.symlinkSync(f.outside, path.join(f.serverDir, 'world', 'escape'));
      deleteWithin(f.serverDir, 'world', f.opts);
      expect(fs.existsSync(path.join(f.serverDir, 'world'))).toBe(false);
      expect(fs.readFileSync(path.join(f.outside, 'secret.txt'), 'utf8')).toBe('secret');
    } finally { cleanup(f.root); }
  });

  test('swapped server directory symlink is refused', () => {
    const f = fixture();
    try {
      fs.rmSync(f.serverDir, { recursive: true });
      fs.symlinkSync(f.outside, f.serverDir);
      expect(() => writeFileWithin(f.serverDir, 'pwned.txt', new TextEncoder().encode('x'), f.opts))
        .toThrow(AgentError);
      expect(fs.existsSync(path.join(f.outside, 'pwned.txt'))).toBe(false);
    } finally { cleanup(f.root); }
  });

  test('egg without startup keeps image default entrypoint', () => {
    const egg = { ...bunBotEgg, startup: '' };
    const n = normalizeCreateInput({ egg, name: 'web-1', resources: { cpu: 100, ramMb: 512 } });
    expect(n.startup).toBe('');
    const spec = buildContainerSpec(n, { serverDir: '/data/web-1', networkName: null, diskQuota: false }) as any;
    expect(spec.Entrypoint).toBeUndefined();
    expect(spec.Cmd).toBeUndefined();
  });
});

describe('code/tool container limits', () => {
  const limits = {
    user: '10001:10001', readonlyRootfs: true, tmpfsMb: 64, pidsLimit: 64,
    capAdd: [], restartMaxRetry: 5, nofileSoft: 512,
    labels: { 'mica.line': 'code', 'mica.tier': 'mini', 'mica.egress-mbps': '5' },
  };

  test('limits applied: non-root, ro rootfs, zero caps, pids, on-failure restart, no ports', () => {
    const n = normalizeCreateInput({
      egg: bunBotEgg, name: 'bot-limited',
      resources: { cpu: 25, ramMb: 256, diskMb: 1024 },
      ports: [], limits,
    });
    const spec = buildContainerSpec(n, { serverDir: '/data/bot-limited', networkName: 'mica-bot-limited', diskQuota: false }) as any;
    expect(spec.User).toBe('10001:10001');
    expect(spec.ExposedPorts).toEqual({});
    expect(spec.HostConfig.PortBindings).toEqual({});
    expect(spec.HostConfig.PidsLimit).toBe(64);
    expect(spec.HostConfig.CapDrop).toEqual(['ALL']);
    expect(spec.HostConfig.CapAdd).toEqual([]);
    expect(spec.HostConfig.Privileged).toBe(false);
    expect(spec.HostConfig.ReadonlyRootfs).toBe(true);
    expect(spec.HostConfig.Tmpfs['/tmp']).toContain('noexec');
    expect(spec.HostConfig.RestartPolicy).toEqual({ Name: 'on-failure', MaximumRetryCount: 5 });
    expect(spec.HostConfig.NanoCpus).toBe(250_000_000);
    expect(spec.Labels['mica.line']).toBe('code');
  });

  test('root user, added capabilities and absurd pids are refused', () => {
    const base = { egg: bunBotEgg, name: 'bot-x', resources: { cpu: 25, ramMb: 256, diskMb: 1024 } };
    expect(() => normalizeCreateInput({ ...base, limits: { ...limits, user: '0:0' } })).toThrow(/10001:10001/);
    expect(() => normalizeCreateInput({ ...base, limits: { ...limits, capAdd: ['SYS_ADMIN'] } })).toThrow(/capAdd/);
    expect(() => normalizeCreateInput({ ...base, limits: { ...limits, pidsLimit: 99999 } })).toThrow(/pidsLimit/);
  });

  test('without limits, game defaults are unchanged', () => {
    const n = normalizeCreateInput({
      egg: bunBotEgg, name: 'bot-plain',
      resources: { cpu: 50, ramMb: 512, diskMb: 2048 },
      ports: [{ containerPort: 3000 }],
    });
    const spec = buildContainerSpec(n, { serverDir: '/data/bot-plain', networkName: null, diskQuota: false }) as any;
    expect(spec.User).toBeUndefined();
    expect(spec.HostConfig.PidsLimit).toBe(512);
    expect(spec.HostConfig.CapAdd).toContain('NET_BIND_SERVICE');
    expect(spec.HostConfig.RestartPolicy).toEqual({ Name: 'unless-stopped' });
  });
});


describe('medium bug-hunt fixes (agent)', () => {
  test('normalize keeps stopCommand/install/configFiles and caps egg sizes', () => {
    const egg = {
      ...paperEgg,
      stopCommand: 'stop',
      installScript: 'echo installing',
      installContainer: 'alpine:3.19@sha256:6baf43584bcb78f2e5847d1de515f23499913ac9f12bdf834811a3145eb11ca1',
      installEntrypoint: 'ash',
      configFiles: { 'server.properties': { find: { 'server-port': '{{server.build.default.port}}' } } },
    };
    const n = normalizeCreateInput({
      egg, name: 'smp2', resources: { cpu: 100, ramMb: 1024, diskMb: 1024 },
      ports: [{ containerPort: 25565 }],
    });
    expect(n.stopCommand).toBe('stop');
    expect(n.install?.script).toContain('installing');
    expect(n.configFiles['server.properties'].find['server-port']).toContain('default.port');
    expect(() => normalizeCreateInput({
      egg: { ...egg, stopCommand: 'stop\nkill' }, name: 'smp3',
      resources: { cpu: 100, ramMb: 1024, diskMb: 1 },
    })).toThrow(AgentError);
    expect(() => normalizeCreateInput({
      egg: { ...egg, variables: Array.from({ length: 65 }, (_, i) => ({ envVariable: `V${i}` })) },
      name: 'smp4', resources: { cpu: 100, ramMb: 1024, diskMb: 1 },
    })).toThrow(AgentError);
  });

  test('applyConfigFiles rewrites properties lines with substituted values', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-agent-cfg-'));
    try {
      fs.writeFileSync(path.join(root, 'server.properties'), 'server-port=25565\nmotd=hi\n');
      const n = normalizeCreateInput({
        egg: {
          ...paperEgg,
          configFiles: { 'server.properties': { find: { 'server-port': '{{server.build.default.port}}', motd: '{{env.MOTD}}' } } },
        },
        name: 'cfg1', resources: { cpu: 100, ramMb: 1024, diskMb: 1 },
        ports: [{ containerPort: 25566 }], env: { MOTD: 'hello' },
      });
      applyConfigFiles(n, root);
      const text = fs.readFileSync(path.join(root, 'server.properties'), 'utf8');
      expect(text).toContain('server-port=25566');
      expect(text).toContain('motd=hello');
      expect(substituteConfigValue('{{unknown}}', {})).toBe('{{unknown}}');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('chmodWithin validates octal, refuses symlink; upload cap via maxBytes; usage walk', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-agent-chmod-'));
    try {
      writeFileWithin(root, 'run.sh', new TextEncoder().encode('#!/bin/sh\n'));
      chmodWithin(root, 'run.sh', '755');
      expect(fs.statSync(path.join(root, 'run.sh')).mode & 0o777).toBe(0o755);
      expect(() => chmodWithin(root, 'run.sh', '999')).toThrow(AgentError);
      fs.symlinkSync(path.join(root, 'run.sh'), path.join(root, 'link.sh'));
      expect(() => chmodWithin(root, 'link.sh', '777')).toThrow(/symlink/);
      const big = new Uint8Array(2 * 1024 * 1024).fill(65);
      expect(() => writeFileWithin(root, 'big.bin', big)).toThrow(/exceeds/);
      writeFileWithin(root, 'big.bin', big, { maxBytes: 64 * 1024 * 1024 });
      expect(directoryUsageBytes(root)).toBeGreaterThanOrEqual(big.length);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('backup archives (tar.gz)', () => {
  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-agent-backup-'));
    const dataDir = path.join(root, 'servers');
    const serverDir = path.join(dataDir, 'srv1');
    fs.mkdirSync(path.join(serverDir, 'world', 'region'), { recursive: true });
    fs.mkdirSync(path.join(serverDir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(serverDir, 'world', 'level.dat'), 'level-v1');
    fs.writeFileSync(path.join(serverDir, 'world', 'region', 'r.0.0.mca'), Buffer.alloc(4096, 7));
    fs.writeFileSync(path.join(serverDir, 'plugins', 'config.yml'), 'a: 1');
    fs.writeFileSync(path.join(serverDir, 'world', '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(serverDir, 'server.properties'), 'motd=hi');
    fs.symlinkSync('/etc', path.join(serverDir, 'world', 'escape'));
    return { root, dataDir, serverDir, opts: { containWithin: dataDir } };
  }
  const collect = async (stream: ReadableStream<Uint8Array>) =>
    new Uint8Array(await new Response(stream).arrayBuffer());

  test('normalizeBackupPaths dedupes nested and rejects root/absolute', () => {
    expect(normalizeBackupPaths(['world', 'world/region', 'plugins', 'world']))
      .toEqual([['world'], ['plugins']]);
    expect(() => normalizeBackupPaths(['.'])).toThrow(AgentError);
    expect(() => normalizeBackupPaths(['/etc'])).toThrow(AgentError);
    expect(() => normalizeBackupPaths([])).toThrow(AgentError);
    expect(() => normalizeBackupPaths(['../outside'])).toThrow(AgentError);
  });

  test('archive round-trips, skips .env + symlinks + missing paths, restore clears stale files', async () => {
    const f = fixture();
    try {
      const result = createBackupArchiveWithin(
        f.serverDir, ['world', 'plugins', 'missing-dir'], f.opts);
      expect(result.included).toEqual(['world', 'plugins']);
      expect(result.skipped).toEqual(['missing-dir']);
      const archive = await collect(result.stream);
      expect(archive[0]).toBe(0x1f); // gzip magic
      expect(archive[1]).toBe(0x8b);

      // Mutate live data: change, delete, add stale file inside backup path.
      fs.writeFileSync(path.join(f.serverDir, 'world', 'level.dat'), 'level-v2-corrupt');
      fs.rmSync(path.join(f.serverDir, 'plugins', 'config.yml'));
      fs.writeFileSync(path.join(f.serverDir, 'world', 'stale.txt'), 'stale');
      fs.writeFileSync(path.join(f.serverDir, 'server.properties'), 'motd=changed');

      const restored = await restoreBackupArchiveWithin(
        f.serverDir, archive, ['world', 'plugins'], f.opts);
      expect(restored.files).toBe(3);
      expect(fs.readFileSync(path.join(f.serverDir, 'world', 'level.dat'), 'utf8')).toBe('level-v1');
      expect(fs.readFileSync(path.join(f.serverDir, 'plugins', 'config.yml'), 'utf8')).toBe('a: 1');
      expect(fs.existsSync(path.join(f.serverDir, 'world', 'stale.txt'))).toBe(false);
      expect(fs.existsSync(path.join(f.serverDir, 'world', '.env'))).toBe(false);
      expect(fs.existsSync(path.join(f.serverDir, 'world', 'escape'))).toBe(false);
      // Paths outside the backup set are untouched.
      expect(fs.readFileSync(path.join(f.serverDir, 'server.properties'), 'utf8')).toBe('motd=changed');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  test('archive of only missing paths is 404; byte cap enforced', () => {
    const f = fixture();
    try {
      expect(() => createBackupArchiveWithin(f.serverDir, ['nope'], f.opts))
        .toThrow(/none of the backup paths/);
      expect(() => createBackupArchiveWithin(f.serverDir, ['world'], { ...f.opts, maxBytes: 1024 }))
        .toThrow(/exceeds/);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  test('corrupt / out-of-scope archive is rejected before live data is touched', async () => {
    const f = fixture();
    try {
      await expect(restoreBackupArchiveWithin(
        f.serverDir, new TextEncoder().encode('not gzip'), ['world'], f.opts)).rejects.toThrow();
      expect(fs.readFileSync(path.join(f.serverDir, 'world', 'level.dat'), 'utf8')).toBe('level-v1');

      // Archive built for plugins must not restore into world-only scope.
      const other = createBackupArchiveWithin(f.serverDir, ['plugins'], f.opts);
      const archive = await collect(other.stream);
      await expect(restoreBackupArchiveWithin(f.serverDir, archive, ['world'], f.opts))
        .rejects.toThrow(/outside backup paths/);
      expect(fs.readFileSync(path.join(f.serverDir, 'world', 'level.dat'), 'utf8')).toBe('level-v1');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  test('B1/B2/B4: multibyte long path round-trips, .envrc skipped, tmp dir 0700', async () => {
    const f = fixture();
    try {
      const longName = `${'ữ'.repeat(50)}.dat`;
      fs.writeFileSync(path.join(f.serverDir, 'world', longName), 'unicode-data');
      fs.writeFileSync(path.join(f.serverDir, 'world', '.envrc'), 'export TOKEN=envrc-secret');
      const result = createBackupArchiveWithin(f.serverDir, ['world'], f.opts);
      const archive = await collect(result.stream);
      expect(gunzipSync(archive).toString('utf8')).not.toContain('envrc-secret');
      fs.rmSync(path.join(f.serverDir, 'world'), { recursive: true });
      await restoreBackupArchiveWithin(f.serverDir, archive, ['world'], f.opts);
      expect(fs.readFileSync(path.join(f.serverDir, 'world', longName), 'utf8'))
        .toBe('unicode-data');
      expect(fs.existsSync(path.join(f.serverDir, 'world', '.envrc'))).toBe(false);
      const tmpMode = fs.statSync(path.join(f.dataDir, '.backup-tmp')).mode & 0o777;
      expect(tmpMode).toBe(0o700);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  test('denylisted subtree is excluded from archive', async () => {
    const f = fixture();
    try {
      fs.mkdirSync(path.join(f.serverDir, 'world', 'private'), { recursive: true });
      fs.writeFileSync(path.join(f.serverDir, 'world', 'private', 'key.txt'), 'k');
      const result = createBackupArchiveWithin(
        f.serverDir, ['world'], { ...f.opts, denylist: ['world/private'] });
      const archive = await collect(result.stream);
      fs.rmSync(path.join(f.serverDir, 'world'), { recursive: true });
      await restoreBackupArchiveWithin(f.serverDir, archive, ['world'], f.opts);
      expect(fs.existsSync(path.join(f.serverDir, 'world', 'private'))).toBe(false);
      expect(fs.readFileSync(path.join(f.serverDir, 'world', 'level.dat'), 'utf8')).toBe('level-v1');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
});

describe('StopSignal for ^C eggs (bughunt14 M3)', () => {
  test('spec sets StopSignal=SIGINT + label only for interrupt eggs', () => {
    const interrupt = normalizeCreateInput({
      egg: { ...bunBotEgg, stopCommand: '^C' }, name: 'bot-int',
      resources: { cpu: 50, ramMb: 512, diskMb: 2048 },
    });
    const spec = buildContainerSpec(interrupt, { serverDir: '/data/bot-int', networkName: null, diskQuota: false }) as any;
    expect(spec.StopSignal).toBe('SIGINT');
    expect(spec.Labels['mica.stop-signal']).toBe('SIGINT');

    const plain = normalizeCreateInput({
      egg: { ...bunBotEgg, stopCommand: 'stop' }, name: 'bot-plain2',
      resources: { cpu: 50, ramMb: 512, diskMb: 2048 },
    });
    const plainSpec = buildContainerSpec(plain, { serverDir: '/data/bot-plain2', networkName: null, diskQuota: false }) as any;
    expect(plainSpec.StopSignal).toBeUndefined();
    expect(plainSpec.Labels['mica.stop-signal']).toBeUndefined();
  });
});

describe('isInterruptStopCommand (provtest 2026-12-26)', () => {
  test('^C is interrupt, not a literal console line', () => {
    expect(isInterruptStopCommand('^C')).toBe(true);
    expect(isInterruptStopCommand(' ^c ')).toBe(true);
    expect(isInterruptStopCommand('^C^C')).toBe(true);
    expect(isInterruptStopCommand('^C ^c')).toBe(true);
    expect(isInterruptStopCommand('stop')).toBe(false);
    expect(isInterruptStopCommand('^C stop')).toBe(false);
    expect(isInterruptStopCommand('quit')).toBe(false);
    expect(isInterruptStopCommand('')).toBe(false);
    expect(isInterruptStopCommand(undefined)).toBe(false);
  });
});
