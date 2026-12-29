import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Security round 8: privacy / data retention / account deletion &
   export / GDPR-like flows / PII leakage, new directions. Confirmed
   by reproduction before patching:
   1. Raw payment webhook payloads retained forever: SePay bank
      description (sender name + account) in
      payment_gateway_transactions.raw_payload and PayPal payer
      email/name/address in paypal_checkout_orders.capture_payload
      survived every retention purge (holds already blanked theirs).
   2. Secret-name heuristics disagreed per surface: WEBHOOK_URL /
      DATABASE_URL / DB_PASS / SESSION_COOKIE passed mica-egg +
      code-hosting, SIGNING_KEY passed mica-egg; a .micasnap export
      carried a Discord webhook, a postgres://user:pass@ URL and the
      owner's STEAM_USERNAME in its variables.
   3. Recipe config accepted a Slack webhook, an empty-user
      redis://:pass@ URL and a Telegram bot token under innocuous
      keys, plus signing-key / db-pass / session-cookie keys.
   4. .micasnap exports included banned-ips.json + usercache.json
      (third-party player IPs + name/UUID history) in a file the
      handover flow encourages giving to someone else.
   5. Public recipe author / session host name preferred full_name
      (OAuth stores the provider real name there) over the chosen
      username, and session members with neither exposed their email
      local-part; the host name was not shortened on the guest view.
   6. Lazily-created tables (device_telemetry, wake/guest links,
      session notices, waitlist/interest) had no scheduler retention.
   Account deletion / full export still do not exist and the legal
   copy says so plainly — that residual is a product decision, not
   patched here. */

const dir = join(tmpdir(), `micahost-sec-privacy8-${crypto.randomUUID()}`);
mkdirSync(dir, { recursive: true });
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
process.env.MICAHOST_BACKUP_DIR = join(dir, 'backups');

const accounts = await import('./accounts');
const { looksSecretEnvKey, looksSecretValue } = await import('./secret-detect');
const { isSecretLookingVariable } = await import('./mica-egg');
const codeHosting = await import('./code-hosting');
const { parseRecipe } = await import('./egg-recipe');
const { redactSnapConfigText } = await import('./micasnap-format');
const micasnap = await import('./micasnap');
const recipes = await import('./egg-recipes');

describe('round8 shared secret detection', () => {
  test('secret env names agree across mica-egg and code-hosting', () => {
    for (const key of [
      'WEBHOOK_URL', 'DATABASE_URL', 'DB_PASS', 'MYSQL_PWD',
      'SIGNING_KEY', 'ENCRYPTION_KEY', 'ACCESS_KEY', 'SESSION_COOKIE',
      'JWT_SIGNING', 'BEARER', 'REDIS_URL', 'CONNECTION_STRING',
      'BOT_TOKEN', 'FIVEM_LICENSE_KEY', 'RCON_PASSWORD',
    ]) {
      expect(looksSecretEnvKey(key)).toBe(true);
      expect(isSecretLookingVariable({ envVariable: key, rules: '' })).toBe(true);
      expect(codeHosting.looksSecretEnvKey(key)).toBe(true);
    }
    for (const key of [
      'STEAM_USERNAME', 'SERVER_NAME', 'RCON_PORT', 'MAX_PLAYERS',
      'DISCORD_CLIENT_ID', 'BEDROCK_DOWNLOAD_URL', 'DATABASE_HOST',
    ]) {
      expect(looksSecretEnvKey(key)).toBe(false);
    }
    // Explicit secret rule wins over the suffix exemption.
    expect(isSecretLookingVariable({ envVariable: 'ADMIN_PORT', rules: 'secret' })).toBe(true);
  });

  test('secret value shapes under innocuous keys', () => {
    for (const value of [
      'redis://:s3cretpass@cache.example:6379/0',
      'postgres://user:s3cret@db.example/app',
      'https://discord.com/api/webhooks/123/SECRETTOKEN',
      'https://hooks.slack.com/services/T000/B000/XXXXsecret',
      '123456789:AAEsecrettelegramtokenvalue123456',
      'ghp_1234567890abcdefghij1234567890',
      'AKIAIOSFODNN7EXAMPLE',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart',
    ]) {
      expect(looksSecretValue(value)).toBe(true);
    }
    for (const value of ['hello world', 'https://example.com/download.jar', 'de_dust2', '26.3']) {
      expect(looksSecretValue(value)).toBe(false);
    }
  });
});

describe('round8 recipe config secrets', () => {
  const base = {
    schema: 'mica-recipe/1', name: 'test pack', description: '',
    baseEggId: 'minecraft-paper', tags: [], artifacts: [], variables: {},
  };
  test('secret keys and values are rejected, plain config passes', () => {
    for (const [key, value] of [
      ['notify-url', 'https://hooks.slack.com/services/T000/B000/XXXXsecret'],
      ['database-url', 'redis://:s3cretpass@cache.example:6379/0'],
      ['bot-id', '123456789:AAEsecrettelegramtokenvalue123456'],
      ['signing-key', 'supersecretvalue'],
      ['db-pass', 'hunter2'],
      ['session-cookie', 'abc123session'],
      ['mysql-connection-string', 'Server=db;Uid=u;Pwd=p'],
    ]) {
      expect(() => parseRecipe({
        ...base, configOverrides: { 'plugins/Foo/config.yml': { [key]: value } },
      })).toThrow();
    }
    const ok = parseRecipe({
      ...base,
      configOverrides: { 'plugins/Foo/config.yml': { motd: 'hello', 'password-length': '12' } },
    });
    expect(ok.configOverrides['plugins/Foo/config.yml'].motd).toBe('hello');
  });
});

describe('round8 micasnap export privacy', () => {
  test('variables drop webhooks, DB URLs and login identity', () => {
    const egg = {
      id: 'x',
      variables: ['WEBHOOK_URL', 'DATABASE_URL', 'STEAM_USERNAME', 'SERVER_NAME']
        .map((envVariable) => ({
          envVariable, userViewable: true, userEditable: true,
          rules: '', defaultValue: '', name: envVariable, description: '',
        })),
    } as never;
    const ctx = {
      id: 'svc-round8',
      provision_config: JSON.stringify({
        environmentJson: JSON.stringify({
          WEBHOOK_URL: 'https://discord.com/api/webhooks/123/SECRETTOKEN',
          DATABASE_URL: 'postgres://user:s3cret@db.example/app',
          STEAM_USERNAME: 'real_steam_login',
          SERVER_NAME: 'My Server',
        }),
      }),
    } as never;
    expect(micasnap.snapshotVariables(ctx, egg)).toEqual({ SERVER_NAME: 'My Server' });
  });

  test('new exports exclude player IP/name history files', () => {
    expect(micasnap.SNAP_MINECRAFT_CONFIG_PATHS).not.toContain('banned-ips.json');
    expect(micasnap.SNAP_MINECRAFT_CONFIG_PATHS).not.toContain('usercache.json');
    expect(micasnap.SNAP_MINECRAFT_CONFIG_PATHS).toContain('banned-players.json');
  });

  test('config redactor blanks new secret keys and value shapes', () => {
    const out = redactSnapConfigText('plugins/Foo/config.yml', [
      'signing-key: supersecretvalue',
      'db-pwd: hunter2',
      'session-cookie: abc123session',
      'notify-url: https://hooks.slack.com/services/T000/B000/XXXXsecret',
      'cache: redis://:s3cretpass@cache.example:6379/0',
      'bot: 123456789:AAEsecrettelegramtokenvalue123456',
      'motd: hello world',
    ].join('\n'));
    expect(out).not.toBeNull();
    for (const leaked of [
      'supersecretvalue', 'hunter2', 'abc123session', 'XXXXsecret',
      's3cretpass', 'AAEsecrettelegramtokenvalue123456',
    ]) {
      expect(out!.text).not.toContain(leaked);
    }
    expect(out!.text).toContain('hello world');
  });
});

describe('round8 retention purge', () => {
  test('payment payloads scrubbed after window, ledger rows kept', () => {
    const db = accounts.database();
    db.run('PRAGMA foreign_keys = OFF');
    const now = Date.now();
    const old = now - 400 * 86_400_000;
    const fresh = now - 10 * 86_400_000;
    db.query(`INSERT INTO payment_gateway_transactions
      (id, provider, external_id, invoice_id, currency, amount_display, raw_payload, created_at)
      VALUES ('r8-old', 'sepay', 'r8-ext-old', 'inv-r8', 'VND', '1000', ?, ?),
             ('r8-fresh', 'sepay', 'r8-ext-fresh', 'inv-r8', 'VND', '1000', ?, ?)`)
      .run('{"description":"NGUYEN VAN A 0123456789"}', old,
        '{"description":"fresh sender"}', fresh);
    db.query(`INSERT INTO paypal_checkout_orders
      (paypal_order_id, invoice_id, account_id, invoice_amount, currency,
       amount_value, mode, status, capture_id, capture_value, capture_payload,
       created_at, captured_at)
      VALUES ('r8-pp-old', 'inv-r8', 1, 1000, 'USD', '1.00', 'live',
              'captured', 'cap-r8', '1.00', ?, ?, ?)`)
      .run('{"payer":{"email_address":"payer@example.com"}}', old, old);
    accounts.purgeExpiredAuthTokens(now);
    const rows = db.query<{ id: string; raw_payload: string }, []>(
      "SELECT id, raw_payload FROM payment_gateway_transactions WHERE id LIKE 'r8-%' ORDER BY id",
    ).all();
    expect(rows).toEqual([
      { id: 'r8-fresh', raw_payload: '{"description":"fresh sender"}' },
      { id: 'r8-old', raw_payload: '{}' },
    ]);
    const pp = db.query<{ capture_payload: string | null }, []>(
      "SELECT capture_payload FROM paypal_checkout_orders WHERE paypal_order_id = 'r8-pp-old'",
    ).get();
    expect(pp?.capture_payload).toBeNull();
    db.run('PRAGMA foreign_keys = ON');
  });

  test('lazy tables purge on the scheduler path', () => {
    const db = accounts.database();
    const now = Date.now();
    const old = now - 400 * 86_400_000;
    db.run(`CREATE TABLE IF NOT EXISTS device_telemetry (
      id INTEGER PRIMARY KEY, account_id INTEGER, viewport_w INTEGER,
      viewport_h INTEGER, screen_w INTEGER, screen_h INTEGER, dpr REAL,
      max_touch INTEGER, orientation TEXT, path TEXT, user_agent TEXT,
      ip TEXT, created_at INTEGER)`);
    db.run(`CREATE TABLE IF NOT EXISTS wake_links (
      jti TEXT PRIMARY KEY, service_id TEXT, expires_at INTEGER,
      revoked_at INTEGER, created_at INTEGER)`);
    db.query('INSERT INTO device_telemetry (id, created_at) VALUES (8001, ?), (8002, ?)')
      .run(old, now);
    db.query('INSERT INTO wake_links (jti, service_id, expires_at, revoked_at, created_at) VALUES (?, ?, ?, NULL, ?), (?, ?, ?, NULL, ?)')
      .run('r8-expired', 'svc', old, old, 'r8-live', 'svc', now + 86_400_000, now);
    accounts.purgeExpiredAuthTokens(now);
    expect(db.query<{ n: number }, []>(
      'SELECT COUNT(*) AS n FROM device_telemetry WHERE id IN (8001, 8002)',
    ).get()?.n).toBe(1);
    expect(db.query<{ jti: string }, []>(
      "SELECT jti FROM wake_links WHERE jti LIKE 'r8-%'",
    ).all()).toEqual([{ jti: 'r8-live' }]);
  });
});

describe('round8 public display name', () => {
  test('recipe author prefers username over provider real name', async () => {
    const account = await accounts.createAccount(
      'round8-author@example.com', 'password-12345', 'customer',
      'Nguyen Van A', 'cooluser99',
    );
    expect(account).not.toBeNull();
    const view = recipes.publishRecipe({
      ownerAccountId: account!.id,
      payload: {
        schema: 'mica-recipe/1', name: 'round8 pack', description: '',
        baseEggId: 'minecraft-paper', tags: [], artifacts: [],
        variables: {}, configOverrides: {},
      },
    });
    expect(view.recipe.author_name).toBe('cooluser99');
    expect(recipes.listGallery({})[0]?.recipe.author_name).toBe('cooluser99');
  });

  test('session member SQL never falls back to email local-part', () => {
    const src = readFileSync(join(import.meta.dir, 'session-rental.ts'), 'utf8');
    expect(src).not.toContain("substr(a.email, 1, instr(a.email, '@') - 1)");
  });
});

describe('round8 admin CSV export', () => {
  test('formula guard covers unicode-space and DDE leaders', () => {
    const src = readFileSync(
      join(import.meta.dir, '..', 'src', 'pages', 'api', 'admin', 'export.ts'), 'utf8',
    );
    expect(src).toContain('\\u00a0');
    expect(src).toContain('[=+\\-@|%]');
  });
});

test('cleanup', () => {
  rmSync(dir, { recursive: true, force: true });
});
