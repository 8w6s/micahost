import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Ux22 (2026-12-28): mobile-first audit of suspended/terminated/locked +
// appeal flows after comp23+hunt56. Fixes anchored here: appeal CTAs
// prefill subject/department/body (blank generic ticket before);
// overdue-hold banner points at renewal, not appeal; suspended banner
// says data is intact + .micasnap path; terminated banner states
// no-export/no-refund with appeal as primary; HostingPanel suspended
// was a dead end (no reason, no CTA) and had no terminated banner;
// support-new shows attached status/reason + appeal defaults; locked
// login/contact no longer dead-end; admin abuse suspend/resolve get
// confirms naming consequences; service grid keeps panel entry while
// suspended. No new commitments, no price change.
describe('ux-audit22 suspended/terminated/locked appeal UX', () => {
  const cw = read('src/components/CustomerWorkspace.astro');
  const hp = read('src/components/HostingPanel.astro');
  const vi = read('src/lib/locales/customer-vi.ts');
  const en = read('src/lib/locales/customer-en.ts');

  test('appeal CTA prefills subject, department and body template', () => {
    expect(cw).toContain('const appealHref');
    expect(cw).toContain('data-appeal-cta');
    expect(cw).toContain('department=Services');
    expect(vi).toContain("appealBtn: 'Kháng cáo / giải trình'");
    expect(en).toContain("appealBtn: 'Appeal / explain'");
    expect(vi).toContain('appealBodyPrompt');
    expect(en).toContain('appealBodyPrompt');
  });

  test('overdue hold points at renewal; violation hold states data + snap truth', () => {
    expect(cw).toContain('isOverdueHold(service) ? c.services.suspendedOverdue');
    expect(cw).toContain('href="#gia-han"');
    expect(vi).toContain('không cần kháng cáo');
    expect(en).toContain('no appeal needed');
    expect(vi).toContain('suspendedDataSnap');
    expect(en).toContain('suspendedDataSnap');
    expect(vi).toContain('không còn cửa sổ xuất .micasnap');
    expect(en).toContain('no .micasnap export window');
  });

  test('HostingPanel suspended/terminated banners carry reason + appeal CTA', () => {
    expect(hp).toContain('data-suspended-banner');
    expect(hp).toContain('data-terminated-banner');
    expect(hp).toContain('data-service-status-note');
    expect(hp).toContain('data-appeal-cta');
    expect(hp).toContain('isOverdueHold');
  });

  test('support-new shows attached status/reason and appeal defaults', () => {
    expect(cw).toContain('data-ticket-attached-service');
    expect(cw).toContain('statusText(ticketService.status)');
    expect(cw).toContain('appealSubjectSuspended');
    expect(cw).toContain('appealSubjectTerminated');
  });

  test('locked account login and contact name the appeal path', () => {
    const auth = read('src/components/AuthForm.astro');
    expect(auth).toContain('data-locked-appeal-link');
    expect(auth).toContain('data-locked-hint');
    expect(read('src/lib/locales/vi.ts')).toContain('không đăng nhập hay tạo ticket được');
    expect(read('src/lib/locales/en.ts')).toContain('cannot sign in or create a ticket');
    expect(read('src/pages/contact/index.astro')).toContain('Tài khoản bị khóa thì không đăng nhập');
  });

  test('admin abuse actions confirm consequences; service status localized', () => {
    const admin = read('src/components/AdminAbuse.astro');
    expect(admin).toContain('m.suspendConfirm');
    expect(admin).toContain('m.resolveConfirm');
    expect(admin).toContain('m.createSuspendConfirm');
    expect(admin).toContain('m.svcSuspended');
    expect(read('src/lib/locales/admin-vi.ts')).toContain('khách gia hạn để khôi phục');
    expect(read('src/lib/locales/admin-en.ts')).toContain('customer renews to restore');
  });

  test('service grid keeps panel entry while suspended (snap path)', () => {
    expect(cw).toContain("(item.status === 'suspended' && ['game', 'code'].includes(item.panel_type))");
  });
});
