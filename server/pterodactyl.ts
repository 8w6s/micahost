import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function generateShortServerId(): string {
  return randomBytes(4).toString('hex');
}
import { database } from './accounts';

export class PterodactylError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

type PterodactylProvisionInput = {
  accountId: number;
  customerEmail: string;
  serviceId: string;
  serviceName: string;
  nestId: number;
  eggId: number;
  allocationId: number;
  cpuPercent: number;
  memoryMb: number;
  diskMb: number;
  environmentJson: string;
  startOnCompletion: boolean;
  featureLimits: { databases: number; allocations: number; backups: number };
  dockerImage?: string;
  startup?: string;
};

type PterodactylResource<T extends Record<string, unknown> = Record<string, unknown>> = {
  data?: { attributes?: T } | Array<{ attributes?: T }>;
};

function resourceAttributes<T extends Record<string, unknown>>(response: PterodactylResource<T>) {
  const resource = Array.isArray(response.data) ? response.data[0] : response.data;
  return resource?.attributes;
}
type ApiEnvelope<T> = { data?: T };

export type PterodactylPanelSettings = {
  url: string;
  ownerId: string;
  hasClientApiKey: boolean;
  hasApplicationApiKey: boolean;
  hasPanelSettings: boolean;
  encryptionKeyConfigured: boolean;
  source: 'panel' | 'env' | 'mixed' | 'none';
};

export type PterodactylConnectionCheck = {
  ok: boolean;
  status: 'connected' | 'unconfigured' | 'rejected' | 'provider_error' | 'unreachable';
};

export type PterodactylConnectionResult = {
  client: PterodactylConnectionCheck;
  application: PterodactylConnectionCheck;
  checkedAt: string;
};

type StoredPterodactylSettings = {
  url?: string;
  clientApiKey?: string;
  applicationApiKey?: string;
  ownerId?: string;
};

const PTERODACTYL_SETTINGS_KEY = 'pterodactyl_panel_settings';
const PTERODACTYL_SECRET_PREFIX = 'enc:v1:';

function pterodactylEncryptionKey() {
  const value = process.env.MICAHOST_CONFIG_ENCRYPTION_KEY?.trim() ?? '';
  if (!/^[a-f0-9]{64}$/i.test(value)) {
    throw new Error('MICAHOST_CONFIG_ENCRYPTION_KEY phải là khóa hex 32 byte.');
  }
  return Buffer.from(value, 'hex');
}

function encryptPterodactylSecret(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', pterodactylEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `${PTERODACTYL_SECRET_PREFIX}${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${encrypted.toString('base64url')}`;
}

function decryptPterodactylSecret(value: string) {
  if (!value.startsWith(PTERODACTYL_SECRET_PREFIX)) return value;
  const parts = value.slice(PTERODACTYL_SECRET_PREFIX.length).split(':');
  if (parts.length !== 3) throw new Error('Pterodactyl API key đã lưu không hợp lệ.');
  const [iv, tag, encrypted] = parts;
  const decipher = createDecipheriv('aes-256-gcm', pterodactylEncryptionKey(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8');
}

function readPterodactylSettings(): StoredPterodactylSettings | undefined {
  let row: { value: string } | null | undefined;
  try {
    row = database().query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(PTERODACTYL_SETTINGS_KEY);
  } catch {
    return undefined;
  }
  if (!row?.value) return undefined;
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(row.value) as Record<string, unknown>; }
  catch { return undefined; }

  const rawClientKey = typeof parsed.clientApiKey === 'string' ? parsed.clientApiKey : '';
  const rawApplicationKey = typeof parsed.applicationApiKey === 'string' ? parsed.applicationApiKey : '';
  const clientApiKey = decryptPterodactylSecret(rawClientKey);
  const applicationApiKey = decryptPterodactylSecret(rawApplicationKey);
  if ((rawClientKey && !rawClientKey.startsWith(PTERODACTYL_SECRET_PREFIX)) || (rawApplicationKey && !rawApplicationKey.startsWith(PTERODACTYL_SECRET_PREFIX))) {
    database().query(
      'INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).run(PTERODACTYL_SETTINGS_KEY, JSON.stringify({
      ...parsed,
      clientApiKey: rawClientKey ? encryptPterodactylSecret(rawClientKey) : '',
      applicationApiKey: rawApplicationKey ? encryptPterodactylSecret(rawApplicationKey) : '',
    }), Date.now());
  }
  return {
    url: typeof parsed.url === 'string' ? parsed.url : '',
    clientApiKey,
    applicationApiKey,
    ownerId: typeof parsed.ownerId === 'string' ? parsed.ownerId : '',
  };
}

function activePterodactylSettings() {
  const saved = readPterodactylSettings();
  const env = {
    url: process.env.MICAHOST_PTERODACTYL_URL?.trim() ?? '',
    clientApiKey: process.env.MICAHOST_PTERODACTYL_CLIENT_API_KEY?.trim() ?? '',
    applicationApiKey: process.env.MICAHOST_PTERODACTYL_APPLICATION_API_KEY?.trim() ?? '',
    ownerId: process.env.MICAHOST_PTERODACTYL_OWNER_ID?.trim() ?? '',
  };
  const hasSaved = Boolean(saved && Object.values(saved).some((value) => value?.trim()));
  const hasEnv = Object.values(env).some(Boolean);
  return {
    url: (saved?.url || env.url).trim().replace(/\/+$/, ''),
    clientApiKey: (saved?.clientApiKey || env.clientApiKey).trim(),
    applicationApiKey: (saved?.applicationApiKey || env.applicationApiKey).trim(),
    ownerId: (saved?.ownerId || env.ownerId).trim(),
    saved,
    hasSaved,
    source: hasSaved && hasEnv ? 'mixed' as const : hasSaved ? 'panel' as const : hasEnv ? 'env' as const : 'none' as const,
  };
}

function checkedPterodactylOrigin(value: string) {
  let parsed: URL;
  try { parsed = new URL(value.trim()); } catch { throw new Error('Địa chỉ Pterodactyl không hợp lệ.'); }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('Chỉ nhập URL gốc của Pterodactyl, không kèm đường dẫn hay thông tin đăng nhập.');
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('Pterodactyl phải dùng HTTPS. HTTP chỉ được phép với localhost.');
  }
  return parsed.origin;
}

export function getPterodactylPanelSettings(): PterodactylPanelSettings {
  const settings = activePterodactylSettings();
  return {
    url: settings.url,
    ownerId: settings.ownerId,
    hasClientApiKey: Boolean(settings.clientApiKey),
    hasApplicationApiKey: Boolean(settings.applicationApiKey),
    hasPanelSettings: settings.hasSaved,
    encryptionKeyConfigured: /^[a-f0-9]{64}$/i.test(process.env.MICAHOST_CONFIG_ENCRYPTION_KEY?.trim() ?? ''),
    source: settings.source,
  };
}

export function savePterodactylPanelSettings(input: {
  url: string;
  clientApiKey: string;
  applicationApiKey: string;
  ownerId: string;
}) {
  const previous = readPterodactylSettings();
  const url = checkedPterodactylOrigin(input.url);
  const ownerId = input.ownerId.trim() || previous?.ownerId || '';
  if (ownerId && (!/^\d+$/.test(ownerId) || Number(ownerId) < 1 || !Number.isSafeInteger(Number(ownerId)))) {
    throw new Error('Pterodactyl Owner ID phải là số nguyên dương.');
  }
  const clientApiKey = input.clientApiKey.trim() || previous?.clientApiKey || '';
  const applicationApiKey = input.applicationApiKey.trim() || previous?.applicationApiKey || '';
  database().query(
    'INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(PTERODACTYL_SETTINGS_KEY, JSON.stringify({
    url,
    clientApiKey: clientApiKey ? encryptPterodactylSecret(clientApiKey) : '',
    applicationApiKey: applicationApiKey ? encryptPterodactylSecret(applicationApiKey) : '',
    ownerId,
  }), Date.now());
  return getPterodactylPanelSettings();
}

export function clearPterodactylPanelSettings() {
  database().query('DELETE FROM shop_settings WHERE key = ?').run(PTERODACTYL_SETTINGS_KEY);
}

function config() {
  const { url: origin, clientApiKey: key } = activePterodactylSettings();
  if (!origin || !key) throw new PterodactylError('Chưa cấu hình kết nối Pterodactyl.', 503);
  try { return { origin: checkedPterodactylOrigin(origin), key }; }
  catch { throw new PterodactylError('Địa chỉ Pterodactyl không hợp lệ.', 503); }
}

export function pterodactylConfigured() {
  try { config(); return true; } catch { return false; }
}

export function pterodactylProvisioningConfigured() {
  try {
    config();
    applicationConfig();
    pterodactylOwnerId();
    return true;
  } catch {
    return false;
  }
}

function serverPath(identifier: string) {
  if (!/^[a-z0-9-]{8,64}$/i.test(identifier)) throw new PterodactylError('Mã máy chủ Pterodactyl không hợp lệ.', 400);
  return `/api/client/servers/${encodeURIComponent(identifier)}`;
}

function checkedPath(path: string) {
  const value = path.trim() || '/';
  if (!value.startsWith('/') || /[\u0000-\u001f\\]/.test(value) || value.split('/').includes('..')) {
    throw new PterodactylError('Đường dẫn tệp không hợp lệ.', 400);
  }
  return value;
}

async function providerRequest<T>(path: string, init: RequestInit = {}, timeout = 12000): Promise<T> {
  const { origin, key } = config();
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/vnd.pterodactyl.v1+json');
  headers.set('Authorization', `Bearer ${key}`);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${origin}${path}`, {
    ...init,
    headers,
    cache: 'no-store',
    signal: AbortSignal.timeout(timeout),
  });
  if (response.status === 204) return null as T;
  const raw = await response.text();
  if (!response.ok) {
    const message = response.status === 401 || response.status === 403
      ? 'Pterodactyl từ chối thông tin xác thực hoặc quyền truy cập.'
      : response.status === 404 ? 'Không tìm thấy máy chủ trong Pterodactyl.'
      : response.status === 422 ? 'Pterodactyl từ chối dữ liệu gửi lên.'
      : response.status >= 500 ? 'Pterodactyl hoặc Wings đang gặp sự cố.'
      : 'Không thực hiện được yêu cầu Pterodactyl.';
    throw new PterodactylError(message, response.status >= 500 ? 502 : response.status);
  }
  if (!raw) return null as T;
  try { return JSON.parse(raw) as T; } catch { return raw as T; }
}

function applicationConfig() {
  const { url: origin, applicationApiKey: key } = activePterodactylSettings();
  if (!origin || !key) throw new PterodactylError('Chưa cấu hình Application API key Pterodactyl.', 503);
  try { return { origin: checkedPterodactylOrigin(origin), key }; }
  catch { throw new PterodactylError('Địa chỉ Pterodactyl không hợp lệ.', 503); }
}

async function applicationRequest<T>(path: string, init: RequestInit = {}, timeout = 20000): Promise<T> {
  const { origin, key } = applicationConfig();
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/vnd.pterodactyl.v1+json');
  headers.set('Authorization', `Bearer ${key}`);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${origin}/api/application${path}`, {
    ...init,
    headers,
    cache: 'no-store',
    signal: AbortSignal.timeout(timeout),
  });
  if (response.status === 204) return null as T;
  const raw = await response.text();
  if (!response.ok) {
    const message = response.status === 401 || response.status === 403
      ? 'Pterodactyl từ chối Application API key hoặc quyền truy cập.'
      : response.status === 404 ? 'Không tìm thấy dữ liệu Pterodactyl.'
      : response.status === 422 ? 'Pterodactyl từ chối cấu hình user, Egg hoặc allocation.'
      : response.status >= 500 ? 'Pterodactyl hoặc Wings đang gặp sự cố.'
      : 'Không thực hiện được yêu cầu Application API Pterodactyl.';
    throw new PterodactylError(message, response.status >= 500 ? 502 : response.status);
  }
  if (!raw) return null as T;
  try { return JSON.parse(raw) as T; } catch { return raw as T; }
}

export function pterodactylApplicationConfigured() {
  try {
    const settings = activePterodactylSettings();
    checkedPterodactylOrigin(settings.url);
    return Boolean(settings.applicationApiKey);
  } catch {
    return false;
  }
}

function connectionCheck(error?: unknown): PterodactylConnectionCheck {
  if (!error) return { ok: true, status: 'connected' };
  if (!(error instanceof PterodactylError)) return { ok: false, status: 'unreachable' };
  if (error.status === 503) return { ok: false, status: 'unconfigured' };
  if (error.status === 502) return { ok: false, status: 'provider_error' };
  if (error.status === 401 || error.status === 403) return { ok: false, status: 'rejected' };
  return { ok: false, status: 'provider_error' };
}

export async function checkPterodactylConnection(): Promise<PterodactylConnectionResult> {
  const check = async (request: () => Promise<unknown>) => {
    try { await request(); return connectionCheck(); }
    catch (error) { return connectionCheck(error); }
  };
  const [client, application] = await Promise.all([
    check(() => listPterodactylPermissions()),
    check(() => applicationRequest('/users?per_page=1')),
  ]);
  return { client, application, checkedAt: new Date().toISOString() };
}

function request<T>(identifier: string, suffix: string, init: RequestInit = {}, timeout = 12000) {
  return providerRequest<T>(`${serverPath(identifier)}${suffix}`, init, timeout);
}

export function listPterodactylPermissions() {
  return providerRequest<Record<string, unknown>>('/api/client/permissions');
}

export function getPterodactylResources(identifier: string) {
  return request<ApiEnvelope<unknown>>(identifier, '/resources');
}

export function getPterodactylServer(identifier: string) {
  return request<ApiEnvelope<unknown>>(identifier, '');
}

async function applicationUserId(email: string, accountId: number) {
  const filter = encodeURIComponent(email);
  const result = await applicationRequest<{ data?: Array<{ attributes?: Record<string, unknown> }> }>(`/users?filter[email]=${filter}&per_page=100`);
  const user = result.data?.find((item) => String(item.attributes?.email ?? '').toLowerCase() === email.toLowerCase());
  const existingId = Number(user?.attributes?.id);
  if (Number.isSafeInteger(existingId) && existingId > 0) return existingId;

  const username = `mica${accountId}`.slice(0, 191);
  try {
    const created = await applicationRequest<PterodactylResource>(`/users`, {
      method: 'POST',
      body: JSON.stringify({
        external_id: `micahost-${accountId}`,
        email,
        username,
        first_name: 'Micahost',
        last_name: `Customer ${accountId}`,
      }),
    });
    const id = Number(resourceAttributes(created)?.id);
    if (!Number.isSafeInteger(id) || id < 1) throw new PterodactylError('Pterodactyl không trả mã tài khoản vừa tạo.', 502);
    return id;
  } catch (error) {
    if (!(error instanceof PterodactylError) || error.status !== 422) throw error;
    const retry = await applicationRequest<{ data?: Array<{ attributes?: Record<string, unknown> }> }>(`/users?filter[email]=${filter}&per_page=100`);
    const matched = retry.data?.find((item) => String(item.attributes?.email ?? '').toLowerCase() === email.toLowerCase());
    const id = Number(matched?.attributes?.id);
    if (Number.isSafeInteger(id) && id > 0) return id;
    throw error;
  }
}

function parseEggEnvironment(raw: string) {
  if (raw.length > 12000) throw new PterodactylError('Environment Egg quá dài.', 400);
  let parsed: unknown = {};
  try { parsed = raw.trim() ? JSON.parse(raw) : {}; } catch { throw new PterodactylError('Environment Egg phải là JSON hợp lệ.', 400); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new PterodactylError('Environment Egg phải là một object JSON.', 400);
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!/^[A-Za-z0-9_]{1,128}$/.test(key) || !['string', 'number', 'boolean'].includes(typeof value)) {
      throw new PterodactylError('Environment Egg chỉ nhận khóa hợp lệ và giá trị dạng chữ hoặc số.', 400);
    }
    values[key] = String(value).slice(0, 2000);
  }
  return values;
}

function pterodactylOwnerId() {
  const ownerId = Number(activePterodactylSettings().ownerId);
  if (!Number.isSafeInteger(ownerId) || ownerId < 1) throw new PterodactylError('Chưa cấu hình ID tài khoản chủ Pterodactyl.', 503);
  return ownerId;
}

async function ensurePterodactylSubuser(identifier: string, email: string) {
  const users = await listPterodactylSubusers(identifier) as { data?: Array<{ attributes?: Record<string, unknown> }> };
  if (users.data?.some((user) => String(user.attributes?.email ?? '').toLowerCase() === email.toLowerCase())) return;

  const response = await listPterodactylPermissions() as {
    attributes?: { permissions?: Record<string, { keys?: Record<string, string> }> };
  };
  const groups = response.attributes?.permissions;
  const permissions = Object.entries(groups ?? {}).flatMap(([group, value]) =>
    Object.keys(value.keys ?? {}).map((key) => `${group}.${key}`));
  if (!permissions.includes('websocket.connect')) throw new PterodactylError('Không đọc được danh sách quyền Pterodactyl.', 502);

  try {
    await createPterodactylSubuser(identifier, email, permissions);
  } catch (error) {
    const retry = await listPterodactylSubusers(identifier) as { data?: Array<{ attributes?: Record<string, unknown> }> };
    if (retry.data?.some((user) => String(user.attributes?.email ?? '').toLowerCase() === email.toLowerCase())) return;
    throw error;
  }
}

export async function findFreePterodactylAllocation(nodeId: number): Promise<number> {
  if (!Number.isSafeInteger(nodeId) || nodeId < 1) {
    throw new PterodactylError('Node ID Pterodactyl phải là số nguyên dương.', 400);
  }
  const response = await applicationRequest<{ data?: Array<{ attributes?: { id?: number; assigned?: boolean } }> }>(
    `/nodes/${nodeId}/allocations?per_page=100`,
  );
  const free = response.data?.find((item) => item.attributes && item.attributes.assigned === false && typeof item.attributes.id === 'number');
  if (!free?.attributes?.id) {
    throw new PterodactylError(`Node ${nodeId} hiện không còn port/allocation trống trên Pterodactyl.`, 409);
  }
  return free.attributes.id;
}

export async function createPterodactylServer(input: PterodactylProvisionInput) {
  if (!/^[0-9a-f-]{36}$/i.test(input.serviceId) || !Number.isSafeInteger(input.accountId) || input.accountId < 1) {
    throw new PterodactylError('Dịch vụ Micahost không hợp lệ.', 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customerEmail)) throw new PterodactylError('Email khách hàng không hợp lệ.', 400);
  for (const value of [input.nestId, input.eggId, input.allocationId]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new PterodactylError('Nest, Egg và allocation cần là mã số dương.', 400);
  }
  if (!Number.isSafeInteger(input.cpuPercent) || input.cpuPercent < 1 || input.cpuPercent > 5000
    || !Number.isSafeInteger(input.memoryMb) || input.memoryMb < 128 || input.memoryMb > 1_048_576
    || !Number.isSafeInteger(input.diskMb) || input.diskMb < 128 || input.diskMb > 4_194_304) {
    throw new PterodactylError('Giới hạn CPU, RAM hoặc ổ đĩa không hợp lệ.', 400);
  }
  for (const value of Object.values(input.featureLimits)) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 100) {
      throw new PterodactylError('Quota Pterodactyl cần nằm trong khoảng 0–100.', 400);
    }
  }

  const ownerId = pterodactylOwnerId();
  config();
  applicationConfig();
  const panelAccount = await providerRequest<{ attributes?: Record<string, unknown> }>('/api/client/account');
  if (Number(panelAccount.attributes?.id) !== ownerId) {
    throw new PterodactylError('Pterodactyl Owner ID không khớp tài khoản của Client API key.', 409);
  }

  const externalId = input.serviceId;
  let identifier = '';
  let reused = false;
  try {
    const existing = await applicationRequest<PterodactylResource>(`/servers/external/${encodeURIComponent(externalId)}`);
    identifier = String(resourceAttributes(existing)?.identifier ?? '');
    reused = Boolean(identifier);
  } catch (error) {
    if (!(error instanceof PterodactylError) || error.status !== 404) throw error;
  }

  if (!identifier) {
    const eggResponse = await applicationRequest<PterodactylResource>(`/nests/${input.nestId}/eggs/${input.eggId}?include=variables`);
    const egg = resourceAttributes(eggResponse);
    if (!egg) throw new PterodactylError('Không đọc được cấu hình Egg từ Pterodactyl.', 502);
    const startup = input.startup?.trim() || String(egg.startup ?? '');
    const imageConfig = egg.docker_image;
    const defaultImage = typeof imageConfig === 'string'
      ? imageConfig
      : imageConfig && typeof imageConfig === 'object'
        ? Object.values(imageConfig as Record<string, unknown>).find((value): value is string => typeof value === 'string')
        : undefined;
    const image = input.dockerImage?.trim() || defaultImage;
    if (!startup || !image) throw new PterodactylError('Egg chưa có startup hoặc Docker image.', 422);

    const environment: Record<string, string> = {};
    const relationships = egg.relationships as { variables?: { data?: Array<{ attributes?: Record<string, unknown> }> } } | undefined;
    for (const variable of relationships?.variables?.data ?? []) {
      const attrs = variable.attributes;
      const key = String(attrs?.env_variable ?? '');
      if (key && attrs?.default_value !== undefined && attrs.default_value !== null) environment[key] = String(attrs.default_value);
    }
    Object.assign(environment, parseEggEnvironment(input.environmentJson));

    const payload = {
      external_id: externalId,
      name: `${input.serviceName.slice(0, 140)} · ${input.serviceId.slice(0, 8)}`,
      description: `Micahost service ${input.serviceId}`,
      user: ownerId,
      egg: input.eggId,
      docker_image: image,
      startup,
      environment,
      limits: { memory: input.memoryMb, swap: 0, disk: input.diskMb, io: 500, cpu: input.cpuPercent, threads: null },
      feature_limits: input.featureLimits,
      allocation: { default: input.allocationId },
      start_on_completion: input.startOnCompletion,
    };
    const created = await applicationRequest<PterodactylResource>('/servers', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    identifier = String(resourceAttributes(created)?.identifier ?? '');
    if (!/^[a-z0-9-]{8,64}$/i.test(identifier)) throw new PterodactylError('Pterodactyl chưa trả định danh máy chủ hợp lệ.', 502);
  }

  await applicationUserId(input.customerEmail, input.accountId);
  await ensurePterodactylSubuser(identifier, input.customerEmail);
  return { identifier, reused };
}

async function lookupPterodactylServerNumericId(externalId: string): Promise<number | null> {
  try {
    const existing = await applicationRequest<PterodactylResource>(`/servers/external/${encodeURIComponent(externalId)}`);
    const id = Number(resourceAttributes(existing)?.id);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch (error) {
    if (error instanceof PterodactylError && error.status === 404) return null;
    throw error;
  }
}

export async function suspendPterodactylServerByExternalId(externalId: string): Promise<boolean> {
  const id = await lookupPterodactylServerNumericId(externalId);
  if (!id) return false;
  await applicationRequest<null>(`/servers/${id}/suspend`, { method: 'POST' });
  return true;
}

export async function unsuspendPterodactylServerByExternalId(externalId: string): Promise<boolean> {
  const id = await lookupPterodactylServerNumericId(externalId);
  if (!id) return false;
  await applicationRequest<null>(`/servers/${id}/unsuspend`, { method: 'POST' });
  return true;
}

export async function deletePterodactylServerByExternalId(externalId: string, force = false): Promise<boolean> {
  const id = await lookupPterodactylServerNumericId(externalId);
  if (!id) return false;
  await applicationRequest<null>(`/servers/${id}${force ? '/force' : ''}`, { method: 'DELETE' });
  return true;
}

export function sendPterodactylPowerAction(identifier: string, signal: 'start' | 'stop' | 'restart' | 'kill') {
  return request<null>(identifier, '/power', { method: 'POST', body: JSON.stringify({ signal }) });
}

export function getPterodactylConsoleAccess(identifier: string) {
  return request<ApiEnvelope<{ socket: string; token: string }>>(identifier, '/websocket');
}

export function sendPterodactylCommand(identifier: string, command: string) {
  return request<null>(identifier, '/command', { method: 'POST', body: JSON.stringify({ command }) });
}

export function listPterodactylFiles(identifier: string, directory: string) {
  return request<ApiEnvelope<unknown[]>>(identifier, `/files/list?directory=${encodeURIComponent(checkedPath(directory))}`);
}

export async function readPterodactylFile(identifier: string, file: string) {
  const { origin, key } = config();
  const response = await fetch(`${origin}${serverPath(identifier)}/files/contents?file=${encodeURIComponent(checkedPath(file))}`, {
    headers: { Accept: 'text/plain', Authorization: `Bearer ${key}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new PterodactylError(response.status === 404 ? 'Không tìm thấy tệp.' : 'Không đọc được tệp từ Pterodactyl.', response.status >= 500 ? 502 : response.status);
  const limit = 1_000_000;
  const declaredSize = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredSize) && declaredSize > limit) throw new PterodactylError('Chỉ mở được tệp văn bản nhỏ hơn 1 MB.', 413);
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new PterodactylError('Chỉ mở được tệp văn bản nhỏ hơn 1 MB.', 413);
    }
    chunks.push(value);
  }
  const contents = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { contents.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(contents);
}

export async function writePterodactylFile(identifier: string, file: string, contents: string) {
  const { origin, key } = config();
  const response = await fetch(`${origin}${serverPath(identifier)}/files/write?file=${encodeURIComponent(checkedPath(file))}`, {
    method: 'POST',
    headers: { Accept: 'application/vnd.pterodactyl.v1+json', Authorization: `Bearer ${key}`, 'Content-Type': 'text/plain; charset=utf-8' },
    body: contents,
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new PterodactylError(response.status === 403 ? 'Tài khoản Pterodactyl không có quyền sửa tệp.' : 'Không lưu được tệp lên Pterodactyl.', response.status >= 500 ? 502 : response.status);
}

function checkedFileName(name: string) {
  if (!name || name === '.' || name === '..' || name.length > 255 || /[\/\\\u0000-\u001f]/.test(name)) {
    throw new PterodactylError('Tên tệp không hợp lệ.', 400);
  }
  return name;
}

function checkedFileNames(names: string[]) {
  if (!Array.isArray(names) || names.length < 1 || names.length > 100) {
    throw new PterodactylError('Chọn từ 1 đến 100 tệp.', 400);
  }
  return [...new Set(names.map(checkedFileName))];
}

function signedFileUrl(result: ApiEnvelope<{ attributes?: { url?: unknown } }>) {
  const value = result?.data?.attributes?.url;
  if (typeof value !== 'string') throw new PterodactylError('Pterodactyl không trả liên kết tệp.', 502);
  let url: URL;
  try { url = new URL(value); } catch { throw new PterodactylError('Liên kết tệp Pterodactyl không hợp lệ.', 502); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new PterodactylError('Liên kết tệp Pterodactyl không hợp lệ.', 502);
  }
  return url.toString();
}

export async function getPterodactylFileDownloadUrl(identifier: string, file: string) {
  const result = await request<ApiEnvelope<{ attributes?: { url?: unknown } }>>(
    identifier,
    `/files/download?file=${encodeURIComponent(checkedPath(file))}`,
  );
  return signedFileUrl(result);
}

export async function getPterodactylFileUploadUrl(identifier: string, directory: string) {
  const result = await request<ApiEnvelope<{ attributes?: { url?: unknown } }>>(
    identifier,
    `/files/upload?directory=${encodeURIComponent(checkedPath(directory))}`,
  );
  return signedFileUrl(result);
}

export function createPterodactylFolder(identifier: string, directory: string, name: string) {
  return request<null>(identifier, '/files/create-folder', {
    method: 'POST',
    body: JSON.stringify({ root: checkedPath(directory), name: checkedFileName(name) }),
  });
}

function checkedRelativeTarget(target: string) {
  if (!target || target.length > 512 || target.startsWith('/') || target.endsWith('/')) {
    throw new PterodactylError('Tên tệp không hợp lệ.', 400);
  }
  const parts = target.split('/');
  if (parts.some((part) => !part)) throw new PterodactylError('Tên tệp không hợp lệ.', 400);
  return parts.map(checkedFileName).join('/');
}

export function renamePterodactylFile(identifier: string, directory: string, from: string, to: string) {
  return request<null>(identifier, '/files/rename', {
    method: 'PUT',
    body: JSON.stringify({
      root: checkedPath(directory),
      files: [{ from: checkedFileName(from), to: checkedRelativeTarget(to) }],
    }),
  });
}

export function deletePterodactylFiles(identifier: string, directory: string, files: string[]) {
  return request<null>(identifier, '/files/delete', {
    method: 'POST',
    body: JSON.stringify({ root: checkedPath(directory), files: checkedFileNames(files) }),
  });
}

export function copyPterodactylFile(identifier: string, file: string) {
  return request<null>(identifier, '/files/copy', {
    method: 'POST',
    body: JSON.stringify({ location: checkedPath(file) }),
  }, 300_000);
}

export function compressPterodactylFiles(identifier: string, directory: string, files: string[]) {
  return request<ApiEnvelope<unknown>>(identifier, '/files/compress', {
    method: 'POST',
    body: JSON.stringify({ root: checkedPath(directory), files: checkedFileNames(files) }),
  }, 300_000);
}

export function decompressPterodactylFile(identifier: string, directory: string, file: string) {
  return request<null>(identifier, '/files/decompress', {
    method: 'POST',
    body: JSON.stringify({ root: checkedPath(directory), file: checkedFileName(file) }),
  }, 300_000);
}

export function chmodPterodactylFiles(
  identifier: string,
  directory: string,
  files: Array<{ file: string; mode: string }>,
) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 100) {
    throw new PterodactylError('Chọn từ 1 đến 100 tệp để đổi quyền.', 400);
  }
  const normalized = files.map((entry) => {
    const mode = String(entry.mode ?? '').trim();
    if (!/^[0-7]{3,4}$/.test(mode)) {
      throw new PterodactylError('Quyền tệp phải là mã octal 3–4 chữ số (vd: 644, 755).', 400);
    }
    return { file: checkedFileName(entry.file), mode };
  });
  return request<null>(identifier, '/files/chmod', {
    method: 'POST',
    body: JSON.stringify({ root: checkedPath(directory), files: normalized }),
  });
}

export function pullPterodactylFile(
  identifier: string,
  url: string,
  directory: string,
  filename = '',
) {
  let parsed: URL;
  try { parsed = new URL(url.trim()); } catch { throw new PterodactylError('URL tải tệp không hợp lệ.', 400); }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new PterodactylError('Chỉ hỗ trợ URL HTTP/HTTPS không kèm thông tin đăng nhập.', 400);
  }
  const cleanName = filename.trim();
  if (cleanName) checkedFileName(cleanName);
  const body: Record<string, unknown> = {
    url: parsed.toString(),
    directory: checkedPath(directory),
    use_header: true,
    foreground: false,
  };
  if (cleanName) body.filename = cleanName;
  return request<null>(identifier, '/files/pull', {
    method: 'POST',
    body: JSON.stringify(body),
  }, 30_000);
}

export function listPterodactylDatabases(identifier: string) {
  return request<ApiEnvelope<unknown[]>>(identifier, '/databases');
}

function databasePathId(value: string) {
  if (!/^[A-Za-z0-9]{1,32}$/.test(value)) throw new PterodactylError('Mã cơ sở dữ liệu không hợp lệ.', 400);
  return encodeURIComponent(value);
}

export function createPterodactylDatabase(identifier: string, database: string) {
  return request<ApiEnvelope<unknown>>(identifier, '/databases', {
    method: 'POST',
    body: JSON.stringify({ database, remote: '%' }),
  });
}

export function rotatePterodactylDatabasePassword(identifier: string, databaseId: string) {
  return request<ApiEnvelope<unknown>>(identifier, `/databases/${databasePathId(databaseId)}/rotate-password`, { method: 'POST' });
}

export function deletePterodactylDatabase(identifier: string, databaseId: string) {
  return request<null>(identifier, `/databases/${databasePathId(databaseId)}`, { method: 'DELETE' });
}

export function listPterodactylBackups(identifier: string) {
  return request<ApiEnvelope<unknown[]>>(identifier, '/backups');
}

export function createPterodactylBackup(identifier: string, name = '') {
  const body = name ? { name } : {};
  return request<ApiEnvelope<unknown>>(identifier, '/backups', { method: 'POST', body: JSON.stringify(body) });
}

function backupPathId(value: string) {
  if (!/^[a-f0-9-]{36}$/i.test(value)) throw new PterodactylError('Mã bản sao lưu không hợp lệ.', 400);
  return encodeURIComponent(value);
}

export function togglePterodactylBackupLock(identifier: string, backupId: string) {
  return request<ApiEnvelope<unknown>>(identifier, `/backups/${backupPathId(backupId)}/lock`, { method: 'POST' });
}

export function deletePterodactylBackup(identifier: string, backupId: string) {
  return request<null>(identifier, `/backups/${backupPathId(backupId)}`, { method: 'DELETE' });
}

export async function getPterodactylBackupDownloadUrl(identifier: string, backupId: string) {
  const result = await request<ApiEnvelope<{ attributes?: { url?: unknown } }>>(
    identifier,
    `/backups/${backupPathId(backupId)}/download`,
  );
  return signedFileUrl(result);
}

export async function restorePterodactylBackup(identifier: string, backupId: string) {
  const current = await getPterodactylResources(identifier) as any;
  const state = current?.data?.attributes?.current_state ?? current?.attributes?.current_state;
  if (state !== 'offline') throw new PterodactylError('Dừng game server trước khi khôi phục bản sao lưu.', 409);
  return request<null>(identifier, `/backups/${backupPathId(backupId)}/restore`, {
    method: 'POST',
    body: JSON.stringify({ truncate: false }),
  });
}

export function listPterodactylSchedules(identifier: string) {
  return request<ApiEnvelope<unknown[]>>(identifier, '/schedules?include=tasks');
}

function schedulePathId(value: string) {
  if (!/^\d{1,10}$/.test(value) || Number(value) < 1) throw new PterodactylError('Mã lịch chạy không hợp lệ.', 400);
  return value;
}

function subuserPathId(value: string) {
  if (!/^user_[a-z2-7]{26}$/i.test(value)) throw new PterodactylError('Mã người dùng phụ không hợp lệ.', 400);
  return encodeURIComponent(value);
}

type BackupSchedule = {
  name: string;
  minute: string;
  hour: string;
  dayOfWeek: string;
};

export async function createPterodactylBackupSchedule(identifier: string, schedule: BackupSchedule) {
  const created = await request<ApiEnvelope<unknown>>(identifier, '/schedules', {
    method: 'POST',
    body: JSON.stringify({
      name: schedule.name,
      minute: schedule.minute,
      hour: schedule.hour,
      day_of_month: '*',
      month: '*',
      day_of_week: schedule.dayOfWeek,
      is_active: true,
      only_when_online: false,
    }),
  });
  const attrs = (created as any)?.data?.attributes ?? (created as any)?.attributes;
  const id = Number(attrs?.id);
  if (!Number.isSafeInteger(id) || id < 1) throw new PterodactylError('Pterodactyl chưa trả mã lịch vừa tạo.', 502);
  try {
    await request(identifier, `/schedules/${id}/tasks`, {
      method: 'POST',
      body: JSON.stringify({ action: 'backup', payload: '', time_offset: 0, continue_on_failure: false, sequence_id: 1 }),
    });
  } catch (error) {
    try {
      await request(identifier, `/schedules/${id}`, { method: 'DELETE' });
    } catch {
      throw new PterodactylError('Lịch đã tạo nhưng chưa gắn được tác vụ backup. Xóa lịch trống trong Pterodactyl rồi thử lại.', 502);
    }
    throw error;
  }
  return created;
}

export function updatePterodactylSchedule(identifier: string, scheduleId: string, schedule: Record<string, unknown>) {
  return request<ApiEnvelope<unknown>>(identifier, `/schedules/${schedulePathId(scheduleId)}`, {
    method: 'POST',
    body: JSON.stringify(schedule),
  });
}

export function deletePterodactylSchedule(identifier: string, scheduleId: string) {
  return request<null>(identifier, `/schedules/${schedulePathId(scheduleId)}`, { method: 'DELETE' });
}

export function executePterodactylSchedule(identifier: string, scheduleId: string) {
  return request<null>(identifier, `/schedules/${schedulePathId(scheduleId)}/execute`, { method: 'POST' });
}

function taskPathId(value: string) {
  if (!/^\d{1,10}$/.test(value) || Number(value) < 1) throw new PterodactylError('Mã tác vụ không hợp lệ.', 400);
  return value;
}

export function createPterodactylScheduleTask(
  identifier: string,
  scheduleId: string,
  task: {
    action: 'command' | 'power' | 'backup';
    payload: string;
    time_offset: number;
    continue_on_failure?: boolean;
  },
) {
  if (!['command', 'power', 'backup'].includes(task.action)) {
    throw new PterodactylError('Loại tác vụ lịch chạy không hợp lệ.', 400);
  }
  if (!Number.isInteger(task.time_offset) || task.time_offset < 0 || task.time_offset > 900) {
    throw new PterodactylError('Độ trễ tác vụ cần từ 0 đến 900 giây.', 400);
  }
  return request<ApiEnvelope<unknown>>(identifier, `/schedules/${schedulePathId(scheduleId)}/tasks`, {
    method: 'POST',
    body: JSON.stringify({
      action: task.action,
      payload: String(task.payload ?? '').slice(0, 500),
      time_offset: task.time_offset,
      continue_on_failure: Boolean(task.continue_on_failure),
    }),
  });
}

export function deletePterodactylScheduleTask(identifier: string, scheduleId: string, taskId: string) {
  return request<null>(identifier, `/schedules/${schedulePathId(scheduleId)}/tasks/${taskPathId(taskId)}`, {
    method: 'DELETE',
  });
}

export function listPterodactylSubusers(identifier: string) {
  return request<ApiEnvelope<unknown[]>>(identifier, '/users');
}

export function createPterodactylSubuser(identifier: string, email: string, permissions: string[]) {
  return request<ApiEnvelope<unknown>>(identifier, '/users', {
    method: 'POST',
    body: JSON.stringify({ email, permissions }),
  });
}

export function updatePterodactylSubuser(identifier: string, userIdentifier: string, permissions: string[]) {
  return request<ApiEnvelope<unknown>>(identifier, `/users/${subuserPathId(userIdentifier)}`, {
    method: 'POST',
    body: JSON.stringify({ permissions }),
  });
}

export function deletePterodactylSubuser(identifier: string, userIdentifier: string) {
  return request<null>(identifier, `/users/${subuserPathId(userIdentifier)}`, { method: 'DELETE' });
}

export function getPterodactylStartup(identifier: string) {
  return request<ApiEnvelope<unknown>>(identifier, '/startup');
}

export function updatePterodactylStartupVariable(identifier: string, key: string, value: string) {
  return request<ApiEnvelope<unknown>>(identifier, '/startup/variable', {
    method: 'PUT',
    body: JSON.stringify({ key, value }),
  });
}

function allocationPathId(allocationId: number) {
  if (!Number.isInteger(allocationId) || allocationId < 1) {
    throw new PterodactylError('ID allocation không hợp lệ.', 400);
  }
  return String(allocationId);
}

export function listPterodactylAllocations(identifier: string) {
  return request<ApiEnvelope<unknown[]>>(identifier, '/network/allocations');
}

export function createPterodactylAllocation(identifier: string) {
  return request<ApiEnvelope<unknown>>(identifier, '/network/allocations', { method: 'POST' });
}

export function setPterodactylAllocationNote(identifier: string, allocationId: number, notes: string) {
  return request<ApiEnvelope<unknown>>(identifier, `/network/allocations/${allocationPathId(allocationId)}`, {
    method: 'POST',
    body: JSON.stringify({ notes }),
  });
}

export function setPterodactylPrimaryAllocation(identifier: string, allocationId: number) {
  return request<ApiEnvelope<unknown>>(identifier, `/network/allocations/${allocationPathId(allocationId)}/primary`, {
    method: 'POST',
  });
}

export function deletePterodactylAllocation(identifier: string, allocationId: number) {
  return request<null>(identifier, `/network/allocations/${allocationPathId(allocationId)}`, { method: 'DELETE' });
}

export function renamePterodactylServer(identifier: string, name: string, description = '') {
  return request<null>(identifier, '/settings/rename', {
    method: 'POST',
    body: JSON.stringify({ name, description }),
  });
}

export function reinstallPterodactylServer(identifier: string) {
  return request<null>(identifier, '/settings/reinstall', { method: 'POST' });
}

export function updatePterodactylDockerImage(identifier: string, dockerImage: string) {
  return request<null>(identifier, '/settings/docker-image', {
    method: 'PUT',
    body: JSON.stringify({ docker_image: dockerImage }),
  });
}

export function listPterodactylActivity(identifier: string) {
  return request<ApiEnvelope<unknown[]>>(identifier, '/activity?include[]=actor');
}
