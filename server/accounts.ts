import { Database } from 'bun:sqlite';
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { SqliteRateLimiter } from './rate-limit';
import { likeContains } from './like';
import { clampLimit, clampOffset } from './pagination';
import { ensureSearchFoldFunction, foldedLikeContains } from './search-fold';
import { isValidEmailAddressSpec } from './email-address';
import { DB_SCHEMA_VERSION } from './db-schema';
// Round11: secret-box imports database() from here, so this is a
// cycle — safe because both sides only call each other's hoisted
// function declarations at runtime, never at module top level
// (same pattern as the shop.ts cycles). Needed so the OTP HMAC key
// is encrypted at rest like the VNC/guest-link HMAC secrets.
import { decryptSettingSecrets, encryptSettingSecrets } from './secret-box';

export type Role = 'customer' | 'admin';
export interface Account {
  id: number;
  email: string;
  username?: string;
  role: Role;
  balance: number;
  full_name: string;
  created_at: number;
  banned_at?: number | null;
  ban_reason?: string;
  /** Set when the account proved mailbox ownership via an emailed OTP,
   *  a verified OAuth email, or a password-reset link. Mailbox proof
   *  only — it is NOT admin OTP enrollment (round12: OAuth/reset set
   *  this without any OTP proof, so enrollment readouts lied). */
  email_verified_at?: number | null;
  /** Set ONLY when the account entered an emailed OTP code while
   *  holding the admin/staff role (verifyLoginOtpChallenge), cleared
   *  on OTP reset, email change and promotion. Null on an admin =
   *  OTP enrollment not done. */
  otp_enrolled_at?: number | null;
  /** Only populated by sessionAccount(): when THIS session passed the
   *  emailed-OTP step. Admin/staff access requires it (launch blocker:
   *  mandatory admin OTP) — a session minted before promotion, before
   *  enrollment, or by password alone carries null and is gated. */
  session_otp_verified_at?: number | null;
  /** Credential epoch read together with the password hash in
   *  authenticate() (and carried on sessions/OTP challenges). Every
   *  credential/identity mutation bumps it, so a mint that started
   *  before the mutation can be refused instead of reviving access
   *  after the revoke. */
  credential_epoch?: number;
  /** Only populated by authenticate()/createAccount(): opaque binding
   *  to the credential state that was just proven (email+role+password
   *  hash). Session/OTP minting rechecks it in its transaction, so a
   *  login verified against the old password cannot mint a session
   *  after the owner changed it and revoked every session (round7).
   *  Never populated by sessionAccount(), never sent to clients. */
  authBinding?: string;
}

/** Mint refused: credentials changed after the proof was checked. */
export class CredentialEpochMismatchError extends Error {
  readonly status = 401;
  constructor() { super('credential epoch mismatch'); }
}

/** Round7: credential-state binding for session/OTP minting. */
export function authBindingFor(row: { email: string; role: string; password_hash: string }): string {
  return createHash('sha256')
    .update(`auth-binding:v1:${row.email.toLowerCase()}:${row.role}:${row.password_hash}`)
    .digest('hex');
}

function assertAuthBinding(
  db: ReturnType<typeof database>, accountId: number, authBinding: string | undefined,
): void {
  if (!authBinding) return;
  const current = db.query<{ email: string; role: Role; password_hash: string }, [number]>(
    'SELECT email, role, password_hash FROM accounts WHERE id = ?',
  ).get(accountId);
  if (!current || authBindingFor(current) !== authBinding) {
    throw new Error('account unavailable');
  }
}

const sessionSeconds = 7 * 24 * 60 * 60;
export const PASSWORD_HASH_OPTIONS = { algorithm: 'argon2id', memoryCost: 65536, timeCost: 2 } as const;
const hashOptions = PASSWORD_HASH_OPTIONS;

// Argon2id at memoryCost 65536 allocates ~64MB per hash/verify, and its cost
// does not depend on password length. Cap how many run at once so a burst of
// auth requests cannot exhaust RAM; extra callers queue instead of allocating.
const maxConcurrentHashes = 4;
const maxHashWaiters = 32;
let activeHashes = 0;
const hashWaiters: Array<() => void> = [];

/** Auth burst beyond the bounded hash queue: caller should retry (503). */
export class HashQueueBusyError extends Error {
  readonly status = 503;
  constructor() { super('Hệ thống đang bận xử lý đăng nhập, hãy thử lại sau ít giây.'); }
}

async function withHashSlot<T>(run: () => Promise<T>): Promise<T> {
  // While, not if: a woken waiter must re-check, a caller arriving in the
  // microtask gap can otherwise steal the slot and exceed the cap.
  while (activeHashes >= maxConcurrentHashes) {
    if (hashWaiters.length >= maxHashWaiters) throw new HashQueueBusyError();
    await new Promise<void>((resolveWait) => hashWaiters.push(resolveWait));
  }
  activeHashes += 1;
  try {
    return await run();
  } finally {
    activeHashes -= 1;
    hashWaiters.shift()?.();
  }
}

/** Exported for admin-bootstrap (hash before its atomic transaction). */
export function hashPassword(password: string) {
  return withHashSlot(() => Bun.password.hash(password, hashOptions));
}

function verifyPassword(password: string, hash: string) {
  return withHashSlot(() => Bun.password.verify(password, hash));
}
let db: Database | undefined;
let dbOpenedPath: string | undefined;
let dummyHash: Promise<string> | undefined;

/** Resolved DB file path (exported so operator CLIs can print/refuse). */
export function databasePath(): string {
  // B10 + đợt 17: anchor relative paths to the project root (this file
  // is server/accounts.ts), not the process cwd — running admin/rotate
  // CLIs from another directory must not silently open a fresh empty
  // database and report success against it. An empty/blank
  // MICAHOST_DB is unset ('' would open a throwaway temp DB in SQLite).
  const configured = (process.env.MICAHOST_DB ?? '').trim();
  if (!configured) return resolve(import.meta.dir, '..', 'data', 'micahost.sqlite');
  if (configured === ':memory:') return configured;
  return resolve(import.meta.dir, '..', configured);
}

export function database() {
  const path = databasePath();
  if (db && dbOpenedPath === path) return db;
  if (db) {
    // Bughunt51 (CI 52107489231): the singleton stuck to whichever
    // file opened it first. In the test suite a stray timer could
    // reopen a previous file's DB after its afterAll close, and the
    // next file then seeded that DB while its own path was never
    // created — its locked-DB locker opened a fresh empty file and
    // failed "no such table: accounts". Key the singleton by path:
    // production env never changes, so this only makes a changed
    // MICAHOST_DB actually take effect instead of silently lying.
    db.close();
    db = undefined;
    dbOpenedPath = undefined;
  }
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  console.info(`[micahost] database: ${path}`);
  db = new Database(path, { create: true, strict: true });
  // Rollback guard (prod3 drill): restore already refuses backups
  // stamped newer than this build, but boot did not — rolling code
  // back onto a DB migrated by a newer build would run old migrations
  // against a schema they do not understand. Fail closed BEFORE any
  // CREATE/ALTER runs; operator either re-deploys the newer build or
  // restores the pre-update backup (docs/production-deploy.md §5).
  const stampedVersion = db.query<{ user_version: number }, []>('PRAGMA user_version')
    .get()?.user_version ?? 0;
  if (stampedVersion > DB_SCHEMA_VERSION) {
    const message = `database schema version ${stampedVersion} is newer than this build supports `
      + `(${DB_SCHEMA_VERSION}); refusing to boot old code on a newer database — `
      + 'deploy the newer build or restore the pre-update backup';
    db.close();
    db = undefined;
    dbOpenedPath = undefined;
    throw new Error(message);
  }
  db.run(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin')),
      credential_epoch INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY NOT NULL,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      credential_epoch INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token_hash TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS password_reset_expiry ON password_reset_tokens(expires_at);
    CREATE TABLE IF NOT EXISTS support_tickets (
      id INTEGER PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      subject TEXT NOT NULL,
      department TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS support_tickets_owner ON support_tickets(account_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS support_replies (
      id INTEGER PRIMARY KEY,
      ticket_id INTEGER NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      author_role TEXT NOT NULL CHECK (author_role IN ('customer', 'admin')),
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS support_replies_ticket ON support_replies(ticket_id, created_at);
    CREATE INDEX IF NOT EXISTS support_replies_account_created ON support_replies(account_id, created_at);
    CREATE TABLE IF NOT EXISTS catalog_products (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('hosting', 'vps')),
      name TEXT NOT NULL,
      cpu TEXT NOT NULL,
      ram TEXT NOT NULL,
      disk TEXT NOT NULL,
      use_case TEXT NOT NULL,
      monthly_price INTEGER,
      locations TEXT NOT NULL DEFAULT '[]',
      ptero_databases INTEGER NOT NULL DEFAULT 0 CHECK (ptero_databases BETWEEN 0 AND 100),
      ptero_allocations INTEGER NOT NULL DEFAULT 0 CHECK (ptero_allocations BETWEEN 0 AND 100),
      ptero_backups INTEGER NOT NULL DEFAULT 0 CHECK (ptero_backups BETWEEN 0 AND 100),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      is_template INTEGER NOT NULL DEFAULT 0 CHECK (is_template IN (0, 1)),
      provision_config TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      product_id TEXT NOT NULL REFERENCES catalog_products(id),
      product_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      location TEXT NOT NULL,
      cpu TEXT NOT NULL,
      ram TEXT NOT NULL,
      disk TEXT NOT NULL,
      term_months INTEGER NOT NULL,
      monthly_price INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending_payment', 'paid', 'provisioning', 'active', 'failed', 'cancelled')),
      created_at INTEGER NOT NULL,
      billing_anchor_at INTEGER,
      ssh_public_key TEXT,
      ptero_databases INTEGER NOT NULL DEFAULT 0 CHECK (ptero_databases BETWEEN 0 AND 100),
      ptero_allocations INTEGER NOT NULL DEFAULT 0 CHECK (ptero_allocations BETWEEN 0 AND 100),
      ptero_backups INTEGER NOT NULL DEFAULT 0 CHECK (ptero_backups BETWEEN 0 AND 100)
    );
    CREATE INDEX IF NOT EXISTS orders_owner ON orders(account_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id),
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      number TEXT NOT NULL UNIQUE,
      amount INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('unpaid', 'paid', 'cancelled')),
      due_at INTEGER NOT NULL,
      paid_at INTEGER,
      period_start INTEGER NOT NULL,
      period_end INTEGER NOT NULL,
      UNIQUE (order_id, period_start)
    );
    CREATE INDEX IF NOT EXISTS invoices_owner ON invoices(account_id, due_at DESC);
    CREATE TABLE IF NOT EXISTS invoice_payment_details (
      invoice_id TEXT PRIMARY KEY NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      bank_name TEXT NOT NULL,
      bank_bin TEXT NOT NULL,
      account_number TEXT NOT NULL,
      account_name TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      sepay_snapshot_version INTEGER NOT NULL DEFAULT 0,
      sepay_enabled INTEGER NOT NULL DEFAULT 0,
      sepay_bank_code TEXT NOT NULL DEFAULT '',
      sepay_bank_name TEXT NOT NULL DEFAULT '',
      sepay_account_number TEXT NOT NULL DEFAULT '',
      sepay_account_name TEXT NOT NULL DEFAULT '',
      sepay_memo_prefix TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS checkout_submissions (
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      idempotency_key TEXT NOT NULL,
      order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
      invoice_id TEXT NOT NULL UNIQUE REFERENCES invoices(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL REFERENCES invoices(id),
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      reference TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'rejected')),
      created_at INTEGER NOT NULL,
      reviewed_at INTEGER,
      reviewed_by INTEGER REFERENCES accounts(id)
    );
    CREATE INDEX IF NOT EXISTS payments_status ON payments(status, created_at);
    CREATE INDEX IF NOT EXISTS payments_reference ON payments(reference COLLATE NOCASE);
    -- Perf 2026-12-27: invoice lists join the latest payment per invoice
    -- via a correlated subquery; without this index every invoice row
    -- scanned all pending payments (admin list: ~5.8s at 6k payments).
    CREATE INDEX IF NOT EXISTS payments_invoice ON payments(invoice_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS payment_review_notes (
      payment_id TEXT PRIMARY KEY NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
      note TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS services (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      product_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      location TEXT NOT NULL,
      cpu TEXT NOT NULL,
      ram TEXT NOT NULL,
      disk TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'provisioning', 'active', 'suspended', 'terminated', 'failed')),
      hostname TEXT,
      ip_address TEXT,
      management_url TEXT,
      created_at INTEGER NOT NULL,
      activated_at INTEGER,
      expires_at INTEGER NOT NULL,
      ssh_username TEXT,
      ssh_port INTEGER,
      proxmox_node TEXT,
      proxmox_vmid INTEGER,
      display_name TEXT
    );
    CREATE INDEX IF NOT EXISTS services_owner ON services(account_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS server_schedules (
      id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('start', 'shutdown', 'reboot', 'snapshot', 'backup')),
      frequency TEXT NOT NULL CHECK (frequency IN ('daily', 'weekly')),
      weekday INTEGER,
      run_hour INTEGER NOT NULL CHECK (run_hour BETWEEN 0 AND 23),
      run_minute INTEGER NOT NULL CHECK (run_minute BETWEEN 0 AND 59),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      last_run_at INTEGER,
      last_status TEXT,
      last_attempt_at INTEGER,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      enabled_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS server_schedules_service ON server_schedules(service_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS proxmox_provision_jobs (
      id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      actor_account_id INTEGER NOT NULL REFERENCES accounts(id),
      node TEXT NOT NULL,
      vmid INTEGER NOT NULL,
      phase TEXT NOT NULL CHECK (phase IN ('clone', 'start')),
      task_id TEXT,
      input_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'failed', 'complete')),
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proxmox_provision_jobs_status ON proxmox_provision_jobs(status, updated_at);
    CREATE INDEX IF NOT EXISTS proxmox_provision_jobs_service ON proxmox_provision_jobs(service_id, created_at DESC);
    -- Lifecycle đợt 23: quarantine queue. Termination / failed
    -- provisioning no longer frees VM/container/IP/NAT identity
    -- immediately; a pending row here keeps the identity reserved
    -- until the billing sweep actually destroys the resource.
    CREATE TABLE IF NOT EXISTS resource_cleanup_jobs (
      id TEXT PRIMARY KEY,
      service_id TEXT REFERENCES services(id) ON DELETE SET NULL,
      kind TEXT NOT NULL CHECK (kind IN ('vm', 'container')),
      infra_node_id TEXT,
      proxmox_node TEXT,
      vmid INTEGER,
      container_id TEXT,
      container_name TEXT,
      ip_address TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed-manual')),
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_after INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS resource_cleanup_jobs_pending
      ON resource_cleanup_jobs(status, retry_after, created_at);
    CREATE INDEX IF NOT EXISTS resource_cleanup_jobs_service
      ON resource_cleanup_jobs(service_id, status);
    CREATE TABLE IF NOT EXISTS service_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      actor_account_id INTEGER REFERENCES accounts(id),
      event_type TEXT NOT NULL CHECK (event_type IN ('created', 'status', 'renewal', 'renewal_invoice')),
      from_status TEXT,
      to_status TEXT,
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS service_events_history ON service_events(service_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS support_ticket_services (
      ticket_id INTEGER PRIMARY KEY NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS service_preferences (
      service_id TEXT PRIMARY KEY NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      auto_renew INTEGER NOT NULL DEFAULT 1 CHECK (auto_renew IN (0, 1)),
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shop_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payment_gateway_transactions (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('sepay', 'crypto', 'paypal')),
      external_id TEXT NOT NULL,
      invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      currency TEXT NOT NULL,
      amount_display TEXT NOT NULL,
      raw_payload TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      UNIQUE (provider, external_id)
    );
    CREATE TABLE IF NOT EXISTS paypal_checkout_orders (
      paypal_order_id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      invoice_amount INTEGER NOT NULL,
      currency TEXT NOT NULL,
      amount_value TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('sandbox', 'live')),
      status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'captured')),
      capture_id TEXT UNIQUE,
      capture_value TEXT,
      capture_payload TEXT,
      created_at INTEGER NOT NULL,
      captured_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS paypal_checkout_orders_invoice ON paypal_checkout_orders(invoice_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS infra_nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      driver TEXT NOT NULL CHECK (driver IN ('proxmox', 'docker', 'mica-agent')),
      endpoint TEXT NOT NULL,
      auth_token TEXT NOT NULL DEFAULT '',
      default_node TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      cpu_cores INTEGER NOT NULL DEFAULT 16,
      ram_gb INTEGER NOT NULL DEFAULT 64,
      disk_gb INTEGER NOT NULL DEFAULT 1000,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS customer_ssh_keys (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      public_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (account_id, fingerprint)
    );
    CREATE INDEX IF NOT EXISTS customer_ssh_keys_owner ON customer_ssh_keys(account_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS coupons (
      code TEXT PRIMARY KEY,
      description TEXT NOT NULL DEFAULT '',
      discount_type TEXT NOT NULL CHECK (discount_type IN ('percent', 'fixed')),
      discount_value INTEGER NOT NULL CHECK (discount_value > 0),
      max_discount INTEGER NOT NULL DEFAULT 0 CHECK (max_discount >= 0),
      min_amount INTEGER NOT NULL DEFAULT 0 CHECK (min_amount >= 0),
      applies_to TEXT NOT NULL DEFAULT 'all' CHECK (applies_to IN ('all', 'hosting', 'vps', 'game', 'code')),
      max_uses INTEGER NOT NULL DEFAULT 0 CHECK (max_uses >= 0),
      used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
      expires_at INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
      actor_email TEXT NOT NULL DEFAULT 'system',
      action TEXT NOT NULL,
      target_type TEXT NOT NULL DEFAULT '',
      target_id TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS admin_audit_created ON admin_audit_logs(created_at DESC);
    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN ('topup', 'payment', 'refund', 'admin_adjust')),
      amount INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      reference_type TEXT NOT NULL DEFAULT '',
      reference_id TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS wallet_transactions_owner ON wallet_transactions(account_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS login_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      ip_address TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS login_history_owner ON login_history(account_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS ip_pool (
      id TEXT PRIMARY KEY,
      ip_address TEXT NOT NULL UNIQUE,
      cidr_prefix INTEGER NOT NULL DEFAULT 24 CHECK (cidr_prefix BETWEEN 8 AND 128),
      gateway TEXT NOT NULL DEFAULT '',
      node TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      bridge TEXT NOT NULL DEFAULT 'vmbr0',
      status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'assigned', 'reserved')),
      service_id TEXT REFERENCES services(id) ON DELETE SET NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ip_pool_status_loc ON ip_pool(status, location, node);
    CREATE INDEX IF NOT EXISTS ip_pool_service ON ip_pool(service_id);
    CREATE TABLE IF NOT EXISTS abuse_reports (
      id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      category TEXT NOT NULL CHECK (category IN ('ddos', 'spam', 'phishing', 'malware', 'scanning', 'bruteforce', 'mining', 'dmca', 'proxy_tor', 'resource_abuse', 'tos_violation', 'other')),
      severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high')),
      summary TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'actioned', 'resolved')),
      action_taken TEXT NOT NULL DEFAULT '',
      resolution_note TEXT NOT NULL DEFAULT '',
      created_by_admin_id INTEGER REFERENCES accounts(id),
      resolved_by_admin_id INTEGER REFERENCES accounts(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS abuse_reports_status_idx ON abuse_reports(status, created_at DESC);
    CREATE TABLE IF NOT EXISTS staff_roles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      permissions_mask TEXT NOT NULL DEFAULT '0',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS service_domains (
      id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      domain TEXT NOT NULL,
      target_port INTEGER NOT NULL DEFAULT 3000 CHECK (target_port BETWEEN 1 AND 65535),
      ssl_status TEXT NOT NULL DEFAULT 'pending' CHECK (ssl_status IN ('pending', 'active', 'error')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS service_domains_owner_idx ON service_domains(account_id, created_at DESC);
  `);
  type MigratedTable = 'accounts' | 'sessions' | 'login_otp_challenges' | 'catalog_products' | 'orders' | 'invoices' | 'services' | 'payments' | 'invoice_payment_details' | 'infra_nodes' | 'server_schedules' | 'proxmox_provision_jobs';
  const hasColumn = (table: MigratedTable, column: string) => db!.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some((item) => item.name === column);
  const addColumn = (table: MigratedTable, column: string, declaration: string) => {
    if (hasColumn(table, column)) return;
    try {
      db!.run(`ALTER TABLE ${table} ADD COLUMN ${declaration}`);
    } catch (error) {
      if (!hasColumn(table, column)) throw error;
    }
  };
  addColumn('catalog_products', 'panel_type', "panel_type TEXT NOT NULL DEFAULT 'web'");
  addColumn('orders', 'panel_type', "panel_type TEXT NOT NULL DEFAULT 'web'");
  addColumn('catalog_products', 'ptero_databases', 'ptero_databases INTEGER NOT NULL DEFAULT 0 CHECK (ptero_databases BETWEEN 0 AND 100)');
  addColumn('catalog_products', 'ptero_allocations', 'ptero_allocations INTEGER NOT NULL DEFAULT 0 CHECK (ptero_allocations BETWEEN 0 AND 100)');
  addColumn('catalog_products', 'ptero_backups', 'ptero_backups INTEGER NOT NULL DEFAULT 0 CHECK (ptero_backups BETWEEN 0 AND 100)');
  addColumn('catalog_products', 'is_template', 'is_template INTEGER NOT NULL DEFAULT 0 CHECK (is_template IN (0, 1))');
  addColumn('catalog_products', 'provision_config', 'provision_config TEXT');
  addColumn('catalog_products', 'location_stock', "location_stock TEXT NOT NULL DEFAULT '{}'");
  addColumn('catalog_products', 'setup_fee', 'setup_fee INTEGER NOT NULL DEFAULT 0');
  addColumn('catalog_products', 'is_preorder', 'is_preorder INTEGER NOT NULL DEFAULT 0');
  addColumn('catalog_products', 'preorder_days', 'preorder_days INTEGER NOT NULL DEFAULT 7');
  addColumn('catalog_products', 'cpu_group', "cpu_group TEXT NOT NULL DEFAULT ''");
  addColumn('catalog_products', 'network_spec', "network_spec TEXT NOT NULL DEFAULT ''");
  addColumn('catalog_products', 'ram_type', "ram_type TEXT NOT NULL DEFAULT ''");
  addColumn('catalog_products', 'storage_spec', "storage_spec TEXT NOT NULL DEFAULT ''");
  // Mã sản phẩm M*-xRRX (src/lib/id.ts): cấp một lần, lưu bền,
  // duy nhất toàn catalog; NULL = chưa cấp (demo/custom/wallet artifact).
  addColumn('catalog_products', 'product_code', 'product_code TEXT');
  db!.run('CREATE UNIQUE INDEX IF NOT EXISTS catalog_products_product_code ON catalog_products(product_code) WHERE product_code IS NOT NULL');
  addColumn('orders', 'setup_fee', 'setup_fee INTEGER NOT NULL DEFAULT 0');
  addColumn('accounts', 'staff_role_id', 'staff_role_id TEXT');
  addColumn('orders', 'ptero_databases', 'ptero_databases INTEGER NOT NULL DEFAULT 0 CHECK (ptero_databases BETWEEN 0 AND 100)');
  addColumn('orders', 'ptero_allocations', 'ptero_allocations INTEGER NOT NULL DEFAULT 0 CHECK (ptero_allocations BETWEEN 0 AND 100)');
  addColumn('orders', 'ptero_backups', 'ptero_backups INTEGER NOT NULL DEFAULT 0 CHECK (ptero_backups BETWEEN 0 AND 100)');
  addColumn('services', 'panel_type', "panel_type TEXT NOT NULL DEFAULT 'web'");
  addColumn('services', 'hosting_username', 'hosting_username TEXT');
  // B9: one-time backfill only (marker) — running it every boot
  // silently flipped an admin-chosen 'web' panel on vps rows back.
  const panelTypeBackfilled = db!.query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key = 'panel_type_backfilled_v1'").get();
  if (!panelTypeBackfilled) {
    db!.run("UPDATE catalog_products SET panel_type = 'vps' WHERE kind = 'vps' AND panel_type = 'web'");
    db!.run("UPDATE orders SET panel_type = 'vps' WHERE kind = 'vps' AND panel_type = 'web'");
    db!.run("UPDATE services SET panel_type = COALESCE((SELECT panel_type FROM orders WHERE orders.id = services.order_id), CASE WHEN services.kind = 'vps' THEN 'vps' ELSE 'web' END) WHERE panel_type = 'web'");
    db!.run("INSERT OR IGNORE INTO shop_settings (key, value, updated_at) VALUES ('panel_type_backfilled_v1', '1', 0)");
  }
  // Perf 2026-12-27: quota/sleep scans filter panel_type+status+expiry;
  // billing sweeps filter status+expiry; admin/stale invoice lists sort
  // by status+due_at. Without these every sweep/render scanned the tables.
  db!.run('CREATE INDEX IF NOT EXISTS services_panel_status_expiry ON services(panel_type, status, expires_at)');
  db!.run('CREATE INDEX IF NOT EXISTS services_status_expiry ON services(status, expires_at)');
  db!.run('CREATE INDEX IF NOT EXISTS invoices_status_due ON invoices(status, due_at)');
  // Expression indexes matching the admin list ORDER BY CASE ... LIMIT
  // shapes, so SQLite walks in order and stops at the limit instead of
  // scanning + sorting every row (perf 2026-12-27).
  db!.run("CREATE INDEX IF NOT EXISTS invoices_admin_list ON invoices((CASE status WHEN 'unpaid' THEN 0 ELSE 1 END), due_at)");
  db!.run("CREATE INDEX IF NOT EXISTS services_admin_list ON services((CASE status WHEN 'pending' THEN 0 WHEN 'provisioning' THEN 1 ELSE 2 END), created_at)");
  db!.run('CREATE INDEX IF NOT EXISTS orders_created ON orders(created_at DESC)');
  // Perf 2026-12-27 (billing backlog): sweep per-row lookups by
  // order_id (cancel-stale service check, renewal overlap/previous
  // invoice) scanned services/invoices per row without these.
  db!.run('CREATE INDEX IF NOT EXISTS services_order ON services(order_id)');
  db!.run('CREATE INDEX IF NOT EXISTS invoices_order_period ON invoices(order_id, period_start, period_end)');
  // listAccountsWithStats correlated subqueries: without
  // (account_id, status, amount) the planner picked invoices_status_due
  // and scanned every paid invoice per account (3.6s at 2k accounts);
  // sessions had no account_id index at all.
  db!.run('CREATE INDEX IF NOT EXISTS invoices_account_status_amount ON invoices(account_id, status, amount)');
  db!.run('CREATE INDEX IF NOT EXISTS sessions_account_expiry ON sessions(account_id, expires_at)');
  // Perf3: retention purge deletes login_history by created_at alone;
  // the (account_id, created_at) owner index cannot serve that, so
  // every purge scanned the whole append-only table.
  db!.run('CREATE INDEX IF NOT EXISTS login_history_created ON login_history(created_at)');
  // Round9 hot paths: analytics revenue window filters paid invoices
  // by COALESCE(paid_at, period_start) and looks up each invoice's
  // latest confirmed payment method; node allocation scans filter
  // infra_node_id+status inside the reserve transaction.
  db!.run('CREATE INDEX IF NOT EXISTS invoices_paid_window ON invoices(status, (COALESCE(paid_at, period_start)))');
  db!.run('CREATE INDEX IF NOT EXISTS payments_invoice_confirmed ON payments(invoice_id, status, reviewed_at DESC)');
  addColumn('orders', 'billing_anchor_at', 'billing_anchor_at INTEGER');
  addColumn('orders', 'ssh_public_key', 'ssh_public_key TEXT');
  addColumn('services', 'ssh_username', 'ssh_username TEXT');
  addColumn('services', 'ssh_port', 'ssh_port INTEGER');
  addColumn('services', 'proxmox_node', 'proxmox_node TEXT');
  addColumn('services', 'proxmox_vmid', 'proxmox_vmid INTEGER');
  addColumn('services', 'display_name', 'display_name TEXT');
  addColumn('server_schedules', 'last_attempt_at', 'last_attempt_at INTEGER');
  addColumn('server_schedules', 'attempt_count', 'attempt_count INTEGER NOT NULL DEFAULT 0');
  addColumn('server_schedules', 'enabled_at', 'enabled_at INTEGER');
  addColumn('services', 'infra_driver', 'infra_driver TEXT');
  addColumn('services', 'infra_node_id', 'infra_node_id TEXT');
  db!.run('CREATE INDEX IF NOT EXISTS services_node_status ON services(infra_node_id, status)');
  addColumn('services', 'nat_public_host', 'nat_public_host TEXT');
  addColumn('services', 'published_host_port', 'published_host_port INTEGER');
  addColumn('services', 'nat_port_start', 'nat_port_start INTEGER');
  addColumn('services', 'nat_port_end', 'nat_port_end INTEGER');
  addColumn('infra_nodes', 'nat_enabled', 'nat_enabled INTEGER NOT NULL DEFAULT 0');
  addColumn('infra_nodes', 'nat_public_host', "nat_public_host TEXT NOT NULL DEFAULT ''");
  addColumn('infra_nodes', 'nat_port_start', 'nat_port_start INTEGER NOT NULL DEFAULT 20000');
  addColumn('infra_nodes', 'nat_port_end', 'nat_port_end INTEGER NOT NULL DEFAULT 29999');
  addColumn('infra_nodes', 'nat_ports_per_vps', 'nat_ports_per_vps INTEGER NOT NULL DEFAULT 20');
  addColumn('infra_nodes', 'nat_internal_cidr', "nat_internal_cidr TEXT NOT NULL DEFAULT '10.10.0.0/24'");
  // Existing DBs have CHECK (driver IN ('proxmox', 'docker')) baked into the
  // table definition; SQLite cannot alter a CHECK, so rebuild the table once
  // to admit the 'mica-agent' driver. No FK references infra_nodes.
  const infraNodesSql = db!.query<{ sql: string }, []>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'infra_nodes'",
  ).get()?.sql ?? '';
  if (infraNodesSql && !infraNodesSql.includes("'mica-agent'")) {
    db!.run('BEGIN');
    try {
      db!.run('DROP TABLE IF EXISTS infra_nodes_new');
      db!.run(`CREATE TABLE infra_nodes_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        driver TEXT NOT NULL CHECK (driver IN ('proxmox', 'docker', 'mica-agent')),
        endpoint TEXT NOT NULL,
        auth_token TEXT NOT NULL DEFAULT '',
        default_node TEXT NOT NULL DEFAULT '',
        location TEXT NOT NULL DEFAULT '',
        cpu_cores INTEGER NOT NULL DEFAULT 16,
        ram_gb INTEGER NOT NULL DEFAULT 64,
        disk_gb INTEGER NOT NULL DEFAULT 1000,
        nat_enabled INTEGER NOT NULL DEFAULT 0,
        nat_public_host TEXT NOT NULL DEFAULT '',
        nat_port_start INTEGER NOT NULL DEFAULT 20000,
        nat_port_end INTEGER NOT NULL DEFAULT 29999,
        nat_ports_per_vps INTEGER NOT NULL DEFAULT 20,
        nat_internal_cidr TEXT NOT NULL DEFAULT '10.10.0.0/24',
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
      db!.run(`INSERT INTO infra_nodes_new
        (id, name, driver, endpoint, auth_token, default_node, location, cpu_cores, ram_gb, disk_gb,
         nat_enabled, nat_public_host, nat_port_start, nat_port_end, nat_ports_per_vps, nat_internal_cidr,
         enabled, created_at, updated_at)
        SELECT id, name, driver, endpoint, auth_token, default_node, location, cpu_cores, ram_gb, disk_gb,
         nat_enabled, nat_public_host, nat_port_start, nat_port_end, nat_ports_per_vps, nat_internal_cidr,
         enabled, created_at, updated_at FROM infra_nodes`);
      db!.run('DROP TABLE infra_nodes');
      db!.run('ALTER TABLE infra_nodes_new RENAME TO infra_nodes');
      db!.run('COMMIT');
    } catch (error) {
      db!.run('ROLLBACK');
      throw error;
    }
  }
  // Live Mica Agent health (server/agent-health.ts scheduler probes):
  // last probe outcome per node so admin UI + /health show real liveness
  // instead of just counting registered nodes.
  addColumn('infra_nodes', 'agent_status', "agent_status TEXT NOT NULL DEFAULT 'unknown'");
  addColumn('infra_nodes', 'agent_last_seen_at', 'agent_last_seen_at INTEGER');
  addColumn('infra_nodes', 'agent_last_probe_at', 'agent_last_probe_at INTEGER');
  addColumn('infra_nodes', 'agent_latency_ms', 'agent_latency_ms INTEGER');
  addColumn('infra_nodes', 'agent_consecutive_failures', 'agent_consecutive_failures INTEGER NOT NULL DEFAULT 0');
  addColumn('infra_nodes', 'agent_last_error', 'agent_last_error TEXT');
  addColumn('infra_nodes', 'agent_version', 'agent_version TEXT');
  addColumn('infra_nodes', 'agent_next_probe_at', 'agent_next_probe_at INTEGER');
  addColumn('infra_nodes', 'agent_features', 'agent_features TEXT');
  addColumn('infra_nodes', 'agent_protocol', 'agent_protocol INTEGER');
  addColumn('services', 'docker_container_id', 'docker_container_id TEXT');
  addColumn('services', 'docker_image', 'docker_image TEXT');
  addColumn('services', 'workspace_root', 'workspace_root TEXT');
  addColumn('services', 'status_note', 'status_note TEXT');
  // Bughunt59: terminated monthly game/code container/file deletion
  // sweep state (server/shop.ts deleteTerminatedServiceContainers).
  addColumn('services', 'container_deleted_at', 'container_deleted_at INTEGER');
  addColumn('services', 'container_delete_attempts', 'container_delete_attempts INTEGER NOT NULL DEFAULT 0');
  addColumn('services', 'container_delete_retry_after', 'container_delete_retry_after INTEGER');
  addColumn('services', 'container_delete_error', 'container_delete_error TEXT');
  // Lifecycle đợt 23: provisioning lease (claim timestamp + token).
  // A crashed/hung container provision used to sit in 'provisioning'
  // until expires_at; the billing sweep now fails leases idle >5m.
  addColumn('services', 'provision_claimed_at', 'provision_claimed_at INTEGER');
  addColumn('services', 'provision_claim_token', 'provision_claim_token TEXT');
  // Lifecycle đợt 23: consecutive Proxmox task-read failures; >20
  // fails the job (with cleanup) instead of retrying forever.
  addColumn('proxmox_provision_jobs', 'task_read_failures', 'task_read_failures INTEGER NOT NULL DEFAULT 0');
  // Đợt 24: cross-process job claim lease (token + expiry). The old
  // guard was an in-process boolean, so two panel processes could
  // drive the same job (double configure/start/attach).
  addColumn('proxmox_provision_jobs', 'claim_token', 'claim_token TEXT');
  addColumn('proxmox_provision_jobs', 'claimed_until', 'claimed_until INTEGER');
  addColumn('payments', 'method', "method TEXT NOT NULL DEFAULT 'bank_transfer'");
  addColumn('payments', 'metadata', 'metadata TEXT');
  addColumn('invoice_payment_details', 'sepay_snapshot_version', 'sepay_snapshot_version INTEGER NOT NULL DEFAULT 0');
  addColumn('invoice_payment_details', 'sepay_enabled', 'sepay_enabled INTEGER NOT NULL DEFAULT 0');
  addColumn('invoice_payment_details', 'sepay_bank_code', "sepay_bank_code TEXT NOT NULL DEFAULT ''");
  addColumn('invoice_payment_details', 'sepay_bank_name', "sepay_bank_name TEXT NOT NULL DEFAULT ''");
  addColumn('invoice_payment_details', 'sepay_account_number', "sepay_account_number TEXT NOT NULL DEFAULT ''");
  addColumn('invoice_payment_details', 'sepay_account_name', "sepay_account_name TEXT NOT NULL DEFAULT ''");
  addColumn('invoice_payment_details', 'sepay_memo_prefix', "sepay_memo_prefix TEXT NOT NULL DEFAULT ''");
  addColumn('accounts', 'balance', 'balance INTEGER NOT NULL DEFAULT 0');
  addColumn('orders', 'coupon_code', 'coupon_code TEXT');
  addColumn('orders', 'discount_amount', 'discount_amount INTEGER NOT NULL DEFAULT 0');
  addColumn('orders', 'selected_os', 'selected_os TEXT');
  addColumn('services', 'selected_os', 'selected_os TEXT');
  addColumn('invoices', 'invoice_type', "invoice_type TEXT NOT NULL DEFAULT 'service'");
  addColumn('invoices', 'term_months', 'term_months INTEGER');
  addColumn('invoices', 'upgrade_target_product_id', 'upgrade_target_product_id TEXT');
  addColumn('invoices', 'refunded_at', 'refunded_at INTEGER');
  addColumn('invoices', 'refund_note', 'refund_note TEXT');
  /* Bughunt30: where a refund actually went. NULL = legacy wallet credit. */
  addColumn('invoices', 'refund_destination', 'refund_destination TEXT');
  /* L4: bonus nạp ví chốt tại lúc tạo hoá đơn (NULL = hoá đơn cũ). */
  addColumn('invoices', 'topup_bonus_vnd', 'topup_bonus_vnd INTEGER');
  /* M8 (bughunt11): snapshot of pre-upgrade specs + target price so an
     upgrade refund can downgrade exactly, and a stale upgrade invoice
     cannot silently reprice to current catalog. */
  addColumn('invoices', 'upgrade_from_product_id', 'upgrade_from_product_id TEXT');
  addColumn('invoices', 'upgrade_from_product_name', 'upgrade_from_product_name TEXT');
  addColumn('invoices', 'upgrade_from_cpu', 'upgrade_from_cpu TEXT');
  addColumn('invoices', 'upgrade_from_ram', 'upgrade_from_ram TEXT');
  addColumn('invoices', 'upgrade_from_disk', 'upgrade_from_disk TEXT');
  addColumn('invoices', 'upgrade_from_monthly_price', 'upgrade_from_monthly_price INTEGER');
  addColumn('invoices', 'upgrade_from_ptero_databases', 'upgrade_from_ptero_databases INTEGER');
  addColumn('invoices', 'upgrade_from_ptero_allocations', 'upgrade_from_ptero_allocations INTEGER');
  addColumn('invoices', 'upgrade_from_ptero_backups', 'upgrade_from_ptero_backups INTEGER');
  addColumn('invoices', 'upgrade_target_monthly_price', 'upgrade_target_monthly_price INTEGER');
  /* Bughunt38: target specs snapshot at upgrade-invoice creation, so a
     later catalog edit cannot shrink what the paid invoice delivers. */
  addColumn('invoices', 'upgrade_target_product_name', 'upgrade_target_product_name TEXT');
  addColumn('invoices', 'upgrade_target_cpu', 'upgrade_target_cpu TEXT');
  addColumn('invoices', 'upgrade_target_ram', 'upgrade_target_ram TEXT');
  addColumn('invoices', 'upgrade_target_disk', 'upgrade_target_disk TEXT');
  addColumn('invoices', 'upgrade_target_ptero_databases', 'upgrade_target_ptero_databases INTEGER');
  addColumn('invoices', 'upgrade_target_ptero_allocations', 'upgrade_target_ptero_allocations INTEGER');
  addColumn('invoices', 'upgrade_target_ptero_backups', 'upgrade_target_ptero_backups INTEGER');
  addColumn('sessions', 'created_at', 'created_at INTEGER NOT NULL DEFAULT 0');
  addColumn('sessions', 'user_agent', "user_agent TEXT NOT NULL DEFAULT ''");
  addColumn('sessions', 'ip_address', "ip_address TEXT NOT NULL DEFAULT ''");
  addColumn('sessions', 'otp_verified_at', 'otp_verified_at INTEGER');
  addColumn('accounts', 'credential_epoch', 'credential_epoch INTEGER NOT NULL DEFAULT 0');
  addColumn('sessions', 'credential_epoch', 'credential_epoch INTEGER NOT NULL DEFAULT 0');
  addColumn('accounts', 'full_name', "full_name TEXT NOT NULL DEFAULT ''");
  addColumn('accounts', 'username', "username TEXT NOT NULL DEFAULT ''");
  addColumn('accounts', 'created_at', 'created_at INTEGER NOT NULL DEFAULT 0');
  addColumn('accounts', 'banned_at', 'banned_at INTEGER');
  addColumn('accounts', 'ban_reason', "ban_reason TEXT NOT NULL DEFAULT ''");
  addColumn('accounts', 'email_verified_at', 'email_verified_at INTEGER');
  addColumn('accounts', 'otp_enrolled_at', 'otp_enrolled_at INTEGER');
  addColumn('accounts', 'password_set', 'password_set INTEGER NOT NULL DEFAULT 1');
  /* Money backlog đợt 21: diff-credit already paid out against a
     renewal invoice (upgrade refund), so refunding that renewal later
     only returns the remainder; and the once-only coupon slot return
     claim for an order. */
  addColumn('invoices', 'diff_credited_amount', 'diff_credited_amount INTEGER NOT NULL DEFAULT 0');
  addColumn('orders', 'coupon_slot_returned', 'coupon_slot_returned INTEGER NOT NULL DEFAULT 0');
  // B8: legacy mixed-case emails/usernames. Normalize emails that do
  // not collide case-insensitively; clear later duplicate usernames
  // (keep lowest id, they can still sign in by email) so the unique
  // index below cannot crash boot. Colliding emails are left for the
  // operator; lookups use LOWER(email) deterministically meanwhile.
  db!.run(`UPDATE accounts SET email = LOWER(email)
    WHERE email <> LOWER(email) AND NOT EXISTS (
      SELECT 1 FROM accounts other WHERE other.id <> accounts.id
        AND LOWER(other.email) = LOWER(accounts.email))`);
  const dupUsernames = db!.query<{ id: number }, []>(`
    SELECT id FROM accounts WHERE username <> '' AND id NOT IN (
      SELECT MIN(id) FROM accounts WHERE username <> '' GROUP BY LOWER(username))`).all();
  if (dupUsernames.length) {
    console.warn(`[micahost] clearing ${dupUsernames.length} duplicate legacy username(s): ids ${dupUsernames.map((r) => r.id).join(',')}`);
    db!.run(`UPDATE accounts SET username = '' WHERE username <> '' AND id NOT IN (
      SELECT MIN(id) FROM accounts WHERE username <> '' GROUP BY LOWER(username))`);
  }
  /* Sec round4: CREATE INDEX IF NOT EXISTS trusts whatever object
     already carries the name — a restored/crafted DB could pre-plant a
     plain non-unique index called accounts_email_lower_unique and the
     real uniqueness enforcement would silently never exist. Validate
     the stored definition; drop and recreate a wrong one. */
  const ensureUniqueIndex = (name: string, mustContain: string[], ddl: string): boolean => {
    const existing = db!.query<{ sql: string | null }, [string]>(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name)?.sql ?? null;
    if (existing !== null) {
      const normalized = existing.toLowerCase().replace(/\s+/g, ' ');
      if (mustContain.every((part) => normalized.includes(part))) return true;
      console.warn(`[micahost] replacing wrong-definition index ${name}: ${existing}`);
      db!.run(`DROP INDEX IF EXISTS "${name}"`);
    }
    try { db!.run(ddl); return true; } catch {
      console.warn(`[micahost] could not create ${name} (duplicates exist?); resolve them to enable it`);
      return false;
    }
  };
  ensureUniqueIndex('accounts_email_lower_unique', ['unique', 'lower(email)'],
    'CREATE UNIQUE INDEX accounts_email_lower_unique ON accounts(LOWER(email))');
  ensureUniqueIndex('accounts_username_unique', ['unique', 'lower(username)'],
    "CREATE UNIQUE INDEX accounts_username_unique ON accounts(LOWER(username)) WHERE username <> ''");
  // Lifecycle đợt 23 (M2): canonicalize legacy identity spellings so
  // the partial unique indexes below compare like with like —
  // Proxmox node names are case-insensitive in practice and IPv6 has
  // many spellings of one address. Only rows that change are written.
  db!.run("UPDATE services SET proxmox_node = LOWER(proxmox_node) WHERE proxmox_node IS NOT NULL AND proxmox_node <> LOWER(proxmox_node)");
  const canonicalIpv6 = (value: string): string => {
    try { return new URL(`http://[${value.trim()}]`).hostname.replace(/^\[|\]$/g, ''); }
    catch { return value.trim().toLowerCase(); }
  };
  for (const table of ['services', 'ip_pool'] as const) {
    const rows = db!.query<{ id: string; ip_address: string }, []>(
      `SELECT id, ip_address FROM ${table} WHERE ip_address LIKE '%:%'`).all();
    for (const row of rows) {
      const canonical = canonicalIpv6(row.ip_address);
      if (canonical && canonical !== row.ip_address) {
        try {
          db!.query(`UPDATE ${table} SET ip_address = ? WHERE id = ?`).run(canonical, row.id);
        } catch { /* ip_pool UNIQUE collision: legacy duplicate, left for operator */ }
      }
    }
  }
  // Lifecycle đợt 23 (M2): one physical identity, one live service.
  // Partial indexes exclude terminated rows — a terminated identity
  // stays quarantined through resource_cleanup_jobs (pending) and
  // assertServiceMappingFree, and its row identity is cleared when
  // cleanup completes. NAT-internal IPs legitimately repeat across
  // nodes, so private IPs are unique per infra node while public
  // IPs are unique globally. Legacy duplicates only warn (with the
  // offending pairs) and retry next boot; boot never crashes and
  // nothing is auto-cleared.
  const privateIpSql = (col: string) => `(${col} LIKE '10.%' OR ${col} LIKE '192.168.%'`
    + ` OR ${col} LIKE '172.16.%' OR ${col} LIKE '172.17.%' OR ${col} LIKE '172.18.%'`
    + ` OR ${col} LIKE '172.19.%' OR ${col} LIKE '172.2_.%' OR ${col} LIKE '172.30.%'`
    + ` OR ${col} LIKE '172.31.%')`;
  const ensureServiceIdentityIndex = (
    name: string, mustContain: string[], ddl: string, duplicateSql: string,
  ) => {
    if (ensureUniqueIndex(name, mustContain, ddl)) return;
    try {
      const pairs = db!.query<{ identity: string; ids: string }, []>(duplicateSql).all();
      for (const pair of pairs.slice(0, 10)) {
        console.warn(`[micahost] duplicate service identity blocking ${name}: ${pair.identity} -> services ${pair.ids}`);
      }
    } catch { /* duplicate report is best-effort */ }
  };
  ensureServiceIdentityIndex('services_proxmox_vmid_unique',
    ['unique', 'lower(proxmox_node)', 'proxmox_vmid', "status <> 'terminated'"],
    `CREATE UNIQUE INDEX services_proxmox_vmid_unique
       ON services(LOWER(proxmox_node), proxmox_vmid)
       WHERE proxmox_node IS NOT NULL AND proxmox_vmid IS NOT NULL AND status <> 'terminated'`,
    `SELECT LOWER(proxmox_node) || '/' || proxmox_vmid AS identity, GROUP_CONCAT(id) AS ids
       FROM services WHERE proxmox_node IS NOT NULL AND proxmox_vmid IS NOT NULL AND status <> 'terminated'
       GROUP BY LOWER(proxmox_node), proxmox_vmid HAVING COUNT(*) > 1 LIMIT 10`);
  ensureServiceIdentityIndex('services_container_unique',
    ['unique', 'infra_node_id', 'docker_container_id', "status <> 'terminated'"],
    `CREATE UNIQUE INDEX services_container_unique
       ON services(infra_node_id, docker_container_id)
       WHERE infra_node_id IS NOT NULL AND docker_container_id IS NOT NULL AND status <> 'terminated'`,
    `SELECT infra_node_id || '/' || docker_container_id AS identity, GROUP_CONCAT(id) AS ids
       FROM services WHERE infra_node_id IS NOT NULL AND docker_container_id IS NOT NULL AND status <> 'terminated'
       GROUP BY infra_node_id, docker_container_id HAVING COUNT(*) > 1 LIMIT 10`);
  // Loopback is not a machine identity (every host has one, and
  // legacy game rows carry 127.0.0.1 as a placeholder), so it is
  // excluded from the public-IP uniqueness below.
  ensureServiceIdentityIndex('services_public_ip_unique',
    ['unique', 'lower(ip_address)', "status <> 'terminated'", '192.168', '127.'],
    `CREATE UNIQUE INDEX services_public_ip_unique
       ON services(LOWER(ip_address))
       WHERE ip_address IS NOT NULL AND ip_address <> '' AND status <> 'terminated'
         AND ip_address NOT LIKE '127.%' AND LOWER(ip_address) <> '::1'
         AND NOT ${privateIpSql('ip_address')}`,
    `SELECT LOWER(ip_address) AS identity, GROUP_CONCAT(id) AS ids
       FROM services WHERE ip_address IS NOT NULL AND ip_address <> '' AND status <> 'terminated'
         AND ip_address NOT LIKE '127.%' AND LOWER(ip_address) <> '::1'
         AND NOT ${privateIpSql('ip_address')}
       GROUP BY LOWER(ip_address) HAVING COUNT(*) > 1 LIMIT 10`);
  ensureServiceIdentityIndex('services_private_ip_unique',
    ['unique', 'infra_node_id', 'lower(ip_address)', "status <> 'terminated'", '192.168'],
    `CREATE UNIQUE INDEX services_private_ip_unique
       ON services(infra_node_id, LOWER(ip_address))
       WHERE infra_node_id IS NOT NULL AND ip_address IS NOT NULL AND ip_address <> ''
         AND status <> 'terminated' AND ${privateIpSql('ip_address')}`,
    `SELECT infra_node_id || '/' || LOWER(ip_address) AS identity, GROUP_CONCAT(id) AS ids
       FROM services WHERE infra_node_id IS NOT NULL AND ip_address IS NOT NULL AND ip_address <> ''
         AND status <> 'terminated' AND ${privateIpSql('ip_address')}
       GROUP BY infra_node_id, LOWER(ip_address) HAVING COUNT(*) > 1 LIMIT 10`);
  ensureServiceIdentityIndex('services_nat_port_unique',
    ['unique', 'infra_node_id', 'nat_port_start', "status <> 'terminated'"],
    `CREATE UNIQUE INDEX services_nat_port_unique
       ON services(infra_node_id, nat_port_start)
       WHERE infra_node_id IS NOT NULL AND nat_port_start IS NOT NULL AND status <> 'terminated'`,
    `SELECT infra_node_id || '/' || nat_port_start AS identity, GROUP_CONCAT(id) AS ids
       FROM services WHERE infra_node_id IS NOT NULL AND nat_port_start IS NOT NULL AND status <> 'terminated'
       GROUP BY infra_node_id, nat_port_start HAVING COUNT(*) > 1 LIMIT 10`);
  db!.run(`
    CREATE TABLE IF NOT EXISTS security_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      require_customer_login_otp INTEGER NOT NULL DEFAULT 0 CHECK (require_customer_login_otp IN (0, 1)),
      otp_ttl_minutes INTEGER NOT NULL DEFAULT 10 CHECK (otp_ttl_minutes BETWEEN 3 AND 60),
      login_banner_enabled INTEGER NOT NULL DEFAULT 0 CHECK (login_banner_enabled IN (0, 1)),
      login_banner_text TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO security_settings (id, require_customer_login_otp, otp_ttl_minutes, login_banner_enabled, login_banner_text, updated_at)
    VALUES (1, 0, 10, 0, '', 0);
    CREATE TABLE IF NOT EXISTS login_otp_challenges (
      challenge_id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      next_path TEXT NOT NULL DEFAULT '',
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      credential_epoch INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS login_otp_expiry ON login_otp_challenges(expires_at);
    CREATE TABLE IF NOT EXISTS login_otp_failures (
      id INTEGER PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      failed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS login_otp_failures_account_time ON login_otp_failures(account_id, failed_at);
    CREATE TABLE IF NOT EXISTS email_logs (
      id INTEGER PRIMARY KEY,
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
      error_message TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS email_logs_created ON email_logs(created_at DESC);
  `);
  addColumn('login_otp_challenges', 'credential_epoch', 'credential_epoch INTEGER NOT NULL DEFAULT 0');
  // L14: ip_pool backfill runs ONCE (marker) — every-boot sync
  // resurrected admin-deleted entries for services with ip_address.
  const ipPoolSynced = db.query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key = 'ip_pool_synced_v1'").get();
  // External review 2026-12-29: NOT EXISTS on token_hash without an index
  // scanned ~all history per live session at every boot (79s at 5k/200k).
  // Dedupe, add UNIQUE index, and run the backfill once (marker) since
  // startSession always writes history now.
  // B13: dedupe only when (re)creating the index, never touch legacy
  // token_hash='' rows (partial index), and do not scan every boot.
  const loginHistoryIndexSql = db!.query<{ sql: string }, []>(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'login_history_token'").get()?.sql ?? '';
  if (!loginHistoryIndexSql.includes("token_hash <> ''")) {
    db!.run(`DELETE FROM login_history WHERE token_hash <> '' AND id NOT IN
      (SELECT MIN(id) FROM login_history WHERE token_hash <> '' GROUP BY token_hash);
      DROP INDEX IF EXISTS login_history_token;
      CREATE UNIQUE INDEX login_history_token ON login_history(token_hash) WHERE token_hash <> '';`);
  }
  const loginHistoryBackfilled = db.query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key = 'login_history_backfilled_v1'").get();
  if (!loginHistoryBackfilled) db!.run(`
    INSERT OR IGNORE INTO login_history (account_id, token_hash, user_agent, ip_address, created_at)
    SELECT
      s.account_id,
      s.token_hash,
      COALESCE(s.user_agent, ''),
      COALESCE(s.ip_address, ''),
      CASE WHEN s.created_at > 0 THEN s.created_at ELSE MAX(0, s.expires_at - ${sessionSeconds * 1000}) END
    FROM sessions s
    WHERE s.token_hash <> ''
      AND NOT EXISTS (SELECT 1 FROM login_history h WHERE h.token_hash = s.token_hash);
    INSERT OR IGNORE INTO shop_settings (key, value, updated_at)
    VALUES ('login_history_backfilled_v1', '1', 0);
  `);
  if (!ipPoolSynced) db!.run(`
    INSERT OR IGNORE INTO ip_pool
      (id, ip_address, cidr_prefix, gateway, node, location, bridge, status, service_id, notes, created_at, updated_at)
    SELECT
      lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-a' || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
      TRIM(s.ip_address),
      CASE WHEN INSTR(TRIM(s.ip_address), ':') > 0 THEN 64 ELSE 24 END,
      '',
      COALESCE(s.proxmox_node, ''),
      COALESCE(s.location, ''),
      'vmbr0',
      'assigned',
      s.id,
      'Đồng bộ tự động từ dịch vụ',
      s.created_at,
      s.created_at
    FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE s.ip_address IS NOT NULL
      AND TRIM(s.ip_address) <> ''
      AND s.status <> 'terminated'
      AND o.product_id <> 'micahost-demo-vps'
      AND o.product_name NOT LIKE 'DEMO %'
      AND NOT EXISTS (SELECT 1 FROM ip_pool ip WHERE ip.ip_address = TRIM(s.ip_address));
    INSERT OR IGNORE INTO shop_settings (key, value, updated_at)
    VALUES ('ip_pool_synced_v1', '1', 0);
  `);
  // L14: stranded abuse_reports_v2 from a crash mid-rebuild: recover
  // it instead of creating an empty abuse_reports next boot.
  const tableExists = (name: string) => Boolean(db!.query<{ name: string }, [string]>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  if (tableExists('abuse_reports_v2')) {
    const v2Count = db!.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM abuse_reports_v2').get()?.n ?? 0;
    const mainCount = tableExists('abuse_reports')
      ? db!.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM abuse_reports').get()?.n ?? 0
      : -1;
    if (mainCount <= 0 && v2Count > 0) {
      db!.run('DROP TABLE IF EXISTS abuse_reports; ALTER TABLE abuse_reports_v2 RENAME TO abuse_reports;');
    } else if (mainCount > 0 && v2Count > 0) {
      // Đợt 17: both tables hold rows (crash leftover + new reports
      // since) — merge the stranded rows instead of dropping history.
      const mainCols = db!.query<{ name: string }, []>('PRAGMA table_info(abuse_reports)').all().map((c) => c.name);
      const v2Cols = db!.query<{ name: string }, []>('PRAGMA table_info(abuse_reports_v2)').all().map((c) => c.name);
      const common = mainCols.filter((c) => v2Cols.includes(c));
      if (common.length) {
        db!.run(`INSERT OR IGNORE INTO abuse_reports (${common.join(', ')})
                 SELECT ${common.join(', ')} FROM abuse_reports_v2`);
      }
      console.warn(`[micahost] merged ${v2Count} stranded abuse_reports_v2 row(s) into abuse_reports`);
      db!.run('DROP TABLE abuse_reports_v2;');
    } else {
      db!.run('DROP TABLE abuse_reports_v2;');
    }
  }
  const abuseDdl = db!.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'abuse_reports'").get()?.sql ?? '';
  if (abuseDdl && !abuseDdl.includes('phishing')) {
    const cols = db!.query<{ name: string }, []>('PRAGMA table_info(abuse_reports)').all()
      .map((c) => c.name);
    const targetCols = ['id', 'service_id', 'account_id', 'category', 'severity', 'summary',
      'status', 'action_taken', 'resolution_note', 'created_by_admin_id',
      'resolved_by_admin_id', 'created_at', 'updated_at', 'resolved_at']
      .filter((c) => cols.includes(c));
    const migrate = db!.transaction(() => {
      db!.run(`
        CREATE TABLE abuse_reports_v2 (
          id TEXT PRIMARY KEY,
          service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
          account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          category TEXT NOT NULL CHECK (category IN ('ddos', 'spam', 'phishing', 'malware', 'scanning', 'bruteforce', 'mining', 'dmca', 'proxy_tor', 'resource_abuse', 'tos_violation', 'other')),
          severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high')),
          summary TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'actioned', 'resolved')),
          action_taken TEXT NOT NULL DEFAULT '',
          resolution_note TEXT NOT NULL DEFAULT '',
          created_by_admin_id INTEGER REFERENCES accounts(id),
          resolved_by_admin_id INTEGER REFERENCES accounts(id),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          resolved_at INTEGER
        );
        INSERT INTO abuse_reports_v2 (${targetCols.join(', ')})
          SELECT ${targetCols.join(', ')} FROM abuse_reports;
        DROP TABLE abuse_reports;
        ALTER TABLE abuse_reports_v2 RENAME TO abuse_reports;
        CREATE INDEX IF NOT EXISTS abuse_reports_status_idx ON abuse_reports(status, created_at DESC);
      `);
    });
    db!.run('PRAGMA foreign_keys = OFF;');
    try { migrate.immediate(); } finally { db!.run('PRAGMA foreign_keys = ON;'); }
  }
  const couponDdl = db!.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'coupons'").get()?.sql ?? '';
  if (couponDdl && !couponDdl.includes("'code'")) {
    const couponCols = ['code', 'description', 'discount_type', 'discount_value', 'max_discount',
      'min_amount', 'applies_to', 'max_uses', 'used_count', 'expires_at', 'enabled', 'created_at']
      .filter((col) => db!.query<{ name: string }, []>('PRAGMA table_info(coupons)').all()
        .some((item) => item.name === col));
    const migrateCoupons = db!.transaction(() => {
      // Leftover from a pre-transaction crash/manual run: coupons is
      // still the source of truth, the partial copy must not wedge boot.
      db!.run('DROP TABLE IF EXISTS coupons_v2');
      db!.run(`
        CREATE TABLE coupons_v2 (
          code TEXT PRIMARY KEY, description TEXT NOT NULL DEFAULT '',
          discount_type TEXT NOT NULL CHECK (discount_type IN ('percent', 'fixed')),
          discount_value INTEGER NOT NULL CHECK (discount_value > 0),
          max_discount INTEGER NOT NULL DEFAULT 0 CHECK (max_discount >= 0),
          min_amount INTEGER NOT NULL DEFAULT 0 CHECK (min_amount >= 0),
          applies_to TEXT NOT NULL DEFAULT 'all' CHECK (applies_to IN ('all', 'hosting', 'vps', 'game', 'code')),
          max_uses INTEGER NOT NULL DEFAULT 0 CHECK (max_uses >= 0),
          used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
          expires_at INTEGER, enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          created_at INTEGER NOT NULL
        );
        INSERT INTO coupons_v2 (${couponCols.join(', ')}) SELECT ${couponCols.join(', ')} FROM coupons;
        DROP TABLE coupons;
        ALTER TABLE coupons_v2 RENAME TO coupons;
      `);
    });
    migrateCoupons.immediate();
  }
  /* Money backlog đợt 21 (B5): gateway ledger is core money schema,
     not lazy — create it at boot (same DDL shop.ts ensureGatewayLedger
     used) so the guard triggers below always have their table. */
  db!.run(`
    CREATE TABLE IF NOT EXISTS gateway_payment_ledger (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      external_id TEXT NOT NULL,
      invoice_id TEXT NOT NULL,
      account_id INTEGER NOT NULL,
      amount_vnd INTEGER NOT NULL,
      disposition TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (provider, external_id)
    );
    CREATE INDEX IF NOT EXISTS gateway_ledger_invoice ON gateway_payment_ledger(invoice_id, disposition);
  `);
  /* B5: money guard triggers instead of rebuilding large tables for
     CHECK constraints. BEFORE INSERT/UPDATE OF the guarded columns
     only, so a legacy violating row does not block unrelated updates;
     writing the guarded column itself must bring it back in range.
     Idempotent: runs every boot. FK / ON DELETE policy is unchanged
     (owner decision still open). */
  /* Sec round4: SQLite flexible typing defeated the range-only WHEN
     clauses — balance='-5x' (TEXT) or a BLOB compares greater than any
     integer, so NEW.balance < 0 was false and the poisoned value was
     stored, to be misread by later arithmetic. Guards now also require
     typeof = 'integer'. And CREATE TRIGGER IF NOT EXISTS trusted a
     pre-planted same-name trigger with a WHEN 0 body (crafted restore),
     so definitions are compared and wrong ones replaced. */
  const intCol = (col: string) => `typeof(NEW.${col}) <> 'integer'`;
  const moneyGuards: Array<[string, string, string]> = [
    // [trigger suffix, table + timing clause, WHEN condition]
    ['accounts_balance_insert', 'BEFORE INSERT ON accounts', `${intCol('balance')} OR NEW.balance < 0`],
    ['accounts_balance_update', 'BEFORE UPDATE OF balance ON accounts', `${intCol('balance')} OR NEW.balance < 0`],
    ['invoices_amount_insert', 'BEFORE INSERT ON invoices', `${intCol('amount')} OR NEW.amount < 0`],
    ['invoices_amount_update', 'BEFORE UPDATE OF amount ON invoices', `${intCol('amount')} OR NEW.amount < 0`],
    ['orders_amount_insert', 'BEFORE INSERT ON orders',
      `${intCol('amount')} OR NEW.amount < 0 OR ${intCol('monthly_price')} OR NEW.monthly_price < 0`],
    ['orders_amount_update', 'BEFORE UPDATE OF amount, monthly_price ON orders',
      `${intCol('amount')} OR NEW.amount < 0 OR ${intCol('monthly_price')} OR NEW.monthly_price < 0`],
    ['wallet_tx_insert', 'BEFORE INSERT ON wallet_transactions',
      `${intCol('balance_after')} OR NEW.balance_after < 0 OR ${intCol('amount')} OR NEW.amount = 0`],
    ['wallet_tx_update', 'BEFORE UPDATE OF balance_after, amount ON wallet_transactions',
      `${intCol('balance_after')} OR NEW.balance_after < 0 OR ${intCol('amount')} OR NEW.amount = 0`],
    ['gateway_ledger_insert', 'BEFORE INSERT ON gateway_payment_ledger',
      `${intCol('amount_vnd')} OR NEW.amount_vnd <= 0 OR NEW.disposition NOT IN ('partial', 'settled', 'credited_wallet', 'guest_refund_hold')`],
    ['gateway_ledger_update', 'BEFORE UPDATE OF amount_vnd, disposition ON gateway_payment_ledger',
      `${intCol('amount_vnd')} OR NEW.amount_vnd <= 0 OR NEW.disposition NOT IN ('partial', 'settled', 'credited_wallet', 'guest_refund_hold')`],
    ['coupons_percent_insert', 'BEFORE INSERT ON coupons',
      `${intCol('discount_value')} OR (NEW.discount_type = 'percent' AND (NEW.discount_value < 0 OR NEW.discount_value > 100))`],
    ['coupons_percent_update', 'BEFORE UPDATE OF discount_type, discount_value ON coupons',
      `${intCol('discount_value')} OR (NEW.discount_type = 'percent' AND (NEW.discount_value < 0 OR NEW.discount_value > 100))`],
  ];
  const normalizeDdl = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim().replace(/;$/, '');
  for (const [suffix, clause, when] of moneyGuards) {
    const name = `money_guard_${suffix}`;
    const expected = `CREATE TRIGGER ${name} ${clause} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'money guard: ${suffix}'); END`;
    const existing = db!.query<{ sql: string | null }, [string]>(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name)?.sql ?? null;
    if (existing !== null && normalizeDdl(existing) === normalizeDdl(expected)) continue;
    if (existing !== null) {
      console.warn(`[micahost] replacing wrong-definition money guard trigger ${name}`);
    }
    const replace = db!.transaction(() => {
      db!.run(`DROP TRIGGER IF EXISTS "${name}"`);
      db!.run(expected);
    });
    replace.immediate();
  }
  // L8: stamp schema version so backup/restore can refuse newer files.
  const userVersion = db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0;
  if (userVersion < DB_SCHEMA_VERSION) db.run(`PRAGMA user_version = ${DB_SCHEMA_VERSION}`);
  /* Sec round4: the live DB holds password/session hashes and node
     tokens, but its mode was whatever the process umask happened to
     be (0644 under a stock container umask) while backups were
     explicitly 0600. Pin 0600 on the file and its WAL/SHM sidecars
     every boot (best effort on non-POSIX filesystems). */
  if (path !== ':memory:') {
    for (const file of [path, `${path}-wal`, `${path}-shm`]) {
      if (existsSync(file)) {
        try { chmodSync(file, 0o600); } catch { /* non-POSIX fs */ }
      }
    }
  }
  dbOpenedPath = path;
  return db;
}

export function closeDatabase() {
  db?.close();
  db = undefined;
  dbOpenedPath = undefined;
}

export interface SupportTicket {
  id: number;
  subject: string;
  department: string;
  body: string;
  status: 'open' | 'closed';
  created_at: number;
  reply_count?: number;
  service_id?: string | null;
  service_name?: string | null;
  service_location?: string | null;
  service_ip?: string | null;
  /** Mã sản phẩm M*-xRRX của dịch vụ gắn với ticket (nhân viên đọc nhanh). */
  service_product_code?: string | null;
  /** Round7: createSupportTicket dedupe replay flag (not a column). */
  duplicate?: boolean;
}

export interface SupportReply {
  id: number;
  ticket_id: number;
  account_id: number;
  author_role: Role;
  email: string;
  body: string;
  created_at: number;
}

export interface SupportTicketRow extends SupportTicket {
  email: string;
  reply_count: number;
  updated_at: number;
}

export const TICKET_CREATE_LIMIT_PER_HOUR = 5;
export const TICKET_REPLY_LIMIT_PER_HOUR = 20;

/** Sec round3: a ticket subject is quoted into notification email
 *  bodies (staff + customer) and rendered as a heading. Raw CRLF let
 *  a customer forge extra email lines ("Bcc: …", a fake
 *  "Xem chi tiết: https://evil" link line under the real one) and
 *  bidi/zero-width controls spoofed the rendered subject. Collapse
 *  every control/format character to a single space at write time;
 *  emailSafeTicketSubject re-cleans legacy rows before quoting. */
export function cleanTicketSubject(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export const TICKET_DEDUPE_WINDOW_MS = 60_000;

export function createSupportTicket(accountId: number, subject: string, department: string, body: string, serviceId = '') {
  const departments = ['Dịch vụ', 'Thanh toán', 'Kỹ thuật', 'Khác'];
  subject = cleanTicketSubject(subject);
  body = body.trim();
  if (subject.length < 4 || subject.length > 120 || body.length < 10 || body.length > 5000 || !departments.includes(department) || (serviceId && !/^[0-9a-f-]{36}$/i.test(serviceId))) {
    throw new Error('invalid ticket');
  }
  const db = database();
  const run = db.transaction(() => {
    // Round7 double-submit: an identical ticket from the same account
    // inside the dedupe window is the same submission (double-click,
    // refresh repost, retry) — return it flagged duplicate so callers
    // do not send a second pair of emails. Checked before the rate
    // cap so a retry at the cap still replays instead of erroring.
    const duplicate = db.query<SupportTicket, [number, string, string, string, number, string]>(`
      SELECT t.id, t.subject, t.department, t.body, t.status, t.created_at
      FROM support_tickets t
      WHERE t.account_id = ? AND t.subject = ? AND t.department = ? AND t.body = ?
        AND t.created_at > ?
        AND COALESCE((SELECT ts.service_id FROM support_ticket_services ts
                      WHERE ts.ticket_id = t.id LIMIT 1), '') = ?
      ORDER BY t.id DESC LIMIT 1
    `).get(accountId, subject, department, body, Date.now() - TICKET_DEDUPE_WINDOW_MS, serviceId);
    if (duplicate) return { ...duplicate, duplicate: true };
    // Each ticket sends 2 emails; cap creation per account so one scripted
    // account cannot flood the support inbox / SMTP quota (admin M3).
    // Counted in the DB inside the transaction: survives restarts and
    // cannot be raced past.
    const recent = db.query<{ n: number }, [number, number]>(
      'SELECT COUNT(*) AS n FROM support_tickets WHERE account_id = ? AND created_at > ?'
    ).get(accountId, Date.now() - 60 * 60 * 1000);
    if ((recent?.n ?? 0) >= TICKET_CREATE_LIMIT_PER_HOUR) throw new Error('ticket rate limit');
    if (serviceId && !db.query<{ id: string }, [string, number]>(
      'SELECT id FROM services WHERE id = ? AND account_id = ?'
    ).get(serviceId, accountId)) throw new Error('service unavailable');
    const ticket = db.query<SupportTicket, [number, string, string, string, number]>(`
      INSERT INTO support_tickets (account_id, subject, department, body, created_at)
      VALUES (?, ?, ?, ?, ?) RETURNING id, subject, department, body, status, created_at
    `).get(accountId, subject, department, body, Date.now());
    if (!ticket) throw new Error('ticket not created');
    if (serviceId) db.query('INSERT INTO support_ticket_services (ticket_id, service_id) VALUES (?, ?)').run(ticket.id, serviceId);
    return { ...ticket, duplicate: false };
  });
  return run.immediate();
}

export function listSupportTickets(accountId: number, limit = 100, offset = 0) {
  return database().query<SupportTicket, [number, number, number]>(`
    SELECT t.id, t.subject, t.department, t.body, t.status, t.created_at,
      s.id AS service_id, s.product_name AS service_name, s.location AS service_location, s.ip_address AS service_ip,
      cp.product_code AS service_product_code,
      (SELECT COUNT(*) FROM support_replies r WHERE r.ticket_id = t.id) AS reply_count
    FROM support_tickets t LEFT JOIN support_ticket_services ts ON ts.ticket_id = t.id
    LEFT JOIN services s ON s.id = ts.service_id
    LEFT JOIN orders o ON o.id = s.order_id LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE t.account_id = ?
    ORDER BY COALESCE((SELECT MAX(r.created_at) FROM support_replies r WHERE r.ticket_id = t.id), t.created_at) DESC
    LIMIT ? OFFSET ?
  `).all(accountId, clampLimit(limit, 100, 500), clampOffset(offset));
}

export function listAllSupportTickets(status = 'all', query = '', limit = 200) {
  const statusFilter = status === 'open' || status === 'closed' ? status : 'all';
  const search = likeContains(query.trim());
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(1000, Math.trunc(limit))) : 200;
  // L1: bounded list, body preview only (full body via getSupportTicket).
  return database().query<SupportTicketRow, [string, string, string, string, string, string, string, string, number]>(`
    SELECT t.id, t.account_id, t.subject, t.department, substr(t.body, 1, 1000) AS body, t.status, t.created_at,
      s.id AS service_id, s.product_name AS service_name, s.location AS service_location, s.ip_address AS service_ip,
      cp.product_code AS service_product_code,
      a.email, (SELECT COUNT(*) FROM support_replies r WHERE r.ticket_id = t.id) AS reply_count,
      COALESCE((SELECT MAX(r.created_at) FROM support_replies r WHERE r.ticket_id = t.id), t.created_at) AS updated_at
    FROM support_tickets t JOIN accounts a ON a.id = t.account_id
    LEFT JOIN support_ticket_services ts ON ts.ticket_id = t.id LEFT JOIN services s ON s.id = ts.service_id
    LEFT JOIN orders o ON o.id = s.order_id LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE (? = 'all' OR t.status = ?) AND (a.email LIKE ? ESCAPE '\\' OR t.subject LIKE ? ESCAPE '\\' OR CAST(t.id AS TEXT) LIKE ? ESCAPE '\\' OR COALESCE(s.product_name, '') LIKE ? ESCAPE '\\' OR COALESCE(s.ip_address, '') LIKE ? ESCAPE '\\' OR COALESCE(cp.product_code, '') LIKE ? ESCAPE '\\')
    ORDER BY CASE t.status WHEN 'open' THEN 0 ELSE 1 END,
      COALESCE((SELECT MAX(r.created_at) FROM support_replies r WHERE r.ticket_id = t.id), t.created_at) DESC
    LIMIT ?
  `).all(statusFilter, statusFilter, search, search, search, search, search, search, safeLimit);
}

/** Open-ticket count for the admin nav badge (prod5): cheap COUNT so
 *  every admin section can show new tickets, not only the dashboard. */
export function countOpenSupportTickets(): number {
  return database().query<{ cnt: number }, []>(
    "SELECT COUNT(*) AS cnt FROM support_tickets WHERE status = 'open'",
  ).get()?.cnt ?? 0;
}

export function getSupportTicket(ticketId: number, accountId?: number) {
  if (!Number.isSafeInteger(ticketId) || ticketId < 1) return null;
  const store = database();
  const ticket = accountId === undefined
    ? store.query<SupportTicketRow, [number]>(`
        SELECT t.id, t.account_id, t.subject, t.department, t.body, t.status, t.created_at, a.email,
          s.id AS service_id, s.product_name AS service_name, s.location AS service_location, s.ip_address AS service_ip,
          cp.product_code AS service_product_code,
          (SELECT COUNT(*) FROM support_replies r WHERE r.ticket_id = t.id) AS reply_count,
          COALESCE((SELECT MAX(r.created_at) FROM support_replies r WHERE r.ticket_id = t.id), t.created_at) AS updated_at
        FROM support_tickets t JOIN accounts a ON a.id = t.account_id
        LEFT JOIN support_ticket_services ts ON ts.ticket_id = t.id LEFT JOIN services s ON s.id = ts.service_id
        LEFT JOIN orders o ON o.id = s.order_id LEFT JOIN catalog_products cp ON cp.id = o.product_id
        WHERE t.id = ?
      `).get(ticketId)
    : store.query<SupportTicketRow, [number, number]>(`
        SELECT t.id, t.account_id, t.subject, t.department, t.body, t.status, t.created_at, a.email,
          s.id AS service_id, s.product_name AS service_name, s.location AS service_location, s.ip_address AS service_ip,
          cp.product_code AS service_product_code,
          (SELECT COUNT(*) FROM support_replies r WHERE r.ticket_id = t.id) AS reply_count,
          COALESCE((SELECT MAX(r.created_at) FROM support_replies r WHERE r.ticket_id = t.id), t.created_at) AS updated_at
        FROM support_tickets t JOIN accounts a ON a.id = t.account_id
        LEFT JOIN support_ticket_services ts ON ts.ticket_id = t.id LEFT JOIN services s ON s.id = ts.service_id
        LEFT JOIN orders o ON o.id = s.order_id LEFT JOIN catalog_products cp ON cp.id = o.product_id
        WHERE t.id = ? AND t.account_id = ?
      `).get(ticketId, accountId);
  return ticket ?? null;
}

export function listSupportReplies(ticketId: number, accountId?: number, limit = 200, offset = 0) {
  // Defense in depth: customer callers pass accountId and replies are
  // only returned for their own ticket; admin callers omit it after
  // their section permission gate.
  if (accountId !== undefined) {
    const owner = database().query<{ account_id: number }, [number]>(
      'SELECT account_id FROM support_tickets WHERE id = ?').get(ticketId);
    if (!owner || owner.account_id !== accountId) return [];
  }
  /* Đợt 24: bounded to the LATEST window (a long ticket must not
     hide its newest replies behind an ASC cap), returned in
     chronological order for the UI. */
  const rows = database().query<SupportReply, [number, number, number]>(`
    SELECT r.id, r.ticket_id, r.account_id, r.author_role, a.email, r.body, r.created_at
    FROM support_replies r JOIN accounts a ON a.id = r.account_id
    WHERE r.ticket_id = ? ORDER BY r.created_at DESC, r.id DESC
    LIMIT ? OFFSET ?
  `).all(ticketId, clampLimit(limit, 200, 1000), clampOffset(offset));
  return rows.reverse();
}

/** Returns true when a reply was inserted; false for an identical
 *  double-submit inside the dedupe window (round7) so callers skip
 *  the duplicate notification email. */
export function replyToSupportTicket(ticketId: number, account: Account, body: string): boolean {
  body = body.trim();
  if (!Number.isSafeInteger(ticketId) || ticketId < 1 || body.length < 10 || body.length > 5000) throw new Error('invalid reply');
  const store = database();
  const run = store.transaction((): boolean => {
    const ticket = store.query<{ status: string; account_id: number }, [number]>(
      'SELECT status, account_id FROM support_tickets WHERE id = ?'
    ).get(ticketId);
    if (!ticket || (account.role === 'customer' && ticket.account_id !== account.id)) throw new Error('ticket not found');
    // Round6: role='admin' alone was enough to reply to any customer's
    // ticket — limited staff without the tickets bit (4) could pose as
    // support. The route gates the section, but the mutation enforces
    // its own bit like setSupportTicketStatus does. The ticket owner
    // (incl. an admin's own ticket) needs no bit.
    if (ticket.account_id !== account.id && !hasStaffPermission(account.id, 4)) {
      throw new Error('ticket not found');
    }
    // Round7: identical reply from the same author moments ago is a
    // double-submit, even if staff closed the ticket in between.
    const duplicate = store.query<{ id: number }, [number, number, string, number]>(
      `SELECT id FROM support_replies
       WHERE ticket_id = ? AND account_id = ? AND body = ? AND created_at > ?
       ORDER BY id DESC LIMIT 1`,
    ).get(ticketId, account.id, body, Date.now() - TICKET_DEDUPE_WINDOW_MS);
    if (duplicate) return false;
    if (ticket.status === 'closed' && account.role === 'customer') throw new Error('ticket closed');
    if (account.role === 'customer') {
      const recent = store.query<{ n: number }, [number, number]>(
        'SELECT COUNT(*) AS n FROM support_replies WHERE account_id = ? AND created_at > ?'
      ).get(account.id, Date.now() - 60 * 60 * 1000);
      if ((recent?.n ?? 0) >= TICKET_REPLY_LIMIT_PER_HOUR) throw new Error('reply rate limit');
    }
    store.query('INSERT INTO support_replies (ticket_id, account_id, author_role, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(ticketId, account.id, account.role, body, Date.now());
    store.query("UPDATE support_tickets SET status = 'open' WHERE id = ?").run(ticketId);
    return true;
  });
  return run.immediate();
}

/**
 * Hunt65: claim the transition atomically — returns true only when
 * THIS call changed the status. The admin page used to email the
 * customer based on its pre-POST snapshot, so a double-submit (or
 * two staff acting at once) sent duplicate "status changed" mail
 * for one real transition. Callers email only on true; an unchanged
 * status is a no-op success, not an error.
 */
export function setSupportTicketStatus(ticketId: number, status: 'open' | 'closed', actorAccountId: number) {
  if (!Number.isSafeInteger(ticketId) || ticketId < 1) return false;
  if (!Number.isSafeInteger(actorAccountId) || actorAccountId < 1
    || !hasStaffPermission(actorAccountId, 4)) {
    throw new Error('Không có quyền xử lý ticket hỗ trợ.');
  }
  const db = database();
  const run = db.transaction(() => {
    // Sec round3: status flips (incl. reply-close) were unaudited —
    // a staff member could silently close a complaint/security
    // ticket. Audit inside the same transaction as the claimed
    // transition; a no-op double-submit writes no row. The subject
    // stays out of the audit detail (hunt69: audit readers need not
    // hold the tickets bit).
    if (!hasStaffPermission(actorAccountId, 4)) {
      throw new Error('Không có quyền xử lý ticket hỗ trợ.');
    }
    const before = db.query<{ status: string }, [number]>(
      'SELECT status FROM support_tickets WHERE id = ?').get(ticketId);
    if (!before || before.status === status) return false;
    const changed = Boolean(db.query(
      'UPDATE support_tickets SET status = ? WHERE id = ? AND status <> ? RETURNING id',
    ).get(status, ticketId, status));
    if (!changed) return false;
    const actor = db.query<{ email: string }, [number]>(
      'SELECT email FROM accounts WHERE id = ?').get(actorAccountId);
    insertAdminAudit(db, actorAccountId, actor?.email ?? 'admin',
      status === 'closed' ? 'Đóng ticket hỗ trợ' : 'Mở lại ticket hỗ trợ',
      String(ticketId), `ticket #${ticketId}: ${before.status} -> ${status}`,
      Date.now(), 'support_ticket');
    return true;
  });
  return run.immediate();
}

export function normalizeEmail(value: string) {
  return value.trim().toLowerCase();
}

export function validEmail(email: string) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/** Sec-auth round2: validEmail alone accepts mailbox-undeliverable
 *  forms (a..b@x, a,b@x, a@-x..y, 65-char local) that the mail
 *  layer's recipient spec (server/email-address.ts) rejects at send
 *  time — an account created with one could never receive its OTP,
 *  reset or ban mail and was squatted/locked from birth. New
 *  sign-in emails (register, OAuth, admin email change, OTP-reset
 *  target, admin bootstrap) must be deliverable bare addresses.
 *  Legacy rows keep signing in: login/forgot lookups stay validEmail. */
export function validMailboxEmail(email: string) {
  return validEmail(email) && !/[<>]/.test(email) && isValidEmailAddressSpec(email);
}

export const MIN_PASSWORD_LENGTH = 8;

/** Applies to NEW passwords only; existing shorter passwords still log in
 *  (authenticate() never checks length), so raising the floor cannot lock
 *  out accounts created under the old 5-character minimum. */
export function validNewPassword(password: string) {
  return password.length >= MIN_PASSWORD_LENGTH && password.length <= 128;
}

export function createPasswordReset(email: string) {
  email = normalizeEmail(email);
  if (!validEmail(email)) return null;
  const account = database().query<{ id: number }, [string]>(
    'SELECT id FROM accounts WHERE LOWER(email) = ? ORDER BY id LIMIT 1'
  ).get(email);
  if (!account) return null;
  const token = randomBytes(32).toString('hex');
  const now = Date.now();
  const db = database();
  // L7 (bughunt11): re-requesting within 2 minutes keeps the existing
  // link valid instead of invalidating the victim's fresh reset email.
  const recent = db.query<{ created_at: number }, [number, number]>(
    'SELECT created_at FROM password_reset_tokens WHERE account_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1',
  ).get(account.id, now);
  if (recent && now - recent.created_at < 120_000) return null;
  const run = db.transaction((): boolean => {
    // Round7: recheck inside the write transaction — two concurrent
    // forgot-password posts (web + API processes) both passed the
    // outer recent check and the second invalidated the first link.
    const fresh = db.query<{ created_at: number }, [number, number]>(
      'SELECT created_at FROM password_reset_tokens WHERE account_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1',
    ).get(account.id, now);
    if (fresh && now - fresh.created_at < 120_000) return false;
    db.query('DELETE FROM password_reset_tokens WHERE expires_at <= ? OR account_id = ?').run(now, account.id);
    db.query('INSERT INTO password_reset_tokens (token_hash, account_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(tokenHash(token), account.id, now + 30 * 60 * 1000, now);
    return true;
  });
  if (!run.immediate()) return null;
  return { accountId: account.id, token };
}

/**
 * Hunt63: display names are shown to other people (split-bill guest
 * page host name, ticket staff view), so a customer must not pose as
 * Micahost staff. Strip bidi/zero-width/control characters (visual
 * spoofing) and reject reserved names after folding diacritics,
 * separators and common leetspeak ("Mica Host", "micah0st",
 * "Hỗ Trợ Micahost" all fold to a reserved form). Admin-role
 * accounts are exempt from the reserved check (they are staff) but
 * still get the character strip.
 */
export function cleanDisplayName(value: string): string {
  // Whitelist Latin (incl. Vietnamese \u1e00-\u1eff) letters, digits and a
  // few punctuation marks. Anything else (Cyrillic/Greek homoglyphs like
  // \u0456 in "M\u0456cahost", bidi/zero-width/control, emoji) becomes a
  // space, so reserved-name folding cannot be bypassed by lookalikes.
  return value
    .replace(/[^A-Za-z0-9\u00c0-\u024f\u1e00-\u1eff ._'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const homoglyphFold: Record<string, string> = {
  '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c',
  '\u0445': 'x', '\u0443': 'y', '\u0456': 'i', '\u0458': 'j', '\u0455': 's',
  '\u04bb': 'h', '\u0131': 'i', '\u0391': 'a', '\u0392': 'b', '\u0395': 'e',
  '\u0397': 'h', '\u0399': 'i', '\u039a': 'k', '\u039c': 'm', '\u039d': 'n',
  '\u039f': 'o', '\u03a1': 'p', '\u03a4': 't', '\u03a7': 'x', '\u03bf': 'o',
};
export function isReservedDisplayName(value: string): boolean {
  // Sec round3: the old check anchored reserved words at the START
  // of the concatenated name, so compound/Vietnamese forms posed
  // freely: "Team Support", "Nguyễn Admin", "Nhân Viên Hỗ Trợ",
  // "Ban Quản Trị", "Đội Ngũ Hỗ Trợ", "Hệ Thống", "Chính Thức",
  // "Kiểm Duyệt Viên", "Mica Team", "xSupport". Fold once, then
  // match (a) reserved token sequences anywhere (spaced forms keep
  // legit names like "Hồ Trọng" / "Quản Trịnh" clear), (b) reserved
  // substrings inside a single glued token (usernames/compounds),
  // and (c) brand compounds in the concatenation.
  const foldedText = cleanDisplayName(
    value.replace(/[\u0405\u0406\u0408\u0410\u0412\u0415\u041a\u041c\u041d\u041e\u0420\u0421\u0422\u0425\u0430\u0435\u043e\u0440\u0441\u0445\u0443\u0456\u0458\u0455\u04bb\u0131\u0391\u0392\u0395\u0397\u0399\u039a\u039c\u039d\u039f\u03a1\u03a4\u03a7\u03bf]/g,
      (ch) => homoglyphFold[ch.toLowerCase()] ?? ch))
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e')
    .replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't');
  const tokens = foldedText.split(/[^a-z]+/).filter(Boolean);
  if (!tokens.length) return false;
  const folded = tokens.join('');
  if (folded.includes('micahost') || folded.includes('hostmica')
    || /mica(team|support|staff|admin|official|hotro|quantri|doingu)/.test(folded)) {
    return true;
  }
  const reservedTokens = new Set([
    'admin', 'administrator', 'support', 'staff', 'system', 'official',
    'moderator', 'mod', 'owner', 'webmaster', 'helpdesk', 'qtv', 'cskh',
    'hotro', 'quantri', 'quantrivien', 'hotrovien', 'kiemduyetvien',
    'nhanvien', 'hethong', 'chinhthuc', 'doingu', 'tongdai',
    'chamsockhachhang',
  ]);
  const reservedPhrases = [
    ['ho', 'tro'], ['quan', 'tri'], ['quan', 'ly'], ['kiem', 'duyet'],
    ['he', 'thong'], ['chinh', 'thuc'], ['nhan', 'vien'], ['doi', 'ngu'],
    ['tong', 'dai'], ['dieu', 'hanh'], ['tro', 'ly'],
    ['cham', 'soc', 'khach', 'hang'], ['cham', 'soc'],
    ['ky', 'thuat', 'vien'], ['mica', 'team'], ['team', 'mica'],
  ];
  for (const phrase of reservedPhrases) {
    for (let i = 0; i + phrase.length <= tokens.length; i += 1) {
      if (phrase.every((word, j) => tokens[i + j] === word)) return true;
    }
  }
  // Glued compounds inside one token ("xsupport", "supportteam",
  // "nhanvienhotro"). Exact legit Vietnamese concatenations that
  // merely contain a reserved substring stay allowed when spaced
  // forms already cleared them above ("hotrong" = Hồ Trọng).
  const gluedExceptions = new Set(['hotrong', 'quantrinh']);
  const glued = [
    'admin', 'administrator', 'support', 'staff', 'system', 'official',
    'moderator', 'webmaster', 'helpdesk', 'hotro', 'quantri',
    'kiemduyet', 'nhanvien', 'hethong', 'chinhthuc', 'doingu',
    'tongdai', 'chamsockhachhang',
  ];
  return tokens.some((token) => reservedTokens.has(token)
    || (!gluedExceptions.has(token) && glued.some((word) => token.includes(word))));
}
function assertDisplayNameAllowed(name: string, role: Role | undefined) {
  if (role !== 'admin' && isReservedDisplayName(name)) {
    throw new Error('Tên hiển thị này dễ gây nhầm với đội ngũ Micahost, hãy chọn tên khác.');
  }
}

/**
 * M9 (bughunt11): promotion / password / email / ban changes must kill
 * every pre-existing auth artifact, not just sessions — a live reset
 * token or OTP challenge issued before the change must not revive
 * access afterwards. Call inside the mutation transaction.
 */
function revokeAuthArtifacts(
  db: ReturnType<typeof database>,
  accountId: number,
  keepSessionTokenHash?: string,
) {
  // Credential epoch: deleting rows is not enough — a login whose
  // password verify finished BEFORE this mutation could otherwise
  // mint a fresh session/challenge AFTER it (startSession /
  // createLoginOtpChallenge only saw a live, unbanned account).
  // Bumping the epoch in the same transaction makes such a mint
  // refuse on its stale expectedEpoch; the kept session (self
  // password change / revoke-others / admin editing themself) is
  // re-stamped so it is not signed out by its own action. Every
  // caller of this helper is a credential/identity/compromise
  // mutation (password/reset/admin-reset/email/ban/role/staff/OTP
  // reset/OAuth pre-hijack/revoke), so the bump lives here once.
  const bumped = db.query<{ credential_epoch: number }, [number]>(
    'UPDATE accounts SET credential_epoch = COALESCE(credential_epoch, 0) + 1 WHERE id = ? RETURNING credential_epoch',
  ).get(accountId);
  if (keepSessionTokenHash) {
    db.query('DELETE FROM sessions WHERE account_id = ? AND token_hash <> ?').run(accountId, keepSessionTokenHash);
    if (bumped) {
      db.query('UPDATE sessions SET credential_epoch = ? WHERE account_id = ? AND token_hash = ?')
        .run(bumped.credential_epoch, accountId, keepSessionTokenHash);
    }
  } else {
    db.query('DELETE FROM sessions WHERE account_id = ?').run(accountId);
  }
  db.query('DELETE FROM password_reset_tokens WHERE account_id = ?').run(accountId);
  db.query('DELETE FROM login_otp_challenges WHERE account_id = ?').run(accountId);
  // Hunt63: a wake link keeps starting the server (and charging the
  // owner wallet) for up to 30 days, so changing the password/email
  // to secure the account must kill it too — otherwise the shared
  // link outlives the credential change. The owner mints a fresh
  // link in the panel. wake_links is created lazily by wake-link.ts.
  if (tableExists(db, 'wake_links')) {
    db.query(`UPDATE wake_links SET revoked_at = ?
      WHERE revoked_at IS NULL
        AND service_id IN (SELECT id FROM services WHERE account_id = ?)`)
      .run(Date.now(), accountId);
  }
}

function tableExists(db: ReturnType<typeof database>, name: string): boolean {
  return Boolean(db.query<{ name: string }, [string]>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name));
}

/**
 * Hunt63: an admin email change hands the whole account to a new
 * mailbox owner, so share artifacts minted for the old owner's
 * friends must not carry over: split-bill guest links are revoked
 * and live session invite codes rotated (existing members stay).
 * Tables are created lazily by session-rental.ts.
 */
/**
 * Round11: same alphabet + rejection sampling as session-rental
 * newInviteCode (31^8 ≈ 39.6 bits). The rotation here used 8 hex
 * chars (32 bits, visibly hex-only), so an email-change rotation
 * quietly weakened every live invite code. Duplicated because
 * session-rental imports database() from this module.
 */
function newInviteCodeForRotation(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const limit = 256 - (256 % alphabet.length);
  let code = '';
  while (code.length < 8) {
    for (const byte of randomBytes(16)) {
      if (byte >= limit) continue;
      code += alphabet[byte % alphabet.length];
      if (code.length === 8) break;
    }
  }
  return code;
}

function revokeShareArtifactsOnOwnerChange(
  db: ReturnType<typeof database>, accountId: number, now: number,
) {
  if (tableExists(db, 'rental_guest_links')) {
    db.query(`UPDATE rental_guest_links SET revoked_at = ?
      WHERE created_by = ? AND revoked_at IS NULL`).run(now, accountId);
  }
  // Round6: revoking the link rows alone left already-issued guest QR
  // invoices payable; sync credited them into the session (and the
  // guest recovered the join address) after the mailbox handover.
  // Cancel unpaid guest QRs like revokeGuestLink does; paid-but-
  // unsynced rows stay pending for syncSessionPayments, which now
  // holds revoked-link money in escrow instead of crediting it.
  if (tableExists(db, 'rental_session_payments') && tableExists(db, 'rental_sessions')
    && tableExists(db, 'gateway_payment_ledger')) {
    db.query(`UPDATE invoices SET status = 'cancelled'
      WHERE status = 'unpaid' AND id IN (
        SELECT p.invoice_id FROM rental_session_payments p
        JOIN rental_sessions s ON s.id = p.session_id
        WHERE s.host_account_id = ? AND p.kind = 'guest_share'
          AND p.status = 'pending' AND p.invoice_id IS NOT NULL
      )`).run(accountId);
    db.query(`UPDATE rental_session_payments SET status = 'expired'
      WHERE kind = 'guest_share' AND status = 'pending'
        AND session_id IN (SELECT id FROM rental_sessions WHERE host_account_id = ?)
        AND (invoice_id IS NULL OR invoice_id IN (
          SELECT id FROM invoices WHERE status = 'cancelled'))
        AND NOT EXISTS (
          SELECT 1 FROM gateway_payment_ledger g
          WHERE g.invoice_id = rental_session_payments.invoice_id
            AND g.disposition = 'partial')`).run(accountId);
  }
  if (tableExists(db, 'rental_sessions')) {
    const live = db.query<{ id: string }, [number]>(
      `SELECT id FROM rental_sessions
       WHERE host_account_id = ? AND status IN ('collecting', 'active')`,
    ).all(accountId);
    for (const row of live) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const code = newInviteCodeForRotation();
        const clash = db.query<{ id: string }, [string]>(
          'SELECT id FROM rental_sessions WHERE invite_code = ?').get(code);
        if (clash) continue;
        db.query('UPDATE rental_sessions SET invite_code = ?, updated_at = ? WHERE id = ?')
          .run(code, now, row.id);
        break;
      }
    }
  }
}

export async function resetPassword(token: string, password: string) {
  if (!/^[a-f0-9]{64}$/i.test(token) || !validNewPassword(password)) return false;
  const db = database();
  const hash = tokenHash(token);
  const candidate = db.query<{ account_id: number }, [string, number]>(
    'SELECT account_id FROM password_reset_tokens WHERE token_hash = ? AND expires_at > ?'
  ).get(hash, Date.now());
  if (!candidate) return false;
  const passwordHash = await hashPassword(password);
  const now = Date.now();
  const run = db.transaction(() => {
    const current = db.query<{ account_id: number }, [string, number]>(
      'SELECT account_id FROM password_reset_tokens WHERE token_hash = ? AND expires_at > ?'
    ).get(hash, now);
    if (!current) return false;
    db.query('UPDATE accounts SET password_hash = ?, password_set = 1, email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?').run(passwordHash, now, current.account_id);
    revokeAuthArtifacts(db, current.account_id);
    return true;
  });
  return run.immediate();
}

export function normalizeUsername(value: string) {
  return value.trim().toLowerCase();
}

export function validUsername(value: string) {
  return /^[a-z0-9_.-]{3,32}$/i.test(value.trim());
}

export async function createAccount(email: string, password: string, role: Role, fullName = '', username = '') {
  email = normalizeEmail(email);
  const rawUser = username.trim();
  const cleanUsername = rawUser ? normalizeUsername(rawUser) : '';
  if (rawUser && !validUsername(rawUser)) throw new Error('invalid username');
  const cleanName = cleanDisplayName(fullName || rawUser).slice(0, 80);
  // Hunt63: reserved usernames/display names ("micahost", "support",
  // "admin"...) would let a fresh account pose as staff on the
  // split-bill guest page and in tickets. Report unavailable, same
  // as a taken username, so registration does not enumerate policy.
  if (!validMailboxEmail(email) || !validNewPassword(password)) throw new Error('invalid account');
  if (role !== 'admin' && (isReservedDisplayName(cleanUsername) || isReservedDisplayName(cleanName))) {
    await hashPassword(password).catch(() => '');
    return null;
  }
  const db = database();
  // Hunt55: hash BEFORE the username-taken check. Returning early on a
  // taken username skipped the ~Argon2id cost that an email conflict
  // pays, so response timing enumerated existing usernames.
  const hash = await hashPassword(password);
  // B8: a legacy mixed-case row must block a duplicate mailbox.
  if (db.query<{ id: number }, [string]>('SELECT id FROM accounts WHERE LOWER(email) = ?').get(email)) return null;
  if (cleanUsername) {
    const taken = db.query<{ id: number }, [string]>('SELECT id FROM accounts WHERE LOWER(username) = ?').get(cleanUsername);
    if (taken) return null;
  }
  try {
    const inserted = db.query<Account, [string, string, string, Role, string, number]>(`
      INSERT INTO accounts (email, username, password_hash, role, full_name, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(email) DO NOTHING
      RETURNING id, email, COALESCE(username, '') AS username, role, COALESCE(balance, 0) AS balance, COALESCE(full_name, '') AS full_name, COALESCE(created_at, 0) AS created_at, COALESCE(credential_epoch, 0) AS credential_epoch
    `).get(email, cleanUsername, hash, role, cleanName, Date.now()) ?? null;
    return inserted
      ? { ...inserted, authBinding: authBindingFor({ email, role, password_hash: hash }) }
      : null;
  } catch (error) {
    /* Concurrent registration with the same username (different email)
       hits the LOWER(username) unique index, which ON CONFLICT(email)
       does not cover. Report unavailable instead of an unhandled 500. */
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) return null;
    throw error;
  }
}

/**
 * L8 (bughunt13): canonical login rate-limit key — email-form and
 * username-form attempts against the same account share one bucket.
 * Unknown identifiers key on the normalized identifier itself.
 */
export function loginRateKey(identifier: string): string {
  const clean = identifier.trim();
  const byEmail = clean.includes('@');
  const row = database().query<{ id: number }, [string]>(
    `SELECT id FROM accounts WHERE ${byEmail ? 'LOWER(email) = ?' : "LOWER(username) = ? AND username <> ''"} ORDER BY id LIMIT 1`,
  ).get(byEmail ? normalizeEmail(clean) : normalizeUsername(clean));
  return row ? `account:${row.id}` : `identifier:${clean.toLowerCase()}`;
}

export async function authenticate(identifier: string, password: string): Promise<Account | null> {
  const clean = identifier.trim();
  const byEmail = clean.includes('@');
  const row = database().query<Account & { password_hash: string; banned_at: number | null }, [string]>(`
    SELECT id, email, COALESCE(username, '') AS username, role, COALESCE(balance, 0) AS balance, COALESCE(full_name, '') AS full_name,
      COALESCE(created_at, 0) AS created_at, banned_at, password_hash,
      COALESCE(credential_epoch, 0) AS credential_epoch
    FROM accounts WHERE ${byEmail ? 'LOWER(email) = ?' : "LOWER(username) = ? AND username <> ''"}
    ORDER BY id LIMIT 1
  `).get(byEmail ? normalizeEmail(clean) : normalizeUsername(clean));
  let hash = row?.password_hash;
  if (!hash || password.length > 128) {
    // B3 (accounts review): never cache a rejected dummy-hash promise —
    // one busy moment would break unknown-email logins until restart
    // and leak which emails exist. Clear the cache so the next
    // attempt retries.
    if (!dummyHash) {
      const pending = hashPassword(randomBytes(32).toString('hex'));
      const cached: Promise<string> = pending.catch((err) => {
        if (dummyHash === cached) dummyHash = undefined;
        throw err;
      });
      dummyHash = cached;
    }
    hash = await dummyHash;
  }
  // Corrupt legacy hash must read as wrong password, not a 500 that
  // also distinguishes existing accounts. Over-long passwords never
  // reach Argon2 with attacker-sized input (dummy verify above).
  let verified = false;
  try { verified = await verifyPassword(password.length > 128 ? 'x' : password, hash); } catch { verified = false; }
  if (!verified || password.length > 128 || !row || (row.banned_at !== null && row.banned_at > 0)) return null;
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    role: row.role,
    balance: row.balance,
    full_name: row.full_name,
    created_at: row.created_at,
    banned_at: row.banned_at,
    credential_epoch: row.credential_epoch ?? 0,
    authBinding: authBindingFor(row),
  };
}

const changePasswordFailures = new SqliteRateLimiter(() => database());
const CHANGE_PASSWORD_MAX_FAILURES = 5;
const CHANGE_PASSWORD_WINDOW_MS = 15 * 60 * 1000;

export async function changePassword(accountId: number, sessionToken: string | undefined, currentPassword: string, nextPassword: string) {
  if (!validNewPassword(nextPassword)) throw new Error('invalid password');
  // A hijacked session must not get unlimited guesses at the current
  // password (auth M4): only failures count, success clears the bucket.
  const failureKey = `change-password:${accountId}`;
  // B1 (accounts review): reserve the attempt synchronously, before
  // the Argon2 verify await. Checking exhausted() first and recording
  // only on failure let a hijacked session fire dozens of parallel
  // guesses that all passed the check before any failure landed.
  // Success clears the bucket below, so only failures + in-flight
  // attempts count against the limit.
  if (!changePasswordFailures.allow(failureKey, CHANGE_PASSWORD_MAX_FAILURES, CHANGE_PASSWORD_WINDOW_MS)) {
    throw new Error('rate limited');
  }
  const account = database().query<{ password_hash: string }, [number]>(
    'SELECT password_hash FROM accounts WHERE id = ?'
  ).get(accountId);
  let verified = false;
  if (account && currentPassword.length <= 128) {
    try { verified = await verifyPassword(currentPassword, account.password_hash); } catch { verified = false; }
  }
  if (!account || !verified) {
    // Attempt already reserved above; it stays counted as a failure.
    throw new Error('invalid password');
  }
  const hash = await hashPassword(nextPassword);
  const db = database();
  const run = db.transaction(() => {
    // CAS: if the password changed (admin reset / another change) or
    // the account was banned while hashing, this stale request must
    // not overwrite the newer credential.
    const changed = db.query(
      'UPDATE accounts SET password_hash = ?, password_set = 1 WHERE id = ? AND password_hash = ? AND COALESCE(banned_at, 0) <= 0',
    ).run(hash, accountId, account.password_hash).changes;
    if (changed < 1) throw new Error('invalid password');
    revokeAuthArtifacts(db, accountId,
      sessionToken && /^[a-f0-9]{64}$/.test(sessionToken) ? tokenHash(sessionToken) : undefined);
  });
  run.immediate();
  changePasswordFailures.clear(failureKey);
}

function tokenHash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

/** L2 retention windows for append-only logs (days). */
export const LOGIN_HISTORY_RETENTION_DAYS = 180;
export const EMAIL_LOG_RETENTION_DAYS = 180;
export const ADMIN_AUDIT_RETENTION_DAYS = 730;
/** Round8: raw gateway webhook payloads (SePay sender name/account in
 *  the bank description, PayPal payer email/name/address) are scrubbed
 *  after the same window as the other operational logs; the ledger
 *  row itself (external id, amount, invoice) stays for dedupe/audit. */
export const PAYMENT_PAYLOAD_RETENTION_DAYS = 180;
export const DEVICE_TELEMETRY_RETENTION_DAYS = 90;
/** Rolling window for the cumulative per-account OTP failure budget
 *  (see createLoginOtpChallenge); defined here for the purge targets. */
export const LOGIN_OTP_FAILURE_WINDOW_MS = 60 * 60_000;

/**
 * Retention purge, chunked (perf3 2026-12-27): each table previously
 * deleted in one statement — a post-outage/first-run backlog (60k
 * rows measured ~230ms) held the SQLite write lock for the whole
 * delete at scheduler start, before the chunked billing sweep even
 * began. Deletes now commit in PURGE_CHUNK batches (2,000: fsync
 * per batch dominates smaller chunks — 60k rows 2.9s at 500/batch
 * vs 0.68s at 2,000, lock hold ~25ms/batch); the async
 * variant yields between batches so the web process can write.
 * Same rows, same counts; a crash mid-purge leaves the rest for the
 * next run (every delete re-selects on its expiry predicate).
 */
export const PURGE_CHUNK = 2000;
type PurgeTarget = { sql: string; cutoff: number };
function purgeTargets(now: number): PurgeTarget[] {
  const dayMs = 86_400_000;
  // L2: login_history / email_logs / admin_audit_logs previously grew
  // forever; prune past their retention windows on the same schedule.
  const targets: PurgeTarget[] = [
    { sql: 'DELETE FROM sessions WHERE token_hash IN (SELECT token_hash FROM sessions WHERE expires_at <= ? LIMIT ?)', cutoff: now },
    { sql: 'DELETE FROM password_reset_tokens WHERE token_hash IN (SELECT token_hash FROM password_reset_tokens WHERE expires_at <= ? LIMIT ?)', cutoff: now },
    { sql: 'DELETE FROM login_otp_challenges WHERE challenge_id IN (SELECT challenge_id FROM login_otp_challenges WHERE expires_at <= ? LIMIT ?)', cutoff: now },
    { sql: 'DELETE FROM login_otp_failures WHERE id IN (SELECT id FROM login_otp_failures WHERE failed_at <= ? LIMIT ?)', cutoff: now - LOGIN_OTP_FAILURE_WINDOW_MS },
    { sql: 'DELETE FROM login_history WHERE id IN (SELECT id FROM login_history WHERE created_at < ? LIMIT ?)', cutoff: now - LOGIN_HISTORY_RETENTION_DAYS * dayMs },
    { sql: 'DELETE FROM email_logs WHERE id IN (SELECT id FROM email_logs WHERE created_at < ? LIMIT ?)', cutoff: now - EMAIL_LOG_RETENTION_DAYS * dayMs },
    { sql: 'DELETE FROM admin_audit_logs WHERE id IN (SELECT id FROM admin_audit_logs WHERE created_at < ? LIMIT ?)', cutoff: now - ADMIN_AUDIT_RETENTION_DAYS * dayMs },
    /* Round8: scrub raw payment payloads past the dispute window.
       Reconciliation holds already blank their payload on resolve;
       the settled gateway/PayPal copies kept sender/payer PII
       forever. Rows stay (dedupe by external id), payloads go. */
    { sql: "UPDATE payment_gateway_transactions SET raw_payload = '{}' WHERE id IN (SELECT id FROM payment_gateway_transactions WHERE created_at < ? AND raw_payload <> '{}' LIMIT ?)", cutoff: now - PAYMENT_PAYLOAD_RETENTION_DAYS * dayMs },
    { sql: 'UPDATE paypal_checkout_orders SET capture_payload = NULL WHERE paypal_order_id IN (SELECT paypal_order_id FROM paypal_checkout_orders WHERE COALESCE(captured_at, created_at) < ? AND capture_payload IS NOT NULL LIMIT ?)', cutoff: now - PAYMENT_PAYLOAD_RETENTION_DAYS * dayMs },
  ];
  /* Round8: lazily-created tables (telemetry, share links, session
     notices, waitlist/interest) had no scheduler retention at all —
     telemetry only purged when new beacons arrived, expired wake/
     guest link rows and read notices accumulated forever. Guard on
     existence so a fresh DB without those features still purges. */
  const db = database();
  const hasTable = (name: string) => Boolean(db.query<{ name: string }, [string]>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name));
  if (hasTable('device_telemetry')) {
    targets.push({ sql: 'DELETE FROM device_telemetry WHERE id IN (SELECT id FROM device_telemetry WHERE created_at < ? LIMIT ?)', cutoff: now - DEVICE_TELEMETRY_RETENTION_DAYS * dayMs });
  }
  for (const table of ['wake_links', 'rental_guest_links']) {
    if (hasTable(table)) {
      targets.push({ sql: `DELETE FROM ${table} WHERE jti IN (SELECT jti FROM ${table} WHERE MIN(expires_at, COALESCE(revoked_at, expires_at)) < ? LIMIT ?)`, cutoff: now - 30 * dayMs });
    }
  }
  if (hasTable('rental_session_notices')) {
    targets.push({ sql: 'DELETE FROM rental_session_notices WHERE id IN (SELECT id FROM rental_session_notices WHERE read_at IS NOT NULL AND read_at < ? LIMIT ?)', cutoff: now - LOGIN_HISTORY_RETENTION_DAYS * dayMs });
  }
  if (hasTable('plan_waitlist')) {
    targets.push({ sql: "DELETE FROM plan_waitlist WHERE id IN (SELECT id FROM plan_waitlist WHERE status IN ('cancelled', 'fulfilled', 'expired') AND updated_at < ? LIMIT ?)", cutoff: now - LOGIN_HISTORY_RETENTION_DAYS * dayMs });
  }
  if (hasTable('plan_interest')) {
    targets.push({ sql: "DELETE FROM plan_interest WHERE id IN (SELECT id FROM plan_interest WHERE status = 'withdrawn' AND updated_at < ? LIMIT ?)", cutoff: now - LOGIN_HISTORY_RETENTION_DAYS * dayMs });
  }
  /* Round8: resolved guest-refund holds keep the guest's display
     name forever (reconciliation payloads already blank on resolve);
     scrub the name after the same window, keep amount/reason. */
  if (hasTable('rental_guest_refund_holds')) {
    targets.push({ sql: "UPDATE rental_guest_refund_holds SET display_name = '' WHERE id IN (SELECT id FROM rental_guest_refund_holds WHERE status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at < ? AND display_name <> '' LIMIT ?)", cutoff: now - PAYMENT_PAYLOAD_RETENTION_DAYS * dayMs });
  }
  /* Round8: money-idempotency rows only prune opportunistically on
     the same account's next claim, so inactive accounts keep result
     JSON forever. Completed replay window is 30 days; anything
     untouched past that (incl. crashed pending) is dead. */
  if (hasTable('money_idempotency')) {
    targets.push({ sql: 'DELETE FROM money_idempotency WHERE rowid IN (SELECT rowid FROM money_idempotency WHERE updated_at < ? LIMIT ?)', cutoff: now - 30 * dayMs });
  }
  return targets;
}
function purgeChunk(target: PurgeTarget, chunk: number): number {
  return database().query(target.sql).run(target.cutoff, chunk).changes;
}
export function purgeExpiredAuthTokens(now = Date.now(), chunk = PURGE_CHUNK): number {
  const safeChunk = Number.isFinite(chunk) && Math.trunc(chunk) >= 1
    ? Math.min(5000, Math.trunc(chunk)) : PURGE_CHUNK;
  let total = 0;
  for (const target of purgeTargets(now)) {
    for (;;) {
      const changed = purgeChunk(target, safeChunk);
      total += changed;
      if (changed < safeChunk) break;
    }
  }
  return total;
}
export async function purgeExpiredAuthTokensChunked(
  now = Date.now(), chunk = PURGE_CHUNK, yieldMs = 10,
): Promise<number> {
  const safeChunk = Number.isFinite(chunk) && Math.trunc(chunk) >= 1
    ? Math.min(5000, Math.trunc(chunk)) : PURGE_CHUNK;
  let total = 0;
  for (const target of purgeTargets(now)) {
    for (;;) {
      const changed = purgeChunk(target, safeChunk);
      total += changed;
      if (changed < safeChunk) break;
      await new Promise((resolve) => setTimeout(resolve, yieldMs));
    }
  }
  return total;
}

/** Sec-auth round2: cap live sessions per account. Password login is
 *  bucketed per account, but the OAuth callback only per IP, so
 *  distributed sign-ins could mint unlimited 7-day sessions (and an
 *  unbounded account-page list). Oldest sessions are revoked first;
 *  20 is far above a person's real devices. */
export const MAX_SESSIONS_PER_ACCOUNT = 20;

export function startSession(accountId: number, meta?: { userAgent?: string; ipAddress?: string; otpVerified?: boolean; expectedEpoch?: number; authBinding?: string }) {
  const token = randomBytes(32).toString('hex');
  const hash = tokenHash(token);
  const now = Date.now();
  const userAgent = (meta?.userAgent ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 320);
  const ipAddress = (meta?.ipAddress ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 64);
  const store = database();
  const run = store.transaction(() => {
    // Ban may have landed between authenticate/OTP-verify and here:
    // never mint a session for a banned (or deleted) account, or it
    // would revive after unban. Session + history are atomic (B11).
    const acc = store.query<{ banned_at: number | null; credential_epoch: number }, [number]>(
      'SELECT banned_at, COALESCE(credential_epoch, 0) AS credential_epoch FROM accounts WHERE id = ?').get(accountId);
    if (!acc || (acc.banned_at !== null && acc.banned_at > 0)) throw new Error('account unavailable');
    // The proof (password verify / OTP challenge) was checked against
    // expectedEpoch; if a credential mutation landed in between, its
    // revoke already ran and this mint must not revive access.
    // Callers with fresh mailbox proof (OAuth) omit expectedEpoch and
    // simply stamp the current epoch.
    if (meta?.expectedEpoch !== undefined && meta.expectedEpoch !== acc.credential_epoch) {
      throw new CredentialEpochMismatchError();
    }
    // Round7: the credential proven at authenticate/OAuth/OTP time
    // must still be the current one — a password/email/role change
    // that revoked every session must not be outrun by this mint.
    assertAuthBinding(store, accountId, meta?.authBinding);
    // Perf3: bounded cleanup on the login path — a backlog of expired
    // sessions is the retention purge's job, not one login's latency.
    store.query(`DELETE FROM sessions WHERE token_hash IN
      (SELECT token_hash FROM sessions WHERE expires_at <= ? LIMIT 500)`).run(now);
    const liveSessions = store.query<{ n: number }, [number, number]>(
      'SELECT COUNT(*) AS n FROM sessions WHERE account_id = ? AND expires_at > ?',
    ).get(accountId, now)?.n ?? 0;
    if (liveSessions >= MAX_SESSIONS_PER_ACCOUNT) {
      store.query(`DELETE FROM sessions WHERE token_hash IN
        (SELECT token_hash FROM sessions WHERE account_id = ? AND expires_at > ?
         ORDER BY created_at ASC, rowid ASC LIMIT ?)`)
        .run(accountId, now, liveSessions - MAX_SESSIONS_PER_ACCOUNT + 1);
    }
    store.query(
      'INSERT INTO sessions (token_hash, account_id, expires_at, created_at, user_agent, ip_address, otp_verified_at, credential_epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(hash, accountId, now + sessionSeconds * 1000, now, userAgent, ipAddress, meta?.otpVerified ? now : null, acc.credential_epoch);
    store.query(
      'INSERT INTO login_history (account_id, token_hash, user_agent, ip_address, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(accountId, hash, userAgent, ipAddress, now);
  });
  run.immediate();
  return { token, maxAge: sessionSeconds };
}

export interface AccountSessionRow {
  token_prefix: string;
  created_at: number;
  expires_at: number;
  user_agent: string;
  ip_address: string;
  is_current: boolean;
}

export interface LoginHistoryRow {
  id: number;
  token_prefix: string;
  created_at: number;
  user_agent: string;
  ip_address: string;
  is_active: boolean;
  is_current: boolean;
}

export function listAccountSessions(accountId: number, currentToken?: string): AccountSessionRow[] {
  const now = Date.now();
  const currentHash = currentToken && /^[a-f0-9]{64}$/.test(currentToken) ? tokenHash(currentToken) : '';
  return database().query<{
    token_hash: string;
    created_at: number;
    expires_at: number;
    user_agent: string;
    ip_address: string;
  }, [number, number, number]>(`
    SELECT sessions.token_hash, COALESCE(sessions.created_at, 0) AS created_at, sessions.expires_at,
      COALESCE(sessions.user_agent, '') AS user_agent, COALESCE(sessions.ip_address, '') AS ip_address
    FROM sessions JOIN accounts ON accounts.id = sessions.account_id
    WHERE sessions.account_id = ? AND sessions.expires_at > ?
      AND COALESCE(sessions.credential_epoch, 0) = COALESCE(accounts.credential_epoch, 0)
    ORDER BY sessions.created_at DESC, sessions.rowid DESC
    LIMIT ?
  `).all(accountId, now, MAX_SESSIONS_PER_ACCOUNT).map((row) => ({
    token_prefix: row.token_hash.slice(0, 12),
    created_at: row.created_at || (row.expires_at - sessionSeconds * 1000),
    expires_at: row.expires_at,
    user_agent: row.user_agent,
    ip_address: row.ip_address,
    is_current: Boolean(currentHash && row.token_hash === currentHash),
  }));
}

export function listLoginHistory(accountId: number, currentToken?: string, limit = 20): LoginHistoryRow[] {
  const now = Date.now();
  const store = database();
  const currentHash = currentToken && /^[a-f0-9]{64}$/.test(currentToken) ? tokenHash(currentToken) : '';
  const activeHashes = new Set(
    store.query<{ token_hash: string }, [number, number]>(
      'SELECT token_hash FROM sessions WHERE account_id = ? AND expires_at > ?'
    ).all(accountId, now).map((item) => item.token_hash)
  );
  return store.query<{
    id: number;
    token_hash: string;
    created_at: number;
    user_agent: string;
    ip_address: string;
  }, [number, number]>(`
    SELECT id, token_hash, created_at, COALESCE(user_agent, '') AS user_agent, COALESCE(ip_address, '') AS ip_address
    FROM login_history
    WHERE account_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `).all(accountId, Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.trunc(limit))) : 20).map((row) => ({
    id: row.id,
    token_prefix: row.token_hash.slice(0, 12),
    created_at: row.created_at,
    user_agent: row.user_agent,
    ip_address: row.ip_address,
    is_active: Boolean(row.token_hash && activeHashes.has(row.token_hash)),
    is_current: Boolean(currentHash && row.token_hash === currentHash),
  }));
}

export function revokeOtherAccountSessions(accountId: number, currentToken: string | undefined): number {
  // Hunt55: "sign out other devices" is the compromise-response button;
  // a pending OTP challenge or reset link issued before it must not
  // mint a fresh session afterwards (same rule as revokeAuthArtifacts).
  const db = database();
  const run = db.transaction(() => {
    const keep = currentToken && /^[a-f0-9]{64}$/.test(currentToken) ? tokenHash(currentToken) : undefined;
    const now = Date.now();
    const before = db.query<{ n: number }, [number, number]>(
      'SELECT COUNT(*) AS n FROM sessions WHERE account_id = ? AND expires_at > ?').get(accountId, now)?.n ?? 0;
    revokeAuthArtifacts(db, accountId, keep);
    const after = db.query<{ n: number }, [number, number]>(
      'SELECT COUNT(*) AS n FROM sessions WHERE account_id = ? AND expires_at > ?').get(accountId, now)?.n ?? 0;
    return Math.max(0, before - after);
  });
  return run.immediate();
}

/** Kill every session + pending reset/OTP artifact for an account
 *  (OAuth pre-hijacking guard in server/oauth.ts). */
export function revokeAllAuthArtifacts(accountId: number) {
  revokeAuthArtifacts(database(), accountId);
}

export function revokeSingleAccountSession(accountId: number, tokenPrefix: string, currentToken?: string): boolean {
  if (!/^[a-f0-9]{12}$/i.test(tokenPrefix)) return false;
  const currentHash = currentToken && /^[a-f0-9]{64}$/.test(currentToken) ? tokenHash(currentToken) : '';
  const db = database();
  const run = db.transaction(() => {
    const revoked = db.query(
      'DELETE FROM sessions WHERE account_id = ? AND substr(token_hash, 1, 12) = ? AND token_hash <> ?'
    ).run(accountId, tokenPrefix.toLowerCase(), currentHash).changes > 0;
    if (revoked) {
      // UX21: same rule as revoke-others (hunt55) — signing out one
      // device must not leave a pending OTP/reset artifact able to
      // mint a fresh session right after. Other sessions stay.
      db.query('DELETE FROM password_reset_tokens WHERE account_id = ?').run(accountId);
      db.query('DELETE FROM login_otp_challenges WHERE account_id = ?').run(accountId);
      // Same epoch rule as revokeAuthArtifacts, but the remaining
      // sessions stay signed in: bump + re-stamp them so only an
      // in-flight mint carrying the old epoch is refused.
      const bumped = db.query<{ credential_epoch: number }, [number]>(
        'UPDATE accounts SET credential_epoch = COALESCE(credential_epoch, 0) + 1 WHERE id = ? RETURNING credential_epoch',
      ).get(accountId);
      if (bumped) {
        db.query('UPDATE sessions SET credential_epoch = ? WHERE account_id = ?')
          .run(bumped.credential_epoch, accountId);
      }
    }
    return revoked;
  });
  return run.immediate();
}

export function sessionAccount(token: string | undefined) {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  return database().query<Account, [string, number]>(`
    SELECT accounts.id, accounts.email, COALESCE(accounts.username, '') AS username, accounts.role, COALESCE(accounts.balance, 0) AS balance,
      COALESCE(accounts.full_name, '') AS full_name, COALESCE(accounts.created_at, 0) AS created_at,
      accounts.banned_at, COALESCE(accounts.ban_reason, '') AS ban_reason,
      accounts.email_verified_at, accounts.otp_enrolled_at, sessions.otp_verified_at AS session_otp_verified_at,
      COALESCE(accounts.credential_epoch, 0) AS credential_epoch
    FROM sessions JOIN accounts ON accounts.id = sessions.account_id
    WHERE token_hash = ? AND expires_at > ? AND COALESCE(accounts.banned_at, 0) <= 0
      AND COALESCE(sessions.credential_epoch, 0) = COALESCE(accounts.credential_epoch, 0)
  `).get(tokenHash(token), Date.now());
}

export function endSession(token: string | undefined) {
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    database().query('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
  }
}

export function dashboard(role: Role) {
  return role === 'admin' ? '/admin/' : '/customer/';
}

export interface AdminAccountRow {
  id: number;
  email: string;
  username: string;
  full_name: string;
  role: Role;
  balance: number;
  created_at: number;
  banned_at: number | null;
  ban_reason: string;
  service_count: number;
  order_count: number;
  invoice_count: number;
  total_spent: number;
  ticket_count: number;
  active_sessions: number;
}

export interface AdminAccountListOptions {
  limit?: number;
  offset?: number;
  query?: string;
  /** 'customer' | 'admin' | 'banned' | 'all' */
  role?: string;
}

/**
 * Đợt 24: filter + LIMIT in SQL before the per-account aggregates.
 * The old version loaded every account with 6 correlated subqueries
 * and let callers slice/filter in JS, so search past the first page
 * was impossible and cost grew with total accounts.
 */
export function listAccountsWithStats(opts: AdminAccountListOptions = {}): AdminAccountRow[] {
  const db = database();
  const where: string[] = [];
  const params: Array<string | number> = [Date.now()];
  const role = (opts.role ?? 'all').trim();
  if (role === 'customer' || role === 'admin') {
    where.push('a.role = ?');
    params.push(role);
  } else if (role === 'banned') {
    where.push('a.banned_at IS NOT NULL AND a.banned_at > 0');
  }
  if (opts.query?.trim()) {
    ensureSearchFoldFunction(db);
    const like = foldedLikeContains(opts.query);
    where.push(`(mica_fold(a.email) LIKE ? ESCAPE '\\'
      OR mica_fold(COALESCE(a.full_name, '')) LIKE ? ESCAPE '\\'
      OR mica_fold(COALESCE(a.username, '')) LIKE ? ESCAPE '\\'
      OR CAST(a.id AS TEXT) LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like);
  }
  params.push(clampLimit(opts.limit ?? 200, 200, 5000), clampOffset(opts.offset ?? 0));
  return db
    .query<AdminAccountRow, Array<string | number>>(`
      SELECT
        a.id,
        a.email,
        COALESCE(a.username, '') AS username,
        COALESCE(a.full_name, '') AS full_name,
        a.role,
        COALESCE(a.balance, 0) AS balance,
        COALESCE(a.created_at, 0) AS created_at,
        a.banned_at,
        COALESCE(a.ban_reason, '') AS ban_reason,
        (SELECT COUNT(*) FROM services s WHERE s.account_id = a.id) AS service_count,
        (SELECT COUNT(*) FROM orders o WHERE o.account_id = a.id) AS order_count,
        (SELECT COUNT(*) FROM invoices i WHERE i.account_id = a.id) AS invoice_count,
        (SELECT COALESCE(SUM(i.amount), 0) FROM invoices i WHERE i.account_id = a.id AND i.status = 'paid' AND COALESCE(i.invoice_type, 'service') = 'service' AND i.refunded_at IS NULL) AS total_spent,
        (SELECT COUNT(*) FROM support_tickets t WHERE t.account_id = a.id) AS ticket_count,
        (SELECT COUNT(*) FROM sessions se WHERE se.account_id = a.id AND se.expires_at > ?) AS active_sessions
      FROM accounts a
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY a.id DESC
      LIMIT ? OFFSET ?
    `)
    .all(...params);
}

export interface AdminAccountCounts {
  totalCustomers: number;
  totalAdmins: number;
  bannedCount: number;
  demoAccounts: number;
  activeSessions: number;
}

/** Badge counts for Admin → Customers without loading every account
 *  (the list itself is now SQL-filtered/capped, đợt 24). Demo =
 *  .local mailbox, matching the component's isDemoAccount. */
export function countAdminAccountStats(): AdminAccountCounts {
  const db = database();
  const row = db.query<{
    total_customers: number; total_admins: number;
    banned_count: number; demo_accounts: number;
  }, []>(`
    SELECT
      SUM(CASE WHEN role = 'customer' AND LOWER(email) NOT LIKE '%.local' THEN 1 ELSE 0 END) AS total_customers,
      SUM(CASE WHEN role = 'admin' AND LOWER(email) NOT LIKE '%.local' THEN 1 ELSE 0 END) AS total_admins,
      SUM(CASE WHEN banned_at IS NOT NULL AND banned_at > 0 THEN 1 ELSE 0 END) AS banned_count,
      SUM(CASE WHEN LOWER(email) LIKE '%.local' THEN 1 ELSE 0 END) AS demo_accounts
    FROM accounts`).get();
  const sessions = db.query<{ n: number }, [number]>(`
    SELECT COUNT(*) AS n FROM sessions se
    JOIN accounts a ON a.id = se.account_id
    WHERE se.expires_at > ? AND LOWER(a.email) NOT LIKE '%.local'`).get(Date.now());
  return {
    totalCustomers: row?.total_customers ?? 0,
    totalAdmins: row?.total_admins ?? 0,
    bannedCount: row?.banned_count ?? 0,
    demoAccounts: row?.demo_accounts ?? 0,
    activeSessions: sessions?.n ?? 0,
  };
}

/** Light account list for admin selects (perf 2026-12-27): the
 *  services page only needs id/email/name for the direct-create
 *  picker, not listAccountsWithStats' per-account aggregates. */
export function listAdminAccountOptions(
  opts: { limit?: number; query?: string } = {},
): Pick<AdminAccountRow, 'id' | 'email' | 'username' | 'full_name' | 'role'>[] {
  /* Round9 unbounded: every account was rendered as a <select>
     option on the admin services page, so page weight grew with
     total signups forever. Newest-first cap (direct-create targets
     recent customers) with the same folded search the customers
     page uses to reach older accounts. */
  const db = database();
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts.query?.trim()) {
    ensureSearchFoldFunction(db);
    const like = foldedLikeContains(opts.query);
    where.push(`(mica_fold(email) LIKE ? ESCAPE '\\'
      OR mica_fold(COALESCE(full_name, '')) LIKE ? ESCAPE '\\'
      OR mica_fold(COALESCE(username, '')) LIKE ? ESCAPE '\\'
      OR CAST(id AS TEXT) LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like);
  }
  params.push(clampLimit(opts.limit ?? 500, 500, 2000));
  return db.query<Pick<AdminAccountRow, 'id' | 'email' | 'username' | 'full_name' | 'role'>, Array<string | number>>(
    `SELECT id, email, COALESCE(username, '') AS username,
       COALESCE(full_name, '') AS full_name, role
     FROM accounts ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY id DESC LIMIT ?`,
  ).all(...params);
}

export function updateAccountSelfProfile(accountId: number, fullName: string) {
  if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('Tài khoản không hợp lệ.');
  const cleanName = cleanDisplayName(fullName);
  if (cleanName.length > 80) throw new Error('Tên hiển thị tối đa 80 ký tự.');
  const role = database().query<{ role: Role }, [number]>(
    'SELECT role FROM accounts WHERE id = ?').get(accountId)?.role;
  assertDisplayNameAllowed(cleanName, role);
  const changes = database().query('UPDATE accounts SET full_name = ? WHERE id = ?').run(cleanName, accountId).changes;
  if (changes < 1) throw new Error('Tài khoản không còn tồn tại.');
  return cleanName;
}

export async function adminUpdateCustomerAccount(
  targetAccountId: number,
  actorAccountId: number,
  input: { email?: string; fullName?: string; newPassword?: string; actorSessionToken?: string }
) {
  if (!Number.isSafeInteger(targetAccountId) || targetAccountId < 1 || !Number.isSafeInteger(actorAccountId) || actorAccountId < 1) {
    throw new Error('Tài khoản không hợp lệ.');
  }
  assertCanManageAccount(actorAccountId, targetAccountId);
  const preDb = database();
  const preTarget = preDb.query<{ email: string }, [number]>('SELECT email FROM accounts WHERE id = ?').get(targetAccountId);
  const preActor = preDb.query<{ email: string }, [number]>('SELECT email FROM accounts WHERE id = ?').get(actorAccountId);
  if (!preTarget || !preActor) throw new Error('Tài khoản không còn tồn tại.');
  const requestedEmail = normalizeEmail(input.email ?? '');
  const sensitiveChange = Boolean(input.newPassword) || (requestedEmail && requestedEmail !== normalizeEmail(preTarget.email));
  // Email/password changes are account-takeover primitives: staff with the
  // customers bit (3) may edit profiles, but only a full admin may change
  // an email or password through this form — including their own.
  // Hunt63: the self-target exemption let limited staff change their
  // own sign-in email/password with no current-password check, so a
  // hijacked staff session became permanent and bypassed the
  // no-self-serve-email-change rule. Staff use the account page
  // (current password required) for their own password.
  if (sensitiveChange && !isFullAdmin(actorAccountId)) {
    throw new Error('Chỉ quản trị tối cao được đổi email hoặc mật khẩu qua biểu mẫu này.');
  }
  if (targetAccountId !== actorAccountId && requestedEmail && requestedEmail === normalizeEmail(preActor.email)) {
    throw new Error('Không thể đổi email khách hàng thành email của chính nhân viên thao tác.');
  }
  const cleanName = cleanDisplayName(input.fullName ?? '');
  if (cleanName.length > 80) throw new Error('Tên hiển thị tối đa 80 ký tự.');
  const preTargetRole = preDb.query<{ role: Role }, [number]>(
    'SELECT role FROM accounts WHERE id = ?').get(targetAccountId)?.role;
  assertDisplayNameAllowed(cleanName, preTargetRole);

  const nextEmail = normalizeEmail(input.email ?? '');
  if (!validEmail(nextEmail)
    || (nextEmail !== normalizeEmail(preTarget.email) && !validMailboxEmail(nextEmail))) {
    throw new Error('Địa chỉ email không hợp lệ.');
  }

  const nextPassword = input.newPassword ?? '';
  if (nextPassword && !validNewPassword(nextPassword)) {
    throw new Error(`Mật khẩu mới phải dài từ ${MIN_PASSWORD_LENGTH} đến 128 ký tự.`);
  }
  const nextHash = nextPassword ? await hashPassword(nextPassword) : null;

  const db = database();
  const run = db.transaction(() => {
    assertCanManageAccount(actorAccountId, targetAccountId);
    const actor = db.query<{ role: Role }, [number]>('SELECT role FROM accounts WHERE id = ?').get(actorAccountId);
    if (actor?.role !== 'admin') throw new Error('Quyền quản trị đã thay đổi.');
    const target = db.query<{ id: number; email: string; full_name: string }, [number]>(
      "SELECT id, email, COALESCE(full_name, '') AS full_name FROM accounts WHERE id = ?"
    ).get(targetAccountId);
    if (!target) throw new Error('Tài khoản không còn tồn tại.');
    // Hunt63 + B2 (accounts review): re-check inside the transaction —
    // permissions may have been downgraded while the new password was
    // hashing, and the target email itself may have changed in that
    // window, turning a profile-only edit into an email change.
    // Recompute sensitivity from the fresh row, never the pre-hash one.
    const targetRole = db.query<{ role: Role }, [number]>(
      'SELECT role FROM accounts WHERE id = ?').get(targetAccountId)?.role;
    assertDisplayNameAllowed(cleanName, targetRole);
    const sensitiveChangeInTx = Boolean(nextHash) || normalizeEmail(target.email) !== nextEmail;
    if (normalizeEmail(target.email) !== nextEmail && !validMailboxEmail(nextEmail)) {
      throw new Error('Địa chỉ email không hợp lệ.');
    }
    if (sensitiveChangeInTx && !isFullAdmin(actorAccountId)) {
      throw new Error('Chỉ quản trị tối cao được đổi email hoặc mật khẩu qua biểu mẫu này.');
    }

    const conflict = db.query<{ id: number }, [string, number]>(
      'SELECT id FROM accounts WHERE LOWER(email) = ? AND id <> ?'
    ).get(nextEmail, targetAccountId);
    if (conflict) throw new Error('Email này đã được sử dụng bởi tài khoản khác.');

    if (nextHash) {
      db.query('UPDATE accounts SET email = ?, full_name = ?, password_hash = ?, password_set = 1, email_verified_at = CASE WHEN LOWER(email) = ? THEN email_verified_at ELSE NULL END, otp_enrolled_at = CASE WHEN LOWER(email) = ? THEN otp_enrolled_at ELSE NULL END WHERE id = ?')
        .run(nextEmail, cleanName, nextHash, nextEmail, nextEmail, targetAccountId);
    } else {
      db.query('UPDATE accounts SET email = ?, full_name = ?, email_verified_at = CASE WHEN LOWER(email) = ? THEN email_verified_at ELSE NULL END, otp_enrolled_at = CASE WHEN LOWER(email) = ? THEN otp_enrolled_at ELSE NULL END WHERE id = ?')
        .run(nextEmail, cleanName, nextEmail, nextEmail, targetAccountId);
    }

    let sessionsRevoked = 0;
    const emailChanged = normalizeEmail(target.email) !== nextEmail;
    if (nextHash || emailChanged) {
      const keep = targetAccountId === actorAccountId && input.actorSessionToken
        && /^[a-f0-9]{64}$/.test(input.actorSessionToken) ? tokenHash(input.actorSessionToken) : undefined;
      const nowMs = Date.now();
      const beforeSessions = db.query<{ n: number }, [number, number]>(
        'SELECT COUNT(*) AS n FROM sessions WHERE account_id = ? AND expires_at > ?').get(targetAccountId, nowMs)?.n ?? 0;
      revokeAuthArtifacts(db, targetAccountId, keep);
      const afterSessions = db.query<{ n: number }, [number, number]>(
        'SELECT COUNT(*) AS n FROM sessions WHERE account_id = ? AND expires_at > ?').get(targetAccountId, nowMs)?.n ?? 0;
      sessionsRevoked = Math.max(0, beforeSessions - afterSessions);
      if (keep && emailChanged) {
        // The kept session passed OTP against the OLD mailbox; the new
        // address is unverified, so admin access must re-enroll first.
        db.query('UPDATE sessions SET otp_verified_at = NULL WHERE token_hash = ?').run(keep);
      }
      if (emailChanged) {
        revokeShareArtifactsOnOwnerChange(db, targetAccountId, Date.now());
      }
    }

    return {
      prevEmail: target.email,
      email: nextEmail,
      prevName: target.full_name,
      fullName: cleanName,
      passwordChanged: Boolean(nextHash),
      sessionsRevoked,
    };
  });
  return run.immediate();
}

export function updateAccountRole(targetAccountId: number, role: Role, actorAccountId: number): boolean {
  if (!Number.isSafeInteger(targetAccountId) || targetAccountId < 1 || !Number.isSafeInteger(actorAccountId) || actorAccountId < 1) {
    throw new Error('Tài khoản không hợp lệ.');
  }
  if (!hasStaffPermission(actorAccountId, 7)) throw new Error('Không có quyền phân quyền nhân sự.');
  if (!isFullAdmin(actorAccountId)) throw new Error('Chỉ quản trị tối cao được thay đổi vai trò quản trị.');
  if (role !== 'customer' && role !== 'admin') throw new Error('Vai trò không hợp lệ.');
  if (targetAccountId === actorAccountId) {
    throw new Error('Không thể tự thay đổi vai trò của tài khoản đang đăng nhập.');
  }

  const db = database();
  const run = db.transaction(() => {
    if (!isFullAdmin(actorAccountId)) throw new Error('Quyền quản trị đã thay đổi.');

    const target = db.query<{ role: Role; email: string }, [number]>('SELECT role, email FROM accounts WHERE id = ?').get(targetAccountId);
    if (!target) return false;
    // Same-role is a no-op: admin->admin must not clear staff_role_id
    // and silently promote limited staff to full admin.
    if (target.role === role) return true;
    if (target.role === 'admin' && role === 'customer') {
      const adminCount = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM accounts WHERE role = 'admin'").get()?.count ?? 0;
      if (adminCount <= 1) throw new Error('Không thể hạ quyền quản trị viên cuối cùng.');
    }

    const changed = db.query('UPDATE accounts SET role = ?, staff_role_id = NULL, otp_enrolled_at = NULL WHERE id = ?').run(role, targetAccountId).changes > 0;
    if (changed) {
      revokeAuthArtifacts(db, targetAccountId);
      // Sec round3: customer-role flips (promotion to full admin /
      // demotion) were the one staff action with no audit row.
      // Same transaction, so the change can never commit unaudited.
      const actor = db.query<{ email: string }, [number]>(
        'SELECT email FROM accounts WHERE id = ?').get(actorAccountId);
      insertAdminAudit(db, actorAccountId, actor?.email ?? 'admin',
        role === 'admin' ? 'Nâng tài khoản lên quản trị' : 'Hạ tài khoản xuống khách hàng',
        String(targetAccountId),
        `target=${target.email}; role: ${target.role} -> ${role}; sessions_revoked=1`,
        Date.now());
    }
    return changed;
  });
  return run.immediate();
}

export function revokeAccountSessions(targetAccountId: number, actorAccountId: number): number {
  if (!Number.isSafeInteger(targetAccountId) || targetAccountId < 1 || !Number.isSafeInteger(actorAccountId) || actorAccountId < 1) {
    throw new Error('Tài khoản không hợp lệ.');
  }
  assertCanManageAccount(actorAccountId, targetAccountId);
  if (targetAccountId === actorAccountId) {
    throw new Error('Không thể thu hồi phiên của chính tài khoản đang thao tác.');
  }

  const db = database();
  const run = db.transaction(() => {
    assertCanManageAccount(actorAccountId, targetAccountId);
    const actor = db.query<{ role: Role; email: string }, [number]>('SELECT role, email FROM accounts WHERE id = ?').get(actorAccountId);
    if (actor?.role !== 'admin') throw new Error('Quyền quản trị đã thay đổi.');
    const target = db.query<{ id: number; email: string }, [number]>('SELECT id, email FROM accounts WHERE id = ?').get(targetAccountId);
    if (!target) throw new Error('Tài khoản không còn tồn tại.');
    // Hunt55: admin session-revoke is a compromise response — pending
    // reset links / OTP challenges must die with the sessions, or the
    // revoked party walks straight back in with one.
    const count = db.query<{ n: number }, [number]>(
      'SELECT COUNT(*) AS n FROM sessions WHERE account_id = ?').get(targetAccountId)?.n ?? 0;
    revokeAuthArtifacts(db, targetAccountId);
    // Sec round3: session revoke was unaudited (ban/unban/edit were
    // not) — a compromised staff session could kick a customer (or
    // cover a takeover) with no trail. Audit in the same tx, even
    // when zero live sessions existed (reset/OTP/wake still died).
    insertAdminAudit(db, actorAccountId, actor.email,
      'Thu hồi phiên đăng nhập khách hàng', String(targetAccountId),
      `target=${target.email}; sessions_revoked=${count}`, Date.now());
    return count;
  });
  return run.immediate();
}

export function getAccountBanStatus(identifier: string): { banned: boolean; bannedAt: number | null; reason: string } | null {
  const clean = identifier.trim();
  if (!clean) return null;
  const byEmail = clean.includes('@');
  const row = database()
    .query<{ banned_at: number | null; ban_reason: string }, [string]>(
      `SELECT banned_at, ban_reason FROM accounts WHERE ${byEmail ? 'LOWER(email) = ?' : "LOWER(username) = ? AND username <> ''"} ORDER BY id LIMIT 1`
    )
    .get(byEmail ? normalizeEmail(clean) : normalizeUsername(clean));
  if (!row) return null;
  // B6 (accounts review): one canonical rule everywhere — only
  // banned_at > 0 is a ban; NULL/0/negative legacy values are not.
  const banned = row.banned_at !== null && row.banned_at > 0;
  return {
    banned,
    bannedAt: banned ? row.banned_at : null,
    reason: banned ? row.ban_reason || '' : '',
  };
}

export function setAccountBanStatus(
  targetAccountId: number,
  actorAccountId: number,
  banned: boolean,
  reason = '',
): { email: string; banned: boolean; reason: string; revokedSessions: number } {
  if (!Number.isSafeInteger(targetAccountId) || targetAccountId < 1 || !Number.isSafeInteger(actorAccountId) || actorAccountId < 1) {
    throw new Error('Tài khoản không hợp lệ.');
  }
  if (banned && targetAccountId === actorAccountId) {
    throw new Error('Không thể khóa chính tài khoản đang thao tác.');
  }
  assertCanManageAccount(actorAccountId, targetAccountId);

  const cleanReason = banned ? reason.trim().slice(0, 300) : '';
  const db = database();
  const run = db.transaction(() => {
    assertCanManageAccount(actorAccountId, targetAccountId);
    const actor = db.query<{ role: Role }, [number]>('SELECT role FROM accounts WHERE id = ?').get(actorAccountId);
    if (actor?.role !== 'admin') throw new Error('Quyền quản trị đã thay đổi.');
    const target = db.query<{ id: number; email: string }, [number]>('SELECT id, email FROM accounts WHERE id = ?').get(targetAccountId);
    if (!target) throw new Error('Tài khoản không còn tồn tại.');

    if (banned) {
      db.query('UPDATE accounts SET banned_at = ?, ban_reason = ? WHERE id = ?').run(Date.now(), cleanReason, targetAccountId);
      const revokedSessions = db.query<{ n: number }, [number]>(
        'SELECT COUNT(*) AS n FROM sessions WHERE account_id = ?').get(targetAccountId)?.n ?? 0;
      revokeAuthArtifacts(db, targetAccountId);
      return { email: target.email, banned: true, reason: cleanReason, revokedSessions };
    }

    db.query("UPDATE accounts SET banned_at = NULL, ban_reason = '' WHERE id = ?").run(targetAccountId);
    return { email: target.email, banned: false, reason: '', revokedSessions: 0 };
  });
  return run.immediate();
}

export const STAFF_PERMISSION_DEFS = [
  { bit: 0, key: 'products', label: 'Quản lý gói & Tồn kho' },
  { bit: 1, key: 'billing', label: 'Đơn hàng & Đối soát hóa đơn' },
  { bit: 2, key: 'services', label: 'Cấp phát dịch vụ & Hạ tầng' },
  { bit: 3, key: 'abuse', label: 'Vi phạm & Khách hàng' },
  { bit: 4, key: 'tickets', label: 'Ticket hỗ trợ' },
  { bit: 5, key: 'coupons', label: 'Mã giảm giá & Báo cáo KPI' },
  { bit: 6, key: 'settings', label: 'Cài đặt thanh toán & Nhật ký' },
  { bit: 7, key: 'staff', label: 'Nhân sự & Phân quyền' },
] as const;

export interface StaffRoleRow {
  id: string;
  name: string;
  description: string;
  permissions_mask: string;
  member_count: number;
  created_at: number;
  updated_at: number;
}

export interface StaffMemberRow {
  id: number;
  email: string;
  full_name: string;
  role: Role;
  staff_role_id: string | null;
  staff_role_name: string | null;
  permissions_mask: string | null;
  created_at: number;
  email_verified_at: number | null;
  otp_enrolled_at: number | null;
}

export function listStaffRoles(): StaffRoleRow[] {
  return database().query<StaffRoleRow, []>(`
    SELECT r.*, COUNT(a.id) AS member_count
    FROM staff_roles r
    LEFT JOIN accounts a ON a.staff_role_id = r.id AND a.role = 'admin'
    GROUP BY r.id
    ORDER BY r.created_at ASC
  `).all();
}

/* Round6: only bits 0-7 exist. A planted/legacy mask ('-1', 2^30)
   previously granted every current AND future bit through
   hasStaffPermission (which accepted bits up to 30); clamp every
   mask read to the defined bits so unknown bits never grant. */
const STAFF_MASK_ALL = 0xffn;
function clampStaffMask(raw: string | null | undefined): bigint {
  if (!raw) return 0n;
  try { return BigInt(raw) & STAFF_MASK_ALL; } catch { return 0n; }
}

export function staffPermissionMask(accountId: number): bigint | null {
  const row = database().query<{ role: Role; staff_role_id: string | null; permissions_mask: string | null; banned_at: number | null }, [number]>(`
    SELECT a.role, a.staff_role_id, r.permissions_mask, a.banned_at
    FROM accounts a LEFT JOIN staff_roles r ON r.id = a.staff_role_id
    WHERE a.id = ?
  `).get(accountId);
  // B5 (accounts review): a banned account holds no staff power at
  // this layer either, not only at session lookup. 0n (not null) so
  // a banned full admin is never read as unrestricted.
  if (!row || row.role !== 'admin' || (row.banned_at !== null && row.banned_at > 0)) return 0n;
  // Only NULL is full admin; ''/dangling legacy values fail closed.
  if (row.staff_role_id === null) return null;
  return clampStaffMask(row.permissions_mask);
}

/* Round6: target-side privilege is structural, ban or not. The
   ban-aware readers above report a banned full admin as mask 0 /
   not-full, so limited bit-7 staff could demote/revoke a banned
   full admin (or narrow a banned broader colleague) and the change
   took effect on unban. Actor-side checks stay ban-aware; who the
   TARGET is must not depend on their ban state. */
function isFullAdminStructural(accountId: number): boolean {
  const row = database().query<{ role: Role; staff_role_id: string | null }, [number]>(
    'SELECT role, staff_role_id FROM accounts WHERE id = ?',
  ).get(accountId);
  return row?.role === 'admin' && row.staff_role_id === null;
}

function staffStructuralMask(accountId: number): bigint | null {
  const row = database().query<{ role: Role; staff_role_id: string | null; permissions_mask: string | null }, [number]>(`
    SELECT a.role, a.staff_role_id, r.permissions_mask
    FROM accounts a LEFT JOIN staff_roles r ON r.id = a.staff_role_id
    WHERE a.id = ?
  `).get(accountId);
  if (!row || row.role !== 'admin') return 0n;
  if (row.staff_role_id === null) return null;
  return clampStaffMask(row.permissions_mask);
}

function accountIsBanned(accountId: number): boolean {
  const row = database().query<{ banned_at: number | null }, [number]>(
    'SELECT banned_at FROM accounts WHERE id = ?',
  ).get(accountId);
  return row != null && row.banned_at !== null && row.banned_at > 0;
}

/** Privilege-escalation guard: a non-full-admin staff actor may only grant,
 *  modify, or revoke permission masks that are a subset of their own mask.
 *  Full admins (mask === null) are unrestricted. */
function assertMaskWithinActor(actorAccountId: number, mask: bigint, message = 'Không thể cấp quyền mà chính bạn không có.') {
  const actorMask = staffPermissionMask(actorAccountId);
  if (actorMask === null) return;
  if ((mask & ~actorMask) !== 0n) throw new Error(message);
}

function staffRoleMask(roleId: string): bigint | null {
  const row = database().query<{ permissions_mask: string }, [string]>(
    'SELECT permissions_mask FROM staff_roles WHERE id = ?').get(roleId);
  if (!row) return null;
  return clampStaffMask(row.permissions_mask);
}

export function saveStaffRole(input: { id?: string; name: string; description?: string; bits: number[]; actorAccountId: number }): StaffRoleRow {
  // Sec-auth round2: guards re-run inside the write transaction —
  // checking only beforehand let a concurrent mask widening / actor
  // demotion between check and write slip a broader role through
  // (siblings adminUpdate/updateAccountRole already re-check in-tx).
  const assertSaveAllowed = () => {
    if (!hasStaffPermission(input.actorAccountId, 7)) throw new Error('Không có quyền quản lý nhân sự.');
    const actorMask = staffPermissionMask(input.actorAccountId);
    if (actorMask !== null) {
      const actorRow = database().query<{ staff_role_id: string | null }, [number]>(
        'SELECT staff_role_id FROM accounts WHERE id = ?').get(input.actorAccountId);
      if (input.id && actorRow?.staff_role_id && actorRow.staff_role_id === input.id.trim()) {
        throw new Error('Không thể tự sửa nhóm quyền của chính mình.');
      }
      for (const bit of input.bits) {
        if (Number.isInteger(bit) && bit >= 0 && bit <= 7 && (actorMask & (1n << BigInt(bit))) === 0n) {
          throw new Error('Không thể cấp quyền mà chính bạn không có.');
        }
      }
      if (input.id?.trim()) {
        const existingMask = staffRoleMask(input.id.trim());
        if (existingMask !== null) {
          assertMaskWithinActor(input.actorAccountId, existingMask,
            'Không thể sửa nhóm quyền có quyền rộng hơn quyền của chính bạn.');
        }
      }
    }
  };
  assertSaveAllowed();
  // Round6: the role id was unbounded free text (5k chars, newlines,
  // markup) stored verbatim and echoed into admin forms/audit. Ids are
  // machine keys: same shape the generator mints (role-<8 hex>).
  const requestedId = (input.id ?? '').trim();
  if (requestedId && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(requestedId)) {
    throw new Error('Mã nhóm quyền không hợp lệ.');
  }
  const stripControls = (value: string) => value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  const name = stripControls(input.name);
  const description = stripControls(input.description ?? '').slice(0, 240);
  if (name.length < 2 || name.length > 60) throw new Error('Tên vai trò cần từ 2 đến 60 ký tự.');

  // B12: only defined bits 0-7; storing unknown bits would silently
  // grant future features to old roles.
  let mask = 0n;
  for (const bit of input.bits) {
    if (!Number.isInteger(bit) || bit < 0 || bit > 7) {
      throw new Error('Bit quyền không hợp lệ.');
    }
    mask |= (1n << BigInt(bit));
  }
  const now = Date.now();
  const db = database();
  const cleanId = requestedId || `role-${crypto.randomUUID().slice(0, 8)}`;
  const run = db.transaction(() => {
    assertSaveAllowed();
    const dup = db.query<{ id: string }, [string, string]>(
      'SELECT id FROM staff_roles WHERE LOWER(name) = LOWER(?) AND id <> ?').get(name, cleanId);
    if (dup) throw new Error('Tên nhóm quyền đã tồn tại.');
    try {
      db.query(`
        INSERT INTO staff_roles (id, name, description, permissions_mask, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, permissions_mask = excluded.permissions_mask, updated_at = excluded.updated_at
      `).run(cleanId, name, description, mask.toString(), now, now);
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed: staff_roles\.name/i.test(error.message)) {
        throw new Error('Tên nhóm quyền đã tồn tại.');
      }
      throw error;
    }
  });
  run.immediate();

  return listStaffRoles().find((r) => r.id === cleanId)!;
}

export function deleteStaffRole(roleId: string, actorAccountId: number) {
  const id = roleId.trim();
  if (!id) throw new Error('Thiếu mã vai trò.');
  const db = database();
  const run = db.transaction(() => {
    if (!hasStaffPermission(actorAccountId, 7)) {
      throw new Error('Không có quyền quản lý nhân sự.');
    }
    const mask = staffRoleMask(id);
    if (mask !== null) {
      assertMaskWithinActor(actorAccountId, mask,
        'Không thể xóa nhóm quyền có quyền rộng hơn quyền của chính bạn.');
    }
    const members = db.query<{ count: number }, [string]>('SELECT COUNT(*) AS count FROM accounts WHERE staff_role_id = ?').get(id)?.count ?? 0;
    if (members > 0) {
      throw new Error('Không thể xóa nhóm quyền đang có thành viên. Hãy chuyển hoặc thu hồi quyền thành viên trước.');
    }
    db.query('DELETE FROM staff_roles WHERE id = ?').run(id);
  });
  run.immediate();
}

export function listStaffMembers(): StaffMemberRow[] {
  return database().query<StaffMemberRow, []>(`
    SELECT a.id, a.email, a.full_name, a.role, a.staff_role_id, r.name AS staff_role_name, r.permissions_mask, a.created_at, a.email_verified_at, a.otp_enrolled_at
    FROM accounts a
    LEFT JOIN staff_roles r ON r.id = a.staff_role_id
    WHERE a.role = 'admin'
    ORDER BY CASE WHEN a.staff_role_id IS NULL THEN 0 ELSE 1 END, a.id ASC
  `).all();
}

export function assignStaffMember(input: { email: string; staffRoleId: string | null; actorAccountId: number }): { email: string; roleName: string } {
  if (!hasStaffPermission(input.actorAccountId, 7)) throw new Error('Không có quyền quản lý nhân sự.');
  const email = normalizeEmail(input.email);
  if (!validEmail(email)) throw new Error('Email nhân sự không hợp lệ.');
  const db = database();
  const target = db.query<{ id: number; email: string }, [string]>('SELECT id, email FROM accounts WHERE LOWER(email) = ? ORDER BY id LIMIT 1').get(email);
  if (!target) throw new Error('Không tìm thấy tài khoản với email này.');
  if (target.id === input.actorAccountId && input.staffRoleId) {
    throw new Error('Không thể tự hạ quyền của chính mình.');
  }
  let roleName = 'Quản trị tối cao (Full)';
  const cleanRoleId = (input.staffRoleId ?? '').trim() || null;
  /* A staff manager must not hand out (or strip) permissions broader than
     their own: assigning an existing all-permissions role to a second
     account they control was a full-admin escalation, and reassigning a
     broader-permission colleague is a demotion attack.
     Sec-auth round2: re-run inside the write transaction — a target
     promoted to full admin (or a role mask widened, or the actor
     demoted) between the pre-check and the UPDATE previously let
     limited bit-7 staff demote that full admin / grant the widened
     mask. */
  const assertAssignAllowed = () => {
    if (!hasStaffPermission(input.actorAccountId, 7)) throw new Error('Không có quyền quản lý nhân sự.');
    if (target.id === input.actorAccountId && input.staffRoleId) {
      throw new Error('Không thể tự hạ quyền của chính mình.');
    }
    if ((!cleanRoleId || isFullAdminStructural(target.id)) && !isFullAdmin(input.actorAccountId)) {
      throw new Error('Chỉ quản trị tối cao được bổ nhiệm hoặc thay đổi quản trị tối cao.');
    }
    // Round6: limited staff must not promote/reassign a banned account
    // (power would silently go live on unban, which for admins is a
    // full-admin action that may not notice the new role).
    if (accountIsBanned(target.id) && !isFullAdmin(input.actorAccountId)) {
      throw new Error('Không thể thay đổi nhân sự của tài khoản đang bị khóa.');
    }
    const targetMask = staffStructuralMask(target.id);
    if (targetMask === null && !isFullAdmin(input.actorAccountId)) {
      throw new Error('Chỉ quản trị tối cao được bổ nhiệm hoặc thay đổi quản trị tối cao.');
    }
    if (targetMask !== null && targetMask !== 0n) {
      assertMaskWithinActor(input.actorAccountId, targetMask,
        'Không thể thay đổi nhân sự có quyền rộng hơn quyền của chính bạn.');
    }
    if (cleanRoleId) {
      const roleRow = db.query<{ name: string; permissions_mask: string }, [string]>(
        'SELECT name, permissions_mask FROM staff_roles WHERE id = ?').get(cleanRoleId);
      if (!roleRow) throw new Error('Vai trò không tồn tại.');
      assertMaskWithinActor(input.actorAccountId, clampStaffMask(roleRow.permissions_mask));
      roleName = roleRow.name;
    }
  };
  assertAssignAllowed();
  const run = db.transaction(() => {
    assertAssignAllowed();
    db.query("UPDATE accounts SET role = 'admin', staff_role_id = ?, otp_enrolled_at = CASE WHEN role = 'admin' THEN otp_enrolled_at ELSE NULL END WHERE id = ?").run(cleanRoleId, target.id);
    // M9: a pre-existing (or hijacked) customer session must not silently
    // gain staff powers — force re-login after promotion/role change.
    if (target.id !== input.actorAccountId) revokeAuthArtifacts(db, target.id);
  });
  run.immediate();
  return { email: target.email, roleName };
}

export function revokeStaffMember(input: { targetAccountId: number; actorAccountId: number }): { email: string } {
  const db = database();
  // Sec-auth round2: same in-transaction re-check as assign — a
  // target promoted to full admin between pre-check and UPDATE must
  // not be revocable by limited bit-7 staff.
  const assertRevokeAllowed = () => {
    if (!hasStaffPermission(input.actorAccountId, 7)) throw new Error('Không có quyền quản lý nhân sự.');
    if (isFullAdminStructural(input.targetAccountId) && !isFullAdmin(input.actorAccountId)) {
      throw new Error('Không được thu hồi quyền quản trị tối cao.');
    }
    if (input.targetAccountId === input.actorAccountId) throw new Error('Không thể tự thu hồi quyền của chính mình.');
    const fresh = db.query<{ id: number; role: Role }, [number]>('SELECT id, role FROM accounts WHERE id = ?').get(input.targetAccountId);
    if (!fresh || fresh.role !== 'admin') throw new Error('Nhân sự không tồn tại.');
    const targetMask = staffStructuralMask(fresh.id);
    if (targetMask !== null) {
      assertMaskWithinActor(input.actorAccountId, targetMask,
        'Không thể thu hồi quyền của nhân sự có quyền rộng hơn quyền của chính bạn.');
    }
  };
  assertRevokeAllowed();
  const target = db.query<{ id: number; email: string; role: Role }, [number]>('SELECT id, email, role FROM accounts WHERE id = ?').get(input.targetAccountId);
  if (!target || target.role !== 'admin') throw new Error('Nhân sự không tồn tại.');
  const run = db.transaction(() => {
    assertRevokeAllowed();
    db.query("UPDATE accounts SET role = 'customer', staff_role_id = NULL, otp_enrolled_at = NULL WHERE id = ?").run(target.id);
    revokeAuthArtifacts(db, target.id);
  });
  run.immediate();
  return { email: target.email };
}

export function isFullAdmin(accountId: number): boolean {
  const row = database().query<{ role: Role; staff_role_id: string | null; banned_at: number | null }, [number]>(
    'SELECT role, staff_role_id, banned_at FROM accounts WHERE id = ?'
  ).get(accountId);
  return row?.role === 'admin' && row.staff_role_id === null
    && !(row.banned_at !== null && row.banned_at > 0);
}

function assertCanManageAccount(actorId: number, targetId: number) {
  if (!hasStaffPermission(actorId, 3)) throw new Error('Không có quyền quản lý khách hàng.');
  const target = database().query<{ role: Role }, [number]>('SELECT role FROM accounts WHERE id = ?').get(targetId);
  if (target?.role === 'admin' && !isFullAdmin(actorId)) {
    throw new Error('Chỉ quản trị tối cao được thay đổi tài khoản quản trị.');
  }
}

export function hasStaffPermission(accountId: number, bit: number): boolean {
  if (!Number.isInteger(bit) || bit < 0 || bit > 7) return false;
  const row = database().query<{ role: Role; staff_role_id: string | null; permissions_mask: string | null; banned_at: number | null }, [number]>(`
    SELECT a.role, a.staff_role_id, r.permissions_mask, a.banned_at
    FROM accounts a
    LEFT JOIN staff_roles r ON r.id = a.staff_role_id
    WHERE a.id = ?
  `).get(accountId);
  if (!row || row.role !== 'admin' || (row.banned_at !== null && row.banned_at > 0)) return false;
  if (row.staff_role_id === null) return true;
  return (clampStaffMask(row.permissions_mask) & (1n << BigInt(bit))) !== 0n;
}

export interface SecuritySettingsRow {
  require_customer_login_otp: number;
  otp_ttl_minutes: number;
  login_banner_enabled: number;
  login_banner_text: string;
  updated_at: number;
}

export function getSecuritySettings(): SecuritySettingsRow {
  return (
    database()
      .query<SecuritySettingsRow, []>(
        'SELECT require_customer_login_otp, otp_ttl_minutes, login_banner_enabled, login_banner_text, updated_at FROM security_settings WHERE id = 1'
      )
      .get() ?? {
      require_customer_login_otp: 0,
      otp_ttl_minutes: 10,
      login_banner_enabled: 0,
      login_banner_text: '',
      updated_at: 0,
    }
  );
}

/** Hunt64: the login banner is unauthenticated-facing text a settings
 *  staff member can set. Strip bidi/zero-width/control characters (visual
 *  spoofing on the sign-in page) and cap at 280 graphemes so the cut
 *  never splits a surrogate pair or combining sequence. Rendered escaped
 *  by Astro, so markup stays inert text. */
export function cleanLoginBannerText(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(cleaned)];
  return graphemes.slice(0, 280).map((part) => part.segment).join('').trim();
}

export function updateSecuritySettings(input: {
  actorAccountId: number;
  requireCustomerLoginOtp: boolean;
  otpTtlMinutes: number;
  loginBannerEnabled: boolean;
  loginBannerText: string;
  /** Raw session token of the admin flipping the switch. Kept alive on
   *  OTP enable so a broken mailbox cannot lock the only admin out of
   *  the settings page that turns OTP back off. */
  keepSessionToken?: string;
  /** Round7 stale-form guard: updated_at the form was rendered with.
   *  A mismatch means another admin saved in between — refuse rather
   *  than silently reverting their OTP/banner change. */
  expectedUpdatedAt?: number;
}) {
  const ttl = Math.max(3, Math.min(60, Math.round(Number(input.otpTtlMinutes) || 10)));
  const banner = cleanLoginBannerText(input.loginBannerText);
  const now = Date.now();
  const db = database();
  const run = db.transaction(() => {
    const current = getSecuritySettings();
    if (input.expectedUpdatedAt !== undefined
      && input.expectedUpdatedAt !== current.updated_at) {
      throw new Error('security settings changed');
    }
    const before = current.require_customer_login_otp === 1;
    // Toggling customer OTP can sign out every session (or drop the
    // second factor): full admin only. Banner/TTL stay bit 6.
    if (before !== input.requireCustomerLoginOtp) {
      if (!isFullAdmin(input.actorAccountId)) {
        throw new Error('Chỉ quản trị tối cao được bật/tắt OTP đăng nhập khách hàng.');
      }
    } else if (!hasStaffPermission(input.actorAccountId, 6)) {
      throw new Error('Không có quyền cài đặt bảo mật.');
    }
    db.query(
      `INSERT INTO security_settings (id, require_customer_login_otp, otp_ttl_minutes, login_banner_enabled, login_banner_text, updated_at)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET require_customer_login_otp = excluded.require_customer_login_otp,
         otp_ttl_minutes = excluded.otp_ttl_minutes, login_banner_enabled = excluded.login_banner_enabled,
         login_banner_text = excluded.login_banner_text, updated_at = excluded.updated_at`
    ).run(input.requireCustomerLoginOtp ? 1 : 0, ttl, input.loginBannerEnabled ? 1 : 0, banner,
      Math.max(now, current.updated_at + 1));
    if (!before && input.requireCustomerLoginOtp) {
      // Hunt55: sessions minted before OTP existed would otherwise keep
      // bypassing it for up to 7 days. Enabling OTP signs out every
      // session except the acting admin's (escape hatch above) and
      // drops pending challenges so the next sign-in starts clean.
      const keep = input.keepSessionToken && /^[a-f0-9]{64}$/.test(input.keepSessionToken)
        ? tokenHash(input.keepSessionToken) : '';
      db.query('DELETE FROM sessions WHERE token_hash <> ?').run(keep);
      db.query('DELETE FROM login_otp_challenges').run();
      // A password verify that finished before the switch flipped
      // must not mint a non-OTP session after it: bump every epoch
      // (in-flight expectedEpoch mints refuse) and re-stamp the kept
      // admin session so the escape hatch stays signed in.
      db.query('UPDATE accounts SET credential_epoch = COALESCE(credential_epoch, 0) + 1').run();
      db.query(`UPDATE sessions SET credential_epoch =
        (SELECT COALESCE(credential_epoch, 0) FROM accounts WHERE accounts.id = sessions.account_id)
        WHERE token_hash = ?`).run(keep);
    } else if (before && !input.requireCustomerLoginOtp) {
      // A code issued under OTP must not mint a session after OTP is off.
      db.query('DELETE FROM login_otp_challenges').run();
    }
  });
  run.immediate();
}

/**
 * B4: OTP codes have only 900k possibilities, so a bare SHA-256 in a
 * leaked DB is brute-forced instantly. HMAC with a server-side key
 * (config/session secret from env; DB fallback otherwise) makes the
 * DB alone useless for guessing. Pending challenges from before
 * this change simply expire.
 *
 * Round11: the DB fallback key itself was bare hex in shop_settings,
 * next to the challenges it protects — a settings dump handed back
 * the HMAC key. It is now stored {secret: enc:v1:…} via secret-box
 * like the VNC/guest-link HMAC secrets; a legacy bare-hex row is
 * migrated in place preserving the value, so live challenges still
 * verify. The rotation sweep knows the same shape.
 */
const OTP_HMAC_KEY_SETTING = 'internal_otp_hmac_key';

function readStoredOtpHmacKey(db: ReturnType<typeof database>): { hex: string; raw: string } {
  const raw = db.query<{ value: string }, []>(
    `SELECT value FROM shop_settings WHERE key = '${OTP_HMAC_KEY_SETTING}'`).get()?.value ?? '';
  if (/^[a-f0-9]{64}$/i.test(raw.trim())) return { hex: raw.trim(), raw }; // legacy plaintext
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const { value } = decryptSettingSecrets(OTP_HMAC_KEY_SETTING, parsed, ['secret']);
    const secret = typeof value.secret === 'string' ? value.secret : '';
    return { hex: /^[a-f0-9]{64}$/i.test(secret) ? secret : '', raw };
  } catch {
    return { hex: '', raw }; // corrupt/undecryptable: caller regenerates
  }
}

function writeStoredOtpHmacKey(
  db: ReturnType<typeof database>, hex: string, expectedRaw?: string,
): void {
  const stored = JSON.stringify(
    encryptSettingSecrets(OTP_HMAC_KEY_SETTING, { secret: hex }, ['secret']));
  if (expectedRaw === undefined) {
    db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO NOTHING`).run(OTP_HMAC_KEY_SETTING, stored, Date.now());
  } else {
    // CAS on the exact row read: a concurrent process that already
    // migrated/regenerated wins, never overwritten by a stale write.
    db.query('UPDATE shop_settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
      .run(stored, Date.now(), OTP_HMAC_KEY_SETTING, expectedRaw);
  }
}

function otpHmacKey(): Buffer {
  const envSecret = (process.env.MICAHOST_CONFIG_ENCRYPTION_KEY ?? '').trim()
    || (process.env.MICAHOST_SESSION_SECRET ?? '').trim();
  const db = database();
  if (envSecret.length >= 32) {
    // Production path derives from env and never reads the DB row,
    // but a plaintext row left from a dev era must not linger at
    // rest. Best-effort scrub preserving the value; a malformed
    // config key makes secret-box refuse, and OTP must still work.
    try {
      const { hex, raw } = readStoredOtpHmacKey(db);
      if (hex && !raw.includes('enc:v1:')) writeStoredOtpHmacKey(db, hex, raw);
    } catch { /* keep serving from the env-derived key */ }
    return createHash('sha256').update(`micahost-otp:${envSecret}`).digest();
  }
  const existing = readStoredOtpHmacKey(db);
  if (existing.hex) {
    if (!existing.raw.includes('enc:v1:')) {
      try { writeStoredOtpHmacKey(db, existing.hex, existing.raw); }
      catch { /* keep serving the legacy value */ }
    }
    return Buffer.from(existing.hex, 'hex');
  }
  // Missing/corrupt/undecryptable: mint a fresh key (pending
  // challenges die and are re-requested, like VNC/guest secrets).
  // INSERT-or-CAS + re-read so concurrent processes converge on one
  // stored key instead of issuing challenges under different keys.
  const generated = randomBytes(32).toString('hex');
  if (existing.raw) writeStoredOtpHmacKey(db, generated, existing.raw);
  else writeStoredOtpHmacKey(db, generated);
  const stored = readStoredOtpHmacKey(db);
  return Buffer.from(stored.hex || generated, 'hex');
}
function otpCodeHash(challengeId: string, code: string): string {
  return createHmac('sha256', otpHmacKey()).update(`${challengeId}:${code}`).digest('hex');
}
function safeOtpNextPath(nextPath: string): string {
  const clean = nextPath.trim().slice(0, 200);
  return clean.startsWith('/') && !clean.startsWith('//') && !clean.includes('\\') ? clean : '';
}

/* Cumulative OTP budget: the per-challenge cap (5) alone let a
   password-knowing attacker mint a fresh challenge and keep guessing
   (5 guesses per login, login rate limit ~12/15min => ~240/hour
   against a 900k space, forever). Failed verifications are therefore
   also budgeted per account across challenges: at most
   LOGIN_OTP_MAX_FAILED_PER_HOUR wrong codes in any rolling hour,
   after which no new challenge is issued (and a live one is burned)
   until the oldest failures age out. 20/hour is far above legitimate
   typos/resends, and a successful verify clears the budget. Blocked
   creates record no new failures, so the lockout always drains. */
export const LOGIN_OTP_MAX_FAILED_PER_HOUR = 20;
export const LOGIN_OTP_RATE_LIMITED = 'otp-rate-limited';

function recentFailureCount(db: ReturnType<typeof database>, accountId: number, now: number): number {
  db.query('DELETE FROM login_otp_failures WHERE account_id = ? AND failed_at <= ?')
    .run(accountId, now - LOGIN_OTP_FAILURE_WINDOW_MS);
  return db.query<{ n: number }, [number, number]>(
    'SELECT COUNT(*) AS n FROM login_otp_failures WHERE account_id = ? AND failed_at > ?',
  ).get(accountId, now - LOGIN_OTP_FAILURE_WINDOW_MS)?.n ?? 0;
}

export function createLoginOtpChallenge(accountId: number, nextPath = '', expectedEpoch?: number, authBinding?: string) {
  const db = database();
  const settings = getSecuritySettings();
  const now = Date.now();
  const expiresAt = now + settings.otp_ttl_minutes * 60_000;
  const challengeId = randomBytes(24).toString('hex');
  const code = String(randomInt(100_000, 1_000_000));
  const codeHash = otpCodeHash(challengeId, code);
  // Epoch check + insert in one immediate transaction: a credential
  // mutation between authenticate() and here already revoked pending
  // challenges, and this stale proof must not mint a new one after
  // it. OAuth (fresh mailbox proof) omits expectedEpoch and stamps
  // the current epoch instead.
  const run = db.transaction(() => {
    const acc = db.query<{ banned_at: number | null; credential_epoch: number }, [number]>(
      'SELECT banned_at, COALESCE(credential_epoch, 0) AS credential_epoch FROM accounts WHERE id = ?',
    ).get(accountId);
    if (!acc || (acc.banned_at !== null && acc.banned_at > 0)) throw new Error('account unavailable');
    if (expectedEpoch !== undefined && expectedEpoch !== acc.credential_epoch) {
      throw new CredentialEpochMismatchError();
    }
    // Round7: a stale authenticate must not issue a fresh challenge
    // after the password changed (the change deleted old challenges;
    // this would mint a new one under the old proof).
    assertAuthBinding(db, accountId, authBinding);
    if (recentFailureCount(db, accountId, now) >= LOGIN_OTP_MAX_FAILED_PER_HOUR) {
      throw new Error(LOGIN_OTP_RATE_LIMITED);
    }
    db.query('DELETE FROM login_otp_challenges WHERE expires_at <= ? OR account_id = ?').run(now, accountId);
    db.query(
      'INSERT INTO login_otp_challenges (challenge_id, account_id, code_hash, next_path, expires_at, attempts, created_at, credential_epoch) VALUES (?, ?, ?, ?, ?, 0, ?, ?)'
    ).run(challengeId, accountId, codeHash, safeOtpNextPath(nextPath), expiresAt, now, acc.credential_epoch);
  });
  run.immediate();
  return { challengeId, code, ttlMinutes: settings.otp_ttl_minutes };
}

export function verifyLoginOtpChallenge(challengeId: string, code: string, expectedAccountId?: number): { accountId: number; role: Role; nextPath: string; credentialEpoch: number; authBinding: string } | null {
  if (!/^[a-f0-9]{48}$/.test(challengeId) || !/^\d{6}$/.test(code.trim())) return null;
  const db = database();
  const now = Date.now();
  // Immediate transaction: attempts/claim stay atomic even with
  // several web processes sharing the SQLite file.
  const run = db.transaction((): { accountId: number; role: Role; nextPath: string; credentialEpoch: number; authBinding: string } | null => {
    const row = db
      .query<{ challenge_id: string; account_id: number; code_hash: string; next_path: string; expires_at: number; attempts: number; credential_epoch: number }, [string]>(
        'SELECT challenge_id, account_id, code_hash, next_path, expires_at, attempts, COALESCE(credential_epoch, 0) AS credential_epoch FROM login_otp_challenges WHERE challenge_id = ?'
      )
      .get(challengeId);
    if (row && expectedAccountId !== undefined && row.account_id !== expectedAccountId) return null;
    if (!row || row.expires_at <= now || row.attempts >= 5) {
      if (row) db.query('DELETE FROM login_otp_challenges WHERE challenge_id = ?').run(challengeId);
      return null;
    }
    if (recentFailureCount(db, row.account_id, now) >= LOGIN_OTP_MAX_FAILED_PER_HOUR) {
      db.query('DELETE FROM login_otp_challenges WHERE challenge_id = ?').run(challengeId);
      return null;
    }
    const expected = Buffer.from(row.code_hash, 'hex');
    const actual = Buffer.from(otpCodeHash(challengeId, code.trim()), 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      db.query('UPDATE login_otp_challenges SET attempts = attempts + 1 WHERE challenge_id = ?').run(challengeId);
      db.query('INSERT INTO login_otp_failures (account_id, failed_at) VALUES (?, ?)').run(row.account_id, now);
      if (recentFailureCount(db, row.account_id, now) >= LOGIN_OTP_MAX_FAILED_PER_HOUR) {
        db.query('DELETE FROM login_otp_challenges WHERE challenge_id = ?').run(challengeId);
      }
      return null;
    }
    const acc = db
      .query<{ id: number; email: string; role: Role; banned_at: number | null; password_hash: string; credential_epoch: number }, [number]>(
        'SELECT id, email, role, banned_at, password_hash, COALESCE(credential_epoch, 0) AS credential_epoch FROM accounts WHERE id = ?'
      )
      .get(row.account_id);
    db.query('DELETE FROM login_otp_challenges WHERE challenge_id = ?').run(challengeId);
    if (!acc || (acc.banned_at !== null && acc.banned_at > 0)) return null;
    // Challenge minted before a credential mutation: its epoch is
    // stale even if the row somehow survived the revoke. The caller
    // passes credentialEpoch on to startSession as expectedEpoch, so
    // a mutation between verify and mint is refused there too.
    if (row.credential_epoch !== acc.credential_epoch) return null;
    // Entering the emailed code proves mailbox ownership (comp22).
    // Round12: for admin/staff it is also the enrollment proof, kept
    // in its own column so OAuth/reset mailbox proof cannot fake it.
    db.query(`UPDATE accounts SET email_verified_at = COALESCE(email_verified_at, ?),
      otp_enrolled_at = CASE WHEN role = 'admin' THEN COALESCE(otp_enrolled_at, ?) ELSE otp_enrolled_at END
      WHERE id = ?`).run(now, now, acc.id);
    // Legitimate success resets the cumulative failure budget.
    db.query('DELETE FROM login_otp_failures WHERE account_id = ?').run(acc.id);
    return {
      accountId: acc.id, role: acc.role, nextPath: safeOtpNextPath(row.next_path),
      credentialEpoch: acc.credential_epoch, authBinding: authBindingFor(acc),
    };
  });
  return run.immediate();
}

/**
 * Launch blocker (2026-12-28): mandatory emailed-OTP for admin/staff.
 *
 * "Staff" in this codebase is exactly role='admin' — full admin when
 * staff_role_id IS NULL, limited staff with a permission mask otherwise.
 * Every such account must pass the emailed 6-digit OTP at sign-in
 * (password or OAuth) before touching the admin area, regardless of the
 * system-wide customer OTP switch; customers keep the switch behaviour.
 * The proof is bound to the session (sessions.otp_verified_at): a
 * session minted before promotion/enrollment, or by password alone,
 * cannot enter /admin or the staff panel API until it completes the
 * step-up at /admin-otp/. First OTP proof sets otp_enrolled_at
 * (forced enrollment; email_verified_at alone is only mailbox proof). SMTP down = fail closed for admin sign-in.
 *
 * Emergency kill-switch: MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE=1 in the
 * server environment only (never a panel setting a hijacked session
 * could flip). Default unset = OTP enforced. While set, admin sign-in
 * and the admin gate bypass OTP and every bypass is audit-logged, so a
 * broken mailbox/SMTP cannot lock the only admin out forever; remove it
 * as soon as mail works again (env:check + launch checklist flag it).
 */
export function adminOtpEmergencyDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE ?? '').trim() === '1';
}

/** Must this sign-in (password/OAuth/register) pass the emailed OTP? */
export function loginRequiresOtp(
  role: Role,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (getSecuritySettings().require_customer_login_otp === 1) return true;
  return role === 'admin' && !adminOtpEmergencyDisabled(env);
}

/** May this session enter the admin area / staff panel API? */
export function sessionCanAccessAdmin(
  account: Pick<Account, 'role' | 'session_otp_verified_at'> | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!account || account.role !== 'admin') return false;
  if (adminOtpEmergencyDisabled(env)) return true;
  return Boolean(account.session_otp_verified_at);
}

/** Admin/staff accounts that have not completed OTP enrollment yet. */
export function countUnenrolledAdmins(): number {
  return database().query<{ count: number }, []>(
    "SELECT COUNT(*) AS count FROM accounts WHERE role = 'admin' AND otp_enrolled_at IS NULL AND COALESCE(banned_at, 0) <= 0",
  ).get()?.count ?? 0;
}

function insertAdminAudit(
  db: ReturnType<typeof database>,
  actorId: number,
  actorEmail: string,
  action: string,
  targetId: string,
  detail: string,
  now: number,
  targetType = 'account',
) {
  db.query(`INSERT INTO admin_audit_logs
    (actor_id, actor_email, action, target_type, target_id, detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(actorId, actorEmail, action, targetType, targetId, detail.slice(0, 400), now);
}

/** Audit one emergency-kill-switch bypass (sign-in or gate). */
export function recordAdminOtpEmergencyBypass(accountId: number, email: string, where: string) {
  insertAdminAudit(database(), accountId, email,
    'Bỏ qua OTP admin (kill-switch khẩn cấp)', String(accountId),
    `where=${where}; MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE=1`, Date.now());
}

/**
 * Recovery for a staff member who lost their mailbox: a DIFFERENT full
 * admin resets their OTP enrollment — optionally onto a new email —
 * revoking every session/reset/OTP artifact so the next sign-in must
 * re-enroll by OTP before admin access. Audit-logged atomically; the
 * caller emails the notice. Self-reset is refused (a hijacked session
 * must not re-point its own OTP mailbox; sole-admin recovery is the
 * server-side break-glass CLI instead).
 */
export function resetStaffOtpEnrollment(input: {
  actorAccountId: number;
  targetAccountId: number;
  newEmail?: string;
}): { email: string; previousEmail: string; emailChanged: boolean } {
  if (input.actorAccountId === input.targetAccountId) {
    throw new Error('Không thể tự reset OTP của chính mình. Nhờ quản trị tối cao khác, hoặc dùng break-glass phía máy chủ.');
  }
  if (!isFullAdmin(input.actorAccountId)) {
    throw new Error('Chỉ quản trị tối cao được reset OTP nhân sự.');
  }
  const db = database();
  const run = db.transaction(() => {
    if (!isFullAdmin(input.actorAccountId)) throw new Error('Quyền quản trị đã thay đổi.');
    const actor = db.query<{ email: string }, [number]>('SELECT email FROM accounts WHERE id = ?').get(input.actorAccountId);
    const target = db.query<{ id: number; email: string; role: Role }, [number]>(
      'SELECT id, email, role FROM accounts WHERE id = ?').get(input.targetAccountId);
    if (!actor || !target || target.role !== 'admin') throw new Error('Nhân sự không tồn tại.');
    const nextEmail = input.newEmail ? normalizeEmail(input.newEmail) : normalizeEmail(target.email);
    if (input.newEmail && !validMailboxEmail(nextEmail)) throw new Error('Địa chỉ email mới không hợp lệ.');
    const emailChanged = nextEmail !== normalizeEmail(target.email);
    if (emailChanged) {
      // Sec-auth round2: LOWER() like every other lookup — exact-case
      // missed a legacy mixed-case row (raw UNIQUE throw / duplicate).
      const conflict = db.query<{ id: number }, [string, number]>(
        'SELECT id FROM accounts WHERE LOWER(email) = ? AND id <> ?').get(nextEmail, target.id);
      if (conflict) throw new Error('Email này đã được sử dụng bởi tài khoản khác.');
      db.query('UPDATE accounts SET email = ?, email_verified_at = NULL, otp_enrolled_at = NULL WHERE id = ?').run(nextEmail, target.id);
    } else {
      db.query('UPDATE accounts SET email_verified_at = NULL, otp_enrolled_at = NULL WHERE id = ?').run(target.id);
    }
    revokeAuthArtifacts(db, target.id);
    // Mailbox handover: share artifacts minted for the old owner must
    // not carry over (same rule as adminUpdateCustomerAccount).
    if (emailChanged) revokeShareArtifactsOnOwnerChange(db, target.id, Date.now());
    insertAdminAudit(db, input.actorAccountId, actor.email,
      'Reset OTP nhân sự (khôi phục hộp thư)', String(target.id),
      `target=${target.email}; new_email=${emailChanged ? nextEmail : '(unchanged)'}; sessions_revoked=1`,
      Date.now());
    return { email: nextEmail, previousEmail: target.email, emailChanged };
  });
  return run.immediate();
}

/**
 * Break-glass for the sole full admin who lost their mailbox: server
 * shell only (server/reset-admin-otp.ts, `bun run admin:otp-reset`),
 * never a public endpoint. Same reset as above with a system actor in
 * the audit log. Requires the operator confirm env in the CLI wrapper.
 */
export function breakGlassResetAdminOtp(input: {
  email: string;
  newEmail?: string;
}): { accountId: number; email: string; previousEmail: string; emailChanged: boolean } {
  const email = normalizeEmail(input.email);
  if (!validEmail(email)) throw new Error('Email không hợp lệ.');
  const db = database();
  const run = db.transaction(() => {
    const target = db.query<{ id: number; email: string; role: Role }, [string]>(
      'SELECT id, email, role FROM accounts WHERE LOWER(email) = ? ORDER BY id LIMIT 1').get(email);
    if (!target) throw new Error('Không tìm thấy tài khoản với email này.');
    if (target.role !== 'admin') throw new Error('Tài khoản này không phải quản trị/nhân sự; break-glass chỉ dành cho admin.');
    const nextEmail = input.newEmail ? normalizeEmail(input.newEmail) : normalizeEmail(target.email);
    if (input.newEmail && !validMailboxEmail(nextEmail)) throw new Error('Địa chỉ email mới không hợp lệ.');
    const emailChanged = nextEmail !== normalizeEmail(target.email);
    if (emailChanged) {
      const conflict = db.query<{ id: number }, [string, number]>(
        'SELECT id FROM accounts WHERE LOWER(email) = ? AND id <> ?').get(nextEmail, target.id);
      if (conflict) throw new Error('Email này đã được sử dụng bởi tài khoản khác.');
      db.query('UPDATE accounts SET email = ?, email_verified_at = NULL, otp_enrolled_at = NULL WHERE id = ?').run(nextEmail, target.id);
    } else {
      db.query('UPDATE accounts SET email_verified_at = NULL, otp_enrolled_at = NULL WHERE id = ?').run(target.id);
    }
    revokeAuthArtifacts(db, target.id);
    if (emailChanged) revokeShareArtifactsOnOwnerChange(db, target.id, Date.now());
    insertAdminAudit(db, target.id, 'system (admin:otp-reset)',
      'Break-glass reset OTP admin (CLI máy chủ)', String(target.id),
      `target=${target.email}; new_email=${emailChanged ? nextEmail : '(unchanged)'}; sessions_revoked=1`,
      Date.now());
    return { accountId: target.id, email: nextEmail, previousEmail: target.email, emailChanged };
  });
  return run.immediate();
}

export interface EmailLogRow {
  id: number;
  recipient: string;
  subject: string;
  status: 'sent' | 'failed';
  error_message: string;
  created_at: number;
}

export function recordEmailLog(recipient: string, subject: string, status: 'sent' | 'failed', errorMessage = '') {
  database()
    .query('INSERT INTO email_logs (recipient, subject, status, error_message, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(recipient.trim().slice(0, 180), subject.trim().slice(0, 200), status, errorMessage.trim().slice(0, 240), Date.now());
}

export function listEmailLogs(limit = 50): EmailLogRow[] {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.round(limit))) : 50;
  return database()
    .query<EmailLogRow, [number]>(
      'SELECT id, recipient, subject, status, error_message, created_at FROM email_logs ORDER BY created_at DESC, id DESC LIMIT ?'
    )
    .all(safeLimit);
}

