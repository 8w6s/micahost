/**
 * Production environment validation (fail-fast on boot).
 *
 * Pure and dependency-free so it can run from the API process
 * (server/index.ts), from `bun run env:check` (scripts/check-env.ts, wired
 * as a systemd ExecStartPre for both units), and from tests.
 *
 * Rules only bite when NODE_ENV=production. In dev/test everything is
 * optional, matching how the rest of the codebase treats env config.
 * Errors are config that would silently break security or money flow in
 * production (missing origin -> insecure cookies/CSRF, half-configured
 * payment/OAuth groups -> broken checkout/login, demo flags left on).
 * Warnings are features that are simply off (no SMTP, no Turnstile, ...).
 *
 * Never include secret *values* in messages — names only.
 */

export interface EnvValidationResult {
  production: boolean;
  errors: string[];
  warnings: string[];
}

type Env = Record<string, string | undefined>;

const get = (env: Env, key: string) => (env[key] ?? '').trim();
const isOn = (env: Env, key: string) => ['1', 'true', 'yes'].includes(get(env, key).toLowerCase());

function checkPort(env: Env, key: string, errors: string[]) {
  const raw = get(env, key);
  if (!raw) return;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    errors.push(`${key} must be an integer port 1-65535 (got "${raw}").`);
  }
}

/** A feature group where setting any member requires the required members. */
function checkGroup(
  env: Env,
  label: string,
  required: string[],
  optional: string[],
  errors: string[],
) {
  const anySet = [...required, ...optional].some((key) => get(env, key));
  if (!anySet) return false;
  const missing = required.filter((key) => !get(env, key));
  if (missing.length) {
    errors.push(`${label} is partially configured: set ${missing.join(', ')} or remove the whole group.`);
  }
  return true;
}

export function validateProductionEnv(env: Env = process.env): EnvValidationResult {
  const production = get(env, 'NODE_ENV') === 'production';
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!production) return { production, errors, warnings };

  /* ---- Core: required in production ---- */
  const origin = get(env, 'MICAHOST_ORIGIN');
  if (!origin) {
    errors.push('MICAHOST_ORIGIN is required in production (exact public https:// origin, no trailing slash) for Secure cookies and CSRF checks.');
  } else {
    let parsed: URL | null = null;
    try { parsed = new URL(origin); } catch { /* reported below */ }
    if (!parsed || parsed.protocol !== 'https:' || parsed.pathname !== '/' || origin.endsWith('/')) {
      errors.push('MICAHOST_ORIGIN must be an https:// origin with no path and no trailing slash, e.g. https://micahost.space');
    }
  }

  if (!/^[a-f0-9]{64}$/i.test(get(env, 'MICAHOST_CONFIG_ENCRYPTION_KEY'))) {
    errors.push('MICAHOST_CONFIG_ENCRYPTION_KEY must be 64 hex chars (32 bytes). Generate: bun -e "console.log(require(\'node:crypto\').randomBytes(32).toString(\'hex\'))" — keep it stable across deploys/migrations.');
  }

  if (get(env, 'MICAHOST_DB') === ':memory:') {
    errors.push('MICAHOST_DB=:memory: would lose all data on restart; point it at a persistent file.');
  }
  checkPort(env, 'MICAHOST_API_PORT', errors);
  checkPort(env, 'PORT', errors);
  checkPort(env, 'MICAHOST_WAKE_PROXY_PORT', errors);

  /* ---- Demo/test flags must be off ---- */
  if (isOn(env, 'MICAHOST_DEMO_MODE')) errors.push('MICAHOST_DEMO_MODE must be off in production.');
  if (isOn(env, 'TEST_MODE')) errors.push('TEST_MODE must be off in production (it auto-loads demo UI data).');
  if (isOn(env, 'MICAHOST_ALLOW_SEPAY_TEST')) {
    errors.push('MICAHOST_ALLOW_SEPAY_TEST=1 lets an admin settle real invoices via a simulated SePay webhook; turn it off in production.');
  }
  if (get(env, 'MICAHOST_ADMIN_PASSWORD')) {
    warnings.push('MICAHOST_ADMIN_PASSWORD is set — only needed while running `bun run admin:create`; remove it afterwards.');
  }

  /* ---- Secrets that silently disable a feature when too short ---- */
  const sessionSecret = get(env, 'MICAHOST_SESSION_SECRET');
  if (sessionSecret && sessionSecret.length < 32) {
    errors.push('MICAHOST_SESSION_SECRET must be at least 32 chars when set (it signs VNC/guest-link tokens).');
  } else if (!sessionSecret) {
    warnings.push('MICAHOST_SESSION_SECRET unset: a signing secret is auto-generated into the DB. Setting it explicitly (32+ chars) keeps tokens valid across DB restores.');
  }
  const wakeSecret = get(env, 'MICAHOST_WAKE_LINK_SECRET');
  if (wakeSecret && wakeSecret.length < 16) {
    errors.push('MICAHOST_WAKE_LINK_SECRET must be at least 16 chars when set, otherwise wake links silently never issue.');
  }

  /* ---- Feature groups: all-or-nothing ---- */
  const sepay = checkGroup(env, 'SePay', ['SEPAY_BANK_CODE', 'SEPAY_ACCOUNT_NUMBER', 'SEPAY_WEBHOOK_TOKEN'], ['SEPAY_ACCOUNT_NAME', 'SEPAY_MEMO_PREFIX'], errors);
  if (sepay && get(env, 'SEPAY_WEBHOOK_TOKEN') && get(env, 'SEPAY_WEBHOOK_TOKEN').length < 16) {
    errors.push('SEPAY_WEBHOOK_TOKEN must be at least 16 chars (it is the only webhook authentication).');
  }
  if (!sepay) warnings.push('SePay not configured via env: VietQR auto-verification is off unless configured in Admin settings.');
  checkGroup(env, 'PayPal', ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET'], ['PAYPAL_WEBHOOK_ID', 'PAYPAL_MODE'], errors);
  if (get(env, 'PAYPAL_MODE') && !['live', 'sandbox'].includes(get(env, 'PAYPAL_MODE'))) {
    errors.push('PAYPAL_MODE must be "live" or "sandbox".');
  }
  checkGroup(env, 'NOWPayments', ['NOWPAYMENTS_API_KEY', 'NOWPAYMENTS_IPN_SECRET'], [], errors);
  checkGroup(env, 'Turnstile', ['TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY'], [], errors);
  if (!get(env, 'TURNSTILE_SITE_KEY')) warnings.push('Turnstile not configured: login/register have no bot challenge (rate limits still apply).');
  checkGroup(env, 'Google OAuth', ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'], [], errors);
  checkGroup(env, 'Discord OAuth', ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET'], [], errors);

  const smtp = checkGroup(env, 'SMTP', ['MICAHOST_SMTP_URL', 'MICAHOST_EMAIL_FROM'], ['MICAHOST_ALLOW_PRIVATE_SMTP'], errors);
  if (smtp && get(env, 'MICAHOST_SMTP_URL')) {
    let parsed: URL | null = null;
    try { parsed = new URL(get(env, 'MICAHOST_SMTP_URL')); } catch { /* reported below */ }
    if (!parsed || !['smtp:', 'smtps:'].includes(parsed.protocol)) {
      errors.push('MICAHOST_SMTP_URL must be an smtp:// or smtps:// URL.');
    }
  }
  if (!smtp) warnings.push('SMTP not configured: password-reset and notification email will not send.');

  checkGroup(env, 'Proxmox', ['MICAHOST_PROXMOX_URL', 'MICAHOST_PROXMOX_TOKEN_ID', 'MICAHOST_PROXMOX_TOKEN_SECRET'], [], errors);
  checkGroup(env, 'DirectAdmin', ['MICAHOST_DIRECTADMIN_URL', 'MICAHOST_DIRECTADMIN_USERNAME', 'MICAHOST_DIRECTADMIN_LOGIN_KEY'], [], errors);

  /* ---- OVH: spending guardrails ---- */
  const ovh = checkGroup(
    env, 'OVHcloud',
    ['MICAHOST_OVH_APP_KEY', 'MICAHOST_OVH_APP_SECRET', 'MICAHOST_OVH_CONSUMER_KEY'],
    ['MICAHOST_OVH_ENDPOINT', 'MICAHOST_OVH_SUBSIDIARY', 'MICAHOST_OVH_PLAN_CODES'],
    errors,
  );
  if (get(env, 'MICAHOST_OVH_PLAN_CODES')) {
    try {
      const parsed = JSON.parse(get(env, 'MICAHOST_OVH_PLAN_CODES')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    } catch {
      errors.push('MICAHOST_OVH_PLAN_CODES must be a JSON object mapping plan id -> OVH planCode.');
    }
  }
  if (isOn(env, 'MICAHOST_OVH_ALLOW_ORDER')) {
    warnings.push('MICAHOST_OVH_ALLOW_ORDER=1: real OVH orders (spending) are UNLOCKED. Turn it back off after ordering.');
    if (!ovh) errors.push('MICAHOST_OVH_ALLOW_ORDER=1 but OVH API keys are not configured.');
  }

  /* ---- Update signing: private key does not belong on the panel ---- */
  if (get(env, 'MICAHOST_UPDATE_PRIVATE_KEY')) {
    warnings.push('MICAHOST_UPDATE_PRIVATE_KEY is set on this host: the update-signing private key should live on the publisher machine, only MICAHOST_UPDATE_PUBLIC_KEY belongs on the panel.');
  }

  return { production, errors, warnings };
}

/**
 * Throw with every error listed at once so one boot attempt surfaces the
 * full fix list. Warnings are returned for the caller to log.
 */
export function assertProductionEnv(env: Env = process.env): string[] {
  const { errors, warnings } = validateProductionEnv(env);
  if (errors.length) {
    throw new Error(
      `Invalid production environment (${errors.length} problem(s)):\n` +
      errors.map((error) => `  - ${error}`).join('\n') +
      '\nSee .env.example and docs/deploy.md.',
    );
  }
  return warnings;
}
