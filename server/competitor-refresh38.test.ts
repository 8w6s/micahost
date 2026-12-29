import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Comp38 (2026-12-28): subprocessors / data processing (DPA).
// Absence verified first: FAQ q1-q28, terms/privacy/refund/SLA/contact
// and public copy had no subprocessor list, no DPA, no age/minor rule,
// no chargeback wording; data residency is partly answered (q6
// Singapore, q25 region), custom-domain/SSL already surfaces in the
// panel, scheduled backups are already in legal (auto 24h, keep 3),
// server cloning has no customer surface to describe honestly beyond
// .micasnap (already published). Age/minor and chargeback need a
// policy decision; subprocessors is publishable from code truth alone
// as an honest absence + the provider categories privacy section 4
// already names, without naming uncontracted providers.
// Competitors publish it: GameHostCloud DPA (updated 2026-10-20,
// crawl 2d) names Stripe/NOWPayments/UpCloud/OVHcloud/Vultr/
// Cloudflare/Resend by category and offers a named list with legal
// entity + location on request. Hostinger's DPA Appendix 3 lists 8
// named subprocessors (read 2026-11-09 via registry, crawl 1d).
// Cloudteam VN DPA (effective 2026-01-01, crawl 1d) promises an
// up-to-date list, prior written notice and a chance to object.
// Micahost truth: NO /dpa or subprocessor page, NO named list, NO
// template DPA, NO change-notice/objection commitment, NO published
// signed processing contracts. Integrations are env-gated categories:
// payment gateways (SePay/card/PayPal/crypto), SMTP, Cloudflare
// Turnstile + DNS, Discord/Google OAuth, Modrinth downloads, node
// infrastructure, optional offsite backup destination.
describe('comp38 subprocessor/DPA truth anchored to code', () => {
  test('no DPA/subprocessor page; the integrations q29 names exist and are gated', () => {
    expect(existsSync(join(root, 'src/pages/dpa'))).toBe(false);
    expect(existsSync(join(root, 'src/pages/subprocessors'))).toBe(false);
    expect(existsSync(join(root, 'public/dpa.html'))).toBe(false);
    const payments = read('server/payment-availability.ts');
    expect(payments).toContain('sepay');
    expect(payments).toContain('crypto');
    expect(payments).toContain('paypal');
    const oauth = read('server/oauth.ts');
    expect(oauth).toContain("'google' | 'discord'");
    expect(oauth).toContain('GOOGLE_CLIENT_ID');
    expect(oauth).toContain('DISCORD_CLIENT_ID');
    expect(read('server/shop/dns-provider.ts')).toContain('api.cloudflare.com');
    expect(existsSync(join(root, 'src/components/TurnstileWidget.astro'))).toBe(true);
    expect(read('server/modpack-installer.ts')).toContain('api.modrinth.com');
    // Offsite backup is an operator-configured hook, not a named vendor.
    expect(read('server/service-backups.ts')).toContain('MICAHOST_BACKUP_OFFSITE_CMD');
    const env = read('server/env-validation.ts');
    expect(env).toContain('MICAHOST_SMTP_URL');
    expect(env).toContain('MICAHOST_CARD_PROVIDER_URL');
  });

  test('FAQ q29 + privacy section 4 publish the truth VI+EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('Micahost có danh sách subprocessor hay DPA không?');
    expect(vi).toContain('chưa có danh sách subprocessor (bên xử lý phụ) công khai nêu tên pháp nhân');
    expect(vi).toContain('chưa có thỏa thuận xử lý dữ liệu (DPA) mẫu để tải hay ký');
    expect(vi).toContain('chưa cam kết báo trước hay cho bạn phản đối khi thêm hoặc thay nhà cung cấp');
    expect(vi).toContain('Cloudflare DNS khi bạn dùng subdomain của Micahost');
    expect(vi).toContain('đích đó hiện chưa được nêu tên công khai');
    expect(vi).toContain('link đã điền sẵn thẻ [Dữ liệu] ở tiêu đề');
    expect(en).toContain('Does Micahost have a subprocessor list or a DPA?');
    expect(en).toContain('has no public subprocessor list naming each provider');
    expect(en).toContain('no template data processing agreement (DPA) to download or sign');
    expect(en).toContain('no commitment to give advance notice or a right to object');
    expect(en).toContain('Cloudflare DNS, when you use a Micahost subdomain');
    expect(en).toContain('that destination is not publicly named today');
    expect(en).toContain('pre-fills the [Data] subject tag');
    // a24 filter count stays truthful after q29 lands.
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q29, m.landing.faq.a29]');
    expect(index).toContain('href="#faq-q29"');
    // Privacy section 4 no longer omits DNS/OAuth/offsite categories
    // and points at the FAQ instead of implying a named list exists.
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalVi).toContain('bản ghi DNS được tạo qua Cloudflare DNS');
    expect(legalVi).toContain('chưa công bố danh sách subprocessor nêu tên từng nhà cung cấp');
    expect(legalVi).toContain('/faq/#faq-q29');
    expect(legalEn).toContain('the DNS record is created through Cloudflare DNS');
    expect(legalEn).toContain('has not published a subprocessor list naming each provider');
    expect(legalEn).toContain('/faq/#faq-q29');
  });
});
