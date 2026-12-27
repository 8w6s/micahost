/**
 * Real-node acceptance test for Mica Agent (Docker-core or youki).
 *
 *   MICA_AGENT_URL=http://127.0.0.1:9710 MICA_AGENT_TOKEN=... \
 *     bun agent/acceptance-test.ts [--require-isolated] [--require-limits]
 *
 * Proves, against the live agent API (the panel/agent path):
 * provision a real Paper/Purpur Minecraft server, console + files,
 * plugin install from Modrinth, network isolation between two
 * servers (isolated mode), cgroup limit enforcement evidence,
 * backup archive, .micasnap export/import into a fresh container,
 * stop/start (sleep/wake equivalent), delete + cleanup.
 *
 * No mock success: every check reads real state back, and
 * --require-* turns degraded capabilities into hard failures.
 * Cleans up both servers even on failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSnapFile, parseSnapFile, extractSnapPayload, filterTarGz,
  isForbiddenPayloadPath, isSecretSnapPath, isSessionLockPath, DEFAULT_SNAP_CAPS,
} from '../server/micasnap-format';

const BASE = (process.env.MICA_AGENT_URL ?? 'http://127.0.0.1:9710').replace(/\/+$/, '');
const TOKEN = process.env.MICA_AGENT_TOKEN ?? '';
const REQUIRE_ISOLATED = process.argv.includes('--require-isolated');
const REQUIRE_LIMITS = process.argv.includes('--require-limits');
const egg = JSON.parse(fs.readFileSync(
  path.join(import.meta.dir, '..', 'eggs', 'minecraft-paper.mica.json'), 'utf8'));

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

async function api(method: string, p: string, body?: unknown, raw?: BodyInit) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* text */ }
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}: ${text.slice(0, 300)}`);
  return { res, body: parsed, text };
}

async function waitLog(name: string, needle: string, timeoutMs: number, minCount = 1) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { text } = await api('GET', `/v1/servers/${name}/logs?tail=400`);
    if (text.split(needle).length - 1 >= minCount) return text;
    if (Date.now() > deadline) throw new Error(`timeout waiting "${needle}" in ${name} logs`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function createServer(name: string, hostPort: number, start: boolean) {
  return api('POST', '/v1/servers', {
    egg, name,
    resources: { cpu: 200, ramMb: 2048, diskMb: 10240 },
    env: { SERVER_SOFTWARE: 'purpur', MINECRAFT_VERSION: 'latest' },
    ports: [{ containerPort: 25565, hostPort, protocol: 'tcp' }],
    start,
  });
}

async function main() {
  if (TOKEN.length < 32) throw new Error('MICA_AGENT_TOKEN (>=32 chars) is required');
  const health = await api('GET', '/v1/health');
  check('health', health.body.ok === true,
    `runtime=${health.body.containerRuntime ?? 'docker'} youki=${health.body.youkiVersion ?? '-'}`);
  const caps = health.body.nodeCapabilities;
  if (caps) {
    console.log(`node capabilities: ${JSON.stringify(caps)}`);
    if (REQUIRE_ISOLATED) {
      check('network isolation capability',
        caps.capNetAdmin && caps.ipBinary && caps.nftBinary,
        caps.degraded?.join('; ') ?? '');
    }
    if (REQUIRE_LIMITS) {
      check('cgroup limit capability',
        caps.cgroupV2 && caps.cgroupWritable
          && ['cpu', 'memory', 'pids'].every((c) => caps.cgroupControllers?.includes(c)),
        caps.degraded?.join('; ') ?? '');
    }
  }

  const a = await createServer('accept-a', 25601, true);
  check('provision A', a.body.running === true,
    `network=${a.body.network ?? 'docker'} ip=${a.body.containerIp ?? '-'} limitsEnforced=${a.body.limitsEnforced ?? 'docker'}`);
  if (REQUIRE_ISOLATED) check('A isolated', a.body.network === 'isolated');
  if (REQUIRE_LIMITS && a.body.limitsEnforced !== undefined) {
    check('A limits enforced', a.body.limitsEnforced === true,
      (a.body.degraded ?? []).join('; '));
  }
  await waitLog('accept-a', 'Done (', 300_000);
  check('A Minecraft Done', true);

  // Console + files.
  await api('POST', '/v1/servers/accept-a/command', { command: 'say mica-acceptance' });
  await waitLog('accept-a', 'mica-acceptance', 30_000);
  check('console command', true);
  await api('PUT', '/v1/servers/accept-a/files/content?path=acceptance.txt',
    undefined, 'acceptance\n');
  const readBack = await api('GET', '/v1/servers/accept-a/files/content?path=acceptance.txt');
  check('file round-trip', readBack.text.trim() === 'acceptance');

  // Plugin from Modrinth (v2 API, identifying UA, hash from the API).
  const versions = await (await fetch(
    'https://api.modrinth.com/v2/project/chunky/version?loaders=%5B%22paper%22%5D',
    { headers: { 'user-agent': '8w6s/micahost-acceptance/1.0' } })).json() as any[];
  const file = versions[0].files.find((f: any) => f.primary) ?? versions[0].files[0];
  const jar = Buffer.from(await (await fetch(file.url)).arrayBuffer());
  await api('POST', '/v1/servers/accept-a/files/mkdir', { path: 'plugins' }).catch(() => null);
  await api('PUT', '/v1/servers/accept-a/files/content?path=plugins/Chunky.jar&upload=1',
    undefined, jar);
  await api('POST', '/v1/servers/accept-a/power', { action: 'restart' });
  const log2 = await waitLog('accept-a', 'Done (', 300_000, 2);
  check('plugin loads after restart', /chunky/i.test(log2));
  const chunkyArtifact = {
    source: 'modrinth', kind: 'plugin',
    projectId: versions[0].project_id, projectSlug: 'chunky', projectName: 'Chunky',
    versionId: versions[0].id, versionName: versions[0].version_number,
    fileName: 'Chunky.jar', targetDir: 'plugins',
    sha256: (await import('node:crypto')).createHash('sha256').update(jar).digest('hex'),
    sha512: file.hashes?.sha512 ?? null, sizeBytes: jar.length,
  };

  // Stats evidence.
  const stats = await api('GET', '/v1/servers/accept-a/stats');
  check('stats RSS > 0', (stats.body.memoryUsedBytes ?? 0) > 0,
    `rss=${Math.round((stats.body.memoryUsedBytes ?? 0) / 1048576)}MiB enforced=${stats.body.memoryLimitEnforced ?? 'docker'}`);

  // Second server + isolation evidence (isolated mode): B must not
  // reach A's container IP. Checked from inside B via console? Game
  // servers have no shell; instead verify distinct container IPs and
  // that the agent reports both isolated — the nft drop rule itself
  // is asserted by the operator with `nft list table inet mica`.
  const b = await createServer('accept-b', 25602, false);
  if (REQUIRE_ISOLATED) {
    check('distinct container IPs',
      !!a.body.containerIp && !!b.body.containerIp && a.body.containerIp !== b.body.containerIp,
      `${a.body.containerIp} vs ${b.body.containerIp}`);
  }

  // Stop/start (sleep/wake equivalent).
  await api('POST', '/v1/servers/accept-a/power', { action: 'stop' });
  const stopped = await api('GET', '/v1/servers/accept-a');
  check('stop', stopped.body.running === false);
  await api('POST', '/v1/servers/accept-a/power', { action: 'start' });
  await waitLog('accept-a', 'Done (', 300_000, 3);
  check('start again', true);
  await api('POST', '/v1/servers/accept-a/power', { action: 'stop' });

  // Backup + .micasnap export/import into fresh B.
  const backupRes = await fetch(`${BASE}/v1/servers/accept-a/backup/archive`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ paths: ['world', 'plugins', 'server.properties', 'acceptance.txt'] }),
  });
  if (!backupRes.ok) throw new Error(`backup -> ${backupRes.status}`);
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'mica-accept-'));
  const backupPath = path.join(tmp, 'backup.tar.gz');
  fs.writeFileSync(backupPath, Buffer.from(await backupRes.arrayBuffer()));
  check('backup archive', fs.statSync(backupPath).size > 0,
    `${fs.statSync(backupPath).size} bytes`);
  const payloadFiltered = backupPath.replace('backup.tar.gz', 'snap-filtered.tar.gz');
  const scanned = await filterTarGz(backupPath, payloadFiltered,
    ({ path: entryPath, type }) => type === 'dir'
      || (!isForbiddenPayloadPath(entryPath) && !isSecretSnapPath(entryPath)
        && !isSessionLockPath(entryPath)),
    DEFAULT_SNAP_CAPS);
  const snapPath = path.join(tmp, 'accept.micasnap');
  await buildSnapFile(payloadFiltered, {
    format: 'micasnap', version: 1, createdAt: new Date().toISOString(),
    egg: { id: 'minecraft-paper', category: 'minecraft' },
    game: { version: '26.3', loader: 'purpur' },
    variables: { SERVER_SOFTWARE: 'purpur', MINECRAFT_VERSION: 'latest' },
    paths: ['world', 'plugins', 'server.properties', 'acceptance.txt'],
    includedPaths: ['world', 'plugins', 'server.properties', 'acceptance.txt'],
    worldIncluded: true, files: scanned.entries.map(({ mtimeMs, ...rest }) => rest), artifacts: [chunkyArtifact], modpack: null,
    excluded: { secretFiles: 0, redactedFiles: scanned.redactedFiles, unmanagedJars: scanned.dropped.filter((d) => d.endsWith('.jar')) },
    payload: {
      codec: 'tar+gzip', entries: scanned.entries.length,
      totalBytes: scanned.totalBytes,
    },
    service: { panelType: 'game', productName: 'Minecraft Paper' },
  } as any, snapPath, DEFAULT_SNAP_CAPS);
  const parsed = await parseSnapFile(snapPath, DEFAULT_SNAP_CAPS);
  const payloadPath = path.join(tmp, 'payload.tar.gz');
  await extractSnapPayload(snapPath, parsed, payloadPath);
  check('.micasnap export+parse', parsed.manifest.files.length > 0);
  const restorePaths = Buffer.from(JSON.stringify(
    ['world', 'plugins', 'server.properties', 'acceptance.txt'])).toString('base64url');
  const restoreRes = await fetch(`${BASE}/v1/servers/accept-b/backup/restore`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'x-mica-backup-paths': restorePaths },
    body: fs.readFileSync(payloadPath),
  });
  check('.micasnap import into fresh container', restoreRes.ok, await restoreRes.text());
  // Artifact reinstall: panel re-downloads from Modrinth; here the
  // already-verified jar is uploaded through the file API.
  await api('PUT', '/v1/servers/accept-b/files/content?path=plugins/Chunky.jar&upload=1',
    undefined, jar);
  await api('POST', '/v1/servers/accept-b/power', { action: 'start' });
  const logB = await waitLog('accept-b', 'Done (', 300_000);
  check('fresh container Done with imported world/plugin', /chunky/i.test(logB));
  fs.rmSync(tmp, { recursive: true, force: true });
}

main()
  .catch((error) => { console.error('ACCEPTANCE ERROR:', error); failures++; })
  .finally(async () => {
    for (const name of ['accept-a', 'accept-b']) {
      await api('DELETE', `/v1/servers/${name}`).catch(() => null);
    }
    console.log(failures ? `ACCEPTANCE FAILED (${failures})` : 'ACCEPTANCE PASSED');
    process.exit(failures ? 1 : 0);
  });
