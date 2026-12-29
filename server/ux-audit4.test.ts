import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceNotFound } from '../src/lib/workspace-not-found';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

describe('ux-audit4 regressions', () => {
  test('customer order filter hiding the selected plan disables checkout', () => {
    const src = read('src/components/CustomerWorkspace.astro');
    expect(src).toContain('selectedHidden');
    expect(src).toContain('submitBtn.disabled = selectedHidden');
    expect(src).toContain('mobileBtn.disabled = selectedHidden');
    expect(src).toContain('data-order-filter-note');
  });

  test('unknown workspace sections render a page with a way back, not plain text', async () => {
    const res = workspaceNotFound('vi', 'customer');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('href="/customer/"');
    expect(html).toContain('Không tìm thấy trang');
    const admin = await workspaceNotFound('en', 'admin').text();
    expect(admin).toContain('href="/admin/"');
    expect(read('src/pages/customer/[...section].astro')).toContain("workspaceNotFound(isEn ? 'en' : 'vi', 'customer')");
    expect(read('src/pages/admin/[...section].astro')).toContain("workspaceNotFound(lang === 'en' ? 'en' : 'vi', 'admin')");
    // The guessable URL lands on the account page instead of a 404.
    expect(read('src/pages/customer/[...section].astro')).toContain("['settings', 'tai-khoan']");
  });

  test('panel expiry date uses the same timezone as the customer list', () => {
    const src = read('src/components/GameServerPanel.astro');
    expect(src).toContain("year: 'numeric', timeZone: 'Asia/Ho_Chi_Minh' }).format(expiresTimestamp)");
  });

  test('admin customer count badges keep the space before the unit', () => {
    const src = read('src/components/AdminCustomers.astro');
    expect(src).toContain('{`${totalCustomers} ${m.customersUnit}`}');
    expect(src).toContain('{`${activeSessions} ${m.sessionsUnit}`}');
  });

  test('games empty filter state offers a clear action', () => {
    const src = read('src/pages/games/index.astro');
    expect(src).toContain('data-clear-filters');
    expect(src).toContain("searchInput.value = ''");
  });
});
