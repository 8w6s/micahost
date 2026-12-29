import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

describe('ux-audit7 regressions (panel sleep/wake + games detail/order)', () => {
  test('panel: sleep:none games do not promise auto-sleep', () => {
    const sleep = read('server/shop/sleep.ts');
    const panel = read('src/components/GameServerPanel.astro');
    // Status must tell the panel the egg never idle-sleeps (Rust), so the
    // card can stop promising "sleeps when nobody is playing".
    expect(sleep).toContain('autoSleepDisabled');
    expect(panel).toContain('st.autoSleepDisabled');
    expect(panel).toContain('kh\\u00f4ng t\\u1ef1 ng\\u1ee7');
    expect(panel).toContain('does not auto-sleep');
  });

  test('games detail: quota-full monthly plans are not sold as open', () => {
    const detail = read('src/pages/games/[slug].astro');
    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(detail).toContain('monthlySlotFits');
    expect(detail).toContain('quotaFull');
    expect(vi).toContain('stateQuotaFull');
    expect(en).toContain('stateQuotaFull');
  });

  test('order: deep-linked selected plan is scrolled into view', () => {
    const order = read('src/pages/order/index.astro');
    expect(order).toContain('scrollIntoView');
    expect(order).toContain("data-pub-plan].selected");
  });

  test('wake page: waking/stopping/blocked are not "sleeping, press wake"', () => {
    const wake = read('src/pages/wake/[token].astro');
    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(wake).toContain("'waking'");
    expect(wake).toContain("'stopping'");
    expect(wake).toContain('canWake');
    expect(vi).toContain('blocked:');
    expect(en).toContain('blocked:');
  });
});
