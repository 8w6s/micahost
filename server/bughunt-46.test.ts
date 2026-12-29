import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Bughunt46: adversarial comp16 file/MySQL/extra-port truth.
 * Comp16 published the truth in the landing FAQ + terms only, while:
 *  H1 the game order header still promised SFTP and no buying path
 *     (customer checkout, public order, session create) disclosed
 *     panel-only files / no MySQL / extra-port limits before payment;
 *  H2 databases/extra-port quotas were still seeded (2 databases,
 *     allocations = egg port count), exposed on the public catalog,
 *     and the admin form claimed they apply at provisioning;
 *  H3 Docker-direct provisioning published only cfg.port/tcp — UDP
 *     primary games and every egg extra port were unreachable, and
 *     a missing cfg.port published nothing;
 *  H4 the agent picked the first TCP port as primary, so UDP-primary
 *     eggs with a TCP extra (Rust+ app, Dynmap) got the wrong
 *     SERVER_PORT/startup port; the panel also hid every published
 *     extra-port mapping, so query/Geyser/Dynmap ports that ARE open
 *     were unusable and the FAQ called them support requests;
 *  H5 Docker-direct file ops exec into the container, so a stopped /
 *     sleeping server's file tab died with a generic 502, and the
 *     1 MB editor cap was nowhere in the published file model.
 */
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

test('H1: game order header does not promise SFTP; buying paths disclose file/MySQL/port truth', () => {
  for (const rel of ['src/lib/locales/customer-vi.ts', 'src/lib/locales/customer-en.ts']) {
    const line = read(rel).split('\n').find((l) => l.includes('gameHeaderSub')) ?? '';
    expect(line).not.toContain('SFTP');
  }
  expect(read('src/lib/locales/surfaces-vi.ts')).toContain('fileShort:');
  expect(read('src/lib/locales/surfaces-en.ts')).toContain('fileShort:');
  expect(read('src/lib/locales/surfaces-vi.ts')).toContain('không kèm MySQL');
  expect(read('src/components/CustomerWorkspace.astro')).toContain('fileShort');
  expect(read('src/pages/order/index.astro')).toContain('fileShort');
  expect(read('src/components/SessionRental.astro')).toContain('fileShort');
});

test('H2: databases/extra-port quotas are not seeded, sold or claimed at provisioning', async () => {
  const { gameDraftProducts } = await import('./games-catalog');
  for (const draft of gameDraftProducts()) {
    expect(draft.databases).toBe(0);
    expect(draft.allocations).toBe(0);
  }
  const { publicCatalogProduct } = await import('./catalog-public');
  const pub = publicCatalogProduct({
    ptero_databases: 2, ptero_allocations: 4, locations: [],
  } as never);
  expect(pub.ptero_databases).toBe(0);
  expect(pub.ptero_allocations).toBe(0);
  for (const rel of ['src/lib/locales/admin-vi.ts', 'src/lib/locales/admin-en.ts']) {
    const hint = read(rel).split('\n').find((l) => l.includes('pteroQuotaHint')) ?? '';
    expect(hint).not.toContain('Áp dụng khi cấp');
    expect(hint).not.toContain('Applied when provisioning');
  }
});

test('H3: Docker-direct provisioning publishes every egg port (UDP included), primary hostPort first', async () => {
  const { provisionDockerContainer } = await import('./docker');
  let createBody: Record<string, any> = {};
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/info') return Response.json({ Driver: 'vfs' });
      if (url.pathname.startsWith('/images/create')) return new Response('{}');
      if (url.pathname === '/networks/create') return Response.json({ Id: 'net1' }, { status: 201 });
      if (url.pathname === '/containers/create') {
        createBody = await req.json() as Record<string, any>;
        return Response.json({ Id: 'c46' }, { status: 201 });
      }
      if (url.pathname.endsWith('/start')) return new Response(null, { status: 204 });
      if (url.pathname.endsWith('/json')) {
        return Response.json({
          Id: 'c46', Name: '/mica-srv46', State: { Status: 'running', Running: true },
          Config: { Image: 'alpine', Labels: { 'mica.managed': 'true' } },
          HostConfig: { Memory: 0 },
          NetworkSettings: {
            IPAddress: '172.20.0.2', Networks: {},
            Ports: {
              '28082/tcp': [{ HostPort: '41082' }],
              '28015/udp': [{ HostPort: '41015' }],
              '28017/udp': [{ HostPort: '41017' }],
            },
          },
        });
      }
      if (url.pathname.endsWith('/stats')) {
        return Response.json({ cpu_stats: {}, precpu_stats: {}, memory_stats: {}, networks: {} });
      }
      return Response.json({ message: 'unhandled' }, { status: 404 });
    },
  });
  try {
    const node = {
      id: 'n46', name: 'test46', driver: 'docker',
      endpoint: `http://127.0.0.1:${server.port}`, auth_token: '',
    } as never;
    const result = await provisionDockerContainer(node, {
      name: 'mica-srv46', image: 'alpine', memoryMb: 512, nanoCpus: 1e9,
      ports: [
        { containerPort: 28015, protocol: 'udp' },
        { containerPort: 28017, protocol: 'udp' },
        { containerPort: 28082, protocol: 'tcp' },
      ],
    } as never);
    expect(Object.keys(createBody.HostConfig.PortBindings).sort())
      .toEqual(['28015/udp', '28017/udp', '28082/tcp']);
    expect(result.hostPort).toBe(41015);
    expect((result as { ports?: unknown }).ports).toContainEqual(
      { containerPort: 28017, protocol: 'udp', hostPort: 41017 },
    );
  } finally {
    server.stop(true);
  }
  // Shop passes the egg port specs on the Docker-direct path too.
  const shop = read('server/shop.ts');
  expect(shop).toContain('ports: dockerPorts');
});

test('H4: agent primary port is the first (primary) spec, not first TCP; panel lists published ports', async () => {
  const { normalizeCreateInput } = await import('../agent/agent');
  const normalized = normalizeCreateInput({
    name: 'srv-rust46',
    egg: {
      schema: 'mica-egg/1', id: 'rust', startup: './RustDedicated -port {{SERVER_PORT}}',
      dockerImages: { default: 'test/rust' }, variables: [],
    },
    resources: { cpu: 200, ramMb: 4096, diskMb: 10240 },
    ports: [
      { containerPort: 28015, protocol: 'udp' },
      { containerPort: 28017, protocol: 'udp' },
      { containerPort: 28082, protocol: 'tcp' },
    ],
    env: {},
  });
  expect(normalized.env.SERVER_PORT).toBe('28015');
  expect(normalized.startup).toContain('-port 28015');
  // Panel allocations carry every published port + protocol.
  expect(read('src/pages/panel/[id].astro')).toContain('status.ports');
  expect(read('src/components/GameServerPanel.astro')).toContain('data-port-list');
  // Published copy: egg ports are open and listed, beyond-egg is the request.
  expect(read('src/lib/locales/vi.ts')).toContain('cổng phụ công khai theo egg');
  expect(read('src/lib/locales/en.ts')).toContain('public egg-declared extra ports');
});

test('H5: stopped Docker-direct file ops fail plain; editor cap published', () => {
  const action = read('src/pages/api/panel/[id]/[action].ts');
  expect(action).toContain('filesNeedRunning');
  expect(read('src/lib/locales/errors-vi.ts')).toContain("'panel.filesNeedRunning'");
  expect(read('src/lib/locales/errors-en.ts')).toContain("'panel.filesNeedRunning'");
  expect(read('src/lib/locales/vi.ts')).toContain('trình sửa tệp mở được tệp tối đa 1 MB');
  expect(read('src/lib/locales/en.ts')).toContain('file editor opens files up to 1 MB');
  expect(read('src/components/GameServerPanel.astro')).toContain('data-files-limit-note');
});
