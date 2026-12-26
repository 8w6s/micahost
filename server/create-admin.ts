import { createAdminBootstrap } from './admin-bootstrap';

/**
 * First-run admin bootstrap: `bun run admin:create -- you@example.com`
 * with the password in MICAHOST_ADMIN_PASSWORD (never argv — argv is
 * visible in `ps`). There is deliberately NO default/seeded admin: a
 * fresh production DB has zero accounts until the operator runs this.
 *
 * Launch guards (logic + tests in server/admin-bootstrap.ts):
 * - Admin password 12–128 chars AND not weak (distinct chars, character
 *   classes or long passphrase, no common-password substrings) — this
 *   account can move money.
 * - If an admin already exists and the DB looks live (production env,
 *   or any orders/services/invoices/wallet rows), creating ANOTHER one
 *   needs MICAHOST_ADMIN_CREATE_CONFIRM=1, so a stray rerun on the live
 *   host — even from a shell without NODE_ENV loaded — cannot silently
 *   mint a second full admin. Dev/test seeding on an empty DB stays
 *   frictionless.
 * - Gate check + insert + audit-log entry are one atomic transaction.
 * - The password is operator-chosen, so no forced change on first login;
 *   instead the success message reminds to unset the env var (env:check
 *   also warns while it lingers) and to rotate it if it ever sat in a
 *   shell history / .env file longer than the bootstrap.
 */

const email = process.argv[2] ?? '';
const password = process.env.MICAHOST_ADMIN_PASSWORD ?? '';
if (!password) {
  console.error('Cần email hợp lệ và MICAHOST_ADMIN_PASSWORD dài 12–128 ký tự, không yếu (mật khẩu quản trị).');
  process.exit(1);
}

const result = await createAdminBootstrap({ email, password });
if (!result.ok) {
  if (result.code === 'confirm-required') {
    console.error(
      `Đã có ${result.existingAdmins} tài khoản quản trị và DB trông như DB thật. Tạo thêm quản trị tối cao cần đặt MICAHOST_ADMIN_CREATE_CONFIRM=1 để xác nhận có chủ đích.`,
    );
  } else if (result.code === 'weak-password') {
    console.error(`Mật khẩu quản trị quá yếu: ${result.reason}.`);
  } else if (result.code === 'email-used') {
    console.error('Email đã được dùng. Không thay đổi quyền tài khoản hiện có.');
  } else {
    console.error('Cần email hợp lệ và MICAHOST_ADMIN_PASSWORD dài 12–128 ký tự, không yếu (mật khẩu quản trị).');
  }
  process.exit(1);
}
console.log('Đã tạo tài khoản quản trị.');
console.log('Nhớ: xóa MICAHOST_ADMIN_PASSWORD khỏi môi trường/.env ngay bây giờ (env:check sẽ cảnh báo nếu còn), đăng nhập kiểm tra rồi đổi mật khẩu trong Admin → Tài khoản nếu mật khẩu này từng nằm trong lịch sử shell.');
