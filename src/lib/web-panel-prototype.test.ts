import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { isWebPanelPrototypeEnabled } from './features';

const prev = process.env.MICAHOST_ENABLE_WEB_PANEL_PROTOTYPE;
afterEach(() => {
  if (prev === undefined) delete process.env.MICAHOST_ENABLE_WEB_PANEL_PROTOTYPE;
  else process.env.MICAHOST_ENABLE_WEB_PANEL_PROTOTYPE = prev;
});

test('web panel prototype defaults off, explicit opt-in only', () => {
  delete process.env.MICAHOST_ENABLE_WEB_PANEL_PROTOTYPE;
  expect(isWebPanelPrototypeEnabled()).toBe(false);
  process.env.MICAHOST_ENABLE_WEB_PANEL_PROTOTYPE = '0';
  expect(isWebPanelPrototypeEnabled()).toBe(false);
  for (const val of ['1', 'true', 'YES']) {
    process.env.MICAHOST_ENABLE_WEB_PANEL_PROTOTYPE = val;
    expect(isWebPanelPrototypeEnabled()).toBe(true);
  }
});

test('prototype page is gated, login-only and makes no real calls', () => {
  const page = readFileSync('src/pages/panel/web/index.astro', 'utf8');
  expect(page).toContain('isWebPanelPrototypeEnabled()');
  expect(page).toContain('status: 404');
  expect(page).toContain("Astro.redirect('/login/'");
  expect(page).toContain('noindex');
  const component = readFileSync('src/components/WebPanelPrototype.astro', 'utf8');
  // No fake success: no network calls, every action button locked.
  expect(component).not.toContain('fetch(');
  expect(component).not.toContain('/api/');
  expect(component).toContain('disabled');
  expect(component).toContain('prototypeTitle');
  expect(component).toContain('sampleNote');
});

test('prototype UI carries no third-party panel branding', () => {
  for (const file of [
    'src/components/WebPanelPrototype.astro',
    'src/pages/panel/web/index.astro',
    'src/lib/locales/webpanel-vi.ts',
    'src/lib/locales/webpanel-en.ts',
  ]) {
    const text = readFileSync(file, 'utf8').toLowerCase();
    for (const brand of ['cpanel', 'plesk', 'directadmin', 'whm']) {
      expect(text).not.toContain(brand);
    }
  }
});

test('design doc covers the full scope and phased real logic', () => {
  const doc = readFileSync('docs/web-panel.md', 'utf8');
  for (const topic of [
    'Nhóm', 'Dự án', 'Website', 'SSL', 'MariaDB', 'PostgreSQL', 'SQLite',
    'PHP', 'Node', 'Python', 'Bun', 'cron', 'Thư điện tử', '.micasnap',
    'quyền', 'Giới hạn', 'Nhật ký', 'feature freeze', '404',
  ]) {
    expect(doc).toContain(topic);
  }
});
