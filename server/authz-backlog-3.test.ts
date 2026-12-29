import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';

/**
 * Authz backlog round 3: startup-template fail-closed, shared
 * dangerous-env blocklist, per-service generated egg passwords,
 * provision image gate, supply-chain pins, SQLite rate limiter.
 */

const dir = mkdtempSync(join(tmpdir(), 'micahost-authz3-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const agent = await import('../agent/agent');
const { substituteStartupCommand, assertSafeStartupTemplate } = await import('./startup-quote');
const { isDangerousEnvKey } = await import('./dangerous-env');
const { isBlockedCodeEnvKey } = await import('./code-hosting');
const { validateMicaEgg } = await import('./mica-egg');
const { gameEggById } = await import('./games-catalog');
const { assertProvisionImageAllowed } = await import('./image-pinning');
const { SqliteRateLimiter, paymentWebhookRateLimited } = await import('./rate-limit');
const db = accounts.database();
db.run('PRAGMA foreign_keys = OFF');

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('1. startup template fail-closed', () => {
  const bypasses = [
    'echo $(cat {{SECRET_FILE}})',
    'echo `cat {{SECRET_FILE}}`',
    'echo "$(echo {{NAME}})"',
    'run $(({{PORT}} + 1))',
    'run $(( {{PORT}} ))',
    '(( x = {{PORT}} ))',
    'cat <<EOF\n{{NAME}}\nEOF',
    'cat <<-EOF\n\t{{NAME}}\n\tEOF',
    'diff <(echo {{NAME}}) file',
  ];
  test('placeholder in $()/backtick/arithmetic/unquoted heredoc refused (server + agent)', () => {
    for (const template of bypasses) {
      expect(() => assertSafeStartupTemplate(template), template).toThrow(/unsafe/);
      expect(() => substituteStartupCommand(template, { NAME: 'x', PORT: '1', SECRET_FILE: 'f' }), template)
        .toThrow(/unsafe/);
      expect(() => agent.substituteStartup(template, { NAME: 'x', PORT: '1', SECRET_FILE: 'f' }), template)
        .toThrow(/unsafe/);
    }
  });
  test('ordinary templates still pass', () => {
    const ok = [
      './server -port {{SERVER_PORT}} -name "{{SERVER_NAME}}"',
      "run '{{MAIN_FILE}}'",
      'LD_LIBRARY_PATH=. ./bedrock_server',
      'echo $(date) && run {{MAIN_FILE}}',
      'echo $((1 + 2)) && run {{MAIN_FILE}}',
      "cat <<'EOF'\n{{NAME}}\nEOF\nrun {{MAIN_FILE}}",
      '(echo {{NAME}})',
    ];
    for (const template of ok) {
      expect(() => assertSafeStartupTemplate(template), template).not.toThrow();
    }
    expect(substituteStartupCommand('run "{{NAME}}"', { NAME: 'a b' })).toBe(`run ""'a b'""`);
  });
  test('saveCatalogProduct refuses unsafe startup; agent normalize refuses too', () => {
    expect(() => shop.saveCatalogProduct({
      kind: 'hosting', panelType: 'game', name: 'Unsafe Game', cpu: '1 vCPU',
      ram: '1 GB', disk: '10 GB', useCase: 'test unsafe startup', price: 0,
      enabled: false, selectedLocations: [],
      provisionConfig: { startup: 'echo $(id {{NAME}})' },
    })).toThrow(/unsafe/);
    expect(() => agent.normalizeCreateInput({
      name: 'unsafe-1',
      egg: {
        schema: 'mica-egg/1', id: 't', dockerImages: { d: `alpine:3.19@${DIGEST}` },
        startup: 'echo $(({{PORT}}+1))', variables: [],
      },
      env: { PORT: '1' },
      resources: { cpu: 100, ramMb: 512 },
      ports: [],
    })).toThrow(/unsafe/);
  });
});

describe('2. dangerous env blocklist', () => {
  const blocked = [
    'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'JAVA_TOOL_OPTIONS',
    '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'CLASSPATH', 'RUBYOPT', 'RUBYLIB',
    'PERL5OPT', 'PERL5LIB', 'ZDOTDIR', 'PROMPT_COMMAND', 'OPENSSL_CONF',
    'GIT_SSH_COMMAND', 'NPM_CONFIG_REGISTRY', 'NODE_OPTIONS', 'LD_PRELOAD',
    'DYLD_INSERT_LIBRARIES', 'BUN_CONFIG_VERBOSE_FETCH', 'PATH', 'HOME',
  ];
  test('shared list blocks loader hooks everywhere', () => {
    for (const key of blocked) {
      expect(isDangerousEnvKey(key), key).toBe(true);
      expect(isBlockedCodeEnvKey(key), key).toBe(true);
      expect(agent.isDangerousEnvKey(key), key).toBe(true);
    }
    for (const key of ['SERVER_NAME', 'MAX_PLAYERS', 'PYTHONUNBUFFERED', 'DISCORD_TOKEN']) {
      expect(isDangerousEnvKey(key), key).toBe(false);
    }
  });
  test('no repo egg declares a blocked variable', () => {
    const eggsDir = join(import.meta.dir, '..', 'eggs');
    for (const file of readdirSync(eggsDir).filter((f) => f.endsWith('.mica.json'))) {
      const egg = JSON.parse(readFileSync(join(eggsDir, file), 'utf8'));
      for (const variable of egg.variables ?? []) {
        expect(isDangerousEnvKey(variable.envVariable), `${file}:${variable.envVariable}`)
          .toBe(false);
      }
    }
  });
  test('agent strips dangerous-only env, throws on blocked keys (round5), installer strips both', () => {
    const n = agent.normalizeCreateInput({
      name: 'env-1',
      egg: {
        schema: 'mica-egg/1', id: 't', dockerImages: { d: `alpine:3.19@${DIGEST}` },
        startup: 'run',
        variables: [
          { envVariable: 'CLASSPATH', defaultValue: '/tmp/evil', rules: 'nullable|string' },
          { envVariable: 'SERVER_NAME', defaultValue: 'ok', rules: 'nullable|string' },
        ],
      },
      env: { OPENSSL_CONF: '/tmp/evil.cnf', PROMPT_COMMAND: 'id', MOTD: 'hi' },
      resources: { cpu: 100, ramMb: 512 },
      ports: [],
    });
    expect(n.env.CLASSPATH).toBeUndefined();
    expect(n.env.OPENSSL_CONF).toBeUndefined();
    expect(n.env.PROMPT_COMMAND).toBeUndefined();
    // Round5 blocked keys fail closed instead of stripping silently.
    expect(() => agent.normalizeCreateInput({
      name: 'env-2',
      egg: {
        schema: 'mica-egg/1', id: 't', dockerImages: { d: `alpine:3.19@${DIGEST}` },
        startup: 'run',
        variables: [{ envVariable: 'PYTHONPATH', defaultValue: '/tmp/evil', rules: 'nullable|string' }],
      },
      env: {}, resources: { cpu: 100, ramMb: 512 }, ports: [],
    })).toThrow(/not allowed/);
    expect(n.env.SERVER_NAME).toBe('ok');
    expect(n.env.MOTD).toBe('hi');
    const installer = agent.installerEnv({
      PYTHONPATH: '/tmp/evil', GIT_SSH_COMMAND: 'id', DISCORD_TOKEN: 'x', MOTD: 'hi',
    });
    expect(installer).toEqual({ MOTD: 'hi' });
  });
});

describe('3. per-service generated egg passwords', () => {
  const ownerId = Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, 0)',
  ).run('owner-authz3@example.com', 'test', 'customer').lastInsertRowid);
  const insertService = (id: string) => {
    db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind,
        panel_type, location, cpu, ram, disk, status, created_at, expires_at)
      VALUES (?, ?, ?, 'Rust', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '40 GB',
        'active', ?, ?)`)
      .run(id, `order-${id}`, ownerId, Date.now(), Date.now() + 86_400_000);
  };

  test('two services same egg get different passwords; recreate keeps it', () => {
    const egg = gameEggById('rust')!;
    insertService('authz3-svc-a');
    insertService('authz3-svc-b');
    const envA = shop.resolveServiceEggSecrets('authz3-svc-a', egg, { RCON_PASSWORD: '' });
    const envB = shop.resolveServiceEggSecrets('authz3-svc-b', egg, { RCON_PASSWORD: 'doi-mat-khau-rcon' });
    expect(envA.RCON_PASSWORD.length).toBeGreaterThanOrEqual(16);
    expect(envA.RCON_PASSWORD).not.toBe('doi-mat-khau-rcon');
    expect(envB.RCON_PASSWORD).not.toBe('doi-mat-khau-rcon');
    expect(envA.RCON_PASSWORD).not.toBe(envB.RCON_PASSWORD);
    // Recreate: same stored secret, not rotated.
    const again = shop.resolveServiceEggSecrets('authz3-svc-a', egg, { RCON_PASSWORD: '' });
    expect(again.RCON_PASSWORD).toBe(envA.RCON_PASSWORD);
    // Stored encrypted, owner can view + change; stranger cannot.
    const raw = db.query<{ value_enc: string }, [string]>(
      'SELECT value_enc FROM service_generated_secrets WHERE service_id = ?',
    ).get('authz3-svc-a')!;
    expect(raw.value_enc).not.toContain(envA.RCON_PASSWORD);
    expect(shop.listServiceSecrets('authz3-svc-a', ownerId))
      .toEqual([expect.objectContaining({ key: 'RCON_PASSWORD', value: envA.RCON_PASSWORD })]);
    expect(() => shop.listServiceSecrets('authz3-svc-a', ownerId + 999)).toThrow();
    const changed = shop.setServiceSecret({
      serviceId: 'authz3-svc-a', accountId: ownerId,
      key: 'RCON_PASSWORD', value: 'owner-chosen-pass-1',
    });
    expect(changed[0].value).toBe('owner-chosen-pass-1');
    expect(shop.resolveServiceEggSecrets('authz3-svc-a', egg, { RCON_PASSWORD: '' }).RCON_PASSWORD)
      .toBe('owner-chosen-pass-1');
    expect(() => shop.setServiceSecret({
      serviceId: 'authz3-svc-a', accountId: ownerId,
      key: 'RCON_PASSWORD', value: 'changeme123',
    })).toThrow();
  });

  test('nullable empty join password stays empty; user value wins', () => {
    const egg = gameEggById('palworld')!;
    insertService('authz3-svc-c');
    const env = shop.resolveServiceEggSecrets('authz3-svc-c', egg, {
      ADMIN_PASSWORD: '', SERVER_PASSWORD: '',
    });
    expect(env.ADMIN_PASSWORD.length).toBeGreaterThanOrEqual(16);
    expect(env.SERVER_PASSWORD).toBe('');
    insertService('authz3-svc-d');
    const userEnv = shop.resolveServiceEggSecrets('authz3-svc-d', egg, {
      ADMIN_PASSWORD: 'my-own-strong-pass', SERVER_PASSWORD: '',
    });
    expect(userEnv.ADMIN_PASSWORD).toBe('my-own-strong-pass');
  });

  test('repo eggs pass validate; secret default is an error; DayZ/Palworld/7DTD wired', () => {
    const eggsDir = join(import.meta.dir, '..', 'eggs');
    for (const file of readdirSync(eggsDir).filter((f) => f.endsWith('.mica.json'))) {
      const egg = JSON.parse(readFileSync(join(eggsDir, file), 'utf8'));
      expect(validateMicaEgg(egg), file).toEqual([]);
      expect(JSON.stringify(egg), file).not.toContain('doi-mat-khau');
    }
    const bad = JSON.parse(readFileSync(join(eggsDir, 'rust.mica.json'), 'utf8'));
    bad.variables.find((v: any) => v.envVariable === 'RCON_PASSWORD').defaultValue = 'doi-mat-khau-rcon';
    expect(validateMicaEgg(bad).join(' ')).toContain('secret-looking');
    const dayz = gameEggById('dayz')!;
    expect(dayz.mica.files.templates['serverDZ.cfg']).toContain('{{ADMIN_PASSWORD}}');
    const palworld = gameEggById('palworld')!;
    expect(Object.values(palworld.mica.files.templates).join(' '))
      .toContain('AdminPassword="{{ADMIN_PASSWORD}}"');
    const seven = gameEggById('7-days-to-die')!;
    expect(seven.mica.files.templates['myserver.xml']).toContain('{{TELNET_PASSWORD}}');
  });
});

describe('4. provision image gate', () => {
  test('digest + allowlisted registry passes; tag/foreign registry refused', () => {
    expect(() => assertProvisionImageAllowed(`ghcr.io/parkervcp/yolks:debian@${DIGEST}`,
      { requireDigest: true })).not.toThrow();
    expect(() => assertProvisionImageAllowed(`oven/bun:1@${DIGEST}`,
      { requireDigest: true })).not.toThrow();
    expect(() => assertProvisionImageAllowed('oven/bun:1.2.3',
      { requireDigest: true })).toThrow(/unpinned/);
    expect(() => assertProvisionImageAllowed(`evil.example.com/app@${DIGEST}`,
      { requireDigest: true })).toThrow(/not allowlisted/);
    expect(() => assertProvisionImageAllowed(`evil.example.com/app@${DIGEST}`,
      { requireDigest: true, env: { MICAHOST_IMAGE_REGISTRY_ALLOWLIST: 'evil.example.com' } }))
      .not.toThrow();
    // Web floating: registry gate only.
    expect(() => assertProvisionImageAllowed('nginx:1.27')).not.toThrow();
    expect(() => assertProvisionImageAllowed('quay.io/app:latest')).toThrow(/not allowlisted/);
  });
  test('agent gate: game category needs digest, web floats, foreign registry refused', () => {
    const base = {
      name: 'img-1', resources: { cpu: 100, ramMb: 512 }, ports: [],
    };
    expect(() => agent.normalizeCreateInput({
      ...base,
      egg: {
        schema: 'mica-egg/1', id: 'g', dockerImages: { d: 'ghcr.io/x/y:1.2.3' },
        startup: 'run', variables: [], mica: { category: 'game' },
      },
    })).toThrow(/unpinned/);
    const web = agent.normalizeCreateInput({
      ...base, name: 'img-2',
      egg: {
        schema: 'mica-egg/1', id: 'w', dockerImages: { d: 'nginx:1.27' },
        startup: '', variables: [], mica: { category: 'web' },
      },
    });
    expect(web.image).toBe('nginx:1.27');
    expect(() => agent.normalizeCreateInput({
      ...base, name: 'img-3',
      egg: {
        schema: 'mica-egg/1', id: 'w', dockerImages: { d: `quay.io/app@${DIGEST}` },
        startup: '', variables: [], mica: { category: 'web' },
      },
    })).toThrow(/not allowlisted/);
  });
  test('installContainer default is digest-pinned', () => {
    const n = agent.normalizeCreateInput({
      name: 'img-4', resources: { cpu: 100, ramMb: 512 }, ports: [],
      egg: {
        schema: 'mica-egg/1', id: 't', dockerImages: { d: `alpine:3.19@${DIGEST}` },
        startup: 'run', variables: [], installScript: 'echo hi',
      },
    });
    expect(n.install?.container).toMatch(/^alpine:3\.19@sha256:[a-f0-9]{64}$/);
  });
});

describe('5. supply-chain pins in bootstrap/deploy scripts', () => {
  const root = join(import.meta.dir, '..');
  const bootstrap = readFileSync(join(root, 'agent/bootstrap-node.sh'), 'utf8');
  const deploy = readFileSync(join(root, 'deploy/oracle/deploy.sh'), 'utf8');
  test('no floating pipe-to-shell installers; hashes verified', () => {
    for (const script of [bootstrap, deploy]) {
      expect(script).not.toContain('bun.sh/install');
      expect(script).toContain('BUN_VERSION=1.4.5');
      expect(script).toContain('sha256sum -c');
    }
    expect(bootstrap).not.toContain('get.docker.com');
    expect(bootstrap).toContain('download.docker.com/linux/$ID/gpg');
    expect(bootstrap).toContain('signed-by=/etc/apt/keyrings/docker.asc');
    expect(bootstrap).toContain('YOUKI_VERSION=0.9.0');
    expect(bootstrap).toContain('verify_sha256 "$TMP/youki.tar.gz"');
    expect(bootstrap).toContain('verify_sha256 "$TMP/jre.tar.gz"');
    expect(bootstrap).not.toContain('api.adoptium.net/v3/binary/latest');
    expect(bootstrap).toContain('manifest.sha256');
    // Every pinned hash is a full sha256 hex.
    const hashes = bootstrap.match(/_SHA256[A-Z0-9_]*=([0-9a-f]+)/g) ?? [];
    expect(hashes.length).toBeGreaterThanOrEqual(7);
    for (const entry of hashes) expect(entry.split('=')[1]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('6. SQLite rate limiter', () => {
  test('limit survives new instance (restart), window resets, keys independent, key hashed', () => {
    const path = join(dir, 'rl.sqlite');
    const db1 = new Database(path, { create: true });
    const first = new SqliteRateLimiter(() => db1);
    const now = 1_700_000_000_000;
    expect(first.allow('login-email:victim@example.com', 3, 900_000, now)).toBe(true);
    expect(first.allow('login-email:victim@example.com', 3, 900_000, now)).toBe(true);
    expect(first.allow('login-email:victim@example.com', 3, 900_000, now)).toBe(true);
    expect(first.allow('login-email:victim@example.com', 3, 900_000, now)).toBe(false);
    db1.close();
    // Simulated restart: fresh connection + instance, same DB file.
    const db2 = new Database(path);
    const second = new SqliteRateLimiter(() => db2);
    expect(second.allow('login-email:victim@example.com', 3, 900_000, now)).toBe(false);
    expect(second.allow('login-email:other@example.com', 3, 900_000, now)).toBe(true);
    // Next fixed window resets.
    expect(second.allow('login-email:victim@example.com', 3, 900_000, now + 900_000)).toBe(true);
    // Raw email/IP never stored.
    const rows = db2.query<{ key_hash: string }, []>(
      'SELECT key_hash FROM rate_limit_counters').all();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.key_hash).not.toContain('victim');
    }
    // exhausted/record/clear (wake daily + password-change shapes).
    second.record('wake:day:svc:x', 86_400_000, now);
    second.record('wake:day:svc:x', 86_400_000, now);
    expect(second.exhausted('wake:day:svc:x', 2, 86_400_000, now)).toBe(true);
    second.clear('wake:day:svc:x');
    expect(second.exhausted('wake:day:svc:x', 2, 86_400_000, now)).toBe(false);
    db2.close();
  });
  test('DB error fails closed (auth refuse / webhook 429)', () => {
    const broken = new SqliteRateLimiter(() => { throw new Error('db down'); });
    expect(broken.allow('login-ip:203.0.113.9', 30, 900_000)).toBe(false);
    expect(broken.exhausted('login-ip:203.0.113.9', 30, 900_000)).toBe(true);
    const req = new Request('https://example.test/webhook', { method: 'POST' });
    expect(paymentWebhookRateLimited('sepay', '203.0.113.9', req,
      () => { throw new Error('db down'); })).toBe(true);
  });
});
