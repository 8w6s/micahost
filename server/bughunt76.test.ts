import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// BugHunt76 (2026-12-28): age/parent copy truth re-audit after
// comp43. Only truth bug found: FAQ a14 (locked-account appeal)
// told users to "email support" with no condition, while every
// other FAQ/contact surface says support email exists only when
// /contact/ shows an address (MICAHOST_SUPPORT_EMAIL unset hides
// it). Fixed VI+EN to the same plain conditional wording; no
// appeal route is promised when no address is shown. The rest of
// the audit held: no child-safety/parental-control/age-rating
// promise in copy, registration/OAuth collect no age, the
// [Tuổi]/[Age] Billing prefill lands correctly, payer-parent
// refund copy matches the guest-escrow code. Terms s3 still does
// not name adult content/CSAM separately and there is no urgent
// child-content report route — user/legal decision in the
// feature-freeze backlog, no SLA invented here.
describe('bughunt76 age/parent truth re-audit', () => {
  test('FAQ a14 appeal email carries the /contact/ condition VI+EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain(
      'hãy gửi email hỗ trợ từ chính email tài khoản, chỉ khi trang liên hệ /contact/ đang hiện địa chỉ email — chưa hiện nghĩa là chưa mở email hỗ trợ',
    );
    expect(en).toContain(
      'email support from the account email itself, only if the /contact/ page currently shows an email address — if none is shown, support email is not open yet',
    );
    // The unconditional sentence must not come back.
    expect(vi).not.toContain('hãy gửi email hỗ trợ từ chính email tài khoản. Micahost');
    expect(en).not.toContain('email support from the account email itself. Micahost');
  });

  test('no age field in AuthForm and OAuth stores only email + full_name', () => {
    const auth = read('src/components/AuthForm.astro');
    expect(auth).toContain('name="username"');
    expect(auth).toContain('name="email"');
    expect(auth).toContain('name="password"');
    expect(auth).not.toContain('name="age"');
    expect(auth).not.toContain('name="dob"');
    expect(auth).not.toContain('name="birthdate"');
    expect(auth).not.toContain('type="date"');
    const oauth = read('server/oauth.ts');
    expect(oauth).toContain("scope: 'openid email profile'");
    expect(oauth).toContain("scope: 'identify email'");
    expect(oauth).toContain(
      'INSERT INTO accounts (email, password_hash, role, full_name, created_at, email_verified_at, password_set)',
    );
    // If a birthdate/age claim is ever requested or stored, the
    // published FAQ q34 / privacy wording must change with it.
    expect(oauth.toLowerCase()).not.toContain('birthdate');
    expect(oauth.toLowerCase()).not.toContain('date_of_birth');
  });

  test('anchor #faq-q34, FAQ count 34 and [Tuổi]/[Age] Billing prefill hold', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('href="#faq-q34"');
    expect(index).toContain('[m.landing.faq.q34, m.landing.faq.a34]');
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    expect(vi).toContain('department=Billing&subject=%5BTu%E1%BB%95i%5D%20');
    expect(en).toContain('department=Billing&subject=%5BAge%5D%20');
    // EN tag stays ASCII like [Dispute]; VI tag keeps its diacritic.
    expect(en).not.toContain('subject=%5BTu%E1%BB%95i%5D');
    const workspace = read('src/components/CustomerWorkspace.astro');
    // Prefill plumbing: subject from query, Billing alias selects
    // the stored Thanh toán department option.
    expect(workspace).toContain("Astro.url.searchParams.get('subject')");
    expect(workspace).toContain("Billing: 'Thanh toán'");
    expect(workspace).toContain("ticketDepartmentPrefill === 'Thanh toán'");
  });
});
