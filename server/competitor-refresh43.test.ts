import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Comp43 (2026-12-28): age / minor accounts / parental consent.
// Absence verified first: no age wording anywhere in FAQ q1-q33,
// legal pages or public copy (only test comments naming age/minor
// as a remaining candidate since comp36).
// Competitors (public, crawl dates from search index 2026-12-28):
// Shockbyte Terms updated 2026-08-28 (crawl 3h) — 13+ to use,
// 13-17 needs parent/guardian permission; BisectHosting ToS
// effective 2026-08-11 (crawl 1h) — 13+ or local digital-consent
// age, under contract age a parent/guardian agrees and is fully
// responsible for supervising the minor; Bloom.Host (crawl 7h) —
// over 18 or parent/guardian permission; games-host.co.uk Terms
// updated 2026-11-04 (crawl 16h) — 18+ to order, an adult may
// order/pay for younger players and stays the customer; VN:
// skyPC Terms (crawl 2d) — 18+ to buy a paid plan, minors only
// free features under parent/guardian supervision and liability;
// Net5s VN (crawl 13h) — 18+ or parent/guardian consent; BIN
// Media VN (crawl 3h) — customers must be 18; VNGGames Shop
// (crawl 3d) — under 18 needs parent/guardian consent, parent
// liable for all purchases. PayPal User Agreement (VN, updated
// 2026-05-28, crawl 40d) — PayPal account holders must be 18+.
// VN law (information only, not legal advice; needs legal
// review): Civil Code 2015 Art. 21 — under 18 is a minor, 6 to
// under 15 needs legal-representative consent except everyday
// transactions, 15 to under 18 transacts alone except registered
// assets/other law-specified cases; Personal Data Protection Law
// 91/2025/QH15 + Decree 356/2025 (in force 2026-01-01, replacing
// Decree 13/2023) Art. 24 — legal representative exercises a
// child's (under 16) data rights, publishing a child 7+ private
// life needs child + representative consent.
// Micahost truth: registration (src/components/AuthForm.astro)
// asks only username/email/password (+ email OTP / Google /
// Discord sign-in when enabled) — no date of birth, no age
// check, no parental-consent step at registration, checkout or
// payment; no per-game age-rating labels, no parental controls,
// no child-safety promise in copy. Account holder is liable for
// all account actions incl. wallet/invoices (Terms s1/s3).
// Payer need not be the holder (VietQR for someone else, scratch
// card, split-bill guest link) and payer age/relationship is not
// verified. Refund route unchanged (72h first order to wallet,
// 7d Micahost fault to wallet/bank, wallet/scratch not cash).
// No parent-request closure/deletion process, no self-serve
// account deletion, no fixed parent-proof document list; ticket
// needs the account login, support email only when /contact/
// shows one. Minimum-age policy stays a user/legal decision in
// the feature-freeze backlog — this round only publishes truth.
describe('comp43 age/minor truth anchored to code', () => {
  test('registration collects no age and legal pages publish the gap', () => {
    const auth = read('src/components/AuthForm.astro');
    expect(auth).toContain('name="username"');
    expect(auth).toContain('name="email"');
    expect(auth).toContain('name="password"');
    // If an age/DOB field or consent step is ever added, the
    // published FAQ/legal wording must change in the same commit.
    expect(auth).not.toContain('name="age"');
    expect(auth).not.toContain('name="dob"');
    expect(auth).not.toContain('name="birthdate"');
    expect(auth).not.toContain('type="date"');
    const legalVi = read('src/lib/locales/legal-vi.ts');
    expect(legalVi).toContain('Độ tuổi và phụ huynh: Micahost hiện chưa công bố độ tuổi tối thiểu');
    expect(legalVi).toContain('không hỏi ngày sinh, không kiểm tra tuổi');
    expect(legalVi).toContain('Dữ liệu trẻ em và độ tuổi: đăng ký không hỏi ngày sinh hay tuổi');
    expect(legalVi).toContain('"/faq/#faq-q34"');
    expect(legalVi).toContain('subject=%5BTu%E1%BB%95i%5D%20');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalEn).toContain('Age and parents: Micahost does not currently publish a minimum age');
    expect(legalEn).toContain('does not ask for a date of birth, does not check age');
    expect(legalEn).toContain("Children's data and age: registration does not ask for a date of birth or age");
    expect(legalEn).toContain('"/faq/#faq-q34"');
    expect(legalEn).toContain('subject=%5BAge%5D%20');
  });

  test('FAQ q34 publishes the truth VI+EN with chip and count', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('Có độ tuổi tối thiểu để đăng ký hoặc mua không?');
    expect(vi).toContain('chưa có chính sách độ tuổi tối thiểu được công bố');
    expect(vi).toContain('không hỏi ngày sinh, không kiểm tra tuổi và không xin xác nhận đồng ý của cha mẹ');
    expect(vi).toContain('chưa có nhãn phân loại độ tuổi cho từng game, chưa có kiểm soát của phụ huynh');
    expect(vi).toContain('Micahost không xác minh tuổi hay quan hệ của người trả');
    expect(vi).toContain('yêu cầu người mở tài khoản PayPal từ đủ 18 tuổi');
    expect(vi).toContain('chưa công bố quy trình đóng hay xóa tài khoản theo yêu cầu phụ huynh');
    expect(vi).toContain('việc người trả là phụ huynh không tự đổi nơi nhận hoàn');
    expect(vi).toContain('link đã điền sẵn thẻ [Tuổi] ở tiêu đề');
    expect(vi).toContain('department=Billing&subject=%5BTu%E1%BB%95i%5D%20');
    expect(en).toContain('Is there a minimum age to register or buy?');
    expect(en).toContain('does not currently publish a minimum-age policy');
    expect(en).toContain('does not ask for a date of birth, does not check age, and does not collect parent or guardian consent');
    expect(en).toContain('no age-rating labels per game, no parental controls');
    expect(en).toContain("Micahost does not verify the payer's age or relationship");
    expect(en).toContain("PayPal's current user agreement requires account holders to be at least 18");
    expect(en).toContain('has not published a parent-request account closure or deletion process');
    expect(en).toContain('a parent being the payer does not by itself change where a refund goes');
    expect(en).toContain('pre-fills the [Age] subject tag');
    expect(en).toContain('department=Billing&subject=%5BAge%5D%20');
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    expect(vi).toContain("faqTopicAge: 'Tuổi & phụ huynh'");
    expect(en).toContain("faqTopicAge: 'Age & parents'");
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q34, m.landing.faq.a34]');
    expect(index).toContain('href="#faq-q34"');
  });
});
