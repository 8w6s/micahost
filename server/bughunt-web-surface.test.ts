import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveClientIp } from './client-ip';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

/* Đợt 18: bề mặt web (trang khách + admin/public). */
describe('bughunt web-surface', () => {
  test('payment gateway writes are full-admin only, bank intent explicit', () => {
    const admin = read('src/pages/admin/[...section].astro');
    for (const intent of ['sepay', 'crypto', 'paypal', 'fx']) {
      const at = admin.indexOf(`if (intent === '${intent}') {`);
      expect(at).toBeGreaterThan(-1);
      expect(admin.slice(at, at + 400)).toContain('if (!fullAdmin) throw new Error(rm.noPermission);');
    }
    expect(admin).toContain("if (intent !== 'bank') throw new Error('invalid intent');");
    // Empty shapes, not bare {} (crashed AdminCommerce for limited staff).
    expect(admin).not.toContain('({} as ReturnType<typeof getPaymentSettings>)');
    expect(admin).toContain("paymentSettings: fullAdmin ? getPaymentSettings() : { bank_name: ''");
    expect(admin).toContain('wallets: []');
  });

  test('OVH duplicate intents cannot bypass the full-admin gate', () => {
    const admin = read('src/pages/admin/[...section].astro');
    const toggles = admin.split("intent === 'toggle-ovh-backup'").length - 1
      + admin.split("form.get('intent') === 'toggle-ovh-backup'").length - 1;
    expect(toggles).toBe(3);
    expect(admin.split('if (!fullAdmin) throw new Error(rm.noPermission);').length - 1)
      .toBeGreaterThanOrEqual(6);
    expect(admin).toContain("if (productId && form.has('ovh_plan_code') && fullAdmin)");
  });

  test('dashboard revenue series gated to billing/KPI bits', () => {
    const admin = read('src/pages/admin/[...section].astro');
    expect(admin).toContain(
      "section === '' && (canBilling || hasStaffPermission(account.id, 5)) ? getAdminAnalyticsSeries(14) : null",
    );
  });

  test('wake/join rate limits use resolved client IP; join limiter is module-level', () => {
    expect(read('src/pages/wake/[token].astro')).toContain('wakePageRateLimited(clientIpOf(Astro))');
    expect(read('src/pages/api/wake/[token].ts')).toContain('return clientIpOf(context);');
    const joinPage = read('src/pages/customer/sessions/join/[code].astro');
    expect(joinPage).toContain('joinPreviewRateLimited(clientIpOf(Astro))');
    expect(joinPage).not.toContain('new RateLimiter()');
    const rental = read('server/session-rental.ts');
    expect(rental).toContain('const joinPreviewLimiter = new RateLimiter();');
    // Resolver: x-real-ip only from loopback peer under trust-proxy.
    const headers = { get: (n: string) => (n === 'x-real-ip' ? '203.0.113.9' : null) };
    expect(resolveClientIp('127.0.0.1', headers, { MICAHOST_TRUST_PROXY: '1' })).toBe('203.0.113.9');
    expect(resolveClientIp('198.51.100.7', headers, { MICAHOST_TRUST_PROXY: '1' })).toBe('198.51.100.7');
    expect(resolveClientIp('127.0.0.1', headers, {})).toBe('127.0.0.1');
  });

  test('flash text from URL is never rendered raw', () => {
    for (const rel of ['src/pages/order/index.astro', 'src/pages/games/[slug].astro', 'src/pages/code/index.astro']) {
      expect(read(rel)).not.toContain('Flash.slice(6)');
    }
    expect(read('src/pages/customer/[...section].astro')).toContain("const serviceErrorDetail = '';");
    expect(read('src/pages/admin/[...section].astro')).toContain("const serviceErrorDetail = '';");
    const panel = read('src/pages/panel/[id].astro');
    expect(panel).not.toContain("const operationMessage = Astro.url.searchParams.get('op_msg')");
    const workspace = read('src/components/Workspace.astro');
    expect(workspace).not.toContain('message: flashErr');
    expect(workspace).not.toContain('message: flashOk');
  });

  test('compare matrix mirrors PlanCard pay-by-play/free pricing', () => {
    const matrix = read('src/components/CatalogCompareMatrix.astro');
    expect(matrix).toContain("plan.provision_config?.billingType === 'pay_by_play'");
    expect(matrix).toContain("plan.provision_config?.codeTier === 'free'");
    expect(matrix).toContain('data-price={String(priceCell(plan).sort)}');
  });

  test('OVH secrets use fixed mask incl. appKey', () => {
    const ovh = read('server/ovhcloud.ts');
    expect(ovh).not.toContain('clean.slice(0, 4)');
    expect(ovh).toContain("appKey: pickSecret(partial.appKey, current.appKey)");
    const pricing = read('src/components/AdminOvhPricing.astro');
    expect(pricing).not.toContain('value={settings.appKey}');
    expect(pricing).toContain('maskOvhSecret(settings.appKey)');
  });

  test('customer unknown intents do not fall through to money actions', () => {
    const customer = read('src/pages/customer/[...section].astro');
    expect(customer).toContain("if (intent !== '' && intent !== 'auto-renew') throw new Error('invalid intent');");
    expect(customer).toContain("if (intent !== '' && intent !== 'payment-reference') throw new Error('invalid intent');");
    expect(customer).toContain("if (intent !== 'password') {");
    /* Readiness must be computed on real settings and passed as
       booleans — re-deriving it from the masked sentinel dropped the
       SePay tab (sentinel shorter than min token length, đợt 20). */
    expect(customer).toContain('paymentReadiness={paymentReadiness}');
    const customerWs = read('src/components/CustomerWorkspace.astro');
    expect(customerWs).toContain('paymentReadiness?.sepay ?? isSepayPaymentReady(sepaySettings)');
    // Gateway secrets blanked before entering customer props.
    expect(customer).toContain("webhook_token: sepaySettings.webhook_token ? '••••••••' : ''");
    expect(customer).toContain("nowpayments_ipn_secret: cryptoSettings.nowpayments_ipn_secret ? '••••••••' : ''");
    expect(customer).toContain("client_secret: paypalSettings.client_secret ? '••••••••' : ''");
  });

  test('management_url renders https-only; cloud-init password autocomplete', () => {
    const panel = read('src/components/ServerControlPanel.astro');
    expect(panel).toContain('const safeManagementUrl = customerPanelUrl(service.management_url);');
    expect(panel).not.toContain('href={service.management_url}');
    expect(panel.split('autocomplete="new-password"').length - 1).toBeGreaterThanOrEqual(2);
  });
});
