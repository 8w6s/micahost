/**
 * End-to-end smoke test for Mica Agent against a Docker daemon (or the
 * mock Engine API). Not part of `bun test`; run manually:
 *
 *   MOCK_DOCKER_PORT=23751 MOCK_DOCKER_ROOT=/tmp/mockdocker-agent/containers \
 *     bun /tmp/mockdocker/engine.ts &
 *   MICA_AGENT_TOKEN=$(openssl rand -hex 32) \
 *   MICA_AGENT_PORT=9711 MICA_AGENT_DATA_DIR=/tmp/mica-agent-data \
 *   MICA_DOCKER_HTTP=http://127.0.0.1:23751 bun agent/agent.ts &
 *   MICA_AGENT_TOKEN=<same> MICA_AGENT_URL=http://127.0.0.1:9711 \
 *   MICA_DOCKER_HTTP=http://127.0.0.1:23751 bun agent/smoke-test.ts
 *
 * Creates a bun-bot server, writes its entry file through the file API,
 * starts it, checks logs/HTTP/stats, then deletes it. Also creates a
 * minecraft-paper server (not started) to verify templates + startup
 * substitution, and exercises keepFiles delete/recreate.
 */
import fs from 'node:fs';
import path from 'node:path';

const AGENT = (process.env.MICA_AGENT_URL ?? 'http://127.0.0.1:9711').replace(/\/+$/, '');
const TOKEN = process.env.MICA_AGENT_TOKEN ?? '';
const DOCKER = (process.env.MICA_DOCKER_HTTP ?? '').replace(/\/+$/, '');
if (TOKEN.length < 32) {
  console.error('MICA_AGENT_TOKEN (>=32 chars) is required');
  process.exit(2);
}

let failures = 0;
function check(label: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

async function agent(pathname: string, init?: RequestInit): Promise<Response> {
  return fetch(`${AGENT}${pathname}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, ...(init?.headers ?? {}) },
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const bunBot = JSON.parse(fs.readFileSync(path.join(import.meta.dir, '..', 'eggs', 'bun-bot.mica.json'), 'utf8'));
const paper = JSON.parse(fs.readFileSync(path.join(import.meta.dir, '..', 'eggs', 'minecraft-paper.mica.json'), 'utf8'));
const suffix = Math.random().toString(36).slice(2, 8);
const botName = `smoke-bot-${suffix}`;
const paperName = `smoke-paper-${suffix}`;

// 1. Auth + health
check('unauthorized rejected', (await fetch(`${AGENT}/v1/health`)).status === 401);
const health = await agent('/v1/health').then((r) => r.json()) as any;
check('health ok + docker ping', health.ok === true, JSON.stringify(health).slice(0, 160));

// 2. Create bun-bot (not started yet so we can write its entry file)
const createdRes = await agent('/v1/servers', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    egg: bunBot,
    name: botName,
    resources: { cpu: 50, ramMb: 512, diskMb: 2048 },
    ports: [{ containerPort: 3000 }],
    start: false,
  }),
});
const created = await createdRes.json() as any;
check('create bun-bot server', createdRes.status === 201 && !!created.id, JSON.stringify(created).slice(0, 200));
check('dedicated network reported', created.network === `mica-${botName}`, created.network);
const botId: string = created.id;

// 3. File API: write entry + nested file, list, read back, abuse cases
const entry = [
  'const port = Number(process.env.SERVER_PORT || 3000);',
  'Bun.serve({ port, fetch: () => new Response("mica-smoke-ok") });',
  'console.log("ready on " + port);',
  '',
].join('\n');
const put = await agent(`/v1/servers/${botId}/files/content?path=${encodeURIComponent('index.ts')}`, {
  method: 'PUT', body: entry,
});
check('file write index.ts', put.status === 200, await put.clone().text().then((t) => t.slice(0, 120)));
const putNested = await agent(`/v1/servers/${botId}/files/content?path=${encodeURIComponent('data/config.txt')}`, {
  method: 'PUT', body: 'nested=1\n',
});
check('file write nested (mkdir -p)', putNested.status === 200);
const list = await agent(`/v1/servers/${botId}/files?path=.`).then((r) => r.json()) as any;
check('file list', list.entries?.some((e: any) => e.name === 'index.ts' && e.type === 'file')
  && list.entries?.some((e: any) => e.name === 'data' && e.type === 'dir'), JSON.stringify(list).slice(0, 200));
const readBack = await agent(`/v1/servers/${botId}/files/content?path=index.ts`).then((r) => r.text());
check('file read round-trip', readBack === entry);
const traversal = await agent(`/v1/servers/${botId}/files/content?path=${encodeURIComponent('../.meta/x.json')}`);
check('path traversal rejected', traversal.status === 400, `status ${traversal.status}`);
const oversize = await agent(`/v1/servers/${botId}/files/content?path=big.bin`, {
  method: 'PUT', body: new Uint8Array(1024 * 1024 + 1),
});
check('oversize write rejected (1MB cap)', oversize.status === 413, `status ${oversize.status}`);

// 4. Power start, logs, real HTTP on the allocated host port, stats
const power = await agent(`/v1/servers/${botId}/power`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start' }),
});
check('power start', power.status === 200);
const info = await agent(`/v1/servers/${botId}`).then((r) => r.json()) as any;
const hostPort = info.ports?.find((p: any) => p.containerPort === 3000)?.hostPort;
check('inspect running + host port', info.running === true && !!hostPort, JSON.stringify(info).slice(0, 200));

let logs = '';
for (let i = 0; i < 20 && !logs.includes('ready on'); i++) {
  await sleep(500);
  logs = await agent(`/v1/servers/${botId}/logs?tail=50`).then((r) => r.text());
}
check('logs contain startup ready line', logs.includes('ready on'), logs.trim().split('\n').at(-1) ?? '');
check('logs capped at 256KB', new TextEncoder().encode(logs).length <= 256 * 1024);

let httpBody = '';
for (let i = 0; i < 10 && httpBody !== 'mica-smoke-ok'; i++) {
  httpBody = await fetch(`http://127.0.0.1:${hostPort}/`).then((r) => r.text()).catch(() => '');
  if (httpBody !== 'mica-smoke-ok') await sleep(500);
}
check('server reachable on host port', httpBody === 'mica-smoke-ok', `port ${hostPort} body=${httpBody}`);

const stats = await agent(`/v1/servers/${botId}/stats`).then((r) => r.json()) as any;
check('stats shape', stats.running === true && typeof stats.cpuPercent === 'number'
  && stats.memoryLimitBytes === 512 * 1024 * 1024 && typeof stats.networkRxBytes === 'number',
  JSON.stringify(stats).slice(0, 200));

// 5. Verify the exact container spec the daemon received (mock only)
if (DOCKER) {
  const raw = await fetch(`${DOCKER}/containers/${botId}/json`).then((r) => r.json()) as any;
  check('daemon spec: caps/quota/log-rotation/stdin/bind',
    raw.HostConfig?.CapDrop?.includes('ALL')
    && raw.HostConfig?.SecurityOpt?.includes('no-new-privileges:true')
    && raw.HostConfig?.PidsLimit === 512
    && raw.HostConfig?.NanoCpus === 500_000_000
    && raw.HostConfig?.LogConfig?.Config?.['max-size'] === '10m'
    && raw.HostConfig?.LogConfig?.Config?.['max-file'] === '3'
    && raw.Config?.OpenStdin === true && raw.Config?.AttachStdin === true
    && raw.HostConfig?.NetworkMode === `mica-${botName}`
    && String(raw.HostConfig?.Binds?.[0] ?? '').endsWith(':/home/container')
    && raw.Config?.Cmd?.[0] === 'bun run index.ts',
    JSON.stringify(raw.HostConfig).slice(0, 240));
}

// 6. Stop + delete (files removed)
await agent(`/v1/servers/${botId}/power`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop' }),
});
const deleted = await agent(`/v1/servers/${botId}`, { method: 'DELETE' }).then((r) => r.json()) as any;
check('delete server', deleted.ok === true && deleted.filesKept === false);
check('deleted server gone', (await agent(`/v1/servers/${botId}`)).status === 404);

// 7. Minecraft Paper egg: templates + startup substitution, keepFiles flow
const paperRes = await agent('/v1/servers', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    egg: paper,
    name: paperName,
    resources: { cpu: 100, ramMb: 2048, diskMb: 10240 },
    ports: [{ containerPort: 25565 }, { containerPort: 25565, protocol: 'udp' }, { containerPort: 8123 }],
    start: false,
  }),
});
const paperCreated = await paperRes.json() as any;
check('create minecraft-paper server', paperRes.status === 201 && paperCreated.ports?.length === 3,
  JSON.stringify(paperCreated).slice(0, 200));
const eula = await agent(`/v1/servers/${paperCreated.id}/files/content?path=eula.txt`).then((r) => r.text());
check('egg template eula.txt written', eula === 'eula=true\n');
if (DOCKER) {
  const raw = await fetch(`${DOCKER}/containers/${paperCreated.id}/json`).then((r) => r.json()) as any;
  check('paper startup substituted', String(raw.Config?.Cmd?.[0] ?? '').includes('-jar server.jar nogui'),
    String(raw.Config?.Cmd?.[0] ?? ''));
}
const kept = await agent(`/v1/servers/${paperCreated.id}?keepFiles=1`, { method: 'DELETE' }).then((r) => r.json()) as any;
check('delete with keepFiles', kept.ok === true && kept.filesKept === true);
const recreatedRes = await agent('/v1/servers', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    egg: paper, name: paperName,
    resources: { cpu: 100, ramMb: 2048, diskMb: 10240 },
    ports: [{ containerPort: 25565 }], start: false,
  }),
});
const recreated = await recreatedRes.json() as any;
check('recreate same name after keepFiles', recreatedRes.status === 201, JSON.stringify(recreated).slice(0, 160));
const eula2 = await agent(`/v1/servers/${recreated.id}/files/content?path=eula.txt`).then((r) => r.text());
check('kept files survive recreate', eula2 === 'eula=true\n');
await agent(`/v1/servers/${recreated.id}`, { method: 'DELETE' });

console.log(failures ? `\n${failures} FAILURES` : '\nALL PASS');
process.exit(failures ? 1 : 0);
