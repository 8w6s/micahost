import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(root, dir))) {
    const rel = `${dir}/${name}`;
    if (statSync(join(root, rel)).isDirectory()) walk(rel, out);
    else if (/\.(astro|ts|css)$/.test(name) && !name.endsWith('.test.ts')) out.push(rel);
  }
  return out;
}

// Comp35 (2026-12-28): cookies/tracking/analytics/consent.
// Competitors publish it: Apex (privacy updated 2024-04-03, crawl 6h)
// Google Analytics + cookies 30-365d, no on-site opt-out; Shockbyte
// (crawl 1d) cookies/local storage/pixels/SDKs by category, strictly
// necessary = no consent; BisectHosting (privacy updated 2026-08-11,
// crawl 1d; tracker scan crawl 5d) Cookiebot banner with Meta Pixel +
// Google Tag Manager loading before choice. VN expectation: PDPL
// 91/2025/QH15 in force 2026-01-01 (Decree 356/2025 replaces 13/2023),
// consent default, contract exception for service cookies, tracking
// for targeted ads needs consent + refusal path. EU: ePrivacy 5(3)
// consent unless strictly necessary (session/auth, user-set language).
// Micahost truth: 4 first-party cookie kinds only (session 7d HttpOnly
// Lax Secure-on-https __Host- prefix; lang 1y; ui_mode 1y; oauth
// state/next 10min HttpOnly), localStorage remembered choices 30d
// account-scoped + UI prefs + guest key, sessionStorage auth id/scroll/
// autocheck, NO analytics/ads/pixels/third-party scripts except
// Turnstile on auth pages when enabled, fonts self-hosted, Modrinth
// artwork proxied, QR server-generated, device telemetry only in the
// signed-in workspace, account-linked, 90d retention, no opt-out yet,
// no consent banner (nothing optional to consent to).
describe('comp35 cookie/tracking truth anchored to code', () => {
  test('exactly four cookie kinds are set, with published names/flags/lifetimes', () => {
    const session = read('src/lib/session.ts');
    expect(session).toContain("'__Host-micahost_session'");
    expect(session).toContain("'micahost_session'");
    expect(session).toContain("path: '/', httpOnly: true, sameSite: 'lax', secure: secure(context), maxAge,");
    expect(read('server/accounts.ts')).toContain('const sessionSeconds = 7 * 24 * 60 * 60;');
    const i18n = read('src/lib/i18n.ts');
    expect(i18n).toContain("export const LANG_COOKIE = 'micahost_lang';");
    expect(i18n).toContain('maxAge: 31_536_000');
    expect(read('src/components/LangToggle.astro')).toContain('micahost_lang=${next}; path=/; max-age=31536000; SameSite=Lax');
    // comp35 fix: ui_mode mirrors lang and adds Secure on https.
    expect(read('src/components/Workspace.astro')).toContain(
      "micahost_ui_mode=${next}; path=/; max-age=31536000; SameSite=Lax${window.location.protocol === 'https:' ? '; Secure' : ''}",
    );
    const oauth = read('src/pages/api/auth/oauth/[provider].ts');
    expect(oauth).toContain("cookies.set(cookieNames.state, oauthStateCookieValue(provider, state, pkce?.verifier), { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: 600 })");
    expect(oauth).toContain("cookies.set(cookieNames.next, next, { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: 600 })");
    // __Host- prefix on https, plain names on dev http (server/oauth.ts).
    const oauthServer = read('server/oauth.ts');
    expect(oauthServer).toContain("'__Host-micahost_oauth_state'");
    expect(oauthServer).toContain("'__Host-micahost_oauth_next'");
    expect(oauthServer).toContain("'micahost_oauth_state'");
    // No other cookie writes anywhere in src.
    const writes = walk('src').flatMap((rel) =>
      [...read(rel).matchAll(/cookies\.set\(|document\.cookie\s*=/g)].map(() => rel));
    expect(writes.sort()).toEqual([
      'src/components/LangToggle.astro',
      'src/components/Workspace.astro',
      'src/lib/i18n.ts',
      'src/lib/session.ts',
      'src/pages/api/auth/oauth/[provider].ts',
      'src/pages/api/auth/oauth/[provider].ts',
    ]);
  });

  test('no analytics/ads/third-party scripts; Turnstile is the only external script', () => {
    const all = walk('src').map(read).join('\n');
    expect(all).not.toMatch(/\bgtag\b|google-analytics|googletagmanager|connect\.facebook|fbq\(|plausible\.io|\bumami\b|posthog|mixpanel|hotjar|clarity\.ms/i);
    const externalScripts = [...all.matchAll(/<script[^>]+src="(https:[^"]+)"/g)].map((m) => m[1]);
    expect(externalScripts).toEqual(['https://challenges.cloudflare.com/turnstile/v0/api.js']);
    // Fonts self-hosted via fontsource; Modrinth artwork proxied, never hotlinked.
    expect(read('src/styles/global.css')).toContain("@import '@fontsource-variable/google-sans-flex/rond.css';");
    expect(read('src/components/AddonInstaller.astro')).toContain('never hotlinked from cdn.modrinth.com');
    expect(all).not.toMatch(/src="https:\/\/cdn\.modrinth\.com/);
    // No consent banner component exists to publish.
    expect(all).not.toMatch(/cookie-consent|consent-banner|CookieConsent/);
  });

  test('browser storage + telemetry match the published inventory', () => {
    expect(read('src/lib/flow-defaults.ts')).toContain('REMEMBERED_TTL_MS = 30 * 86_400_000');
    expect(read('src/components/AuthForm.astro')).toContain("const AUTH_ID_KEY = 'micahost:auth-identifier';");
    const telemetry = read('server/telemetry.ts');
    expect(telemetry).toContain('TELEMETRY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000');
    expect(telemetry).toContain('account_id');
    // Telemetry sender lives only in the signed-in workspace shell.
    const senders = walk('src').filter((rel) => read(rel).includes('/api/telemetry/device'));
    expect(senders).toEqual(['src/components/Workspace.astro']);
  });

  test('FAQ q26 + privacy section 5 table publish the truth VI+EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('không Google Analytics, không pixel quảng cáo, không script theo dõi của bên thứ ba, nên không có banner xin phép cookie');
    expect(vi).toContain('__Host-micahost_session giữ đăng nhập tối đa 7 ngày (HttpOnly, SameSite=Lax, Secure trên https)');
    expect(vi).toContain('chưa có nút tắt riêng nhưng chặn bằng trình duyệt/tiện ích thì panel vẫn dùng bình thường');
    expect(en).toContain('no Google Analytics, no ad pixels, no third-party tracking scripts, so there is no cookie consent banner');
    expect(en).toContain('__Host-micahost_session keeps you signed in for up to 7 days (HttpOnly, SameSite=Lax, Secure on https)');
    expect(en).toContain('no separate off switch yet, though blocking it in your browser or with an extension leaves the panel fully usable');
    // a24 filter count stays truthful after q26 lands.
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q26, m.landing.faq.a26]');
    expect(index).toContain('href="#faq-q26"');
    for (const rel of ['src/lib/locales/legal-vi.ts', 'src/lib/locales/legal-en.ts']) {
      const legal = read(rel);
      for (const name of ['__Host-micahost_session', 'micahost_lang', 'micahost_ui_mode', '__Host-micahost_oauth_state, __Host-micahost_oauth_next']) {
        expect(legal).toContain(name);
      }
      expect(legal).toContain('"table"');
    }
    expect(read('src/lib/locales/legal-vi.ts')).toContain('5. Cookie, bộ nhớ trình duyệt và đo lường');
    expect(read('src/lib/locales/legal-en.ts')).toContain('5. Cookies, browser storage and measurement');
    // Section 1 no longer implies telemetry on public pages.
    expect(read('src/lib/locales/legal-vi.ts')).toContain('trong khu vực khách hàng/quản trị sau khi đăng nhập');
    expect(read('src/lib/locales/legal-en.ts')).toContain('in the client/admin area after you sign in');
    expect(read('src/components/LegalPage.astro')).toContain('legal-table');
  });
});
