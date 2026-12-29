import { database } from './accounts';
import { RateLimiter } from './rate-limit';

/* Hunt68: signed-in only (enforced in the route, matching the published
   privacy text); bound writes per IP/account and prune old rows so the
   table cannot grow unbounded. */
const telemetryLimiter = new RateLimiter();
export const TELEMETRY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const TELEMETRY_MAX_ROWS = 100_000;
/** Đợt 24: per-account row cap. The old global cap evicted the
 *  oldest rows overall, so one flooding account could erase every
 *  other account's telemetry. Now a flooder only purges its own
 *  oldest rows; total size is bounded by accounts x this cap. */
export const TELEMETRY_MAX_ROWS_PER_ACCOUNT = 1_000;

export interface DeviceTelemetryInput {
  accountId?: number | null;
  viewportW: number;
  viewportH: number;
  screenW: number;
  screenH: number;
  dpr: number;
  maxTouch: number;
  orientation: string;
  path: string;
  userAgent: string;
  ip: string;
}

export interface DeviceTelemetryRow {
  id: number;
  account_id: number | null;
  viewport_w: number;
  viewport_h: number;
  screen_w: number;
  screen_h: number;
  dpr: number;
  max_touch: number;
  orientation: string;
  path: string;
  user_agent: string;
  ip: string;
  created_at: number;
}

const initializedDbs = new WeakSet<object>();

export function ensureTelemetrySchema() {
  const db = database();
  if (initializedDbs.has(db)) return db;
  db.run(`
    CREATE TABLE IF NOT EXISTS device_telemetry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER,
      viewport_w INTEGER NOT NULL,
      viewport_h INTEGER NOT NULL,
      screen_w INTEGER NOT NULL,
      screen_h INTEGER NOT NULL,
      dpr REAL NOT NULL DEFAULT 1,
      max_touch INTEGER NOT NULL DEFAULT 0,
      orientation TEXT NOT NULL DEFAULT 'portrait',
      path TEXT NOT NULL DEFAULT '/',
      user_agent TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_device_telemetry_created ON device_telemetry(created_at DESC)');
  db.run('CREATE INDEX IF NOT EXISTS idx_device_telemetry_account ON device_telemetry(account_id, id DESC)');
  initializedDbs.add(db);
  return db;
}

/** Hunt68: store a route shape, never a raw path. Query/hash, numeric
 *  ids and token-like segments (guest/join/wake/reset codes, long
 *  opaque segments, emails) collapse to :id so telemetry cannot become
 *  a side channel for bearer tokens or account identifiers. */
export function normalizeTelemetryPath(raw: string): string {
  const clean = String(raw || '/').split(/[?#]/)[0] ?? '/';
  if (!clean.startsWith('/')) return '/';
  const parts = clean.split('/').filter(Boolean).slice(0, 12);
  const tokenParent = new Set(['guest', 'join', 'wake', 'reset-password']);
  /* Round6: short private identifiers survived — /panel/<short-id>/,
     /customer/invoices/INV-ABC123/, /customer/sessions/<code>/ —
     despite the privacy copy promising ids are removed. Segments
     under a private section parent collapse (known actions like
     support/new and sessions/join keep their shape), and so does
     anything identifier-shaped anywhere: letter+digit mixes, hex,
     dotted names (hostnames/files). Public slugs (games, recipes)
     are words with hyphens and stay readable. */
  const privateParent = new Set([
    'panel', 'servers', 'game-servers', 'invoices', 'orders', 'services',
    'support', 'sessions', 'customers', 'domains', 'coupons', 'recipes',
    'hoa-don', 'don-hang', 'dich-vu', 'khach-hang',
  ]);
  const knownAction = new Set(['new', 'join', 'guest', 'servers', 'game-servers', 'web', 'demo']);
  const inPrivateArea = ['customer', 'admin', 'panel', 'api'].includes(parts[0] ?? '');
  const out = parts.map((seg, i) => {
    const prev = parts[i - 1] ?? '';
    if (tokenParent.has(prev)) return ':id';
    if (inPrivateArea && privateParent.has(prev) && !knownAction.has(seg)) return ':id';
    if (/^\d+$/.test(seg)) return ':id';
    if (seg.length >= 16 || seg.includes('@') || seg.includes('%')) return ':id';
    if (!/^[A-Za-z0-9._-]+$/.test(seg)) return ':id';
    if (seg.includes('.')) return ':id';
    if (seg.length >= 6 && /[A-Za-z]/.test(seg) && /\d/.test(seg)) return ':id';
    if (seg.length >= 8 && /^[0-9a-fA-F]+$/.test(seg)) return ':id';
    return seg;
  });
  return `/${out.join('/')}`.slice(0, 240) || '/';
}

function purgeExpired(db: ReturnType<typeof database>, now = Date.now()) {
  db.query('DELETE FROM device_telemetry WHERE created_at < ?').run(now - TELEMETRY_RETENTION_MS);
}

export function recordDeviceTelemetry(input: DeviceTelemetryInput): void {
  const vw = Math.max(0, Math.min(16384, Math.round(Number(input.viewportW) || 0)));
  const vh = Math.max(0, Math.min(16384, Math.round(Number(input.viewportH) || 0)));
  if (vw <= 0 || vh <= 0) return;

  const sw = Math.max(0, Math.min(16384, Math.round(Number(input.screenW) || vw)));
  const sh = Math.max(0, Math.min(16384, Math.round(Number(input.screenH) || vh)));
  const dpr = Math.max(0.5, Math.min(8, Number(input.dpr) || 1));
  const maxTouch = Math.max(0, Math.min(32, Math.round(Number(input.maxTouch) || 0)));
  const requestedOrientation = String(input.orientation || '').toLowerCase();
  const orientation = requestedOrientation === 'landscape' || requestedOrientation === 'portrait'
    ? requestedOrientation
    : vw >= vh ? 'landscape' : 'portrait';
  const path = normalizeTelemetryPath(String(input.path || '/'));
  // Round6: UA/IP are stored and later read by staff tooling — strip
  // C0/bidi controls so a crafted UA cannot forge log/admin lines.
  const stripControls = (value: string) =>
    value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ');
  const ua = stripControls(String(input.userAgent || '')).slice(0, 500);
  const ip = stripControls(String(input.ip || '')).slice(0, 80);
  const now = Date.now();

  if (!telemetryLimiter.allow(`telemetry:ip:${ip || 'unknown'}`, 60, 60_000, now)) return;
  if (input.accountId && !telemetryLimiter.allow(`telemetry:account:${input.accountId}`, 120, 60_000, now)) return;

  const db = ensureTelemetrySchema();
  const recent = db
    .query<{ id: number }, [number | null, string, number, number, string, number]>(
      `SELECT id FROM device_telemetry
       WHERE account_id IS ? AND user_agent = ? AND viewport_w = ? AND viewport_h = ? AND path = ? AND created_at > ?
       ORDER BY id DESC LIMIT 1`,
    )
    .get(input.accountId ?? null, ua, vw, vh, path, now - 30_000);

  if (recent) return;

  db.query(
    `INSERT INTO device_telemetry (
      account_id, viewport_w, viewport_h, screen_w, screen_h,
      dpr, max_touch, orientation, path, user_agent, ip, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(input.accountId ?? null, vw, vh, sw, sh, dpr, maxTouch, orientation, path, ua, ip, now);

  /* Retention: drop rows past the window, then enforce the
     per-account cap by purging THIS account's oldest rows only
     (đợt 24 — never another account's). The account index keeps
     the offset scan bounded by the cap. */
  purgeExpired(db, now);
  db.query(
    `DELETE FROM device_telemetry
     WHERE account_id IS ? AND id IN (
       SELECT id FROM device_telemetry
       WHERE account_id IS ?
       ORDER BY id DESC LIMIT -1 OFFSET ?
     )`,
  ).run(input.accountId ?? null, input.accountId ?? null,
    TELEMETRY_MAX_ROWS_PER_ACCOUNT);
}


export function listDeviceTelemetry(limit = 50): DeviceTelemetryRow[] {
  const db = ensureTelemetrySchema();
  // Hunt68: retention must hold even if no new telemetry arrives to
  // trigger the insert-time purge; expired rows are never listed.
  purgeExpired(db);
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.round(limit))) : 50;
  return db
    .query<DeviceTelemetryRow, [number]>(
      `SELECT * FROM device_telemetry ORDER BY created_at DESC LIMIT ?`,
    )
    .all(safeLimit);
}
