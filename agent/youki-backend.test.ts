import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_FEATURES, parseContainerRuntime } from './agent';
import { buildOciConfig, writeBundle } from './youki-backend';

describe('parseContainerRuntime (youki opt-in, default unchanged)', () => {
  test('unset/default/runc keep the Docker daemon default', () => {
    expect(parseContainerRuntime(undefined)).toBe('');
    expect(parseContainerRuntime('')).toBe('');
    expect(parseContainerRuntime('default')).toBe('');
    expect(parseContainerRuntime('runc')).toBe('');
  });
  test('youki selects the direct backend; typos fail at startup', () => {
    expect(parseContainerRuntime('youki')).toBe('youki');
    expect(parseContainerRuntime(' YOUKI ')).toBe('youki');
    expect(() => parseContainerRuntime('youk')).toThrow(/MICA_AGENT_CONTAINER_RUNTIME/);
    expect(() => parseContainerRuntime('kata')).toThrow(/MICA_AGENT_CONTAINER_RUNTIME/);
  });
  test('health advertises the container-runtime feature', () => {
    expect(AGENT_FEATURES).toContain('container-runtime');
  });
});

describe('buildOciConfig (VM-proven youki bundle)', () => {
  const cfg = buildOciConfig({
    name: 'smp-1', rootfs: '/opt/rootfs', serverDir: '/data/smp-1',
    mountPoint: '/home/container', cwd: '/home/container',
    args: ['/bin/sh', '-c', 'java -jar server.jar nogui'],
    env: { SERVER_PORT: '25565' }, hostname: 'mica-smp-1',
    jreDir: '/opt/jre25', resolvConf: '/etc/resolv.conf',
  }) as any;

  test('host network, no sysfs, no devices/systemd cgroup', () => {
    const ns = cfg.linux.namespaces.map((n: any) => n.type);
    expect(ns).toEqual(['pid', 'ipc', 'uts', 'mount']); // no network ns
    expect(cfg.mounts.some((m: any) => m.destination === '/sys')).toBe(false);
    expect(cfg.linux.resources).toBeUndefined(); // no devices/cpu cgroup
    expect(cfg.linux.cgroupsPath).toBeUndefined();
  });

  test('readonly rootfs, rw server bind, ro JRE + resolv.conf', () => {
    expect(cfg.root).toEqual({ path: 'rootfs', readonly: true });
    const byDest = Object.fromEntries(cfg.mounts.map((m: any) => [m.destination, m]));
    expect(byDest['/home/container']).toMatchObject({ type: 'bind', source: '/data/smp-1' });
    expect(byDest['/home/container'].options).toContain('rw');
    expect(byDest['/jre'].options).toContain('ro');
    expect(byDest['/etc/resolv.conf'].options).toContain('ro');
    expect(cfg.process.env).toContain('PATH=/jre/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
    expect(cfg.process.noNewPrivileges).toBe(true);
    expect(cfg.annotations['mica.runtime']).toBe('youki');
  });

  test('writeBundle writes config.json + rootfs symlink', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mica-youki-bundle-'));
    const rootfs = path.join(root, 'rootfs-src');
    fs.mkdirSync(rootfs);
    const bundle = path.join(root, 'bundle');
    writeBundle(bundle, {
      name: 'smp-1', rootfs, serverDir: '/data/smp-1',
      mountPoint: '/home/container', cwd: '/home/container',
      args: ['/bin/sh'], env: {}, hostname: 'mica-smp-1',
    });
    const written = JSON.parse(fs.readFileSync(path.join(bundle, 'config.json'), 'utf8'));
    expect(written.hostname).toBe('mica-smp-1');
    expect(fs.readlinkSync(path.join(bundle, 'rootfs'))).toBe(rootfs);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
