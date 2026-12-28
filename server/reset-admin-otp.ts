import { breakGlassResetAdminOtp } from './accounts';

/**
 * Break-glass OTP recovery for the sole full admin who lost their
 * mailbox: `bun run admin:otp-reset -- admin@example.com [new@example.com]`
 * on the server shell only — deliberately no public endpoint.
 *
 * Resets the account's OTP enrollment (optionally onto a new email),
 * revokes every session/reset/OTP artifact, and writes an audit entry
 * with a system actor. The next sign-in must pass the emailed OTP to
 * the (new) mailbox before admin access, so SMTP must be working.
 * Requires MICAHOST_ADMIN_OTP_RESET_CONFIRM=1 so a stray rerun cannot
 * silently unlock/re-point the admin mailbox. If SMTP itself is down,
 * the temporary path is MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE=1 in the
 * server env (audited, launch checklist blocks) — remove it after.
 */

const email = process.argv[2] ?? '';
const newEmail = process.argv[3] ?? '';
if (!email || process.env.MICAHOST_ADMIN_OTP_RESET_CONFIRM !== '1') {
  console.error('Cách dùng: MICAHOST_ADMIN_OTP_RESET_CONFIRM=1 bun run admin:otp-reset -- <email-admin> [email-moi]');
  console.error('Lệnh này reset đăng ký OTP của admin (đổi sang email mới nếu có), thu hồi mọi phiên và ghi audit. Chỉ chạy trên máy chủ khi admin mất quyền vào hộp thư.');
  process.exit(1);
}

try {
  const result = breakGlassResetAdminOtp({ email, newEmail: newEmail || undefined });
  console.log(`Đã reset OTP cho ${result.previousEmail}${result.emailChanged ? ` → ${result.email}` : ''}. Mọi phiên cũ đã bị thu hồi.`);
  console.log('Đăng nhập lại và nhập mã OTP gửi tới hộp thư trên để hoàn tất đăng ký xác thực. Nhớ bỏ MICAHOST_ADMIN_OTP_RESET_CONFIRM khỏi môi trường.');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Reset OTP thất bại.');
  process.exit(1);
}
