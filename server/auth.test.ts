import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-auth-'));
const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
const port = String(listener.port);
listener.stop(true);
const origin = `http://127.0.0.1:${port}`;
const publicOrigin = 'https://micahost.example.test';
const env = { ...process.env, HOST: '127.0.0.1', PORT: port, MICAHOST_ORIGIN: publicOrigin, MICAHOST_DB: join(dir, 'auth.sqlite'), MICAHOST_TRUST_CLOUDFLARE: '0' };
const password = 'test-only-long-password';
let server: ReturnType<typeof Bun.spawn> | undefined;

beforeAll(async () => {
  const seeded = Bun.spawnSync([process.execPath, 'server/create-admin.ts', 'admin@example.test'], {
    env: { ...env, MICAHOST_ADMIN_PASSWORD: password }, stdout: 'ignore', stderr: 'inherit',
  });
  expect(seeded.exitCode).toBe(0);
  server = Bun.spawn([process.execPath, 'dist/server/entry.mjs'], { env, stdout: 'ignore', stderr: 'inherit' });
  for (let i = 0; i < 50; i++) {
    try { if ((await get('/')).ok) return; } catch {}
    await Bun.sleep(50);
  }
  throw new Error('Máy chủ test chưa sẵn sàng');
}, 10000);

afterAll(async () => {
  server?.kill();
  await server?.exited;
  rmSync(dir, { recursive: true, force: true });
});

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

test('Dashboard yêu cầu phiên đăng nhập', async () => {
  for (const path of ['/khach-hang/dich-vu/', '/quan-tri/goi-dich-vu/']) {
    const response = await get(path);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/dang-nhap/');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  }
});

test('Đăng ký chỉ tạo khách hàng và đăng xuất thu hồi phiên', async () => {
  const email = 'customer@example.test';
  const signup = await post('register', { email, password, confirmation: password, role: 'admin' });
  expect(signup.headers.get('location')).toBe('/khach-hang/');
  const cookie = session(signup);
  expect((await get('/khach-hang/dich-vu/', cookie)).status).toBe(200);
  expect((await get('/quan-tri/don-hang/', cookie)).headers.get('location')).toBe('/khach-hang/');
  expect((await post('logout', {}, cookie, 'https://foreign.example')).status).toBe(403);
  expect((await get('/khach-hang/', cookie)).status).toBe(200);
  expect((await post('logout', {}, cookie)).headers.get('location')).toBe('/dang-nhap/');
  expect((await get('/khach-hang/', cookie)).headers.get('location')).toBe('/dang-nhap/');
  expect((await post('login', { email, password: 'incorrect' })).headers.get('location')).toBe('/dang-nhap/?error=invalid');
  const login = await post('login', { email, password });
  expect(login.headers.get('location')).toBe('/khach-hang/');
  expect(session(login)).not.toBe(cookie);
});

test('Admin vào đúng khu quản trị và không vào khu khách hàng', async () => {
  const login = await post('login', { email: 'admin@example.test', password });
  expect(login.headers.get('location')).toBe('/quan-tri/');
  const cookie = session(login);
  expect((await get('/quan-tri/goi-dich-vu/', cookie)).status).toBe(200);
  expect((await get('/khach-hang/', cookie)).headers.get('location')).toBe('/quan-tri/');
});
