import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

describe('ux-audit3 minors + hunt19', () => {
  test('wallet promo hidden when top-up unavailable; card rail not contradicted', () => {
    const src = read('src/components/CustomerWorkspace.astro');
    expect(src).toContain('{checkoutAvailable && <p class="client-alert" role="note">');
    expect(src).toContain("cardTopup?.available ? (lang === 'en' ? 'VietQR top-ups are not configured yet'");
    // Top-up amount text follows page language, not always vi-VN.
    expect(src).not.toContain("new Intl.NumberFormat('vi-VN').format(keptTopupAmount)");
    // Card panel must not claim VietQR above works when it does not.
    expect(read('src/components/CardTopupPanel.astro')).toContain('Nạp thẻ cào cũng chưa mở.');
  });

  test('guest box shows the actual guest amount and hides when fully paid', () => {
    const src = read('src/components/SessionRental.astro');
    expect(src).toContain('guestShareAmountVnd(view.session, view.paid_total)');
    expect(src).toContain('view.remaining_amount > 0 && (');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('quét VietQR {amount} cho buổi này');
    const guest = read('src/pages/sessions/guest/[token]/index.astro');
    expect(guest).toContain('guestOverShare');
    expect(guest).toContain('thành thêm giờ chơi');
  });

  test('publish quota decimals use page locale in bar and flash', () => {
    const src = read('src/components/AdminPublish.astro');
    expect(src).toContain('pubCopy.locale || undefined');
    expect(src).not.toContain('toLocaleString(undefined');
    expect(read('src/pages/admin/[...section].astro'))
      .toContain("remainingRamGb.toLocaleString(lang === 'en' ? 'en-GB' : 'vi-VN'");
    expect(read('src/lib/locales/admin-vi.ts')).toContain('Quota tháng còn {ram} GB.');
  });

  test('logged-out interest CTA registers, matching the hero verb', () => {
    expect(read('src/components/InterestBox.astro')).toContain('/register/?next=');
    expect(read('src/lib/locales/surfaces-vi.ts'))
      .toContain("loginBtn: 'Tạo tài khoản để đăng ký quan tâm'");
    expect(read('src/lib/locales/surfaces-en.ts'))
      .toContain("loginBtn: 'Create an account to register interest'");
  });

  test('demo .micasnap disabled state is explained', () => {
    const src = read('src/components/GameServerPanel.astro');
    expect(src).toContain('Bản xem trước — xuất/nhập mở trên server thật.');
    expect(src).toContain('data-msnap-export disabled title='); // ux11: SSR-disabled until state loads
    expect(src).toContain('data-msnap-import disabled title=');
  });

  test('customer hero mentions Cloud VPS only when VPS is enabled', () => {
    const src = read('src/components/CustomerWorkspace.astro');
    expect(src).toContain('vpsEnabled ? c.overview.emptyWelcome');
    expect(src).toContain('Chọn hosting hoặc server game để tạo dịch vụ.');
  });

  test('launch demo-data check links to its fix page', () => {
    const src = read('server/launch-readiness.ts');
    expect(src).toContain("'/admin/customers/?q=micahost.demo'");
    expect(src).toContain("s.demoProductEnabledCount > 0 ? '/admin/publish/' : '/admin/env/'");
  });
});
