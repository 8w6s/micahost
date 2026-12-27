import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isForbiddenPayloadPath } from './micasnap-format';

/**
 * Found by the real-Minecraft .micasnap run (2026-12-27, Paper 26.3):
 * the paper egg installScript still used api.papermc.io/v2, which
 * Paper sunset ("This API version has been sunset"), and `|| true`
 * swallowed the failed download — provisioning reported success with
 * no server.jar. The script must use the Fill v3 API, verify the
 * sha256 Fill publishes, honour SERVER_SOFTWARE, and fail loudly.
 * The same run showed world/session.lock riding inside .micasnap.
 */

const egg = JSON.parse(readFileSync(
  join(import.meta.dir, '..', 'eggs', 'minecraft-paper.mica.json'), 'utf8'));
/* Assertions run on executable lines only (comments explain history). */
const script: string = (egg.installScript as string)
  .split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');

test('paper egg installScript uses Fill v3, not the sunset v2 API', () => {
  expect(script).not.toContain('api.papermc.io/v2');
  expect(script).toContain('fill.papermc.io/v3/projects/');
  /* Bughunt37: builds/latest can be ALPHA/BETA; stable channel only. */
  expect(script).not.toContain('/builds/latest');
  expect(script).toContain('builds?channel=STABLE&limit=1');
});

test('paper egg installScript verifies sha256 and fails loudly', () => {
  expect(script).toContain('set -eu');
  expect(script).toContain('sha256sum -c -');
  /* No error-swallowing on the download path. */
  expect(script).not.toContain('|| true');
  expect(script).toContain('[ ! -s "$TMP" ]');
});

test('paper egg installScript honours SERVER_SOFTWARE', () => {
  expect(script).toContain('SERVER_SOFTWARE');
  expect(script).toContain('paper|folia');
  expect(script).toContain('api.purpurmc.org/v2/purpur/');
});

test('session.lock never rides in a .micasnap payload', () => {
  expect(isForbiddenPayloadPath('world/session.lock')).toBe(true);
  expect(isForbiddenPayloadPath('world/dimensions/minecraft/overworld/session.lock')).toBe(true);
  expect(isForbiddenPayloadPath('SESSION.LOCK')).toBe(true);
  expect(isForbiddenPayloadPath('world/level.dat')).toBe(false);
  expect(isForbiddenPayloadPath('plugins/Chunky/config.yml')).toBe(false);
});

/**
 * Sato-side correction (2026-12-27): Purpur's downloads API publishes
 * an MD5 checksum (not SHA-256), and "latest" must resolve through
 * metadata.current — the last versions[] element can be a newer alpha
 * (26.4.1 while current is 26.3). Fill downloads can carry several
 * artifacts; url+sha256 must come from downloads."server:default"
 * exactly, as a pair. These run the real installScript under sh with
 * a stubbed wget serving fixtures.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync as readFs, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const JAR = Buffer.from('PK\x03\x04mica-fixture-jar');
const JAR_SHA256 = createHash('sha256').update(JAR).digest('hex');
const JAR_MD5 = createHash('md5').update(JAR).digest('hex');

function runInstall(env: Record<string, string>, routes: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'mica-egg-install-'));
  const serverDir = join(root, 'server');
  const binDir = join(root, 'bin');
  spawnSync('mkdir', ['-p', serverDir, binDir]);
  writeFileSync(join(serverDir, 'server.jar'), 'PK-old-jar');
  const routesFile = join(root, 'routes.json');
  writeFileSync(routesFile, JSON.stringify(routes));
  const logFile = join(root, 'wget.log');
  writeFileSync(join(binDir, 'wget'), `#!/bin/sh
echo "$@" >> "${logFile}"
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -O) out="$2"; shift 2 ;;
    -qO-) out="-"; shift ;;
    -U) shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
body=$(ROUTES="${routesFile}" URL="$url" bun -e 'const r=JSON.parse(require("fs").readFileSync(process.env.ROUTES,"utf8")); const v=r[process.env.URL]; if(v===undefined) process.exit(3); process.stdout.write(v)')
[ $? -eq 0 ] || exit 3
if [ "$out" = "-" ]; then printf '%s' "$body"; else printf '%s' "$body" > "$out"; fi
`);
  chmodSync(join(binDir, 'wget'), 0o755);
  const scriptPath = join(root, 'install.sh');
  writeFileSync(scriptPath, (egg.installScript as string).replace('cd /mnt/server', `cd "${serverDir}"`));
  const run = spawnSync('sh', [scriptPath], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, SERVER_JARFILE: 'server.jar', ...env },
  });
  const jar = readFs(join(serverDir, 'server.jar'), 'utf8');
  const log = (() => { try { return readFs(logFile, 'utf8'); } catch { return ''; } })();
  rmSync(root, { recursive: true, force: true });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, jar, log };
}

test('Fill parsing locks downloads."server:default" in a multi-artifact build', () => {
  const wrongSha = createHash('sha256').update('mappings').digest('hex');
  const meta = JSON.stringify([{
    id: 255, channel: 'STABLE',
    downloads: {
      'server:mojang-mappings': {
        name: 'mappings.txt', checksums: { sha256: wrongSha },
        url: 'https://fill.example/mappings.txt',
      },
      'server:default': {
        name: 'paper-26.3-255.jar', checksums: { sha256: JAR_SHA256 },
        url: 'https://fill.example/paper.jar',
      },
      'server:bundler': {
        name: 'bundler.jar', checksums: { sha256: wrongSha },
        url: 'https://fill.example/bundler.jar',
      },
    },
  }]);
  const r = runInstall(
    { SERVER_SOFTWARE: 'paper', MINECRAFT_VERSION: '26.3' },
    {
      'https://fill.papermc.io/v3/projects/paper/versions/26.3/builds?channel=STABLE&limit=1': meta,
      'https://fill.example/paper.jar': JAR.toString('latin1'),
    },
  );
  expect(r.status).toBe(0);
  expect(r.jar).toBe(JAR.toString('latin1'));
  expect(r.log).not.toContain('mappings.txt');
  expect(r.log).not.toContain('bundler.jar');
});

const purpurRoutes = (buildMeta: object) => ({
  'https://api.purpurmc.org/v2/purpur': JSON.stringify({
    project: 'purpur', metadata: { current: '26.3' },
    versions: ['1.21.11', '26.2', '26.3', '26.4', '26.4.1'],
  }),
  'https://api.purpurmc.org/v2/purpur/26.3': JSON.stringify({
    project: 'purpur', version: '26.3',
    builds: { latest: '2662', all: ['2661', '2662'] },
  }),
  'https://api.purpurmc.org/v2/purpur/26.3/2662': JSON.stringify(buildMeta),
  'https://api.purpurmc.org/v2/purpur/26.3/2662/download': JAR.toString('latin1'),
});

test('Purpur latest resolves metadata.current, verifies MD5, replaces jar', () => {
  const r = runInstall(
    { SERVER_SOFTWARE: 'purpur', MINECRAFT_VERSION: 'latest' },
    purpurRoutes({
      project: 'purpur', version: '26.3', build: '2662',
      result: 'SUCCESS', md5: JAR_MD5,
    }),
  );
  expect(r.status).toBe(0);
  expect(r.jar).toBe(JAR.toString('latin1'));
  /* Never the alpha tail of versions[]. */
  expect(r.log).not.toContain('26.4');
  expect(r.log).toContain('/v2/purpur/26.3/2662/download');
});

test('Purpur pinned version is used as-is (no latest lookup)', () => {
  const routes = purpurRoutes({
    project: 'purpur', version: '26.3', build: '2662',
    result: 'SUCCESS', md5: JAR_MD5,
  });
  delete (routes as Record<string, string>)['https://api.purpurmc.org/v2/purpur'];
  const r = runInstall({ SERVER_SOFTWARE: 'purpur', MINECRAFT_VERSION: '26.3' }, routes);
  expect(r.status).toBe(0);
  expect(r.jar).toBe(JAR.toString('latin1'));
});

test('Purpur MD5 mismatch fails clearly and keeps the old jar', () => {
  const r = runInstall(
    { SERVER_SOFTWARE: 'purpur', MINECRAFT_VERSION: 'latest' },
    purpurRoutes({
      project: 'purpur', version: '26.3', build: '2662', result: 'SUCCESS',
      md5: createHash('md5').update('other').digest('hex'),
    }),
  );
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain('MD5 không khớp');
  expect(r.jar).toBe('PK-old-jar');
});

test('Purpur non-SUCCESS build is never downloaded', () => {
  const r = runInstall(
    { SERVER_SOFTWARE: 'purpur', MINECRAFT_VERSION: 'latest' },
    purpurRoutes({
      project: 'purpur', version: '26.3', build: '2662',
      result: 'FAILURE', md5: JAR_MD5,
    }),
  );
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain('result=FAILURE');
  expect(r.log).not.toContain('/download');
  expect(r.jar).toBe('PK-old-jar');
});
