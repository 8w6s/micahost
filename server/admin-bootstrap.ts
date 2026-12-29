import { database, hashPassword, normalizeEmail, validMailboxEmail } from './accounts';
import { isProductionEnv } from './env-validation';

/**
 * First-run admin bootstrap logic behind `bun run admin:create`
 * (server/create-admin.ts is the thin CLI wrapper). Extracted so the
 * guards are unit-testable without spawning the script.
 *
 * Bughunt6 L5 hardening:
 * - Weak-password check beyond length: `aaaaaaaaaaaa` must not pass
 *   for the account that can move money.
 * - Confirm gate no longer depends only on NODE_ENV: creating another
 *   admin needs MICAHOST_ADMIN_CREATE_CONFIRM=1 whenever production
 *   env is set OR the DB already looks live (any orders/services/
 *   invoices/wallet transactions) — the stray-rerun-on-live-host case
 *   where systemd env was not loaded into the shell.
 * - Count-then-create is atomic (BEGIN IMMEDIATE transaction around
 *   the existing-admin check + insert + audit row), so two concurrent
 *   first-run creates cannot both slip past the gate.
 * - Every bootstrap creation writes an admin_audit_logs entry.
 */

const COMMON_PASSWORD_PARTS = [
  'password', 'passwd', 'admin', 'micahost', 'changeme', 'qwerty',
  'letmein', 'welcome', '123456', 'abcdef', 'iloveyou', 'monkey',
  'dragon', 'football', 'sunshine', 'princess', 'superman',
];

/**
 * Returns a Vietnamese reason when the password is too weak for a
 * full admin, or null when acceptable. Length 12–128 plus: enough
 * distinct characters, no repeated short pattern, no common-password
 * substring, not derived from the email local part, and either 3+
 * character classes or a long passphrase (20+ chars, 10+ distinct).
 */
export function weakAdminPasswordReason(password: string, email = ''): string | null {
  if (password.length < 12 || password.length > 128) {
    return 'mật khẩu quản trị phải dài 12–128 ký tự';
  }
  const lower = password.toLowerCase();
  const distinct = new Set(password).size;
  if (distinct < 6) return 'mật khẩu quá ít ký tự khác nhau (dễ đoán)';
  if (/^(.{1,4})\1+$/.test(password)) return 'mật khẩu là một mẫu ngắn lặp lại';
  if (COMMON_PASSWORD_PARTS.some((part) => lower.includes(part))) {
    return 'mật khẩu chứa từ/cụm quá phổ biến (password/admin/123456…)';
  }
  const local = normalizeEmail(email).split('@')[0] ?? '';
  if (local.length >= 4 && lower.includes(local)) {
    return 'mật khẩu không được chứa phần tên trong email';
  }
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/]
    .filter((re) => re.test(password)).length;
  const passphrase = password.length >= 20 && distinct >= 10;
  if (classes < 3 && !passphrase) {
    return 'mật khẩu cần ít nhất 3 nhóm ký tự (thường/hoa/số/ký tự đặc biệt) hoặc là cụm dài 20+ ký tự';
  }
  return null;
}

/** Does this DB already look like a live one (real business rows)? */
export function databaseLooksLive(db = database()): boolean {
  // Đợt 17: a live host that has customers/balances/sessions but no
  // order yet is still live — minting another full admin there needs
  // the confirm gate even when the shell lost NODE_ENV.
  try {
    const row = db.query<{ count: number }, []>(
      `SELECT COUNT(*) AS count FROM accounts
       WHERE role <> 'admin' OR COALESCE(balance, 0) <> 0`,
    ).get();
    if ((row?.count ?? 0) > 0) return true;
    const sessions = db.query<{ count: number }, []>(
      'SELECT COUNT(*) AS count FROM sessions',
    ).get();
    if ((sessions?.count ?? 0) > 0) return true;
  } catch {
    return true; // fail closed toward confirming, as below
  }
  for (const table of ['orders', 'services', 'invoices', 'wallet_transactions']) {
    try {
      const row = db.query<{ count: number }, []>(
        `SELECT COUNT(*) AS count FROM ${table}`,
      ).get();
      if ((row?.count ?? 0) > 0) return true;
    } catch {
      // A missing/broken business table on a DB that already has an
      // admin is not a fresh dev DB — fail closed toward confirming.
      return true;
    }
  }
  return false;
}

export type AdminBootstrapResult =
  | { ok: true; accountId: number; existingAdmins: number }
  | {
      ok: false;
      code: 'invalid-email' | 'weak-password' | 'confirm-required' | 'email-used';
      reason: string;
      existingAdmins: number;
    };

export async function createAdminBootstrap(input: {
  email: string;
  password: string;
  confirm?: boolean;
  production?: boolean;
  now?: number;
}): Promise<AdminBootstrapResult> {
  const email = normalizeEmail(input.email);
  if (!validMailboxEmail(email)) {
    return { ok: false, code: 'invalid-email', reason: 'email không hợp lệ', existingAdmins: 0 };
  }
  const weak = weakAdminPasswordReason(input.password, email);
  if (weak) {
    return { ok: false, code: 'weak-password', reason: weak, existingAdmins: 0 };
  }
  const production = input.production ?? isProductionEnv();
  const confirm = input.confirm ?? process.env.MICAHOST_ADMIN_CREATE_CONFIRM === '1';
  const now = input.now ?? Date.now();
  // Hash before the transaction (async); the gate + insert + audit
  // then run atomically under BEGIN IMMEDIATE.
  const hash = await hashPassword(input.password);
  const db = database();
  const run = db.transaction((): AdminBootstrapResult => {
    const existingAdmins = db.query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM accounts WHERE role = 'admin'",
    ).get()?.count ?? 0;
    if (existingAdmins > 0 && !confirm && (production || databaseLooksLive(db))) {
      return {
        ok: false,
        code: 'confirm-required',
        reason: `đã có ${existingAdmins} tài khoản quản trị và DB trông như DB thật (production hoặc đã có đơn/dịch vụ/giao dịch)`,
        existingAdmins,
      };
    }
    // Sec-auth round2: ON CONFLICT(email) is exact-case; a legacy
    // mixed-case row for the same mailbox must read as email-used,
    // not a raw UNIQUE throw (or a duplicate admin where the
    // lower-unique index could not be built).
    const clash = db.query<{ id: number }, [string]>(
      'SELECT id FROM accounts WHERE LOWER(email) = ? ORDER BY id LIMIT 1').get(email);
    if (clash) {
      return {
        ok: false,
        code: 'email-used',
        reason: 'email đã được dùng; không thay đổi quyền tài khoản hiện có',
        existingAdmins,
      };
    }
    const created = db.query<{ id: number }, [string, string, number]>(`
      INSERT INTO accounts (email, username, password_hash, role, full_name, created_at)
      VALUES (?, '', ?, 'admin', '', ?)
      ON CONFLICT(email) DO NOTHING
      RETURNING id`).get(email, hash, now);
    if (!created) {
      return {
        ok: false,
        code: 'email-used',
        reason: 'email đã được dùng; không thay đổi quyền tài khoản hiện có',
        existingAdmins,
      };
    }
    db.query(`INSERT INTO admin_audit_logs
      (actor_id, actor_email, action, target_type, target_id, detail, created_at)
      VALUES (?, ?, ?, 'account', ?, ?, ?)`)
      .run(
        created.id,
        'system (admin:create)',
        'Tạo tài khoản quản trị (admin:create)',
        String(created.id),
        `email=${email}; existing_admins_before=${existingAdmins}; confirm=${confirm ? '1' : '0'}; production=${production ? '1' : '0'}`,
        now,
      );
    return { ok: true, accountId: created.id, existingAdmins };
  });
  return run.immediate();
}
