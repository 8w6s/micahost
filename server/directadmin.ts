import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';

export class DirectAdminError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = 'DirectAdminError';
  }
}

function config() {
  const rawUrl = process.env.MICAHOST_DIRECTADMIN_URL?.trim();
  const username = process.env.MICAHOST_DIRECTADMIN_USERNAME?.trim();
  const loginKey = process.env.MICAHOST_DIRECTADMIN_LOGIN_KEY?.trim();
  if (!rawUrl || !username || !loginKey) {
    throw new DirectAdminError('DirectAdmin chưa được cấu hình trên máy chủ.', 503);
  }

  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new DirectAdminError('URL DirectAdmin cần là địa chỉ HTTPS gốc của panel.', 503);
  }
  return { url, username, loginKey };
}

export function directAdminConfigured() {
  try {
    config();
    return true;
  } catch {
    return false;
  }
}

function hostingDomain(value: string) {
  const domain = domainToASCII(value.trim().replace(/\.$/, '').toLowerCase());
  const labels = domain.split('.');
  if (!domain || domain.length > 253 || labels.length < 2 || isIP(domain) || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new DirectAdminError('Tên miền cần là domain hợp lệ, ví dụ example.com.', 400);
  }
  return domain;
}

const DIRECTADMIN_BODY_CAP_BYTES = 256 * 1024;

/** Read at most the cap; a hostile/buggy panel must not OOM the panel
 *  process with an unbounded reply body. Truncated = failure. */
async function readBodyCapped(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > DIRECTADMIN_BODY_CAP_BYTES) {
      await reader.cancel().catch(() => {});
      throw new DirectAdminError('DirectAdmin trả về dữ liệu vượt giới hạn kích thước.');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function replyError(body: string) {
  try {
    const value = JSON.parse(body) as Record<string, unknown>;
    if ('error' in value) return String(value.error) !== '0';
  } catch {}
  const params = new URLSearchParams(body);
  const error = params.get('error');
  return error === null || error !== '0';
}

export function directAdminUsername(serviceId: string): string {
  const hash = createHash('sha256').update(serviceId).digest();
  let value = 0n;
  for (const byte of hash.subarray(0, 8)) value = (value << 8n) | BigInt(byte);
  return `m${value.toString(36).padStart(7, '0').slice(-7)}`;
}

export async function createDirectAdminAccount(input: {
  serviceId: string;
  customerEmail: string;
  domain: string;
  packageName: string;
}) {
  const provider = config();
  const domain = hostingDomain(input.domain);
  const packageName = input.packageName.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customerEmail) || !/^[A-Za-z0-9_-]{1,64}$/.test(packageName)) {
    throw new DirectAdminError('Email khách hàng hoặc tên package DirectAdmin chưa hợp lệ.', 400);
  }

  /* DirectAdmin user names max out at eight characters; this stays tied
     to the service on retries. M10: base36 packs ~36 bits into the seven
     characters (vs 28 for hex), pushing birthday collisions from ~16k
     to ~300k services. */
  const username = directAdminUsername(input.serviceId);
  const password = randomBytes(24).toString('base64url');
  const fields = new URLSearchParams({
    action: 'create',
    add: 'Submit',
    username,
    email: input.customerEmail,
    passwd: password,
    passwd2: password,
    domain,
    package: packageName,
    ip: 'shared',
    notify: 'yes',
  });
  const endpoint = new URL('/CMD_API_ACCOUNT_USER?json=yes', provider.url);

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${provider.username}:${provider.loginKey}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json, text/plain',
      },
      body: fields,
      // Never follow a redirect with the Basic login-key credential:
      // a 30x to another host would hand it the Authorization header.
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new DirectAdminError(timedOut
      ? 'Hết thời gian chờ DirectAdmin. Kiểm tra tài khoản trước khi thử lại.'
      : 'Không kết nối được DirectAdmin. Kiểm tra URL và quyền API.');
  }

  const body = await readBodyCapped(response);
  if (!response.ok || replyError(body)) {
    throw new DirectAdminError('DirectAdmin không tạo được tài khoản. Kiểm tra domain, package và trạng thái tài khoản ở panel.');
  }

  return { username, domain, panelUrl: provider.url.origin };
}
