import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Launch blocker 1 E2E: mandatory admin/staff OTP over real HTTP with a
   local throwaway mock SMTP server capturing the codes (no external
   mail). Covers: admin login OTP with the customer switch OFF, forced
   enrollment, pre-existing session gated from UI + API then step-up,
   customer unaffected, customer switch interaction, and SMTP-down
   fail-closed for admin while customers still sign in. */

const dir = mkdtempSync(join(tmpdir(), 'micahost-admin-otp-e2e-'));
function freePort() {
  const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const probed = String(listener.port);
  listener.stop(true);
  return probed;
}
const port = freePort();
const origin = `http://127.0.0.1:${port}`;
const password = 'test-only-pw-12345';

/* --- minimal mock SMTP: enough for nodemailer, captures DATA --- */
const mail: string[] = [];
const smtp = Bun.listen({
  hostname: '127.0.0.1',
  port: 0,
  socket: {
    open(socket) {
      (socket as unknown as { data: { buf: string; inData: boolean; body: string } }).data = { buf: '', inData: false, body: '' };
      socket.write('220 mock.local ESMTP\r\n');
    },
    data(socket, chunk) {
      const state = (socket as unknown as { data: { buf: string; inData: boolean; body: string } }).data;
      state.buf += chunk.toString();
      for (;;) {
        if (state.inData) {
          const end = state.buf.indexOf('\r\n.\r\n');
          if (end === -1) return;
          state.body += state.buf.slice(0, end);
          state.buf = state.buf.slice(end + 5);
          state.inData = false;
          mail.push(state.body);
          state.body = '';
          socket.write('250 OK queued\r\n');
          continue;
        }
        const nl = state.buf.indexOf('\r\n');
        if (nl === -1) return;
        const line = state.buf.slice(0, nl);
        state.buf = state.buf.slice(nl + 2);
        const cmd = line.split(' ')[0]?.toUpperCase() ?? '';
        if (cmd === 'EHLO' || cmd === 'HELO') socket.write('250 mock.local\r\n');
        else if (cmd === 'DATA') { state.inData = true; socket.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
        else if (cmd === 'QUIT') { socket.write('221 Bye\r\n'); socket.end(); }
        else socket.write('250 OK\r\n');
      }
    },
  },
});
function lastCode(): string {
  const raw = mail[mail.length - 1] ?? '';
  // Body only (headers can contain 6-digit runs in ids/dates), undo
  // quoted-printable soft breaks; the code is "là: 123456." / "is: 123456.".
  const body = raw.split(/\r?\n\r?\n/).slice(1).join('\n').replace(/=\r?\n/g, '');
  const match = /:\s*(\d{6})\./.exec(body) ?? /(\d{6})\./.exec(body);
  expect(match).not.toBeNull();
  return match![1];
}

const baseEnv: Record<string, string> = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !k.startsWith('MICAHOST_') && !k.startsWith('OVH_') && !k.startsWith('SEPAY_')
    && !['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY'].includes(k))),
  HOST: '127.0.0.1',
  PORT: port,
  MICAHOST_ORIGIN: origin,
  MICAHOST_DB: join(dir, 'e2e.sqlite'),
  TMPDIR: dir,
};
const smtpEnv = {
  MICAHOST_SMTP_URL: `smtp://127.0.0.1:${smtp.port}`,
  MICAHOST_EMAIL_FROM: 'Micahost <noreply@example.test>',
  MICAHOST_ALLOW_PRIVATE_SMTP: '1',
};

let server: ReturnType<typeof Bun.spawn> | undefined;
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
  const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
  if (!exited) {
    proc.kill(9);
    await Promise.race([proc.exited, Bun.sleep(5_000)]);
  }
}
async function startServer(extraEnv: Record<string, string>) {
  serverOutput = '';
  server = Bun.spawn(
    [process.execPath, '--bun', 'astro', 'dev', '--host', '127.0.0.1', '--port', port, '--strictPort'],
    { env: { ...baseEnv, ...extraEnv }, stdout: 'pipe', stderr: 'pipe' },
  );
  drain(server.stdout as ReadableStream<Uint8Array>);
  drain(server.stderr as ReadableStream<Uint8Array>);
  let exitCode: number | null = null;
  void server.exited.then((code) => { exitCode = code; });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && exitCode === null) {
    try {
      const res = await fetch(`${origin}/login/`, { redirect: 'manual', signal: AbortSignal.timeout(3_000) });
      if (res.ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error(`astro not ready (exit=${exitCode})\n--- output tail ---\n${serverOutput}`);
}

process.env.MICAHOST_DB = baseEnv.MICAHOST_DB;
const accounts = await import('./accounts');
let adminId = 0;
let enrollAdminId = 0;

beforeAll(async () => {
  const admin = (await accounts.createAccount('e2e-admin@example.test', password, 'admin'))!;
  const enroll = (await accounts.createAccount('e2e-enroll@example.test', password, 'admin'))!;
  await accounts.createAccount('e2e-customer@example.test', password, 'customer');
  adminId = admin.id;
  enrollAdminId = enroll.id;
  await startServer(smtpEnv);
}, 120_000);

afterAll(async () => {
  await stopServer();
  smtp.stop(true);
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

function get(path: string, cookie = '') {
  return fetch(origin + path, { redirect: 'manual', headers: { cookie } });
}
function postAuth(action: string, fields: Record<string, string>, cookie = '') {
  return fetch(`${origin}/api/auth/${action}`, {
    method: 'POST', redirect: 'manual',
    headers: { origin, cookie },
    body: new URLSearchParams(fields),
  });
}
function sessionCookie(response: Response): string {
  const cookie = response.headers.get('set-cookie') ?? '';
  expect(cookie).toContain('micahost_session=');
  return cookie.split(';')[0];
}

test('customer sign-in unaffected with switch off; admin sign-in requires OTP and enrolls', async () => {
  const cust = await postAuth('login', { email: 'e2e-customer@example.test', password });
  expect(cust.status).toBe(303);
  expect(cust.headers.get('location')).toBe('/customer/');
  sessionCookie(cust);

  const mailBefore = mail.length;
  const login = await postAuth('login', { email: 'e2e-admin@example.test', password });
  expect(login.status).toBe(303);
  const location = login.headers.get('location') ?? '';
  expect(location).toStartWith('/login/?otp_challenge=');
  expect(login.headers.get('set-cookie') ?? '').not.toContain('micahost_session=');
  expect(mail.length).toBe(mailBefore + 1);
  const challenge = new URLSearchParams(location.split('?')[1]).get('otp_challenge')!;
  const code = lastCode();

  const wrong = await postAuth('verify-otp', { challenge_id: challenge, otp: code === '000000' ? '111111' : '000000' });
  expect(wrong.headers.get('location')).toContain('error=otp');

  const verified = await postAuth('verify-otp', { challenge_id: challenge, otp: code });
  expect(verified.status).toBe(303);
  expect(verified.headers.get('location')).toBe('/admin/');
  const cookie = sessionCookie(verified);
  const adminPage = await get('/admin/', cookie);
  expect(adminPage.status).toBe(200);
  const row = accounts.database().query<{ email_verified_at: number | null }, [number]>(
    'SELECT email_verified_at FROM accounts WHERE id = ?').get(adminId)!;
  expect(row.email_verified_at).toBeGreaterThan(0);
}, 60_000);

test('pre-existing unenrolled admin session: UI + API gated, enrollment step-up opens admin', async () => {
  // Session minted directly (password-era / pre-promotion style): no OTP proof.
  const old = accounts.startSession(enrollAdminId);
  const cookie = `micahost_session=${old.token}`;

  const adminPage = await get('/admin/', cookie);
  expect(adminPage.status).toBe(303);
  expect(adminPage.headers.get('location')).toStartWith('/admin-otp/?next=');

  const api = await get('/api/admin/export', cookie);
  expect(api.status).toBe(403);
  expect(await api.json()).toEqual({ error: 'admin_otp_required' });

  const panelApi = await fetch(`${origin}/api/panel/x/power`, {
    method: 'POST', redirect: 'manual', headers: { origin, cookie, 'content-type': 'application/json' }, body: '{}',
  });
  expect(panelApi.status).toBe(403);

  const gate = await get('/admin-otp/', cookie);
  expect(gate.status).toBe(200);
  const gateHtml = await gate.text();
  expect(gateHtml).toContain('data-admin-otp-gate');
  expect(gateHtml).toContain('data-enrollment="1"');

  const mailBefore = mail.length;
  const request = await postAuth('admin-otp-request', {}, cookie);
  expect(request.status).toBe(303);
  const location = request.headers.get('location') ?? '';
  expect(location).toStartWith('/admin-otp/?otp_challenge=');
  expect(mail.length).toBe(mailBefore + 1);
  const challenge = new URLSearchParams(location.split('?')[1]).get('otp_challenge')!;

  const verified = await postAuth('verify-otp', { challenge_id: challenge, otp: lastCode() }, cookie);
  expect(verified.status).toBe(303);
  expect(verified.headers.get('location')).toBe('/admin/');
  const newCookie = sessionCookie(verified);
  expect((await get('/admin/', newCookie)).status).toBe(200);
  const row = accounts.database().query<{ email_verified_at: number | null }, [number]>(
    'SELECT email_verified_at FROM accounts WHERE id = ?').get(enrollAdminId)!;
  expect(row.email_verified_at).toBeGreaterThan(0);
}, 60_000);

test('customer switch on: customer sign-in also requires OTP; switch off restores customer, admin stays OTP', async () => {
  accounts.updateSecuritySettings({
    actorAccountId: enrollAdminId,
    requireCustomerLoginOtp: true, otpTtlMinutes: 10, loginBannerEnabled: false, loginBannerText: '',
  });
  try {
    const cust = await postAuth('login', { email: 'e2e-customer@example.test', password });
    expect(cust.headers.get('location') ?? '').toStartWith('/login/?otp_challenge=');
  } finally {
    accounts.updateSecuritySettings({
      actorAccountId: enrollAdminId,
      requireCustomerLoginOtp: false, otpTtlMinutes: 10, loginBannerEnabled: false, loginBannerText: '',
    });
  }
  const cust2 = await postAuth('login', { email: 'e2e-customer@example.test', password });
  expect(cust2.headers.get('location')).toBe('/customer/');
  const admin = await postAuth('login', { email: 'e2e-admin@example.test', password });
  expect(admin.headers.get('location') ?? '').toStartWith('/login/?otp_challenge=');
}, 60_000);

test('SMTP down: admin sign-in fails closed, customer sign-in still works', async () => {
  await stopServer();
  await startServer({});
  const admin = await postAuth('login', { email: 'e2e-admin@example.test', password });
  expect(admin.status).toBe(303);
  expect(admin.headers.get('location')).toContain('error=otp-unavailable');
  expect(admin.headers.get('set-cookie') ?? '').not.toContain('micahost_session=');
  const cust = await postAuth('login', { email: 'e2e-customer@example.test', password });
  expect(cust.headers.get('location')).toBe('/customer/');
}, 120_000);
