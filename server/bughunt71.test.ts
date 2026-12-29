import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Hunt71 (2026-12-28): adversarial data-sharing truth vs code. Comp38
// published provider categories, but the per-recipient payloads had
// drifted from code: the card gateway receives the full serial+PIN
// (not "transaction references"), PayPal/NOWPayments receive amount +
// invoice ref + product/service name, SePay is inbound-only, SMTP
// receives subject+content (privacy said recipient only), Turnstile
// loads in the browser (Cloudflare sees IP + browser info), Modrinth
// receives search terms (not only installs), and whole recipients
// were missing: Hangar legacy update-check/recipe installs, URL-source
// artifact hosts, egg-installer publisher/CDN downloads, container
// registries, DirectAdmin (customer email + domain + initial
// password), Proxmox SSH public key/hostname, and the env-gated
// Discord wake webhook (server name to Micahost's channel), which
// also contradicted FAQ q19's flat "no outbound webhooks". Payment
// webhook raw payloads are stored in the gateway ledger with no
// published deletion date; privacy section 1/3 now say so. No DPA or
// named subprocessor list was built (feature freeze).
describe('hunt71 data-sharing copy matches code payloads', () => {
  test('code facts the copy now names', () => {
    const card = read('server/card-topup.ts');
    expect(card).toContain('serial: input.serial');
    expect(card).toContain('code: input.pin');
    const payments = read('server/payments.ts');
    expect(payments).toContain('order_description: `Micahost ${invoice.number} - ${invoice.product_name}`');
    expect(payments).toContain('description: `Micahost ${invoice.number} - ${invoice.product_name}`');
    expect(payments).toContain('rawPayload: JSON.stringify(payload)');
    // SePay is webhook-inbound only: no outbound fetch to SePay.
    expect(payments).not.toMatch(/fetch\([^)]*sepay/i);
    expect(read('server/shop/wake-link.ts')).toContain('MICAHOST_DISCORD_WAKE_WEBHOOK_URL');
    expect(read('server/directadmin.ts')).toContain('email: input.customerEmail');
    expect(read('server/proxmox.ts')).toContain("params.set('sshkeys'");
    expect(read('server/modpack-installer.ts')).toContain('buildHangarVersionsUrl');
    expect(read('server/modpack-installer.ts')).toContain('query,');
    expect(read('src/components/TurnstileWidget.astro'))
      .toContain('https://challenges.cloudflare.com/turnstile/v0/api.js');
    expect(read('server/shop/dns-provider.ts')).toContain('micahost-game-subdomain service=');
    expect(read('server/oauth.ts')).toContain("scope: 'openid email profile'");
    expect(read('server/oauth.ts')).toContain("scope: 'identify email'");
  });

  test('privacy section 4 + FAQ a29 publish the payloads VI+EN', () => {
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    for (const s of [legalVi, vi]) {
      expect(s).toContain('số serial và mã PIN');
      expect(s).toContain('chỉ lưu bản băm và 4 ký tự cuối');
      expect(s).toContain('NOWPayments');
      expect(s).toContain('không gửi dữ liệu tài khoản của bạn cho SePay');
      expect(s).toContain('tiêu đề và nội dung email');
      expect(s).toContain('kết nối thẳng tới Cloudflare');
      expect(s).toContain('từ khóa tìm kiếm');
      expect(s).toContain('Hangar');
      expect(s).toContain('DirectAdmin');
      expect(s).toContain('thông báo đánh thức server tự ngủ');
      expect(s).toContain('khóa SSH công khai và hostname');
      expect(s).not.toContain('nhận tham chiếu giao dịch để đối soát');
    }
    for (const s of [legalEn, en]) {
      expect(s).toContain('card serial and PIN');
      expect(s).toContain('only a hash and the last 4 characters');
      expect(s).toContain('NOWPayments');
      expect(s).toContain('does not send your account data to SePay');
      expect(s).toContain('subject and content of emails');
      expect(s).toContain('connects directly to Cloudflare');
      expect(s).toContain('search terms');
      expect(s).toContain('Hangar');
      expect(s).toContain('DirectAdmin');
      expect(s).toContain('auto-sleep wake notification');
      expect(s).toContain('SSH public key and hostname');
      expect(s).not.toContain('receives transaction references for reconciliation');
    }
    // Section 1/3: gateway webhook data collected + ledger retention.
    expect(legalVi).toContain('dữ liệu giao dịch cổng thanh toán báo về');
    expect(legalVi).toContain('Dữ liệu webhook gốc của cổng thanh toán');
    expect(legalVi).toContain('được xóa sau 180 ngày');
    expect(legalEn).toContain('transaction data payment gateways report back');
    expect(legalEn).toContain('Raw payment-gateway webhook data');
    expect(legalEn).toContain('scrubbed after 180 days');
  });

  test('webhook claims are qualified as customer-configured everywhere', () => {
    expect(read('src/lib/locales/vi.ts')).toContain('chưa có webhook do khách tự cấu hình gửi ra khi server bật/tắt');
    expect(read('src/lib/locales/en.ts')).toContain('no customer-configured outbound webhooks fire');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('chưa có webhook do khách tự cấu hình gửi ra');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('no customer-configured outbound webhooks');
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('no customer-configured outbound webhooks when the server starts');
    expect(panel).toContain('chưa có webhook do khách tự cấu hình gửi ra khi server bật');
    expect(panel).not.toContain('and no outbound webhooks when the server starts');
  });
});
