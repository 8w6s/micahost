import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { database, isFullAdmin } from './accounts';
import { clampLimit } from './pagination';
import { decryptInfraNodeToken, decryptSettingSecrets, encryptSettingSecrets } from './secret-box';
import { isLoopbackHost, isMetadataOrLinkLocalHost } from './ip-ranges';

export type ProxmoxPowerAction = 'start' | 'shutdown' | 'reboot' | 'stop' | 'reset' | 'suspend' | 'resume';
export type ProxmoxRrdTimeframe = 'hour' | 'day' | 'week';

export interface ProxmoxConnectionResult {
  ok: boolean;
  version?: string;
  message: string;
  checkedAt: string;
}

export interface ProxmoxPanelSettings {
  url: string;
  tokenId: string;
  tokenSecretMasked: string;
  hasTokenSecret: boolean;
  source: 'panel' | 'env' | 'node' | 'none';
}

export interface ProxmoxVmStatus {
  status: string;
  cpu?: number;
  mem?: number;
  maxmem?: number;
  disk?: number;
  maxdisk?: number;
  uptime?: number;
  netin?: number;
  netout?: number;
}

export interface ProxmoxPowerTask {
  taskId: string;
}

export interface ProxmoxVmConfig {
  cores?: number;
  sockets?: number;
  memory?: number;
  boot?: string;
  onboot?: boolean;
  ostype?: string;
  ciuser?: string;
  ipconfig0?: string;
  net0?: string;
}

export interface ProxmoxRrdPoint {
  time: number;
  cpu?: number;
  mem?: number;
  maxmem?: number;
  netin?: number;
  netout?: number;
  diskread?: number;
  diskwrite?: number;
}

export interface ProxmoxSnapshot {
  name: string;
  description: string;
  snaptime?: number;
  vmstate?: boolean;
  parent?: string;
}

export interface ProxmoxStorage {
  storage: string;
  type: string;
  content: string[];
  active: boolean;
  total?: number;
  used?: number;
  avail?: number;
}

export interface ProxmoxBackup {
  volid: string;
  storage: string;
  size?: number;
  ctime?: number;
  format?: string;
  notes?: string;
}

export interface ProxmoxTask {
  upid: string;
  node: string;
  type: string;
  status: string;
  user: string;
  starttime: number;
  endtime?: number;
  id?: string;
}

export interface ProxmoxNode {
  node: string;
  status: string;
  cpu?: number;
  maxcpu?: number;
  mem?: number;
  maxmem?: number;
  uptime?: number;
}

export interface ProxmoxTemplate {
  vmid: number;
  name: string;
  maxmem?: number;
  maxdisk?: number;
  cpus?: number;
}

export interface ProxmoxNetworkBridge {
  iface: string;
  type: string;
  active: boolean;
  cidr?: string;
  comments?: string;
}

export interface ProvisionProxmoxVmInput {
  node: string;
  templateVmid: number | string;
  newVmid: number | string;
  hostname: string;
  storage?: string;
  bridge?: string;
  cores?: number;
  memoryMb?: number;
  diskGb?: number;
  ipCidr?: string;
  gateway?: string;
  nameserver?: string;
  searchdomain?: string;
  sshUsername?: string;
  sshPublicKey?: string;
  ciPassword?: string;
  vlanTag?: number;
  rateLimitMb?: number;
  startAfterCreate?: boolean;
}

interface ProxmoxConfig {
  origin: string;
  tokenId: string;
  tokenSecret: string;
}

const timeoutMs = 15_000;
const powerActions: ProxmoxPowerAction[] = ['start', 'shutdown', 'reboot', 'stop', 'reset', 'suspend', 'resume'];
const tokenIdPattern = /^[A-Za-z0-9._+-]+@[A-Za-z0-9._-]+![A-Za-z0-9._+-]+$/;
const nodePattern = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;
const safeIdPattern = /^[A-Za-z0-9._-]{1,64}$/;
const snapNamePattern = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/;

function parseProxmoxConfigFields(rawUrl?: string, rawTokenId?: string, rawTokenSecret?: string): ProxmoxConfig | undefined {
  const urlStr = rawUrl?.trim();
  const tokenId = rawTokenId?.trim();
  const tokenSecret = rawTokenSecret?.trim();
  if (!urlStr || !tokenId || !tokenSecret || urlStr.length > 512 || tokenId.length > 256 || tokenSecret.length > 512) return;
  if (!/^https:\/\/[^/?#]+\/?$/i.test(urlStr) || !tokenIdPattern.test(tokenId) || !/^[\x21-\x7e]+$/.test(tokenSecret)) return;

  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    return;
  }

  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
  // SSRF guard: the panel sends its API token to this origin, so it must
  // never point at cloud metadata / link-local / localhost services.
  // Private LAN addresses stay allowed (PVE commonly lives on a LAN).
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  // Shared guard (server/ip-ranges.ts): trailing-dot spellings
  // (localhost. / metadata.google.internal.), IPv4-mapped metadata
  // (::ffff:a9fe:a9fe) and 0.0.0.0/8 slipped past the old string list,
  // while /^fe[89ab]/ false-blocked public DNS names (fe8.example).
  if (isLoopbackHost(host) || isMetadataOrLinkLocalHost(host)) return;
  return { origin: url.origin, tokenId, tokenSecret };
}

function parseCombinedToken(rawAuthToken?: string): { tokenId: string; tokenSecret: string } | undefined {
  let clean = (rawAuthToken ?? '').trim();
  if (!clean) return;
  clean = clean.replace(/^PVEAPIToken=/i, '').trim();
  const eqIndex = clean.indexOf('=');
  if (eqIndex <= 0 || eqIndex >= clean.length - 1) return;
  return {
    tokenId: clean.slice(0, eqIndex).trim(),
    tokenSecret: clean.slice(eqIndex + 1).trim(),
  };
}

const PROXMOX_PANEL_SETTING_KEY = 'proxmox_api_config';

function maskProxmoxSecret(secret: string): string {
  // Full mask: showing head/tail of a UUID token leaks ~32 bits of it to
  // limited staff who can view this page.
  return secret.trim() ? '••••••••' : '';
}

/* Round11: present-but-corrupt panel config must not resurrect the
 * env cluster (a token aimed at a server the admin replaced).
 * Missing row (never saved / explicitly cleared) may use env/node. */
const PROXMOX_PANEL_CORRUPT = Symbol('proxmox-panel-corrupt');
function readPanelConfigRaw(): { url: string; tokenId: string; tokenSecret: string } | typeof PROXMOX_PANEL_CORRUPT | null {
  let row: { value: string } | null;
  try {
    row = database().query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(PROXMOX_PANEL_SETTING_KEY);
  } catch {
    return PROXMOX_PANEL_CORRUPT;
  }
  if (!row?.value) return null;
  try {
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return PROXMOX_PANEL_CORRUPT;
    }
    // M11: token secret mã hoá at-rest; plaintext cũ đọc được và migrate khi lưu lại.
    const { value } = decryptSettingSecrets(PROXMOX_PANEL_SETTING_KEY, parsed, ['tokenSecret']);
    return {
      url: typeof value.url === 'string' ? value.url : '',
      tokenId: typeof value.tokenId === 'string' ? value.tokenId : '',
      tokenSecret: typeof value.tokenSecret === 'string' ? value.tokenSecret : '',
    };
  } catch {
    return PROXMOX_PANEL_CORRUPT;
  }
}

export function getProxmoxPanelSettings(): ProxmoxPanelSettings {
  const panelRaw = readPanelConfigRaw();
  if (panelRaw === PROXMOX_PANEL_CORRUPT) {
    return { url: '', tokenId: '', tokenSecretMasked: '', hasTokenSecret: false, source: 'none' };
  }
  const panelCfg = panelRaw ? parseProxmoxConfigFields(panelRaw.url, panelRaw.tokenId, panelRaw.tokenSecret) : undefined;
  if (panelCfg && panelRaw) {
    return {
      url: panelCfg.origin,
      tokenId: panelCfg.tokenId,
      tokenSecretMasked: maskProxmoxSecret(panelCfg.tokenSecret),
      hasTokenSecret: true,
      source: 'panel',
    };
  }

  const fromEnv = parseProxmoxConfigFields(
    process.env.MICAHOST_PROXMOX_URL,
    process.env.MICAHOST_PROXMOX_TOKEN_ID,
    process.env.MICAHOST_PROXMOX_TOKEN_SECRET,
  );
  if (fromEnv) {
    return {
      url: fromEnv.origin,
      tokenId: fromEnv.tokenId,
      tokenSecretMasked: maskProxmoxSecret(fromEnv.tokenSecret),
      hasTokenSecret: true,
      source: 'env',
    };
  }

  try {
    const rows = database().query<{ id: string; endpoint: string; auth_token: string }, []>(
      "SELECT id, endpoint, auth_token FROM infra_nodes WHERE driver = 'proxmox' AND enabled = 1 ORDER BY updated_at DESC",
    ).all();
    for (const row of rows) {
      const tokenParts = parseCombinedToken(decryptInfraNodeToken(row.id, row.auth_token));
      if (!tokenParts) continue;
      const parsed = parseProxmoxConfigFields(row.endpoint, tokenParts.tokenId, tokenParts.tokenSecret);
      if (parsed) {
        return {
          url: parsed.origin,
          tokenId: parsed.tokenId,
          tokenSecretMasked: maskProxmoxSecret(parsed.tokenSecret),
          hasTokenSecret: true,
          source: 'node',
        };
      }
    }
  } catch {}

  return {
    url: panelRaw?.url ?? '',
    tokenId: panelRaw?.tokenId ?? '',
    tokenSecretMasked: panelRaw?.tokenSecret ? maskProxmoxSecret(panelRaw.tokenSecret) : '',
    hasTokenSecret: Boolean(panelRaw?.tokenSecret),
    source: 'none',
  };
}

export function saveProxmoxPanelSettings(input: {
  url: string; tokenId: string; tokenSecret: string;
  /** Required fail-closed: admin account id, or explicit 'system'
   *  for trusted internal callers. Missing/invalid throws. */
  actorId: number | 'system';
}): ProxmoxPanelSettings {
  // Full-admin only: whoever controls this URL receives the stored API
  // token on the next request. Limited infra staff must not repoint it.
  if (input.actorId !== 'system'
    && !(typeof input.actorId === 'number' && Number.isInteger(input.actorId) && input.actorId > 0)) {
    throw new Error('saveProxmoxPanelSettings requires an explicit actorId (admin account id or \'system\')');
  }
  if (input.actorId !== 'system' && !isFullAdmin(input.actorId)) {
    throw new Error('Chỉ quản trị tối cao mới được lưu cấu hình Proxmox Panel.');
  }
  const prevRaw = readPanelConfigRaw();
  const prev = prevRaw === PROXMOX_PANEL_CORRUPT ? null : prevRaw;
  const urlInput = input.url.trim().replace(/\/+$/, '');
  const tokenIdInput = input.tokenId.trim();
  const secretInput = input.tokenSecret.trim();
  // The stored secret is only carried over when the endpoint AND token
  // id are unchanged; a new endpoint must come with its own secret, so
  // the real secret can never be silently aimed at another server.
  const prevOrigin = prev?.url ? prev.url.trim().replace(/\/+$/, '') : '';
  const sameTarget = prevOrigin === urlInput && (prev?.tokenId ?? '') === tokenIdInput;
  const resolvedSecret = (!secretInput || secretInput.includes('••••'))
    ? (sameTarget ? (prev?.tokenSecret ?? '') : '')
    : secretInput;

  const validated = parseProxmoxConfigFields(urlInput, tokenIdInput, resolvedSecret);
  if (!validated) {
    throw new Error('Cấu hình Proxmox chưa hợp lệ. URL phải bắt đầu bằng https:// (không có path), Token ID dạng user@pve!token và có Token Secret.');
  }

  database().query(
    'INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(
    PROXMOX_PANEL_SETTING_KEY,
    JSON.stringify(encryptSettingSecrets(
      PROXMOX_PANEL_SETTING_KEY,
      { url: validated.origin, tokenId: validated.tokenId, tokenSecret: validated.tokenSecret },
      ['tokenSecret'],
    )),
    Date.now(),
  );

  return getProxmoxPanelSettings();
}

export function clearProxmoxPanelSettings(actorId: number | 'system') {
  if (actorId !== 'system'
    && !(typeof actorId === 'number' && Number.isInteger(actorId) && actorId > 0)) {
    throw new Error('clearProxmoxPanelSettings requires an explicit actorId (admin account id or \'system\')');
  }
  if (actorId !== 'system' && !isFullAdmin(actorId)) {
    throw new Error('Chỉ quản trị tối cao mới được xóa cấu hình Proxmox Panel.');
  }
  database().query('DELETE FROM shop_settings WHERE key = ?').run(PROXMOX_PANEL_SETTING_KEY);
}

function readConfig(preferredNode?: string): ProxmoxConfig | undefined {
  const panelRaw = readPanelConfigRaw();
  const panelCorrupt = panelRaw === PROXMOX_PANEL_CORRUPT;
  const fromPanel = panelRaw && !panelCorrupt
    ? parseProxmoxConfigFields(panelRaw.url, panelRaw.tokenId, panelRaw.tokenSecret) : undefined;
  const fromEnv = panelCorrupt ? undefined : parseProxmoxConfigFields(
    process.env.MICAHOST_PROXMOX_URL,
    process.env.MICAHOST_PROXMOX_TOKEN_ID,
    process.env.MICAHOST_PROXMOX_TOKEN_SECRET,
  );
  const primary = fromPanel ?? fromEnv;
  if (primary && !preferredNode) return primary;

  try {
    const db = database();
    const rows = db.query<{ id: string; name: string; default_node: string; endpoint: string; auth_token: string }, []>(
      "SELECT id, name, default_node, endpoint, auth_token FROM infra_nodes WHERE driver = 'proxmox' AND enabled = 1 ORDER BY updated_at DESC",
    ).all();
    const pref = (preferredNode ?? '').trim();
    if (pref) {
      // A VM is identified only by (node name, vmid); if two enabled
      // clusters claim the same node name the target is ambiguous and
      // acting on either could hit another customer's VM. Fail closed.
      const matches = rows.filter((row) => row.name === pref || row.default_node === pref);
      if (matches.length > 1) return undefined;
      if (matches.length === 1) {
        const row = matches[0];
        const tokenParts = parseCombinedToken(decryptInfraNodeToken(row.id, row.auth_token));
        const parsed = tokenParts
          ? parseProxmoxConfigFields(row.endpoint, tokenParts.tokenId, tokenParts.tokenSecret)
          : undefined;
        if (parsed) return parsed;
        return undefined;
      }
      // No infra node claims this name: only the explicitly configured
      // panel/env cluster may serve it — never an arbitrary other node.
      return primary;
    }
    if (!primary && !panelCorrupt) {
      for (const row of rows) {
        const tokenParts = parseCombinedToken(decryptInfraNodeToken(row.id, row.auth_token));
        if (!tokenParts) continue;
        const parsed = parseProxmoxConfigFields(row.endpoint, tokenParts.tokenId, tokenParts.tokenSecret);
        if (parsed) return parsed;
      }
    }
  } catch {
    /* Bỏ qua nếu SQLite chưa khởi tạo lúc build static */
  }
  return primary;
}

export function proxmoxConfigured(preferredNode?: string): boolean {
  return readConfig(preferredNode) !== undefined;
}

export function encodeProxmoxSshKeys(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return '';
  if (/^[^\s]+$/.test(trimmed) && /%[0-9a-f]{2}/i.test(trimmed)) return trimmed;
  return encodeURIComponent(trimmed);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function apiError(status: number): Error {
  if (status === 401) return new Error('Proxmox từ chối xác thực. Kiểm tra token API.');
  if (status === 403) return new Error('Token Proxmox chưa có đủ quyền cho thao tác này.');
  if (status === 404) return new Error('Không tìm thấy tài nguyên Proxmox được yêu cầu.');
  if (status >= 500) return new Error('Proxmox đang gặp lỗi. Thử lại sau.');
  return new Error(`Proxmox từ chối yêu cầu (HTTP ${status}).`);
}

async function request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, params?: URLSearchParams, preferredNode?: string): Promise<unknown> {
  const config = readConfig(preferredNode);
  if (!config) throw new Error('Proxmox chưa được cấu hình hoặc cấu hình không hợp lệ.');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const hasFormBody = method === 'POST' || method === 'PUT';
  try {
    const response = await fetch(new URL(`/api2/json/${path}`, config.origin), {
      method,
      headers: {
        Authorization: `PVEAPIToken=${config.tokenId}=${config.tokenSecret}`,
        ...(hasFormBody ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(hasFormBody ? { body: params ? params.toString() : '' } : {}),
      redirect: 'error',
      signal: controller.signal,
    });

    if (!response.ok) throw apiError(response.status);

    let payload: unknown;
    try {
      // Cap the body: a compromised/misdirected endpoint must not be
      // able to stream an unbounded JSON into panel memory.
      const cap = 5 * 1024 * 1024;
      const declared = Number(response.headers.get('content-length') ?? 0);
      if (declared > cap) throw new Error('too large');
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = response.body?.getReader();
      if (!reader) throw new Error('no body');
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > cap) {
          await reader.cancel().catch(() => {});
          throw new Error('too large');
        }
        chunks.push(value);
      }
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Error('Phản hồi Proxmox không hợp lệ.');
    }
    if (!isRecord(payload) || !('data' in payload)) throw new Error('Phản hồi Proxmox không hợp lệ.');
    return payload.data;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Proxmox ')) throw error;
    if (error instanceof Error && error.message === 'Phản hồi Proxmox không hợp lệ.') throw error;
    if (controller.signal.aborted) throw new Error('Kết nối Proxmox quá thời gian chờ.');
    throw new Error('Không thể kết nối Proxmox qua HTTPS.');
  } finally {
    clearTimeout(timer);
  }
}

export async function checkProxmoxConnection(): Promise<ProxmoxConnectionResult> {
  const checkedAt = new Date().toISOString();
  if (!proxmoxConfigured()) {
    return { ok: false, message: 'Proxmox chưa được cấu hình hoặc cấu hình không hợp lệ.', checkedAt };
  }

  try {
    const data = await request('GET', 'version');
    if (!isRecord(data) || typeof data.version !== 'string' || data.version.length > 64) {
      return { ok: false, message: 'Phản hồi phiên bản Proxmox không hợp lệ.', checkedAt };
    }
    return { ok: true, version: data.version, message: 'Kết nối Proxmox thành công.', checkedAt };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'Không thể kết nối Proxmox qua HTTPS.',
      checkedAt,
    };
  }
}

function validateNode(node: string): string {
  if (typeof node !== 'string' || !nodePattern.test(node)) throw new Error('Tên node Proxmox không hợp lệ.');
  return encodeURIComponent(node);
}

function validateVmid(vmid: number | string): string {
  const value = typeof vmid === 'number' && Number.isSafeInteger(vmid) ? String(vmid) : vmid;
  if (typeof value !== 'string' || !/^(?:[1-9]\d{2,8})$/.test(value)) throw new Error('VMID không hợp lệ.');
  return value;
}

function validateSafeId(value: string, label: string): string {
  if (typeof value !== 'string' || !safeIdPattern.test(value)) throw new Error(`${label} không hợp lệ.`);
  return value;
}

function validateSnapName(snapname: string): string {
  const trimmed = snapname.trim();
  if (!snapNamePattern.test(trimmed) || trimmed.toLowerCase() === 'current') {
    throw new Error('Tên snapshot chỉ gồm chữ, số, dấu gạch ngang/dưới (2-40 ký tự, bắt đầu bằng chữ).');
  }
  return trimmed;
}

function assertUpid(data: unknown): string {
  if (typeof data !== 'string' || data.length > 512 || !/^UPID:[A-Za-z0-9_.:@%!-]+$/.test(data)) {
    throw new Error('Proxmox không trả về mã task hợp lệ.');
  }
  return data;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

async function regenerateCloudInit(safeNode: string, safeVmid: string, preferredNode?: string): Promise<void> {
  try {
    await request('PUT', `nodes/${safeNode}/qemu/${safeVmid}/cloudinit`, undefined, preferredNode);
  } catch {
    /* Template không dùng cloudinit ISO riêng hoặc tự regenerate khi start VM. */
  }
}

export async function getProxmoxVmStatus(node: string, vmid: number | string): Promise<ProxmoxVmStatus> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const data = await request('GET', `nodes/${safeNode}/qemu/${safeVmid}/status/current`, undefined, node);
  if (!isRecord(data) || typeof data.status !== 'string' || data.status.length > 32) {
    throw new Error('Phản hồi trạng thái VM Proxmox không hợp lệ.');
  }

  return {
    status: data.status,
    cpu: readNumber(data.cpu),
    mem: readNumber(data.mem),
    maxmem: readNumber(data.maxmem),
    disk: readNumber(data.disk),
    maxdisk: readNumber(data.maxdisk),
    uptime: readNumber(data.uptime),
    netin: readNumber(data.netin),
    netout: readNumber(data.netout),
  };
}

export async function runProxmoxPowerAction(
  node: string,
  vmid: number | string,
  action: ProxmoxPowerAction,
): Promise<ProxmoxPowerTask> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  if (!powerActions.includes(action)) throw new Error('Thao tác nguồn VM không hợp lệ.');

  // M7: power and backup-restore share a per-VM lock so a start cannot
  // slip between restore's stopped-check and its submit.
  return withProxmoxCreateLock(`vm:${node}:${safeVmid}`, async () => {
    const data = await request('POST', `nodes/${safeNode}/qemu/${safeVmid}/status/${action}`, undefined, node);
    return { taskId: assertUpid(data) };
  });
}

export async function getProxmoxVmConfig(node: string, vmid: number | string): Promise<ProxmoxVmConfig> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const data = await request('GET', `nodes/${safeNode}/qemu/${safeVmid}/config`, undefined, node);
  if (!isRecord(data)) throw new Error('Phản hồi cấu hình VM Proxmox không hợp lệ.');
  return {
    cores: readNumber(data.cores),
    sockets: readNumber(data.sockets),
    memory: readNumber(data.memory),
    boot: typeof data.boot === 'string' ? data.boot : undefined,
    onboot: data.onboot === 1 || data.onboot === '1' || data.onboot === true,
    ostype: typeof data.ostype === 'string' ? data.ostype : undefined,
    ciuser: typeof data.ciuser === 'string' ? data.ciuser : undefined,
    ipconfig0: typeof data.ipconfig0 === 'string' ? data.ipconfig0 : undefined,
    net0: typeof data.net0 === 'string' ? data.net0 : undefined,
  };
}

export async function updateProxmoxVmBootSettings(
  node: string,
  vmid: number | string,
  options: boolean | { onboot?: boolean; boot?: string; sshKeys?: string },
): Promise<void> {
  const opts = typeof options === 'boolean' ? { onboot: options } : options;
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const params = new URLSearchParams();
  if (typeof opts.onboot === 'boolean') params.set('onboot', opts.onboot ? '1' : '0');
  if (typeof opts.boot === 'string') {
    const cleanBoot = opts.boot.trim();
    if (!cleanBoot || cleanBoot.length > 120 || !/^[a-z0-9=;,-]+$/i.test(cleanBoot)) {
      throw new Error('Thứ tự khởi động không hợp lệ.');
    }
    params.set('boot', cleanBoot);
  }
  const hasSshKeys = typeof opts.sshKeys === 'string' && Boolean(opts.sshKeys.trim());
  if (hasSshKeys && opts.sshKeys) {
    params.set('sshkeys', encodeProxmoxSshKeys(opts.sshKeys));
  }
  if ([...params.keys()].length === 0) return;
  await request('PUT', `nodes/${safeNode}/qemu/${safeVmid}/config`, params, node);
  if (hasSshKeys) {
    await regenerateCloudInit(safeNode, safeVmid, node);
  }
}

export async function getProxmoxVmRrdData(
  node: string,
  vmid: number | string,
  timeframe: ProxmoxRrdTimeframe = 'hour',
): Promise<ProxmoxRrdPoint[]> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const safeTimeframe: ProxmoxRrdTimeframe = timeframe === 'day' || timeframe === 'week' ? timeframe : 'hour';
  const data = await request('GET', `nodes/${safeNode}/qemu/${safeVmid}/rrddata?timeframe=${safeTimeframe}`, undefined, node);
  if (!Array.isArray(data)) return [];
  return data
    .filter(isRecord)
    .map((item) => ({
      time: readNumber(item.time) ?? 0,
      cpu: readNumber(item.cpu),
      mem: readNumber(item.mem),
      maxmem: readNumber(item.maxmem),
      netin: readNumber(item.netin),
      netout: readNumber(item.netout),
      diskread: readNumber(item.diskread),
      diskwrite: readNumber(item.diskwrite),
    }))
    .filter((item) => item.time > 0)
    .slice(-36);
}


/* ------------------------------------------------------------------ */
/* Snapshot/backup quotas                                              */
/*                                                                     */
/* Panel snapshot/backup creation was unbounded: a customer could fill */
/* node/backup storage and DoS every tenant. Creation now enforces a   */
/* per-VM count cap (the plan's ptero_backups quota when set, else a   */
/* default), a creation cooldown, and — for scheduled jobs — retention */
/* pruning of the oldest auto snapshot/backup. An in-process lock      */
/* serializes check+create per VM so concurrent calls cannot both      */
/* pass the count check.                                               */
/* ------------------------------------------------------------------ */

export interface ProxmoxCreateOptions {
  /** Scheduled retention: delete the oldest auto snapshot/backup when at
   *  cap instead of refusing creation. */
  pruneOldest?: boolean;
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const value = Math.trunc(Number(process.env[name]));
  return Number.isFinite(value) && value >= min ? Math.min(max, value) : fallback;
}

export function proxmoxSnapshotCap(): number {
  return envInt('MICAHOST_PROXMOX_MAX_SNAPSHOTS', 5, 1, 100);
}

export function proxmoxBackupCap(): number {
  return envInt('MICAHOST_PROXMOX_MAX_BACKUPS', 5, 1, 100);
}

function planBackupQuota(node: string, vmid: string): number | null {
  try {
    const row = database().query<{ ptero_backups: number }, [string, number]>(`
      SELECT o.ptero_backups FROM services s JOIN orders o ON o.id = s.order_id
      WHERE LOWER(s.proxmox_node) = LOWER(?) AND s.proxmox_vmid = ? AND s.status <> 'terminated'
      ORDER BY s.created_at DESC LIMIT 1
    `).get(node, Number(vmid));
    return row && row.ptero_backups > 0 ? Math.min(100, row.ptero_backups) : null;
  } catch {
    return null;
  }
}

const lastProxmoxCreateAt = new Map<string, number>();
const proxmoxCreateLocks = new Map<string, Promise<unknown>>();

function withProxmoxCreateLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = proxmoxCreateLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tracked = run.catch(() => {});
  proxmoxCreateLocks.set(key, tracked);
  // L6: settled locks are dropped instead of keeping a key per VM forever.
  void tracked.finally(() => {
    if (proxmoxCreateLocks.get(key) === tracked) proxmoxCreateLocks.delete(key);
  });
  return run;
}

function noteProxmoxCreate(key: string): void {
  lastProxmoxCreateAt.set(key, Date.now());
  // L6: cooldown entries older than the maximum cooldown are pruned.
  if (lastProxmoxCreateAt.size > 1000) {
    const cutoff = Date.now() - 86_400_000;
    for (const [k, at] of lastProxmoxCreateAt) {
      if (at < cutoff) lastProxmoxCreateAt.delete(k);
    }
  }
}

function assertCreateCooldown(key: string, cooldownMs: number, label: string): void {
  const last = lastProxmoxCreateAt.get(key) ?? 0;
  const waitMs = last + cooldownMs - Date.now();
  if (waitMs > 0) {
    throw new Error(
      `Vui lòng chờ ${Math.ceil(waitMs / 1000)} giây nữa trước khi tạo ${label} tiếp theo.`,
    );
  }
}

export async function listProxmoxSnapshots(node: string, vmid: number | string): Promise<ProxmoxSnapshot[]> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const data = await request('GET', `nodes/${safeNode}/qemu/${safeVmid}/snapshot`, undefined, node);
  if (!Array.isArray(data)) return [];
  return data
    .filter(isRecord)
    .filter((item) => typeof item.name === 'string' && item.name !== 'current')
    .map((item) => ({
      name: String(item.name),
      description: typeof item.description === 'string' ? item.description : '',
      snaptime: readNumber(item.snaptime),
      vmstate: item.vmstate === 1 || item.vmstate === true,
      parent: typeof item.parent === 'string' ? item.parent : undefined,
    }))
    .sort((a, b) => (b.snaptime ?? 0) - (a.snaptime ?? 0));
}

export async function createProxmoxSnapshot(
  node: string,
  vmid: number | string,
  snapname: string,
  description = '',
  options: ProxmoxCreateOptions = {},
): Promise<ProxmoxPowerTask> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const safeName = validateSnapName(snapname);
  const cleanDesc = description.trim().slice(0, 200);
  const key = `snapshot:${node}:${safeVmid}`;
  return withProxmoxCreateLock(key, async () => {
    assertCreateCooldown(
      key,
      envInt('MICAHOST_PROXMOX_SNAPSHOT_COOLDOWN_MS', 5 * 60_000, 0, 86_400_000),
      'snapshot',
    );
    const cap = planBackupQuota(node, safeVmid) ?? proxmoxSnapshotCap();
    const existing = await listProxmoxSnapshots(node, safeVmid);
    if (existing.some((snap) => snap.name === safeName)) {
      throw new Error(`Snapshot ${safeName} đã tồn tại.`);
    }
    if (existing.length >= cap) {
      // Retention pruning only ever removes scheduled (auto_*) snapshots,
      // never a customer's manual snapshot.
      const prunable = options.pruneOldest
        ? existing.filter((snap) => snap.name.startsWith('auto_'))
            .sort((a, b) => (a.snaptime ?? 0) - (b.snaptime ?? 0))[0]
        : undefined;
      if (!prunable) {
        throw new Error(
          `Đã đạt giới hạn ${cap} snapshot cho VPS này. Hãy xóa snapshot cũ trước khi tạo mới.`,
        );
      }
      await deleteProxmoxSnapshot(node, safeVmid, prunable.name);
    }
    const params = new URLSearchParams({ snapname: safeName });
    if (cleanDesc) params.set('description', cleanDesc);
    const data = await request('POST', `nodes/${safeNode}/qemu/${safeVmid}/snapshot`, params, node);
    noteProxmoxCreate(key);
    return { taskId: assertUpid(data) };
  });
}

export async function rollbackProxmoxSnapshot(
  node: string,
  vmid: number | string,
  snapname: string,
): Promise<ProxmoxPowerTask> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const safeName = validateSnapName(snapname);
  const data = await request('POST', `nodes/${safeNode}/qemu/${safeVmid}/snapshot/${encodeURIComponent(safeName)}/rollback`, undefined, node);
  return { taskId: assertUpid(data) };
}

export async function deleteProxmoxSnapshot(
  node: string,
  vmid: number | string,
  snapname: string,
): Promise<ProxmoxPowerTask> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const safeName = validateSnapName(snapname);
  const data = await request('DELETE', `nodes/${safeNode}/qemu/${safeVmid}/snapshot/${encodeURIComponent(safeName)}`, undefined, node);
  return { taskId: assertUpid(data) };
}

export async function listProxmoxNodeStorages(node: string): Promise<ProxmoxStorage[]> {
  const safeNode = validateNode(node);
  const data = await request('GET', `nodes/${safeNode}/storage`, undefined, node);
  if (!Array.isArray(data)) return [];
  return data
    .filter(isRecord)
    .filter((item) => typeof item.storage === 'string')
    .map((item) => ({
      storage: String(item.storage),
      type: typeof item.type === 'string' ? item.type : 'unknown',
      content: typeof item.content === 'string' ? item.content.split(',').map((s) => s.trim()).filter(Boolean) : [],
      active: item.active === 1 || item.active === true || item.enabled === 1,
      total: readNumber(item.total),
      used: readNumber(item.used),
      avail: readNumber(item.avail),
    }));
}

export async function listProxmoxBackups(node: string, vmid: number | string): Promise<ProxmoxBackup[]> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const storages = await listProxmoxNodeStorages(node);
  const backupStorages = storages.filter((s) => s.active && s.content.includes('backup'));
  const results: ProxmoxBackup[] = [];

  for (const store of backupStorages) {
    const safeStorage = validateSafeId(store.storage, 'Storage');
    try {
      const data = await request('GET', `nodes/${safeNode}/storage/${encodeURIComponent(safeStorage)}/content?content=backup&vmid=${safeVmid}`, undefined, node);
      if (!Array.isArray(data)) continue;
      for (const item of data) {
        if (!isRecord(item) || typeof item.volid !== 'string') continue;
        results.push({
          volid: item.volid,
          storage: safeStorage,
          size: readNumber(item.size),
          ctime: readNumber(item.ctime),
          format: typeof item.format === 'string' ? item.format : undefined,
          notes: typeof item.notes === 'string' ? item.notes : undefined,
        });
      }
    } catch {
      /* Một storage có thể tạm thời offline, vẫn đọc tiếp các storage khác. */
    }
  }

  return results.sort((a, b) => (b.ctime ?? 0) - (a.ctime ?? 0));
}

/** Scheduled backups carry a marker in their notes (scheduler writes
 *  `micahost-auto-<service>`; the legacy form was `micahost-<8 hex>`).
 *  M7: retention pruning may only ever delete marked backups, never a
 *  customer's manual backup. NOTE for the parallel scheduled-backup
 *  work: keep this marker when creating scheduled game-file backups. */
export function isScheduledProxmoxBackup(notes: string | undefined): boolean {
  const clean = (notes ?? '').trim();
  return clean.startsWith('micahost-auto-') || /^micahost-[0-9a-f]{8}$/.test(clean);
}

export function selectPrunableScheduledBackup(
  backups: ProxmoxBackup[],
  cap: number,
): ProxmoxBackup | undefined {
  if (backups.length < cap) return undefined;
  return backups
    .filter((backup) => isScheduledProxmoxBackup(backup.notes))
    .sort((a, b) => (a.ctime ?? 0) - (b.ctime ?? 0))[0];
}

export async function createProxmoxBackup(
  node: string,
  vmid: number | string,
  storage?: string,
  notes?: string,
  options: ProxmoxCreateOptions = {},
): Promise<ProxmoxPowerTask> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const safeStorage = storage?.trim() ? validateSafeId(storage.trim(), 'Storage') : undefined;
  const key = `backup:${node}:${safeVmid}`;
  return withProxmoxCreateLock(key, async () => {
    assertCreateCooldown(
      key,
      envInt('MICAHOST_PROXMOX_BACKUP_COOLDOWN_MS', 15 * 60_000, 0, 86_400_000),
      'bản sao lưu',
    );
    if (safeStorage) {
      // Only backup-capable, active storages may be targeted; a customer
      // must not aim vzdump at arbitrary node storage.
      const storages = await listProxmoxNodeStorages(node);
      const allowed = storages.some(
        (store) => store.storage === safeStorage && store.active && store.content.includes('backup'),
      );
      if (!allowed) throw new Error('Storage sao lưu không hợp lệ hoặc không hỗ trợ backup.');
    }
    const cap = planBackupQuota(node, safeVmid) ?? proxmoxBackupCap();
    const existing = await listProxmoxBackups(node, safeVmid);
    if (existing.length >= cap) {
      // M7: scheduled retention prunes only the oldest SCHEDULED backup
      // (mirrors snapshot auto_* pruning). The old native
      // `prune-backups keep-last=<cap>` deleted manual backups too.
      const prunable = options.pruneOldest
        ? selectPrunableScheduledBackup(existing, cap)
        : undefined;
      if (!prunable) {
        throw new Error(
          `Đã đạt giới hạn ${cap} bản sao lưu cho VPS này. Hãy xóa bản sao lưu cũ trước khi tạo mới.`,
        );
      }
      await deleteProxmoxBackup(node, safeVmid, prunable.storage, prunable.volid);
    }
    const params = new URLSearchParams({
      vmid: safeVmid,
      mode: 'snapshot',
      compress: 'zstd',
    });
    if (safeStorage) params.set('storage', safeStorage);
    if (notes?.trim()) params.set('notes-template', notes.trim().slice(0, 120));
    // Deliberately no native prune-backups: it prunes ALL backups for
    // the VM, including manual ones (M7).
    const data = await request('POST', `nodes/${safeNode}/vzdump`, params, node);
    noteProxmoxCreate(key);
    return { taskId: assertUpid(data) };
  });
}

export async function deleteProxmoxBackup(
  node: string,
  vmid: number | string,
  storage: string,
  volid: string,
): Promise<void> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const safeStorage = validateSafeId(storage, 'Storage');
  if (!volid || volid.length > 260 || /[\r\n\0]/.test(volid)) throw new Error('VolID backup không hợp lệ.');

  const backups = await listProxmoxBackups(safeNode, safeVmid);
  if (!backups.some((backup) => backup.storage === safeStorage && backup.volid === volid)) {
    throw new Error('Không tìm thấy bản sao lưu của VPS này.');
  }

  await request('DELETE', `nodes/${safeNode}/storage/${encodeURIComponent(safeStorage)}/content/${encodeURIComponent(volid)}`, undefined, node);
}

export async function restoreProxmoxBackup(
  node: string,
  vmid: number | string,
  volid: string,
): Promise<ProxmoxPowerTask> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  if (!volid || volid.length > 260 || /[\r\n\0]/.test(volid)) throw new Error('VolID backup không hợp lệ.');

  // M7: hold the per-VM lock across check + submit, and re-check the
  // stopped state immediately before submitting the force-restore.
  return withProxmoxCreateLock(`vm:${node}:${safeVmid}`, async () => {
    const backups = await listProxmoxBackups(node, vmid);
    if (!backups.some((backup) => backup.volid === volid)) {
      throw new Error('Không tìm thấy bản sao lưu của VPS này.');
    }
    const status = await getProxmoxVmStatus(node, vmid);
    if (status.status !== 'stopped') throw new Error('Tắt VPS trước khi khôi phục bản sao lưu.');

    const params = new URLSearchParams({ archive: volid, vmid: safeVmid, force: '1', start: '0' });
    const data = await request('POST', `nodes/${safeNode}/qemu`, params, node);
    return { taskId: assertUpid(data) };
  });
}

export async function listProxmoxTasks(node: string, vmid?: number | string, limit = 25): Promise<ProxmoxTask[]> {
  const safeNode = validateNode(node);
  const query = new URLSearchParams({ limit: String(clampLimit(limit, 25, 100)) });
  if (vmid !== undefined && String(vmid).trim() !== '') query.set('vmid', validateVmid(vmid));
  const data = await request('GET', `nodes/${safeNode}/tasks?${query}`, undefined, node);
  if (!Array.isArray(data)) return [];
  return data
    .filter(isRecord)
    .filter((item) => typeof item.upid === 'string')
    .map((item) => ({
      upid: String(item.upid),
      node: typeof item.node === 'string' ? item.node : node,
      type: typeof item.type === 'string' ? item.type : 'task',
      status: typeof item.status === 'string' ? item.status : 'running',
      user: typeof item.user === 'string' ? item.user : '',
      starttime: readNumber(item.starttime) ?? 0,
      endtime: readNumber(item.endtime),
      id: typeof item.id === 'string' ? item.id : undefined,
    }));
}

export async function listProxmoxNodes(preferredNode?: string): Promise<ProxmoxNode[]> {
  const data = await request('GET', 'nodes', undefined, preferredNode);
  if (!Array.isArray(data)) return [];
  return data
    .filter(isRecord)
    .filter((item) => typeof item.node === 'string')
    .map((item) => ({
      node: String(item.node),
      status: typeof item.status === 'string' ? item.status : 'unknown',
      cpu: readNumber(item.cpu),
      maxcpu: readNumber(item.maxcpu),
      mem: readNumber(item.mem),
      maxmem: readNumber(item.maxmem),
      uptime: readNumber(item.uptime),
    }));
}

export async function listProxmoxNodeTemplates(node: string): Promise<ProxmoxTemplate[]> {
  const safeNode = validateNode(node);
  const data = await request('GET', `nodes/${safeNode}/qemu`, undefined, node);
  if (!Array.isArray(data)) return [];
  return data
    .filter(isRecord)
    .filter((item) => (item.template === 1 || item.template === true) && typeof item.vmid === 'number')
    .map((item) => ({
      vmid: Number(item.vmid),
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : `VM ${item.vmid}`,
      maxmem: readNumber(item.maxmem),
      maxdisk: readNumber(item.maxdisk),
      cpus: readNumber(item.cpus),
    }))
    .sort((a, b) => a.vmid - b.vmid);
}

export async function listProxmoxNodeNetworks(node: string): Promise<ProxmoxNetworkBridge[]> {
  const safeNode = validateNode(node);
  const data = await request('GET', `nodes/${safeNode}/network?type=bridge`, undefined, node);
  if (!Array.isArray(data)) return [];
  return data
    .filter(isRecord)
    .filter((item) => typeof item.iface === 'string')
    .map((item) => ({
      iface: String(item.iface),
      type: typeof item.type === 'string' ? item.type : 'bridge',
      active: item.active === 1 || item.active === true,
      cidr: typeof item.cidr === 'string' ? item.cidr : undefined,
      comments: typeof item.comments === 'string' ? item.comments : undefined,
    }));
}

export async function getNextProxmoxVmid(preferredNode?: string): Promise<number | undefined> {
  const data = await request('GET', 'cluster/nextid', undefined, preferredNode);
  const num = typeof data === 'number' ? data : typeof data === 'string' ? Number(data) : NaN;
  return Number.isSafeInteger(num) && num >= 100 ? num : undefined;
}

function validateIpAndGateway(rawIpCidr?: string, rawGateway?: string): { ipCidr?: string; gateway?: string } {
  const ipCidr = rawIpCidr?.trim() || undefined;
  const gateway = rawGateway?.trim() || undefined;
  let ipFamily: 0 | 4 | 6 = 0;
  if (ipCidr && ipCidr.toLowerCase() !== 'dhcp') {
    const slashIdx = ipCidr.lastIndexOf('/');
    if (slashIdx <= 0) throw new Error('IP CIDR không hợp lệ (ví dụ: 10.0.0.20/24).');
    const address = ipCidr.slice(0, slashIdx);
    const prefix = ipCidr.slice(slashIdx + 1);
    const family = isIP(address);
    const mask = Number(prefix);
    const maxMask = family === 6 ? 128 : 32;
    if ((family !== 4 && family !== 6) || !/^\d{1,3}$/.test(prefix) || !Number.isInteger(mask) || mask < 0 || mask > maxMask) {
      throw new Error('IP CIDR không hợp lệ (ví dụ: 10.0.0.20/24).');
    }
    ipFamily = family;
  }
  if (gateway) {
    const gwFamily = isIP(gateway);
    if (!ipCidr || ipCidr.toLowerCase() === 'dhcp' || (gwFamily !== 4 && gwFamily !== 6) || (ipFamily !== 0 && gwFamily !== ipFamily)) {
      throw new Error('Gateway không hợp lệ hoặc không khớp phiên bản IP tĩnh.');
    }
  }
  return { ipCidr, gateway };
}

function normalizeNameservers(raw?: string): string | undefined {
  if (!raw?.trim()) return undefined;
  const nsList = raw.trim().split(/[\s,;]+/).filter(Boolean);
  if (nsList.length > 4 || nsList.some((ip) => isIP(ip) === 0)) {
    throw new Error('DNS Nameserver phải gồm tối đa 4 địa chỉ IP hợp lệ.');
  }
  return nsList.join(' ');
}

function buildIpConfig0(ipCidr: string, gateway?: string): string {
  if (ipCidr.toLowerCase() === 'dhcp') return 'ip=dhcp';
  const addr = ipCidr.slice(0, ipCidr.lastIndexOf('/'));
  const isV6 = isIP(addr) === 6;
  let ipconfig = isV6 ? `ip6=${ipCidr}` : `ip=${ipCidr}`;
  if (gateway) ipconfig += isV6 ? `,gw6=${gateway}` : `,gw=${gateway}`;
  return ipconfig;
}

function buildNet0Value(
  existingNet0: string,
  options: { bridge?: string; vlanTag?: number | null; rateLimitMb?: number | null },
): string | undefined {
  const netModelMatch = /^(virtio|e1000|rtl8139|vmxnet3)(?:=[0-9a-f:]{17})?/i.exec(existingNet0.trim());
  const netModel = netModelMatch ? netModelMatch[0] : 'virtio';
  const existingBridgeMatch = /(?:^|,)bridge=([A-Za-z0-9._-]+)/.exec(existingNet0);
  const existingTagMatch = /(?:^|,)tag=(\d+)/.exec(existingNet0);
  const existingRateMatch = /(?:^|,)rate=(\d+(?:\.\d+)?)/.exec(existingNet0);

  const targetBridge = options.bridge || (existingBridgeMatch ? existingBridgeMatch[1] : undefined);
  const effectiveTag = options.vlanTag === null ? undefined : options.vlanTag ?? (existingTagMatch ? Number(existingTagMatch[1]) : undefined);
  const effectiveRate = options.rateLimitMb === null ? undefined : options.rateLimitMb ?? (existingRateMatch ? Number(existingRateMatch[1]) : undefined);

  if (!targetBridge && !effectiveTag && !effectiveRate) return undefined;
  const parts = [netModel];
  if (targetBridge) parts.push(`bridge=${targetBridge}`);
  parts.push('firewall=1');
  if (effectiveTag) parts.push(`tag=${effectiveTag}`);
  if (effectiveRate) parts.push(`rate=${effectiveRate}`);
  return parts.join(',');
}

async function resizeProxmoxBootDisk(
  safeNode: string,
  safeVmid: string,
  preferredNode: string,
  rawCfg: Record<string, unknown>,
  diskGb: number,
): Promise<void> {
  const diskKeys = ['scsi0', 'virtio0', 'sata0', 'nvme0', 'ide0'] as const;
  const primaryDisk = diskKeys.find((key) => typeof rawCfg[key] === 'string') ?? 'scsi0';
  const rawDiskSpec = typeof rawCfg[primaryDisk] === 'string' ? rawCfg[primaryDisk] : '';
  const sizeMatch = /size=(\d+)([GT])/i.exec(rawDiskSpec);
  const currentGb = sizeMatch
    ? Number(sizeMatch[1]) * (sizeMatch[2].toUpperCase() === 'T' ? 1024 : 1)
    : undefined;
  if (!currentGb || diskGb > currentGb) {
    try {
      await request(
        'PUT',
        `nodes/${safeNode}/qemu/${safeVmid}/resize`,
        new URLSearchParams({ disk: primaryDisk, size: `${diskGb}G` }),
        preferredNode,
      );
    } catch {
      /* Storage nguồn không hỗ trợ mở rộng hoặc đã đủ dung lượng. */
    }
  }
}

export function validateProxmoxProvisionInput(input: ProvisionProxmoxVmInput): ProvisionProxmoxVmInput {
  const node = input.node.trim();
  validateNode(node);
  const templateVmid = Number(validateVmid(input.templateVmid));
  const newVmid = Number(validateVmid(input.newVmid));
  if (templateVmid === newVmid) throw new Error('VMID mới phải khác VMID của template.');

  const hostname = input.hostname.trim().toLowerCase();
  if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(hostname)) {
    throw new Error('Hostname Cloud-Init không hợp lệ.');
  }
  const storage = input.storage?.trim() || undefined;
  const bridge = input.bridge?.trim() || undefined;
  if (storage) validateSafeId(storage, 'Storage');
  if (bridge) validateSafeId(bridge, 'Bridge');
  if (input.cores !== undefined && (!Number.isInteger(input.cores) || input.cores < 1 || input.cores > 128)) {
    throw new Error('Số lõi CPU cần nằm trong khoảng 1–128.');
  }
  if (input.memoryMb !== undefined && (!Number.isInteger(input.memoryMb) || input.memoryMb < 256 || input.memoryMb > 524288)) {
    throw new Error('RAM cần nằm trong khoảng 256–524288 MB.');
  }
  let diskGb: number | undefined;
  if (input.diskGb !== undefined && Number(input.diskGb) > 0) {
    const parsedDisk = Math.trunc(Number(input.diskGb));
    if (!Number.isInteger(parsedDisk) || parsedDisk < 10 || parsedDisk > 65536) {
      throw new Error('Dung lượng ổ đĩa cần nằm trong khoảng 10–65536 GB.');
    }
    diskGb = parsedDisk;
  }

  const { ipCidr, gateway } = validateIpAndGateway(input.ipCidr, input.gateway);
  const nameserver = normalizeNameservers(input.nameserver);

  const searchdomain = input.searchdomain?.trim().toLowerCase() || undefined;
  if (searchdomain && !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(searchdomain)) {
    throw new Error('Search domain Cloud-Init không hợp lệ.');
  }

  const rawCiPassword = input.ciPassword ?? '';
  if (rawCiPassword && (/[\r\n\0]/.test(rawCiPassword) || rawCiPassword.length > 128)) {
    throw new Error('Mật khẩu Cloud-Init tối đa 128 ký tự và không chứa ký tự xuống dòng.');
  }
  const ciPassword = rawCiPassword || undefined;

  let vlanTag: number | undefined;
  if (input.vlanTag !== undefined && Number(input.vlanTag) > 0) {
    const parsedTag = Math.trunc(Number(input.vlanTag));
    if (!Number.isInteger(parsedTag) || parsedTag < 1 || parsedTag > 4094) {
      throw new Error('VLAN Tag cần nằm trong khoảng 1–4094.');
    }
    vlanTag = parsedTag;
  }

  let rateLimitMb: number | undefined;
  if (input.rateLimitMb !== undefined && Number(input.rateLimitMb) > 0) {
    const parsedRate = Number(input.rateLimitMb);
    if (!Number.isFinite(parsedRate) || parsedRate <= 0 || parsedRate > 10000) {
      throw new Error('Giới hạn băng thông phải nằm trong khoảng 1–10000 MB/s.');
    }
    rateLimitMb = Math.round(parsedRate * 100) / 100;
  }

  const sshUsername = input.sshUsername?.trim() || 'root';
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(sshUsername)) throw new Error('Tên user Cloud-Init không hợp lệ.');
  const sshPublicKey = input.sshPublicKey?.trim() || undefined;
  if (sshPublicKey && (sshPublicKey.length > 16384 || /[\u0000-\u001f]/.test(sshPublicKey))) {
    throw new Error('SSH public key không hợp lệ.');
  }

  return {
    ...input,
    node,
    templateVmid,
    newVmid,
    hostname,
    storage,
    bridge,
    cores: input.cores || undefined,
    memoryMb: input.memoryMb || undefined,
    diskGb,
    ipCidr,
    gateway,
    nameserver,
    searchdomain,
    sshUsername,
    sshPublicKey,
    ciPassword,
    vlanTag,
    rateLimitMb,
    startAfterCreate: Boolean(input.startAfterCreate),
  };
}

export async function startProxmoxVmClone(input: ProvisionProxmoxVmInput): Promise<ProxmoxPowerTask> {
  const safe = validateProxmoxProvisionInput(input);
  const cloneParams = new URLSearchParams({
    newid: String(safe.newVmid),
    name: safe.hostname.split('.')[0].slice(0, 63),
    full: '1',
  });
  if (safe.storage) cloneParams.set('storage', safe.storage);
  const data = await request('POST', `nodes/${validateNode(safe.node)}/qemu/${validateVmid(safe.templateVmid)}/clone`, cloneParams, safe.node);
  return { taskId: assertUpid(data) };
}

export async function configureProxmoxVmFromTemplate(input: ProvisionProxmoxVmInput): Promise<void> {
  const safe = validateProxmoxProvisionInput(input);
  const safeNode = validateNode(safe.node);
  const safeVmid = validateVmid(safe.newVmid);

  let rawCfg: Record<string, unknown> = {};
  try {
    const existing = await request('GET', `nodes/${safeNode}/qemu/${safeVmid}/config`, undefined, safe.node);
    if (isRecord(existing)) rawCfg = existing;
  } catch {
    /* Không đọc được config cũ vẫn áp dụng được các tham số cấu hình mới. */
  }

  const config = new URLSearchParams({
    onboot: '1',
    agent: '1,fstrim_cloned_disks=1',
    ipconfig0: 'ip=dhcp',
  });
  if (safe.cores) config.set('cores', String(safe.cores));
  if (safe.memoryMb) config.set('memory', String(safe.memoryMb));

  const nextNet0 = buildNet0Value(typeof rawCfg.net0 === 'string' ? rawCfg.net0 : '', {
    bridge: safe.bridge,
    vlanTag: safe.vlanTag,
    rateLimitMb: safe.rateLimitMb,
  });
  if (nextNet0) config.set('net0', nextNet0);

  if (safe.ipCidr) config.set('ipconfig0', buildIpConfig0(safe.ipCidr, safe.gateway));
  if (safe.sshUsername) config.set('ciuser', safe.sshUsername);
  if (safe.ciPassword) config.set('cipassword', safe.ciPassword);
  if (safe.nameserver) config.set('nameserver', safe.nameserver);
  if (safe.searchdomain) config.set('searchdomain', safe.searchdomain);
  if (safe.sshPublicKey) config.set('sshkeys', encodeProxmoxSshKeys(safe.sshPublicKey));

  await request('PUT', `nodes/${safeNode}/qemu/${safeVmid}/config`, config, safe.node);
  if (safe.diskGb) await resizeProxmoxBootDisk(safeNode, safeVmid, safe.node, rawCfg, safe.diskGb);
  await regenerateCloudInit(safeNode, safeVmid, safe.node);
}

export async function updateProxmoxVmResources(
  node: string,
  vmid: number | string,
  options: {
    cores?: number;
    memoryMb?: number;
    diskGb?: number;
    bridge?: string;
    vlanTag?: number | null;
    rateLimitMb?: number | null;
  },
): Promise<void> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const params = new URLSearchParams();

  if (options.cores !== undefined) {
    if (!Number.isInteger(options.cores) || options.cores < 1 || options.cores > 128) {
      throw new Error('Số lõi CPU cần nằm trong khoảng 1–128.');
    }
    params.set('cores', String(options.cores));
  }
  if (options.memoryMb !== undefined) {
    if (!Number.isInteger(options.memoryMb) || options.memoryMb < 256 || options.memoryMb > 524288) {
      throw new Error('RAM cần nằm trong khoảng 256–524288 MB.');
    }
    params.set('memory', String(options.memoryMb));
  }
  if (options.bridge?.trim()) validateSafeId(options.bridge.trim(), 'Bridge');
  if (options.vlanTag !== undefined && options.vlanTag !== null) {
    const tag = Math.trunc(Number(options.vlanTag));
    if (!Number.isInteger(tag) || tag < 1 || tag > 4094) {
      throw new Error('VLAN Tag cần nằm trong khoảng 1–4094.');
    }
  }
  if (options.rateLimitMb !== undefined && options.rateLimitMb !== null) {
    const rate = Number(options.rateLimitMb);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 10000) {
      throw new Error('Giới hạn băng thông phải nằm trong khoảng 1–10000 MB/s.');
    }
  }

  let diskGb: number | undefined;
  if (options.diskGb !== undefined && Number(options.diskGb) > 0) {
    const parsedDisk = Math.trunc(Number(options.diskGb));
    if (!Number.isInteger(parsedDisk) || parsedDisk < 10 || parsedDisk > 65536) {
      throw new Error('Dung lượng ổ đĩa cần nằm trong khoảng 10–65536 GB.');
    }
    diskGb = parsedDisk;
  }

  let rawCfg: Record<string, unknown> = {};
  const needsNetUpdate = options.bridge !== undefined || options.vlanTag !== undefined || options.rateLimitMb !== undefined;
  if (needsNetUpdate || diskGb) {
    try {
      const existing = await request('GET', `nodes/${safeNode}/qemu/${safeVmid}/config`, undefined, node);
      if (isRecord(existing)) rawCfg = existing;
    } catch {
      /* Vẫn có thể áp dụng cấu hình khi không đọc được bản cũ. */
    }
  }

  if (needsNetUpdate) {
    const nextNet0 = buildNet0Value(typeof rawCfg.net0 === 'string' ? rawCfg.net0 : '', {
      bridge: options.bridge?.trim() || undefined,
      vlanTag: options.vlanTag,
      rateLimitMb: options.rateLimitMb,
    });
    if (nextNet0) params.set('net0', nextNet0);
  }

  if ([...params.keys()].length > 0) {
    await request('PUT', `nodes/${safeNode}/qemu/${safeVmid}/config`, params, node);
  }
  if (diskGb) {
    await resizeProxmoxBootDisk(safeNode, safeVmid, node, rawCfg, diskGb);
  }
}

export async function updateProxmoxVmCloudInit(
  node: string,
  vmid: number | string,
  options: {
    ciuser?: string;
    cipassword?: string;
    sshPublicKey?: string;
    ipCidr?: string;
    gateway?: string;
    nameserver?: string;
    searchdomain?: string;
    hostname?: string;
  },
): Promise<void> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const params = new URLSearchParams();

  if (options.ciuser !== undefined && options.ciuser.trim()) {
    const user = options.ciuser.trim();
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error('Tên user Cloud-Init không hợp lệ.');
    params.set('ciuser', user);
  }
  if (options.cipassword !== undefined && options.cipassword !== '') {
    if (/[\r\n\0]/.test(options.cipassword) || options.cipassword.length > 128) {
      throw new Error('Mật khẩu Cloud-Init tối đa 128 ký tự và không chứa ký tự xuống dòng.');
    }
    params.set('cipassword', options.cipassword);
  }
  if (options.sshPublicKey !== undefined && options.sshPublicKey.trim()) {
    const key = options.sshPublicKey.trim();
    if (key.length > 16384 || /[\u0000-\u001f]/.test(key)) throw new Error('SSH public key không hợp lệ.');
    params.set('sshkeys', encodeProxmoxSshKeys(key));
  }
  if (options.ipCidr !== undefined && options.ipCidr.trim()) {
    const { ipCidr, gateway } = validateIpAndGateway(options.ipCidr, options.gateway);
    if (ipCidr) params.set('ipconfig0', buildIpConfig0(ipCidr, gateway));
  }
  if (options.nameserver !== undefined && options.nameserver.trim()) {
    const ns = normalizeNameservers(options.nameserver);
    if (ns) params.set('nameserver', ns);
  }
  if (options.searchdomain !== undefined && options.searchdomain.trim()) {
    const sd = options.searchdomain.trim().toLowerCase();
    if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(sd)) {
      throw new Error('Search domain Cloud-Init không hợp lệ.');
    }
    params.set('searchdomain', sd);
  }
  if (options.hostname !== undefined && options.hostname.trim()) {
    const hn = options.hostname.trim().toLowerCase();
    if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(hn)) {
      throw new Error('Hostname Cloud-Init không hợp lệ.');
    }
    params.set('name', hn.split('.')[0].slice(0, 63));
  }

  if ([...params.keys()].length === 0) return;
  await request('PUT', `nodes/${safeNode}/qemu/${safeVmid}/config`, params, node);
  await regenerateCloudInit(safeNode, safeVmid, node);
}

export async function getProxmoxVmAgentIp(node: string, vmid: number | string): Promise<string | undefined> {
  try {
    const data = await request(
      'GET',
      `nodes/${validateNode(node)}/qemu/${validateVmid(vmid)}/agent/network-get-interfaces`,
      undefined,
      node,
    );
    const list = isRecord(data) && Array.isArray(data.result) ? data.result : Array.isArray(data) ? data : [];
    const candidates: string[] = [];
    for (const iface of list) {
      if (!isRecord(iface) || !Array.isArray(iface['ip-addresses'])) continue;
      for (const addrObj of iface['ip-addresses']) {
        if (!isRecord(addrObj) || typeof addrObj['ip-address'] !== 'string') continue;
        const ip = addrObj['ip-address'].split('%')[0];
        const fam = isIP(ip);
        if (fam === 4 && !ip.startsWith('127.') && !ip.startsWith('169.254.')) {
          candidates.push(ip);
        } else if (fam === 6 && ip !== '::1' && !ip.toLowerCase().startsWith('fe80:')) {
          candidates.push(ip);
        }
      }
    }
    const isPrivateV4 = (ip: string) =>
      ip.startsWith('10.') ||
      ip.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
    const publicV4 = candidates.find((ip) => isIP(ip) === 4 && !isPrivateV4(ip));
    if (publicV4) return publicV4;
    const anyV4 = candidates.find((ip) => isIP(ip) === 4);
    return anyV4 ?? candidates[0];
  } catch {
    return undefined;
  }
}

/** Destroy a VM and its unreferenced disks. Callers must stop the VM
 *  first and only call this for VMs they own (rebuild cleanup). */
export async function deleteProxmoxVm(
  node: string,
  vmid: number | string,
): Promise<ProxmoxPowerTask> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const data = await request(
    'DELETE',
    `nodes/${safeNode}/qemu/${safeVmid}?purge=1&destroy-unreferenced-disks=1`,
    undefined,
    node,
  );
  return { taskId: assertUpid(data) };
}

export async function getProxmoxTaskStatus(node: string, upid: string): Promise<{ status: 'running' | 'stopped'; exitstatus?: string }> {
  const safeUpid = assertUpid(upid);
  const data = await request('GET', `nodes/${validateNode(node)}/tasks/${encodeURIComponent(safeUpid)}/status`, undefined, node);
  if (!isRecord(data) || (data.status !== 'running' && data.status !== 'stopped') || data.exitstatus !== undefined && typeof data.exitstatus !== 'string') {
    throw new Error('Phản hồi trạng thái task Proxmox không hợp lệ.');
  }
  return { status: data.status, exitstatus: data.exitstatus as string | undefined };
}

export interface ProxmoxVncProxyResult {
  port: string;
  ticket: string;
  upid?: string;
  user?: string;
}

export async function createProxmoxVncProxy(node: string, vmid: number | string): Promise<ProxmoxVncProxyResult> {
  const safeNode = validateNode(node);
  const safeVmid = validateVmid(vmid);
  const body = new URLSearchParams({ websocket: '1' });
  const data = await request('POST', `nodes/${safeNode}/qemu/${safeVmid}/vncproxy`, body, safeNode);
  if (!isRecord(data) || typeof data.ticket !== 'string' || (typeof data.port !== 'string' && typeof data.port !== 'number')) {
    throw new Error('Phản hồi VNC proxy từ Proxmox không hợp lệ.');
  }
  return {
    port: String(data.port),
    ticket: data.ticket,
    upid: typeof data.upid === 'string' ? data.upid : undefined,
    user: typeof data.user === 'string' ? data.user : undefined,
  };
}

export function getProxmoxVncUpstreamConfig(preferredNode?: string) {
  return readConfig(preferredNode);
}

const VNC_HMAC_KEY = 'internal_vnc_hmac_secret';

function getVncHmacSecret(): string {
  const envSecret = (process.env.MICAHOST_SESSION_SECRET ?? '').trim();
  if (envSecret.length >= 32) return envSecret;
  const db = database();
  const readStored = (): string => {
    const row = db.query<{ value: string }, [string]>('SELECT value FROM shop_settings WHERE key = ?').get(VNC_HMAC_KEY);
    if (!row?.value) return '';
    try {
      const parsed = JSON.parse(row.value) as Record<string, unknown>;
      const { value } = decryptSettingSecrets(VNC_HMAC_KEY, parsed, ['secret']);
      return typeof value.secret === 'string' ? value.secret : '';
    } catch {
      return row.value; // legacy plaintext row
    }
  };
  const existing = readStored();
  if (existing.length >= 32) return existing;
  // Missing or weak stored secret: overwrite (never return the weak
  // row), encrypted at rest like the other panel secrets. The upsert
  // keeps concurrent processes converging on one stored value.
  const generated = randomBytes(32).toString('hex');
  db.query('INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(
      VNC_HMAC_KEY,
      JSON.stringify(encryptSettingSecrets(VNC_HMAC_KEY, { secret: generated }, ['secret'])),
      Date.now(),
    );
  const stored = readStored();
  return stored.length >= 32 ? stored : generated;
}

export interface VncWsPayload {
  serviceId: string;
  accountId?: number;
  node: string;
  vmid: number;
  port: string;
  ticket: string;
  exp: number;
  jti: string;
}

/* Single-use registry (M11): DB-backed so web/API processes share it.
   Entries expire with the token; pruned opportunistically. */
const vncUsesReadyFor = new WeakSet<object>();
export function ensureVncTokenUses(db: ReturnType<typeof database>): void {
  if (vncUsesReadyFor.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS vnc_token_uses (
    jti TEXT PRIMARY KEY,
    exp INTEGER NOT NULL
  )`);
  vncUsesReadyFor.add(db);
}

function vncTokenKey(): Buffer {
  return createHash('sha256').update(getVncHmacSecret()).digest();
}

/** Mint a VNC bridge token. The payload (which contains the Proxmox VNC
 *  ticket) is AES-256-GCM encrypted, not just signed base64, so holding
 *  the token does not reveal the ticket for direct Proxmox use. Short
 *  TTL (30s) + single-use jti + account binding limit replay value. */
export function createVncWsToken(
  payload: Omit<VncWsPayload, 'exp' | 'jti'>,
  ttlMs = 30_000,
): string {
  const ttl = Math.min(Number.isFinite(ttlMs) ? ttlMs : 30_000, 60_000);
  const full: VncWsPayload = { ...payload, exp: Date.now() + ttl, jti: randomUUID() };
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', vncTokenKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(full), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    'v2',
    iv.toString('base64url'),
    ciphertext.toString('base64url'),
    tag.toString('base64url'),
  ].join('.');
}

export function verifyVncWsToken(
  token: string,
  options: { consume?: boolean; accountId?: number } = {},
): VncWsPayload | null {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v2') return null;
  const [, ivB64, ciphertextB64, tagB64] = parts;
  if (!ivB64 || !ciphertextB64 || !tagB64) return null;
  let parsed: VncWsPayload;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      vncTokenKey(),
      Buffer.from(ivB64, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(ciphertextB64, 'base64url')),
      decipher.final(),
    ]);
    parsed = JSON.parse(plain.toString('utf8')) as VncWsPayload;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null;
  if (!parsed.node || !parsed.vmid || !parsed.port || !parsed.ticket || !parsed.jti) return null;
  if (options.accountId !== undefined && parsed.accountId !== options.accountId) return null;
  const now = Date.now();
  const db = database();
  ensureVncTokenUses(db);
  db.query('DELETE FROM vnc_token_uses WHERE exp < ?').run(now);
  if (options.consume === false) {
    const used = db.query<{ jti: string }, [string]>(
      'SELECT jti FROM vnc_token_uses WHERE jti = ?',
    ).get(parsed.jti);
    return used ? null : parsed;
  }
  const claimed = db.query(
    'INSERT OR IGNORE INTO vnc_token_uses (jti, exp) VALUES (?, ?)',
  ).run(parsed.jti, parsed.exp);
  if (claimed.changes !== 1) return null;
  return parsed;
}

