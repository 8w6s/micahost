import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Bughunt41: adversarial deps / hero / games / web-panel prototype.
 * - Deps (nodemailer 11): the panel From validator accepted forms
 *   nodemailer refuses with EENVELOPE (.shop@, shop@example..com,
 *   unclosed display quote, ; : , in the local part), rejected the
 *   valid apostrophe local part, and the env From
 *   (MICAHOST_EMAIL_FROM) bypassed validation entirely — verify said
 *   OK, emailDeliveryReady said ready, every send failed.
 * - Hero demo: SSR stacked all three panels then JS collapsed them
 *   (layout shift), reduced-motion step buttons were dead, and
 *   hover/focus/offscreen pauses resumed each other (pointerleave
 *   restarted cycling under keyboard focus; the progress bar kept
 *   running while paused).
 * - Games hero: quota-full / session-only catalog (actually selling)
 *   showed the "draft pricing, under review before launch" chip
 *   because only state=open counted.
 * - Web panel prototype: group/project pickers changed nothing but
 *   their own pressed state; picking the waiting-DNS site still
 *   showed route/SSL/database OK and the PHP process command; tabs
 *   had no keyboard pattern and no-JS hid 9 of 10 panels.
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt41-'));
process.env.MICAHOST_DB = join(dir, 'hunt41.sqlite');
delete process.env.MICAHOST_ALLOW_PRIVATE_SMTP;
delete process.env.MICAHOST_SMTP_URL;
delete process.env.MICAHOST_EMAIL_FROM;
const notif = await import('./notifications');
const accounts = await import('./accounts');
const { validateProductionEnv } = await import('./env-validation');
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

test('mail validator matches nodemailer 11 envelope rules', () => {
  const base = { host: 'smtp.gmail.com', port: 587, secure: false, username: '', password: '' };
  for (const from of [
    '.shop@example.com', 'shop@example..com', 'shop@.example.com',
    '"Micahost <shop@example.com>', 'shop;@example.com',
    'shop:@example.com', 'shop,@example.com', 'shop[]@example.com',
    'shop..x@example.com', 'shop.@example.com',
  ]) {
    expect(() => notif.saveSmtpPanelSettings({ ...base, from })).toThrow();
  }
  for (const from of [
    "o'brien@example.com", "Micahost <o'brien@example.com>",
    'Micahost <shop+tag@example.com>', '"Micahost @ shop" <shop@example.com>',
  ]) {
    expect(() => notif.saveSmtpPanelSettings({ ...base, from })).not.toThrow();
  }
  notif.clearSmtpPanelSettings();
});

test('env From is validated: ready/verify cannot promise a dead sender', () => {
  process.env.MICAHOST_SMTP_URL = 'smtps://user:pass@smtp.example.com:465';
  process.env.MICAHOST_EMAIL_FROM = '"shop@example.com"';
  expect(notif.emailDeliveryReady()).toBe(false);
  expect(notif.getSmtpPanelSettings().source).toBe('none');
  process.env.MICAHOST_EMAIL_FROM = 'Micahost <no-reply@example.com>';
  expect(notif.emailDeliveryReady()).toBe(true);
  expect(notif.getSmtpPanelSettings().source).toBe('env');
  delete process.env.MICAHOST_SMTP_URL;
  delete process.env.MICAHOST_EMAIL_FROM;

  const prod = {
    NODE_ENV: 'production',
    MICAHOST_ORIGIN: 'https://micahost.space',
    MICAHOST_CONFIG_ENCRYPTION_KEY: '9f2c41a8b7e03d5f1a6c8e2b4d7093f5a1c6e8b2d4f7093a5c1e6b8d2f4a7093',
    MICAHOST_DB: '/opt/micahost/data/micahost.sqlite',
    MICAHOST_SESSION_SECRET: 'session-secret-0123456789abcdef0123456789',
    MICAHOST_SMTP_URL: 'smtps://user:pass@smtp.example.com:465',
    MICAHOST_EMAIL_FROM: '"shop@example.com"',
  };
  const bad = validateProductionEnv(prod);
  expect(bad.errors.some((e) => e.includes('MICAHOST_EMAIL_FROM'))).toBe(true);
  const good = validateProductionEnv({ ...prod, MICAHOST_EMAIL_FROM: "Micahost <o'brien@example.com>" });
  expect(good.errors.some((e) => e.includes('MICAHOST_EMAIL_FROM'))).toBe(false);
});

test('hero demo: no stacked-then-collapse, pauses cannot resume each other', () => {
  const page = read('src/pages/index.astro');
  const css = read('src/styles/global.css');
  // Sequential layout is the CSS default; stacked only without JS.
  expect(css).toContain('.hero-demo-stage { display: grid;');
  expect(page).toContain('<noscript>');
  // Manual step clicks work even under reduced motion (no auto-cycle).
  expect(page).not.toContain("if (heroDemo && !matchMedia('(prefers-reduced-motion: reduce)').matches)");
  expect(page).toContain('const motionOk = !matchMedia');
  // One pause state machine: hover, focus, offscreen, hidden tab.
  for (const token of ['hovered', 'focused', 'intersecting', 'visibilitychange', 'relatedTarget']) {
    expect(page).toContain(token);
  }
  expect(page).not.toContain("heroDemo.addEventListener('pointerleave', start)");
  expect(page).not.toContain("heroDemo.addEventListener('focusout', start)");
});

test('games hero status chip counts quota/session as selling', () => {
  const page = read('src/pages/games/index.astro');
  expect(page).toContain('sellingCount');
  expect(page).not.toContain('openCount > 0 ? <><strong>{openCount}</strong>');
});

test('web panel prototype pickers and tabs are coherent', () => {
  const component = read('src/components/WebPanelPrototype.astro');
  // Site switching carries route/process state, not just labels.
  for (const token of ['data-waiting', 'data-process', 'wp-route-domain', 'wp-route-ssl', 'wp-process-command']) {
    expect(component).toContain(token);
  }
  // Group/project selection filters the rail hierarchy.
  expect(component).toContain('data-group');
  expect(component).toContain('data-project');
  // Tab keyboard pattern + no-JS shows every panel.
  for (const token of ['ArrowRight', 'ArrowLeft', 'Home', 'End', 'tabIndex']) {
    expect(component).toContain(token);
  }
  expect(component).toContain('<noscript>');
  // A way back out of the prototype.
  expect(component).toContain('href="/panel/"');
});

test('cleanup', () => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});
