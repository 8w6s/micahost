import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isProductionEnv, validateProductionEnv } from './env-validation';
import { isDangerousEnvKey } from './dangerous-env';

export interface EnvEntry {
  key: string;
  value: string;
  masked: string;
}

/* Đợt 24: resolve per call (MICAHOST_ENV_FILE override, else
   cwd/.env). The import-time constant made the module's target
   depend on which test file imported it first in a shared bun test
   process — env-store.test then wrote the repo .env instead of its
   temp dir (CI flake). */
const envPath = () => process.env.MICAHOST_ENV_FILE?.trim()
  ? resolve(process.env.MICAHOST_ENV_FILE.trim())
  : resolve(process.cwd(), '.env');

function normalizedKey(rawKey: string): string {
  const key = rawKey.trim().toUpperCase();
  if (!/^[A-Z_][A-Z0-9_]{1,63}$/.test(key)) {
    throw new Error('Tên biến môi trường phải bắt đầu bằng chữ hoặc dấu gạch dưới (2–64 ký tự).');
  }
  return key;
}

function writeEnvAtomic(content: string) {
  const target = envPath();
  const temporary = `${target}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, target);
}

function serializeValue(value: string): string {
  // Prefer single quotes or backticks first so Bun preserves backslashes (\n, \t, \\) literally.
  // Only $ needs escaping as \$ across Bun's quoted .env delimiters; if double quotes are used, also escape \ and ".
  const quote = ["'", '`', '"'].find((candidate) => !value.includes(candidate));
  if (!quote) {
    throw new Error('Giá trị không được chứa đồng thời cả ba kiểu dấu nháy. Hãy cấu hình trực tiếp trên máy chủ.');
  }
  if (quote === '"') {
    const escaped = value
      .replaceAll('\\', '\\\\')
      .replaceAll('"', '\\"')
      .replaceAll('$', '\\$');
    return `"${escaped}"`;
  }
  return `${quote}${value.replaceAll('$', '\\$')}${quote}`;
}

function unserializeValue(raw: string): string {
  for (const quote of ["'", '`', '"'] as const) {
    if (raw.length >= 2 && raw.startsWith(quote) && raw.endsWith(quote)) {
      const inner = raw.slice(1, -1);
      if (quote === '"') {
        return inner.replace(/\\([\\"$nrt])/g, (_, ch: string) => {
          if (ch === 'n') return '\n';
          if (ch === 'r') return '\r';
          if (ch === 't') return '\t';
          return ch;
        });
      }
      return inner.replaceAll('\\$', '$');
    }
  }
  return raw;
}

function maskValue(val: string): string {
  // Fixed length so the mask does not leak the secret's length.
  return val ? '••••••••' : '';
}

/** Variables that turn .env editing into code execution / loader hijack or
 *  break the update trust chain. Full admin or not, these are set on the
 *  server directly, never through the panel (admin M5). */
const BLOCKED_ENV_KEYS = new Set([
  'NODE_OPTIONS', 'NODE_PATH', 'PATH', 'HOME', 'SHELL', 'IFS', 'ENV', 'BASH_ENV',
  'MICAHOST_UPDATE_PUBLIC_KEY',
  // L9 (bughunt11): shell hook, boot mode, DB location and signing/config
  // secrets are server-side changes — a panel edit would silently desync
  // web vs API/scheduler processes or break decryptability on restart.
  'MICAHOST_BACKUP_OFFSITE_CMD', 'NODE_ENV', 'MICAHOST_ENV', 'MICAHOST_DB',
  'MICAHOST_SESSION_SECRET', 'MICAHOST_CONFIG_ENCRYPTION_KEY',
  'MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS', 'MICAHOST_WAKE_LINK_SECRET',
  // Bughunt14: flags that mint money / bypass auth / spoof identity must
  // never be flipped from the panel — upsert applies process.env
  // immediately, bypassing the production boot gate entirely. Same for
  // native-lib paths, provider endpoints (secret exfiltration via a
  // redirected check), bind addresses and proxy settings.
  'MICAHOST_CARD_MOCK', 'MICAHOST_ALLOW_SEPAY_TEST', 'PAYPAL_MODE',
  'MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE',
  'MICAHOST_TRUST_PROXY', 'MICAHOST_TRUST_CLOUDFLARE',
  'MICAHOST_OVH_ALLOW_ORDER', 'MICAHOST_OVH_MOCK', 'MICAHOST_DNS_PROVIDER',
  'MICAHOST_DEMO_MODE', 'TEST_MODE',
  'MICAHOST_SHIBADB_LIB', 'MICAHOST_SHIBADB_PASSWORD', 'MICAHOST_SHIBADB_PATH',
  'MICAHOST_API_HOST', 'MICAHOST_API_ALLOW_PUBLIC', 'HOST', 'PORT',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'MICAHOST_BACKUP_DIR', 'MICAHOST_AGE_POLICY_ENFORCED',
  'MICAHOST_PROXMOX_URL', 'MICAHOST_DIRECTADMIN_URL',
  'MICAHOST_CARD_PROVIDER_URL', 'MICAHOST_SMTP_URL',
  // Round4: same classes, missed keys — provider endpoint overrides
  // (OVH public base was an SSRF fetch, VNC WS URL receives the
  // single-use console token, Discord webhook is a credential),
  // observability gate tokens, one-shot bootstrap confirms/password,
  // the update-signing private key, proxy-trust list, Caddy domain,
  // bind ports, customer-facing panel/NAT addresses, game-subdomain
  // namespace, and log verbosity are all server-side changes.
  'MICAHOST_OVH_ENDPOINT', 'MICAHOST_OVH_PUBLIC_API_BASE',
  'MICAHOST_VNC_WS_URL', 'MICAHOST_DISCORD_WAKE_WEBHOOK_URL',
  'MICAHOST_HEALTH_TOKEN', 'MICAHOST_METRICS_TOKEN',
  'MICAHOST_ADMIN_PASSWORD', 'MICAHOST_ADMIN_CREATE_CONFIRM',
  'MICAHOST_ADMIN_OTP_RESET_CONFIRM', 'MICAHOST_UPDATE_PRIVATE_KEY',
  'MICAHOST_TRUSTED_PROXY_IPS', 'MICAHOST_DOMAIN',
  'MICAHOST_API_PORT', 'MICAHOST_WAKE_PROXY_PORT', 'MICAHOST_WAKE_NODE_PORT',
  'MICAHOST_WAKE_PROXY_EMBEDDED',
  'MICAHOST_SERVER_PANEL_URL', 'MICAHOST_NAT_PUBLIC_HOST',
  'MICAHOST_GAME_DOMAIN', 'MICAHOST_CLOUDFLARE_ZONE_ID',
  'MICAHOST_LOG_LEVEL', 'MICAHOST_LOG_FORMAT',
  // Round7 (authz backlog): the container blocked-env list
  // (startup-quote/agent) already refused these loader/interpreter
  // keys, but the panel .env editor did not — a panel edit could
  // plant CLASSPATH/JAVA_TOOL_OPTIONS/PYTHONSTARTUP/… that the next
  // panel/agent-adjacent JVM/Python/shell process inherits, plus
  // package-manager registry redirection for the next install.
  'CLASSPATH', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS',
  'PYTHONSTARTUP', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONEXECUTABLE',
  'RUBYOPT', 'RUBYLIB', 'PERL5OPT', 'PERL5LIB',
  'GLIBC_TUNABLES', 'OPENSSL_CONF', 'SSLKEYLOGFILE',
  'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF',
  'BUN_INSTALL', 'COREPACK_HOME', 'PNPM_HOME', 'ZDOTDIR', 'SHELLOPTS',
  'VIRTUAL_ENV', 'CONDA_PREFIX', 'GEM_HOME', 'BUNDLE_GEMFILE',
  'CARGO_HOME', 'RUSTUP_HOME', 'GOPATH', 'DENO_DIR',
]);
const BLOCKED_ENV_PREFIXES = ['LD_', 'DYLD_', 'BUN_CONFIG_', 'MICAHOST_CUSTOM_',
  'GIT_CONFIG_', 'NPM_CONFIG_', 'PIP_', 'UV_', 'COREPACK_',
  // Agent/Docker settings live on game nodes, never in the panel .env;
  // planting them here only creates a false sense of configuration.
  'MICA_AGENT_', 'MICA_DOCKER_'];

export function isBlockedEnvKey(rawKey: string): boolean {
  const key = rawKey.trim().toUpperCase();
  // Panel-specific keys above + the shared dangerous-env blocklist
  // (PYTHONPATH/JAVA_TOOL_OPTIONS/RUBYOPT/NPM_CONFIG_*/…).
  return BLOCKED_ENV_KEYS.has(key)
    || BLOCKED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    || isDangerousEnvKey(key);
}

/** Bughunt14: a panel edit must not introduce a production config error
 *  the boot gate would have refused (mock payments, sandbox PayPal,
 *  missing origin...). Pre-existing errors do not block edits, so the
 *  panel can still be used to FIX a broken config. */
function assertNoNewProductionErrors(candidate: Record<string, string | undefined>) {
  if (!isProductionEnv(candidate) && !isProductionEnv(process.env)) return;
  const before = new Set(validateProductionEnv(process.env).errors);
  const introduced = validateProductionEnv(candidate).errors.filter((e) => !before.has(e));
  if (introduced.length) {
    throw new Error(`Thay đổi này tạo cấu hình production không an toàn: ${introduced[0]}`);
  }
}

function assertEnvKeyAllowed(key: string) {
  if (isBlockedEnvKey(key)) {
    throw new Error(`Biến ${key} bị chặn vì lý do bảo mật (thực thi mã/nạp thư viện/khóa tin cậy). Hãy cấu hình trực tiếp trên máy chủ.`);
  }
}

export function readEnvEntries(): EnvEntry[] {
  if (!existsSync(envPath())) return [];
  const raw = readFileSync(envPath(), 'utf8');
  const entries: EnvEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(key)) continue;
    const rawVal = trimmed.slice(eqIdx + 1).trim();
    const value = unserializeValue(rawVal);
    entries.push({ key, value, masked: maskValue(value) });
  }
  return entries;
}

/** L9: cross-process read-modify-write lock so concurrent env edits
 *  cannot lose each other's updates. Bounded wait, stale lock stolen. */
function withEnvLock<T>(fn: () => T): T {
  const lockDir = `${envPath()}.lock`;
  const deadline = Date.now() + 5_000;
  for (;;) {
    try { mkdirSync(lockDir); break; } catch {
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 30_000) { rmSync(lockDir, { recursive: true, force: true }); continue; }
      } catch { continue; }
      if (Date.now() > deadline) throw new Error('Đang có thao tác sửa .env khác; thử lại sau ít giây.');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); } finally { rmSync(lockDir, { recursive: true, force: true }); }
}

export function upsertEnvEntry(rawKey: string, rawValue: string) {
  return withEnvLock(() => upsertEnvEntryLocked(rawKey, rawValue));
}

function upsertEnvEntryLocked(rawKey: string, rawValue: string) {
  const key = normalizedKey(rawKey);
  assertEnvKeyAllowed(key);
  if (rawValue.length > 8192 || /[\r\n\0]/.test(rawValue)) {
    throw new Error('Giá trị tối đa 8192 ký tự và không chứa xuống dòng hoặc ký tự NUL.');
  }
  const value = rawValue;
  assertNoNewProductionErrors({ ...process.env, [key]: value });
  const serialized = serializeValue(value);
  const lines = existsSync(envPath()) ? readFileSync(envPath(), 'utf8').split(/\r?\n/) : [];
  let updated = false;
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return line;
    const lineKey = trimmed.slice(0, eqIdx).trim().toUpperCase();
    if (lineKey === key) {
      updated = true;
      return `${key}=${serialized}`;
    }
    return line;
  });
  if (!updated) {
    nextLines.push(`${key}=${serialized}`);
  }
  const finalContent = nextLines.filter((l, i, arr) => !(i === arr.length - 1 && l === '')).join('\n') + '\n';
  writeEnvAtomic(finalContent);
  process.env[key] = value;
}

export function deleteEnvEntry(rawKey: string) {
  return withEnvLock(() => deleteEnvEntryLocked(rawKey));
}

function deleteEnvEntryLocked(rawKey: string) {
  const key = normalizedKey(rawKey);
  assertEnvKeyAllowed(key);
  const candidate = { ...process.env };
  delete candidate[key];
  assertNoNewProductionErrors(candidate);
  if (!existsSync(envPath())) {
    delete process.env[key];
    return;
  }
  const lines = readFileSync(envPath(), 'utf8').split(/\r?\n/);
  const nextLines = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return true;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return true;
    return trimmed.slice(0, eqIdx).trim().toUpperCase() !== key;
  });
  const trimmedBody = nextLines.join('\n').trimEnd();
  writeEnvAtomic(trimmedBody ? `${trimmedBody}\n` : '');
  delete process.env[key];
}
