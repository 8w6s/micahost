import { accessSync, constants, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { adminOtpEmergencyDisabled, countUnenrolledAdmins, database } from './accounts';
import { summarizeAgentHealth, type AgentHealthSummary } from './agent-health';
import { isProductionEnv, validateProductionEnv } from './env-validation';
import { isPinnedDockerImage } from './games-catalog';
import { emailBudgetUsage, emailDeliveryReady, type EmailBudgetUsage } from './notifications';
import { ovhInfraEnabled, readOvhApiConfig } from './ovh/client';
import { getPaymentAvailability, type PaymentAvailability } from './payment-availability';
import { DEFAULT_PRICING_CONFIG, PRICING_CONFIG_KEY } from './pricing';
import { DEFAULT_PUBLISH_CONFIG, PUBLISH_CONFIG_KEY, listPublishCandidates, quotaState, type QuotaState } from './publish';
import { backupConfig } from './service-backups';
import { cardTopupAvailability } from './card-topup';
import { agePolicyDecided, readAgeGateConfig, type AgeGateConfig } from './age-gate';

/**
 * First-run launch checklist aggregation (Admin → Ra mắt / Launch).
 *
 * One page that answers "can we take real money on this host yet?" by
 * reusing the checks that already exist scattered across the codebase —
 * env validation (boot gate), payment readiness, publish candidates +
 * quota, agent-node health, image pinning — instead of re-implementing
 * them. `buildLaunchChecks` is pure over an injected snapshot so the
 * verdict logic is unit-testable; `collectLaunchReadiness` gathers the
 * snapshot from env + DB + existing readiness helpers.
 *
 * Status semantics:
 * - `block`: do not open sales until fixed (no admin, no payment rail,
 *   nothing published, demo money/data reachable, no healthy node,
 *   unpinned image on a published plan, env errors).
 * - `warn`: can launch, but a real gap (no SMTP, no offsite backup,
 *   default pricing/quota never reviewed, OVH order flag left unlocked).
 * - `ok`: verified ready. `off`: feature intentionally disabled.
 * - `manual`: only a human can verify (real-money payment test, restore
 *   drill) — listed so the page is the whole checklist, never auto-ok.
 *
 * Titles/details are bilingual here (server copy) so the Astro component
 * only picks a language; deep links point at the admin section that
 * fixes each item. Never include secret values — names/counts only.
 */

export type LaunchStatus = 'ok' | 'warn' | 'block' | 'off' | 'manual';
export type LaunchGroup = 'core' | 'money' | 'catalog' | 'infra' | 'ops';

export interface LaunchCheck {
  id: string;
  group: LaunchGroup;
  status: LaunchStatus;
  titleVi: string;
  titleEn: string;
  detailVi: string;
  detailEn: string;
  /** Admin deep link that fixes/verifies this item, when one exists. */
  href?: string;
}

export interface LaunchLineState {
  published: number;
  drafts: number;
  blocked: number;
}

export interface LaunchSnapshot {
  production: boolean;
  /** Snapshot reads that failed (bughunt6 L4): never fail open — any
   *  entry here blocks the verdict until the underlying read works. */
  snapshotErrors: string[];
  envErrors: string[];
  envWarnings: string[];
  demoFlagsOn: string[];
  adminCount: number;
  adminPasswordEnvSet: boolean;
  demoAccountCount: number;
  demoProductEnabledCount: number;
  legacyDemoOrderCount: number;
  payments: PaymentAvailability & { cardKind: 'mock' | 'http' | null };
  pricingConfigSaved: boolean;
  publishConfigSaved: boolean;
  quota: Pick<QuotaState, 'config' | 'quotaRamGb' | 'remainingRamGb' | 'full'>;
  gameLine: LaunchLineState;
  codeLine: LaunchLineState;
  publishedUnpinnedImages: string[];
  draftUnpinnedImageCount: number;
  infraEnabled: boolean;
  ovhConfigured: boolean;
  ovhAllowOrder: boolean;
  enabledNodeCount: number;
  agents: AgentHealthSummary | null;
  backupDir: string;
  backupDirWritable: boolean;
  backupOffsiteConfigured: boolean;
  smtpReady: boolean;
  /** Round12 Resend cap usage (optional for hand-built snapshots). */
  emailBudget?: EmailBudgetUsage | null;
  /** Admin/staff without completed OTP enrollment (optional for
   *  hand-built snapshots in tests; collector always sets it). */
  unenrolledAdminCount?: number;
  /** Emergency admin-OTP kill-switch set in server env. */
  adminOtpEmergencyDisabled?: boolean;
  metricsTokenSet: boolean;
  turnstileConfigured: boolean;
  /** L5 additions (optional for hand-built snapshots in tests). */
  wakeMode?: string;
  lastSuccessfulBackupAt?: number | null;
  /** Đợt 24 verify evidence (epoch ms): presence of config alone is
   *  'warn — configured, not verified'; only recent evidence is ok.
   *  SMTP evidence = a successfully sent email in email_logs;
   *  Turnstile/wake have no evidence store yet, so the collector
   *  leaves them null and they stay warn until verified by hand. */
  smtpVerifiedAt?: number | null;
  turnstileVerifiedAt?: number | null;
  wakeVerifiedAt?: number | null;
  /** Collector clock for staleness checks (tests pin it). */
  now?: number;
  /** Minimum-age policy prep (comp43 gate): optional for hand-built
   *  snapshots; undefined = undecided. Collector always sets it. */
  agePolicy?: AgeGateConfig;
  nodeCoverageOk?: boolean;
  nodeCoverageDetail?: string;
  nodeCoverageDetailVi?: string;
}

export type LaunchVerdict = 'blocked' | 'conditional' | 'ready';

export interface LaunchReadiness {
  production: boolean;
  /** Đợt 24 three-level verdict: 'blocked' (any blocker, or dev
   *  host), 'conditional' (no blockers but warnings/manual drills
   *  remain — NOT ready to sell), 'ready' (production, nothing left
   *  but ok/off). */
  verdict: LaunchVerdict;
  /** True only when verdict is 'ready': production with zero
   *  blockers, zero warnings and zero manual drills remaining. */
  readyToSell: boolean;
  counts: Record<LaunchStatus, number>;
  checks: LaunchCheck[];
}

const check = (
  id: string, group: LaunchGroup, status: LaunchStatus,
  titleVi: string, titleEn: string, detailVi: string, detailEn: string,
  href?: string,
): LaunchCheck => ({ id, group, status, titleVi, titleEn, detailVi, detailEn, href });

const VERIFY_EVIDENCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
function recentlyVerified(
  at: number | null | undefined, now: number,
  maxAgeMs: number = VERIFY_EVIDENCE_MAX_AGE_MS,
): boolean {
  return typeof at === 'number' && at <= now + 5 * 60_000
    && now - at <= maxAgeMs;
}

export function buildLaunchChecks(s: LaunchSnapshot): LaunchCheck[] {
  const checks: LaunchCheck[] = [];

  if (s.snapshotErrors.length) {
    checks.push(check('snapshot', 'core', 'block',
      'Đọc dữ liệu checklist', 'Checklist data reads',
      `Không đọc được: ${s.snapshotErrors.join(', ')}. Checklist không kết luận "sẵn sàng" khi dữ liệu nền lỗi — kiểm tra DB/bảng tương ứng rồi tải lại.`,
      `Could not read: ${s.snapshotErrors.join(', ')}. The checklist never verdicts "ready" on broken underlying data — check the DB/tables and reload.`));
  }

  /* ---- Core: environment + demo data + admin ---- */
  if (!s.production) {
    checks.push(check('env', 'core', 'warn',
      'Môi trường production', 'Production environment',
      'Chưa chạy NODE_ENV=production nên env:check chưa chặn gì. Checklist này chỉ có ý nghĩa đầy đủ trên panel host thật.',
      'Not running with NODE_ENV=production, so env:check enforces nothing yet. This checklist is only fully meaningful on the real panel host.',
      '/admin/env/'));
  } else if (s.envErrors.length) {
    checks.push(check('env', 'core', 'block',
      'Môi trường production', 'Production environment',
      `${s.envErrors.length} lỗi env sẽ chặn khởi động: ${s.envErrors[0]}`,
      `${s.envErrors.length} env error(s) will block boot: ${s.envErrors[0]}`,
      '/admin/env/'));
  } else if (s.envWarnings.length) {
    checks.push(check('env', 'core', 'warn',
      'Môi trường production', 'Production environment',
      `Env hợp lệ, còn ${s.envWarnings.length} cảnh báo (tính năng đang tắt): ${s.envWarnings[0]}`,
      `Env is valid with ${s.envWarnings.length} warning(s) (features off): ${s.envWarnings[0]}`,
      '/admin/env/'));
  } else {
    checks.push(check('env', 'core', 'ok',
      'Môi trường production', 'Production environment',
      'env:check sạch: không lỗi, không cảnh báo.',
      'env:check is clean: no errors, no warnings.',
      '/admin/env/'));
  }

  const demoProblems: string[] = [];
  const demoProblemsEn: string[] = [];
  if (s.demoFlagsOn.length) {
    demoProblems.push(`cờ demo đang bật: ${s.demoFlagsOn.join(', ')}`);
    demoProblemsEn.push(`demo flags on: ${s.demoFlagsOn.join(', ')}`);
  }
  if (s.demoProductEnabledCount > 0) {
    demoProblems.push(`${s.demoProductEnabledCount} sản phẩm DEMO đang enabled`);
    demoProblemsEn.push(`${s.demoProductEnabledCount} DEMO product(s) enabled`);
  }
  if (s.demoAccountCount > 0) {
    demoProblems.push(`${s.demoAccountCount} tài khoản demo (@micahost.demo/@example.*) trong DB`);
    demoProblemsEn.push(`${s.demoAccountCount} demo account(s) (@micahost.demo/@example.*) in the DB`);
  }
  if (demoProblems.length) {
    checks.push(check('demo-data', 'core', s.production ? 'block' : 'warn',
      'Dữ liệu demo', 'Demo data',
      `Không được tồn tại khi mở bán thật: ${demoProblems.join('; ')}. Trang preview demo (/panel/demo, /ui-kit) đã bị khóa 404 ở production trừ quản trị tối cao.${s.demoAccountCount > 0 ? ' Xử lý: mở trang khách hàng (đã lọc micahost.demo) và xóa/khóa các tài khoản demo.' : ''}`,
      `Must not exist when taking real money: ${demoProblemsEn.join('; ')}. Demo preview pages (/panel/demo, /ui-kit) already 404 in production except for full admins.${s.demoAccountCount > 0 ? ' Fix: open Customers (filtered to micahost.demo) and delete/lock the demo accounts.' : ''}`,
      s.demoAccountCount > 0 ? '/admin/customers/?q=micahost.demo' : s.demoProductEnabledCount > 0 ? '/admin/publish/' : '/admin/env/'));
  } else {
    checks.push(check('demo-data', 'core', 'ok',
      'Dữ liệu demo', 'Demo data',
      s.legacyDemoOrderCount > 0
        ? `Không có tài khoản/sản phẩm demo đang mở bán; còn ${s.legacyDemoOrderCount} đơn DEMO cũ dạng read-only (không thanh toán/cấp phát được). Preview demo khóa ở production.`
        : 'Không có tài khoản, sản phẩm hay cờ demo. Preview demo (/panel/demo, /ui-kit) khóa 404 ở production trừ quản trị tối cao.',
      s.legacyDemoOrderCount > 0
        ? `No demo accounts/products on sale; ${s.legacyDemoOrderCount} legacy DEMO order(s) remain read-only (cannot be paid or provisioned). Demo previews are locked in production.`
        : 'No demo accounts, products or flags. Demo previews (/panel/demo, /ui-kit) 404 in production except for full admins.'));
  }

  if (s.adminCount === 0) {
    checks.push(check('admin', 'core', 'block',
      'Tài khoản quản trị', 'Admin account',
      'Chưa có admin nào (DB mới không seed admin mặc định). Chạy: MICAHOST_ADMIN_PASSWORD=… bun run admin:create -- email@cua-ban (mật khẩu ≥12 ký tự), rồi xóa biến môi trường.',
      'No admin exists yet (a fresh DB seeds no default admin). Run: MICAHOST_ADMIN_PASSWORD=… bun run admin:create -- you@example.com (12+ char password), then unset the variable.'));
  } else if (s.adminPasswordEnvSet) {
    checks.push(check('admin', 'core', 'warn',
      'Tài khoản quản trị', 'Admin account',
      `${s.adminCount} admin. MICAHOST_ADMIN_PASSWORD vẫn còn trong môi trường — xóa ngay sau khi tạo admin xong.`,
      `${s.adminCount} admin(s). MICAHOST_ADMIN_PASSWORD is still in the environment — remove it now that bootstrap is done.`,
      '/admin/account/'));
  } else {
    checks.push(check('admin', 'core', 'ok',
      'Tài khoản quản trị', 'Admin account',
      `${s.adminCount} admin, biến mật khẩu bootstrap đã xóa.`,
      `${s.adminCount} admin(s), bootstrap password variable removed.`,
      '/admin/account/'));
  }

  /* ---- Minimum-age policy (comp43 decision gate, docs/launch-checklist.md) ----
   * Undecided blocks a wide paid launch in production; configuring the
   * ages alone is only a warning (gate not wired into register/purchase
   * yet, public copy still says no minimum age). OK requires the
   * operator ack that enforcement + copy + legal review are done —
   * never auto-green. */
  const age = s.agePolicy;
  if (age && age.invalid.length) {
    checks.push(check('age-policy', 'core', s.production ? 'block' : 'warn',
      'Chính sách độ tuổi tối thiểu', 'Minimum-age policy',
      `Cấu hình tuổi không hợp lệ: ${age.invalid.join(', ')}. Sửa env (số nguyên thập phân, tuổi mua ≥ tuổi đăng ký; ack MICAHOST_AGE_POLICY_ENFORCED chỉ đặt sau khi gate đã nối vào đăng ký/mua trong code + copy công khai + legal review — ack một mình không làm checklist xanh khi code chưa nối gate) — cấu hình sai không được coi là đã quyết. Brief phương án: docs/launch-checklist.md mục 0.`,
      `Invalid age config: ${age.invalid.join(', ')}. Fix the env (decimal integer ages, purchase age >= register age; set the MICAHOST_AGE_POLICY_ENFORCED ack only after the gate is wired into register/purchase in code + public copy + legal review — the ack alone never greens the checklist while the code gate is unwired) — a broken config never counts as decided. Options brief: docs/launch-checklist.md section 0.`));
  } else if (!age || !agePolicyDecided(age)) {
    checks.push(check('age-policy', 'core', s.production ? 'block' : 'warn',
      'Chính sách độ tuổi tối thiểu', 'Minimum-age policy',
      'Chưa quyết độ tuổi tối thiểu đăng ký/mua, chưa kiểm tra tuổi/đồng ý phụ huynh (FAQ q34 đang publish đúng sự thật này). Chưa mở bán rộng/beta trả tiền cho tới khi chủ shop + legal review VN chốt phương án (brief 3 phương án + câu hỏi legal: docs/launch-checklist.md mục 0), nối gate vào đăng ký/mua và cập nhật copy công khai.',
      'No minimum register/purchase age decided yet, and no age or parental-consent check exists (FAQ q34 publishes exactly that). Do not open wide/paid-beta sales until the owner + VN legal review pick an option (3-option brief + legal questions: docs/launch-checklist.md section 0), the gate is wired into register/purchase, and public copy is updated.'));
  } else if (!age.enforcedAck) {
    checks.push(check('age-policy', 'core', 'warn',
      'Chính sách độ tuổi tối thiểu', 'Minimum-age policy',
      `Đã cấu hình mốc đăng ký ${age.registerMinAge}+ / mua ${age.purchaseMinAge}+ nhưng gate CHƯA nối vào đăng ký/mua và copy công khai (FAQ q34/Terms/Privacy) vẫn nói chưa có độ tuổi tối thiểu — cấu hình chưa phải thực thi. Nối gate trong code + cập nhật copy + legal review xong mới đặt MICAHOST_AGE_POLICY_ENFORCED=1 (đặt sớm = cấu hình không hợp lệ, checklist block).`,
      `Register ${age.registerMinAge}+ / purchase ${age.purchaseMinAge}+ configured, but the gate is NOT wired into register/purchase yet and public copy (FAQ q34/Terms/Privacy) still says there is no minimum age — configured is not enforced. Wire the gate in code, update copy and finish legal review before setting MICAHOST_AGE_POLICY_ENFORCED=1 (setting it early is invalid config and blocks the checklist).`));
  } else {
    checks.push(check('age-policy', 'core', 'ok',
      'Chính sách độ tuổi tối thiểu', 'Minimum-age policy',
      `Mốc đăng ký ${age.registerMinAge}+ / mua ${age.purchaseMinAge}+ và người vận hành đã xác nhận (MICAHOST_AGE_POLICY_ENFORCED=1) gate đã thực thi + copy công khai đã cập nhật sau legal review. Đây là xác nhận thủ công, checklist không tự kiểm chứng được luồng đồng ý phụ huynh.`,
      `Register ${age.registerMinAge}+ / purchase ${age.purchaseMinAge}+, and the operator acked (MICAHOST_AGE_POLICY_ENFORCED=1) that the gate is enforced and public copy updated after legal review. This is a manual ack; the checklist cannot verify the parental-consent flow itself.`));
  }

  /* ---- Money: payment rails + pricing ---- */
  const rails: string[] = [];
  if (s.payments.sepay) rails.push('SePay/VietQR');
  else if (s.payments.vietqr) rails.push('VietQR thủ công (chưa SePay tự động)');
  if (s.payments.crypto) rails.push('Crypto');
  if (s.payments.paypal) rails.push('PayPal');
  if (s.payments.cardKind === 'http') rails.push('Thẻ cào');
  if (s.payments.cardKind === 'mock') {
    checks.push(check('payment', 'money', s.production ? 'block' : 'warn',
      'Cổng thanh toán', 'Payment rails',
      'Provider thẻ cào đang là MOCK (thẻ demo cộng số dư thật). Tắt MICAHOST_CARD_MOCK / chuyển mode http trước khi mở bán.',
      'The scratch-card provider is MOCK (demo cards mint real balance). Turn off MICAHOST_CARD_MOCK / switch to http mode before selling.',
      '/admin/settings/'));
  } else if (!rails.length) {
    checks.push(check('payment', 'money', 'block',
      'Cổng thanh toán', 'Payment rails',
      'Chưa kênh thanh toán nào sẵn sàng (SePay cần bank + số tài khoản + tên + webhook token; hoặc cấu hình crypto/PayPal/thẻ cào). Khách không trả tiền được.',
      'No payment rail is ready (SePay needs bank + account number + name + webhook token; or configure crypto/PayPal/cards). Customers cannot pay.',
      '/admin/settings/'));
  } else if (!s.payments.sepay) {
    checks.push(check('payment', 'money', 'warn',
      'Cổng thanh toán', 'Payment rails',
      `Đang nhận: ${rails.join(', ')}. SePay tự động chưa sẵn sàng — khách VN chuyển khoản sẽ phải chờ duyệt tay.`,
      `Accepting: ${rails.join(', ')}. Automatic SePay is not ready — VN bank transfers will need manual review.`,
      '/admin/settings/'));
  } else {
    checks.push(check('payment', 'money', 'ok',
      'Cổng thanh toán', 'Payment rails',
      `Đang nhận: ${rails.join(', ')}. Nhớ khai webhook SePay ở nhà cung cấp và test một khoản thật nhỏ (mục thủ công bên dưới).`,
      `Accepting: ${rails.join(', ')}. Register the SePay webhook with the provider and test one small real payment (manual item below).`,
      '/admin/settings/'));
  }

  checks.push(s.pricingConfigSaved
    ? check('pricing', 'money', 'ok',
      'Cấu hình giá', 'Pricing config',
      'Đã lưu cấu hình giá riêng (giờ chơi + trần 30 ngày, buổi, code, promo).',
      'A saved pricing config exists (play-hour + 30-day cap, session, code, promo).',
      '/admin/coupons/')
    : check('pricing', 'money', 'warn',
      'Cấu hình giá', 'Pricing config',
      'Đang dùng giá mặc định đã duyệt 2026-12-26 trong code, chưa từng lưu cấu hình giá riêng. Rà lại ở Admin → Mã giảm giá & giá rồi lưu một lần để xác nhận áp giá đã duyệt trước khi xuất bản.',
      'Still on the approved 2026-12-26 in-code defaults; no pricing config was ever saved. Review in Admin → Coupons & pricing and save once to confirm the approved prices before publishing.',
      '/admin/coupons/'));

  /* ---- Catalog: publish state per line + quota + images ---- */
  const lineCheck = (id: string, line: LaunchLineState, vi: string, en: string) => {
    if (line.published === 0) {
      return check(id, 'catalog', 'block', vi, en,
        `Chưa xuất bản gói nào (${line.drafts} nháp${line.blocked ? `, ${line.blocked} bị chặn quota/RAM/giấy phép` : ''}). Catalog nháp mặc định không bán — duyệt giá + location rồi xuất bản.`,
        `Nothing published yet (${line.drafts} draft(s)${line.blocked ? `, ${line.blocked} blocked by quota/RAM/licensing` : ''}). Drafts never sell by default — review price + location, then publish.`,
        '/admin/publish/');
    }
    return check(id, 'catalog', 'ok', vi, en,
      `Đã xuất bản ${line.published} gói; còn ${line.drafts} nháp chưa bán${line.blocked ? `, ${line.blocked} bị chặn quota/RAM/giấy phép` : ''}.`,
      `${line.published} plan(s) published; ${line.drafts} draft(s) not on sale${line.blocked ? `, ${line.blocked} blocked by quota/RAM/licensing` : ''}.`,
      '/admin/publish/');
  };
  checks.push(lineCheck('publish-game', s.gameLine, 'Xuất bản gói game', 'Game plans published'));
  // Code/bot is the filler line: zero published is a choice, not a blocker,
  // as long as the game line sells. It blocks only when nothing sells at all.
  if (s.codeLine.published === 0 && s.gameLine.published > 0) {
    checks.push(check('publish-code', 'catalog', 'off',
      'Xuất bản gói code/bot', 'Code/bot plans published',
      `Chưa mở bán code/bot (${s.codeLine.drafts} nháp). Đây là lựa chọn được — mở khi node còn RAM trống ngoài quota game.`,
      `Code/bot not on sale yet (${s.codeLine.drafts} draft(s)). That is a valid choice — open it when the node has spare RAM outside the game quota.`,
      '/admin/publish/'));
  } else {
    checks.push(lineCheck('publish-code', s.codeLine, 'Xuất bản gói code/bot', 'Code/bot plans published'));
  }

  if (!s.publishConfigSaved) {
    checks.push(check('quota', 'catalog', 'warn',
      'Quota gói tháng', 'Monthly quota',
      `Chưa lưu cấu hình quota riêng: đang giả định node ${s.quota.config.nodeRamGb} GB, quota ${s.quota.config.quotaPercent}% (${s.quota.quotaRamGb} GB). Khớp với node OVH thật rồi lưu.`,
      `No saved quota config: assuming a ${s.quota.config.nodeRamGb} GB node at ${s.quota.config.quotaPercent}% quota (${s.quota.quotaRamGb} GB). Match it to the real OVH node and save.`,
      '/admin/publish/'));
  } else if (s.quota.full) {
    checks.push(check('quota', 'catalog', 'warn',
      'Quota gói tháng', 'Monthly quota',
      `Quota tháng đã đầy (${s.quota.quotaRamGb} GB): khách mới vào waitlist/buổi chơi. Cân nhắc node thứ hai hoặc nâng quota có kiểm soát.`,
      `Monthly quota is full (${s.quota.quotaRamGb} GB): new customers go to waitlist/sessions. Consider a second node or a controlled quota raise.`,
      '/admin/publish/'));
  } else {
    checks.push(check('quota', 'catalog', 'ok',
      'Quota gói tháng', 'Monthly quota',
      `Node ${s.quota.config.nodeRamGb} GB, quota ${s.quota.config.quotaPercent}% = ${s.quota.quotaRamGb} GB, còn trống ${s.quota.remainingRamGb} GB cho gói tháng.`,
      `${s.quota.config.nodeRamGb} GB node, ${s.quota.config.quotaPercent}% quota = ${s.quota.quotaRamGb} GB, ${s.quota.remainingRamGb} GB still free for monthly plans.`,
      '/admin/publish/'));
  }

  if (s.publishedUnpinnedImages.length) {
    checks.push(check('images', 'catalog', 'block',
      'Pin Docker image', 'Docker image pinning',
      `Gói đang bán dùng image chưa pin digest/phiên bản: ${s.publishedUnpinnedImages.slice(0, 3).join(', ')}${s.publishedUnpinnedImages.length > 3 ? '…' : ''}. Tag trôi (latest…) có thể đổi dưới chân khách đã trả tiền.`,
      `Published plans use unpinned images: ${s.publishedUnpinnedImages.slice(0, 3).join(', ')}${s.publishedUnpinnedImages.length > 3 ? '…' : ''}. Floating tags (latest…) can change under paying customers.`,
      '/admin/products/'));
  } else if (s.draftUnpinnedImageCount > 0) {
    checks.push(check('images', 'catalog', 'warn',
      'Pin Docker image', 'Docker image pinning',
      `Gói đang bán đã pin image; còn ${s.draftUnpinnedImageCount} nháp chưa pin — pin @sha256:… hoặc tag major.minor trước khi xuất bản chúng.`,
      `Published plans are pinned; ${s.draftUnpinnedImageCount} draft(s) are not — pin @sha256:… or a major.minor tag before publishing them.`,
      '/admin/products/'));
  } else {
    checks.push(check('images', 'catalog', 'ok',
      'Pin Docker image', 'Docker image pinning',
      'Mọi image game/code đều pin digest hoặc phiên bản cụ thể.',
      'Every game/code image is pinned by digest or specific version.',
      '/admin/products/'));
  }

  /* ---- Infra: OVH source + node health ---- */
  if (!s.infraEnabled) {
    checks.push(check('ovh', 'infra', 'off',
      'Nguồn OVHcloud', 'OVHcloud source',
      'MICAHOST_ENABLE_INFRA đang tắt: chưa nối API OVH và trang Admin → Hạ tầng/Nguồn OVH đang ẩn — kể cả node mua tay cũng phải bật cờ này mới đăng ký Mica Agent được. Bật cờ (đặt hàng thật vẫn khóa riêng bằng MICAHOST_OVH_ALLOW_ORDER) trước khi bootstrap node.',
      'MICAHOST_ENABLE_INFRA is off: the OVH API is not connected and Admin → Infrastructure/OVH source are hidden — even a manually bought node needs this flag on before its Mica Agent can be registered. Enable it (real ordering stays separately locked by MICAHOST_OVH_ALLOW_ORDER) before bootstrapping the node.',
      '/admin/env/'));
  } else if (!s.ovhConfigured) {
    checks.push(check('ovh', 'infra', 'warn',
      'Nguồn OVHcloud', 'OVHcloud source',
      'Infra đã bật nhưng thiếu MICAHOST_OVH_APP_KEY/APP_SECRET/CONSUMER_KEY nên chưa gọi được API OVH.',
      'Infra is enabled but MICAHOST_OVH_APP_KEY/APP_SECRET/CONSUMER_KEY are missing, so the OVH API cannot be called.',
      '/admin/ovh-source/'));
  } else if (s.ovhAllowOrder) {
    checks.push(check('ovh', 'infra', 'warn',
      'Nguồn OVHcloud', 'OVHcloud source',
      'API OVH đã nối và MICAHOST_OVH_ALLOW_ORDER=1: đặt hàng thật (tiêu tiền) đang MỞ KHÓA. Tắt lại ngay sau khi đặt xong.',
      'OVH API connected and MICAHOST_OVH_ALLOW_ORDER=1: real ordering (spending) is UNLOCKED. Turn it back off right after ordering.',
      '/admin/ovh-source/'));
  } else {
    checks.push(check('ovh', 'infra', 'ok',
      'Nguồn OVHcloud', 'OVHcloud source',
      'API OVH đã nối; đặt hàng thật đang khóa (MICAHOST_OVH_ALLOW_ORDER tắt) — chỉ mở trong lúc mua đã duyệt.',
      'OVH API connected; real ordering is locked (MICAHOST_OVH_ALLOW_ORDER off) — unlock only during an approved purchase.',
      '/admin/ovh-source/'));
  }

  const agents = s.agents;
  if (s.enabledNodeCount === 0) {
    checks.push(check('node', 'infra', 'block',
      'Node game (Mica Agent)', 'Game node (Mica Agent)',
      s.infraEnabled
        ? 'Chưa đăng ký node nào đang bật: bán gói game/code sẽ không cấp phát được. Bootstrap node OVH + đăng ký Mica Agent trước khi mở bán.'
        : 'Chưa đăng ký node nào đang bật và MICAHOST_ENABLE_INFRA đang tắt nên trang đăng ký node đang ẩn: bật cờ này trong .env (restart panel), bootstrap node OVH rồi đăng ký Mica Agent trước khi mở bán.',
      s.infraEnabled
        ? 'No enabled node registered: game/code plans cannot provision. Bootstrap the OVH node and register its Mica Agent before selling.'
        : 'No enabled node registered and MICAHOST_ENABLE_INFRA is off, so the node registration page is hidden: enable the flag in .env (restart the panel), bootstrap the OVH node, then register its Mica Agent before selling.',
      s.infraEnabled ? '/admin/infrastructure/' : '/admin/env/'));
  } else if (!agents || agents.total === 0) {
    // L4: enabled nodes of other drivers (proxmox/docker) or a failed
    // health read must not verdict OK — game/code provisioning needs
    // at least one healthy Mica Agent node.
    checks.push(check('node', 'infra', 'block',
      'Node game (Mica Agent)', 'Game node (Mica Agent)',
      agents
        ? `${s.enabledNodeCount} node đang bật nhưng không có node Mica Agent nào đang bật: gói game/code cấp phát qua Mica Agent nên chưa bán được. Đăng ký/bật node Mica Agent trước khi mở bán.`
        : 'Không đọc được sức khỏe Mica Agent (lỗi DB/bảng infra_nodes): chưa xác minh được node cấp phát. Kiểm tra DB rồi tải lại checklist.',
      agents
        ? `${s.enabledNodeCount} enabled node(s) but no enabled Mica Agent node: game/code plans provision through Mica Agent, so they cannot sell yet. Register/enable a Mica Agent node before selling.`
        : 'Could not read Mica Agent health (DB/infra_nodes error): provisioning capacity is unverified. Check the DB and reload the checklist.',
      '/admin/infrastructure/'));
  } else if (agents.up === 0) {
    checks.push(check('node', 'infra', 'block',
      'Node game (Mica Agent)', 'Game node (Mica Agent)',
      `${s.enabledNodeCount} node đang bật nhưng không agent nào khỏe (down ${agents.down}, degraded ${agents.degraded}, stale ${agents.stale}, unknown ${agents.unknown}). Kiểm tra agent/firewall trước khi mở bán.`,
      `${s.enabledNodeCount} enabled node(s) but no healthy agent (down ${agents.down}, degraded ${agents.degraded}, stale ${agents.stale}, unknown ${agents.unknown}). Check the agent/firewall before selling.`,
      '/admin/infrastructure/'));
  } else if (agents.down > 0 || agents.degraded > 0 || agents.stale > 0 || agents.unknown > 0) {
    // Hunt64: unknown (never probed) must not verdict OK either — a
    // node the scheduler never reached is unverified capacity.
    checks.push(check('node', 'infra', 'warn',
      'Node game (Mica Agent)', 'Game node (Mica Agent)',
      `${agents.up}/${agents.total} agent khỏe; còn down ${agents.down}, degraded ${agents.degraded}, stale ${agents.stale}, unknown ${agents.unknown}.`,
      `${agents.up}/${agents.total} agents healthy; down ${agents.down}, degraded ${agents.degraded}, stale ${agents.stale}, unknown ${agents.unknown} remain.`,
      '/admin/infrastructure/'));
  } else {
    checks.push(check('node', 'infra', 'ok',
      'Node game (Mica Agent)', 'Game node (Mica Agent)',
      `${agents.up}/${agents.total} agent khỏe, sẵn sàng cấp phát.`,
      `${agents.up}/${agents.total} agents healthy, ready to provision.`,
      '/admin/infrastructure/'));
  }

  /* ---- Ops: backup, SMTP, observability, manual drills ---- */
  if (!s.backupDirWritable) {
    checks.push(check('backup', 'ops', 'block',
      'Sao lưu', 'Backups',
      `Thư mục backup ${s.backupDir} không ghi được (hoặc thư mục cha không ghi được). Backup game/code và DB sẽ thất bại im lặng nếu mở bán bây giờ.`,
      `Backup directory ${s.backupDir} is not writable (or its parent is not). Game/code and DB backups would fail silently if you open sales now.`));
  } else if (!s.backupOffsiteConfigured) {
    checks.push(check('backup', 'ops', 'warn',
      'Sao lưu', 'Backups',
      `Thư mục backup ghi được (${s.backupDir}) nhưng chưa có MICAHOST_BACKUP_OFFSITE_CMD: bản sao chỉ nằm trên cùng đĩa panel. Cài hook rclone/restic (docs/deploy.md mục 5).`,
      `Backup directory is writable (${s.backupDir}) but MICAHOST_BACKUP_OFFSITE_CMD is unset: copies live only on the panel disk. Add an rclone/restic hook (docs/deploy.md section 5).`));
  } else if (!recentlyVerified(s.lastSuccessfulBackupAt, s.now ?? Date.now(), 48 * 60 * 60 * 1000)) {
    checks.push(check('backup', 'ops', 'warn',
      'Sao lưu', 'Backups',
      'Đã cấu hình thư mục backup + hook offsite nhưng chưa có backup thành công gần đây để chứng minh đường backup/offsite chạy thật — đã cấu hình, chưa verify.',
      'Backup directory + offsite hook are configured but no recent successful backup proves the backup/offsite path works — configured, not verified.'));
  } else {
    checks.push(check('backup', 'ops', 'ok',
      'Sao lưu', 'Backups',
      `Thư mục backup ghi được, đã có hook offsite và có backup thành công gần đây. Vẫn cần diễn tập restore (mục thủ công).`,
      'Backup directory is writable, the offsite hook is configured and a backup succeeded recently. A restore drill is still required (manual item).'));
  }

  const budget = s.emailBudget;
  if (s.smtpReady && budget && budget.criticalExhausted) {
    checks.push(check('smtp', 'ops', s.production ? 'block' : 'warn',
      'Email (SMTP)', 'Email (SMTP)',
      `Ngân sách email đã hết trong cửa sổ hiện tại (${budget.sentToday}/${budget.config.dailyLimit || '∞'} hôm nay, ${budget.sentThisMonth}/${budget.config.monthlyLimit || '∞'} tháng này — giới hạn nhà cung cấp như Resend Free 100/ngày): OTP quản trị/đặt lại mật khẩu không gửi được tới khi cửa sổ lăn qua. Mail thường/buổi quét đã bị giữ lại để dành phần dự trữ cho OTP, nhưng phần dự trữ cũng đã dùng hết.`,
      `Email budget is spent for the current window (${budget.sentToday}/${budget.config.dailyLimit || '∞'} today, ${budget.sentThisMonth}/${budget.config.monthlyLimit || '∞'} this month — provider cap such as Resend Free 100/day): admin OTP/password-reset mail cannot send until the rolling window frees budget. Normal/bulk mail is already held back behind the critical reserve, and the reserve is spent too.`,
      '/admin/settings/?tab=mail'));
  } else if (s.smtpReady && budget && budget.config.dailyLimit > 0
    && budget.sentToday >= Math.ceil(budget.config.dailyLimit * 0.8)) {
    checks.push(check('smtp', 'ops', 'warn',
      'Email (SMTP)', 'Email (SMTP)',
      `Đã dùng ${budget.sentToday}/${budget.config.dailyLimit} email hôm nay (giới hạn nhà cung cấp như Resend Free 100/ngày, còn ${budget.criticalRemainingToday} cho OTP/đặt lại mật khẩu; mail thường còn ${budget.nonCriticalRemainingToday} trước phần dự trữ OTP). Cân nhắc nâng gói email trước khi mở bán rộng.`,
      `Used ${budget.sentToday}/${budget.config.dailyLimit} emails today (provider cap such as Resend Free 100/day; ${budget.criticalRemainingToday} left for OTP/password-reset, normal mail has ${budget.nonCriticalRemainingToday} before the OTP reserve). Consider upgrading the email plan before wide launch.`,
      '/admin/settings/?tab=mail'));
  } else checks.push(s.smtpReady && recentlyVerified(s.smtpVerifiedAt, s.now ?? Date.now())
    ? check('smtp', 'ops', 'ok',
      'Email (SMTP)', 'Email (SMTP)',
      'SMTP đã cấu hình và có email gửi thành công gần đây (bằng chứng verify trong 7 ngày).',
      'SMTP is configured and a recent email was delivered successfully (verify evidence within 7 days).',
      '/admin/settings/?tab=mail')
    : s.smtpReady
    ? check('smtp', 'ops', 'warn',
      'Email (SMTP)', 'Email (SMTP)',
      'SMTP đã cấu hình nhưng chưa verify: chưa có email gửi thành công gần đây. Gửi email test / kiểm tra kết nối trong Cài đặt mail trước khi mở bán.',
      'SMTP is configured but not verified: no recently delivered email. Send a test email / verify the connection in Mail settings before selling.',
      '/admin/settings/?tab=mail')
    : check('smtp', 'ops', 'warn',
      'Email (SMTP)', 'Email (SMTP)',
      'Chưa cấu hình SMTP: khách quên mật khẩu sẽ không nhận được link đặt lại, email hóa đơn/waitlist không gửi. Cấu hình trước khi mở bán.',
      'SMTP is not configured: password-reset links, invoice and waitlist email will not send. Configure it before selling.',
      '/admin/settings/?tab=mail'));

  // Mandatory admin/staff OTP: SMTP is now on the admin sign-in path
  // even with the customer switch off, so no SMTP + any admin = nobody
  // can enter the admin area (fail closed) — a launch blocker, not a
  // warning. Unenrolled admins with working SMTP only warn: each
  // enrolls by entering the emailed code at next sign-in.
  if (s.adminOtpEmergencyDisabled) {
    checks.push(check('admin-otp', 'ops', 'block',
      'OTP quản trị bắt buộc', 'Mandatory admin OTP',
      'Kill-switch khẩn cấp MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE=1 đang bật trên máy chủ: OTP admin/nhân sự đang bị bỏ qua (mỗi lần bỏ qua đều ghi audit). Gỡ khỏi môi trường máy chủ ngay khi SMTP/hộp thư hoạt động lại, trước khi mở bán.',
      'The emergency kill-switch MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE=1 is set on the server: admin/staff OTP is being bypassed (every bypass is audit-logged). Remove it from the server environment as soon as SMTP/mailbox access works again, before selling.',
      '/admin/settings/#security'));
  } else if (!s.smtpReady && (s.adminCount > 0 || s.unenrolledAdminCount)) {
    checks.push(check('admin-otp', 'ops', 'block',
      'OTP quản trị bắt buộc', 'Mandatory admin OTP',
      `Admin/nhân sự luôn phải qua OTP qua email để vào khu vực quản trị, nhưng SMTP chưa cấu hình nên đăng nhập quản trị bị chặn (fail-closed)${s.unenrolledAdminCount ? `; ${s.unenrolledAdminCount} tài khoản quản trị chưa hoàn tất đăng ký OTP` : ''}. Cấu hình SMTP và gửi email test trước khi mở bán.`,
      `Admin/staff must always pass an emailed OTP to enter the admin area, but SMTP is not configured so admin sign-in fails closed${s.unenrolledAdminCount ? `; ${s.unenrolledAdminCount} admin account(s) have not completed OTP enrollment` : ''}. Configure SMTP and send a test email before selling.`,
      '/admin/settings/?tab=mail'));
  } else if (s.unenrolledAdminCount) {
    checks.push(check('admin-otp', 'ops', 'warn',
      'OTP quản trị bắt buộc', 'Mandatory admin OTP',
      `${s.unenrolledAdminCount} tài khoản quản trị/nhân sự chưa hoàn tất đăng ký OTP (email chưa xác minh). Mỗi tài khoản phải nhập mã gửi qua email ở lần đăng nhập tới trước khi vào khu vực quản trị — kiểm tra hộp thư của họ dùng được, hoặc nhờ quản trị tối cao khác reset trong Admin → Nhân sự.`,
      `${s.unenrolledAdminCount} admin/staff account(s) have not completed OTP enrollment (email not verified). Each must enter the emailed code at next sign-in before entering the admin area — make sure their mailbox works, or have another full admin reset them in Admin → Staff.`,
      '/admin/staff/'));
  } else if (s.adminCount > 0) {
    checks.push(check('admin-otp', 'ops', 'ok',
      'OTP quản trị bắt buộc', 'Mandatory admin OTP',
      'Mọi tài khoản quản trị/nhân sự đã hoàn tất đăng ký OTP; mỗi lần đăng nhập quản trị đều cần mã gửi qua email.',
      'Every admin/staff account has completed OTP enrollment; each admin sign-in needs the emailed code.',
      '/admin/settings/#security'));
  }

  checks.push(s.turnstileConfigured && recentlyVerified(s.turnstileVerifiedAt, s.now ?? Date.now())
    ? check('turnstile', 'ops', 'ok',
      'Chống bot đăng nhập/đăng ký', 'Login/register bot protection',
      'Turnstile đã cấu hình và đã verify gần đây.',
      'Turnstile is configured and recently verified.')
    : s.turnstileConfigured
    ? check('turnstile', 'ops', 'warn',
      'Chống bot đăng nhập/đăng ký', 'Login/register bot protection',
      'Turnstile đã cấu hình nhưng chưa verify: tự đăng ký/đăng nhập thử một lần để chắc chắn widget + secret khớp domain thật.',
      'Turnstile is configured but not verified: register/sign in once yourself to confirm the widget + secret match the real domain.')
    : check('turnstile', 'ops', 'warn',
      'Chống bot đăng nhập/đăng ký', 'Login/register bot protection',
      'Chưa cấu hình Turnstile: đăng nhập/đăng ký chỉ còn rate limit, và gói Free/promo tháng đầu/buổi đầu dễ bị tạo nhiều tài khoản để lấy lại. Bật trước khi công khai link.',
      'Turnstile is not configured: login/register rely on rate limits only, and the free tier / first-month / first-session promos are multi-account farmable. Enable it before sharing the link publicly.'));

  checks.push(s.metricsTokenSet
    ? check('observability', 'ops', 'ok',
      'Health/metrics cho monitor', 'Health/metrics for monitors',
      'Đã đặt token health/metrics: monitor ngoài đọc được /health chi tiết và /metrics (vẫn khóa với khách).',
      'Health/metrics token is set: external monitors can read detailed /health and /metrics (still locked for customers).')
    : check('observability', 'ops', 'warn',
      'Health/metrics cho monitor', 'Health/metrics for monitors',
      'Chưa đặt MICAHOST_METRICS_TOKEN/MICAHOST_HEALTH_TOKEN: /metrics chỉ admin xem, monitor ngoài không đọc được health chi tiết để cảnh báo.',
      'MICAHOST_METRICS_TOKEN/MICAHOST_HEALTH_TOKEN unset: /metrics is admin-only and external monitors cannot read detailed health for alerting.'));

  if (s.wakeMode !== undefined && !s.wakeMode) {
    checks.push(check('wake', 'ops', 'warn',
      'Wake-on-join (pay-by-play)', 'Wake-on-join (pay-by-play)',
      'MICAHOST_WAKE_MODE chưa đặt: server ngủ sẽ không tự thức khi người chơi vào. Đặt node/panel, hoặc off nếu chủ đích tắt.',
      'MICAHOST_WAKE_MODE is unset: sleeping servers will not wake on player join. Set node/panel, or off if intentionally disabled.'));
  } else if (s.wakeMode) {
    const wakeVerified = recentlyVerified(s.wakeVerifiedAt, s.now ?? Date.now());
    checks.push(check('wake', 'ops',
      s.wakeMode === 'off' ? 'off' : wakeVerified ? 'ok' : 'warn',
      'Wake-on-join (pay-by-play)', 'Wake-on-join (pay-by-play)',
      s.wakeMode === 'off' || wakeVerified
        ? `MICAHOST_WAKE_MODE=${s.wakeMode}.`
        : `MICAHOST_WAKE_MODE=${s.wakeMode} đã cấu hình nhưng chưa verify: vào game thử một server đang ngủ để chắc chắn proxy đánh thức được.`,
      s.wakeMode === 'off' || wakeVerified
        ? `MICAHOST_WAKE_MODE=${s.wakeMode}.`
        : `MICAHOST_WAKE_MODE=${s.wakeMode} is configured but not verified: join a sleeping server once to confirm the proxy wakes it.`));
  }
  // Ux6: when there is no Mica Agent node at all, the 'node' blocker
  // above already names the root cause and the fix — a second coverage
  // blocker for the same missing node double-counts it and (with infra
  // off) linked to a hidden page that redirects home. Coverage only
  // adds information once a node exists but misses location/RAM.
  const hasAgentNode = Boolean(s.agents && s.agents.total > 0);
  if (s.nodeCoverageOk === false && hasAgentNode) {
    checks.push(check('node-coverage', 'infra', 'block',
      'Node khớp gói đang xuất bản', 'Node coverage for published plans',
      `Node Mica Agent đang bật không phủ được gói game đã xuất bản: ${s.nodeCoverageDetailVi ?? s.nodeCoverageDetail ?? ''}.`,
      `Enabled Mica Agent nodes do not cover published game plans: ${s.nodeCoverageDetail ?? ''}.`,
      s.infraEnabled ? '/admin/infrastructure/' : '/admin/env/'));
  }
  if (s.lastSuccessfulBackupAt !== undefined) {
    // Stale = 2 missed daily cycles (default interval 24h). Before
    // prod3 this check stayed "ok" forever after one success, so a
    // silently broken backup scheduler never surfaced here.
    const backupAgeMs = s.lastSuccessfulBackupAt
      ? (s.now ?? Date.now()) - s.lastSuccessfulBackupAt
      : null;
    // Bughunt14: a future completed_at (clock skew / bad row) made the
    // backup look fresh forever.
    const backupStale = backupAgeMs !== null
      && (backupAgeMs > 48 * 60 * 60 * 1000 || backupAgeMs < -5 * 60 * 1000);
    checks.push(s.lastSuccessfulBackupAt && !backupStale
      ? check('backup-success', 'ops', 'ok',
        'Backup thành công gần nhất', 'Last successful backup',
        `Có backup service hoàn thành lúc ${new Date(s.lastSuccessfulBackupAt).toISOString()}. Vẫn cần diễn tập restore thủ công.`,
        `A service backup completed at ${new Date(s.lastSuccessfulBackupAt).toISOString()}. A manual restore drill is still required.`)
      : check('backup-success', 'ops', 'warn',
        'Backup thành công gần nhất', 'Last successful backup',
        s.lastSuccessfulBackupAt
          ? `Backup service thành công gần nhất đã từ ${new Date(s.lastSuccessfulBackupAt).toISOString()} (quá 48 giờ) — scheduler backup có thể đã hỏng im lặng. Kiểm tra Admin → Tự động hóa + log backup.create_failed.`
          : 'Chưa có backup service nào hoàn thành thành công trong DB — đường backup chưa được chứng minh chạy thật.',
        s.lastSuccessfulBackupAt
          ? `Last successful service backup was ${new Date(s.lastSuccessfulBackupAt).toISOString()} (over 48 hours ago) — the backup scheduler may have silently broken. Check Admin → Automation + backup.create_failed logs.`
          : 'No service backup has ever completed successfully in the DB — the backup path is unproven.'));
  }

  checks.push(check('manual-payment-test', 'money', 'manual',
    'Test thanh toán thật khoản nhỏ', 'Small real-money payment test',
    'Thủ công: tự mua một gói rẻ nhất bằng tiền thật, xác nhận webhook SePay tự kích hoạt, rồi hoàn tiền vào ví. Đừng mở bán công khai trước bước này.',
    'Manual: buy the cheapest plan yourself with real money, confirm the SePay webhook auto-activates it, then refund to wallet. Do not open public sales before this.'));
  checks.push(check('manual-restore-drill', 'ops', 'manual',
    'Diễn tập khôi phục backup', 'Backup restore drill',
    'Thủ công: khôi phục một bản backup DB + một backup game server vào máy/DB tạm và đăng nhập kiểm tra. Backup chưa từng restore = chưa có backup.',
    'Manual: restore one DB backup and one game-server backup into a scratch host/DB and log in to verify. A backup never restored is not a backup.'));
  checks.push(check('manual-smoke', 'ops', 'manual',
    'Smoke test sau deploy', 'Post-deploy smoke test',
    'Thủ công: bun run smoke -- https://<domain> từ máy ngoài (health, catalog, login, metrics khóa, wake 404, demo 404).',
    'Manual: bun run smoke -- https://<domain> from an outside machine (health, catalog, login, metrics locked, wake 404, demo 404).'));

  return checks;
}

export function summarizeLaunchChecks(checks: LaunchCheck[], production: boolean): LaunchReadiness {
  const counts: Record<LaunchStatus, number> = { ok: 0, warn: 0, block: 0, off: 0, manual: 0 };
  for (const entry of checks) counts[entry.status] += 1;
  /* Đợt 24: warn/manual remaining means NOT ready to sell — the old
     verdict said "ready" with manual drills outstanding. */
  const verdict: LaunchVerdict = !production || counts.block > 0
    ? 'blocked'
    : counts.warn > 0 || counts.manual > 0
      ? 'conditional'
      : 'ready';
  return { production, verdict, readyToSell: verdict === 'ready', counts, checks };
}

/* ------------------------------------------------------------------ */
/* Snapshot collection from env + DB + existing readiness helpers      */
/* ------------------------------------------------------------------ */

function countQuery(errors: string[], label: string, sql: string): number {
  try {
    return database().query<{ count: number }, []>(sql).get()?.count ?? 0;
  } catch {
    // L4: a failed count is unknown, not zero — record it so the
    // verdict blocks instead of reporting demo/admin/node data as OK.
    errors.push(label);
    return 0;
  }
}

function settingSaved(
  errors: string[], label: string, key: string, knownKeys: string[],
): boolean {
  try {
    const row = database()
      .query<{ value: string }, [string]>('SELECT value FROM shop_settings WHERE key = ?')
      .get(key);
    if (!row) return false;
    // L5: row existence is not "saved" — invalid JSON falls back to
    // defaults at runtime, so it must not count. Bughunt26: a JSON
    // object with only unknown keys also merges to pure defaults, so
    // it must not verdict "config reviewed" either.
    const parsed = JSON.parse(row.value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    return Object.keys(parsed as Record<string, unknown>)
      .some((k) => knownKeys.includes(k));
  } catch {
    errors.push(label);
    return false;
  }
}

function lineState(errors: string[], line: 'game' | 'code', all?: ReturnType<typeof listPublishCandidates>): LaunchLineState {
  try {
    const candidates = (all ?? listPublishCandidates()).filter((c) => c.line === line);
    return {
      // L5: published means actually orderable (price + location +
      // pinned provision image), not merely enabled.
      published: candidates.filter((c) => c.enabled && !c.isTemplate
        && c.priceVnd !== null && c.priceVnd > 0
        && c.locations.length > 0
        && c.imagePin !== null && c.imagePin.kind !== 'floating'
        && !c.blockReason).length,
      drafts: candidates.filter((c) => !c.enabled && !c.blockReason).length,
      blocked: candidates.filter((c) => !c.enabled && c.blockReason).length,
    };
  } catch {
    errors.push(`catalog ${line}`);
    return { published: 0, drafts: 0, blocked: 0 };
  }
}

function imagePinning(errors: string[]): { publishedUnpinned: string[]; draftUnpinned: number } {
  const publishedUnpinned: string[] = [];
  let draftUnpinned = 0;
  try {
    const rows = database().query<
      { name: string; enabled: number; is_template: number; provision_config: string | null }, []
    >(`SELECT name, enabled, is_template, provision_config FROM catalog_products
       WHERE panel_type IN ('game', 'code') AND id NOT LIKE 'custom-%'
         AND name NOT LIKE 'DEMO %'`).all();
    for (const row of rows) {
      let image = '';
      try {
        const prov = JSON.parse(row.provision_config ?? '{}') as Record<string, unknown>;
        image = String(prov.dockerImage ?? prov.image ?? '');
      } catch { /* unparseable config: no image to pin */ }
      if (!image || isPinnedDockerImage(image)) continue;
      if (row.enabled === 1 && row.is_template !== 1) publishedUnpinned.push(`${row.name} (${image})`);
      else draftUnpinned += 1;
    }
  } catch { errors.push('image pinning (catalog_products)'); }
  return { publishedUnpinned, draftUnpinned };
}

function backupDirWritable(dir: string): boolean {
  // Backups mkdir -p the artifact path, so a missing dir is fine as long
  // as the nearest existing ancestor is writable.
  let target = dir;
  while (!existsSync(target)) {
    const parent = dirname(target);
    if (parent === target) return false;
    target = parent;
  }
  try {
    accessSync(target, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const DEMO_FLAG_KEYS = ['MICAHOST_DEMO_MODE', 'TEST_MODE', 'MICAHOST_ALLOW_SEPAY_TEST', 'MICAHOST_CARD_MOCK', 'MICAHOST_OVH_MOCK'];
const isOn = (env: Record<string, string | undefined>, key: string) =>
  ['1', 'true', 'yes'].includes((env[key] ?? '').trim().toLowerCase());

/** L5: healthy-agent presence is not enough — enabled mica-agent nodes
 *  must cover the locations and RAM of published game plans. */
function nodeCoverage(errors: string[], all?: ReturnType<typeof listPublishCandidates>): { nodeCoverageOk: boolean; nodeCoverageDetail: string; nodeCoverageDetailVi: string } {
  try {
    const published = (all ?? listPublishCandidates()).filter((c) => c.line === 'game' && c.enabled
      && !c.isTemplate && c.priceVnd !== null && c.priceVnd > 0 && c.locations.length > 0
      && c.imagePin !== null && c.imagePin.kind !== 'floating' && !c.blockReason);
    if (!published.length) return { nodeCoverageOk: true, nodeCoverageDetail: '', nodeCoverageDetailVi: '' };
    const nodes = database().query<{ location: string; ram_gb: number; agent_status: string | null }, []>(
      "SELECT location, ram_gb, agent_status FROM infra_nodes WHERE enabled = 1 AND driver = 'mica-agent'",
    ).all();
    // Bughunt26: placement matches locations case-insensitively, and a
    // blank-location node covers no named location (it previously
    // passed coverage while provisioning silently fell back to it).
    // Bughunt27: coverage is per-location — placement stays in the
    // declared location when any node declares it, so a big node in
    // Frankfurt never covers a 16GB Singapore plan, and a down /
    // degraded agent (Docker ping failed / unsupported version)
    // covers nothing even when another location's agent is up.
    // 'unknown' (not probed yet) still counts: the node check above
    // blocks until at least one agent is up, and the scheduler
    // probes on boot.
    const norm = (loc: string) => loc.trim().toLowerCase();
    const usable = nodes.filter((n) => n.agent_status !== 'down' && n.agent_status !== 'degraded');
    const maxRamByLocation = new Map<string, number>();
    for (const node of usable) {
      const loc = norm(node.location);
      if (!loc) continue;
      maxRamByLocation.set(loc, Math.max(maxRamByLocation.get(loc) ?? 0, node.ram_gb || 0));
    }
    const problems: string[] = [];
    const problemsVi: string[] = [];
    if (!nodes.length) {
      problems.push('no enabled mica-agent node');
      problemsVi.push('chưa có node Mica Agent nào đang bật');
    }
    // Largest published plan per location must fit a usable node
    // in that same location.
    const needByLocation = new Map<string, { label: string; ramGb: number }>();
    for (const plan of published) {
      for (const loc of plan.locations) {
        const key = norm(loc);
        const current = needByLocation.get(key);
        if (!current || (plan.ramGb ?? 0) > current.ramGb) {
          needByLocation.set(key, { label: loc, ramGb: plan.ramGb ?? 0 });
        }
      }
    }
    for (const [key, need] of needByLocation) {
      const maxNodeRam = maxRamByLocation.get(key);
      if (maxNodeRam === undefined) {
        problems.push(`no usable node in: ${need.label}`);
        problemsVi.push(`chưa có node dùng được ở: ${need.label}`);
      } else if (need.ramGb > 0 && maxNodeRam <= 0) {
        problems.push(`enabled mica-agent node RAM is unknown (0GB) in: ${need.label}`);
        problemsVi.push(`chưa biết RAM của node Mica Agent đang bật (0GB) ở: ${need.label}`);
      } else if (need.ramGb > maxNodeRam) {
        problems.push(`largest published plan in ${need.label} ${need.ramGb}GB > largest usable node there ${maxNodeRam}GB`);
        problemsVi.push(`gói đã xuất bản lớn nhất ở ${need.label} ${need.ramGb}GB > node dùng được lớn nhất ở đó ${maxNodeRam}GB`);
      }
    }
    return { nodeCoverageOk: problems.length === 0, nodeCoverageDetail: problems.join('; '), nodeCoverageDetailVi: problemsVi.join('; ') };
  } catch {
    errors.push('node coverage');
    return { nodeCoverageOk: false, nodeCoverageDetail: 'unreadable', nodeCoverageDetailVi: 'không đọc được dữ liệu node' };
  }
}

export function collectLaunchSnapshot(
  env: Record<string, string | undefined> = process.env,
): LaunchSnapshot {
  const validation = validateProductionEnv(env);
  const snapshotErrors: string[] = [];
  let quota: Pick<QuotaState, 'config' | 'quotaRamGb' | 'remainingRamGb' | 'full'>;
  try {
    const state = quotaState();
    quota = {
      config: state.config,
      quotaRamGb: state.quotaRamGb,
      remainingRamGb: state.remainingRamGb,
      full: state.full,
    };
  } catch {
    snapshotErrors.push('quota');
    quota = {
      config: {
        nodeRamGb: 0, hostReserveRamGb: 0, quotaPercent: 0,
        waitlistHoldHours: 48, waitlistNotifyMode: 'auto', freePoolPercentOfNode: 5,
      },
      quotaRamGb: 0,
      remainingRamGb: 0,
      full: true,
    };
  }
  const images = imagePinning(snapshotErrors);
  const backup = backupConfig();
  const ovh = readOvhApiConfig(env);
  // L14: publish candidates computed once, shared by line/coverage.
  let publishCandidates: ReturnType<typeof listPublishCandidates> | undefined;
  try { publishCandidates = listPublishCandidates(); } catch { snapshotErrors.push('catalog'); }
  const snapshot: LaunchSnapshot = {
    production: isProductionEnv(env),
    snapshotErrors,
    envErrors: validation.errors,
    envWarnings: validation.warnings,
    demoFlagsOn: DEMO_FLAG_KEYS.filter((key) => isOn(env, key)),
    // L5: only a non-banned FULL admin can do launch/pricing/card/env
    // actions — limited staff must not make this check pass.
    adminCount: countQuery(snapshotErrors, 'admin count',
      "SELECT COUNT(*) AS count FROM accounts WHERE role = 'admin' AND staff_role_id IS NULL AND COALESCE(banned_at, 0) <= 0"),
    adminPasswordEnvSet: Boolean((env.MICAHOST_ADMIN_PASSWORD ?? '').trim()),
    demoAccountCount: countQuery(snapshotErrors, 'demo accounts',
      `SELECT COUNT(*) AS count FROM accounts
       WHERE LOWER(email) LIKE '%@micahost.demo' OR LOWER(email) LIKE '%@example.%'
          OR LOWER(email) LIKE 'demo@%'`,
    ),
    demoProductEnabledCount: countQuery(snapshotErrors, 'demo products',
      `SELECT COUNT(*) AS count FROM catalog_products
       WHERE enabled = 1 AND (id = 'micahost-demo-vps' OR name LIKE 'DEMO %')`,
    ),
    legacyDemoOrderCount: countQuery(snapshotErrors, 'legacy demo orders',
      `SELECT COUNT(*) AS count FROM orders
       WHERE product_id = 'micahost-demo-vps' OR product_name LIKE 'DEMO %'`,
    ),
    payments: { ...getPaymentAvailability(), cardKind: cardTopupAvailability(env).kind },
    pricingConfigSaved: settingSaved(snapshotErrors, 'pricing config', PRICING_CONFIG_KEY, Object.keys(DEFAULT_PRICING_CONFIG)),
    publishConfigSaved: settingSaved(snapshotErrors, 'publish config', PUBLISH_CONFIG_KEY, Object.keys(DEFAULT_PUBLISH_CONFIG)),
    quota,
    gameLine: lineState(snapshotErrors, 'game', publishCandidates),
    codeLine: lineState(snapshotErrors, 'code', publishCandidates),
    publishedUnpinnedImages: images.publishedUnpinned,
    draftUnpinnedImageCount: images.draftUnpinned,
    infraEnabled: ovhInfraEnabled(env),
    ovhConfigured: ovh !== null,
    ovhAllowOrder: ovh?.allowOrder ?? false,
    enabledNodeCount: countQuery(snapshotErrors, 'enabled nodes',
      'SELECT COUNT(*) AS count FROM infra_nodes WHERE enabled = 1'),
    agents: summarizeAgentHealth(database(), Date.now()),
    backupDir: backup.dir,
    backupDirWritable: backupDirWritable(backup.dir),
    backupOffsiteConfigured: Boolean(backup.offsiteCmd),
    smtpReady: emailDeliveryReady(),
    emailBudget: (() => { try { return emailBudgetUsage(); } catch { snapshotErrors.push('email budget'); return null; } })(),
    smtpVerifiedAt: (() => {
      try {
        return database().query<{ t: number | null }, []>(
          "SELECT MAX(created_at) AS t FROM email_logs WHERE status = 'sent'",
        ).get()?.t ?? null;
      } catch { return null; }
    })(),
    unenrolledAdminCount: (() => { try { return countUnenrolledAdmins(); } catch { snapshotErrors.push('admin OTP enrollment'); return 0; } })(),
    adminOtpEmergencyDisabled: adminOtpEmergencyDisabled(env),
    metricsTokenSet: (env.MICAHOST_METRICS_TOKEN ?? '').trim().length >= 16 || (env.MICAHOST_HEALTH_TOKEN ?? '').trim().length >= 16,
    turnstileConfigured: Boolean((env.TURNSTILE_SITE_KEY ?? '').trim() && (env.TURNSTILE_SECRET_KEY ?? '').trim()),
    wakeMode: (env.MICAHOST_WAKE_MODE ?? '').trim().toLowerCase(),
    lastSuccessfulBackupAt: (() => {
      try {
        return database().query<{ t: number | null }, []>(
          "SELECT MAX(completed_at) AS t FROM service_backups WHERE status = 'ready'",
        ).get()?.t ?? null;
      } catch { return null; }
    })(),
    agePolicy: readAgeGateConfig(env),
    now: Date.now(),
    ...nodeCoverage(snapshotErrors, publishCandidates),
  };
  return snapshot;
}

let launchReadinessCache: { at: number; value: LaunchReadiness } | null = null;

export function collectLaunchReadiness(
  env: Record<string, string | undefined> = process.env,
): LaunchReadiness {
  try {
    const snapshot = collectLaunchSnapshot(env);
    const value = summarizeLaunchChecks(buildLaunchChecks(snapshot), snapshot.production);
    // Bughunt23: a fresh collect (launch section) seeds the TTL
    // cache, so the dashboard/sidebar stop showing a blocker the
    // admin just fixed for up to another TTL. Default env only —
    // a caller-supplied env must not poison the shared cache.
    if (env === process.env) launchReadinessCache = { at: Date.now(), value };
    return value;
  } catch {
    // Collected for the sidebar badge on every full-admin page (L3):
    // a collection failure must surface as a blocker, never 500 the
    // whole admin or silently verdict ready.
    const production = isProductionEnv(env);
    return summarizeLaunchChecks([check('snapshot', 'core', 'block',
      'Đọc dữ liệu checklist', 'Checklist data reads',
      'Không thu thập được dữ liệu checklist (lỗi DB/cấu hình). Kiểm tra log panel và DB rồi tải lại.',
      'Could not collect checklist data (DB/config error). Check the panel log and DB, then reload.')], production);
  }
}

/**
 * TTL-cached readiness for the sidebar blocker badge on admin
 * sections other than dashboard/launch (perf 2026-12-27): full
 * collection re-reads publish candidates + quota (~25ms seeded) on
 * every full-admin page. The badge may lag an admin fix by up to
 * the TTL; dashboard and launch sections collect fresh.
 */
export function collectLaunchReadinessCached(ttlMs = 30_000): LaunchReadiness {
  const now = Date.now();
  // Bughunt23: clock-step guard (a backwards jump otherwise served
  // the cache until wall time caught up) and never cache the
  // snapshot-failure verdict — a transient DB lock must not pin a
  // blocker badge for the whole TTL. collectLaunchReadiness seeds
  // the cache itself on success.
  if (launchReadinessCache && now >= launchReadinessCache.at
    && now - launchReadinessCache.at < ttlMs) {
    return launchReadinessCache.value;
  }
  const value = collectLaunchReadiness();
  if (value.checks.length === 1 && value.checks[0].id === 'snapshot') {
    launchReadinessCache = null;
  }
  return value;
}
