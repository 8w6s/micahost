import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDomainTicketSubject } from './support-notifications';
import { en } from '../src/lib/locales/en';
import { vi } from '../src/lib/locales/vi';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX41 (2026-12-28): mobile comprehension of custom domain/SSL, after
// comp41 (FAQ q32 truth: request + TXT verify, manual proxy/HTTPS, no
// AutoSSL, 20/10 caps, 48h claim, 30-day re-check, game join address
// separate) and hunt74 (transient DNS keeps verified status, SSL
// active needs fresh TXT + active service, token rotates on TXT loss,
// micahost.space reserved, HostingPanel TXT/verify parity).
// Friction measured in Chrome at 390/320px before the fix: FAQ a32 was
// 7 wall paragraphs (longest 566 chars VI / 665 EN, up to 458px tall
// at 320px EN) with the 4 steps buried in one numbered run-on; the
// customer domains page and HostingPanel showed a pending TXT as one
// inline code run with no 48h/keep-TXT/30-day explanation, verified
// and stale rows said nothing at all (the stale row just grew a
// Verify button), the HTTPS badge had no next step, the FAQ link was
// a 17-18px target, customer-domain action buttons were 30px, the
// generic ws-table kept a 640px min-width so TXT/actions sat off a
// phone screen, and the [Tên miền]/[Domain] ticket prefill had none
// of the point-of-writing guidance security (ux35), accessibility
// (ux36), data (ux38), performance (ux39) and clone (ux40) get.
// Truth unchanged: manual proxy/HTTPS only, no domain sale/DNS
// management, transient DNS keeps verified status.
describe('ux41 custom domain/SSL comprehension', () => {
  test('domain subject detection follows the published tag, not bare mentions', () => {
    expect(isDomainTicketSubject('[Tên miền] shop.ten-mien-cua-ban.vn — HTTPS chờ cấu hình')).toBe(true);
    expect(isDomainTicketSubject('[Domain] shop.your-domain.com — HTTPS pending')).toBe(true);
    expect(isDomainTicketSubject('[SSL] Chứng chỉ chưa chạy')).toBe(true);
    expect(isDomainTicketSubject('Tên miền riêng cho web của tôi')).toBe(true);
    expect(isDomainTicketSubject('Custom domain for my app')).toBe(true);
    expect(isDomainTicketSubject('HTTPS vẫn chờ cấu hình')).toBe(true);
    // A bare generic opener or a mid-subject mention is a normal
    // support subject; it must not hijack the form guide.
    expect(isDomainTicketSubject('Tên miền của tôi hết hạn ở nhà đăng ký')).toBe(false);
    expect(isDomainTicketSubject('Domain transfer bị lỗi')).toBe(false);
    expect(isDomainTicketSubject('Muốn gắn domain riêng cho server')).toBe(false);
    expect(isDomainTicketSubject('Server bị lag khi đông người')).toBe(false);
    expect(isDomainTicketSubject('[Nhân bản] Server Minecraft')).toBe(false);
  });

  test('FAQ a32 scans as short paragraphs with numbered steps VI+EN', () => {
    for (const a32 of [vi.landing.faq.a32, en.landing.faq.a32]) {
      const paras = a32.split(/\n\n+/);
      expect(paras.length).toBeGreaterThanOrEqual(20);
      for (const para of paras) expect(para.length).toBeLessThanOrEqual(360);
    }
    expect(vi.landing.faq.a32).toContain('Bước 1: gửi yêu cầu tên miền');
    expect(vi.landing.faq.a32).toContain('Bước 2: thêm bản ghi TXT _micahost-verify.');
    expect(vi.landing.faq.a32).toContain('Bước 3: trỏ bản ghi A');
    expect(vi.landing.faq.a32).toContain('Bước 4: chờ Micahost cấu hình proxy và SSL thủ công');
    expect(en.landing.faq.a32).toContain('Step 1: send the domain request');
    expect(en.landing.faq.a32).toContain('Step 2: add the TXT record _micahost-verify.');
    expect(en.landing.faq.a32).toContain('Step 3: point the A record');
    expect(en.landing.faq.a32).toContain('Step 4: wait for Micahost to configure the proxy and SSL manually');
    // Truth anchors survive the split (comp41/hunt74).
    expect(vi.landing.faq.a32).toContain('chưa tự cấp hay tự gia hạn chứng chỉ một chạm');
    expect(vi.landing.faq.a32).toContain('yêu cầu chưa xác minh hết hạn sau 48 giờ');
    expect(vi.landing.faq.a32).toContain('Lỗi tra cứu DNS tạm thời không làm mất trạng thái đã xác minh');
    expect(vi.landing.faq.a32).toContain('mã TXT được đổi mới');
    expect(vi.landing.faq.a32).toContain('không thay địa chỉ vào game');
    expect(en.landing.faq.a32).toContain('no one-click AutoSSL');
    expect(en.landing.faq.a32).toContain('an unverified request expires after 48 hours');
    expect(en.landing.faq.a32).toContain('A transient DNS lookup failure does not remove verified status');
    expect(en.landing.faq.a32).toContain('does not replace the join address');
  });

  test('customer domains + HostingPanel share steps/state copy VI+EN', () => {
    const customer = read('src/components/CustomerWorkspace.astro');
    const hosting = read('src/components/HostingPanel.astro');
    for (const surface of [customer, hosting]) {
      expect(surface).toContain('data-domain-steps');
      expect(surface).toContain('c.domains.step1');
      expect(surface).toContain('c.domains.step4');
      expect(surface).toContain('c.domains.domainHint');
      expect(surface).toContain('c.domains.portHint');
      expect(surface).toContain('data-domain-state-note');
      expect(surface).toContain('c.domains.pendingNote');
      expect(surface).toContain('c.domains.txtNameLabel');
      expect(surface).toContain('c.domains.txtValueLabel');
      expect(surface).toContain('c.domains.staleNote');
      expect(surface).toContain('c.domains.verifiedNote');
      expect(surface).toContain('data-domain-ssl-note');
      expect(surface).toContain('c.domains.supportLink');
      expect(surface).toContain('domain-table');
      expect(surface).toContain('href="/faq/#faq-q32"');
    }
    const viCust = read('src/lib/locales/customer-vi.ts');
    const enCust = read('src/lib/locales/customer-en.ts');
    expect(viCust).toContain('Chưa xác minh trong 48 giờ thì yêu cầu hết hạn');
    expect(viCust).toContain('Giữ bản ghi TXT — Micahost kiểm tra lại sau 30 ngày');
    expect(viCust).toContain('HTTPS chưa chạy: Micahost cấu hình proxy và chứng chỉ thủ công');
    expect(enCust).toContain('If it is not verified within 48 hours the request expires');
    expect(enCust).toContain('Keep the TXT record — Micahost re-checks after 30 days');
    expect(enCust).toContain('HTTPS is not live yet: Micahost configures the proxy and certificate manually');
  });

  test('domain targets and table fit a phone', () => {
    const css = read('src/styles/workspace/base.css');
    expect(css).toContain('.domain-help-links a, .domain-faq-link { display: inline-flex; align-items: center; min-height: 44px;');
    expect(css).toContain('.ws-table.domain-table .domain-actions .ws-btn.is-sm { min-height: 44px; }');
    expect(css).toContain('.ws-table.domain-table { min-width: 0; }');
    expect(css).toContain('.domain-txt code { overflow-wrap: anywhere; word-break: break-all; }');
  });

  test('[Domain] ticket guide is wired like the other tagged formats', () => {
    const customer = read('src/components/CustomerWorkspace.astro');
    expect(customer).toContain('data-ticket-domain-guide');
    expect(customer).toContain('c.support.domainGuideTitle');
    expect(customer).toContain('c.support.domainPrefillLink');
    expect(customer).toContain('c.support.domainSubjectPlaceholder');
    expect(customer).toContain('c.support.domainBodyPlaceholder');
    const thread = read('src/components/TicketThread.astro');
    expect(thread).toContain('data-ticket-domain-reply-hint');
    expect(thread).toContain('t.domainReplyHint');
    const viCust = read('src/lib/locales/customer-vi.ts');
    const enCust = read('src/lib/locales/customer-en.ts');
    expect(viCust).toContain('chưa tự cấp chứng chỉ và chưa cam kết thời gian xong');
    expect(viCust).toContain('giữ bản ghi TXT sau khi xác minh');
    expect(enCust).toContain('certificates are not issued automatically and there is no setup-time commitment');
    expect(enCust).toContain('keep the TXT record after verification');
  });
});
