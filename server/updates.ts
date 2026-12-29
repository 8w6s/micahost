import { Buffer } from 'node:buffer';
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, posix, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { database } from './accounts';
import { clampLimit, clampOffset } from './pagination';

const WORKSPACE_ROOT = realpathSync(resolve(process.cwd()));
const UPDATES_DIR = resolve(WORKSPACE_ROOT, 'data', 'updates');
const STAGING_DIR = resolve(UPDATES_DIR, 'staging');
const BACKUPS_DIR = resolve(UPDATES_DIR, 'backups');
const KEYS_DIR = resolve(UPDATES_DIR, 'keys');
const LOCK_PATH = resolve(UPDATES_DIR, '.update.lock');
const JOURNAL_PATH = resolve(UPDATES_DIR, 'journal.json');

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_DECOMPRESSED_BYTES = 50 * 1024 * 1024;
export const MAX_UPDATE_FILES = 200;
export const MAX_SINGLE_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_BACKUP_SNAPSHOTS = 20;
const LOCK_STALE_MS = 5 * 60 * 1000;

export const ALLOWED_UPDATE_PREFIXES = [
  'src/components/',
  'src/styles/',
  'src/lib/',
  'src/pages/',
  'server/',
  'public/fonts/',
  'public/assets/',
] as const;

const SAFE_PUBLIC_EXTENSIONS = new Set([
  '.woff2',
  '.woff',
  '.ttf',
  '.otf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.avif',
  '.ico',
  '.gif',
]);

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const VALID_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

export interface ModularUiConfig {
  brandColor: string;
  brandHover: string;
  bgColor: string;
  surfaceColor: string;
  radiusPx: number;
  fontFamily: string;
  localFontName: string;
  localFontUrl: string;
  siteNotice: string;
  updatedAt: number;
}

export interface MicaupFileEntry {
  path: string;
  encoding: 'utf8' | 'base64';
  content: string;
  action?: 'upsert' | 'delete';
}

export interface MicaupManifest {
  id: string;
  version: string;
  name: string;
  description: string;
  createdAt: string;
  keyId?: string;
  checksum: string;
  signature: string;
}

export interface MicaupPackage {
  format: 'micaup-v1';
  manifest: MicaupManifest;
  uiConfig?: Partial<ModularUiConfig>;
  files?: MicaupFileEntry[];
}

export interface SystemUpdateRow {
  id: string;
  package_id: string;
  version: string;
  name: string;
  description: string;
  filename: string;
  checksum: string;
  file_count: number;
  has_ui_config: number;
  status: 'applied' | 'rolled_back' | 'failed' | 'recovery_failed';
  applied_by: string;
  applied_at: number;
  rolled_back_at: number | null;
}

interface BackupFileRecord {
  path: string;
  existed: boolean;
  contentBase64?: string;
  mode?: number;
  appliedSha256: string | null;
}

interface BackupSnapshot {
  version: 1;
  updateId: string;
  hasUiConfig: boolean;
  previousUiConfig: ModularUiConfig;
  appliedUiUpdatedAt: number;
  files: BackupFileRecord[];
  snapshotChecksum: string;
  snapshotSignature?: string;
}

interface UpdateJournal {
  updateId: string;
  backupPath: string;
  startedAt: number;
  status: 'applying' | 'rolling_back';
}

const DEFAULT_UI_CONFIG: ModularUiConfig = {
  brandColor: '',
  brandHover: '',
  bgColor: '',
  surfaceColor: '',
  radiusPx: -1,
  fontFamily: '',
  localFontName: '',
  localFontUrl: '',
  siteNotice: '',
  updatedAt: 0,
};

let schemaReadyFor: ReturnType<typeof database> | null = null;

export function ensureUpdatesSchema() {
  const db = database();
  if (schemaReadyFor === db) return;
  db.run(`
    CREATE TABLE IF NOT EXISTS system_updates (
      id TEXT PRIMARY KEY,
      package_id TEXT NOT NULL,
      version TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      filename TEXT NOT NULL,
      checksum TEXT NOT NULL,
      file_count INTEGER NOT NULL DEFAULT 0,
      has_ui_config INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'applied',
      applied_by TEXT NOT NULL DEFAULT '',
      applied_at INTEGER NOT NULL,
      rolled_back_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_system_updates_applied_at ON system_updates(applied_at DESC);
    CREATE TABLE IF NOT EXISTS modular_ui_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      config_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  schemaReadyFor = db;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',')}}`;
}

function writeFileDurable(absTarget: string, data: Buffer | string, mode = 0o600) {
  const dir = dirname(absTarget);
  mkdirSync(dir, { recursive: true });
  const tmpPath = resolve(dir, `.tmp-${randomUUID()}`);
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, 'w', mode);
    writeFileSync(fd, buf);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    try { chmodSync(tmpPath, mode); } catch {}
    renameSync(tmpPath, absTarget);
    try { chmodSync(absTarget, mode); } catch {}
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch {}
    }
    throw err;
  }
}

export function computeKeyId(publicKeyPem: string): string {
  return createHash('sha256').update(publicKeyPem.trim()).digest('hex').slice(0, 16);
}

function assertKeypairMatches(publicKeyPem: string, privateKeyPem: string) {
  const probe = Buffer.from('micahost-ed25519-keypair-probe', 'utf8');
  let sig: Buffer;
  try {
    sig = sign(null, probe, privateKeyPem);
  } catch {
    throw new Error('Invalid Ed25519 private key.');
  }
  if (!verify(null, probe, publicKeyPem, sig)) {
    throw new Error('Ed25519 private key does not match the configured public key.');
  }
}

/*
 * Publisher-only helper used by pack-update CLI (or local single-node dev setup).
 * Uses atomic durable writes and verifies that publicKeyPem and privateKeyPem match.
 */
export function ensureEd25519Keypair(): { publicKeyPem: string; privateKeyPem: string; keyId: string } {
  const envPub = process.env.MICAHOST_UPDATE_PUBLIC_KEY?.trim();
  const envPriv = process.env.MICAHOST_UPDATE_PRIVATE_KEY?.trim();
  if (envPub || envPriv) {
    if (!envPub || !envPriv) {
      throw new Error('Both MICAHOST_UPDATE_PUBLIC_KEY and MICAHOST_UPDATE_PRIVATE_KEY must be provided together when signing via environment variables.');
    }
    assertKeypairMatches(envPub, envPriv);
    return { publicKeyPem: envPub, privateKeyPem: envPriv, keyId: computeKeyId(envPub) };
  }

  mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  const pubPath = resolve(KEYS_DIR, 'ed25519-pub.pem');
  const privPath = resolve(KEYS_DIR, 'ed25519-priv.pem');
  if (existsSync(pubPath) !== existsSync(privPath)) {
    // One half missing: regenerating would silently replace the trust
    // anchor (or orphan the private key). Fail loudly for manual repair.
    throw new Error('Ed25519 update keypair is incomplete (only one of ed25519-pub.pem / ed25519-priv.pem exists). Refusing to regenerate and replace the trust anchor.');
  }
  if (existsSync(pubPath) && existsSync(privPath)) {
    const publicKeyPem = readFileSync(pubPath, 'utf8');
    const privateKeyPem = readFileSync(privPath, 'utf8');
    assertKeypairMatches(publicKeyPem, privateKeyPem);
    return { publicKeyPem, privateKeyPem, keyId: computeKeyId(publicKeyPem) };
  }

  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  assertKeypairMatches(publicKey, privateKey);
  writeFileDurable(privPath, privateKey, 0o600);
  writeFileDurable(pubPath, publicKey, 0o644);
  return { publicKeyPem: publicKey, privateKeyPem: privateKey, keyId: computeKeyId(publicKey) };
}

/*
 * Receiver-side public key loader: never generates a private key during verification.
 * Only reads pinned MICAHOST_UPDATE_PUBLIC_KEY or existing ed25519-pub.pem.
 */
export function getTrustedUpdatePublicKey(): string {
  const envPub = process.env.MICAHOST_UPDATE_PUBLIC_KEY?.trim();
  if (envPub) return envPub;
  const pubPath = resolve(KEYS_DIR, 'ed25519-pub.pem');
  if (existsSync(pubPath)) {
    return readFileSync(pubPath, 'utf8');
  }
  throw new Error('No trusted Ed25519 public key configured (set MICAHOST_UPDATE_PUBLIC_KEY or place ed25519-pub.pem in data/updates/keys/).');
}

export function computeMicaupChecksum(pkg: {
  manifest: Omit<MicaupManifest, 'checksum' | 'signature'>;
  uiConfig?: Partial<ModularUiConfig>;
  files?: MicaupFileEntry[];
}): string {
  const canonical = canonicalStringify({
    format: 'micaup-v1',
    manifest: {
      id: pkg.manifest.id,
      version: pkg.manifest.version,
      name: pkg.manifest.name,
      description: pkg.manifest.description,
      createdAt: pkg.manifest.createdAt,
      keyId: pkg.manifest.keyId ?? null,
    },
    uiConfig: pkg.uiConfig ?? null,
    files: (pkg.files ?? []).map((f) => ({
      path: f.path,
      encoding: f.encoding,
      action: f.action ?? 'upsert',
      content: f.content,
    })),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function signMicaupChecksum(checksumHex: string, privateKeyPem?: string): string {
  const priv = privateKeyPem ?? ensureEd25519Keypair().privateKeyPem;
  return sign(null, Buffer.from(checksumHex, 'utf8'), priv).toString('base64');
}

export function verifyMicaupSignature(checksumHex: string, signatureBase64: string, expectedKeyId?: string, publicKeyPem?: string): boolean {
  if (!signatureBase64 || !STRICT_BASE64_RE.test(signatureBase64)) return false;
  let pub: string;
  try {
    pub = publicKeyPem ?? getTrustedUpdatePublicKey();
  } catch {
    return false;
  }
  if (expectedKeyId && computeKeyId(pub) !== expectedKeyId) {
    return false;
  }
  try {
    return verify(null, Buffer.from(checksumHex, 'utf8'), pub, Buffer.from(signatureBase64, 'base64'));
  } catch {
    return false;
  }
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const noBuild = v.split('+')[0];
    const dash = noBuild.indexOf('-');
    const core = dash >= 0 ? noBuild.slice(0, dash) : noBuild;
    const pre = dash >= 0 ? noBuild.slice(dash + 1) : '';
    const [maj, min, pat] = core.split('.').map((n) => Number(n));
    return { maj, min, pat, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.maj !== pb.maj) return pa.maj > pb.maj ? 1 : -1;
  if (pa.min !== pb.min) return pa.min > pb.min ? 1 : -1;
  if (pa.pat !== pb.pat) return pa.pat > pb.pat ? 1 : -1;
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  // SemVer prerelease: dot identifiers; numeric compare numerically and
  // rank below alphanumeric; shorter list ranks lower when prefix-equal.
  const ai = pa.pre.split('.');
  const bi = pb.pre.split('.');
  for (let i = 0; i < Math.max(ai.length, bi.length); i++) {
    if (ai[i] === undefined) return -1;
    if (bi[i] === undefined) return 1;
    if (ai[i] === bi[i]) continue;
    const an = /^\d+$/.test(ai[i]);
    const bn = /^\d+$/.test(bi[i]);
    if (an && bn) return Number(ai[i]) > Number(bi[i]) ? 1 : -1;
    if (an !== bn) return an ? -1 : 1;
    return ai[i] < bi[i] ? -1 : 1;
  }
  return 0;
}

export function normalizeUpdatePath(rawPath: string): string {
  if (typeof rawPath !== 'string') throw new Error('File path must be a string.');
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes(':')) {
    throw new Error(`Invalid file path: ${rawPath}`);
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || trimmed.endsWith('/') || trimmed.endsWith('\\')) {
    throw new Error(`Path must be a relative file path: ${rawPath}`);
  }
  const slashPath = trimmed.replace(/\\/g, '/');
  const normalized = posix.normalize(slashPath);
  if (
    !normalized ||
    normalized === '.' ||
    normalized.startsWith('..') ||
    normalized.includes('/../') ||
    normalized.startsWith('/') ||
    normalized.endsWith('/')
  ) {
    throw new Error(`Path traversal or directory path blocked: ${rawPath}`);
  }

  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.' || segment === '..' || WINDOWS_RESERVED_NAMES.test(segment)) {
      throw new Error(`Disallowed path segment "${segment}" in ${rawPath}`);
    }
  }

  const allowed = ALLOWED_UPDATE_PREFIXES.some((prefix) => normalized.startsWith(prefix));
  if (!allowed) {
    throw new Error(`Path outside allowed modular directories: ${normalized}`);
  }

  if (normalized.startsWith('public/')) {
    const ext = extname(normalized).toLowerCase();
    if (!SAFE_PUBLIC_EXTENSIONS.has(ext)) {
      throw new Error(`Disallowed public asset extension "${ext}" in ${normalized}`);
    }
  }

  const abs = resolve(WORKSPACE_ROOT, normalized);
  if (!abs.startsWith(WORKSPACE_ROOT + '/') && !abs.startsWith(WORKSPACE_ROOT + '\\')) {
    throw new Error(`Resolved path escaped workspace: ${normalized}`);
  }
  return normalized;
}

export function assertSafeTargetFile(relPath: string): { abs: string; exists: boolean; mode: number; size: number } {
  const parts = relPath.split('/');
  let current = WORKSPACE_ROOT;
  for (let i = 0; i < parts.length; i++) {
    current = resolve(current, parts[i]);
    if (!existsSync(current)) {
      return { abs: resolve(WORKSPACE_ROOT, relPath), exists: false, mode: 0o644, size: 0 };
    }
    const st = lstatSync(current);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink blocked at: ${parts.slice(0, i + 1).join('/')}`);
    }
    const real = realpathSync(current);
    if (!real.startsWith(WORKSPACE_ROOT)) {
      throw new Error(`Realpath escaped workspace: ${relPath}`);
    }
    const isLast = i === parts.length - 1;
    if (isLast) {
      if (st.isDirectory()) throw new Error(`Target path is a directory, not a file: ${relPath}`);
      if (!st.isFile()) throw new Error(`Target path is not a regular file (FIFO/device blocked): ${relPath}`);
      if (st.nlink > 1) throw new Error(`Hardlinked target file blocked: ${relPath}`);
      if (st.size > MAX_SINGLE_FILE_BYTES) {
        throw new Error(`Existing target file exceeds backup size limit (${MAX_SINGLE_FILE_BYTES} bytes): ${relPath}`);
      }
      return { abs: current, exists: true, mode: st.mode & 0o777, size: st.size };
    }
    if (!st.isDirectory()) {
      throw new Error(`Parent path is not a directory: ${parts.slice(0, i + 1).join('/')}`);
    }
  }
  return { abs: resolve(WORKSPACE_ROOT, relPath), exists: false, mode: 0o644, size: 0 };
}

function sanitizeColor(raw: unknown): string {
  const val = String(raw ?? '').trim();
  if (!val) return '';
  return VALID_HEX_COLOR_RE.test(val) ? val : '';
}

function sanitizeFontUrl(raw: unknown): string {
  const val = String(raw ?? '').trim();
  if (!val || val.length > 200) return '';
  /* Sec round4: the URL is interpolated into a <style set:html> block
     (Workspace.astro), so a denylist missed `</style><script>…`
     breakouts (no quote/paren needed). Strict path charset only:
     no angle brackets, backslash, whitespace/control, semicolon or
     percent-escapes can reach the CSS string. */
  if (!/^\/(?:fonts|assets)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(val)) return '';
  if (val.includes('..') || val.includes('//')) return '';
  const ext = extname(val).toLowerCase();
  if (!['.woff2', '.woff', '.ttf', '.otf'].includes(ext)) return '';
  return val;
}

function sanitizeFontName(raw: unknown): string {
  const val = String(raw ?? '').trim().slice(0, 80);
  /*
   * Disallow quotes entirely so embedding inside single-quoted CSS @font-face
   * cannot break out of the string literal.
   */
  return /^[A-Za-z0-9 _,-]+$/.test(val) ? val : '';
}

function validateUiConfigSchema(ui: unknown) {
  if (!ui || typeof ui !== 'object' || Array.isArray(ui)) {
    throw new Error('Package "uiConfig" must be an object.');
  }
  const allowedKeys = new Set([
    'brandColor',
    'brandHover',
    'bgColor',
    'surfaceColor',
    'radiusPx',
    'fontFamily',
    'localFontName',
    'localFontUrl',
    'siteNotice',
    'updatedAt',
  ]);
  for (const [k, v] of Object.entries(ui as Record<string, unknown>)) {
    if (!allowedKeys.has(k)) {
      throw new Error(`Unknown uiConfig field: ${k}`);
    }
    if (k === 'radiusPx' || k === 'updatedAt') {
      if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v))) {
        throw new Error(`uiConfig.${k} must be a finite number.`);
      }
    } else if (v !== undefined && typeof v !== 'string') {
      throw new Error(`uiConfig.${k} must be a string.`);
    }
  }
}

function sanitizeUiConfigObject(parsed: Partial<ModularUiConfig>): ModularUiConfig {
  const r = parsed.radiusPx;
  const radiusPx = typeof r === 'number' && Number.isFinite(r) && r >= -1 && r <= 32 ? Math.round(r) : -1;
  return {
    brandColor: sanitizeColor(parsed.brandColor),
    brandHover: sanitizeColor(parsed.brandHover),
    bgColor: sanitizeColor(parsed.bgColor),
    surfaceColor: sanitizeColor(parsed.surfaceColor),
    radiusPx,
    fontFamily: sanitizeFontName(parsed.fontFamily),
    localFontName: sanitizeFontName(parsed.localFontName),
    localFontUrl: sanitizeFontUrl(parsed.localFontUrl),
    siteNotice: String(parsed.siteNotice ?? '').trim().slice(0, 240),
    updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : 0,
  };
}

export function getModularUiConfig(): ModularUiConfig {
  ensureUpdatesSchema();
  const db = database();
  const row = db.query<{ config_json: string }, []>('SELECT config_json FROM modular_ui_config WHERE id = 1').get();
  if (!row) return { ...DEFAULT_UI_CONFIG };
  try {
    return sanitizeUiConfigObject(JSON.parse(row.config_json) as Partial<ModularUiConfig>);
  } catch {
    return { ...DEFAULT_UI_CONFIG };
  }
}

export function saveModularUiConfig(input: Partial<ModularUiConfig>, preserveUpdatedAt?: number): ModularUiConfig {
  ensureUpdatesSchema();
  const current = getModularUiConfig();
  let radiusPx = current.radiusPx;
  if (input.radiusPx !== undefined) {
    const r = Number(input.radiusPx);
    if (Number.isFinite(r) && r >= -1 && r <= 32) {
      radiusPx = Math.round(r);
    }
  }
  const next: ModularUiConfig = {
    brandColor: input.brandColor !== undefined ? sanitizeColor(input.brandColor) : current.brandColor,
    brandHover: input.brandHover !== undefined ? sanitizeColor(input.brandHover) : current.brandHover,
    bgColor: input.bgColor !== undefined ? sanitizeColor(input.bgColor) : current.bgColor,
    surfaceColor: input.surfaceColor !== undefined ? sanitizeColor(input.surfaceColor) : current.surfaceColor,
    radiusPx,
    fontFamily: input.fontFamily !== undefined ? sanitizeFontName(input.fontFamily) : current.fontFamily,
    localFontName: input.localFontName !== undefined ? sanitizeFontName(input.localFontName) : current.localFontName,
    localFontUrl: input.localFontUrl !== undefined ? sanitizeFontUrl(input.localFontUrl) : current.localFontUrl,
    siteNotice: input.siteNotice !== undefined ? String(input.siteNotice).trim().slice(0, 240) : current.siteNotice,
    updatedAt: preserveUpdatedAt ?? Date.now(),
  };
  const db = database();
  db.query(
    `INSERT INTO modular_ui_config (id, config_json, updated_at) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
  ).run(JSON.stringify(next), next.updatedAt);
  return next;
}

export function renderModularUiCss(): string {
  const cfg = getModularUiConfig();
  const vars: string[] = [];
  if (cfg.brandColor) vars.push(`--brand: ${cfg.brandColor};`);
  if (cfg.brandHover) vars.push(`--brand-hover: ${cfg.brandHover};`);
  if (cfg.bgColor) vars.push(`--bg: ${cfg.bgColor};`);
  if (cfg.surfaceColor) vars.push(`--surface: ${cfg.surfaceColor};`);
  if (cfg.radiusPx >= 0) vars.push(`--radius: ${cfg.radiusPx}px;`);

  let fontFace = '';
  if (cfg.localFontName && cfg.localFontUrl) {
    const ext = extname(cfg.localFontUrl).toLowerCase();
    const fmt = ext === '.woff2' ? 'woff2' : ext === '.woff' ? 'woff' : ext === '.otf' ? 'opentype' : 'truetype';
    fontFace = `@font-face { font-family: '${cfg.localFontName}'; src: url('${cfg.localFontUrl}') format('${fmt}'); font-display: swap; }\n`;
  }

  const effectiveFont = cfg.fontFamily || (cfg.localFontName ? `'${cfg.localFontName}', 'Varela Round', sans-serif` : '');
  const bodyRule = effectiveFont ? `body { font-family: ${effectiveFont}; }\n` : '';
  const rootRule = vars.length ? `:root { ${vars.join(' ')} }\n` : '';
  return `${fontFace}${rootRule}${bodyRule}`.trim();
}

export function listSystemUpdates(limit = 50, offset = 0): SystemUpdateRow[] {
  ensureUpdatesSchema();
  const db = database();
  return db
    .query<SystemUpdateRow, [number, number]>(
      'SELECT * FROM system_updates ORDER BY applied_at DESC, rowid DESC LIMIT ? OFFSET ?',
    )
    .all(clampLimit(limit, 50, 200), clampOffset(offset));
}

function decodeEntryContent(entry: MicaupFileEntry): Buffer {
  if (entry.encoding === 'base64') {
    const compact = entry.content.replace(/\s+/g, '');
    if (compact.length > Math.ceil((MAX_SINGLE_FILE_BYTES * 4) / 3) + 4 || !STRICT_BASE64_RE.test(compact)) {
      throw new Error(`Invalid Base64 content in file: ${entry.path}`);
    }
    const buf = Buffer.from(compact, 'base64');
    if (buf.byteLength > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`File exceeds size limit (${MAX_SINGLE_FILE_BYTES} bytes): ${entry.path}`);
    }
    return buf;
  }
  const buf = Buffer.from(entry.content, 'utf8');
  if (buf.byteLength > MAX_SINGLE_FILE_BYTES) {
    throw new Error(`File exceeds size limit (${MAX_SINGLE_FILE_BYTES} bytes): ${entry.path}`);
  }
  return buf;
}

export function decodeMicaupBuffer(rawBuffer: Uint8Array): MicaupPackage {
  if (!(rawBuffer instanceof Uint8Array) || rawBuffer.byteLength === 0) {
    throw new Error('Empty .micaup package.');
  }
  if (rawBuffer.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error(`Package exceeds upload limit (${MAX_UPLOAD_BYTES} bytes).`);
  }

  const normalizedBytes = new Uint8Array(rawBuffer);
  const isGzip = normalizedBytes.length >= 2 && normalizedBytes[0] === 0x1f && normalizedBytes[1] === 0x8b;
  let jsonBytes: Uint8Array;
  try {
    jsonBytes = isGzip
      ? gunzipSync(normalizedBytes, { maxOutputLength: MAX_DECOMPRESSED_BYTES })
      : normalizedBytes;
  } catch {
    throw new Error('Failed to decompress .micaup package (corrupted or exceeds decompressed size limit).');
  }
  if (jsonBytes.byteLength > MAX_DECOMPRESSED_BYTES) {
    throw new Error('Decompressed .micaup payload exceeds safety limit.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(jsonBytes));
  } catch {
    throw new Error('Invalid JSON inside .micaup package.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid .micaup package root object.');
  }
  const pkg = parsed as Partial<MicaupPackage>;
  if (pkg.format !== 'micaup-v1' || !pkg.manifest || typeof pkg.manifest !== 'object') {
    throw new Error('Invalid .micaup package format (expected micaup-v1).');
  }

  const m = pkg.manifest;
  if (
    typeof m.id !== 'string' || !m.id.trim() || m.id.length > 80 ||
    typeof m.version !== 'string' || !SEMVER_RE.test(m.version) ||
    typeof m.name !== 'string' || !m.name.trim() || m.name.length > 120 ||
    typeof m.description !== 'string' || m.description.length > 400 ||
    typeof m.createdAt !== 'string' || Number.isNaN(Date.parse(m.createdAt)) ||
    (m.keyId !== undefined && (typeof m.keyId !== 'string' || !/^[0-9a-f]{16}$/.test(m.keyId))) ||
    typeof m.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(m.checksum) ||
    typeof m.signature !== 'string' || !m.signature.trim()
  ) {
    throw new Error('Invalid or incomplete .micaup manifest metadata.');
  }

  if (pkg.uiConfig !== undefined) {
    validateUiConfigSchema(pkg.uiConfig);
  }

  if (pkg.files !== undefined) {
    if (!Array.isArray(pkg.files)) throw new Error('Package "files" must be an array.');
    if (pkg.files.length > MAX_UPDATE_FILES) {
      throw new Error(`Package exceeds maximum file count (${MAX_UPDATE_FILES}).`);
    }
    const seenLowerPaths = new Set<string>();
    for (const entry of pkg.files) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error('Invalid file entry inside .micaup package.');
      }
      if (entry.encoding !== 'utf8' && entry.encoding !== 'base64') {
        throw new Error(`Unsupported encoding "${String(entry.encoding)}" for ${String(entry.path)}`);
      }
      if (entry.action !== undefined && entry.action !== 'upsert' && entry.action !== 'delete') {
        throw new Error(`Unsupported action "${String(entry.action)}" for ${String(entry.path)}`);
      }
      if (typeof entry.content !== 'string') {
        throw new Error(`File content must be a string for ${String(entry.path)}`);
      }
      const norm = normalizeUpdatePath(entry.path);
      const lowerKey = norm.toLowerCase();
      if (seenLowerPaths.has(lowerKey)) {
        throw new Error(`Duplicate target path in package (case-insensitive): ${norm}`);
      }
      seenLowerPaths.add(lowerKey);
      if ((entry.action ?? 'upsert') !== 'delete') {
        decodeEntryContent(entry);
      }
    }
  }

  const hasFiles = Array.isArray(pkg.files) && pkg.files.length > 0;
  const hasUi = Boolean(pkg.uiConfig && Object.keys(pkg.uiConfig).length > 0);
  if (!hasFiles && !hasUi) {
    throw new Error('Package contains neither files nor UI configuration changes.');
  }

  const expectedChecksum = computeMicaupChecksum({
    manifest: {
      id: m.id,
      version: m.version,
      name: m.name,
      description: m.description,
      createdAt: m.createdAt,
      keyId: m.keyId,
    },
    uiConfig: pkg.uiConfig,
    files: pkg.files,
  });
  if (m.checksum !== expectedChecksum) {
    throw new Error('Package SHA-256 checksum mismatch. File may be corrupted or modified.');
  }

  if (!verifyMicaupSignature(expectedChecksum, m.signature, m.keyId)) {
    throw new Error('Package Ed25519 signature verification failed.');
  }

  return pkg as MicaupPackage;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function withUpdateLock<T>(fn: () => T): T {
  mkdirSync(UPDATES_DIR, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const payload = JSON.stringify({ token, pid: process.pid, createdAt: Date.now() });

  const acquire = (): number => {
    try {
      return openSync(LOCK_PATH, 'wx', 0o600);
    } catch {
      if (existsSync(LOCK_PATH)) {
        try {
          const raw = readFileSync(LOCK_PATH, 'utf8');
          let existing: { token?: string; pid?: number; createdAt?: number } = {};
          try { existing = JSON.parse(raw); } catch { /* empty husk: crash between open('wx') and payload write */ }
          // Never steal from a live owner just for age: a 200-file apply
          // with fsync can legitimately exceed LOCK_STALE_MS. Age only
          // matters when the owner pid is gone (or the payload is the
          // empty husk of a crash between open('wx') and write).
          const ownerDead = Boolean(existing.pid) && existing.pid !== process.pid && !isPidAlive(existing.pid!);
          const bornAt = Number(existing.createdAt ?? 0) || lstatSync(LOCK_PATH).mtimeMs;
          const stale = ownerDead || (!existing.pid && Date.now() - bornAt > LOCK_STALE_MS);
          if (stale) {
            // Re-read before unlink so a fresh lock created by another
            // contender in between is never deleted under its owner.
            if (readFileSync(LOCK_PATH, 'utf8') !== raw) {
              throw new Error('Another update or rollback is currently in progress. Please try again shortly.');
            }
            try { unlinkSync(LOCK_PATH); } catch {}
            return openSync(LOCK_PATH, 'wx', 0o600);
          }
        } catch {}
      }
      throw new Error('Another update or rollback is currently in progress. Please try again shortly.');
    }
  };

  const fd = acquire();
  try {
    writeFileSync(fd, payload, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    return fn();
  } finally {
    try {
      if (existsSync(LOCK_PATH)) {
        const current = JSON.parse(readFileSync(LOCK_PATH, 'utf8')) as { token?: string };
        if (current.token === token) {
          unlinkSync(LOCK_PATH);
        }
      }
    } catch {}
  }
}

function writeFileAtomic(absTarget: string, data: Buffer, mode = 0o644): string {
  writeFileDurable(absTarget, data, mode);
  const writtenHash = createHash('sha256').update(readFileSync(absTarget)).digest('hex');
  const expectedHash = createHash('sha256').update(data).digest('hex');
  if (writtenHash !== expectedHash) {
    throw new Error('Post-write SHA-256 verification failed.');
  }
  return writtenHash;
}

function validateBackupSnapshot(snapshot: unknown, expectedUpdateId?: string): BackupSnapshot {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new Error('Invalid backup snapshot object.');
  }
  const s = snapshot as Partial<BackupSnapshot>;
  if (
    s.version !== 1 ||
    typeof s.updateId !== 'string' ||
    (expectedUpdateId && s.updateId !== expectedUpdateId) ||
    typeof s.hasUiConfig !== 'boolean' ||
    !s.previousUiConfig ||
    typeof s.previousUiConfig !== 'object' ||
    !Array.isArray(s.files) ||
    typeof s.snapshotChecksum !== 'string'
  ) {
    throw new Error('Invalid backup snapshot schema.');
  }

  for (const rec of s.files) {
    if (!rec || typeof rec !== 'object' || typeof rec.path !== 'string' || typeof rec.existed !== 'boolean') {
      throw new Error('Invalid file record inside backup snapshot.');
    }
    normalizeUpdatePath(rec.path);
    if (rec.existed) {
      if (typeof rec.contentBase64 !== 'string' || !STRICT_BASE64_RE.test(rec.contentBase64)) {
        throw new Error(`Invalid Base64 backup content for ${rec.path}`);
      }
      const bytes = Buffer.from(rec.contentBase64, 'base64');
      if (bytes.byteLength > MAX_SINGLE_FILE_BYTES) {
        throw new Error(`Backup file exceeds size limit: ${rec.path}`);
      }
    }
  }

  const expectedChecksum = createHash('sha256')
    .update(
      canonicalStringify({
        version: s.version,
        updateId: s.updateId,
        hasUiConfig: s.hasUiConfig,
        previousUiConfig: s.previousUiConfig,
        files: s.files,
      }),
    )
    .digest('hex');
  if (s.snapshotChecksum !== expectedChecksum) {
    throw new Error('Backup snapshot checksum mismatch. Refusing to restore tampered backup.');
  }
  return s as BackupSnapshot;
}

function restoreBackupFiles(files: BackupFileRecord[], checkConflicts = false) {
  const prepared = files.map((item) => {
    const safePath = normalizeUpdatePath(item.path);
    const targetInfo = assertSafeTargetFile(safePath);
    if (checkConflicts) {
      if (item.appliedSha256 === null) {
        if (targetInfo.exists) {
          throw new Error(`Rollback conflict: "${safePath}" was recreated after update.`);
        }
      } else {
        if (!targetInfo.exists) {
          throw new Error(`Rollback conflict: "${safePath}" was deleted manually after update.`);
        }
        const currentHash = createHash('sha256').update(readFileSync(targetInfo.abs)).digest('hex');
        if (currentHash !== item.appliedSha256) {
          throw new Error(`Rollback conflict: "${safePath}" was modified manually after update.`);
        }
      }
    }
    const data = item.existed && item.contentBase64 !== undefined ? Buffer.from(item.contentBase64, 'base64') : null;
    return { item, safePath, targetInfo, data };
  });

  for (const { item, targetInfo, data } of prepared) {
    if (item.existed && data !== null) {
      // Mask setuid/setgid/sticky from a snapshot mode: rollback must
      // never mint a setuid file under server/.
      writeFileAtomic(targetInfo.abs, data, (item.mode ?? 0o644) & 0o777);
    } else if (existsSync(targetInfo.abs)) {
      unlinkSync(targetInfo.abs);
    }
  }
}

function pruneOldBackups() {
  if (!existsSync(BACKUPS_DIR)) return;
  try {
    const db = database();
    const keepRows = db
      .query<{ id: string }, [number]>(
        "SELECT id FROM system_updates WHERE status IN ('applied', 'recovery_failed') ORDER BY applied_at DESC, rowid DESC LIMIT ?",
      )
      .all(MAX_BACKUP_SNAPSHOTS);
    const keepIds = new Set(keepRows.map((r) => r.id));
    for (const entry of readdirSync(BACKUPS_DIR)) {
      if (!keepIds.has(entry)) {
        try { rmSync(resolve(BACKUPS_DIR, entry), { recursive: true, force: true }); } catch {}
      }
    }
  } catch {}
}

export function recoverPendingJournalIfAny() {
  ensureUpdatesSchema();
  if (!existsSync(JOURNAL_PATH)) return;
  const journal = JSON.parse(readFileSync(JOURNAL_PATH, 'utf8')) as UpdateJournal;
  // Crash after the applied row committed but before journal unlink:
  // the update DID land — restoring the backup would revert files
  // while the DB says applied and replay stays blocked. Just clear it.
  if (journal?.updateId) {
    const applied = database()
      .query<{ id: string }, [string]>("SELECT id FROM system_updates WHERE id = ? AND status = 'applied' LIMIT 1")
      .get(journal.updateId);
    if (applied) {
      unlinkSync(JOURNAL_PATH);
      return;
    }
  }
  if (!journal || !journal.backupPath || !existsSync(journal.backupPath)) {
    throw new Error('Interrupted update journal found, but backup snapshot is missing. Manual inspection required.');
  }
  const snapshot = validateBackupSnapshot(JSON.parse(readFileSync(journal.backupPath, 'utf8')), journal.updateId);
  restoreBackupFiles(snapshot.files, false);
  if (snapshot.hasUiConfig) {
    saveModularUiConfig(snapshot.previousUiConfig, snapshot.previousUiConfig.updatedAt);
  }
  unlinkSync(JOURNAL_PATH);
}

export function applyMicaupBuffer(rawBuffer: Uint8Array, filename: string, actorEmail: string): SystemUpdateRow {
  ensureUpdatesSchema();
  return withUpdateLock(() => {
    recoverPendingJournalIfAny();

    const db = database();
    const unresolvedFailure = db
      .query<{ id: string; name: string }, []>("SELECT id, name FROM system_updates WHERE status = 'recovery_failed' LIMIT 1")
      .get();
    if (unresolvedFailure) {
      throw new Error(`System has an unresolved recovery_failed update ("${unresolvedFailure.name}"). Resolve it before applying new updates.`);
    }

    mkdirSync(STAGING_DIR, { recursive: true, mode: 0o700 });
    mkdirSync(BACKUPS_DIR, { recursive: true, mode: 0o700 });

    const updateId = randomUUID();
    const stagingPath = resolve(STAGING_DIR, `${updateId}.micaup`);
    const backupDir = resolve(BACKUPS_DIR, updateId);
    const backupFilePath = resolve(backupDir, 'backup.json');
    let backupSnapshot: BackupSnapshot | null = null;
    let filesystemMutated = false;
    let pkgMeta: { id: string; version: string; name: string; description: string; checksum: string } | null = null;

    try {
      if (rawBuffer.byteLength > MAX_UPLOAD_BYTES) {
        throw new Error(`Package exceeds upload limit (${MAX_UPLOAD_BYTES} bytes).`);
      }
      writeFileDurable(stagingPath, Buffer.from(rawBuffer), 0o600);

      const stagedBytes = readFileSync(stagingPath);
      const pkg = decodeMicaupBuffer(stagedBytes);
      pkgMeta = {
        id: pkg.manifest.id.slice(0, 80),
        version: pkg.manifest.version.slice(0, 40),
        name: pkg.manifest.name.slice(0, 120),
        description: pkg.manifest.description.slice(0, 400),
        checksum: pkg.manifest.checksum,
      };

      /*
       * Replay & Downgrade protection:
       * 1. Reject if the exact same package_id or checksum is already applied.
       * 2. Reject if a newer version of the same package stream is already applied.
       */
      const duplicateApplied = db
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM system_updates WHERE status = 'applied' AND (package_id = ? OR checksum = ?) LIMIT 1",
        )
        .get(pkgMeta.id, pkgMeta.checksum);
      if (duplicateApplied) {
        throw new Error(`Replay blocked: package "${pkgMeta.id}" (or identical checksum) is already applied.`);
      }

      const latestApplied = db
        .query<{ version: string; name: string }, []>(
          "SELECT version, name FROM system_updates WHERE status = 'applied' ORDER BY applied_at DESC, rowid DESC LIMIT 1",
        )
        .get();
      if (latestApplied && SEMVER_RE.test(latestApplied.version)) {
        if (compareSemver(pkgMeta.version, latestApplied.version) < 0) {
          throw new Error(`Downgrade blocked: v${pkgMeta.version} is older than currently applied v${latestApplied.version}.`);
        }
      }

      const files = pkg.files ?? [];
      const preparedFiles = files.map((entry) => {
        const safePath = normalizeUpdatePath(entry.path);
        const targetInfo = assertSafeTargetFile(safePath);
        const isDelete = (entry.action ?? 'upsert') === 'delete';
        const data = isDelete ? null : decodeEntryContent(entry);
        const appliedSha256 = data ? createHash('sha256').update(data).digest('hex') : null;
        return { entry, safePath, targetInfo, data, appliedSha256 };
      });

      const hasUiConfig = Boolean(pkg.uiConfig && Object.keys(pkg.uiConfig).length > 0);
      const previousUiConfig = getModularUiConfig();
      const backupFiles: BackupFileRecord[] = preparedFiles.map(({ safePath, targetInfo, appliedSha256 }) => {
        if (targetInfo.exists) {
          return {
            path: safePath,
            existed: true,
            contentBase64: readFileSync(targetInfo.abs).toString('base64'),
            mode: targetInfo.mode,
            appliedSha256,
          };
        }
        return { path: safePath, existed: false, appliedSha256 };
      });

      const snapshotCore = {
        version: 1 as const,
        updateId,
        hasUiConfig,
        previousUiConfig,
        files: backupFiles,
      };
      const snapshotChecksum = createHash('sha256').update(canonicalStringify(snapshotCore)).digest('hex');
      backupSnapshot = { ...snapshotCore, appliedUiUpdatedAt: 0, snapshotChecksum };

      mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      writeFileDurable(backupFilePath, JSON.stringify(backupSnapshot), 0o600);
      writeFileDurable(
        JOURNAL_PATH,
        JSON.stringify({ updateId, backupPath: backupFilePath, startedAt: Date.now(), status: 'applying' } satisfies UpdateJournal),
        0o600,
      );

      filesystemMutated = true;
      for (const item of preparedFiles) {
        const currentInfo = assertSafeTargetFile(item.safePath);
        if ((item.entry.action ?? 'upsert') === 'delete') {
          if (currentInfo.exists) unlinkSync(currentInfo.abs);
          continue;
        }
        if (item.data) {
          writeFileAtomic(currentInfo.abs, item.data, currentInfo.exists ? currentInfo.mode : 0o644);
        }
      }

      if (hasUiConfig && pkg.uiConfig) {
        const savedUi = saveModularUiConfig(pkg.uiConfig);
        backupSnapshot.appliedUiUpdatedAt = savedUi.updatedAt;
        writeFileDurable(backupFilePath, JSON.stringify(backupSnapshot), 0o600);
      }

      const now = Date.now();
      const storedFilename = filename.slice(0, 140);

      db.query(
        `INSERT INTO system_updates (id, package_id, version, name, description, filename, checksum, file_count, has_ui_config, status, applied_by, applied_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?)`,
      ).run(
        updateId,
        pkgMeta.id,
        pkgMeta.version,
        pkgMeta.name,
        pkgMeta.description,
        storedFilename,
        pkgMeta.checksum,
        preparedFiles.length,
        hasUiConfig ? 1 : 0,
        actorEmail,
        now,
      );

      if (existsSync(JOURNAL_PATH)) {
        try { unlinkSync(JOURNAL_PATH); } catch {}
      }
      pruneOldBackups();

      return {
        id: updateId,
        package_id: pkgMeta.id,
        version: pkgMeta.version,
        name: pkgMeta.name,
        description: pkgMeta.description,
        filename: storedFilename,
        checksum: pkgMeta.checksum,
        file_count: preparedFiles.length,
        has_ui_config: hasUiConfig ? 1 : 0,
        status: 'applied',
        applied_by: actorEmail,
        applied_at: now,
        rolled_back_at: null,
      };
    } catch (applyErr) {
      let recoverySucceeded = !filesystemMutated;
      let recoveryErr: unknown = null;

      if (filesystemMutated && backupSnapshot) {
        try {
          restoreBackupFiles(backupSnapshot.files, false);
          if (backupSnapshot.hasUiConfig) {
            saveModularUiConfig(backupSnapshot.previousUiConfig, backupSnapshot.previousUiConfig.updatedAt);
          }
          recoverySucceeded = true;
          if (existsSync(JOURNAL_PATH)) {
            try { unlinkSync(JOURNAL_PATH); } catch {}
          }
        } catch (recErr) {
          recoverySucceeded = false;
          recoveryErr = recErr;
        }
      }

      /*
       * CRITICAL (#14, #15): Only delete backupDir if recovery succeeded (or no files were mutated).
       * If recovery failed, KEEP backupDir and journal.json intact and record status = 'recovery_failed'.
       */
      if (recoverySucceeded && existsSync(backupDir)) {
        try { rmSync(backupDir, { recursive: true, force: true }); } catch {}
      }

      if (pkgMeta) {
        try {
          db.query(
            `INSERT INTO system_updates (id, package_id, version, name, description, filename, checksum, file_count, has_ui_config, status, applied_by, applied_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
          ).run(
            updateId,
            pkgMeta.id,
            pkgMeta.version,
            pkgMeta.name,
            pkgMeta.description,
            filename.slice(0, 140),
            pkgMeta.checksum,
            recoverySucceeded ? 'failed' : 'recovery_failed',
            actorEmail,
            Date.now(),
          );
        } catch {}
      }

      if (recoveryErr) {
        throw new AggregateError(
          [applyErr, recoveryErr],
          `Update apply failed AND automatic rollback failed (backup preserved at ${backupDir}): ${(applyErr as Error)?.message ?? String(applyErr)} | Recovery error: ${(recoveryErr as Error)?.message ?? String(recoveryErr)}`,
        );
      }
      throw applyErr;
    } finally {
      if (existsSync(stagingPath)) {
        try { unlinkSync(stagingPath); } catch {}
      }
    }
  });
}

export function rollbackSystemUpdate(updateId: string, force = false): { name: string; version: string } {
  ensureUpdatesSchema();
  if (!/^[0-9a-f-]{36}$/i.test(updateId)) throw new Error('Invalid update ID');

  return withUpdateLock(() => {
    recoverPendingJournalIfAny();

    const db = database();
    const latestApplied = db
      .query<SystemUpdateRow, []>("SELECT * FROM system_updates WHERE status = 'applied' ORDER BY applied_at DESC, rowid DESC LIMIT 1")
      .get();
    if (!latestApplied) throw new Error('No applied updates available to roll back.');
    if (latestApplied.id !== updateId) {
      throw new Error(`Out-of-order rollback blocked. Roll back the latest update ("${latestApplied.name}" v${latestApplied.version}) first.`);
    }

    const backupPath = resolve(BACKUPS_DIR, updateId, 'backup.json');
    if (!existsSync(backupPath)) throw new Error('Backup snapshot not found.');

    const snapshot = validateBackupSnapshot(JSON.parse(readFileSync(backupPath, 'utf8')), updateId);

    if (!force && snapshot.hasUiConfig && snapshot.appliedUiUpdatedAt > 0) {
      const currentUi = getModularUiConfig();
      if (currentUi.updatedAt !== snapshot.appliedUiUpdatedAt) {
        throw new Error('Rollback conflict: Modular UI/UX configuration was modified after this update.');
      }
    }

    writeFileDurable(
      JOURNAL_PATH,
      JSON.stringify({ updateId, backupPath, startedAt: Date.now(), status: 'rolling_back' } satisfies UpdateJournal),
      0o600,
    );

    restoreBackupFiles(snapshot.files, !force);
    if (snapshot.hasUiConfig) {
      saveModularUiConfig(snapshot.previousUiConfig, snapshot.previousUiConfig.updatedAt);
    }

    db.query("UPDATE system_updates SET status = 'rolled_back', rolled_back_at = ? WHERE id = ?").run(Date.now(), updateId);
    if (existsSync(JOURNAL_PATH)) {
      try { unlinkSync(JOURNAL_PATH); } catch {}
    }
    try { rmSync(resolve(BACKUPS_DIR, updateId), { recursive: true, force: true }); } catch {}
    return { name: latestApplied.name, version: latestApplied.version };
  });
}

export function compressMicaupPackage(pkg: MicaupPackage): Buffer {
  return gzipSync(Buffer.from(JSON.stringify(pkg), 'utf8'));
}
