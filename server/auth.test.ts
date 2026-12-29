import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-auth-'));
// Port is probed-then-released, so another process can win the race before
// Astro binds; startServer() retries on a fresh port with --strictPort
// (without it Astro silently picks a different port and the readiness poll
// would hit whoever took ours). origin/port are therefore mutable.
function freePort() {
  const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const probed = String(listener.port);
  listener.stop(true);
  return probed;
}
let port = freePort();
let origin = `http://127.0.0.1:${port}`;
const publicOrigin = 'https://micahost.example.test';
// VPS and infrastructure are hidden by default (MICAHOST_ENABLE_VPS /
// MICAHOST_ENABLE_INFRA); this E2E server opts in so the legacy VPS/IPAM/
// Proxmox flows stay covered. The default-hidden gate itself is covered by
// src/lib/features.test.ts.
// Hermetic server env: this E2E configures gateways/nodes through the admin
// UI + DB and asserts the *unconfigured* behaviour (Proxmox not configured ->
// infra_error redirect, auto-provision fails fast, infra page renders without
// a 15s Proxmox timeout). Inheriting process.env wholesale breaks that when
// another test file ran first in the same process (proxmox-*.test.ts set
// MICAHOST_PROXMOX_* at top level) or the developer shell has real
// credentials — and would point the test server at a real PVE. Strip every
// external-integration variable; keep only the ambient runtime env.
const EXTERNAL_ENV_PREFIXES = ['MICAHOST_PROXMOX_', 'OVH_', 'SEPAY_', 'NOWPAYMENTS_', 'PAYPAL_', 'TURNSTILE_', 'MICAHOST_DIRECTADMIN_', 'MICA_AGENT_', 'MICA_DOCKER_'];
const EXTERNAL_ENV_KEYS = new Set([
  'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET',
  'MICAHOST_SMTP_URL', 'MICAHOST_EMAIL_FROM', 'MICAHOST_ALLOW_PRIVATE_SMTP',
  'MICAHOST_DEMO_MODE', 'TEST_MODE', 'MICAHOST_SESSION_SECRET', 'MICAHOST_CONFIG_ENCRYPTION_KEY',
  'MICAHOST_CUSTOM_GAME_IMAGE', 'MICAHOST_CUSTOM_GAME_STARTUP', 'MICAHOST_CUSTOM_VPS_IMAGE',
  'MICAHOST_CUSTOM_VPS_PVE_NODE', 'MICAHOST_CUSTOM_VPS_TEMPLATE_VMID', 'MICAHOST_CUSTOM_WEB_IMAGE',
  'MICAHOST_NAT_PUBLIC_HOST', 'MICAHOST_SERVER_PANEL_URL', 'MICAHOST_VNC_WS_URL',
  'MICAHOST_UPDATE_PRIVATE_KEY', 'MICAHOST_UPDATE_PUBLIC_KEY', 'MICAHOST_WAKE_MODE', 'MICAHOST_WAKE_PROXY_PORT',
]);
const ambientEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    !EXTERNAL_ENV_KEYS.has(key) && !EXTERNAL_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))),
);
// Mandatory admin OTP (launch blocker 2026-12-28): this suite signs in
// as admin constantly without an SMTP server, so it runs under the
// audited emergency kill-switch. The real OTP flow (mock SMTP, gate,
// enrollment, fail-closed) is covered by server/admin-otp-e2e.test.ts.
const env = { ...ambientEnv, HOST: '127.0.0.1', MICAHOST_ORIGIN: publicOrigin, MICAHOST_DB: join(dir, 'auth.sqlite'), MICAHOST_TRUST_CLOUDFLARE: '0', MICAHOST_ENABLE_VPS: '1', MICAHOST_ENABLE_INFRA: '1', MICAHOST_WAKE_MODE: 'node', MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE: '1' };
const password = 'test-only-pw-12345';
let server: ReturnType<typeof Bun.spawn> | undefined;
let closeDatabase: typeof import('./accounts').closeDatabase | undefined;
let checkoutLocation = '';

beforeAll(async () => {
  process.env.MICAHOST_DB = env.MICAHOST_DB;
  const { database } = await import('./accounts');
  ({ closeDatabase } = await import('./accounts'));
  const { listLocations, saveCatalogProduct, savePaymentSettings } = await import('./shop');
  database();
  checkoutLocation = listLocations()[0];
  savePaymentSettings({ bank_name: 'Example Bank', bank_bin: '', account_number: '12345678', account_name: 'Example Account', note: '' });
  saveCatalogProduct({ id: 'vps-starter', kind: 'vps', name: 'VPS Starter', cpu: '2 vCPU', ram: '4 GB', disk: '40 GB', useCase: 'Test VPS package', price: 1200, enabled: true, selectedLocations: [checkoutLocation] });
  const seeded = Bun.spawnSync([process.execPath, 'server/create-admin.ts', 'admin@example.test'], {
    env: { ...env, PORT: port, MICAHOST_ADMIN_PASSWORD: password }, stdout: 'ignore', stderr: 'inherit',
  });
  expect(seeded.exitCode).toBe(0);
  await startServer();
}, 120_000); // Astro dev boot + first-route compile; very slow under CPU load

// Keep only the tail of Astro's output: enough to diagnose a failed boot
// without flooding the test log with per-request JSON lines. Draining also
// prevents the child blocking on a full pipe.
let serverOutput = '';
function drain(stream: ReadableStream<Uint8Array> | undefined) {
  if (!stream) return;
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      serverOutput = (serverOutput + decoder.decode(chunk, { stream: true })).slice(-8192);
    }
  })().catch(() => {});
}

async function stopServer() {
  if (!server) return;
  const proc = server;
  server = undefined;
  proc.kill();
  const exited = await Promise.race([
    proc.exited.then(() => true),
    Bun.sleep(10_000).then(() => false),
  ]);
  if (!exited) {
    proc.kill(9);
    await Promise.race([proc.exited, Bun.sleep(5_000)]);
  }
}

async function startServer() {
  let lastError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) {
      port = freePort();
      origin = `http://127.0.0.1:${port}`;
    }
    serverOutput = '';
    server = Bun.spawn(
      [process.execPath, '--bun', 'astro', 'dev', '--host', '127.0.0.1', '--port', port, '--strictPort'],
      { env: { ...env, PORT: port }, stdout: 'pipe', stderr: 'pipe' },
    );
    drain(server.stdout as ReadableStream<Uint8Array>);
    drain(server.stderr as ReadableStream<Uint8Array>);
    let exitCode: number | null = null;
    void server.exited.then((code) => { exitCode = code; });
    // Deadline-based poll; each probe is time-boxed so a half-open server
    // (accepts the socket, never replies) cannot stall the hook.
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && exitCode === null) {
      try {
        const res = await fetch(`${origin}/login/`, { redirect: 'manual', signal: AbortSignal.timeout(3_000) });
        if (res.ok) return;
      } catch {}
      await Bun.sleep(100);
    }
    lastError = exitCode !== null
      ? `astro exited with code ${exitCode} on attempt ${attempt}`
      : `astro not ready within 60s on attempt ${attempt}`;
    await stopServer();
    // A live-but-unready server is a real failure, not a port race: only
    // retry when the process died (e.g. lost the probed port).
    if (exitCode === null) break;
  }
  throw new Error(`Máy chủ test chưa sẵn sàng: ${lastError}\n--- astro output (tail) ---\n${serverOutput}`);
}

afterAll(async () => {
  await stopServer();
  closeDatabase?.();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

function get(path: string, cookie = '') {
  return fetch(origin + path, { redirect: 'manual', headers: { cookie } });
}

function post(action: string, fields: Record<string, string>, cookie = '', requestOrigin = publicOrigin) {
  return fetch(`${origin}/api/auth/${action}`, {
    method: 'POST', redirect: 'manual', headers: { origin: requestOrigin, cookie },
    body: new URLSearchParams(fields),
  });
}

function session(response: Response) {
  const cookie = response.headers.get('set-cookie');
  expect(cookie).toStartWith('__Host-');
  expect(cookie).toContain('Secure');
  expect(cookie).toContain('HttpOnly');
  expect(cookie).toContain('SameSite=Lax');
  return cookie!.split(';')[0];
}

test('M1 bughunt6: agent wake callback qua middleware không cần Origin, route thường vẫn bị chặn', async () => {
  // The agent's fetch sends no Origin header: the signed callback must
  // reach its handler (401 missing signature), not die at the
  // middleware Origin check (403) like it did before the exemption.
  const wake = await fetch(`${origin}/api/agent/wake`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ v: 1, nodeId: 'smoke-node', serviceId: 'smoke-service' }),
  });
  expect(wake.status).toBe(401);
  const wakeBody = await wake.json() as { accepted?: boolean; error?: string };
  expect(wakeBody.accepted).toBe(false);
  expect(wakeBody.error).toContain('signature');
  // Contrast: an ordinary browser POST without Origin is still 403.
  const logout = await fetch(`${origin}/api/auth/logout`, { method: 'POST' });
  expect(logout.status).toBe(403);
});

test('Dashboard yêu cầu phiên đăng nhập', async () => {
  for (const path of ['/customer/services/', '/admin/products/', '/panel/']) {
    const response = await get(path);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/login/');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  }
});

test('Đăng ký chỉ tạo khách hàng và đăng xuất thu hồi phiên', async () => {
  const email = 'customer@example.test';
  const signup = await post('register', { email, password, confirmation: password, role: 'admin' });
  expect(signup.headers.get('location')).toBe('/customer/');
  const cookie = session(signup);
  expect((await get('/customer/services/', cookie)).status).toBe(200);
  expect((await get('/admin/orders/', cookie)).headers.get('location')).toBe('/customer/');
  expect((await post('logout', {}, cookie, 'https://foreign.example')).status).toBe(403);
  expect((await get('/customer/', cookie)).status).toBe(200);
  expect((await post('logout', {}, cookie)).headers.get('location')).toBe('/login/?signed_out=1');
  expect((await get('/customer/', cookie)).headers.get('location')).toBe('/login/');
  expect((await post('login', { email, password: 'incorrect' })).headers.get('location')).toBe('/login/?error=invalid');
  const login = await post('login', { email, password });
  expect(login.headers.get('location')).toBe('/customer/');
  expect(session(login)).not.toBe(cookie);
});


test('Đăng ký giữ lựa chọn VPS trong checkout', async () => {
  const legacyNext = '/customer/order?loai=vps&goi=vps-starter';
  const next = '/customer/order/?type=vps&plan=vps-starter';
  const email = 'checkout@example.test';
  const signup = await post('register', { email, password, confirmation: password, next: legacyNext });
  const cookie = session(signup);
  expect(signup.headers.get('location')).toBe(next);

  const checkout = await get(next, cookie);
  expect(checkout.status).toBe(200);
  const checkoutHtml = await checkout.text();
  expect(checkoutHtml).toContain('VPS Starter');
  expect(checkoutHtml).toContain('Cloud VPS');

  const purchase = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie },
    body: new URLSearchParams({
      product_id: 'vps-starter',
      location: checkoutLocation,
      term_months: '1',
      idempotency_key: '00000000-0000-4000-8000-000000000001',
    }),
  });
  expect(purchase.status).toBe(303);
  const invoicePath = purchase.headers.get('location') ?? '';
  expect(invoicePath).toMatch(/^\/customer\/invoices\/[0-9a-f-]{36}\/$/i);
  const invoice = await get(invoicePath, cookie);
  expect(invoice.status).toBe(200);
  const invoiceHtml = await invoice.text();
  expect(invoiceHtml).toContain('VPS Starter');
  expect(invoiceHtml).toContain('1.200');

  const legacyInvoicePath = invoicePath.replace('/invoices/', '/hoa-don/');
  const legacyInvoice = await get(legacyInvoicePath, cookie);
  expect(legacyInvoice.status).toBe(308);
  expect(legacyInvoice.headers.get('location')).toBe(invoicePath);

  const retry = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie },
    body: new URLSearchParams({
      product_id: 'vps-starter',
      location: checkoutLocation,
      term_months: '1',
      idempotency_key: '00000000-0000-4000-8000-000000000001',
    }),
  });
  expect(retry.status).toBe(303);
  expect(retry.headers.get('location')).toBe(invoicePath);

  const login = await post('login', { email, password, next: legacyNext });
  expect(login.headers.get('location')).toBe(next);
});

test('Thanh toán được đối soát rồi chuyển sang cấp phát máy chủ', async () => {
  const email = 'provision@example.test';
  const signup = await post('register', { email, password, confirmation: password });
  const customerCookie = session(signup);
  const purchase = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: customerCookie },
    body: new URLSearchParams({
      product_id: 'vps-starter',
      location: checkoutLocation,
      term_months: '1',
      idempotency_key: '00000000-0000-4000-8000-000000000002',
    }),
  });
  expect(purchase.status).toBe(303);
  const invoicePath = purchase.headers.get('location') ?? '';
  const invoiceId = /\/invoices\/([0-9a-f-]{36})\//i.exec(invoicePath)?.[1];
  expect(invoiceId).toBeDefined();

  const reference = 'BANK-REF-2026-001';
  const report = await fetch(origin + invoicePath, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: customerCookie },
    body: new URLSearchParams({ reference }),
  });
  expect(report.status).toBe(303);
  expect(report.headers.get('location')).toBe(invoicePath + '?payment=pending');

  const adminLogin = await post('login', { email: 'admin@example.test', password });
  const adminCookie = session(adminLogin);
  const review = await fetch(origin + '/admin/invoices/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({ invoice_id: invoiceId!, decision: 'confirm' }),
  });
  expect(review.status).toBe(303);
  expect(review.headers.get('location')).toBe('/admin/invoices/?saved=1');

  const queue = await get('/admin/services/', adminCookie);
  expect(queue.status).toBe(200);
  const queueHtml = await queue.text();
  expect(queueHtml).toContain(email);
  const serviceId = /name="service_id" value="([0-9a-f-]{36})"/i.exec(queueHtml)?.[1];
  expect(serviceId).toBeDefined();

  const activation = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      service_id: serviceId!,
      intent: 'activate',
      hostname: 'vps-01.example.test',
      ip_address: '203.0.113.10',
      management_url: 'https://panel.example.test',
    }),
  });
  expect(activation.status).toBe(303);

  const customerService = await get(`/customer/services/${serviceId}/`, customerCookie);
  expect(customerService.status).toBe(200);
  const serviceHtml = await customerService.text();
  expect(serviceHtml).toContain('203.0.113.10');
  expect(serviceHtml).toContain('vps-01.example.test');
  expect(serviceHtml).toContain('panel.example.test');

  const customerDash = await get('/customer/', customerCookie);
  expect(customerDash.status).toBe(200);
  const customerDashHtml = await customerDash.text();
  expect(customerDashHtml).toContain('Cloud VPS');
  expect(customerDashHtml).toContain('Panel server');
  expect(customerDashHtml).toContain('Đơn hàng gần đây');
  expect(customerDashHtml).toContain('Hóa đơn gần đây');
  expect(customerDashHtml).toContain(`/panel/${serviceId}/`);

  const panelHub = await get('/panel/', customerCookie);
  expect(panelHub.status).toBe(200);
  const panelHubHtml = await panelHub.text();
  expect(panelHubHtml).toContain('Máy chủ của tôi');
  expect(panelHubHtml).toContain('VPS Starter');
  expect(panelHubHtml).toContain('Danh sách VPS');

  const panelLegacy = await get('/panel/servers/', customerCookie);
  expect(panelLegacy.status).toBe(308);
  expect(panelLegacy.headers.get('location')).toBe('/panel/');
});

test('Admin vào đúng khu quản trị và không vào khu khách hàng', async () => {
  const login = await post('login', { email: 'admin@example.test', password });
  expect(login.headers.get('location')).toBe('/admin/');
  const cookie = session(login);
  const adminDash = await get('/admin/', cookie);
  expect(adminDash.status).toBe(200);
  const adminDashHtml = await adminDash.text();
  expect(adminDashHtml).toContain('Doanh thu đã thu');
  expect(adminDashHtml).toContain('Dịch vụ vận hành');
  expect(adminDashHtml).toContain('Cấp phát Proxmox');
  expect(adminDashHtml).toContain('Ticket đang mở');
  expect((await get('/admin/products/', cookie)).status).toBe(200);
  const adminClientArea = await get('/customer/', cookie);
  expect(adminClientArea.status).toBe(200);
  expect(await adminClientArea.text()).toContain('KHU VỰC KHÁCH HÀNG');
});

test('Gói thiếu vị trí được lưu thành bản nháp với hướng dẫn mở bán', async () => {
  const login = await post('login', { email: 'admin@example.test', password });
  const cookie = session(login);
  const response = await fetch(origin + '/admin/products/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie },
    body: new URLSearchParams({
      kind: 'vps',
      name: 'VPS Chờ cấu hình',
      use_case: 'Gói VPS đang chờ cấu hình vị trí',
      cpu: '1 vCPU',
      ram: '2 GB',
      disk: '20 GB',
      price: '150000',
      enabled: '1',
    }),
  });
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe('/admin/products/?saved=draft');

  const page = await get('/admin/products/?saved=draft', cookie);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain('Đã lưu gói dưới dạng bản nháp');
  expect(html).toContain('VPS Chờ cấu hình');
});

test('Redirect hạ tầng tiếng Việt, Admin truy cập Panel và fallback danh mục VPS trên trang chủ', async () => {
  const login = await post('login', { email: 'admin@example.test', password });
  const adminCookie = session(login);

  for (const legacyPath of ['/admin/ha-tang/', '/quan-tri/ha-tang/']) {
    const res = await get(legacyPath, adminCookie);
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe('/admin/infrastructure/');
  }

  const provisionRedirect = await fetch(origin + '/admin/infrastructure/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({ intent: 'proxmox-provision', node: 'pve1' }),
  });
  expect(provisionRedirect.status).toBe(303);
  expect(provisionRedirect.headers.get('location')).toMatch(/^\/admin\/infrastructure\/\?infra_error=/);

  const adminPanel = await get('/panel/', adminCookie);
  expect(adminPanel.status).toBe(200);
  const adminPanelHtml = await adminPanel.text();
  expect(adminPanelHtml).toContain('Toàn bộ Cloud VPS');
  expect(adminPanelHtml).toContain('VPS Starter');
  expect(adminPanelHtml).toContain('href="/customer/');

  const match = adminPanelHtml.match(/\/panel\/([0-9a-f-]{36})\//i);
  expect(match).not.toBeNull();
  const legacyServerRedirect = await get(`/panel/servers/${match![1]}/`, adminCookie);
  expect(legacyServerRedirect.status).toBe(308);
  expect(legacyServerRedirect.headers.get('location')).toBe(`/panel/${match![1]}/`);
  const adminServerDetail = await get(`/panel/${match![1]}/`, adminCookie);
  expect(adminServerDetail.status).toBe(200);
  const adminDetailHtml = await adminServerDetail.text();
  expect(adminDetailHtml).toContain('VPS Starter');
  expect(adminDetailHtml).not.toContain('href="/customer/services/"');

  const homeHtml = await (await get('/')).text();
  expect(homeHtml).toContain('data-filter="vps" aria-pressed="true"');
  expect(homeHtml).toMatch(/<article class="plan-card" data-plan-id="[^"]*" data-kind="vps"[^>]*>/);
  expect(homeHtml).not.toContain('data-kind="vps" hidden');

  const servicesHtml = await (await get('/services/')).text();
  expect(servicesHtml).toContain('href="/vps/#cau-hinh"');
  expect(servicesHtml).not.toContain('href="#hosting">Xem gói');
});

test('Cổng thanh toán đa phương thức: SePay webhook, Crypto đa coin/fiat, NOWPayments IPN, PayPal và trang quên mật khẩu', async () => {
  const forgotHtml = await (await get('/forgot-password/')).text();
  expect(forgotHtml).toContain('Quên mật khẩu');
  expect(forgotHtml).toContain('Chưa thể gửi email khôi phục');

  const adminLogin = await post('login', { email: 'admin@example.test', password });
  const adminCookie = session(adminLogin);

  const sepayToken = 'sepay-secret-token-2026-0123456789';
  const ipnSecret = 'nowpay-ipn-secret-2026';

  const saveSepay = await fetch(origin + '/admin/settings/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'sepay',
      sepay_enabled: '1',
      sepay_bank_code: 'MB',
      sepay_account_number: '9988776655',
      sepay_account_name: 'CONG TY MICAHOST',
      sepay_memo_prefix: 'MH',
      sepay_webhook_token: sepayToken,
    }),
  });
  expect(saveSepay.status).toBe(303);
  expect(saveSepay.headers.get('location')).toMatch(/^\/admin\/settings\/\?saved=sepay&sepay_resnapshotted=\d+#sepay$/);

  const saveFx = await fetch(origin + '/admin/settings/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'fx',
      fx_USD: '25500',
      fx_EUR: '27500',
    }),
  });
  expect(saveFx.status).toBe(303);
  expect(saveFx.headers.get('location')).toBe('/admin/settings/?saved=fx#fx');

  const saveCrypto = await fetch(origin + '/admin/settings/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'crypto',
      crypto_enabled: '1',
      crypto_mode: 'both',
      crypto_default_fiat: 'USD',
      crypto_markup_percent: '2',
      nowpayments_api_key: 'np-test-api-key',
      nowpayments_ipn_secret: ipnSecret,
      rate_USDT: '1',
      rate_BTC: '90000',
      'wallet_enabled_usdt-trc20': '1',
      'wallet_addr_usdt-trc20': 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE',
      'wallet_enabled_btc': '1',
      'wallet_addr_btc': 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
    }),
  });
  expect(saveCrypto.status).toBe(303);
  expect(saveCrypto.headers.get('location')).toBe('/admin/settings/?saved=crypto#crypto');

  const savePaypal = await fetch(origin + '/admin/settings/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'paypal',
      paypal_enabled: '1',
      paypal_mode: 'sandbox',
      paypal_currency: 'USD',
      paypal_fee_percent: '3.5',
      paypal_client_id: 'paypal-sandbox-client-id',
      paypal_client_secret: 'paypal-sandbox-client-secret',
      paypal_webhook_id: 'WH-TEST-001',
    }),
  });
  expect(savePaypal.status).toBe(303);
  expect(savePaypal.headers.get('location')).toBe('/admin/settings/?saved=paypal#paypal');

  const buyerEmail = 'gateway-buyer@example.test';
  const reg = await post('register', { email: buyerEmail, password, confirmation: password });
  const buyerCookie = session(reg);

  const createInv1 = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      kind: 'vps',
      product_id: 'vps-starter',
      location: checkoutLocation,
      term_months: '1',
      idempotency_key: '00000000-0000-4000-8000-000000000101',
    }),
  });
  expect(createInv1.status).toBe(303);
  const inv1Path = createInv1.headers.get('location') ?? '';
  const inv1Id = /\/invoices\/([0-9a-f-]{36})\//i.exec(inv1Path)?.[1];
  expect(inv1Id).toBeDefined();

  const invHtml = await (await get(`${inv1Path}?tab=crypto&fiat=EUR&coin=btc`, buyerCookie)).text();
  expect(invHtml).toContain('Chuyển khoản QR (SePay)');
  expect(invHtml).toContain('Crypto (USDT / BTC · Quốc tế)');
  expect(invHtml).toContain('PayPal (USD)');
  expect(invHtml).toContain('bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh');
  expect(invHtml).toContain('EUR');
  expect(invHtml).toContain('BTC');
  expect(invHtml).toContain('data:image/png;base64,');

  const memoMatch = /data-copy-payment="(MH[A-Z0-9]+)"/.exec(invHtml);
  expect(memoMatch).not.toBeNull();
  const sepayMemo = memoMatch![1];

  const badSepay = await fetch(origin + '/api/payments/sepay/webhook', {
    method: 'POST',
    headers: { Authorization: 'Apikey wrong-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 9001, transferType: 'in', transferAmount: 1200, content: sepayMemo }),
  });
  expect(badSepay.status).toBe(401);

  const okSepay = await fetch(origin + '/api/payments/sepay/webhook', {
    method: 'POST',
    headers: { Authorization: `Apikey ${sepayToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 9001,
      gateway: 'MBBank',
      accountNumber: '9988776655',
      transferType: 'in',
      transferAmount: 1200,
      content: `Chuyen khoan ${sepayMemo}`,
      referenceCode: 'FT260009001',
    }),
  });
  expect(okSepay.status).toBe(200);
  const sepayRes = (await okSepay.json()) as { ok: boolean; settled?: boolean };
  expect(sepayRes.ok).toBe(true);
  expect(sepayRes.settled).toBe(true);

  const dupSepay = await fetch(origin + '/api/payments/sepay/webhook', {
    method: 'POST',
    headers: { Authorization: `Apikey ${sepayToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 9001, transferType: 'in', transferAmount: 1200, content: sepayMemo }),
  });
  expect(dupSepay.status).toBe(200);
  const dupRes = (await dupSepay.json()) as { ok: boolean; settled?: boolean; ignored?: string };
  expect(dupRes.ok).toBe(true);
  expect(dupRes.settled).not.toBe(true);
  expect(dupRes.ignored).toBe('duplicate');

  const inv1PaidHtml = await (await get(inv1Path, buyerCookie)).text();
  expect(inv1PaidHtml).toContain('Đã thanh toán');

  const inv1StatusRes = await get(`/api/invoices/${inv1Id}/status`, buyerCookie);
  expect(inv1StatusRes.status).toBe(200);
  const inv1StatusJson = (await inv1StatusRes.json()) as { status: string; service_id: string | null; service_status: string | null };
  expect(inv1StatusJson.status).toBe('paid');
  expect(inv1StatusJson.service_id).toBeTruthy();
  expect(inv1StatusJson.service_status).toBe('pending');

  const createInv2 = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      kind: 'vps',
      product_id: 'vps-starter',
      location: checkoutLocation,
      term_months: '1',
      idempotency_key: '00000000-0000-4000-8000-000000000102',
    }),
  });
  expect(createInv2.status).toBe(303);
  const inv2Path = createInv2.headers.get('location') ?? '';
  const inv2Id = /\/invoices\/([0-9a-f-]{36})\//i.exec(inv2Path)?.[1];
  expect(inv2Id).toBeDefined();

  const badCryptoSig = await fetch(origin + '/api/payments/crypto/webhook', {
    method: 'POST',
    headers: { 'x-nowpayments-sig': 'deadbeef', 'Content-Type': 'application/json' },
    body: JSON.stringify({ payment_id: 7701, payment_status: 'finished', order_id: inv2Id }),
  });
  expect(badCryptoSig.status).toBe(401);

  const npPayload = {
    order_id: inv2Id,
    pay_address: 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE',
    pay_amount: 0.05,
    pay_currency: 'usdttrc20',
    payment_id: 7701,
    payment_status: 'finished',
    price_amount: 0.05,
    price_currency: 'usd',
  };
  const sortedKeys: Record<string, unknown> = {};
  for (const k of Object.keys(npPayload).sort()) sortedKeys[k] = npPayload[k as keyof typeof npPayload];
  const validSig = createHmac('sha512', ipnSecret).update(JSON.stringify(sortedKeys)).digest('hex');

  const { listAdminInvoices, submitGatewayPaymentReference } = await import('./shop');
  const inv2Record = listAdminInvoices().find((inv) => inv.id === inv2Id);
  expect(inv2Record).toBeDefined();
  submitGatewayPaymentReference(inv2Id!, inv2Record!.account_id, 'NOWPAY-TEST-7701', 'crypto', {
    gateway: 'nowpayments',
    providerInvoiceId: 'TEST-7701',
    priceAmount: 0.05,
    priceCurrency: 'usd',
    fiat: 'USD',
  });

  const okCrypto = await fetch(origin + '/api/payments/crypto/webhook', {
    method: 'POST',
    headers: { 'x-nowpayments-sig': validSig, 'Content-Type': 'application/json' },
    body: JSON.stringify(npPayload),
  });
  expect(okCrypto.status).toBe(200);
  const inv2PaidHtml = await (await get(inv2Path, buyerCookie)).text();
  expect(inv2PaidHtml).toContain('Đã thanh toán');

  const badPaypal = await fetch(origin + '/api/payments/paypal/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event_type: 'PAYMENT.CAPTURE.COMPLETED' }),
  });
  expect(badPaypal.status).toBe(401);

  const saveAutoPkg = await fetch(origin + '/admin/products/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      product_id: 'vps-auto-test',
      kind: 'vps',
      name: 'VPS Auto Test',
      use_case: 'Auto provision test package',
      cpu: '4 vCPU',
      ram: '8 GB',
      disk: '80 GB NVMe',
      price: '350000',
      enabled: '1',
      location: checkoutLocation,
      prov_pve_node: 'pve-node-1',
      prov_template_vmid: '9000',
      prov_os: 'Debian 12 Bookworm',
    }),
  });
  expect(saveAutoPkg.status).toBe(303);
  expect(saveAutoPkg.headers.get('location')).toBe('/admin/products/?saved=product');

  const orderPage = await get('/customer/order/?type=vps&plan=vps-auto-test', buyerCookie);
  expect(orderPage.status).toBe(200);
  const orderHtml = await orderPage.text();
  expect(orderHtml).toContain('Debian 12 Bookworm');
  expect(orderHtml).toContain('Các kỳ tiếp theo');

  const createAutoInv = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      kind: 'vps',
      product_id: 'vps-auto-test',
      location: checkoutLocation,
      term_months: '1',
      idempotency_key: '00000000-0000-4000-8000-000000000103',
    }),
  });
  expect(createAutoInv.status).toBe(303);
  const autoInvPath = createAutoInv.headers.get('location') ?? '';
  expect(autoInvPath).toContain('/customer/invoices/');
  const autoInvId = /\/invoices\/([0-9a-f-]{36})\//i.exec(autoInvPath)?.[1];
  expect(autoInvId).toBeDefined();

  const autoInvRecord = listAdminInvoices().find((inv) => inv.id === autoInvId);
  expect(autoInvRecord).toBeDefined();
  const testSepayPost = await fetch(origin + '/admin/settings/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'test-sepay',
      test_invoice_number: autoInvRecord!.number,
      test_amount: '350000',
    }),
  });
  expect(testSepayPost.status).toBe(303);
  expect(testSepayPost.headers.get('location')).toContain('sepay_test=settled');

  const autoStatusRes = await get(`/api/invoices/${autoInvId}/status`, buyerCookie);
  const autoStatus = (await autoStatusRes.json()) as { status: string; service_id: string | null; service_status: string | null };
  expect(autoStatus.status).toBe('paid');
  expect(autoStatus.service_id).toBeTruthy();
  expect(autoStatus.service_status).toBe('failed');

  const retryRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'retry-provision',
      service_id: autoStatus.service_id!,
    }),
  });
  expect(retryRes.status).toBe(303);
  expect(retryRes.headers.get('location')).toBe('/admin/services/?saved=1');

  const edBlob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from('ssh-ed25519', 'ascii'),
    Buffer.from([0, 0, 0, 32]),
    Buffer.alloc(32, 7),
  ]);
  const sampleSshPub = `ssh-ed25519 ${edBlob.toString('base64')} qa-laptop`;
  const addSshRes = await fetch(origin + '/customer/account/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      intent: 'add-ssh-key',
      ssh_label: 'Laptop QA',
      ssh_public_key: sampleSshPub,
    }),
  });
  expect(addSshRes.status).toBe(303);
  expect(addSshRes.headers.get('location')).toBe('/customer/account/?saved=ssh-key');

  const accountAfterSsh = await get('/customer/account/', buyerCookie);
  const accountAfterSshHtml = await accountAfterSsh.text();
  expect(accountAfterSshHtml).toContain('Laptop QA');
  expect(accountAfterSshHtml).toContain('SHA256:');
  const keyIdMatch = /name="key_id"\s+value="([0-9a-f-]+)"/i.exec(accountAfterSshHtml);
  expect(keyIdMatch).not.toBeNull();

  const orderWithSshVault = await get('/customer/order/?type=vps&plan=vps-auto-test', buyerCookie);
  const orderWithSshVaultHtml = await orderWithSshVault.text();
  expect(orderWithSshVaultHtml).toContain('Chọn từ Kho SSH');
  expect(orderWithSshVaultHtml).toContain('data-fill-ssh=');

  const checkoutSaveBlob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from('ssh-ed25519', 'ascii'),
    Buffer.from([0, 0, 0, 32]),
    Buffer.alloc(32, 9),
  ]);
  const checkoutSaveKey = `ssh-ed25519 ${checkoutSaveBlob.toString('base64')} checkout-desktop`;
  const checkoutWithSaveRes = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      kind: 'vps',
      product_id: 'vps-auto-test',
      location: checkoutLocation,
      term_months: '1',
      idempotency_key: '00000000-0000-4000-8000-000000000104',
      ssh_public_key: checkoutSaveKey,
      save_ssh_key: '1',
      ssh_key_label: 'PC Checkout',
    }),
  });
  expect(checkoutWithSaveRes.status).toBe(303);

  const accountWithTwoKeys = await (await get('/customer/account/', buyerCookie)).text();
  expect(accountWithTwoKeys).toContain('PC Checkout');

  const delSshRes = await fetch(origin + '/customer/account/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      intent: 'delete-ssh-key',
      key_id: keyIdMatch![1],
    }),
  });
  expect(delSshRes.status).toBe(303);
  expect(delSshRes.headers.get('location')).toBe('/customer/account/?saved=ssh-removed');

  const accountAfterDel = await get('/customer/account/', buyerCookie);
  const afterDelHtml = await accountAfterDel.text();
  expect(afterDelHtml).not.toContain('Laptop QA');
  expect(afterDelHtml).toContain('PC Checkout');

  const createCouponRes = await fetch(origin + '/admin/coupons/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'save-coupon',
      code: 'MICA20',
      description: 'Giảm 20% VPS QA',
      discount_type: 'percent',
      discount_value: '20',
      applies_to: 'vps',
      min_amount: '100000',
      max_uses: '5',
      enabled: '1',
    }),
  });
  expect(createCouponRes.status).toBe(303);
  expect(createCouponRes.headers.get('location')).toBe('/admin/coupons/?saved=1');

  const validCouponRes = await get('/api/coupons/validate?code=mica20&product_id=vps-auto-test&term=1', buyerCookie);
  expect(validCouponRes.status).toBe(200);
  const validCouponJson = (await validCouponRes.json()) as {
    valid: boolean;
    code: string;
    discountAmount: number;
    finalAmount: number;
  };
  expect(validCouponJson.valid).toBe(true);
  expect(validCouponJson.code).toBe('MICA20');
  expect(validCouponJson.discountAmount).toBe(70000);
  expect(validCouponJson.finalAmount).toBe(280000);

  const badCouponRes = await get('/api/coupons/validate?code=NOPE99&product_id=vps-auto-test&term=1', buyerCookie);
  expect(badCouponRes.status).toBe(400);

  const badOrderRes = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      kind: 'vps',
      product_id: 'vps-auto-test',
      location: checkoutLocation,
      term_months: '1',
      idempotency_key: '00000000-0000-4000-8000-000000000105',
      selected_os: 'Rocky Linux 9',
      coupon_code: 'NOPE99',
    }),
  });
  expect(badOrderRes.status).toBe(303);
  expect(badOrderRes.headers.get('location')).toContain('error=coupon');

  const couponOrderRes = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      kind: 'vps',
      product_id: 'vps-auto-test',
      location: checkoutLocation,
      term_months: '1',
      idempotency_key: '00000000-0000-4000-8000-000000000106',
      selected_os: 'Rocky Linux 9',
      coupon_code: 'MICA20',
    }),
  });
  expect(couponOrderRes.status).toBe(303);
  const couponInvLoc = couponOrderRes.headers.get('location')!;
  expect(couponInvLoc).toMatch(/^\/customer\/invoices\/[0-9a-f-]+\/$/);
  const couponInvHtml = await (await get(couponInvLoc, buyerCookie)).text();
  expect(couponInvHtml).toContain('280.000');
  expect(couponInvHtml).toContain('MICA20');
  expect(couponInvHtml).toContain('Rocky Linux 9');

  const auditPageRes = await get('/admin/audit/', adminCookie);
  expect(auditPageRes.status).toBe(200);
  const auditHtml = await auditPageRes.text();
  expect(auditHtml).toContain('MICA20');

  // --- Wallet, Topup, 1-Click Balance Pay, Manual Renewal, OS Reinstall & Analytics Chart ---
  const adminCustHtml = await (await get('/admin/customers/', adminCookie)).text();
  const buyerRowEscaped = buyerEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const buyerAccMatch = new RegExp(`${buyerRowEscaped}[\\s\\S]*?name="account_id"\\s+value="(\\d+)"`, 'i').exec(adminCustHtml);
  expect(buyerAccMatch).not.toBeNull();
  const buyerAccountId = buyerAccMatch![1];

  const adjustBalanceRes = await fetch(origin + '/admin/customers/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'adjust-balance',
      account_id: buyerAccountId,
      delta_amount: '150000',
      note: 'Hoàn tiền QA',
    }),
  });
  expect(adjustBalanceRes.status).toBe(303);
  expect(adjustBalanceRes.headers.get('location')).toBe('/admin/customers/?saved=1');

  const walletAfterAdjustHtml = await (await get('/customer/wallet/', buyerCookie)).text();
  expect(walletAfterAdjustHtml).toContain('150.000 ₫');
  expect(walletAfterAdjustHtml).toContain('Hoàn tiền QA');

  const topupCreateRes = await fetch(origin + '/customer/wallet/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      intent: 'topup',
      amount: '300000',
    }),
  });
  expect(topupCreateRes.status).toBe(303);
  const topupInvLoc = topupCreateRes.headers.get('location')!;
  expect(topupInvLoc).toMatch(/^\/customer\/invoices\/[0-9a-f-]+\/$/);

  const topupInvHtml = await (await get(topupInvLoc, buyerCookie)).text();
  expect(topupInvHtml).toContain('HÓA ĐƠN NẠP VÍ');
  expect(topupInvHtml).toContain('300.000 ₫');
  const topupMemoMatch = /(MH[0-9A-Z]+)/.exec(topupInvHtml);
  expect(topupMemoMatch).not.toBeNull();

  const sepayTopupRes = await fetch(origin + '/api/payments/sepay/webhook', {
    method: 'POST',
    headers: { Authorization: `Apikey ${sepayToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 99002,
      gateway: 'MBBank',
      accountNumber: '9988776655',
      transferType: 'in',
      transferAmount: 300000,
      content: `Nap vi ${topupMemoMatch![1]}`,
      referenceCode: 'FT260099002',
    }),
  });
  expect(sepayTopupRes.status).toBe(200);
  const sepayTopupJson = (await sepayTopupRes.json()) as { ok: boolean; settled?: boolean };
  expect(sepayTopupJson.ok).toBe(true);
  expect(sepayTopupJson.settled).toBe(true);

  const walletAfterTopupHtml = await (await get('/customer/wallet/', buyerCookie)).text();
  expect(walletAfterTopupHtml).toContain('456.000 ₫'); // 150k + nạp 300k + bonus VietQR 2% (6k)
  expect(walletAfterTopupHtml).toContain('Nạp ví');

  const payByBalanceRes = await fetch(origin + couponInvLoc, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({ intent: 'pay-balance' }),
  });
  expect(payByBalanceRes.status).toBe(303);
  expect(payByBalanceRes.headers.get('location')).toBe(`${couponInvLoc}?paid_balance=1`);

  const couponInvPaidHtml = await (await get(couponInvLoc, buyerCookie)).text();
  expect(couponInvPaidHtml).toContain('Đã thanh toán');
  const walletAfterSpendHtml = await (await get('/customer/wallet/', buyerCookie)).text();
  expect(walletAfterSpendHtml).toContain('176.000 ₫');
  expect(walletAfterSpendHtml).toContain('Thanh toán hóa đơn');

  const buyerSvcMatch = /\/customer\/services\/([0-9a-f-]{36})\//i.exec(couponInvPaidHtml);
  expect(buyerSvcMatch).not.toBeNull();
  const buyerServiceId = buyerSvcMatch![1];

  const activateBuyerSvcRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'activate',
      service_id: buyerServiceId,
      ip_address: '103.88.99.22',
      hostname: 'buyer-vps-01.example.test',
      ssh_username: 'root',
      ssh_port: '22',
    }),
  });
  expect(activateBuyerSvcRes.status).toBe(303);
  expect(activateBuyerSvcRes.headers.get('location')).toBe('/admin/services/?saved=1');

  const svcDetailHtml = await (await get(`/customer/services/${buyerServiceId}/`, buyerCookie)).text();
  expect(svcDetailHtml).toContain('OS ưu tiên &amp; SSH Key');
  expect(svcDetailHtml).toContain('Gia hạn +3 tháng');

  const reinstallRes = await fetch(origin + `/customer/services/${buyerServiceId}/`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      intent: 'reinstall-os',
      target_os: 'Debian 12 Bookworm',
      ssh_public_key: '',
    }),
  });
  expect(reinstallRes.status).toBe(303);
  expect(reinstallRes.headers.get('location')).toBe(`/customer/services/${buyerServiceId}/?saved=reinstall`);

  const svcAfterReinstallHtml = await (await get(`/customer/services/${buyerServiceId}/`, buyerCookie)).text();
  expect(svcAfterReinstallHtml).toContain('Debian 12 Bookworm');

  const manualRenewRes = await fetch(origin + `/customer/services/${buyerServiceId}/`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      intent: 'renew-now',
      term_months: '3',
    }),
  });
  expect(manualRenewRes.status).toBe(303);
  const manualRenewLoc = manualRenewRes.headers.get('location')!;
  expect(manualRenewLoc).toMatch(/^\/customer\/invoices\/[0-9a-f-]+\/$/);
  const manualRenewHtml = await (await get(manualRenewLoc, buyerCookie)).text();
  expect(manualRenewHtml).toContain('3 tháng');

  const adminOverviewHtml = await (await get('/admin/', adminCookie)).text();
  expect(adminOverviewHtml).toContain('Biểu đồ doanh thu 14 ngày gần nhất');
  expect(adminOverviewHtml).toContain('Phân bổ theo cổng thanh toán');
  expect(adminOverviewHtml).toContain('data-live-clock');

  const buyerOverviewHtml = await (await get('/customer/', buyerCookie)).text();
  expect(buyerOverviewHtml).toContain('Biểu đồ chi tiêu 14 ngày gần nhất');
  expect(buyerOverviewHtml).toContain('ws-top-wallet');
  expect(buyerOverviewHtml).toContain('176.000 ₫'); // gồm bonus nạp VietQR 6.000

  // --- Public /status/, Catalog Comparison Matrix, Plan Upgrade Proration, Admin Refund, CSV Export & Session Revoke ---
  const statusPageRes = await get('/status/');
  expect(statusPageRes.status).toBe(200);
  const statusPageHtml = await statusPageRes.text();
  expect(statusPageHtml).toContain('Cấu hình dịch vụ');
  expect(statusPageHtml).toContain('Cloud VPS');
  expect(statusPageHtml).toContain('Khu vực máy chủ');
  expect(statusPageHtml).toContain('Chưa có node hạ tầng liên kết');

  const servicesCompareHtml = await (await get('/services/')).text();
  expect(servicesCompareHtml).toContain('Bảng so sánh');
  expect(servicesCompareHtml).toContain('data-catalog-search');

  const saveUpgradePkg = await fetch(origin + '/admin/products/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      product_id: 'vps-pro-upgrade',
      kind: 'vps',
      name: 'VPS Pro Upgrade',
      use_case: 'High tier VPS for proration test',
      cpu: '8 vCPU',
      ram: '16 GB',
      disk: '160 GB NVMe',
      price: '500000',
      enabled: '1',
      location: checkoutLocation,
    }),
  });
  expect(saveUpgradePkg.status).toBe(303);

  const svcWithUpgradeHtml = await (await get(`/customer/services/${buyerServiceId}/`, buyerCookie)).text();
  expect(svcWithUpgradeHtml).toContain('Nâng cấp gói');
  expect(svcWithUpgradeHtml).toContain('VPS Pro Upgrade');
  expect(svcWithUpgradeHtml).toContain('150.000 ₫');

  const upgradeCreateRes = await fetch(origin + `/customer/services/${buyerServiceId}/`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({
      intent: 'upgrade-plan',
      target_product_id: 'vps-pro-upgrade',
    }),
  });
  expect(upgradeCreateRes.status).toBe(303);
  const upgradeInvLoc = upgradeCreateRes.headers.get('location')!;
  expect(upgradeInvLoc).toMatch(/^\/customer\/invoices\/[0-9a-f-]+\/$/);
  const upgradeInvId = /\/invoices\/([0-9a-f-]+)\//i.exec(upgradeInvLoc)![1];

  const upgradeInvHtml = await (await get(upgradeInvLoc, buyerCookie)).text();
  expect(upgradeInvHtml).toContain('HÓA ĐƠN NÂNG CẤP GÓI');
  expect(upgradeInvHtml).toContain('VPS Pro Upgrade');
  expect(upgradeInvHtml).toContain('150.000 ₫');

  const payUpgradeRes = await fetch(origin + upgradeInvLoc, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: buyerCookie },
    body: new URLSearchParams({ intent: 'pay-balance' }),
  });
  expect(payUpgradeRes.status).toBe(303);
  expect(payUpgradeRes.headers.get('location')).toBe(`${upgradeInvLoc}?paid_balance=1`);

  const svcUpgradedHtml = await (await get(`/customer/services/${buyerServiceId}/`, buyerCookie)).text();
  expect(svcUpgradedHtml).toContain('VPS Pro Upgrade');
  expect(svcUpgradedHtml).toContain('8 vCPU');
  expect(svcUpgradedHtml).toContain('16 GB');
  expect(svcUpgradedHtml).toContain('Đã nâng cấp gói từ VPS Auto Test lên VPS Pro Upgrade');

  const walletBeforeRefundHtml = await (await get('/customer/wallet/', buyerCookie)).text();
  expect(walletBeforeRefundHtml).toContain('26.000 ₫');

  const refundRes = await fetch(origin + '/admin/invoices/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'refund-to-wallet',
      invoice_id: upgradeInvId,
      refund_note: 'Hoan tien kiem thu E2E',
    }),
  });
  expect(refundRes.status).toBe(303);
  expect(refundRes.headers.get('location')).toBe('/admin/invoices/?saved=refund');

  const walletAfterRefundHtml = await (await get('/customer/wallet/', buyerCookie)).text();
  expect(walletAfterRefundHtml).toContain('176.000 ₫');
  expect(walletAfterRefundHtml).toContain('Hoan tien kiem thu E2E');

  const adminInvRefundedHtml = await (await get('/admin/invoices/', adminCookie)).text();
  expect(adminInvRefundedHtml).toContain('Đã hoàn tiền về Ví');

  const buyerActivityHtml = await (await get('/customer/', buyerCookie)).text();
  expect(buyerActivityHtml).toContain('Nhật ký hoạt động gần đây');

  const forbiddenCsv = await get('/api/admin/export?type=invoices', buyerCookie);
  expect(forbiddenCsv.status).toBe(403);

  const adminCsvInvoices = await get('/api/admin/export?type=invoices', adminCookie);
  expect(adminCsvInvoices.status).toBe(200);
  expect(adminCsvInvoices.headers.get('content-type')).toContain('text/csv');
  const csvText = await adminCsvInvoices.text();
  expect(csvText).toContain('Ma hoa don');
  expect(csvText).toContain('refunded');

  const secondLoginRes = await fetch(origin + '/api/auth/login', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      origin: publicOrigin,
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    },
    body: new URLSearchParams({ email: buyerEmail, password }),
  });
  expect(secondLoginRes.status).toBe(303);
  const secondBuyerCookie = secondLoginRes.headers.get('set-cookie')!.split(';')[0];

  const accountSessionsHtml = await (await get('/customer/account/', secondBuyerCookie)).text();
  expect(accountSessionsHtml).toContain('Phiên đăng nhập đang hoạt động');
  expect(accountSessionsHtml).toContain('Lịch sử đăng nhập chi tiết');
  expect(accountSessionsHtml).toContain('Windows 10 / 11 (64-bit)');
  expect(accountSessionsHtml).toContain('Google Chrome 131');
  expect(accountSessionsHtml).toContain('ID #');
  expect(accountSessionsHtml).not.toContain('Độ dài mật khẩu');
  expect(accountSessionsHtml).not.toContain('Tự thu hồi phiên cũ khi đổi mật khẩu');
  const buyerIdMatch = /class="account-id-badge">ID #(?:MC)?(\d+)</.exec(accountSessionsHtml);
  expect(buyerIdMatch).toBeTruthy();
  const buyerNumericId = buyerIdMatch![1];

  const selfProfileRes = await fetch(origin + '/customer/account/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: secondBuyerCookie },
    body: new URLSearchParams({ intent: 'update-profile', full_name: 'Nguyễn Gia Bảo' }),
  });
  expect(selfProfileRes.status).toBe(303);
  expect(selfProfileRes.headers.get('location')).toBe('/customer/account/?saved=profile');
  const updatedAccountHtml = await (await get('/customer/account/', secondBuyerCookie)).text();
  expect(updatedAccountHtml).toContain('Nguyễn Gia Bảo');

  const revokeOthersRes = await fetch(origin + '/customer/account/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: secondBuyerCookie },
    body: new URLSearchParams({ intent: 'revoke-other-sessions' }),
  });
  expect(revokeOthersRes.status).toBe(303);
  expect(revokeOthersRes.headers.get('location')).toBe('/customer/account/?saved=sessions-revoked');

  const oldCookieCheck = await get('/customer/', buyerCookie);
  expect(oldCookieCheck.status).toBe(303);
  const newCookieCheck = await get('/customer/', secondBuyerCookie);
  expect(newCookieCheck.status).toBe(200);

  const renamedBuyerEmail = `buyer-updated-${Date.now()}@micahost.test`;
  const adminEditRes = await fetch(origin + '/admin/customers/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'edit-account',
      account_id: buyerNumericId,
      full_name: 'Trần Minh Khôi',
      email: renamedBuyerEmail,
      new_password: 'newpass-qa-99',
    }),
  });
  expect(adminEditRes.status).toBe(303);
  expect(adminEditRes.headers.get('location')).toBe('/admin/customers/?saved=1');

  const revokedByAdminPass = await get('/customer/', secondBuyerCookie);
  expect(revokedByAdminPass.status).toBe(303);

  const reloginUpdatedRes = await fetch(origin + '/api/auth/login', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      origin: publicOrigin,
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
    },
    body: new URLSearchParams({ email: renamedBuyerEmail, password: 'newpass-qa-99' }),
  });
  expect(reloginUpdatedRes.status).toBe(303);
  const thirdBuyerCookie = reloginUpdatedRes.headers.get('set-cookie')!.split(';')[0];

  const finalBuyerAccountHtml = await (await get('/customer/account/', thirdBuyerCookie)).text();
  expect(finalBuyerAccountHtml).toContain('Trần Minh Khôi');
  expect(finalBuyerAccountHtml).toContain(renamedBuyerEmail);
  expect(finalBuyerAccountHtml).toContain('Linux · Ubuntu');
  expect(finalBuyerAccountHtml).toContain('Mozilla Firefox 132');
}, 30000);

test('Admin IPAM, Infra Nodes, Direct VPS Provision, Lifecycle & CSV Export', async () => {
  const adminLogin = await post('login', { email: 'admin@example.test', password });
  const adminCookie = session(adminLogin);

  const e2eEmail = `vps-e2e-${Date.now()}@micahost.test`;
  const signup = await post('register', { email: e2eEmail, password, confirmation: password });
  expect(signup.status).toBe(303);

  // 1. Thêm dải IP vào Kho IP
  const addIpRes = await fetch(origin + '/admin/infrastructure/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'add-ip-pool',
      ip_input: '103.150.20.10-103.150.20.14',
      cidr_prefix: '24',
      gateway: '103.150.20.1',
      location: checkoutLocation,
      node: 'pve-sg-test',
      bridge: 'vmbr0',
      status: 'available',
      notes: 'E2E pool SG',
    }),
  });
  expect(addIpRes.status).toBe(303);
  expect(addIpRes.headers.get('location')).toBe('/admin/infrastructure/?ip_saved=5#ip-pool');

  // 2. Thêm Node hạ tầng
  const addNodeRes = await fetch(origin + '/admin/infrastructure/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'save-infra-node',
      name: 'pve-sg-test',
      driver: 'proxmox',
      endpoint: 'https://pve-sg.example.com:8006',
      auth_token: 'root@pve!api=test-token',
      default_node: 'pve-sg-test',
      location: checkoutLocation,
      cpu_cores: '32',
      ram_gb: '128',
      disk_gb: '2000',
      enabled_present: '1',
      enabled: '1',
    }),
  });
  expect(addNodeRes.status).toBe(303);
  expect(addNodeRes.headers.get('location')).toBe('/admin/infrastructure/?node_saved=1#infra-nodes');

  const infraHtml = await (await get('/admin/infrastructure/', adminCookie)).text();
  expect(infraHtml).toContain('103.150.20.10/24');
  expect(infraHtml).toContain('103.150.20.14/24');
  expect(infraHtml).toContain('pve-sg-test');
  expect(infraHtml).toContain('https://pve-sg.example.com:8006');

  // 3. Lấy account_id & ip_pool_id từ /admin/services/, tạo & cấp trực tiếp (auto_pool)
  const servicesPageHtml = await (await get('/admin/services/', adminCookie)).text();
  const accMatch = new RegExp(`<option value="(\\d+)">${e2eEmail}`).exec(servicesPageHtml);
  expect(accMatch).toBeTruthy();
  const targetAccountId = accMatch![1];

  const ip10Match = /<option value="([0-9a-f-]+)">103\.150\.20\.10\/24/.exec(servicesPageHtml);
  const ip11Match = /<option value="([0-9a-f-]+)">103\.150\.20\.11\/24/.exec(servicesPageHtml);
  const ip12Match = /<option value="([0-9a-f-]+)">103\.150\.20\.12\/24/.exec(servicesPageHtml);
  expect(ip10Match).toBeTruthy();
  expect(ip11Match).toBeTruthy();
  expect(ip12Match).toBeTruthy();
  const ipPoolId11 = ip11Match![1];
  const ipPoolId12 = ip12Match![1];

  const createDirectRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'create-direct-service',
      account_id: targetAccountId,
      product_id: 'vps-starter',
      location: checkoutLocation,
      term_months: '1',
      selected_os: 'Debian 12 Bookworm',
      billing_mode: 'paid_free',
      provision_mode: 'auto_pool',
      ip_pool_id: '',
      custom_ip: '',
      hostname: 'e2e-direct.micahost.vn',
      note: 'E2E direct creation',
    }),
  });
  expect(createDirectRes.status).toBe(303);
  expect(createDirectRes.headers.get('location')).toBe('/admin/services/?saved=direct-created');

  const directSearchHtml = await (await get('/admin/services/?q=e2e-direct.micahost.vn', adminCookie)).text();
  expect(directSearchHtml).toContain('103.150.20.10');
  expect(directSearchHtml).toContain('Debian 12 Bookworm');
  const svcMatch = /name="service_id" value="([^"]+)"/.exec(directSearchHtml);
  expect(svcMatch).toBeTruthy();
  const directServiceId = svcMatch![1];

  // 4. Đổi IP sang 103.150.20.11 -> kiểm tra giải phóng 103.150.20.10
  const reassignRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'reassign-ip',
      service_id: directServiceId,
      ip_pool_id: ipPoolId11,
      custom_ip: '',
    }),
  });
  expect(reassignRes.status).toBe(303);
  expect(reassignRes.headers.get('location')).toBe('/admin/services/?saved=ip-reassigned');

  const infraAfterReassign = await (await get('/admin/infrastructure/', adminCookie)).text();
  expect(infraAfterReassign).toContain('e2e-direct.micahost.vn');
  expect(infraAfterReassign).toContain('/admin/services/?q=103.150.20.11');
  expect(infraAfterReassign).not.toContain('/admin/services/?q=103.150.20.10');

  // 5. Resize cấu hình & Gia hạn ngày
  const resizeRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'resize-specs',
      service_id: directServiceId,
      cpu: '6 vCPU',
      ram: '12 GB',
      disk: '120 GB NVMe',
      selected_os: 'AlmaLinux 9',
    }),
  });
  expect(resizeRes.status).toBe(303);
  expect(resizeRes.headers.get('location')).toBe('/admin/services/?saved=specs');

  const extendRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'extend-expiry',
      service_id: directServiceId,
      delta_days: '15',
      expiry_note: 'E2E extend 15d',
    }),
  });
  expect(extendRes.status).toBe(303);
  expect(extendRes.headers.get('location')).toBe('/admin/services/?saved=expiry');

  const resizedSearchHtml = await (await get('/admin/services/?q=e2e-direct.micahost.vn', adminCookie)).text();
  expect(resizedSearchHtml).toContain('6 vCPU · 12 GB · 120 GB NVMe · AlmaLinux 9');

  // 6. Chấm dứt dịch vụ -> giải phóng 103.150.20.11 về trống
  const terminateRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'status',
      service_id: directServiceId,
      status: 'terminated',
      status_note: 'E2E terminate test',
    }),
  });
  expect(terminateRes.status).toBe(303);

  const infraAfterTerm = await (await get('/admin/infrastructure/', adminCookie)).text();
  expect(infraAfterTerm).not.toContain('/admin/services/?q=103.150.20.11');

  // 7. Tạo pending VPS và kiểm thử 1-Click Quick Pool Provision
  const createPendingRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'create-direct-service',
      account_id: targetAccountId,
      product_id: 'vps-starter',
      location: checkoutLocation,
      term_months: '1',
      selected_os: 'Ubuntu 24.04 LTS',
      billing_mode: 'paid_free',
      provision_mode: 'pending',
      hostname: 'e2e-pending.micahost.vn',
    }),
  });
  expect(createPendingRes.status).toBe(303);

  const pendingHtml = await (await get('/admin/services/?q=e2e-pending.micahost.vn', adminCookie)).text();
  expect(pendingHtml).toContain('Clone &amp; Cấp phát VM qua Proxmox VE API');
  const pendingSvcMatch = /name="service_id" value="([^"]+)"/.exec(pendingHtml);
  expect(pendingSvcMatch).toBeTruthy();

  const quickProvRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'quick-pool-provision',
      service_id: pendingSvcMatch![1],
      ip_pool_id: ipPoolId12,
      selected_os: 'Rocky Linux 9',
      hostname: 'e2e-quick.micahost.vn',
      proxmox_node: 'pve-sg-test',
      // Quick provision attaches an existing VM: node + VMID required.
      proxmox_vmid: '101',
      ssh_username: 'ubuntu',
      ssh_port: '2222',
    }),
  });
  expect(quickProvRes.status).toBe(303);
  expect(quickProvRes.headers.get('location')).toBe('/admin/services/?saved=pool-provision');

  const quickSearchHtml = await (await get('/admin/services/?q=e2e-quick.micahost.vn', adminCookie)).text();
  expect(quickSearchHtml).toContain('103.150.20.12');
  expect(quickSearchHtml).toContain('Rocky Linux 9');
  expect(quickSearchHtml).toContain('ubuntu@103.150.20.12:2222');
  expect(quickSearchHtml).toContain('Điều khiển Proxmox VE, Cloud-Init');

  // 8. Export CSV & chạy tác vụ định kỳ
  const csvIpRes = await get('/api/admin/export?type=ip-pool', adminCookie);
  expect(csvIpRes.status).toBe(200);
  expect(csvIpRes.headers.get('content-type')).toContain('text/csv');
  const csvIpText = await csvIpRes.text();
  expect(csvIpText).toContain('103.150.20.10');
  expect(csvIpText).toContain('103.150.20.12');

  const csvSvcRes = await get('/api/admin/export?type=services', adminCookie);
  expect(csvSvcRes.status).toBe(200);
  const csvSvcText = await csvSvcRes.text();
  expect(csvSvcText).toContain('e2e-direct.micahost.vn');
  expect(csvSvcText).toContain('e2e-quick.micahost.vn');

  const opsRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({ intent: 'run-billing-ops' }),
  });
  expect(opsRes.status).toBe(303);
  expect(opsRes.headers.get('location')).toStartWith('/admin/services/?saved=ops&ops_summary=');

  // 9. Kiểm tra chuẩn Proxmox VE API & đọc cấu hình từ infra_nodes
  expect(infraHtml).toContain('Chuẩn tích hợp Proxmox VE API');
  expect(infraHtml).toContain('name="disk_gb"');
  expect(infraHtml).toContain('name="nameserver"');
  expect(infraHtml).toContain('name="vlan_tag"');
  expect(infraHtml).toContain('name="rate_limit_mb"');

  const { encodeProxmoxSshKeys, proxmoxConfigured, validateProxmoxProvisionInput } = await import('./proxmox');
  expect(proxmoxConfigured('pve-sg-test')).toBe(true);
  expect(encodeProxmoxSshKeys('ssh-ed25519 AAAAC3Nza user@host')).toBe('ssh-ed25519%20AAAAC3Nza%20user%40host');
  expect(encodeProxmoxSshKeys('ssh-ed25519%20AAAAC3Nza%20user%40host')).toBe('ssh-ed25519%20AAAAC3Nza%20user%40host');

  const validated = validateProxmoxProvisionInput({
    node: 'pve-sg-test',
    templateVmid: 9000,
    newVmid: 105,
    hostname: 'vm105.micahost.vn',
    diskGb: 80,
    nameserver: '1.1.1.1, 8.8.8.8',
    ipCidr: '103.150.20.10/24',
    gateway: '103.150.20.1',
    vlanTag: 120,
    rateLimitMb: 125,
    ciPassword: 'SecretInit#123',
  });
  expect(validated.diskGb).toBe(80);
  expect(validated.nameserver).toBe('1.1.1.1 8.8.8.8');
  expect(validated.vlanTag).toBe(120);
  expect(validated.rateLimitMb).toBe(125);
  expect(() =>
    validateProxmoxProvisionInput({
      node: 'pve-sg-test',
      templateVmid: 9000,
      newVmid: 106,
      hostname: 'bad-vlan.micahost.vn',
      vlanTag: 5000,
    }),
  ).toThrow('VLAN Tag');
  expect(() =>
    validateProxmoxProvisionInput({
      node: 'pve-sg-test',
      templateVmid: 9000,
      newVmid: 107,
      hostname: 'bad-dns.micahost.vn',
      nameserver: 'not-an-ip',
    }),
  ).toThrow('DNS Nameserver');

  // 10. Kiểm thử Cloud-Init & Rebuild OS trên /admin/services/ + mock Proxmox API requests
  const quickSvcId = pendingSvcMatch![1];
  // Quick provision attached a real VMID, so Cloud-Init would sync to
  // the node's example endpoint. Disable the node for this step to
  // cover the profile-only save path; the synced API calls are covered
  // by the mocked-fetch calls below.
  const { database: testDatabase } = await import('./accounts');
  testDatabase().query("UPDATE infra_nodes SET enabled = 0 WHERE name = 'pve-sg-test'").run();
  const ciRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'proxmox-cloudinit',
      service_id: quickSvcId,
      ssh_username: 'devops',
      nameserver: '1.1.1.1 8.8.8.8',
    }),
  });
  expect(ciRes.status).toBe(303);
  expect(ciRes.headers.get('location')).toBe('/admin/services/?saved=proxmox-cloudinit');
  testDatabase().query("UPDATE infra_nodes SET enabled = 1 WHERE name = 'pve-sg-test'").run();

  const rebuildRes = await fetch(origin + '/admin/services/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'reinstall-os',
      service_id: quickSvcId,
      selected_os: 'Debian 12 Bookworm',
    }),
  });
  expect(rebuildRes.status).toBe(303);
  expect(rebuildRes.headers.get('location')).toBe('/admin/services/?saved=os-reinstalled');

  const quickUpdatedHtml = await (await get('/admin/services/?q=e2e-quick.micahost.vn', adminCookie)).text();
  expect(quickUpdatedHtml).toContain('Debian 12 Bookworm');
  expect(quickUpdatedHtml).toContain('devops@103.150.20.12:2222');

  const panelActivityHtml = await (await get(`/panel/${quickSvcId}/?tab=activity`, adminCookie)).text();
  expect(panelActivityHtml).toContain('Đã lưu OS ưu tiên Debian 12 Bookworm (chưa cài lại');
  expect(panelActivityHtml).toContain('user=devops');

  const { runProxmoxPowerAction, updateProxmoxVmBootSettings } = await import('./proxmox');
  const pveCalls: { url: string; method: string; body: string }[] = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : '';
      pveCalls.push({ url, method, body });
      const data = url.includes('/status/') ? 'UPID:pve-sg-test:00000001:00000001:00000001:qmreset:999:root@pve:' : null;
      return new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    await updateProxmoxVmBootSettings('pve-sg-test', 999, true);
    await updateProxmoxVmBootSettings('pve-sg-test', 999, { onboot: false, sshKeys: 'ssh-ed25519 AAAA test' });
    const powerTask = await runProxmoxPowerAction('pve-sg-test', 999, 'reset');
    expect(powerTask.taskId).toContain('qmreset');
  } finally {
    globalThis.fetch = origFetch;
  }
  expect(pveCalls.some((c) => c.method === 'PUT' && c.url.endsWith('/qemu/999/config') && new URLSearchParams(c.body).get('onboot') === '1')).toBe(true);
  expect(
    pveCalls.some(
      (c) =>
        c.method === 'PUT' &&
        c.url.endsWith('/qemu/999/config') &&
        new URLSearchParams(c.body).get('onboot') === '0' &&
        new URLSearchParams(c.body).get('sshkeys') === 'ssh-ed25519%20AAAA%20test',
    ),
  ).toBe(true);
  expect(pveCalls.some((c) => c.method === 'PUT' && c.url.endsWith('/qemu/999/cloudinit'))).toBe(true);
  expect(pveCalls.some((c) => c.method === 'POST' && c.url.endsWith('/qemu/999/status/reset'))).toBe(true);
}, 30000);

test('Khóa/mở khóa tài khoản, nguồn giá OVHcloud, báo cáo KPI, tự động hóa, subtitle & biểu đồ cong', async () => {
  const adminLogin = await post('login', { email: 'admin@example.test', password });
  const adminCookie = session(adminLogin);

  // 1. Tạo tài khoản test để khóa & mở khóa (Ban / Unban)
  const victimEmail = 'ban-victim@example.test';
  const regVictim = await post('register', { email: victimEmail, password, confirmation: password });
  expect(regVictim.status).toBe(303);
  const victimCookie = session(regVictim);

  const beforeBanPage = await get('/customer/', victimCookie);
  expect(beforeBanPage.status).toBe(200);

  const { listAccountsWithStats } = await import('./accounts');
  const victimAccount = listAccountsWithStats().find((a) => a.email === victimEmail);
  expect(victimAccount).toBeTruthy();

  const banRes = await fetch(origin + '/admin/customers/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'customer-ban',
      account_id: String(victimAccount!.id),
      ban_reason: 'Vi phạm test E2E 2026',
    }),
  });
  expect(banRes.status).toBe(303);

  // Phiên đang chạy phải bị thu hồi ngay lập tức
  const afterBanPage = await get('/customer/', victimCookie);
  expect(afterBanPage.status).toBe(303);
  expect(afterBanPage.headers.get('location')).toBe('/login/');

  // Đăng nhập lại phải bị chặn, nhưng lỗi phải generic giống hệt sai mật
  // khẩu / tài khoản không tồn tại: ?error=banned riêng sẽ lộ cho kẻ đoán
  // identifier biết tài khoản tồn tại và đang bị khóa (auth M2).
  const bannedLogin = await post('login', { email: victimEmail, password });
  expect(bannedLogin.status).toBe(303);
  expect(bannedLogin.headers.get('location')).toBe('/login/?error=invalid');
  expect(bannedLogin.headers.get('set-cookie') ?? '').not.toContain('micahost_session');

  const unknownLogin = await post('login', { email: 'khong-ton-tai@example.test', password });
  expect(unknownLogin.status).toBe(303);
  expect(unknownLogin.headers.get('location')).toBe(bannedLogin.headers.get('location'));

  const bannedLoginPage = await (await get('/login/?error=invalid')).text();
  expect(bannedLoginPage).toContain('Email/tên đăng nhập hoặc mật khẩu không đúng.');
  expect(bannedLoginPage).not.toContain('Tài khoản này đã bị khóa');

  const bannedListHtml = await (await get('/admin/customers/?role=banned', adminCookie)).text();
  expect(bannedListHtml).toContain(victimEmail);
  expect(bannedListHtml).toContain('Vi phạm test E2E 2026');

  // Mở khóa lại
  const unbanRes = await fetch(origin + '/admin/customers/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'customer-unban',
      account_id: String(victimAccount!.id),
    }),
  });
  expect(unbanRes.status).toBe(303);

  const reloginVictim = await post('login', { email: victimEmail, password });
  expect(reloginVictim.status).toBe(303);
  expect(reloginVictim.headers.get('location')).toBe('/customer/');
  const victimActiveCookie = session(reloginVictim);

  // Kiểm tra nhật ký có màu phân biệt
  const auditHtml = await (await get('/admin/audit/', adminCookie)).text();
  expect(auditHtml).toContain('ws-status is-err');
  expect(auditHtml).toContain('Khóa tài khoản khách hàng');
  expect(auditHtml).toContain('ws-status is-ok');
  expect(auditHtml).toContain('Mở khóa tài khoản khách hàng');

  // 2. OVHcloud Nguồn dự phòng (mặc định tắt, chỉ hiện khi bật) & /admin/pricing-sync/
  const ovhOffPricingHtml = await (await get('/admin/pricing-sync/', adminCookie)).text();
  expect(ovhOffPricingHtml).toContain('Bật nguồn dự phòng OVHcloud');
  expect(ovhOffPricingHtml).not.toContain('Bảng giá tham chiếu OVHcloud VPS');

  const ovhOffProductsHtml = await (await get('/admin/products/', adminCookie)).text();
  expect(ovhOffProductsHtml).not.toContain('href="/admin/pricing-sync/"');
  expect(ovhOffProductsHtml).toContain('Bật nguồn dự phòng OVH');

  const { calculateOvhRetailPriceVnd, signOvhRequest, fetchOvhPublicVpsCatalog } = await import('./ovhcloud');
  const sig = signOvhRequest('app-sec', 'cons-key', 'GET', 'https://eu.api.ovh.com/1.0/me', '', 1700000000);
  expect(sig.startsWith('$1$')).toBe(true);
  expect(sig.length).toBe(43);

  const saveOvh = await fetch(origin + '/admin/pricing-sync/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'save-ovh-settings',
      enabled: '1',
      endpoint: 'ovh-eu',
      subsidiary: 'SG',
      sourceCurrency: 'USD',
      exchangeRateVnd: '26000',
      markupPercent: '30',
      fixedFeeVnd: '10000',
      roundStepVnd: '5000',
    }),
  });
  expect(saveOvh.status).toBe(303);
  expect(saveOvh.headers.get('location')).toContain('/admin/pricing-sync/?ovh_saved=');

  // Tính tay: 6 * 26000 = 156000; 156000 * 1.3 + 10000 = 212800; ceil lên bội 5000 -> 215000
  const { getOvhCloudSettings } = await import('./ovhcloud');
  const calc = calculateOvhRetailPriceVnd(6, getOvhCloudSettings());
  expect(calc.baseCostVnd).toBe(156000);
  expect(calc.retailVnd).toBe(215000);

  // Mock fetch public catalog OVH
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/order/catalog/public/vps')) {
        return new Response(
          JSON.stringify({
            locale: { currencyCode: 'USD' },
            plans: [
              {
                planCode: 'vps-2025-model1',
                invoiceName: 'VPS-1',
                pricings: [{ interval: 1, mode: 'default', capacities: ['renew'], price: 500_000_000 }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return origFetch(input, init);
    }) as unknown as typeof fetch;

    const liveCatalog = await fetchOvhPublicVpsCatalog({ live: true });
    expect(liveCatalog.source).toBe('live');
    const model1 = liveCatalog.plans.find((p) => p.planCode === 'vps-2025-model1');
    expect(model1?.sourcePrice).toBe(5);
  } finally {
    globalThis.fetch = origFetch;
  }

  const linkRes = await fetch(origin + '/admin/pricing-sync/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'link-product-ovh',
      product_id: 'vps-starter',
      ovh_plan_code: 'vps-2025-model1',
      ovh_auto_sync: '1',
      apply_price_now: '1',
    }),
  });
  expect(linkRes.status).toBe(303);

  const drySyncRes = await fetch(origin + '/admin/pricing-sync/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'sync-ovh-prices',
      dry_run: '1',
    }),
  });
  expect(drySyncRes.status).toBe(200);
  const drySyncHtml = await drySyncRes.text();
  expect(drySyncHtml).toContain('vps-2025-model1');
  expect(drySyncHtml).toContain('Chế độ chạy thử');

  // 3. Kiểm tra /admin/coupons/ subtitle, /admin/analytics/ biểu đồ cong, /admin/automation/ & icon cài đặt
  const couponsHtml = await (await get('/admin/coupons/', adminCookie)).text();
  expect(couponsHtml).toContain('Tạo và quản lý mã giảm giá cho đơn hàng mới.');
  expect(couponsHtml).not.toContain('<h1>Mã giảm giá</h1><p>Danh sách đơn hàng.</p>');
  expect(couponsHtml).toContain('mica-settings');

  const analyticsHtml = await (await get('/admin/analytics/', adminCookie)).text();
  expect(analyticsHtml).toContain('Doanh thu thuần tích lũy');
  expect(analyticsHtml).toContain('Doanh thu định kỳ (MRR)');
  expect(analyticsHtml).toContain('Doanh thu 6 tháng gần nhất');
  // Biểu đồ dạng sine mượt (user chọn 2026-12-26): monotone cubic qua
  // mọi điểm dữ liệu, không vượt dải giá trị giữa hai ngày (không bịa
  // đỉnh/đáy), ngày doanh thu 0 vẫn nằm đúng mức 0. Không còn step H/V.
  expect(analyticsHtml).toMatch(/<path[^>]* d="M[^"]* C [^"]*" fill="none" stroke="#38bdf8"/);
  expect(analyticsHtml).not.toMatch(/<path[^>]* d="M[^"]* H [^"]* V [^"]*" fill="none" stroke="#38bdf8"/);

  const automationGet = await get('/admin/automation/', adminCookie);
  expect(automationGet.status).toBe(200);
  const automationHtml = await automationGet.text();
  expect(automationHtml).toContain('Sức khỏe hệ thống');
  expect(automationHtml).toContain('WAL');

  const saveAuto = await fetch(origin + '/admin/automation/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'save-automation-settings',
      renewalLeadDays: '5',
      staleInvoiceCancelDays: '10',
      suspendGraceHours: '48',
      autoSyncOvhEnabled: '1',
    }),
  });
  expect(saveAuto.status).toBe(303);
  expect(saveAuto.headers.get('location')).toContain('/admin/automation/?auto_saved=');

  const sweepRes = await fetch(origin + '/admin/automation/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({ intent: 'run-maintenance-sweep' }),
  });
  expect(sweepRes.status).toBe(303);
  expect(decodeURIComponent(sweepRes.headers.get('location') ?? '')).toContain('hóa đơn gia hạn');

  // 4. Tắt lại nguồn dự phòng OVH & kiểm tra bảng xem/so sánh gói VPS ngay trong Client Area
  const ovhTurnOff = await fetch(origin + '/admin/pricing-sync/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({ intent: 'toggle-ovh-backup', enabled: '0' }),
  });
  expect(ovhTurnOff.status).toBe(303);
  const ovhAfterOffHtml = await (await get('/admin/pricing-sync/', adminCookie)).text();
  expect(ovhAfterOffHtml).not.toContain('Bảng giá tham chiếu OVHcloud VPS');

  const clientVpsOrderHtml = await (await get('/customer/order/?type=vps', victimActiveCookie)).text();
  expect(clientVpsOrderHtml).toContain('Bảng giá Cloud VPS');
  expect(clientVpsOrderHtml).toContain('data-order-plan-search');
  expect(clientVpsOrderHtml).not.toContain('id="bang-so-sanh-goi"');
  const clientVpsCompareHtml = await (await get('/customer/order/?type=vps&compare=1', victimActiveCookie)).text();
  expect(clientVpsCompareHtml).toContain('id="bang-so-sanh-goi"');
  expect(clientVpsCompareHtml).toContain('So sánh toàn bộ gói dịch vụ');
  expect(clientVpsOrderHtml).toContain('data-wallet-checkout');

  // 5. Trả bằng số dư ví ngay lúc tạo đơn trên /customer/order/
  const adjustWalletRes = await fetch(origin + '/admin/customers/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'adjust-balance',
      account_id: String(victimAccount!.id),
      delta_amount: '500000',
      note: 'Nạp test instant wallet checkout',
    }),
  });
  expect(adjustWalletRes.status).toBe(303);

  const pidMatch = clientVpsOrderHtml.match(/name="product_id" value="([^"]+)"/);
  const locMatch = clientVpsOrderHtml.match(/id="product-location"[^>]*>[\s\S]*?<option value="([^"]+)"/);
  expect(pidMatch).toBeTruthy();
  expect(locMatch).toBeTruthy();

  const instantWalletRes = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: victimActiveCookie },
    body: new URLSearchParams({
      product_id: pidMatch![1],
      kind: 'vps',
      term_months: '1',
      location: locMatch![1],
      selected_os: 'Ubuntu 24.04 LTS',
      pay_with_wallet: '1',
    }),
  });
  expect(instantWalletRes.status).toBe(303);
  const instantLoc = instantWalletRes.headers.get('location') ?? '';
  expect(instantLoc).toMatch(/^\/customer\/invoices\/[^/]+\/\?paid_balance=1$/);
  const instantInvHtml = await (await get(instantLoc, victimActiveCookie)).text();
  expect(instantInvHtml).toContain('Đã trả hóa đơn bằng số dư ví.');

  const adminExpiringRes = await get('/admin/services/?status=expiring', adminCookie);
  expect(adminExpiringRes.status).toBe(200);
  const adminExpiringHtml = await adminExpiringRes.text();
  expect(adminExpiringHtml).toContain('Sắp hết hạn');

  expect(clientVpsOrderHtml).toContain('data-copy-account-id');
  expect(clientVpsOrderHtml).toContain('data-sidebar-email');
  expect(clientVpsOrderHtml).toContain('data-toggle-email-mask');

  const createWebRes = await fetch(origin + '/admin/products/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      kind: 'hosting',
      name: 'Web Node Starter',
      use_case: 'App Node.js & API nhẹ',
      cpu: '1 vCPU',
      ram: '1 GB',
      disk: '10 GB SSD',
      price: '69000',
      location: locMatch![1],
      enabled: '1',
    }),
  });
  expect(createWebRes.status).toBe(303);

  const clientHostingOrderHtml = await (await get('/customer/order/?type=hosting', victimActiveCookie)).text();
  expect(clientHostingOrderHtml).toContain('Môi trường chạy (Runtime)');
  expect(clientHostingOrderHtml).toContain('Node.js 22 LTS');
  expect(clientHostingOrderHtml).toContain('3 tháng (Tiết kiệm 5%)');

  const termValidateRes = await get(`/api/coupons/validate?code=NONE&product_id=${encodeURIComponent(pidMatch![1])}&term=3`, victimActiveCookie);
  expect(termValidateRes.status).toBe(400);
  const termValidateJson = await termValidateRes.json() as { grossSubtotal: number; termDiscount: number; subtotal: number };
  expect(termValidateJson.grossSubtotal).toBeGreaterThan(0);
  expect(termValidateJson.termDiscount).toBe(Math.round(termValidateJson.grossSubtotal * 0.05));
  expect(termValidateJson.subtotal).toBe(termValidateJson.grossSubtotal - termValidateJson.termDiscount);

  const actionQueueRes = await get('/admin/action-required/', adminCookie);
  expect(actionQueueRes.status).toBe(200);
  const actionQueueHtml = await actionQueueRes.text();
  expect(actionQueueHtml).toContain('Thanh toán chờ đối soát');
  expect(actionQueueHtml).toContain('Dịch vụ lỗi cấp phát hoặc chờ cấp');

  /* Abuse suspension requires an active service (medium #19: no phantom
     'actioned' report for pending services), so pick from the active tab. */
  const adminServicesHtml = await (await get('/admin/services/?status=active', adminCookie)).text();
  const svcIdMatch = adminServicesHtml.match(/name="service_id" value="([0-9a-f-]+)"/);
  expect(svcIdMatch).toBeTruthy();
  const createAbuseRes = await fetch(origin + '/admin/abuse/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'create-abuse',
      service_id: svcIdMatch![1],
      category: 'ddos',
      severity: 'high',
      summary: 'Test UDP flood detection from datacenter',
      suspend_now: '1',
    }),
  });
  expect(createAbuseRes.status).toBe(303);
  const abuseListHtml = await (await get('/admin/abuse/', adminCookie)).text();
  expect(abuseListHtml).toContain('Test UDP flood detection from datacenter');
  expect(abuseListHtml).toContain('Đã xử phạt');

  const repIdMatch = abuseListHtml.match(/name="report_id" value="([0-9a-f-]+)"/);
  expect(repIdMatch).toBeTruthy();
  const resolveAbuseRes = await fetch(origin + '/admin/abuse/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'resolve',
      report_id: repIdMatch![1],
      note: 'Khách đã xử lý firewall và xác nhận an toàn',
    }),
  });
  expect(resolveAbuseRes.status).toBe(303);
  const abuseResolvedHtml = await (await get('/admin/abuse/?status=resolved', adminCookie)).text();
  expect(abuseResolvedHtml).toContain('Đã giải quyết');

  const stockProdRes = await fetch(origin + '/admin/products/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      product_id: 'vps-limited-stock',
      kind: 'vps',
      name: 'VPS Slot Limited',
      use_case: 'Test location stock limit',
      cpu: '2 vCPU',
      ram: '4 GB',
      disk: '40 GB NVMe',
      price: '199000',
      location: locMatch![1],
      [`stock::${locMatch![1]}`]: '1',
      enabled: '1',
    }),
  });
  expect(stockProdRes.status).toBe(303);

  const firstLimitedOrder = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: victimActiveCookie },
    body: new URLSearchParams({
      product_id: 'vps-limited-stock',
      kind: 'vps',
      term_months: '1',
      location: locMatch![1],
    }),
  });
  expect(firstLimitedOrder.status).toBe(303);
  expect(firstLimitedOrder.headers.get('location')).toMatch(/^\/customer\/invoices\/[^/]+\/$/);

  const secondLimitedOrder = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: victimActiveCookie },
    body: new URLSearchParams({
      product_id: 'vps-limited-stock',
      kind: 'vps',
      term_months: '1',
      location: locMatch![1],
    }),
  });
  expect(secondLimitedOrder.status).toBe(303);
  expect(secondLimitedOrder.headers.get('location')).toContain('error=out-of-stock');

  const saveProxmoxRes = await fetch(origin + '/admin/infrastructure/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'proxmox-save',
      proxmox_url: 'https://pve-panel.example.test:8006',
      proxmox_token_id: 'micahost@pve!panel',
      proxmox_token_secret: 'secret-panel-123456',
    }),
  });
  expect(saveProxmoxRes.status).toBe(303);
  expect(saveProxmoxRes.headers.get('location')).toBe('/admin/infrastructure/?proxmox_saved=1');

  const infraAfterSaveHtml = await (await get('/admin/infrastructure/?proxmox_saved=1', adminCookie)).text();
  expect(infraAfterSaveHtml).toContain('Nguồn: Panel DB');
  // Full mask (••••••••): head/tail of the token must not leak to
  // limited staff who can view this page (bughunt-proxmox-agent).
  expect(infraAfterSaveHtml).toContain('value="••••••••"');
  expect(infraAfterSaveHtml).not.toContain('secr••••3456');
  expect(infraAfterSaveHtml).not.toContain('secret-panel-123456');

  const clearProxmoxRes = await fetch(origin + '/admin/infrastructure/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({ intent: 'proxmox-clear' }),
  });
  expect(clearProxmoxRes.status).toBe(303);

  // 1. Setup fee, Preorder, Hardware Grouping & Network Spec
  const preorderProdRes = await fetch(origin + '/admin/products/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      product_id: 'vps-xeon-preorder',
      kind: 'vps',
      panel_type: 'vps',
      name: 'V-8XR Preorder',
      use_case: 'Server chuyên dụng đặt trước',
      cpu: '8 vCore',
      ram: '32 GB',
      disk: '400 GB RAID 1',
      cpu_group: 'Intel Xeon-D 1520',
      ram_type: 'DDR4 ECC',
      storage_spec: 'SSD SATA, Soft RAID 1',
      network_spec: '500 Mbps Riêng',
      price: '650000',
      setup_fee: '325000',
      is_preorder: '1',
      preorder_days: '7',
      location: locMatch![1],
      enabled: '1',
    }),
  });
  expect(preorderProdRes.status).toBe(303);

  const preorderOrderPageHtml = await (await get('/customer/order/?type=vps&plan=vps-xeon-preorder', victimActiveCookie)).text();
  expect(preorderOrderPageHtml).toContain('Intel Xeon-D 1520');
  expect(preorderOrderPageHtml).toContain('500 Mbps Riêng');
  expect(preorderOrderPageHtml).toContain('325.000');
  expect(preorderOrderPageHtml).toContain('975.000');
  expect(preorderOrderPageHtml).toContain('Đặt trước và thanh toán');

  const preorderCheckoutRes = await fetch(origin + '/customer/order/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: victimActiveCookie },
    body: new URLSearchParams({
      product_id: 'vps-xeon-preorder',
      kind: 'vps',
      term_months: '1',
      location: locMatch![1],
    }),
  });
  expect(preorderCheckoutRes.status).toBe(303);
  const preorderInvoiceLoc = preorderCheckoutRes.headers.get('location') ?? '';
  expect(preorderInvoiceLoc).toMatch(/^\/customer\/invoices\/[^/]+\/$/);
  const preorderInvoiceHtml = await (await get(preorderInvoiceLoc, victimActiveCookie)).text();
  expect(preorderInvoiceHtml).toContain('975.000');

  // 2. Custom Domain / Reverse Proxy (Customer + Admin)
  const customerDomainsPageHtml = await (await get('/customer/domains/', victimActiveCookie)).text();
  expect(customerDomainsPageHtml).toContain('Chưa có dịch vụ sẵn sàng gắn tên miền');
  expect(customerDomainsPageHtml).not.toContain('name="service_id"');
  expect(customerDomainsPageHtml).toContain('Cần dịch vụ đang hoạt động và có địa chỉ IP');

  const addDomainRes = await fetch(origin + '/customer/domains/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: victimActiveCookie },
    body: new URLSearchParams({
      intent: 'add-domain',
      service_id: '00000000-0000-4000-8000-000000000000',
      domain: 'app.micahost-test.vn',
      target_port: '3000',
    }),
  });
  expect(addDomainRes.status).toBe(303);
  expect(addDomainRes.headers.get('location')).toMatch(/^\/customer\/domains\/\?error=/);

  const adminDomainsHtml = await (await get('/admin/domains/', adminCookie)).text();
  expect(adminDomainsHtml).not.toContain('app.micahost-test.vn');


  // 3. Staff & Roles RBAC (/admin/staff/)
  const saveRoleBody = new URLSearchParams({
    intent: 'save-role',
    name: 'Support L1',
    description: 'Chỉ xem và trả lời ticket',
  });
  saveRoleBody.append('perm_bit', '4');
  const saveRoleRes = await fetch(origin + '/admin/staff/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: saveRoleBody,
  });
  expect(saveRoleRes.status).toBe(303);

  const staffPageHtml = await (await get('/admin/staff/', adminCookie)).text();
  expect(staffPageHtml).toContain('Support L1');
  const roleIdMatch = staffPageHtml.match(/option value="(role-[^"]+)"/);
  expect(roleIdMatch).toBeTruthy();

  // Bổ nhiệm staff mới, kiểm tra bị chặn vào /admin/staff/ nhưng vào được /admin/support/
  const staffEmail = 'staff-l1@example.test';
  const staffSignup = await post('register', { email: staffEmail, password, confirmation: password, full_name: 'Staff L1' });
  expect(staffSignup.status).toBe(303);

  const assignStaffRes = await fetch(origin + '/admin/staff/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'assign-staff',
      email: staffEmail,
      staff_role_id: roleIdMatch![1],
    }),
  });
  expect(assignStaffRes.status).toBe(303);

  const staffLogin = await post('login', { email: staffEmail, password });
  expect(staffLogin.status).toBe(303);
  const staffCookie = session(staffLogin);

  const staffSupportRes = await get('/admin/support/', staffCookie);
  expect(staffSupportRes.status).toBe(200);

  const staffBlockedRes = await fetch(origin + '/admin/staff/', {
    redirect: 'manual',
    headers: { cookie: staffCookie },
  });
  expect(staffBlockedRes.status).toBe(303);
  expect(staffBlockedRes.headers.get('location')).toContain('/admin/?queue_error=');

  // Cấu hình SMTP trong Panel Admin (mask cố định •••••••• không lộ ký tự
  // nào của secret, và giữ nguyên password khi lưu lại với mask)
  const saveSmtpRes = await fetch(origin + '/admin/settings/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'smtp-save',
      smtp_host: 'smtp.example.test',
      smtp_port: '587',
      smtp_secure: '0',
      smtp_username: 'mailer@example.test',
      smtp_password: 'app-secret-password-9876',
      smtp_from: 'Micahost <noreply@example.test>',
    }),
  });
  expect(saveSmtpRes.status).toBe(303);
  expect(saveSmtpRes.headers.get('location')).toBe('/admin/settings/?tab=mail&saved=smtp&smtp_saved=1');

  const smtpAfterSaveHtml = await (await get('/admin/settings/?smtp_saved=1', adminCookie)).text();
  expect(smtpAfterSaveHtml).toContain('Đã cấu hình (Panel DB)');
  expect(smtpAfterSaveHtml).toContain('smtp.example.test');
  expect(smtpAfterSaveHtml).toContain('value="••••••••"');
  expect(smtpAfterSaveHtml).not.toContain('app-secret-password-9876');
  expect(smtpAfterSaveHtml).not.toContain('app-••••9876');

  // Changing port/security with only the mask must NOT carry the
  // stored password to the new endpoint identity: refused, previous
  // config stays. Re-entering the password saves the same change.
  const updateSmtpMaskedRes = await fetch(origin + '/admin/settings/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'smtp-save',
      smtp_host: 'smtp.example.test',
      smtp_port: '465',
      smtp_secure: '1',
      smtp_username: 'mailer@example.test',
      smtp_password: '••••••••',
      smtp_from: 'Micahost <noreply@example.test>',
    }),
  });
  expect(updateSmtpMaskedRes.status).toBe(303);
  expect(updateSmtpMaskedRes.headers.get('location')).toContain('error=smtp-save');
  const updateSmtpKeepPassRes = await fetch(origin + '/admin/settings/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'smtp-save',
      smtp_host: 'smtp.example.test',
      smtp_port: '465',
      smtp_secure: '1',
      smtp_username: 'mailer@example.test',
      smtp_password: 'app-secret-password-9876',
      smtp_from: 'Micahost <noreply@example.test>',
    }),
  });
  expect(updateSmtpKeepPassRes.status).toBe(303);
  expect(updateSmtpKeepPassRes.headers.get('location')).toBe('/admin/settings/?tab=mail&saved=smtp&smtp_saved=1');
  const smtpAfterUpdateHtml = await (await get('/admin/settings/?tab=mail', adminCookie)).text();
  expect(smtpAfterUpdateHtml).toContain('value="••••••••"');
  expect(smtpAfterUpdateHtml).not.toContain('app-secret-password-9876');

  const clearSmtpRes = await fetch(origin + '/admin/settings/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({ intent: 'smtp-clear' }),
  });
  expect(clearSmtpRes.status).toBe(303);
  expect(clearSmtpRes.headers.get('location')).toBe('/admin/settings/?tab=mail&saved=smtp&smtp_saved=cleared');

  // Cấu hình mạng NAT & Panel Server (panel.example.com) + resolveServiceConnectionView
  const saveNatRes = await fetch(origin + '/admin/infrastructure/', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: new URLSearchParams({
      intent: 'save-infra-network',
      network_mode: 'nat',
      nat_public_host: '203.0.113.55',
      nat_ssh_port_base: '2200',
      nat_ports_per_vps: '20',
      nat_port_note: 'Dùng IP NAT để SSH qua cổng riêng',
      server_panel_url: 'https://panel.example.com/',
    }),
  });
  expect(saveNatRes.status).toBe(303);
  expect(saveNatRes.headers.get('location')).toBe('/admin/infrastructure/?nat_saved=1#nat-panel-config');

  const { getInfraNetworkConfig, resolveServiceConnectionView } = await import('./shop');
  const natCfg = getInfraNetworkConfig();
  expect(natCfg.networkMode).toBe('nat');
  expect(natCfg.natPublicHost).toBe('203.0.113.55');
  expect(natCfg.serverPanelUrl).toBe('https://panel.example.com');

  const natVpsConn = resolveServiceConnectionView(
    { ip_address: '10.10.0.15', hostname: 'vps-15', ssh_port: 2215, management_url: null, panel_type: 'vps' },
    natCfg,
  );
  expect(natVpsConn.connectHost).toBe('203.0.113.55');
  expect(natVpsConn.hasSeparateNat).toBe(true);
  expect(natVpsConn.sshPort).toBe(2215);

  const gamePanelConn = resolveServiceConnectionView(
    { ip_address: '10.10.0.20', hostname: 'game-01', ssh_port: null, management_url: null, panel_type: 'game' },
    natCfg,
  );
  expect(gamePanelConn.panelUrl).toBe('https://panel.example.com');

  // Token HMAC cho noVNC WebSocket proxy
  const { createVncWsToken, verifyVncWsToken } = await import('./proxmox');
  const vncToken = createVncWsToken({
    serviceId: 'svc-vnc-1',
    node: 'pve-sg-1',
    vmid: 105,
    port: '5901',
    ticket: 'PVEVNC:sample-ticket',
  });
  const verifiedVnc = verifyVncWsToken(vncToken);
  expect(verifiedVnc?.serviceId).toBe('svc-vnc-1');
  expect(verifiedVnc?.vmid).toBe(105);
  expect(verifyVncWsToken(vncToken + 'tamper')).toBeNull();

  // Đa ngôn ngữ EN trên landing và trang status
  const enHomeHtml = await (await get('/?lang=en')).text();
  expect(enHomeHtml).toContain('<html lang="en"');
  expect(enHomeHtml).toContain('every project');
  const enStatusHtml = await (await get('/status/?lang=en')).text();
  expect(enStatusHtml).toContain('<html lang="en"');
  expect(enStatusHtml).toContain('Service Readiness');
}, 45000);

test('Full-page Product Editor, liên kết OVH, chế độ Beta UI và Device Telemetry API', async () => {
  const login = await post('login', { email: 'admin@example.test', password });
  const adminCookie = session(login);

  // 1. Kiểm tra chế độ Mặc định mới (Animate-UI) và Fallback Classic qua cookie micahost_ui_mode=classic
  const defaultAdminHtml = await (await get('/admin/products/', adminCookie)).text();
  expect(defaultAdminHtml).toContain('data-ui-mode="beta"');
  expect(defaultAdminHtml).toContain('data-ws-switcher');
  expect(defaultAdminHtml).not.toContain('ws-mobile-bottom-nav');
  // Đảm bảo dead modal dialog cũ đã được dọn sạch
  expect(defaultAdminHtml).not.toContain('id="product-modal-');

  const classicAdminHtml = await (await get('/admin/products/', `${adminCookie}; micahost_ui_mode=classic`)).text();
  expect(classicAdminHtml).toContain('data-ui-mode="default"');
  expect(classicAdminHtml).not.toContain('data-ws-switcher');

  // 2. Mở Full-page Product Editor & lưu cấu hình kèm liên kết OVH
  const { listCatalogProducts } = await import('./shop');
  const firstProduct = listCatalogProducts()[0];
  expect(firstProduct).toBeTruthy();

  const editorRes = await get(`/admin/products/${firstProduct.id}/`, adminCookie);
  expect(editorRes.status).toBe(200);
  const editorHtml = await editorRes.text();
  expect(editorHtml).toContain('data-product-editor');
  expect(editorHtml).toContain('data-ovh-calc-box');
  expect(editorHtml).toContain(`name="use_case"`);
  expect(editorHtml).toContain(`name="price"`);
  expect(editorHtml).toContain(`name="ovh_plan_code"`);

  const saveBody = new URLSearchParams({
    product_id: firstProduct.id,
    panel_type: firstProduct.panel_type,
    name: firstProduct.name,
    use_case: 'Tối ưu bot Discord & web app thực tế',
    cpu: '2 vCPU',
    ram: '4 GB',
    disk: '40 GB',
    network_spec: '',
    price: '165000',
    setup_fee: '0',
    ovh_plan_code: 'vps-starter-1-2-20',
    ovh_markup_override: '30',
    ovh_auto_sync: '1',
    enabled: '1',
  });
  for (const loc of firstProduct.locations.length ? firstProduct.locations : ['Singapore · SG-1']) {
    saveBody.append('location', loc);
  }
  const saveRes = await fetch(origin + `/admin/products/${firstProduct.id}/`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: publicOrigin, cookie: adminCookie },
    body: saveBody,
  });
  expect(saveRes.status).toBe(303);
  expect(saveRes.headers.get('location')).toContain(`/admin/products/${firstProduct.id}/?saved=`);

  const updated = listCatalogProducts().find((p) => p.id === firstProduct.id);
  expect(updated?.monthly_price).toBe(165000);
  expect(updated?.use_case).toBe('Tối ưu bot Discord & web app thực tế');
  expect(updated?.provision_config?.ovhPlanCode).toBe('vps-starter-1-2-20');
  expect(updated?.provision_config?.ovhMarkupOverride).toBe(30);
  expect(updated?.provision_config?.ovhAutoSync).toBe(true);

  // 3. Kiểm tra Device Telemetry API (ghi nhận có origin hợp lệ & kiểm soát quyền admin)
  // Hunt68: anonymous telemetry is refused; signed-in posts still record.
  const telAnonPost = await fetch(origin + '/api/telemetry/device', {
    method: 'POST',
    headers: { origin: publicOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ viewportW: 384, viewportH: 781, path: '/admin/services/' }),
  });
  expect(telAnonPost.status).toBe(401);
  const telPost = await fetch(origin + '/api/telemetry/device', {
    method: 'POST',
    headers: { origin: publicOrigin, cookie: adminCookie, 'content-type': 'application/json', 'user-agent': 'TestMobileAgent/1.0' },
    body: JSON.stringify({
      viewportW: 384,
      viewportH: 781,
      screenW: 360,
      screenH: 800,
      dpr: 2.8125,
      maxTouch: 5,
      orientation: 'portrait',
      path: '/admin/services/',
    }),
  });
  expect(telPost.status).toBe(204);

  const telAnon = await get('/api/telemetry/device');
  expect(telAnon.status).toBe(403);

  const telAdminRes = await get('/api/telemetry/device?limit=5', adminCookie);
  expect(telAdminRes.status).toBe(200);
  const telAdminJson = (await telAdminRes.json()) as { count: number; devices: Array<{ viewport_w: number; viewport_h: number; user_agent: string }> };
  expect(telAdminJson.count).toBeGreaterThanOrEqual(1);
  expect(telAdminJson.devices.some((d) => d.viewport_w === 384 && d.viewport_h === 781 && d.user_agent === 'TestMobileAgent/1.0')).toBe(true);
}, 30000);

