import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateProductionEnv } from './env-validation';
import { isBlockedEnvKey } from './env-store';
import { createLogger, redactFields, scrubSecrets } from './logger';
import { counterValue, incCounter, renderPrometheus, resetMetrics } from './metrics';
import { getStockWatch } from './ovh/stock-watch';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

/* Security round 4: deployment / config / env / secrets / logging /
   metrics / health / Caddy / Docker compose, new directions only. */

const STRONG_KEY = '9f2ac41b7e08d365a1f94c72b60e58d3a7f19c04e6b825d91a3f70c5e48b216d';
const baseEnv = {
  NODE_ENV: 'production',
  MICAHOST_ORIGIN: 'https://micahost.space',
  MICAHOST_CONFIG_ENCRYPTION_KEY: STRONG_KEY,
  MICAHOST_WAKE_MODE: 'off',
  MICAHOST_DB: '/opt/micahost/data/micahost.sqlite',
};
const validate = (extra: Record<string, string>) =>
  validateProductionEnv({ ...baseEnv, ...extra });

describe('round4 1: env-validation deployment guards', () => {
  test('base production env is clean', () => {
    expect(validate({}).errors).toEqual([]);
  });

  test('web HOST public bind needs the firewall attestation', () => {
    expect(validate({ HOST: '0.0.0.0' }).errors.join(' ')).toContain('HOST binds');
    expect(validate({ HOST: '0.0.0.0', MICAHOST_API_ALLOW_PUBLIC: '1' }).errors).toEqual([]);
    expect(validate({ HOST: '127.0.0.1' }).errors).toEqual([]);
  });

  test('effective port collisions are errors (defaults included)', () => {
    expect(validate({ PORT: '3001' }).errors.join(' ')).toContain('both use port 3001');
    expect(validate({ MICAHOST_API_PORT: '4321' }).errors.join(' ')).toContain('both use port 4321');
    expect(validate({ MICAHOST_WAKE_PROXY_PORT: '4321' }).errors.join(' '))
      .toContain('MICAHOST_WAKE_PROXY_PORT');
    expect(validate({ PORT: '4322', MICAHOST_API_PORT: '3002' }).errors).toEqual([]);
  });

  test('MICAHOST_DOMAIN must be the bare origin hostname', () => {
    expect(validate({ MICAHOST_DOMAIN: 'micahost.space' }).errors).toEqual([]);
    expect(validate({ MICAHOST_DOMAIN: 'evil.example.com' }).errors.join(' '))
      .toContain('must match the MICAHOST_ORIGIN hostname');
    expect(validate({ MICAHOST_DOMAIN: 'www.micahost.space' }).errors.join(' '))
      .toContain('bare apex hostname');
    expect(validate({ MICAHOST_DOMAIN: 'x.com } { respond "pwn" } {' }).errors.join(' '))
      .toContain('bare apex hostname');
    expect(validate({ MICAHOST_DOMAIN: 'https://micahost.space' }).errors.join(' '))
      .toContain('bare apex hostname');
  });

  test('DB/backup paths in served tree or /tmp are refused', () => {
    expect(validate({ MICAHOST_DB: 'dist/client/micahost.sqlite' }).errors.join(' '))
      .toContain('statically served tree');
    expect(validate({ MICAHOST_DB: '/opt/micahost/app/public/db.sqlite' }).errors.join(' '))
      .toContain('statically served tree');
    expect(validate({ MICAHOST_DB: '/tmp/micahost.sqlite' }).errors.join(' '))
      .toContain('under /tmp');
    expect(validate({ MICAHOST_BACKUP_DIR: '/srv/app/dist/client/backups' }).errors.join(' '))
      .toContain('statically served tree');
    expect(validate({ MICAHOST_DB: 'data/micahost.sqlite' }).warnings.join(' '))
      .toContain('relative path');
  });

  test('trusted proxy IPs must be single IPs; public ones warn', () => {
    expect(validate({ MICAHOST_TRUSTED_PROXY_IPS: '172.30.0.2' }).errors).toEqual([]);
    expect(validate({ MICAHOST_TRUSTED_PROXY_IPS: '172.30.0.0/24' }).errors.join(' '))
      .toContain('single IP addresses');
    expect(validate({ MICAHOST_TRUSTED_PROXY_IPS: 'not-an-ip' }).errors.join(' '))
      .toContain('single IP addresses');
    expect(validate({ MICAHOST_TRUSTED_PROXY_IPS: '203.0.113.9' }).warnings.join(' '))
      .toContain('public IP');
  });

  test('weak operator secrets are boot errors, not warnings', () => {
    expect(validate({ MICAHOST_HEALTH_TOKEN: 'aaaaaaaaaaaaaaaa' }).errors.join(' '))
      .toContain('MICAHOST_HEALTH_TOKEN must be at least 16');
    expect(validate({ MICAHOST_METRICS_TOKEN: 'short' }).errors.join(' '))
      .toContain('MICAHOST_METRICS_TOKEN must be at least 16');
    expect(validate({
      SEPAY_BANK_CODE: 'ICB', SEPAY_ACCOUNT_NUMBER: '123456',
      SEPAY_WEBHOOK_TOKEN: 'aaaaaaaaaaaaaaaa',
    }).errors.join(' ')).toContain('SEPAY_WEBHOOK_TOKEN must be at least 16');
    expect(validate({
      NOWPAYMENTS_API_KEY: 'key', NOWPAYMENTS_IPN_SECRET: 'abcdabcdabcdabcd',
    }).errors.join(' ')).toContain('NOWPAYMENTS_IPN_SECRET must be at least 16');
    expect(validate({ MICAHOST_WAKE_LINK_SECRET: 'a'.repeat(40) }).errors.join(' '))
      .toContain('MICAHOST_WAKE_LINK_SECRET looks like a placeholder');
  });

  test('secret reuse across purposes is refused (health=metrics exempt)', () => {
    const shared = 'k7f2m9x4q8w1e6r3t5y0u2i9o4p7a1s6d3f8g5h2j';
    expect(validate({
      MICAHOST_SESSION_SECRET: shared, MICAHOST_HEALTH_TOKEN: shared,
    }).errors.join(' ')).toContain('must not be the same secret');
    expect(validate({
      MICAHOST_HEALTH_TOKEN: shared, MICAHOST_METRICS_TOKEN: shared,
    }).errors).toEqual([]);
    expect(validate({
      SEPAY_BANK_CODE: 'ICB', SEPAY_ACCOUNT_NUMBER: '123456',
      SEPAY_WEBHOOK_TOKEN: shared, MICAHOST_WAKE_LINK_SECRET: shared,
    }).errors.join(' ')).toContain('must not be the same secret');
  });

  test('endpoint overrides fail loud instead of leaking/disabling', () => {
    expect(validate({ MICAHOST_OVH_PUBLIC_API_BASE: 'http://169.254.169.254/latest' })
      .errors.join(' ')).toContain('MICAHOST_OVH_PUBLIC_API_BASE must be a real OVH');
    expect(validate({ MICAHOST_OVH_PUBLIC_API_BASE: 'https://ca.api.ovh.com/v1' }).errors)
      .toEqual([]);
    expect(validate({ MICAHOST_OVH_ENDPOINT: 'https://evil.example.com/1.0' })
      .errors.join(' ')).toContain('MICAHOST_OVH_ENDPOINT must be a real OVH');
    expect(validate({ MICAHOST_VNC_WS_URL: 'ws://evil.example.com/ws/vnc' })
      .errors.join(' ')).toContain('MICAHOST_VNC_WS_URL must be a wss://');
    expect(validate({ MICAHOST_VNC_WS_URL: 'wss://panel.example.com/ws/vnc?x=1' })
      .errors.join(' ')).toContain('MICAHOST_VNC_WS_URL must be a wss://');
    expect(validate({ MICAHOST_VNC_WS_URL: 'wss://panel.example.com/ws/vnc' }).errors)
      .toEqual([]);
    expect(validate({ MICAHOST_DISCORD_WAKE_WEBHOOK_URL: 'https://evil.example.com/api/webhooks/1/abc' })
      .errors.join(' ')).toContain('MICAHOST_DISCORD_WAKE_WEBHOOK_URL must be');
    expect(validate({ MICAHOST_DISCORD_WAKE_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/abc' })
      .errors).toEqual([]);
  });

  test('debug log level in production warns', () => {
    expect(validate({ MICAHOST_LOG_LEVEL: 'debug' }).warnings.join(' '))
      .toContain('MICAHOST_LOG_LEVEL=debug in production');
  });
});

describe('round4 2: stock watch never fetches a non-OVH base', () => {
  test('metadata base reports unknown without fetching', async () => {
    let fetched = false;
    const state = await getStockWatch({
      env: { MICAHOST_OVH_PUBLIC_API_BASE: 'http://169.254.169.254/latest/meta-data' },
      fetchImpl: (async () => { fetched = true; return new Response('{}'); }) as unknown as typeof fetch,
      force: true,
    });
    expect(fetched).toBe(false);
    expect(state.anyOrderable).toBe(false);
    expect(state.targets.every((t) => t.status === 'unknown')).toBe(true);
  });
});

describe('round4 3: env-store blocked keys, new classes', () => {
  test('endpoint/token/bootstrap/trust keys are server-side only', () => {
    for (const key of [
      'MICAHOST_OVH_ENDPOINT', 'MICAHOST_OVH_PUBLIC_API_BASE',
      'MICAHOST_VNC_WS_URL', 'MICAHOST_DISCORD_WAKE_WEBHOOK_URL',
      'MICAHOST_HEALTH_TOKEN', 'MICAHOST_METRICS_TOKEN',
      'MICAHOST_ADMIN_PASSWORD', 'MICAHOST_ADMIN_CREATE_CONFIRM',
      'MICAHOST_ADMIN_OTP_RESET_CONFIRM', 'MICAHOST_UPDATE_PRIVATE_KEY',
      'MICAHOST_TRUSTED_PROXY_IPS', 'MICAHOST_DOMAIN',
      'MICAHOST_API_PORT', 'MICAHOST_WAKE_PROXY_PORT',
      'MICAHOST_SERVER_PANEL_URL', 'MICAHOST_GAME_DOMAIN',
      'MICAHOST_LOG_LEVEL', 'MICA_AGENT_TOKEN', 'MICA_DOCKER_SOCKET',
    ]) {
      expect(isBlockedEnvKey(key)).toBe(true);
    }
    // Deliberate earlier decision: origin stays panel-editable.
    expect(isBlockedEnvKey('MICAHOST_ORIGIN')).toBe(false);
  });
});

describe('round4 4: logger redaction gaps', () => {
  test('compound query secret names and OAuth state are scrubbed', () => {
    const out = scrubSecrets(
      'https://x.example/cb?guest_token=AAA111&reset_token=BBB222&auth_token=CCC333'
      + '&session_id=DDD444&csrf_token=EEE555&coupon=FFF666&invite=GGG777&state=HHH888',
    );
    for (const value of ['AAA111', 'BBB222', 'CCC333', 'DDD444', 'EEE555', 'FFF666', 'GGG777', 'HHH888']) {
      expect(out).not.toContain(value);
    }
  });

  test('percent-encoded query names are scrubbed', () => {
    const out = scrubSecrets('https://x.example/reset-password?tok%65n=AAA111&next=/home');
    expect(out).not.toContain('AAA111');
    expect(out).toContain('next=/home');
  });

  test('camelCase code keys and bearer/csrf keys are redacted', () => {
    const out = redactFields({
      inviteCode: 'AAA111', joinCode: 'BBB222', resetCode: 'CCC333',
      verificationCode: 'DDD444', bearer: 'EEE555', csrf: 'FFF666',
      statusCode: 200, route: '/health',
    });
    for (const value of ['AAA111', 'BBB222', 'CCC333', 'DDD444', 'EEE555', 'FFF666']) {
      expect(JSON.stringify(out)).not.toContain(value);
    }
    expect(out.statusCode).toBe(200);
    expect(out.route).toBe('/health');
  });

  test('object key count is capped', () => {
    const fields: Record<string, number> = {};
    for (let i = 0; i < 500; i += 1) fields[`k${i}`] = i;
    expect(Object.keys(redactFields(fields)).length).toBeLessThanOrEqual(100);
  });

  test('text format neutralizes ANSI/bidi; JSON escapes bidi', () => {
    const lines: string[] = [];
    const text = createLogger({ format: 'text', sink: (line) => lines.push(line) });
    text.info('hello', { name: '\u001b[31mred\u202eevil' });
    expect(lines[0]).not.toContain('\u001b');
    expect(lines[0]).not.toContain('\u202e');
    const jsonLines: string[] = [];
    const json = createLogger({ format: 'json', sink: (line) => jsonLines.push(line) });
    json.info('hello', { name: 'a\u202eb' });
    expect(jsonLines[0]).not.toContain('\u202e');
    expect(JSON.parse(jsonLines[0]).name).toBe('a\u202eb');
  });
});

describe('round4 5: metrics exposition hardening', () => {
  test('CR in label values cannot forge samples', () => {
    resetMetrics();
    incCounter('micahost_http_requests_total', { route: '/x\r\nmicahost_fake_total 999' });
    const out = renderPrometheus();
    expect(out).not.toContain('\r');
    expect(out.split('\n').some((line) => line.startsWith('micahost_fake_total'))).toBe(false);
  });

  test('NaN/Infinity use Prometheus spellings; duplicates dedupe', () => {
    const out = renderPrometheus([
      { name: 'g', help: 'h', labels: { job: 'a' }, value: Number.NaN },
      { name: 'g', help: 'h', labels: { job: 'a' }, value: Number.POSITIVE_INFINITY },
      { name: 'bad name!', help: 'h', value: 1 },
    ]);
    expect(out).toContain('g{job="a"} +Inf');
    expect(out).not.toContain('Infinity');
    expect(out).not.toContain('bad name');
    expect(out.match(/^g\{/gm)).toHaveLength(1);
  });

  test('negative increments and invalid names are refused', () => {
    resetMetrics();
    incCounter('micahost_http_requests_total', { route: '/x' }, 5);
    incCounter('micahost_http_requests_total', { route: '/x' }, -3);
    expect(counterValue('micahost_http_requests_total', { route: '/x' })).toBe(5);
    incCounter('bad name!', {}, 1);
    expect(renderPrometheus()).not.toContain('bad name');
  });
});

describe('round4 6: Caddy / compose / Docker / systemd artifacts', () => {
  test('both Caddyfiles redact encoded names and extra credential headers', () => {
    for (const rel of ['deploy/docker/Caddyfile', 'deploy/oracle/Caddyfile']) {
      const src = read(rel);
      expect(src).toContain('%[0-9A-Fa-f]{2}');
      expect(src).toContain('${1}${2}${3}REDACTED');
      for (const hdr of ['X-Api-Key', 'Idempotency-Key', 'X-Mica-Nonce']) {
        expect(src).toContain(`request>headers>${hdr} delete`);
      }
      expect(src).toContain('read_header 10s');
      // Every reverse_proxy overwrites X-Real-IP, _astro included.
      const proxies = src.match(/reverse_proxy/g) ?? [];
      const overwrites = src.match(/header_up X-Real-IP/g) ?? [];
      expect(overwrites.length).toBe(proxies.length);
    }
  });

  test('compose pins production mode and hardens tmpfs/caddy', () => {
    const src = read('docker-compose.yml');
    expect(src).toContain('NODE_ENV: production');
    expect(src).toContain('MICAHOST_LOG_FORMAT: json');
    expect(src).toContain('/tmp:size=128m,noexec,nosuid,nodev');
    expect(src).toContain('read_only: true');
  });

  test('entrypoint sets umask; Dockerfile drops dev tooling', () => {
    expect(read('deploy/docker/entrypoint.sh')).toContain('umask 077');
    const dockerfile = read('Dockerfile');
    expect(dockerfile).toContain('scripts/overnight.ts');
    expect(dockerfile).toContain("name '*.spec.ts'");
  });

  test('systemd units pin binds/DB and carry hardening', () => {
    for (const rel of [
      'deploy/oracle/micahost-web.service',
      'deploy/oracle/micahost-api.service',
      'deploy/oracle/micahost-wake-proxy.service',
    ]) {
      const src = read(rel);
      expect(src).toContain('UMask=0077');
      expect(src).toContain('CapabilityBoundingSet=');
      expect(src).toContain('Environment=MICAHOST_DB=/opt/micahost/data/micahost.sqlite');
      expect(src.indexOf('EnvironmentFile=')).toBeLessThan(src.indexOf('Environment=NODE_ENV'));
    }
    expect(read('deploy/oracle/micahost-web.service')).toContain('Environment=HOST=127.0.0.1');
    expect(read('deploy/oracle/micahost-api.service'))
      .toContain('Environment=MICAHOST_API_HOST=127.0.0.1');
  });

  test('oracle deploy/rollback keep root ownership trust boundary', () => {
    for (const rel of ['deploy/oracle/deploy.sh', 'deploy/oracle/rollback.sh']) {
      const src = read(rel);
      expect(src).toContain('normalize_app');
      expect(src).toContain('chown -R root:micahost "$APP_DIR"');
      expect(src).toContain('validate_tar');
      expect(src).toContain('--no-same-owner --no-same-permissions');
      expect(src).not.toContain('chown -R micahost:micahost "$APP_DIR"');
    }
    expect(read('deploy/oracle/deploy.sh')).toContain('BUN_VERSION=1.4.5');
    expect(read('deploy/oracle/deploy.sh')).toContain('sha256sum -c');
    expect(read('deploy/oracle/rollback.sh')).toContain('[0-9]{8}-[0-9]{6}');
  });

  test('backup scripts validate retention; oracle snapshot drops privilege', () => {
    for (const rel of ['deploy/docker/backup.sh', 'deploy/oracle/backup.sh']) {
      expect(read(rel)).toContain('MICAHOST_BACKUP_RETENTION_DAYS must be an integer 1-3650');
    }
    const oracle = read('deploy/oracle/backup.sh');
    expect(oracle).toContain('runuser -u micahost');
    expect(oracle).toContain('chmod 700 "$BACKUP_DIR"');
  });
});
