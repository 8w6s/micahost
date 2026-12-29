/**
 * Production environment validation (fail-fast on boot).
 *
 * Pure and dependency-free so it can run from the API process
 * (server/index.ts), from `bun run env:check` (scripts/check-env.ts, wired
 * as a systemd ExecStartPre for both units), and from tests.
 *
 * Rules bite in production: NODE_ENV=production OR MICAHOST_ENV=production
 * (M12: `bun run start` sets NODE_ENV, and the web process asserts too,
 * so deploying without systemd units no longer skips every check).
 * In dev/test everything is optional.
 * Errors are config that would silently break security or money flow in
 * production (missing origin -> insecure cookies/CSRF, half-configured
 * payment/OAuth groups -> broken checkout/login, demo flags left on).
 * Warnings are features that are simply off (no SMTP, no Turnstile, ...).
 *
 * Never include secret *values* in messages — names only.
 */

import { isValidEmailAddressSpec } from './email-address';
import { readAgeGateConfig } from './age-gate';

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

export function isProductionEnv(env: Env = process.env): boolean {
  // M4 (bughunt11): case variants / 'prod' must not silently skip every
  // production check — normalize instead of exact-matching.
  const norm = (v: string) => v.trim().toLowerCase();
  return ['production', 'prod'].includes(norm(get(env, 'NODE_ENV')))
    || ['production', 'prod'].includes(norm(get(env, 'MICAHOST_ENV')));
}

/** L8: one flag parser for validation AND runtime (1/true/yes, any case). */
export function envFlagOn(env: Env, key: string): boolean {
  return isOn(env, key);
}

export function isWeakSecret(value: string): boolean {
  if (!value) return false;
  const distinct = new Set(value).size;
  if (distinct <= 3 || /^(.)\1+$/.test(value)
    || /^(0123456789|abcdefghij|password|secret|changeme)/i.test(value)) return true;
  // Bughunt14: short-period repetition ("abcd" x16 = 64 chars) passed
  // every length check while carrying ~32 bits of entropy at best.
  for (let period = 1; period <= 8 && period * 4 <= value.length; period += 1) {
    const unit = value.slice(0, period);
    if (unit.repeat(Math.ceil(value.length / period)).slice(0, value.length) === value) return true;
  }
  return false;
}

/** Money backlog đợt 21 (B3): one shared strength gate for callback
 *  secrets — at least `minLength` chars and not a weak/placeholder
 *  pattern. Used by card-topup save/resolve/verify and env checks. */
export function isStrongSecret(value: string, minLength = 16): boolean {
  const trimmed = (value ?? '').trim();
  return trimmed.length >= minLength && !isWeakSecret(trimmed);
}

export function validateProductionEnv(env: Env = process.env): EnvValidationResult {
  const production = isProductionEnv(env);
  const errors: string[] = [];
  const warnings: string[] = [];
  const micaEnv = get(env, 'MICAHOST_ENV').toLowerCase();
  if (micaEnv && !['production', 'prod', 'development', 'test'].includes(micaEnv)) {
    errors.push('MICAHOST_ENV must be "production", "development" or "test" when set.');
  }
  // M4: near-miss NODE_ENV values fail loud instead of booting non-prod.
  const nodeEnv = get(env, 'NODE_ENV').toLowerCase();
  if (nodeEnv && nodeEnv.startsWith('prod') && !['production', 'prod'].includes(nodeEnv)) {
    errors.push(`NODE_ENV="${get(env, 'NODE_ENV')}" looks like a typo for "production"; refusing to guess (production validation would be skipped).`);
  }
  if (micaEnv && micaEnv.startsWith('prod') && !['production', 'prod'].includes(micaEnv)) {
    errors.push(`MICAHOST_ENV="${get(env, 'MICAHOST_ENV')}" looks like a typo for "production"; refusing to guess.`);
  }
  if (!production) return { production, errors, warnings };

  /* ---- Core: required in production ---- */
  const origin = get(env, 'MICAHOST_ORIGIN');
  if (!origin) {
    errors.push('MICAHOST_ORIGIN is required in production (exact public https:// origin, no trailing slash) for Secure cookies and CSRF checks.');
  } else {
    let parsed: URL | null = null;
    try { parsed = new URL(origin); } catch { /* reported below */ }
    // M12: canonical origin only — userinfo/query/fragment would never
    // exact-match a browser Origin header and silently break CSRF checks.
    if (!parsed || parsed.protocol !== 'https:' || parsed.pathname !== '/'
      || parsed.username || parsed.password || parsed.search || parsed.hash
      || origin !== parsed.origin) {
      errors.push('MICAHOST_ORIGIN must be a canonical https:// origin (no userinfo, path, query, fragment or trailing slash), e.g. https://micahost.space');
    }
  }

  if (/^[a-f0-9]{64}$/i.test(get(env, 'MICAHOST_CONFIG_ENCRYPTION_KEY'))
    && isWeakSecret(get(env, 'MICAHOST_CONFIG_ENCRYPTION_KEY'))) {
    errors.push('MICAHOST_CONFIG_ENCRYPTION_KEY looks like a placeholder (repeated characters); generate a random 64-hex key.');
  }
  if (!/^[a-f0-9]{64}$/i.test(get(env, 'MICAHOST_CONFIG_ENCRYPTION_KEY'))) {
    errors.push('MICAHOST_CONFIG_ENCRYPTION_KEY must be 64 hex chars (32 bytes). Generate: bun -e "console.log(require(\'node:crypto\').randomBytes(32).toString(\'hex\'))" — keep it stable across deploys/migrations.');
  }

  // secret-box rotation: PREVIOUS decrypts old ciphertexts only; a
  // malformed value would fail closed at first secret read, so catch
  // it at boot, and warn while a rotation is still in flight.
  const previousKey = get(env, 'MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS');
  if (previousKey && !/^[a-f0-9]{64}$/i.test(previousKey)) {
    errors.push('MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS must be 64 hex chars when set (it decrypts secrets stored under the old key during rotation).');
  } else if (previousKey && previousKey.toLowerCase() === get(env, 'MICAHOST_CONFIG_ENCRYPTION_KEY').toLowerCase()) {
    warnings.push('MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS equals the current key: rotation is a no-op; remove PREVIOUS.');
  } else if (previousKey) {
    warnings.push('MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS is set: a key rotation is in progress. Remove it once stored secrets have been re-encrypted under the current key.');
  }

  if (get(env, 'MICAHOST_DB') === ':memory:') {
    errors.push('MICAHOST_DB=:memory: would lose all data on restart; point it at a persistent file.');
  }
  if ('MICAHOST_DB' in env && !get(env, 'MICAHOST_DB').trim()) {
    errors.push('MICAHOST_DB is set but empty; unset it or point it at a persistent file (an empty value must never select a throwaway database).');
  }
  checkPort(env, 'MICAHOST_API_PORT', errors);
  checkPort(env, 'PORT', errors);
  checkPort(env, 'MICAHOST_WAKE_PROXY_PORT', errors);
  checkPort(env, 'MICAHOST_WAKE_NODE_PORT', errors);
  const wakeModeRaw = get(env, 'MICAHOST_WAKE_MODE').toLowerCase();
  if (wakeModeRaw && !['node', 'panel', 'off'].includes(wakeModeRaw)) {
    errors.push('MICAHOST_WAKE_MODE must be node, panel or off (wake-on-join would silently stay off).');
  }
  if (wakeModeRaw === 'node' && !/^https:\/\//.test(get(env, 'MICAHOST_ORIGIN'))) {
    errors.push('MICAHOST_WAKE_MODE=node needs an https MICAHOST_ORIGIN: agents call back to <origin>/api/agent/wake with signed wake requests.');
  }
  if (wakeModeRaw === 'panel' && !get(env, 'MICAHOST_WAKE_PROXY_PORT')) {
    errors.push('MICAHOST_WAKE_MODE=panel needs MICAHOST_WAKE_PROXY_PORT (the panel-host wake proxy listen port).');
  }
  // Minimum-age policy prep (comp43 gate): unset = undecided (launch
  // checklist blocks wide sale; no warning here to avoid double-count).
  // Set-but-invalid fails loud like a bad wake mode — a typo'd age must
  // never silently read as "policy decided" or "gate off".
  const ageGate = readAgeGateConfig(env);
  if (ageGate.invalid.length) {
    errors.push(`Minimum-age config invalid (${ageGate.invalid.join(', ')}): MICAHOST_MIN_AGE_REGISTER/MICAHOST_MIN_AGE_PURCHASE must be integer ages with purchase >= register, and MICAHOST_AGE_POLICY_ENFORCED=1 only once both are set. See docs/launch-checklist.md section 0.`);
  }
  if (!wakeModeRaw) {
    warnings.push('MICAHOST_WAKE_MODE unset: wake-on-join is OFF (sleeping servers will not wake on player join). Set node/panel, or off to silence.');
  }
  const apiHost = get(env, 'MICAHOST_API_HOST');
  const apiHostNorm = apiHost.toLowerCase().replace(/^\[|\]$/g, '');
  const apiHostLoopback = !apiHostNorm || apiHostNorm === 'localhost' || apiHostNorm === '::1'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(apiHostNorm);
  if (!apiHostLoopback && !isOn(env, 'MICAHOST_API_ALLOW_PUBLIC')) {
    errors.push('MICAHOST_API_HOST binds the API/VNC/health port on all interfaces; keep it on 127.0.0.1 behind the reverse proxy, or set MICAHOST_API_ALLOW_PUBLIC=1 if a firewall already restricts it.');
  }
  if (isOn(env, 'MICAHOST_TRUST_CLOUDFLARE')) {
    warnings.push('MICAHOST_TRUST_CLOUDFLARE=1: cf-connecting-ip is trusted for rate limits. Only enable when every request really arrives via Cloudflare, otherwise clients can spoof it.');
  }
  if (isOn(env, 'MICAHOST_TRUST_PROXY')) {
    warnings.push('MICAHOST_TRUST_PROXY=1: x-real-ip from the loopback reverse proxy is trusted for rate limits. Only enable when the local proxy overwrites that header (deploy Caddyfile does) and nothing else can reach the loopback bind.');
  }

  /* ---- Free game subdomain DNS (all-or-nothing provider) ---- */
  const gameDomainRaw = get(env, 'MICAHOST_GAME_DOMAIN').toLowerCase()
    .replace(/^\*\./, '').replace(/\.$/, '');
  if (gameDomainRaw) {
    /* Keep in sync with gameDomain() in server/shop/subdomain.ts
       (this module stays dependency-free): punycode labels and
       >200-char bases are rejected there, so they must fail boot
       here instead of silently disabling the feature (L10). */
    const labels = gameDomainRaw.split('.');
    const validDomain = gameDomainRaw.length <= 200
      && !/^\d+\.\d+\.\d+\.\d+$/.test(gameDomainRaw)
      && labels.length >= 2
      && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
        && !label.startsWith('xn--'))
      && /^[a-z]{2,63}$/.test(labels[labels.length - 1])
      && !['local', 'internal', 'localhost', 'invalid', 'test', 'example'].includes(labels[labels.length - 1]);
    if (!validDomain) {
      errors.push('MICAHOST_GAME_DOMAIN must be a public domain like play.example.com (free game subdomains would silently stay off).');
    }
  }
  const dnsProvider = get(env, 'MICAHOST_DNS_PROVIDER').toLowerCase();
  if (dnsProvider && !['cloudflare', 'mock', 'off'].includes(dnsProvider)) {
    errors.push('MICAHOST_DNS_PROVIDER must be cloudflare, mock or off.');
  }
  if (dnsProvider === 'mock') {
    errors.push('MICAHOST_DNS_PROVIDER=mock must be off in production (claims would never reach real DNS).');
  }
  const cfToken = get(env, 'MICAHOST_CLOUDFLARE_API_TOKEN');
  const cfZone = get(env, 'MICAHOST_CLOUDFLARE_ZONE_ID');
  if (Boolean(cfToken) !== Boolean(cfZone)) {
    errors.push('Cloudflare DNS is partially configured: set MICAHOST_CLOUDFLARE_API_TOKEN and MICAHOST_CLOUDFLARE_ZONE_ID together or remove both.');
  }
  if (cfZone && !/^[0-9a-f]{32}$/i.test(cfZone)) {
    errors.push('MICAHOST_CLOUDFLARE_ZONE_ID must be the 32-hex Cloudflare zone id.');
  }
  if (cfToken && (cfToken.length < 20 || /\s/.test(cfToken))) {
    errors.push('MICAHOST_CLOUDFLARE_API_TOKEN looks malformed (too short or contains whitespace).');
  }
  if (gameDomainRaw && dnsProvider !== 'off' && !cfToken) {
    warnings.push('MICAHOST_GAME_DOMAIN is set but Cloudflare DNS is not configured: subdomain claims will stay pending until MICAHOST_CLOUDFLARE_API_TOKEN + MICAHOST_CLOUDFLARE_ZONE_ID are set.');
  }
  if (!gameDomainRaw && cfToken) {
    warnings.push('Cloudflare DNS token is set but MICAHOST_GAME_DOMAIN is unset: free game subdomains stay off.');
  }

  /* ---- Demo/test flags must be off ---- */
  if (isOn(env, 'MICAHOST_DEMO_MODE')) errors.push('MICAHOST_DEMO_MODE must be off in production.');
  if (isOn(env, 'TEST_MODE')) errors.push('TEST_MODE must be off in production (it auto-loads demo UI data).');
  if (isOn(env, 'MICAHOST_ALLOW_SEPAY_TEST')) {
    errors.push('MICAHOST_ALLOW_SEPAY_TEST=1 lets an admin settle real invoices via a simulated SePay webhook; turn it off in production.');
  }
  if (get(env, 'MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE').trim() === '1') {
    warnings.push('MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE=1: mandatory admin/staff email OTP is BYPASSED (every bypass is audit-logged). Remove it as soon as SMTP/mailbox access works again.');
  }
  if (get(env, 'MICAHOST_ADMIN_PASSWORD')) {
    warnings.push('MICAHOST_ADMIN_PASSWORD is set — only needed while running `bun run admin:create`; remove it afterwards.');
  }
  // Đợt 17: leftover one-shot confirm flags in .env silently arm the
  // next stray admin:create / otp-reset run (Bun auto-loads .env).
  if (get(env, 'MICAHOST_ADMIN_CREATE_CONFIRM').trim() === '1') {
    warnings.push('MICAHOST_ADMIN_CREATE_CONFIRM=1 is set — it bypasses the confirm gate for minting another full admin; remove it after bootstrap.');
  }
  if (get(env, 'MICAHOST_ADMIN_OTP_RESET_CONFIRM').trim() === '1') {
    warnings.push('MICAHOST_ADMIN_OTP_RESET_CONFIRM=1 is set — it arms the break-glass admin OTP reset CLI; remove it after recovery.');
  }

  /* ---- Secrets that silently disable a feature when too short ---- */
  const sessionSecret = get(env, 'MICAHOST_SESSION_SECRET');
  if (sessionSecret && isWeakSecret(sessionSecret)) {
    errors.push('MICAHOST_SESSION_SECRET looks like a placeholder (repeated/predictable characters); use a random secret.');
  }
  if (sessionSecret && sessionSecret.length < 32) {
    errors.push('MICAHOST_SESSION_SECRET must be at least 32 chars when set (it signs VNC/guest-link tokens).');
  } else if (!sessionSecret) {
    warnings.push('MICAHOST_SESSION_SECRET unset: a signing secret is auto-generated into the DB. Setting it explicitly (32+ chars) keeps tokens valid across DB restores.');
  }
  const wakeSecret = get(env, 'MICAHOST_WAKE_LINK_SECRET');
  if (wakeSecret && wakeSecret.length < 16) {
    errors.push('MICAHOST_WAKE_LINK_SECRET must be at least 16 chars when set, otherwise wake links silently never issue.');
  } else if (wakeSecret && (wakeSecret.length < 32 || isWeakSecret(wakeSecret))) {
    warnings.push('MICAHOST_WAKE_LINK_SECRET should be a random 32+ char secret (it signs public wake links).');
  }

  /* ---- Feature groups: all-or-nothing ---- */
  const sepay = checkGroup(env, 'SePay', ['SEPAY_BANK_CODE', 'SEPAY_ACCOUNT_NUMBER', 'SEPAY_WEBHOOK_TOKEN'], ['SEPAY_ACCOUNT_NAME', 'SEPAY_MEMO_PREFIX'], errors);
  if (sepay && get(env, 'SEPAY_WEBHOOK_TOKEN') && get(env, 'SEPAY_WEBHOOK_TOKEN').length < 16) {
    errors.push('SEPAY_WEBHOOK_TOKEN must be at least 16 chars (it is the only webhook authentication).');
  }
  if (!sepay) warnings.push('SePay not configured via env: VietQR auto-verification is off unless configured in Admin settings.');
  const paypal = checkGroup(env, 'PayPal', ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET'], ['PAYPAL_WEBHOOK_ID', 'PAYPAL_MODE'], errors);
  if (get(env, 'PAYPAL_MODE') && !['live', 'sandbox'].includes(get(env, 'PAYPAL_MODE'))) {
    errors.push('PAYPAL_MODE must be "live" or "sandbox".');
  }
  // H4: sandbox captures are fake money — never settle production invoices.
  if (get(env, 'PAYPAL_MODE') === 'sandbox') {
    errors.push('PAYPAL_MODE=sandbox is not allowed in production (sandbox captures would settle real invoices with fake money). Set PAYPAL_MODE=live with live credentials, or remove the PayPal group.');
  } else if (paypal && !get(env, 'PAYPAL_MODE')) {
    errors.push('PAYPAL_MODE must be set explicitly to "live" in production when PayPal credentials are configured (the default is sandbox).');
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
  // Bughunt41: a From nodemailer 11 refuses (fully quoted address,
  // address-as-display-name, empty domain label, ...) otherwise
  // boots clean, verifies OK, and fails every send with EENVELOPE.
  if (smtp && get(env, 'MICAHOST_EMAIL_FROM') && !isValidEmailAddressSpec(get(env, 'MICAHOST_EMAIL_FROM'))) {
    errors.push('MICAHOST_EMAIL_FROM must be a single address or "Name <address>" that the mailer accepts (no fully quoted address, no address as display name).');
  }
  if (!smtp) warnings.push('SMTP not configured: password-reset and notification email will not send.');

  checkGroup(env, 'Proxmox', ['MICAHOST_PROXMOX_URL', 'MICAHOST_PROXMOX_TOKEN_ID', 'MICAHOST_PROXMOX_TOKEN_SECRET'], [], errors);
  checkGroup(env, 'DirectAdmin', ['MICAHOST_DIRECTADMIN_URL', 'MICAHOST_DIRECTADMIN_USERNAME', 'MICAHOST_DIRECTADMIN_LOGIN_KEY'], [], errors);
  // M12: admin API tokens must not travel over plain http (loopback aside).
  for (const key of ['MICAHOST_PROXMOX_URL', 'MICAHOST_DIRECTADMIN_URL']) {
    const raw = get(env, key);
    if (!raw) continue;
    let parsed: URL | null = null;
    try { parsed = new URL(raw); } catch { /* reported below */ }
    const loopback = parsed && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname);
    if (!parsed || (parsed.protocol !== 'https:' && !loopback)) {
      errors.push(`${key} must be an https:// URL (API tokens would otherwise travel in clear text).`);
    }
  }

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
  if (isOn(env, 'MICAHOST_OVH_MOCK')) {
    // Real-logic R1: mock OVH provisioning is reachable in production
    // only behind this explicit operator flag (+ admin banner). It
    // spends nothing, so warn instead of refusing boot like card mock.
    warnings.push('MICAHOST_OVH_MOCK=1: mock OVH provisioning (fake nodes, no spending) is ENABLED in production. Turn it off outside a deliberate dry run.');
  }

  /* ---- Card top-up gateway (thẻ cào): partial config + mock guard ---- */
  checkGroup(
    env, 'Card top-up gateway',
    ['MICAHOST_CARD_PROVIDER_URL', 'MICAHOST_CARD_PARTNER_ID', 'MICAHOST_CARD_API_KEY'],
    ['MICAHOST_CARD_CALLBACK_SECRET'],
    errors,
  );
  const cardUrl = get(env, 'MICAHOST_CARD_PROVIDER_URL');
  if (cardUrl) {
    let parsed: URL | null = null;
    try { parsed = new URL(cardUrl); } catch { /* reported below */ }
    const loopback = parsed && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname);
    if (!parsed || (parsed.protocol !== 'https:' && !loopback)) {
      errors.push('MICAHOST_CARD_PROVIDER_URL must be an https:// URL (card PINs/API key would otherwise travel in clear text and the gateway silently disables).');
    }
  }
  if (cardUrl && !get(env, 'MICAHOST_CARD_CALLBACK_SECRET')) {
    warnings.push('MICAHOST_CARD_CALLBACK_SECRET unset: card-gateway callbacks are refused in production (fail closed); set it or rely on polling/admin review.');
  }
  // B3: a set-but-weak env secret overrides strong Admin settings at
  // verify time and is brute-forceable — boot error, not a warning.
  const cardCallbackSecret = get(env, 'MICAHOST_CARD_CALLBACK_SECRET');
  if (cardCallbackSecret && !isStrongSecret(cardCallbackSecret, 16)) {
    errors.push('MICAHOST_CARD_CALLBACK_SECRET must be at least 16 chars and not a weak/repeated placeholder (it is the only card-callback authentication and overrides Admin settings).');
  }
  if (isOn(env, 'MICAHOST_CARD_MOCK')) {
    // Launch guard: this was a warning, but mock cards mint real wallet
    // balance — exactly the demo-money hole a first deployment must not
    // ship with. Refuse to boot like the other demo flags above.
    errors.push('MICAHOST_CARD_MOCK must be off in production (mock scratch cards mint wallet balance).');
  }

  /* ---- Update signing: private key does not belong on the panel ---- */
  if (get(env, 'MICAHOST_UPDATE_PRIVATE_KEY')) {
    warnings.push('MICAHOST_UPDATE_PRIVATE_KEY is set on this host: the update-signing private key should live on the publisher machine, only MICAHOST_UPDATE_PUBLIC_KEY belongs on the panel.');
  }

  /* ---- Game file backups + offsite hook ---- */
  for (const key of [
    'MICAHOST_BACKUP_INTERVAL_HOURS', 'MICAHOST_BACKUP_KEEP_SCHEDULED',
    'MICAHOST_BACKUP_MANUAL_SLOTS', 'MICAHOST_BACKUP_MANUAL_COOLDOWN_MINUTES',
    'MICAHOST_BACKUP_QUOTA_DISK_FACTOR', 'MICAHOST_BACKUP_CONCURRENCY',
    'MICAHOST_BACKUP_OFFSITE_TIMEOUT_MINUTES', 'MICAHOST_BACKUP_GLOBAL_MAX_GIB',
    'MICAHOST_BACKUP_RETENTION_DAYS',
  ]) {
    const raw = get(env, key);
    if (raw && (!Number.isInteger(Number(raw)) || Number(raw) < 0)) {
      errors.push(`${key} must be a non-negative integer (got "${raw}").`);
    }
  }
  /* ---- Observability ---- */
  const logFormat = get(env, 'MICAHOST_LOG_FORMAT').toLowerCase();
  if (logFormat && !['json', 'text'].includes(logFormat)) {
    errors.push('MICAHOST_LOG_FORMAT must be "json" or "text" when set.');
  }
  const logLevel = get(env, 'MICAHOST_LOG_LEVEL').toLowerCase();
  if (logLevel && !['debug', 'info', 'warn', 'error'].includes(logLevel)) {
    errors.push('MICAHOST_LOG_LEVEL must be debug, info, warn or error when set.');
  }
  for (const key of ['MICAHOST_METRICS_TOKEN', 'MICAHOST_HEALTH_TOKEN']) {
    const value = get(env, key);
    if (value && value.length < 16) {
      warnings.push(`${key} is shorter than 16 chars; use a random 32+ char token (it gates /metrics and detailed /health).`);
    }
  }
  if (!get(env, 'MICAHOST_METRICS_TOKEN') && !get(env, 'MICAHOST_HEALTH_TOKEN')) {
    warnings.push('MICAHOST_METRICS_TOKEN/MICAHOST_HEALTH_TOKEN unset: /metrics is admin-session-only and detailed /health is unavailable to monitors.');
  }

  /* Bughunt32: public copy publishes 24h / keep 3 / manual-slot
     fallback 3 / 7-day .micasnap window (game page, panel, terms).
     Overriding the env numbers without updating that copy makes the
     shop lie, so warn instead of silently diverging. */
  for (const [key, published] of [
    ['MICAHOST_BACKUP_INTERVAL_HOURS', 24],
    ['MICAHOST_BACKUP_KEEP_SCHEDULED', 3],
    ['MICAHOST_BACKUP_MANUAL_SLOTS', 3],
    ['MICAHOST_SNAP_WINDOW_DAYS', 7],
  ] as const) {
    const raw = get(env, key);
    if (raw && Number(raw) !== published) {
      warnings.push(`${key}=${raw} differs from the published backup/retention copy (${published}); update the public copy (game page, panel, terms) or revert it.`);
    }
  }

  if (!get(env, 'MICAHOST_BACKUP_OFFSITE_CMD')) {
    warnings.push('MICAHOST_BACKUP_OFFSITE_CMD unset: game file backups stay on the panel disk only (no offsite copy). See docs/deploy.md section 5 for rclone/restic hook examples.');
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
