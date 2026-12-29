import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  adminPanelUrl, customerPanelUrl, safeSshCommand,
} from '../src/lib/public-address';

/**
 * Security round4 — frontend XSS/DOM/clipboard/download/open-redirect/
 * cache/storage. Reproduces the holes found attacking those surfaces:
 * modular-UI font URL breaking out of <style>, panel-URL userinfo/
 * localhost spoofing, ssh-copy pastejacking via unvalidated user/host,
 * inline-onclick JS-string interpolation, anonymous public HTML with
 * no cache policy (lang-cookie variants), and cross-site forced
 * backup/snap downloads.
 */

const dir = mkdtempSync(join(tmpdir(), 'micahost-sec-frontend4-'));
process.env.MICAHOST_DB = join(dir, 'panel.sqlite');
afterAll(() => {
  delete process.env.MICAHOST_DB;
  rmSync(dir, { recursive: true, force: true });
});

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('modular UI font URL cannot break out of <style>', () => {
  test('stored </style><script> font URL is dropped, valid font kept', async () => {
    const { getModularUiConfig, renderModularUiCss, saveModularUiConfig } =
      await import('./updates');
    saveModularUiConfig({
      localFontName: 'Evil',
      localFontUrl: '/fonts/</style><script>alert`1`</script>.woff2',
    });
    expect(getModularUiConfig().localFontUrl).toBe('');
    const css = renderModularUiCss();
    expect(css).not.toContain('</style>');
    expect(css).not.toContain('<script>');
    for (const bad of [
      '/fonts/a b.woff2',
      '/fonts/a;b.woff2',
      '/fonts\\evil.woff2',
      '/assets/x.woff2</style>',
      '/fonts/%3c/style%3e.woff2 ',
    ]) {
      saveModularUiConfig({ localFontName: 'Evil', localFontUrl: bad });
      expect(getModularUiConfig().localFontUrl).toBe('');
    }
    saveModularUiConfig({
      localFontName: 'Varela Round',
      localFontUrl: '/fonts/varela-round_v2.woff2',
    });
    expect(getModularUiConfig().localFontUrl).toBe('/fonts/varela-round_v2.woff2');
    expect(renderModularUiCss()).toContain("url('/fonts/varela-round_v2.woff2')");
  });
});

describe('panel URL helpers reject userinfo/localhost spoofing', () => {
  test('customerPanelUrl: userinfo, localhost, single-label dropped; normalized', () => {
    expect(customerPanelUrl('https://micahost.space@evil.example/')).toBe('');
    expect(customerPanelUrl('https://user:pass@panel.example.com/')).toBe('');
    expect(customerPanelUrl('https://micahost.space\t@evil.example/')).toBe('');
    expect(customerPanelUrl('https://localhost/')).toBe('');
    expect(customerPanelUrl('https://localhost:8443/')).toBe('');
    expect(customerPanelUrl('https://intranet/')).toBe('');
    expect(customerPanelUrl('https://APP.Micahost.Space')).toBe('https://app.micahost.space/');
    expect(customerPanelUrl('https://panel.example.com:8443/login')).toBe('https://panel.example.com:8443/login');
  });

  test('adminPanelUrl: IP panel allowed, userinfo/localhost/javascript dropped', () => {
    expect(adminPanelUrl('https://203.0.113.10:8443/')).toBe('https://203.0.113.10:8443/');
    expect(adminPanelUrl('https://micahost.space@evil.example/')).toBe('');
    expect(adminPanelUrl('https://localhost:8006/')).toBe('');
    expect(adminPanelUrl('javascript:alert(1)')).toBe('');
    expect(adminPanelUrl('http://panel.example.com/')).toBe('');
  });

  test('customer/admin surfaces route panel links through the helpers', () => {
    expect(read('src/components/CustomerWorkspace.astro')).not.toContain('href={conn.panelUrl}');
    expect(read('src/components/AdminCommerce.astro')).not.toContain('href={service.management_url}');
  });
});

describe('ssh/sftp copy command cannot pastejack', () => {
  test('normal commands render exactly as before', () => {
    expect(safeSshCommand('ssh', 'root', '203.0.113.10', 22)).toBe('ssh root@203.0.113.10');
    expect(safeSshCommand('ssh', 'deploy', 'srv.example.com', 2200)).toBe('ssh -p 2200 deploy@srv.example.com');
    expect(safeSshCommand('sftp', 'deploy', 'srv.example.com', 2200)).toBe('sftp -P 2200 deploy@srv.example.com');
    expect(safeSshCommand('ssh', 'root', '2001:db8::1', 22)).toBe('ssh root@[2001:db8::1]');
  });

  test('option-injection user/host/port are refused', () => {
    expect(safeSshCommand('ssh', '-oProxyCommand=touch${IFS}/tmp/pwn', 'srv.example.com', 22)).toBe('');
    expect(safeSshCommand('ssh', 'root;id', 'srv.example.com', 22)).toBe('');
    expect(safeSshCommand('ssh', 'root', 'srv.example.com;id', 22)).toBe('');
    expect(safeSshCommand('ssh', 'root', '$(id).example.com', 22)).toBe('');
    expect(safeSshCommand('ssh', 'root', 'srv example.com', 22)).toBe('');
    expect(safeSshCommand('ssh', 'root', '-oProxyCommand=id', 22)).toBe('');
    expect(safeSshCommand('ssh', 'root', 'srv.example.com', 0)).toBe('');
    expect(safeSshCommand('ssh', 'root', 'srv.example.com', 70000)).toBe('');
    expect(safeSshCommand('ssh', '', 'srv.example.com', 22)).toBe('');
  });
});

describe('DOM sinks stay data-attribute driven', () => {
  test('PanelWorkspaceFrame copy uses data attribute, no inline onclick string', () => {
    const frame = read('src/components/PanelWorkspaceFrame.astro');
    expect(frame).not.toContain('onclick={');
    expect(frame).toContain('data-copy-server-id');
  });

  test('Icon size is coerced before set:html interpolation', () => {
    const icon = read('src/components/Icon.astro');
    expect(icon).not.toContain('width="${size}"');
    expect(icon).toContain('safeSize');
  });
});

describe('cache + download guards', () => {
  test('anonymous public HTML gets explicit private/no-cache + Vary: Cookie', () => {
    const mw = read('src/middleware.ts');
    expect(mw).toContain("'private, no-cache'");
    expect(mw).toContain("headers.append('Vary', 'Cookie')");
  });

  test('cross-site forced backup/snap downloads are refused', () => {
    const panel = read('src/pages/api/panel/[id]/[action].ts');
    expect(panel).toContain('DOWNLOAD_ACTIONS');
    expect(panel).toContain("sec-fetch-site");
  });
});
