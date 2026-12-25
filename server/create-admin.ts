import { createAccount, database, normalizeEmail, validEmail } from './accounts';
import { isProductionEnv } from './env-validation';

/**
 * First-run admin bootstrap: `bun run admin:create -- you@example.com`
 * with the password in MICAHOST_ADMIN_PASSWORD (never argv — argv is
 * visible in `ps`). There is deliberately NO default/seeded admin: a
 * fresh production DB has zero accounts until the operator runs this.
 *
 * Launch guards:
 * - Admin password must be 12–128 chars (stricter than the customer
 *   minimum of 8; this account can move money).
 * - In production, if an admin already exists, creating ANOTHER one
 *   needs the explicit MICAHOST_ADMIN_CREATE_CONFIRM=1, so a stray rerun
 *   on the live host cannot silently mint a second full admin. Dev/test
 *   seeding stays frictionless.
 * - The password is operator-chosen, so no forced change on first login;
 *   instead the success message reminds to unset the env var (env:check
 *   also warns while it lingers) and to rotate it if it ever sat in a
 *   shell history / .env file longer than the bootstrap.
 */

const email = normalizeEmail(process.argv[2] ?? '');
const password = process.env.MICAHOST_ADMIN_PASSWORD ?? '';
if (!validEmail(email) || password.length < 12 || password.length > 128) {
  console.error('Cần email hợp lệ và MICAHOST_ADMIN_PASSWORD dài 12–128 ký tự (mật khẩu quản trị tối thiểu 12).');
  process.exit(1);
}

const existingAdmins = database()
  .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM accounts WHERE role = 'admin'")
  .get()?.count ?? 0;
if (existingAdmins > 0 && isProductionEnv() && process.env.MICAHOST_ADMIN_CREATE_CONFIRM !== '1') {
  console.error(
    `Đã có ${existingAdmins} tài khoản quản trị. Tạo thêm quản trị tối cao cần đặt MICAHOST_ADMIN_CREATE_CONFIRM=1 để xác nhận có chủ đích.`,
  );
  process.exit(1);
}

if (!await createAccount(email, password, 'admin')) {
  console.error('Email đã được dùng. Không thay đổi quyền tài khoản hiện có.');
  process.exit(1);
}
console.log('Đã tạo tài khoản quản trị.');
console.log('Nhớ: xóa MICAHOST_ADMIN_PASSWORD khỏi môi trường/.env ngay bây giờ (env:check sẽ cảnh báo nếu còn), đăng nhập kiểm tra rồi đổi mật khẩu trong Admin → Tài khoản nếu mật khẩu này từng nằm trong lịch sử shell.');
