/**
 * Round8 (privacy/export): one shared secret-name/value detector.
 *
 * Four surfaces each kept their own list and they disagreed:
 * mica-egg missed SIGNING_KEY, code-hosting missed WEBHOOK_URL /
 * DATABASE_URL / DB_PASS, the .micasnap variable filter let a Discord
 * webhook + a postgres://user:pass@ URL ride in a handover file, and
 * recipe config accepted a Slack webhook / empty-user redis URL /
 * Telegram bot token under innocuous keys. A shareable export must
 * treat the same names and value shapes as secret everywhere.
 */

/** Env/config names that carry a credential even when the egg or
 *  config author forgot the `secret` rule. Suffix exemptions keep
 *  allocation/identity knobs (RCON_PORT, SERVER_NAME, STEAM_USERNAME,
 *  DATABASE_HOST) from being misread as the secret itself. */
const SECRET_ENV_KEY_RE = new RegExp([
  'PASSWORD', 'PASSWD', 'PASSPHRASE',
  '(^|_)PASS(_|$)', '(^|_)PWD(_|$)',
  'SECRET', 'TOKEN', 'CREDENTIAL',
  '(^|_)KEY(_|$)', 'API_?KEY', 'LICENSE',
  'PRIVATE', '(^|_)AUTH(_|$)', 'AUTH_?KEY',
  'WEBHOOK', 'DSN', 'CONNECTION_?STRING',
  'DATABASE_?(URL|URI)', '(^|_)(DB|REDIS|MONGO|MYSQL|POSTGRES|AMQP)_?(URL|URI)(_|$)',
  'COOKIE', 'JWT', 'BEARER', 'SALT', 'SIGNING', 'ENCRYPTION',
  '(^|_)OTP(_|$)', 'CERTIFICATE', '(^|_)SSH(_|$)', '(^|_)GPG(_|$)',
].join('|'));

const NON_SECRET_SUFFIX_RE = /(^|_)(PORT|NAME|USER|USERNAME|HOST|IP)$/;

export function looksSecretEnvKey(envVariable: string): boolean {
  const key = String(envVariable ?? '').toUpperCase();
  if (!key) return false;
  if (NON_SECRET_SUFFIX_RE.test(key)) return false;
  return SECRET_ENV_KEY_RE.test(key);
}

/** Credential-bearing values under innocuous keys: userinfo URLs
 *  (including the empty-user redis://:pass@ form), chat webhooks,
 *  bot tokens, cloud/VCS keys, PEM private keys and JWTs. */
const SECRET_VALUE_RE = new RegExp([
  '[a-z][a-z0-9+.-]*:\\/\\/[^/\\s@]*:[^/\\s@]+@',
  'discord(?:app)?\\.com\\/api\\/webhooks\\/\\d+\\/',
  'hooks\\.slack\\.com\\/services\\/',
  '\\b\\d{6,}:[A-Za-z0-9_-]{30,}\\b',
  '\\bgh[pousr]_[A-Za-z0-9]{20,}\\b',
  '\\bgithub_pat_[A-Za-z0-9_]{20,}\\b',
  '\\bAKIA[0-9A-Z]{16}\\b',
  '-----BEGIN [A-Z ]*PRIVATE KEY-----',
  '\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{5,}\\b',
].join('|'), 'i');

export function looksSecretValue(value: string): boolean {
  return SECRET_VALUE_RE.test(String(value ?? ''));
}

/** Config-key segments (already split on separators/camelCase and
 *  lowercased by the caller) that mark a secret value. Shared by the
 *  recipe config guard and the .micasnap config redactor so a key
 *  blocked in one shareable format is blocked in the other. */
export const SECRET_CONFIG_SEGMENTS = new Set([
  'password', 'passwd', 'pass', 'passphrase', 'pwd', 'token', 'secret',
  'credential', 'credentials', 'apikey', 'privatekey', 'webhook', 'dsn',
  'auth', 'license', 'cookie', 'jwt', 'bearer', 'salt',
]);

const SECRET_KEY_PREFIXES = new Set([
  'api', 'private', 'signing', 'encryption', 'access', 'master',
  'client', 'server', 'secret', 'auth', 'session', 'ssh', 'gpg',
  'license', 'consumer',
]);

const CONNECTION_PREFIXES = new Set([
  'database', 'db', 'redis', 'mongo', 'mysql', 'postgres', 'amqp',
  'connection',
]);

/** Index of the first secret segment in a split config key, or -1.
 *  Pair forms: signing-key, database-url, connection-string, … */
export function secretConfigSegmentIndex(parts: string[]): number {
  return parts.findIndex((seg, i) => SECRET_CONFIG_SEGMENTS.has(seg)
    || (parts[i + 1] === 'key' && SECRET_KEY_PREFIXES.has(seg))
    || (['url', 'uri', 'string'].includes(parts[i + 1] ?? '')
      && CONNECTION_PREFIXES.has(seg)));
}
