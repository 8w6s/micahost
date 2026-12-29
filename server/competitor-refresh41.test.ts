import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Comp41 (2026-12-28): custom domain + HTTPS/SSL.
// Absence verified first: FAQ q1-q31 + legal never answer custom
// domain/SSL (a16 covers the free game subdomain + host:port only);
// the customer panel already had a domain-request form with sparse
// copy, and HostingPanel wrongly said SSL updates automatically.
// Age/minor and chargeback/dispute still have no wording anywhere
// and need a policy decision; scheduled-backup choice is answered
// in a18. Custom domain truth is publishable from code alone.
// Competitors (public, crawl dates from search index): Hostd FAQ
// says own domain yes + free subdomain on every server (crawl <1h);
// Minesite Starter includes custom domain + free SSL provisioned
// 15-60 min after DNS (crawl 1h); BNIX VN hosting advertises free
// Let's Encrypt SSL + addon domains by plan (crawl 22h); CloudFly
// free student hosting auto-provisions Let's Encrypt (crawl 21h);
// PepeHost/HumbleServers document self-serve A+SRV records for a
// Minecraft custom domain, Bedrock has no SRV (crawl 12h).
// Micahost truth (server/shop/domains.ts): request row only —
// active service, caps 20/account + 10/service, sensitive ports
// blocked, TXT ownership (_micahost-verify.<domain>), unverified
// claim expires 48h, first verified wins, re-verify after 30 days
// (TXT gone = back to pending + ssl pending). No code creates a
// proxy route or issues/renews a certificate; ssl_status is set
// by an admin only, and only to active for verified domains.
// Deleting a request does not remove host proxy/cert config.
describe('comp41 custom domain/SSL truth anchored to code', () => {
  test('domain code is request+TXT only; panel copy no longer promises auto SSL', () => {
    const domains = read('server/shop/domains.ts');
    expect(domains).toContain('MAX_DOMAINS_PER_ACCOUNT = 20');
    expect(domains).toContain('MAX_DOMAINS_PER_SERVICE = 10');
    expect(domains).toContain('DOMAIN_CLAIM_TTL_MS = 48 * 60 * 60 * 1000');
    expect(domains).toContain('DOMAIN_REVERIFY_AFTER_MS = 30 * 86_400_000');
    expect(domains).toContain('_micahost-verify.${row.domain}');
    expect(domains).toContain("row.verification_status !== 'verified'");
    const hosting = read('src/components/HostingPanel.astro');
    expect(hosting).not.toContain('SSL status updates automatically');
    expect(hosting).toContain('HTTPS is configured manually by Micahost');
    expect(hosting).toContain('href="/faq/#faq-q32"');
    const customer = read('src/components/CustomerWorkspace.astro');
    expect(customer).toContain('c.domains.faqNote');
    expect(customer).toContain('href="/faq/#faq-q32"');
    expect(read('src/lib/locales/customer-vi.ts')).toContain(
      'chưa tự cấp chứng chỉ',
    );
    expect(read('src/lib/locales/customer-en.ts')).toContain(
      'certificates are not issued automatically yet',
    );
  });

  test('FAQ q32 publishes the truth VI+EN with chip and count', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('Gắn tên miền riêng và HTTPS/SSL hoạt động thế nào?');
    expect(vi).toContain('cấu hình reverse proxy và chứng chỉ SSL thủ công ngoài panel');
    expect(vi).toContain('chưa tự cấp hay tự gia hạn chứng chỉ một chạm');
    expect(vi).toContain('yêu cầu chưa xác minh hết hạn sau 48 giờ');
    expect(vi).toContain('kiểm tra lại sau 30 ngày');
    expect(vi).toContain('không thay địa chỉ vào game');
    expect(vi).toContain('link đã điền sẵn thẻ [Tên miền] ở tiêu đề');
    expect(en).toContain('How do custom domains and HTTPS/SSL work?');
    expect(en).toContain('configures the reverse proxy and SSL certificate manually');
    expect(en).toContain('no one-click AutoSSL');
    expect(en).toContain('an unverified request expires after 48 hours');
    expect(en).toContain('re-checks after 30 days');
    expect(en).toContain('does not replace the join address');
    expect(en).toContain('pre-fills the [Domain] subject tag');
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q32, m.landing.faq.a32]');
    expect(index).toContain('href="#faq-q32"');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('"/faq/#faq-q32"');
    expect(read('src/lib/locales/legal-en.ts')).toContain('"/faq/#faq-q32"');
  });
});
