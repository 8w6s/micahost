import { createAccount, normalizeEmail, validEmail, validNewPassword } from './accounts';

const email = normalizeEmail(process.argv[2] ?? '');
const password = process.env.MICAHOST_ADMIN_PASSWORD ?? '';
if (!validEmail(email) || !validNewPassword(password)) {
  console.error('Cần email hợp lệ và MICAHOST_ADMIN_PASSWORD dài 12–128 ký tự.');
  process.exit(1);
}

if (!await createAccount(email, password, 'admin')) {
  console.error('Email đã được dùng. Không thay đổi quyền tài khoản hiện có.');
  process.exit(1);
}
console.log('Đã tạo tài khoản quản trị.');
