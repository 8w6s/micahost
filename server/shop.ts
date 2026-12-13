import { Buffer } from 'node:buffer';
import { statSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { BANKS } from 'vietqr';
import { database, getAccountBanStatus, purgeExpiredAuthTokens, setAccountBanStatus } from './accounts';
export { getAccountBanStatus, setAccountBanStatus };
import { emailCustomer } from './notifications';
import { isCryptoPaymentReady, isPaypalPaymentReady, isSepayPaymentReady } from './payment-readiness';
import {
  configureProxmoxVmFromTemplate,
  createProxmoxBackup,
  createProxmoxSnapshot,
  getNextProxmoxVmid,
  getProxmoxTaskStatus,
  getProxmoxVmAgentIp,
  proxmoxConfigured,
  runProxmoxPowerAction,
  startProxmoxVmClone,
  updateProxmoxVmBootSettings,
  updateProxmoxVmCloudInit,
  updateProxmoxVmResources,
  validateProxmoxProvisionInput,
  type ProxmoxPowerAction,
  type ProxmoxPowerTask,
  type ProvisionProxmoxVmInput,
} from './proxmox';
import { createPterodactylServer, findFreePterodactylAllocation, pterodactylProvisioningConfigured } from './pterodactyl';
import { provisionDockerContainer } from './docker';
import {
  CURATED_OVH_VPS_CATALOG,
  OVH_ENDPOINTS,
  OVH_SUBSIDIARIES,
  calculateOvhRetailPriceVnd,
  checkOvhCloudConnection,
  fetchOvhPublicVpsCatalog,
  findCuratedOvhPlan,
  getOvhCloudSettings,
  saveOvhCloudSettings,
  type OvhCatalogPlan,
  type OvhCloudSettings,
  type OvhConnectionResult,
  type OvhEndpointKey,
  type OvhSourceCurrency,
  type OvhSubsidiary,
} from './ovhcloud';
export {
  CURATED_OVH_VPS_CATALOG,
  OVH_ENDPOINTS,
  OVH_SUBSIDIARIES,
  calculateOvhRetailPriceVnd,
  checkOvhCloudConnection,
  fetchOvhPublicVpsCatalog,
  getOvhCloudSettings,
  saveOvhCloudSettings,
  type OvhCatalogPlan,
  type OvhCloudSettings,
  type OvhConnectionResult,
  type OvhEndpointKey,
  type OvhSourceCurrency,
  type OvhSubsidiary,
};
import { plans } from '../src/data/plans';

const demoProductId = 'micahost-demo-vps';
const walletTopupProductId = '__wallet_topup__';
const retiredDemoLocation = 'DEMO · Local';
const isLegacyDemoProduct = (id: string, name: string) => id === demoProductId || /^DEMO\s/i.test(name);

export interface ProductProvisionConfig {
  nestId?: number;
  eggId?: number;
  nodeId?: number;
  image?: string;
  startup?: string;
  pveNode?: string;
  templateVmid?: number;
  storage?: string;
  bridge?: string;
  os?: string;
  infraNodeId?: string;
  infraNode?: string;
  dockerImage?: string;
  port?: number;
  env?: string;
  ovhPlanCode?: string;
  ovhSourcePrice?: number;
  ovhCurrency?: string;
  ovhMarkupOverride?: number;
  ovhAutoSync?: boolean;
  ovhLastSyncAt?: number;
}

export interface CatalogProduct {
  id: string;
  kind: 'hosting' | 'vps';
  panel_type: 'web' | 'game' | 'vps';
  name: string;
  cpu: string;
  ram: string;
  disk: string;
  use_case: string;
  monthly_price: number | null;
  locations: string[];
  ptero_databases: number;
  ptero_allocations: number;
  ptero_backups: number;
  enabled: number;
  is_template: number;
  provision_config: ProductProvisionConfig | null;
  location_stock?: Record<string, number>;
  location_remaining?: Record<string, number | null>;
  setup_fee?: number;
  is_preorder?: number;
  preorder_days?: number;
  cpu_group?: string;
  network_spec?: string;
  ram_type?: string;
  storage_spec?: string;
}
type CatalogRow = Omit<CatalogProduct, 'locations' | 'provision_config' | 'location_stock' | 'location_remaining'> & { locations: string; provision_config?: string | null; location_stock?: string | null };

export interface ShopOrder {
  id: string;
  account_id: number;
  product_id: string;
  product_name: string;
  kind: 'hosting' | 'vps';
  panel_type: 'web' | 'game' | 'vps' | 'wallet';
  location: string;
  cpu: string;
  ram: string;
  disk: string;
  term_months: number;
  monthly_price: number;
  setup_fee?: number;
  amount: number;
  status: string;
  created_at: number;
  billing_anchor_at: number | null;
  ssh_public_key?: string | null;
  selected_os?: string | null;
  coupon_code?: string | null;
  discount_amount?: number;
  ptero_databases: number;
  ptero_allocations: number;
  ptero_backups: number;
  service_status?: string | null;
  email?: string;
  is_demo?: number;
}

export interface InvoiceRow {
  id: string;
  order_id: string;
  account_id: number;
  number: string;
  amount: number;
  status: 'unpaid' | 'paid' | 'cancelled';
  invoice_type?: 'service' | 'topup' | 'upgrade';
  upgrade_target_product_id?: string | null;
  upgrade_target_product_name?: string | null;
  refunded_at?: number | null;
  refund_note?: string | null;
  due_at: number;
  paid_at: number | null;
  period_start: number;
  period_end: number;
  product_name: string;
  is_demo: number;
  location: string;
  term_months: number;
  payment_bank_name: string | null;
  payment_bank_bin: string | null;
  payment_account_number: string | null;
  payment_account_name: string | null;
  payment_note: string | null;
  payment_sepay_snapshot_version: number | null;
  payment_sepay_enabled: number | null;
  payment_sepay_bank_code: string | null;
  payment_sepay_bank_name: string | null;
  payment_sepay_account_number: string | null;
  payment_sepay_account_name: string | null;
  payment_sepay_memo_prefix: string | null;
  payment_status: string | null;
  payment_reference: string | null;
  payment_method?: string | null;
  payment_metadata?: string | null;
  payment_review_note: string | null;
  order_status: string;
  service_status: ShopService['status'] | null;
  coupon_code?: string | null;
  discount_amount?: number;
  selected_os?: string | null;
  email?: string;
  account_name?: string | null;
  service_id?: string | null;
}

export interface PaymentAttempt {
  id: string;
  invoice_id: string;
  reference: string;
  method?: string;
  metadata?: string | null;
  status: 'pending' | 'confirmed' | 'rejected';
  created_at: number;
  reviewed_at: number | null;
  review_note: string | null;
  reviewer_email: string | null;
}

export interface ShopService {
  id: string;
  order_id: string;
  account_id: number;
  product_name: string;
  kind: 'hosting' | 'vps';
  panel_type: 'web' | 'game' | 'vps';
  pterodactyl_identifier?: string | null;
  hosting_username?: string | null;
  location: string;
  cpu: string;
  ram: string;
  disk: string;
  ptero_databases?: number;
  ptero_allocations?: number;
  ptero_backups?: number;
  status: 'pending' | 'provisioning' | 'active' | 'suspended' | 'terminated' | 'failed';
  hostname: string | null;
  ip_address: string | null;
  management_url: string | null;
  ssh_username?: string | null;
  ssh_port?: number | null;
  proxmox_node?: string | null;
  proxmox_vmid?: number | null;
  infra_driver?: 'proxmox' | 'docker' | 'manual' | null;
  infra_node_id?: string | null;
  nat_public_host?: string | null;
  nat_port_start?: number | null;
  nat_port_end?: number | null;
  docker_container_id?: string | null;
  docker_image?: string | null;
  workspace_root?: string | null;
  ssh_public_key?: string | null;
  selected_os?: string | null;
  display_name?: string | null;
  created_at: number;
  activated_at: number | null;
  expires_at: number;
  term_months?: number;
  auto_renew?: number;
  email?: string;
  provision_job_status?: 'starting' | 'running' | 'failed' | 'complete' | null;
  provision_job_phase?: 'clone' | 'start' | 'stopped' | null;
  provision_task_id?: string | null;
  provision_error?: string | null;
  status_note?: string | null;
  is_demo?: number;
}

export type ServerScheduleAction = 'start' | 'shutdown' | 'reboot' | 'snapshot' | 'backup';

export interface ServerSchedule {
  id: string;
  service_id: string;
  account_id: number;
  name: string;
  action: ServerScheduleAction;
  frequency: 'daily' | 'weekly';
  weekday: number | null;
  run_hour: number;
  run_minute: number;
  enabled: number;
  last_run_at: number | null;
  last_status: string | null;
  created_at: number;
}

interface ProxmoxProvisionJob {
  id: string;
  service_id: string;
  actor_account_id: number;
  node: string;
  vmid: number;
  phase: 'clone' | 'start' | 'stopped';
  task_id: string | null;
  input_json: string;
  status: 'starting' | 'running' | 'failed' | 'complete';
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface ServiceEvent {
  id: number;
  service_id: string;
  event_type: 'created' | 'status' | 'renewal' | 'renewal_invoice';
  from_status: string | null;
  to_status: string | null;
  note: string;
  created_at: number;
  actor_role: 'customer' | 'admin' | null;
}

const defaultLocations = [
  'Singapore, SG',
  'Tokyo, JP',
  'Los Angeles, US',
  'Frankfurt, DE',
  'Hà Nội, VN',
] as const;

export function listLocations() {
  const extra = database().query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key LIKE 'location:%' ORDER BY value"
  ).all().map((row) => row.value);
  return [...new Set([...defaultLocations, ...extra])].filter((location) => location !== retiredDemoLocation);
}

export function addLocation(input: string) {
  const name = input.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 60 || /[<>\r\n]/.test(name)) throw new Error('invalid location');
  if (name === retiredDemoLocation) throw new Error('reserved location');
  if (listLocations().some((location) => location.toLocaleLowerCase('vi') === name.toLocaleLowerCase('vi'))) return;
  const slug = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
  const key = `location:${slug || 'region'}-${randomUUID().slice(0, 6)}`;
  database().query('INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, name, Date.now());
}

export interface PaymentSettings {
  bank_name: string;
  bank_bin: string;
  account_number: string;
  account_name: string;
  note: string;
}

export function listPaymentBanks() {
  return BANKS.filter((bank) => bank.transferSupported === 1)
    .map((bank) => ({ bin: bank.bin, code: bank.code, short_name: bank.shortName, name: bank.name }))
    .sort((a, b) => a.short_name.localeCompare(b.short_name, 'vi'));
}

export function getPaymentSettings(): PaymentSettings {
  const rows = database().query<{ key: string; value: string }, []>('SELECT key, value FROM shop_settings').all();
  const values = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  return {
    bank_name: values.bank_name ?? '',
    bank_bin: values.bank_bin ?? '',
    account_number: values.account_number ?? '',
    account_name: values.account_name ?? '',
    note: values.payment_note ?? '',
  };
}

function snapshotInvoicePaymentDetails(db: ReturnType<typeof database>, invoiceId: string) {
  const settings = getPaymentSettings();
  const stored = db.query<{ value: string }, [string]>(
    'SELECT value FROM shop_settings WHERE key = ?'
  ).get('sepay_settings');
  let sepay: Record<string, unknown> | null = null;
  try {
    sepay = stored?.value ? JSON.parse(stored.value) : null;
  } catch {}
  const banks = listPaymentBanks();
  const sepayBank = banks.find(
    (bank) => bank.code.toUpperCase() === String(sepay?.bank_code ?? '').trim().toUpperCase(),
  ) ?? banks.find((bank) => bank.bin === settings.bank_bin);
  const accountNumber = (typeof sepay?.account_number === 'string' && sepay.account_number) || settings.account_number;
  const accountName = (typeof sepay?.account_name === 'string' && sepay.account_name) || settings.account_name;
  const sepayReady = isSepayPaymentReady({
    enabled: Boolean(sepay?.enabled),
    account_number: accountNumber,
    account_name: accountName,
    bank_code: sepayBank?.code,
    webhook_token: typeof sepay?.webhook_token === 'string' ? sepay.webhook_token : '',
  });
  const memoPrefix = typeof sepay?.memo_prefix === 'string'
    ? sepay.memo_prefix.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'MH'
    : 'MH';
  db.query(`INSERT OR IGNORE INTO invoice_payment_details
    (invoice_id, bank_name, bank_bin, account_number, account_name, note, sepay_snapshot_version,
      sepay_enabled, sepay_bank_code, sepay_bank_name, sepay_account_number, sepay_account_name, sepay_memo_prefix)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`)
    .run(
      invoiceId, settings.bank_name, settings.bank_bin, settings.account_number, settings.account_name, settings.note,
      sepayReady ? 1 : 0,
      sepayReady ? sepayBank?.code ?? '' : '',
      sepayReady ? sepayBank?.name ?? '' : '',
      sepayReady ? accountNumber : '',
      sepayReady ? accountName : '',
      sepayReady ? memoPrefix : '',
    );
}

export function isCheckoutAvailable() {
  const rows = database().query<{ key: string; value: string }, []>('SELECT key, value FROM shop_settings').all();
  const values = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  const bankReady = Boolean(values.bank_name && values.account_number && values.account_name);
  if (bankReady) return true;
  let sepay: Record<string, unknown> | null = null;
  try {
    sepay = values.sepay_settings ? JSON.parse(values.sepay_settings) : null;
  } catch {}
  const sepayBanks = listPaymentBanks();
  const sepayBank = sepayBanks.find(
    (bank) => bank.code.toUpperCase() === String(sepay?.bank_code ?? '').trim().toUpperCase(),
  ) ?? sepayBanks.find((bank) => bank.bin === values.bank_bin);
  if (isSepayPaymentReady({
    enabled: Boolean(sepay?.enabled),
    account_number: (typeof sepay?.account_number === 'string' && sepay.account_number) || values.account_number,
    account_name: (typeof sepay?.account_name === 'string' && sepay.account_name) || values.account_name,
    bank_code: sepayBank?.code,
    webhook_token: typeof sepay?.webhook_token === 'string' ? sepay.webhook_token : '',
  })) return true;
  let fxRates: Record<string, number> = {};
  try {
    fxRates = values.fx_rates ? JSON.parse(values.fx_rates) : {};
  } catch {}
  try {
    const crypto = values.crypto_settings ? JSON.parse(values.crypto_settings) : null;
    if (isCryptoPaymentReady({
      enabled: crypto?.enabled,
      mode: crypto?.mode,
      default_fiat: crypto?.default_fiat || 'USD',
      fx_rates: fxRates,
      coin_usd_rates: crypto?.coin_usd_rates,
      wallets: crypto?.wallets,
      nowpayments_api_key: crypto?.nowpayments_api_key || process.env.NOWPAYMENTS_API_KEY,
      nowpayments_ipn_secret: crypto?.nowpayments_ipn_secret || process.env.NOWPAYMENTS_IPN_SECRET,
    })) return true;
  } catch {}
  try {
    const paypal = values.paypal_settings ? JSON.parse(values.paypal_settings) : null;
    if (isPaypalPaymentReady({
      enabled: paypal?.enabled,
      currency: paypal?.currency || 'USD',
      fx_rates: fxRates,
      client_id: paypal?.client_id || process.env.PAYPAL_CLIENT_ID,
      client_secret: paypal?.client_secret || process.env.PAYPAL_CLIENT_SECRET,
    })) return true;
  } catch {}
  return false;
}

export function savePaymentSettings(input: PaymentSettings) {
  const bankName = input.bank_name.trim();
  const bankBin = input.bank_bin.trim();
  const accountNumber = input.account_number.replace(/[\s-]/g, '');
  const accountName = input.account_name.trim().replace(/\s+/g, ' ');
  const note = input.note.trim();
  if (bankName.length < 2 || bankName.length > 80 || (bankBin && !listPaymentBanks().some((bank) => bank.bin === bankBin)) || !/^\d{6,24}$/.test(accountNumber) || accountName.length < 2 || accountName.length > 100 || note.length > 240) {
    throw new Error('invalid payment settings');
  }
  const now = Date.now();
  const save = database().query('INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
  const run = database().transaction(() => {
    save.run('bank_name', bankName, now);
    save.run('bank_bin', bankBin, now);
    save.run('account_number', accountNumber, now);
    save.run('account_name', accountName, now);
    save.run('payment_note', note, now);
  });
  run.immediate();
}

export function paymentMemo(invoiceNumber: string) {
  return invoiceNumber.replace(/[^a-z0-9 ]/gi, '').replace(/\s\s+/g, ' ').trim().slice(0, 25);
}

export async function createPaymentQr(invoice: Pick<InvoiceRow, 'number' | 'amount'>, settings: PaymentSettings) {
  if (!settings.bank_bin || !settings.account_number || !settings.account_name) return null;
  const { VietQR } = await import('vietqr');
  const result = await new VietQR().genQRCodeBase64({
    bank: settings.bank_bin,
    accountName: settings.account_name,
    accountNumber: settings.account_number,
    amount: String(invoice.amount),
    memo: paymentMemo(invoice.number),
    media: 'png',
  });
  return result.data.code === '00' ? result.data.data.qrDataURL : null;
}

let seeded = false;

function seedCatalog() {
  const db = database();
  if (seeded) return;
  const insert = db.query(`
    INSERT OR IGNORE INTO catalog_products
      (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', 0, 1, ?)
  `);
  const markTemplate = db.query("UPDATE catalog_products SET is_template = 1 WHERE id = ? AND monthly_price IS NULL AND enabled = 0 AND locations = '[]'");
  for (const plan of plans) {
    const id = plan.name.toLowerCase().replace(/\s+/g, '-');
    const panelType = plan.kind === 'vps' ? 'vps' : 'web';
    insert.run(id, plan.kind, panelType, plan.name, plan.cpu, plan.ram, plan.disk, plan.use, Date.now());
    markTemplate.run(id);
  }
  seeded = true;
}

function sanitizeProvisionConfig(raw: unknown): ProductProvisionConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  const out: ProductProvisionConfig = {};
  const posInt = (v: unknown) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
  };
  const str = (v: unknown, max = 500) => {
    const s = typeof v === 'string' ? v.trim() : '';
    return s ? s.slice(0, max) : undefined;
  };
  const nestId = posInt(src.nestId); if (nestId) out.nestId = nestId;
  const eggId = posInt(src.eggId); if (eggId) out.eggId = eggId;
  const nodeId = posInt(src.nodeId); if (nodeId) out.nodeId = nodeId;
  const image = str(src.image, 240); if (image) out.image = image;
  const startup = str(src.startup, 500); if (startup) out.startup = startup;

  const pveNode = str(src.pveNode, 64); if (pveNode) out.pveNode = pveNode;
  const templateVmid = posInt(src.templateVmid); if (templateVmid && templateVmid >= 100) out.templateVmid = templateVmid;
  const storage = str(src.storage, 64); if (storage) out.storage = storage;
  const bridge = str(src.bridge, 64); if (bridge) out.bridge = bridge;
  const os = str(src.os, 80); if (os) out.os = os;

  const infraNodeId = str(src.infraNodeId, 64);
  if (infraNodeId && /^[0-9a-f-]{36}$/i.test(infraNodeId)) out.infraNodeId = infraNodeId;
  const infraNode = str(src.infraNode, 64); if (infraNode) out.infraNode = infraNode;
  const dockerImage = str(src.dockerImage, 240); if (dockerImage) out.dockerImage = dockerImage;
  const port = posInt(src.port); if (port && port <= 65535) out.port = port;
  const env = str(src.env, 1000); if (env) out.env = env;

  const ovhPlanCode = str(src.ovhPlanCode, 64); if (ovhPlanCode) out.ovhPlanCode = ovhPlanCode;
  const ovhSourcePrice = Number(src.ovhSourcePrice);
  if (Number.isFinite(ovhSourcePrice) && ovhSourcePrice > 0) out.ovhSourcePrice = Math.round(ovhSourcePrice * 100) / 100;
  const ovhCurrency = str(src.ovhCurrency, 8); if (ovhCurrency) out.ovhCurrency = ovhCurrency.toUpperCase();
  if (src.ovhMarkupOverride !== undefined && src.ovhMarkupOverride !== null && src.ovhMarkupOverride !== '') {
    const ovhMarkup = Number(src.ovhMarkupOverride);
    if (Number.isFinite(ovhMarkup) && ovhMarkup >= -20 && ovhMarkup <= 500) out.ovhMarkupOverride = Math.round(ovhMarkup * 10) / 10;
  }
  if (src.ovhAutoSync !== undefined) out.ovhAutoSync = Boolean(src.ovhAutoSync);
  const ovhLastSyncAt = Number(src.ovhLastSyncAt);
  if (Number.isFinite(ovhLastSyncAt) && ovhLastSyncAt > 0) out.ovhLastSyncAt = Math.trunc(ovhLastSyncAt);

  return Object.keys(out).length ? out : null;
}

function parseLocationStock(raw: unknown): Record<string, number> {
  if (!raw) return {};
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return {}; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = k.trim();
    const num = typeof v === 'number' ? v : Number(v);
    if (key && Number.isInteger(num) && num >= 0 && num <= 100_000) {
      out[key] = num;
    }
  }
  return out;
}

function getUsedLocationSlotsMap(): Map<string, number> {
  const rows = database().query<{ product_id: string; location: string; cnt: number }, []>(`
    SELECT o.product_id, o.location, COUNT(*) AS cnt
    FROM orders o
    LEFT JOIN services s ON s.order_id = o.id
    WHERE o.status != 'cancelled' AND (s.id IS NULL OR s.status != 'terminated')
    GROUP BY o.product_id, o.location
  `).all();
  const map = new Map<string, number>();
  for (const r of rows) {
    map.set(`${r.product_id}::${r.location}`, r.cnt);
  }
  return map;
}

function product(row: CatalogRow, usedMap?: Map<string, number>): CatalogProduct {
  let choices: unknown;
  try { choices = JSON.parse(row.locations); } catch { choices = []; }
  const locations = Array.isArray(choices) ? choices.filter((value): value is string => typeof value === 'string') : [];
  let prov: ProductProvisionConfig | null = null;
  if (row.provision_config) {
    try { prov = sanitizeProvisionConfig(JSON.parse(row.provision_config)); } catch { prov = null; }
  }
  const locationStock = parseLocationStock(row.location_stock);
  const locationRemaining: Record<string, number | null> = {};
  for (const loc of locations) {
    const limit = locationStock[loc];
    if (typeof limit === 'number') {
      const used = usedMap?.get(`${row.id}::${loc}`) ?? 0;
      locationRemaining[loc] = Math.max(0, limit - used);
    } else {
      locationRemaining[loc] = null;
    }
  }
  return {
    ...row,
    locations,
    provision_config: prov,
    location_stock: locationStock,
    location_remaining: locationRemaining,
    setup_fee: Math.max(0, Number(row.setup_fee ?? 0) || 0),
    is_preorder: Number(row.is_preorder ?? 0) === 1 ? 1 : 0,
    preorder_days: Math.max(1, Number(row.preorder_days ?? 7) || 7),
    cpu_group: String(row.cpu_group ?? ''),
    network_spec: String(row.network_spec ?? ''),
    ram_type: String(row.ram_type ?? ''),
    storage_spec: String(row.storage_spec ?? ''),
  };
}


function addBillingMonths(timestamp: number, months: number, anchorTimestamp = timestamp) {
  const target = new Date(timestamp);
  const anchor = new Date(anchorTimestamp);
  const anchorDay = anchor.getUTCDate();
  const anchorEnd = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, 0)).getUTCDate();

  /* Giữ ngày cuối tháng khi chu kỳ bắt đầu vào ngày cuối tháng; setUTCMonth trực tiếp sẽ tràn sang tháng sau. */
  target.setUTCDate(1);
  target.setUTCMonth(target.getUTCMonth() + months);
  const targetEnd = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(anchorDay === anchorEnd ? targetEnd : Math.min(anchorDay, targetEnd));
  return target.getTime();
}

export function listCatalogProducts(availableOnly = false) {
  seedCatalog();
  const rows = availableOnly
    ? database().query<CatalogRow, [string, string]>(
        "SELECT * FROM catalog_products WHERE id NOT IN (?, ?) AND name NOT LIKE 'DEMO %' AND is_template = 0 AND enabled = 1 AND monthly_price > 0 ORDER BY kind, monthly_price ASC, name ASC"
      ).all(demoProductId, walletTopupProductId)
    : database().query<CatalogRow, [string, string]>(
        "SELECT * FROM catalog_products WHERE id NOT IN (?, ?) AND name NOT LIKE 'DEMO %' ORDER BY kind, CASE WHEN monthly_price > 0 THEN 0 ELSE 1 END, monthly_price ASC, name ASC"
      ).all(demoProductId, walletTopupProductId);
  const usedMap = getUsedLocationSlotsMap();
  return rows.map((row) => product(row, usedMap));
}

export function saveCatalogProduct(input: {
  id?: string;
  kind: string;
  panelType?: string;
  name: string;
  cpu: string;
  ram: string;
  disk: string;
  useCase: string;
  price: number;
  enabled: boolean;
  selectedLocations: string[];
  pteroDatabases?: number;
  pteroAllocations?: number;
  pteroBackups?: number;
  provisionConfig?: ProductProvisionConfig | null;
  locationStock?: Record<string, number>;
  setupFee?: number;
  isPreorder?: boolean;
  preorderDays?: number;
  cpuGroup?: string;
  networkSpec?: string;
  ramType?: string;
  storageSpec?: string;
}) {
  seedCatalog();
  const name = input.name.trim();
  const cpu = input.cpu.trim();
  const ram = input.ram.trim();
  const disk = input.disk.trim();
  const useCase = input.useCase.trim();
  const panelType = input.panelType ?? (input.kind === 'vps' ? 'vps' : 'web');
  const kind = panelType === 'vps' ? 'vps' : 'hosting';
  const pteroDatabases = panelType === 'game' ? input.pteroDatabases ?? 0 : 0;
  const pteroAllocations = panelType === 'game' ? input.pteroAllocations ?? 0 : 0;
  const pteroBackups = panelType === 'game' ? input.pteroBackups ?? 0 : 0;
  const validQuota = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 100;
  if (!['web', 'game', 'vps'].includes(panelType) || input.kind !== kind || name.length < 2 || name.length > 80 || cpu.length > 40 || ram.length > 40 || disk.length > 60 || useCase.length > 240 || !cpu || !ram || !disk || useCase.length < 4 || !Number.isSafeInteger(input.price) || input.price < 0 || input.price > 100_000_000 || !validQuota(pteroDatabases) || !validQuota(pteroAllocations) || !validQuota(pteroBackups)) {
    throw new Error('invalid product');
  }
  const id = input.id || `${name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)}-${randomUUID().slice(0, 6)}`;
  if (!/^[a-z0-9-]{1,60}$/.test(id)) throw new Error('invalid product id');
  const current = input.id ? database().query<{ name: string; provision_config: string | null; location_stock: string | null; setup_fee: number; is_preorder: number; preorder_days: number; cpu_group: string; network_spec: string; ram_type: string; storage_spec: string }, [string]>('SELECT name, provision_config, location_stock, setup_fee, is_preorder, preorder_days, cpu_group, network_spec, ram_type, storage_spec FROM catalog_products WHERE id = ?').get(id) : null;
  if (isLegacyDemoProduct(id, current?.name ?? name)) throw new Error('legacy demo product is read-only');
  const choices = [...new Set(input.selectedLocations)].filter((item) => listLocations().includes(item));
  const visible = input.enabled && input.price > 0 && choices.length > 0;
  const provisionJson = input.provisionConfig === undefined
    ? (current?.provision_config ?? null)
    : (() => {
        const clean = sanitizeProvisionConfig(input.provisionConfig);
        return clean ? JSON.stringify(clean) : null;
      })();
  const locationStockJson = input.locationStock === undefined
    ? (current?.location_stock ?? '{}')
    : JSON.stringify(parseLocationStock(input.locationStock));
  const setupFee = input.setupFee === undefined ? (current?.setup_fee ?? 0) : Math.max(0, Math.min(100_000_000, Math.trunc(Number(input.setupFee) || 0)));
  const isPreorder = input.isPreorder === undefined ? (current?.is_preorder ?? 0) : (input.isPreorder ? 1 : 0);
  const preorderDays = input.preorderDays === undefined ? (current?.preorder_days ?? 7) : Math.max(1, Math.min(90, Math.trunc(Number(input.preorderDays) || 7)));
  const cpuGroup = input.cpuGroup === undefined ? (current?.cpu_group ?? '') : input.cpuGroup.trim().slice(0, 80);
  const networkSpec = input.networkSpec === undefined ? (current?.network_spec ?? '') : input.networkSpec.trim().slice(0, 80);
  const ramType = input.ramType === undefined ? (current?.ram_type ?? '') : input.ramType.trim().slice(0, 60);
  const storageSpec = input.storageSpec === undefined ? (current?.storage_spec ?? '') : input.storageSpec.trim().slice(0, 80);
  database().query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_databases, ptero_allocations, ptero_backups, enabled, is_template, provision_config, location_stock, setup_fee, is_preorder, preorder_days, cpu_group, network_spec, ram_type, storage_spec, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, panel_type=excluded.panel_type, name=excluded.name, cpu=excluded.cpu,
      ram=excluded.ram, disk=excluded.disk, use_case=excluded.use_case, monthly_price=excluded.monthly_price,
      locations=excluded.locations, ptero_databases=excluded.ptero_databases, ptero_allocations=excluded.ptero_allocations,
      ptero_backups=excluded.ptero_backups, enabled=excluded.enabled, is_template=0, provision_config=excluded.provision_config, location_stock=excluded.location_stock,
      setup_fee=excluded.setup_fee, is_preorder=excluded.is_preorder, preorder_days=excluded.preorder_days, cpu_group=excluded.cpu_group, network_spec=excluded.network_spec, ram_type=excluded.ram_type, storage_spec=excluded.storage_spec, updated_at=excluded.updated_at`)
    .run(id, kind, panelType, name, cpu, ram, disk, useCase, input.price || null, JSON.stringify(choices), pteroDatabases, pteroAllocations, pteroBackups, visible ? 1 : 0, provisionJson, locationStockJson, setupFee, isPreorder, preorderDays, cpuGroup, networkSpec, ramType, storageSpec, Date.now());
  return { published: Boolean(visible) };
}

function normalizeSshPublicKey(value: string) {
  const key = value.trim();
  if (!key) return '';
  if (key.length > 16_384 || /[\u0000-\u001f\u007f]/.test(key)) throw new Error('invalid SSH public key');

  const [algorithm, encoded, ...comment] = key.split(/\s+/);
  const allowed = ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com'];
  if (!encoded || !allowed.includes(algorithm) || comment.join(' ').length > 256 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error('invalid SSH public key');
  }

  const blob = Buffer.from(encoded, 'base64');
  if (blob.length < 4 || blob.toString('base64') !== encoded) throw new Error('invalid SSH public key');
  let offset = 0;
  const readString = () => {
    if (offset + 4 > blob.length) throw new Error('invalid SSH public key');
    const length = blob.readUInt32BE(offset);
    offset += 4;
    if (!length || offset + length > blob.length) throw new Error('invalid SSH public key');
    const part = blob.subarray(offset, offset + length);
    offset += length;
    return part;
  };

  if (readString().toString('ascii') !== algorithm) throw new Error('invalid SSH public key');
  const fields: Buffer[] = [];
  while (offset < blob.length) fields.push(readString());
  const curves: Record<string, number> = { nistp256: 65, nistp384: 97, nistp521: 133 };
  const curve = algorithm.startsWith('ecdsa-sha2-') ? algorithm.slice('ecdsa-sha2-'.length) : '';
  const valid = algorithm === 'ssh-ed25519'
    ? fields.length === 1 && fields[0].length === 32
    : algorithm === 'ssh-rsa'
      ? fields.length === 2
      : curve
        ? fields.length === 2 && fields[0].toString('ascii') === curve && fields[1].length === curves[curve] && fields[1][0] === 4
        : algorithm === 'sk-ssh-ed25519@openssh.com'
          ? fields.length === 2 && fields[0].length === 32
          : fields.length === 3 && fields[0].toString('ascii') === 'nistp256' && fields[1].length === 65 && fields[1][0] === 4;
  if (!valid || fields.some((field) => !field.length)) throw new Error('invalid SSH public key');
  return [algorithm, encoded, comment.join(' ')].filter(Boolean).join(' ');
}

export interface CustomerSshKey {
  id: string;
  label: string;
  public_key: string;
  fingerprint: string;
  created_at: number;
}

function sshKeyFingerprint(normalizedKey: string) {
  const encoded = normalizedKey.split(/\s+/)[1] ?? '';
  const digest = createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}

export function listCustomerSshKeys(accountId: number): CustomerSshKey[] {
  return database().query<CustomerSshKey, [number]>(
    'SELECT id, label, public_key, fingerprint, created_at FROM customer_ssh_keys WHERE account_id = ? ORDER BY created_at DESC',
  ).all(accountId);
}

export function saveCustomerSshKey(accountId: number, labelInput: string, publicKeyInput: string) {
  const normalized = normalizeSshPublicKey(publicKeyInput);
  if (!normalized) throw new Error('invalid SSH public key');
  const label = labelInput.trim().replace(/\s+/g, ' ').slice(0, 60) || normalized.split(/\s+/)[2]?.slice(0, 60) || 'SSH Key';
  const fingerprint = sshKeyFingerprint(normalized);
  const id = randomUUID();
  database().query(
    `INSERT INTO customer_ssh_keys (id, account_id, label, public_key, fingerprint, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, fingerprint) DO UPDATE SET label=excluded.label, public_key=excluded.public_key`,
  ).run(id, accountId, label, normalized, fingerprint, Date.now());
  return { id, label, fingerprint, public_key: normalized };
}

export const VPS_OS_OPTIONS = [
  'Ubuntu 24.04 LTS',
  'Ubuntu 22.04 LTS',
  'Debian 12 Bookworm',
  'AlmaLinux 9',
  'Rocky Linux 9',
] as const;

export const WEB_RUNTIME_OPTIONS = [
  'Node.js 22 LTS',
  'Node.js 20 LTS',
  'Python 3.12',
  'Bun 1.x',
  'Go 1.23',
  'Docker Tùy chỉnh',
] as const;

export const TERM_DISCOUNT_RATES: Record<number, number> = {
  1: 0,
  3: 0.05,
  6: 0.10,
  12: 0.15,
};

export function calculateTermCharge(monthlyPrice: number, months: number) {
  const grossSubtotal = Math.max(0, monthlyPrice * months);
  const rate = TERM_DISCOUNT_RATES[months] ?? 0;
  const termDiscount = Math.round(grossSubtotal * rate);
  const finalSubtotal = grossSubtotal > 0 ? Math.max(1000, grossSubtotal - termDiscount) : 0;
  return { grossSubtotal, rate, termDiscount, finalSubtotal };
}

export interface ShopCoupon {
  code: string;
  description: string;
  discount_type: 'percent' | 'fixed';
  discount_value: number;
  max_discount: number;
  min_amount: number;
  applies_to: 'all' | 'hosting' | 'vps' | 'game';
  max_uses: number;
  used_count: number;
  expires_at: number | null;
  enabled: number;
  created_at: number;
}

export interface AdminAuditLog {
  id: number;
  actor_id: number | null;
  actor_email: string;
  action: string;
  target_type: string;
  target_id: string;
  detail: string;
  created_at: number;
}

export function normalizeCouponCode(value: string) {
  return value.trim().toUpperCase();
}

export function recordAdminAudit(
  actorId: number | null,
  action: string,
  targetType = '',
  targetId = '',
  detail = '',
  actorEmailInput = ''
) {
  const db = database();
  let actorEmail = actorEmailInput.trim();
  if (!actorEmail && actorId !== null) {
    actorEmail = db.query<{ email: string }, [number]>('SELECT email FROM accounts WHERE id = ?').get(actorId)?.email ?? 'admin';
  }
  db.query(`
    INSERT INTO admin_audit_logs (actor_id, actor_email, action, target_type, target_id, detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(actorId, actorEmail || 'system', action.slice(0, 80), targetType.slice(0, 40), targetId.slice(0, 80), detail.slice(0, 500), Date.now());
}

export function listAdminAuditLogs(limit = 120, query = ''): AdminAuditLog[] {
  const safeLimit = Math.max(1, Math.min(300, Math.trunc(limit)));
  const q = query.trim().toLowerCase();
  if (!q) {
    return database().query<AdminAuditLog, [number]>(
      'SELECT * FROM admin_audit_logs ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(safeLimit);
  }
  const like = `%${q}%`;
  return database().query<AdminAuditLog, [string, string, string, string, number]>(
    `SELECT * FROM admin_audit_logs
     WHERE lower(actor_email) LIKE ? OR lower(action) LIKE ? OR lower(target_id) LIKE ? OR lower(detail) LIKE ?
     ORDER BY created_at DESC, id DESC LIMIT ?`
  ).all(like, like, like, like, safeLimit);
}

export function listAdminCoupons(): ShopCoupon[] {
  return database().query<ShopCoupon, []>('SELECT * FROM coupons ORDER BY created_at DESC, code ASC').all();
}

export function saveAdminCoupon(input: {
  code: string;
  description?: string;
  discountType: 'percent' | 'fixed';
  discountValue: number;
  maxDiscount?: number;
  minAmount?: number;
  appliesTo?: 'all' | 'hosting' | 'vps' | 'game';
  maxUses?: number;
  expiresAt?: number | null;
  enabled?: boolean;
}) {
  const code = normalizeCouponCode(input.code);
  if (!/^[A-Z0-9_-]{3,32}$/.test(code)) throw new Error('Mã giảm giá chỉ gồm A-Z, 0-9, _ hoặc - (3-32 ký tự).');
  const type = input.discountType === 'fixed' ? 'fixed' : 'percent';
  const value = Math.trunc(input.discountValue);
  if (!Number.isFinite(value) || value < 1 || (type === 'percent' && value > 100) || (type === 'fixed' && value > 100_000_000)) {
    throw new Error(type === 'percent' ? 'Phần trăm giảm phải từ 1% đến 100%.' : 'Số tiền giảm không hợp lệ.');
  }
  const maxDiscount = Math.max(0, Math.trunc(input.maxDiscount ?? 0));
  const minAmount = Math.max(0, Math.trunc(input.minAmount ?? 0));
  const maxUses = Math.max(0, Math.trunc(input.maxUses ?? 0));
  const appliesTo = input.appliesTo === 'hosting' || input.appliesTo === 'vps' || input.appliesTo === 'game' ? input.appliesTo : 'all';
  const expiresAt = typeof input.expiresAt === 'number' && Number.isFinite(input.expiresAt) ? Math.trunc(input.expiresAt) : null;
  const enabled = input.enabled === false ? 0 : 1;
  const description = (input.description ?? '').trim().slice(0, 160);
  database().query(`
    INSERT INTO coupons (code, description, discount_type, discount_value, max_discount, min_amount, applies_to, max_uses, used_count, expires_at, enabled, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET
      description = excluded.description,
      discount_type = excluded.discount_type,
      discount_value = excluded.discount_value,
      max_discount = excluded.max_discount,
      min_amount = excluded.min_amount,
      applies_to = excluded.applies_to,
      max_uses = excluded.max_uses,
      expires_at = excluded.expires_at,
      enabled = excluded.enabled
  `).run(code, description, type, value, maxDiscount, minAmount, appliesTo, maxUses, expiresAt, enabled, Date.now());
  return code;
}

export function toggleAdminCoupon(codeInput: string, enabled: boolean) {
  const code = normalizeCouponCode(codeInput);
  return database().query('UPDATE coupons SET enabled = ? WHERE code = ?').run(enabled ? 1 : 0, code).changes > 0;
}

export function deleteAdminCoupon(codeInput: string) {
  const code = normalizeCouponCode(codeInput);
  return database().query('DELETE FROM coupons WHERE code = ?').run(code).changes > 0;
}

export function evaluateCoupon(
  codeInput: string,
  subtotal: number,
  panelType: 'web' | 'game' | 'vps'
): { valid: true; code: string; discountAmount: number; finalAmount: number; description: string } | { valid: false; error: string } {
  const code = normalizeCouponCode(codeInput);
  if (!code) return { valid: false, error: 'Chưa nhập mã giảm giá.' };
  const row = database().query<ShopCoupon, [string]>('SELECT * FROM coupons WHERE code = ?').get(code);
  if (!row || row.enabled !== 1) return { valid: false, error: 'Mã giảm giá không tồn tại hoặc đang tắt.' };
  if (row.expires_at !== null && row.expires_at <= Date.now()) return { valid: false, error: 'Mã giảm giá đã hết hạn.' };
  if (row.max_uses > 0 && row.used_count >= row.max_uses) return { valid: false, error: 'Mã giảm giá đã hết lượt sử dụng.' };
  if (subtotal < row.min_amount) {
    return { valid: false, error: `Đơn tối thiểu ${new Intl.NumberFormat('vi-VN').format(row.min_amount)} ₫ mới áp dụng được mã này.` };
  }
  const normalizedTarget = panelType === 'web' ? 'hosting' : panelType;
  if (row.applies_to !== 'all' && row.applies_to !== normalizedTarget) {
    return { valid: false, error: 'Mã giảm giá này không áp dụng cho dòng dịch vụ đang chọn.' };
  }
  let discount = row.discount_type === 'percent' ? Math.floor((subtotal * row.discount_value) / 100) : row.discount_value;
  if (row.max_discount > 0) discount = Math.min(discount, row.max_discount);
  /* Giữ tối thiểu 1.000 ₫ để đảm bảo mọi cổng VietQR/Crypto/PayPal đều nhận diện giao dịch hợp lệ. */
  const maxAllowedDiscount = Math.max(0, subtotal - 1000);
  discount = Math.min(discount, maxAllowedDiscount);
  const finalAmount = subtotal - discount;
  return {
    valid: true,
    code: row.code,
    discountAmount: discount,
    finalAmount,
    description: row.description || (row.discount_type === 'percent' ? `Giảm ${row.discount_value}%` : `Giảm ${new Intl.NumberFormat('vi-VN').format(row.discount_value)} ₫`),
  };
}

export function deleteCustomerSshKey(accountId: number, keyId: string) {
  return database().query('DELETE FROM customer_ssh_keys WHERE id = ? AND account_id = ?').run(keyId, accountId).changes > 0;
}

export function isCatalogProductOrderable(item: CatalogProduct) {
  if (item.panel_type !== 'game') return true;
  if (item.provision_config?.dockerImage) return true;
  return Boolean(
    pterodactylProvisioningConfigured()
      && item.provision_config?.nestId
      && item.provision_config.eggId
      && item.provision_config.nodeId
  );
}

export function createOrder(
  accountId: number,
  productId: string,
  location: string,
  months: number,
  idempotencyKey = '',
  sshPublicKeyInput = '',
  couponCodeInput = '',
  selectedOsInput = '',
  allowWalletCheckout = false
) {
  seedCatalog();
  if (![1, 3, 6, 12].includes(months) || !listLocations().includes(location) || (idempotencyKey && !/^[0-9a-f-]{36}$/i.test(idempotencyKey))) throw new Error('invalid order');
  const db = database();
  const sshPublicKey = normalizeSshPublicKey(sshPublicKeyInput);
  const normalizedCoupon = couponCodeInput.trim() ? normalizeCouponCode(couponCodeInput) : '';
  const selectedOsClean = selectedOsInput.trim().slice(0, 80);
  if (idempotencyKey) {
    const prior = db.query<{ order_id: string; invoice_id: string; number: string; amount: number; product_id: string; location: string; term_months: number; ssh_public_key: string | null; coupon_code: string | null; selected_os: string | null }, [number, string]>(`
      SELECT c.order_id, c.invoice_id, i.number, i.amount, o.product_id, o.location, o.term_months, o.ssh_public_key, o.coupon_code, o.selected_os FROM checkout_submissions c
      JOIN invoices i ON i.id = c.invoice_id JOIN orders o ON o.id = c.order_id WHERE c.account_id = ? AND c.idempotency_key = ?
    `).get(accountId, idempotencyKey);
    if (prior) {
      if (prior.product_id !== productId || prior.location !== location || prior.term_months !== months || (prior.ssh_public_key ?? '') !== sshPublicKey || (prior.coupon_code ?? '') !== normalizedCoupon || (selectedOsClean !== '' && (prior.selected_os ?? '') !== selectedOsClean)) {
        throw new Error('idempotency conflict');
      }
      return { orderId: prior.order_id, invoiceId: prior.invoice_id, number: prior.number, amount: prior.amount, created: false };
    }
  }
  const record = db.query<CatalogRow, [string, string, string]>(
    "SELECT * FROM catalog_products WHERE id = ? AND id NOT IN (?, ?) AND name NOT LIKE 'DEMO %' AND is_template = 0 AND enabled = 1 AND monthly_price > 0"
  ).get(productId, demoProductId, walletTopupProductId);
  const config = record && product(record);
  if (!config || !config.locations.includes(location) || !config.monthly_price) throw new Error('product unavailable');
  if (!isCatalogProductOrderable(config)) throw new Error('game provisioning unavailable');
  if (sshPublicKey && config.kind !== 'vps') throw new Error('invalid SSH public key');
  if (!isCheckoutAvailable() && !allowWalletCheckout) throw new Error('checkout unavailable');

  const now = Date.now();
  const orderId = randomUUID();
  const invoiceId = randomUUID();
  const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().slice(0, 6).toUpperCase()}`;
  const subtotal = config.monthly_price * months;
  if (!Number.isSafeInteger(subtotal)) throw new Error('invalid amount');
  const periodEnd = addBillingMonths(now, months);
  const run = db.transaction(() => {
    if (idempotencyKey) {
      const prior = db.query<{ order_id: string; invoice_id: string; number: string; amount: number; product_id: string; location: string; term_months: number; ssh_public_key: string | null; coupon_code: string | null; selected_os: string | null }, [number, string]>(`
        SELECT c.order_id, c.invoice_id, i.number, i.amount, o.product_id, o.location, o.term_months, o.ssh_public_key, o.coupon_code, o.selected_os FROM checkout_submissions c
        JOIN invoices i ON i.id = c.invoice_id JOIN orders o ON o.id = c.order_id WHERE c.account_id = ? AND c.idempotency_key = ?
      `).get(accountId, idempotencyKey);
      if (prior) {
        if (prior.product_id !== productId || prior.location !== location || prior.term_months !== months || (prior.ssh_public_key ?? '') !== sshPublicKey || (prior.coupon_code ?? '') !== normalizedCoupon || (selectedOsClean !== '' && (prior.selected_os ?? '') !== selectedOsClean)) {
          throw new Error('idempotency conflict');
        }
        return { orderId: prior.order_id, invoiceId: prior.invoice_id, number: prior.number, amount: prior.amount, created: false };
      }
    }
    const current = db.query<CatalogRow, [string, string, string]>(
      "SELECT * FROM catalog_products WHERE id = ? AND id NOT IN (?, ?) AND name NOT LIKE 'DEMO %' AND is_template = 0 AND enabled = 1 AND monthly_price > 0"
    ).get(productId, demoProductId, walletTopupProductId);
    const latest = current && product(current);
    if (!latest || !latest.locations.includes(location)) throw new Error('product unavailable');
    if (!isCatalogProductOrderable(latest)) throw new Error('game provisioning unavailable');
    const stockLimit = latest.location_stock?.[location];
    if (typeof stockLimit === 'number') {
      const usedRow = db.query<{ cnt: number }, [string, string]>(`
        SELECT COUNT(*) AS cnt FROM orders o
        LEFT JOIN services s ON s.order_id = o.id
        WHERE o.product_id = ? AND o.location = ? AND o.status != 'cancelled' AND (s.id IS NULL OR s.status != 'terminated')
      `).get(latest.id, location);
      if ((usedRow?.cnt ?? 0) >= stockLimit) {
        throw new Error(`location out of stock: ${location}`);
      }
    }
    if (!isCheckoutAvailable() && !allowWalletCheckout) throw new Error('checkout unavailable');
    if (sshPublicKey && latest.kind !== 'vps') throw new Error('invalid SSH public key');
    const termCalc = calculateTermCharge(latest.monthly_price!, months);
    const baseCharge = termCalc.finalSubtotal;
    const setupFee = Math.max(0, Number(latest.setup_fee ?? 0) || 0);
    if (!Number.isSafeInteger(baseCharge + setupFee)) throw new Error('invalid amount');

    let appliedCoupon: string | null = null;
    let discountAmount = 0;
    let charge = baseCharge + setupFee;
    if (normalizedCoupon) {
      const evaluated = evaluateCoupon(normalizedCoupon, baseCharge, latest.panel_type);
      if (!evaluated.valid) throw new Error('invalid coupon: ' + evaluated.error);
      const bumped = db.query('UPDATE coupons SET used_count = used_count + 1 WHERE code = ? AND enabled = 1 AND (max_uses = 0 OR used_count < max_uses)').run(evaluated.code);
      if (bumped.changes !== 1) throw new Error('invalid coupon');
      appliedCoupon = evaluated.code;
      discountAmount = evaluated.discountAmount;
      charge = evaluated.finalAmount + setupFee;
    }

    if (!isCheckoutAvailable() && allowWalletCheckout) {
      const balance = db.query<{ balance: number }, [number]>(
        'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?'
      ).get(accountId)?.balance ?? 0;
      if (balance < charge) throw new Error('insufficient balance');
    }

    const allowedOs = latest.panel_type === 'vps'
      ? new Set<string>([...VPS_OS_OPTIONS, ...(latest.provision_config?.os ? [latest.provision_config.os] : [])])
      : latest.panel_type === 'web'
        ? new Set<string>([...WEB_RUNTIME_OPTIONS, ...(latest.provision_config?.dockerImage ? [latest.provision_config.dockerImage] : [])])
        : null;
    const finalOs = latest.panel_type === 'vps'
      ? (selectedOsClean && allowedOs?.has(selectedOsClean) ? selectedOsClean : (latest.provision_config?.os ?? VPS_OS_OPTIONS[0]))
      : latest.panel_type === 'web'
        ? (selectedOsClean && allowedOs?.has(selectedOsClean) ? selectedOsClean : (latest.provision_config?.dockerImage ?? WEB_RUNTIME_OPTIONS[0]))
        : (latest.provision_config?.os ?? null);

    db.query(`INSERT INTO orders
      (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, ssh_public_key, selected_os, coupon_code, discount_amount, ptero_databases, ptero_allocations, ptero_backups, term_months, monthly_price, setup_fee, amount, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment', ?)`)
      .run(orderId, accountId, latest.id, latest.name, latest.kind, latest.panel_type, location, latest.cpu, latest.ram, latest.disk, sshPublicKey || null, finalOs, appliedCoupon, discountAmount, latest.ptero_databases, latest.ptero_allocations, latest.ptero_backups, months, latest.monthly_price!, setupFee, charge, now);
    db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, due_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'unpaid', ?, ?, ?)`)
      .run(invoiceId, orderId, accountId, number, charge, now + 24 * 60 * 60 * 1000, now, periodEnd);
    snapshotInvoicePaymentDetails(db, invoiceId);
    if (idempotencyKey) db.query(`INSERT INTO checkout_submissions (account_id, idempotency_key, order_id, invoice_id, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(accountId, idempotencyKey, orderId, invoiceId, now);
    return { orderId, invoiceId, number, amount: charge, created: true };
  });
  const result = run.immediate();
  if (!result) throw new Error('order not created');
  return result;
}

export function listCustomerOrders(accountId: number) {
  return database().query<ShopOrder, [number]>(`SELECT orders.*, (orders.product_id = '${demoProductId}' OR orders.product_name LIKE 'DEMO %') AS is_demo, services.status AS service_status FROM orders LEFT JOIN services ON services.order_id = orders.id WHERE orders.account_id = ? ORDER BY orders.created_at DESC`).all(accountId);
}

export function listAdminOrders() {
  return database().query<ShopOrder, []>(`SELECT o.*, (o.product_id = '${demoProductId}' OR o.product_name LIKE 'DEMO %') AS is_demo, a.email FROM orders o JOIN accounts a ON a.id = o.account_id ORDER BY o.created_at DESC`).all();
}

const invoiceSelect = `SELECT i.*, COALESCE(i.invoice_type, 'service') AS invoice_type, ucp.name AS upgrade_target_product_name, o.product_name, (o.product_id = '${demoProductId}' OR o.product_name LIKE 'DEMO %') AS is_demo, o.location, COALESCE(i.term_months, o.term_months) AS term_months, o.coupon_code, o.discount_amount, o.selected_os, o.status AS order_status, s.status AS service_status,
  p.status AS payment_status, p.reference AS payment_reference, p.method AS payment_method, p.metadata AS payment_metadata, pr.note AS payment_review_note,
  pd.bank_name AS payment_bank_name, pd.bank_bin AS payment_bank_bin, pd.account_number AS payment_account_number,
  pd.account_name AS payment_account_name, pd.note AS payment_note,
  pd.sepay_snapshot_version AS payment_sepay_snapshot_version, pd.sepay_enabled AS payment_sepay_enabled,
  pd.sepay_bank_code AS payment_sepay_bank_code, pd.sepay_bank_name AS payment_sepay_bank_name,
  pd.sepay_account_number AS payment_sepay_account_number, pd.sepay_account_name AS payment_sepay_account_name,
  pd.sepay_memo_prefix AS payment_sepay_memo_prefix`;

export function listCustomerInvoices(accountId: number) {
  return database().query<InvoiceRow, [number]>(`${invoiceSelect}
    FROM invoices i JOIN orders o ON o.id = i.order_id
    LEFT JOIN catalog_products ucp ON ucp.id = i.upgrade_target_product_id
    LEFT JOIN services s ON s.order_id = o.id
    LEFT JOIN payments p ON p.id = (SELECT id FROM payments WHERE invoice_id = i.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
    LEFT JOIN payment_review_notes pr ON pr.payment_id = p.id
    LEFT JOIN invoice_payment_details pd ON pd.invoice_id = i.id
    WHERE i.account_id = ? ORDER BY i.due_at DESC`).all(accountId);
}

export function listAdminInvoices() {
  return database().query<InvoiceRow, []>(`${invoiceSelect}, a.email, COALESCE(a.full_name, '') AS account_name, s.id AS service_id
    FROM invoices i JOIN orders o ON o.id = i.order_id JOIN accounts a ON a.id = i.account_id
    LEFT JOIN catalog_products ucp ON ucp.id = i.upgrade_target_product_id
    LEFT JOIN services s ON s.order_id = o.id
    LEFT JOIN payments p ON p.id = (SELECT id FROM payments WHERE invoice_id = i.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
    LEFT JOIN payment_review_notes pr ON pr.payment_id = p.id
    LEFT JOIN invoice_payment_details pd ON pd.invoice_id = i.id
    ORDER BY CASE i.status WHEN 'unpaid' THEN 0 ELSE 1 END, i.due_at`).all();
}

export function getCustomerInvoice(invoiceId: string, accountId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) return null;
  return database().query<InvoiceRow, [string, number]>(`${invoiceSelect}
    FROM invoices i JOIN orders o ON o.id = i.order_id
    LEFT JOIN catalog_products ucp ON ucp.id = i.upgrade_target_product_id
    LEFT JOIN services s ON s.order_id = o.id
    LEFT JOIN payments p ON p.id = (SELECT id FROM payments WHERE invoice_id = i.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
    LEFT JOIN payment_review_notes pr ON pr.payment_id = p.id
    LEFT JOIN invoice_payment_details pd ON pd.invoice_id = i.id
    WHERE i.id = ? AND i.account_id = ?`).get(invoiceId, accountId) ?? null;
}

function invoiceNeedsProvisionedVps(invoice: { invoice_type: string | null; panel_type: string | null; service_status: string | null; proxmox_node: string | null; proxmox_vmid: number | string | null; docker_container_id?: string | null; infra_node_id?: string | null; ip_address?: string | null }) {
  return invoice.invoice_type !== 'topup'
    && invoice.panel_type === 'vps'
    && invoice.service_status === 'active'
    && (!invoice.proxmox_node || !invoice.proxmox_vmid)
    && !(invoice.docker_container_id && invoice.infra_node_id)
    && !invoice.ip_address;
}

export function canStartInvoicePayment(invoiceId: string, accountId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) return false;
  const invoice = database().query<{
    status: string;
    invoice_type: string | null;
    product_id: string;
    product_name: string;
    panel_type: string | null;
    service_status: string | null;
    proxmox_node: string | null;
    proxmox_vmid: number | string | null;
    docker_container_id: string | null;
    infra_node_id: string | null;
    ip_address: string | null;
  }, [string, number]>(`
    SELECT i.status, i.invoice_type, o.product_id, o.product_name,
      s.panel_type, s.status AS service_status, s.proxmox_node, s.proxmox_vmid, s.docker_container_id, s.infra_node_id, s.ip_address
    FROM invoices i JOIN orders o ON o.id = i.order_id
    LEFT JOIN services s ON s.order_id = o.id
    WHERE i.id = ? AND i.account_id = ?
    LIMIT 1
  `).get(invoiceId, accountId);
  if (!invoice || invoice.status !== 'unpaid' || isLegacyDemoProduct(invoice.product_id, invoice.product_name)) return false;
  return !invoiceNeedsProvisionedVps(invoice);
}

export function getCustomerInvoiceStatus(invoiceId: string, accountId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) return null;
  return database().query<{
    status: string;
    paid_at: number | null;
    payment_status: string | null;
    service_id: string | null;
    service_status: string | null;
    service_panel_type: 'web' | 'game' | 'vps' | null;
  }, [string, number]>(`
    SELECT i.status, i.paid_at, p.status AS payment_status, s.id AS service_id, s.status AS service_status, s.panel_type AS service_panel_type
    FROM invoices i
    LEFT JOIN services s ON s.order_id = i.order_id
    LEFT JOIN payments p ON p.id = (SELECT id FROM payments WHERE invoice_id = i.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
    WHERE i.id = ? AND i.account_id = ?
  `).get(invoiceId, accountId) ?? null;
}

export function listInvoicePaymentAttempts(invoiceId: string, accountId?: number) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) return [];
  const db = database();
  const query = `SELECT p.id, p.invoice_id, p.reference, p.method, p.metadata, p.status, p.created_at, p.reviewed_at,
      n.note AS review_note, reviewer.email AS reviewer_email
    FROM payments p JOIN invoices i ON i.id = p.invoice_id
    LEFT JOIN payment_review_notes n ON n.payment_id = p.id
    LEFT JOIN accounts reviewer ON reviewer.id = p.reviewed_by
    WHERE p.invoice_id = ? AND (? IS NULL OR i.account_id = ?) ORDER BY p.created_at, p.rowid`;
  return db.query<PaymentAttempt, [string, number | null, number | null]>(query)
    .all(invoiceId, accountId ?? null, accountId ?? null);
}

export function listAdminPaymentAttempts() {
  return database().query<PaymentAttempt, []>(`SELECT p.id, p.invoice_id, p.reference, p.method, p.metadata, p.status, p.created_at, p.reviewed_at,
    n.note AS review_note, reviewer.email AS reviewer_email
    FROM payments p LEFT JOIN payment_review_notes n ON n.payment_id = p.id
    LEFT JOIN accounts reviewer ON reviewer.id = p.reviewed_by ORDER BY p.created_at, p.rowid`).all();
}

function recordPaymentReference(
  invoiceId: string,
  accountId: number,
  reference: string,
  method = 'bank_transfer',
  metadataJson: string | null = null,
) {
  reference = reference.trim();
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId) || reference.length < 4 || reference.length > 120 || /[\r\n<>]/.test(reference)) throw new Error('invalid payment reference');
  const db = database();
  const run = db.transaction(() => {
    const invoice = db.query<{ status: string; account_id: number; number: string; product_id: string; product_name: string }, [string]>(`
      SELECT i.status, i.account_id, i.number, o.product_id, o.product_name FROM invoices i
      JOIN orders o ON o.id = i.order_id WHERE i.id = ?
    `).get(invoiceId);
    if (!invoice || invoice.account_id !== accountId || invoice.status !== 'unpaid') throw new Error('invoice unavailable');
    if (isLegacyDemoProduct(invoice.product_id, invoice.product_name)) throw new Error('legacy demo invoice is read-only');
    if (!canStartInvoicePayment(invoiceId, accountId)) throw new Error('invoice infrastructure unavailable');
    const paymentReference = reference;
    if (/^DEMO-/i.test(paymentReference)) throw new Error('invalid payment reference');
    if (db.query<{ id: string }, [string]>('SELECT id FROM payments WHERE invoice_id = ? AND status = \'pending\'').get(invoiceId)) throw new Error('payment already pending');
    if (db.query<{ id: string }, [string]>('SELECT id FROM payments WHERE reference = ? COLLATE NOCASE').get(paymentReference)) throw new Error('duplicate payment reference');
    db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`).run(randomUUID(), invoiceId, accountId, paymentReference, method, metadataJson, Date.now());
  });
  run.immediate();
}

export function submitPaymentReference(invoiceId: string, accountId: number, reference: string) {
  recordPaymentReference(invoiceId, accountId, reference);
}

export function submitGatewayPaymentReference(
  invoiceId: string,
  accountId: number,
  reference: string,
  method: 'bank_transfer' | 'crypto',
  metadata: Record<string, unknown>,
) {
  recordPaymentReference(invoiceId, accountId, reference, method, JSON.stringify(metadata));
}

/* Checkout reserves max_uses before payment; cancelling an unpaid first order gives the slot back. */
function releaseCouponReservation(db: ReturnType<typeof database>, orderId: string) {
  const order = db.query<{ coupon_code: string | null; status: string }, [string]>(
    'SELECT coupon_code, status FROM orders WHERE id = ?'
  ).get(orderId);
  if (!order || order.status !== 'pending_payment' || !order.coupon_code) return;
  db.query('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?').run(order.coupon_code);
}

export function cancelUnpaidOrder(invoiceId: string, accountId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw new Error('invalid invoice');
  const db = database();
  const run = db.transaction(() => {
    const invoice = db.query<{ order_id: string; status: string; order_status: string }, [string, number]>(`
      SELECT i.order_id, i.status, o.status AS order_status FROM invoices i JOIN orders o ON o.id = i.order_id
      WHERE i.id = ? AND i.account_id = ?
    `).get(invoiceId, accountId);
    if (!invoice || invoice.status !== 'unpaid' || invoice.order_status !== 'pending_payment') throw new Error('order unavailable');
    if (db.query<{ id: string }, [string]>("SELECT id FROM services WHERE order_id = ?").get(invoice.order_id)) throw new Error('service already exists');
    if (db.query<{ id: string }, [string]>("SELECT id FROM payments WHERE invoice_id = ? AND status = 'pending'").get(invoiceId)) throw new Error('payment pending');
    releaseCouponReservation(db, invoice.order_id);
    db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'").run(invoiceId);
    db.query("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'pending_payment'").run(invoice.order_id);
  });
  run.immediate();
}

export function adminCancelUnpaidOrder(orderId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new Error('invalid order');
  const db = database();
  const run = db.transaction(() => {
    const order = db.query<{ id: string; status: string; product_name: string }, [string]>(
      'SELECT id, status, product_name FROM orders WHERE id = ?',
    ).get(orderId);
    if (!order || order.status !== 'pending_payment') throw new Error('order unavailable');
    if (db.query<{ id: string }, [string]>('SELECT id FROM services WHERE order_id = ?').get(orderId)) throw new Error('service already exists');
    releaseCouponReservation(db, orderId);
    db.query("UPDATE invoices SET status = 'cancelled' WHERE order_id = ? AND status = 'unpaid'").run(orderId);
    db.query("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'pending_payment'").run(orderId);
    return { orderId, productName: order.product_name };
  });
  return run.immediate();
}

function recordServiceEvent(
  db: ReturnType<typeof database>,
  serviceId: string,
  actorId: number | null,
  eventType: ServiceEvent['event_type'],
  fromStatus: string | null,
  toStatus: string | null,
  note: string,
  createdAt: number,
) {
  db.query(`INSERT INTO service_events
    (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(serviceId, actorId, eventType, fromStatus, toStatus, note, createdAt);
}

function applyInvoicePaidTransition(
  db: ReturnType<typeof database>,
  input: { invoiceId: string; orderId: string; actorId: number | null; now: number; sourceLabel?: string },
) {
  const { invoiceId, orderId, actorId, now, sourceLabel = 'Đã xác nhận thanh toán; dịch vụ chờ cấp phát' } = input;
  db.query("UPDATE invoices SET status = 'paid', paid_at = ? WHERE id = ?").run(now, invoiceId);
  const order = db.query<ShopOrder, [string]>('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!order) throw new Error('order missing');
  const invoiceMeta = db.query<{
    number: string;
    amount: number;
    period_start: number;
    period_end: number;
    invoice_type: string | null;
    term_months: number | null;
    upgrade_target_product_id: string | null;
  }, [string]>(
    'SELECT number, amount, period_start, period_end, invoice_type, term_months, upgrade_target_product_id FROM invoices WHERE id = ?'
  ).get(invoiceId);
  if (!invoiceMeta || invoiceMeta.period_end <= invoiceMeta.period_start) throw new Error('invalid billing period');

  if (invoiceMeta.invoice_type === 'topup' || order.product_id === walletTopupProductId || order.panel_type === 'wallet') {
    db.query("UPDATE orders SET status = 'active' WHERE id = ? AND status = 'pending_payment'").run(orderId);
    const currentBal = db.query<{ balance: number }, [number]>(
      'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?'
    ).get(order.account_id)?.balance ?? 0;
    const nextBalance = currentBal + invoiceMeta.amount;
    db.query('UPDATE accounts SET balance = ? WHERE id = ?').run(nextBalance, order.account_id);
    db.query(`INSERT INTO wallet_transactions
      (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
      VALUES (?, ?, 'topup', ?, ?, 'invoice', ?, ?, ?)`)
      .run(randomUUID(), order.account_id, invoiceMeta.amount, nextBalance, invoiceId, `Nạp ví qua hóa đơn ${invoiceMeta.number}`, now);
    return { serviceId: undefined as string | undefined, isRenewal: false, isUpgrade: false, isTopup: true, creditedAmount: invoiceMeta.amount };
  }

  db.query("UPDATE orders SET status = 'paid' WHERE id = ? AND status = 'pending_payment'").run(orderId);
  const existing = db.query<{ id: string; product_name: string; status: string; expires_at: number }, [string]>(
    'SELECT id, product_name, status, expires_at FROM services WHERE order_id = ?'
  ).get(order.id);
  if (existing && invoiceMeta.invoice_type === 'upgrade' && invoiceMeta.upgrade_target_product_id) {
    if (existing.status === 'terminated') throw new Error('service terminated');
    const targetPlan = db.query<{
      id: string;
      name: string;
      cpu: string;
      ram: string;
      disk: string;
      monthly_price: number | null;
      ptero_databases: number;
      ptero_allocations: number;
      ptero_backups: number;
    }, [string]>(
      'SELECT id, name, cpu, ram, disk, monthly_price, ptero_databases, ptero_allocations, ptero_backups FROM catalog_products WHERE id = ?'
    ).get(invoiceMeta.upgrade_target_product_id);
    if (!targetPlan || !targetPlan.monthly_price) throw new Error('target product missing');
    db.query(`UPDATE orders
      SET product_id = ?, product_name = ?, cpu = ?, ram = ?, disk = ?, monthly_price = ?, ptero_databases = ?, ptero_allocations = ?, ptero_backups = ?
      WHERE id = ?`)
      .run(
        targetPlan.id,
        targetPlan.name,
        targetPlan.cpu,
        targetPlan.ram,
        targetPlan.disk,
        targetPlan.monthly_price,
        targetPlan.ptero_databases,
        targetPlan.ptero_allocations,
        targetPlan.ptero_backups,
        order.id,
      );
    db.query(`UPDATE services
      SET product_name = ?, cpu = ?, ram = ?, disk = ?
      WHERE id = ?`)
      .run(targetPlan.name, targetPlan.cpu, targetPlan.ram, targetPlan.disk, existing.id);
    recordServiceEvent(
      db,
      existing.id,
      actorId,
      'status',
      existing.status,
      existing.status,
      `Đã nâng cấp gói từ ${existing.product_name} lên ${targetPlan.name} (${targetPlan.cpu} · ${targetPlan.ram} · ${targetPlan.disk})`,
      now,
    );
    return { serviceId: existing.id, isRenewal: true, isUpgrade: true, isTopup: false, creditedAmount: 0 };
  }
  if (existing) {
    if (existing.status === 'terminated') throw new Error('service terminated');
    const renewalMonths = invoiceMeta.term_months && invoiceMeta.term_months > 0 ? invoiceMeta.term_months : order.term_months;
    const expired = existing.expires_at <= now;
    const extensionStart = Math.max(existing.expires_at, now);
    const prior = db.query<{ period_start: number | null }, [string, string]>(
      'SELECT MAX(period_start) AS period_start FROM invoices WHERE order_id = ? AND id <> ?'
    ).get(order.id, invoiceId);
    const periodStart = Math.max(extensionStart, (prior?.period_start ?? 0) + 1);
    const anchor = expired ? periodStart : order.billing_anchor_at ?? order.created_at;
    const expiresAt = addBillingMonths(periodStart, renewalMonths, anchor);
    if (expiresAt <= periodStart) throw new Error('invalid billing period');
    db.query('UPDATE invoices SET period_start = ?, period_end = ? WHERE id = ?').run(periodStart, expiresAt, invoiceId);
    db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(expiresAt, existing.id);
    if (expired || order.billing_anchor_at === null) {
      db.query('UPDATE orders SET billing_anchor_at = ? WHERE id = ?').run(anchor, order.id);
    }
    recordServiceEvent(db, existing.id, actorId, 'renewal', existing.status, existing.status, `Đã gia hạn ${renewalMonths} tháng`, now);
    return { serviceId: existing.id, isRenewal: true, isUpgrade: false, isTopup: false, creditedAmount: 0 };
  }
  const periodStart = now;
  const periodEnd = addBillingMonths(periodStart, order.term_months, periodStart);
  if (periodEnd <= periodStart) throw new Error('invalid billing period');
  db.query('UPDATE orders SET billing_anchor_at = ? WHERE id = ?').run(periodStart, order.id);
  db.query('UPDATE invoices SET period_start = ?, period_end = ? WHERE id = ?').run(periodStart, periodEnd, invoiceId);
  const serviceId = randomUUID();
  db.query(`INSERT INTO services
    (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, selected_os, status, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
    .run(serviceId, order.id, order.account_id, order.product_name, order.kind, order.panel_type, order.location, order.cpu, order.ram, order.disk, order.selected_os ?? null, now, periodEnd);
  recordServiceEvent(db, serviceId, actorId, 'created', null, 'pending', sourceLabel, now);
  db.query("UPDATE orders SET status = 'provisioning' WHERE id = ?").run(order.id);
  return { serviceId, isRenewal: false, isUpgrade: false, isTopup: false, creditedAmount: 0 };
}

export function reviewPayment(invoiceId: string, adminId: number, approve: boolean, reviewNote = '') {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw new Error('invalid invoice');
  reviewNote = reviewNote.trim();
  if (!approve && (reviewNote.length < 4 || reviewNote.length > 240 || /[<>\r\n]/.test(reviewNote))) throw new Error('invalid review note');
  const db = database();
  const run = db.transaction(() => {
    const payment = db.query<{ id: string; account_id: number; order_id: string; amount: number; number: string; status: string; reference: string; product_id: string; product_name: string }, [string]>(`
      SELECT p.id, p.account_id, i.order_id, i.amount, i.number, p.status, p.reference, o.product_id, o.product_name
      FROM payments p JOIN invoices i ON i.id = p.invoice_id JOIN orders o ON o.id = i.order_id
      WHERE p.invoice_id = ? ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1
    `).get(invoiceId);
    if (!payment || payment.status !== 'pending') throw new Error('payment not pending');
    if (isLegacyDemoProduct(payment.product_id, payment.product_name) || payment.reference.startsWith('DEMO-')) throw new Error('legacy demo payment is read-only');
    const now = Date.now();
    db.query('UPDATE payments SET status = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ? AND status = \'pending\'')
      .run(approve ? 'confirmed' : 'rejected', now, adminId, payment.id);
    if (!approve) {
      db.query('INSERT INTO payment_review_notes (payment_id, note, created_at) VALUES (?, ?, ?)')
        .run(payment.id, reviewNote, now);
      return { accountId: payment.account_id, invoiceNumber: payment.number, amount: payment.amount, approved: false, serviceId: undefined as string | undefined, isRenewal: false };
    }
    const invoice = db.query<{ status: string }, [string]>('SELECT status FROM invoices WHERE id = ?').get(invoiceId);
    if (!invoice || invoice.status !== 'unpaid') throw new Error('invoice already settled');
    const transition = applyInvoicePaidTransition(db, { invoiceId, orderId: payment.order_id, actorId: adminId, now });
    return { accountId: payment.account_id, invoiceNumber: payment.number, amount: payment.amount, approved: true, serviceId: transition.serviceId, isRenewal: transition.isRenewal, isUpgrade: transition.isUpgrade, isTopup: transition.isTopup };
  });
  const outcome = run.immediate();
  if (outcome.approved && outcome.serviceId && !outcome.isRenewal) {
    void autoProvisionService(outcome.serviceId, adminId, false);
  } else if (outcome.approved && outcome.isTopup) {
    void emailCustomer(outcome.accountId, `Đã nạp ${new Intl.NumberFormat('vi-VN').format(outcome.amount)} ₫ vào Ví`, `Hóa đơn ${outcome.invoiceNumber} đã được xác nhận và cộng tiền vào Ví Micahost của bạn.`, '/customer/wallet/');
  } else if (outcome.approved && outcome.isUpgrade && outcome.serviceId) {
    void emailCustomer(outcome.accountId, `Đã nâng cấp dịch vụ qua ${outcome.invoiceNumber}`, `Hóa đơn nâng cấp ${outcome.invoiceNumber} đã được xác nhận. Cấu hình mới đã được áp dụng cho dịch vụ của bạn.`, `/customer/services/${outcome.serviceId}/`);
  }
  return outcome;
}

export function settleInvoiceAutomatically(input: {
  invoiceId: string;
  provider: 'sepay' | 'crypto' | 'paypal';
  externalId: string;
  reference: string;
  amountVnd: number;
  currency: string;
  amountDisplay: string;
  metadata?: Record<string, unknown>;
  rawPayload?: string;
  paypalOrderId?: string;
  providerAmountValue?: string;
}): { settled: boolean; reason?: string; accountId?: number; invoiceNumber?: string; serviceId?: string; isRenewal?: boolean } {
  if (!/^[0-9a-f-]{36}$/i.test(input.invoiceId)) return { settled: false, reason: 'invalid_invoice' };
  const externalId = input.externalId.trim().slice(0, 120);
  if (!externalId) return { settled: false, reason: 'missing_external_id' };
  if (!Number.isSafeInteger(input.amountVnd) || input.amountVnd <= 0) return { settled: false, reason: 'invalid_amount' };
  const db = database();
  const run = db.transaction(() => {
    const existingTx = db.query<{ id: string }, [string, string]>(
      'SELECT id FROM payment_gateway_transactions WHERE provider = ? AND external_id = ?'
    ).get(input.provider, externalId);
    if (existingTx) return { settled: false, reason: 'duplicate' };

    const invoice = db.query<{ id: string; order_id: string; account_id: number; number: string; amount: number; status: string; product_id: string; product_name: string }, [string]>(
      'SELECT i.id, i.order_id, i.account_id, i.number, i.amount, i.status, o.product_id, o.product_name FROM invoices i JOIN orders o ON o.id = i.order_id WHERE i.id = ?'
    ).get(input.invoiceId);
    if (!invoice) return { settled: false, reason: 'not_found' };
    if (isLegacyDemoProduct(invoice.product_id, invoice.product_name) || /^DEMO-/i.test(input.reference)) {
      return { settled: false, reason: 'legacy_demo', accountId: invoice.account_id, invoiceNumber: invoice.number };
    }
    if (input.provider === 'paypal') {
      const paypalOrderId = input.paypalOrderId?.trim() ?? '';
      const checkout = paypalOrderId
        ? db.query<{ invoice_id: string; account_id: number; invoice_amount: number; currency: string; status: string; capture_id: string | null; capture_value: string | null }, [string]>(
          'SELECT invoice_id, account_id, invoice_amount, currency, status, capture_id, capture_value FROM paypal_checkout_orders WHERE paypal_order_id = ?'
        ).get(paypalOrderId)
        : undefined;
      if (!checkout
        || checkout.invoice_id !== invoice.id
        || checkout.account_id !== invoice.account_id
        || checkout.invoice_amount !== invoice.amount
        || input.amountVnd !== invoice.amount
        || checkout.currency !== input.currency
        || checkout.status !== 'captured'
        || checkout.capture_id !== externalId
        || checkout.capture_value !== input.providerAmountValue) {
        return { settled: false, reason: 'paypal_order_unmatched', accountId: invoice.account_id, invoiceNumber: invoice.number };
      }
    }
    if (invoice.status !== 'unpaid') {
      return { settled: false, reason: 'already_settled', accountId: invoice.account_id, invoiceNumber: invoice.number };
    }
    if (input.amountVnd < invoice.amount) {
      return { settled: false, reason: 'underpaid', accountId: invoice.account_id, invoiceNumber: invoice.number };
    }

    const now = Date.now();
    db.query(`INSERT INTO payment_gateway_transactions
      (id, provider, external_id, invoice_id, currency, amount_display, raw_payload, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        randomUUID(),
        input.provider,
        externalId,
        invoice.id,
        input.currency.slice(0, 24),
        input.amountDisplay.slice(0, 64),
        (input.rawPayload ?? '{}').slice(0, 16000),
        now,
      );

    const pendingPayments = db.query<{ id: string; method: string; metadata: string | null }, [string]>(
      "SELECT id, method, metadata FROM payments WHERE invoice_id = ? AND status = 'pending'"
    ).all(invoice.id);
    const matchedCheckout = input.provider === 'crypto'
      ? pendingPayments.find((attempt) => {
        if (attempt.method !== 'crypto') return false;
        try {
          return JSON.parse(attempt.metadata ?? '{}').gateway === 'nowpayments';
        } catch {
          return false;
        }
      })
      : undefined;

    for (const attempt of pendingPayments) {
      if (attempt.id === matchedCheckout?.id) {
        db.query("UPDATE payments SET reference = ?, metadata = ?, status = 'confirmed', reviewed_at = ? WHERE id = ?")
          .run(input.reference.slice(0, 120), input.metadata ? JSON.stringify(input.metadata) : null, now, attempt.id);
      } else {
        db.query("UPDATE payments SET status = 'rejected', reviewed_at = ? WHERE id = ?").run(now, attempt.id);
      }
    }

    if (!matchedCheckout) {
      db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at, reviewed_at)
        VALUES (?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`)
        .run(
          randomUUID(),
          invoice.id,
          invoice.account_id,
          input.reference.slice(0, 120),
          input.provider,
          input.metadata ? JSON.stringify(input.metadata) : null,
          now,
          now,
        );
    }

    const providerLabel = input.provider === 'sepay' ? 'SePay' : input.provider === 'paypal' ? 'PayPal' : 'Crypto';
    const transition = applyInvoicePaidTransition(db, {
      invoiceId: invoice.id,
      orderId: invoice.order_id,
      actorId: null,
      now,
      sourceLabel: `Tự động xác nhận qua ${providerLabel}; dịch vụ chờ cấp phát`,
    });
    return { settled: true, accountId: invoice.account_id, invoiceNumber: invoice.number, serviceId: transition.serviceId, isRenewal: transition.isRenewal, isUpgrade: transition.isUpgrade, isTopup: transition.isTopup, creditedAmount: transition.creditedAmount };
  });
  const outcome = run.immediate();
  if (outcome.settled && outcome.serviceId && !outcome.isRenewal) {
    void autoProvisionService(outcome.serviceId, null, false);
  }
  if (outcome.settled && outcome.accountId && outcome.invoiceNumber) {
    const providerLabel = input.provider === 'sepay' ? 'SePay' : input.provider === 'paypal' ? 'PayPal' : 'Crypto';
    if (outcome.isTopup) {
      void emailCustomer(
        outcome.accountId,
        `Nạp ví thành công +${new Intl.NumberFormat('vi-VN').format(outcome.creditedAmount ?? input.amountVnd)} ₫`,
        `Hệ thống đã nhận ${input.amountDisplay} qua ${providerLabel} cho hóa đơn ${outcome.invoiceNumber} và cộng tiền trực tiếp vào Ví Micahost.`,
        '/customer/wallet/',
      );
    } else if (outcome.isUpgrade && outcome.serviceId) {
      void emailCustomer(
        outcome.accountId,
        `Nâng cấp dịch vụ thành công (${outcome.invoiceNumber})`,
        `Hệ thống đã nhận ${input.amountDisplay} qua ${providerLabel}. Cấu hình gói mới đã được áp dụng cho dịch vụ của bạn.`,
        `/customer/services/${outcome.serviceId}/`,
      );
    } else {
      void emailCustomer(
        outcome.accountId,
        `Đã xác nhận thanh toán ${outcome.invoiceNumber}`,
        `Hệ thống đã ghi nhận thanh toán (${input.amountDisplay}) qua ${providerLabel} cho hóa đơn ${outcome.invoiceNumber}. Dịch vụ đang được chuyển sang hàng đợi cấp phát.`,
        `/customer/invoices/${input.invoiceId}/`,
      );
    }
  }
  return outcome;
}

export function issueRenewalInvoices(now = Date.now(), leadDays = 7) {
  const lead = Math.max(0, Math.min(30, leadDays)) * 24 * 60 * 60 * 1000;
  const db = database();
  const due = db.query<ShopService & { account_id: number; term_months: number; monthly_price: number; billing_anchor_at: number }, [number, string]>(`
    SELECT s.*, o.term_months, o.monthly_price, COALESCE(o.billing_anchor_at, o.created_at) AS billing_anchor_at FROM services s JOIN orders o ON o.id = s.order_id
    LEFT JOIN service_preferences pref ON pref.service_id = s.id
    WHERE s.status = 'active' AND COALESCE(pref.auto_renew, 1) = 1 AND s.expires_at <= ? AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
      AND (s.panel_type <> 'vps' OR (s.proxmox_node IS NOT NULL AND s.proxmox_vmid IS NOT NULL) OR (s.docker_container_id IS NOT NULL AND s.infra_node_id IS NOT NULL) OR s.ip_address IS NOT NULL)
  `).all(now + lead, demoProductId);
  let issued = 0;
  const notifications: { accountId: number; invoiceId: string; number: string; amount: number }[] = [];
  const create = db.query(`INSERT OR IGNORE INTO invoices
    (id, order_id, account_id, number, amount, status, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, 'unpaid', ?, ?, ?)`);
  const run = db.transaction(() => {
    for (const service of due) {
      const start = service.expires_at;
      const end = addBillingMonths(start, service.term_months, service.billing_anchor_at);
      const amount = service.monthly_price * service.term_months;
      if (!Number.isSafeInteger(amount) || amount < 1) continue;
      const number = `MICA-${new Date(start).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().slice(0, 6).toUpperCase()}`;
      const previous = db.query<{ id: string; number: string; status: string }, [string, number]>(
        'SELECT id, number, status FROM invoices WHERE order_id = ? AND period_start = ?'
      ).get(service.order_id, start);
      if (previous?.status === 'cancelled') {
        /*
         * Cho mở lại hóa đơn nếu khách bật gia hạn trước ngày hết hạn.
         * Hóa đơn quá hạn đã đóng phải giữ nguyên trạng thái đã hủy.
         */
        if (service.expires_at <= now) continue;
        db.query("UPDATE invoices SET status = 'unpaid', due_at = ?, paid_at = NULL WHERE id = ?")
          .run(now + 24 * 60 * 60 * 1000, previous.id);
        snapshotInvoicePaymentDetails(db, previous.id);
        recordServiceEvent(db, service.id, null, 'renewal_invoice', service.status, service.status, `Đã mở lại hóa đơn gia hạn ${previous.number}`, now);
        issued++;
        notifications.push({ accountId: service.account_id, invoiceId: previous.id, number: previous.number, amount });
        continue;
      }
      const invoiceId = randomUUID();
      const result = create.run(invoiceId, service.order_id, service.account_id, number, amount, start, start, end);
      if (result.changes) {
        snapshotInvoicePaymentDetails(db, invoiceId);
        issued++;
        notifications.push({ accountId: service.account_id, invoiceId, number, amount });
        recordServiceEvent(db, service.id, null, 'renewal_invoice', service.status, service.status, `Đã tạo hóa đơn gia hạn ${number}`, now);
      }
    }
  });
  run.immediate();
  for (const item of notifications) {
    void emailCustomer(item.accountId, `Hóa đơn gia hạn ${item.number}`, `Hóa đơn gia hạn dịch vụ của bạn đã được tạo. Số tiền: ${new Intl.NumberFormat('vi-VN').format(item.amount)} ₫. Vui lòng thanh toán trước ngày đến hạn hiển thị trong tài khoản.`, `/customer/invoices/${item.invoiceId}/`);
  }
  return issued;
}

export function cancelStaleInvoices(now = Date.now(), graceDays = 3) {
  const grace = Math.max(1, Math.min(14, graceDays)) * 24 * 60 * 60 * 1000;
  const db = database();
  const run = db.transaction(() => {
    const stale = db.query<{ id: string; order_id: string; account_id: number; number: string }, [number]>(`
      UPDATE invoices SET status = 'cancelled'
      WHERE status = 'unpaid' AND due_at < ?
        AND NOT EXISTS (SELECT 1 FROM payments WHERE payments.invoice_id = invoices.id AND payments.status = 'pending')
      RETURNING id, order_id, account_id, number
    `).all(now - grace);
    return stale.map((invoice) => {
      const service = db.query<{ id: string }, [string]>(
        'SELECT id FROM services WHERE order_id = ?'
      ).get(invoice.order_id);
      if (!service) {
        releaseCouponReservation(db, invoice.order_id);
        db.query(`UPDATE orders SET status = 'cancelled' WHERE id = ?
          AND NOT EXISTS (SELECT 1 FROM services WHERE services.order_id = orders.id)`).run(invoice.order_id);
      }
      return { ...invoice, serviceId: service?.id ?? null };
    });
  });
  const cancelled = run.immediate();
  for (const invoice of cancelled) {
    const path = invoice.serviceId ? `/customer/services/${invoice.serviceId}/` : '/customer/order/';
    const next = invoice.serviceId
      ? 'Mở dịch vụ trong tài khoản nếu bạn muốn tạo hóa đơn gia hạn mới.'
      : 'Mở cửa hàng trong tài khoản nếu bạn vẫn muốn đặt gói dịch vụ.';
    void emailCustomer(invoice.account_id, `Hóa đơn ${invoice.number} đã quá hạn`, `Hóa đơn ${invoice.number} đã bị hủy vì quá hạn và không có giao dịch đang đối soát. ${next}`, path);
  }
  return cancelled.length;
}

let scheduler: ReturnType<typeof setInterval> | undefined;

export function startShopScheduler() {
  if (scheduler) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const authRecords = purgeExpiredAuthTokens();
      const issued = issueRenewalInvoices();
      const cancelled = cancelStaleInvoices();
      const suspended = suspendExpiredServices();
      const schedules = await runDueServerSchedules();
      if (issued || cancelled || suspended || authRecords || schedules) console.info(`shop: ${issued} renewal invoice(s), ${cancelled} expired invoice(s), ${suspended} suspended service(s), ${schedules} schedule(s), ${authRecords} expired auth record(s)`);
    } catch (error) {
      console.error('shop: renewal invoice run failed', error);
    } finally {
      running = false;
    }
  };
  void run();
  scheduler = setInterval(() => void run(), 15 * 60 * 1000);
  console.info('shop: billing scheduler started');
}

export function listCustomerServices(accountId: number) {
  return database().query<ShopService, [number]>(`SELECT s.*, o.ssh_public_key, (o.product_id = '${demoProductId}' OR o.product_name LIKE 'DEMO %') AS is_demo, COALESCE(pref.auto_renew, 1) AS auto_renew
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN service_preferences pref ON pref.service_id = s.id
    WHERE s.account_id = ? ORDER BY s.created_at DESC`).all(accountId);
}

export function getCustomerService(serviceId: string, accountId: number, isAdmin = false) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) return null;
  return database().query<ShopService, [string, number, number, string]>(`SELECT s.*, o.ssh_public_key FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.id = ? AND (? = 1 OR s.account_id = ?) AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'`).get(serviceId, isAdmin ? 1 : 0, accountId, demoProductId) ?? null;
}

export function getGameServerService(serviceId: string, accountId: number, isAdmin = false) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) return null;
  return database().query<ShopService, [string, number, number, string]>(`SELECT s.* FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.id = ? AND s.panel_type = 'game' AND (? = 1 OR s.account_id = ?) AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'`).get(serviceId, isAdmin ? 1 : 0, accountId, demoProductId) ?? null;
}

export function listCustomerServiceEvents(serviceId: string, accountId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) return [];
  return database().query<ServiceEvent, [string, number]>(`
    SELECT e.*, a.role AS actor_role FROM service_events e
    JOIN services s ON s.id = e.service_id
    LEFT JOIN accounts a ON a.id = e.actor_account_id
    WHERE e.service_id = ? AND s.account_id = ?
    ORDER BY e.created_at DESC, e.id DESC LIMIT 20
  `).all(serviceId, accountId);
}

export function listAdminServiceEvents(serviceId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) return [];
  return database().query<ServiceEvent, [string]>(`
    SELECT e.*, a.role AS actor_role FROM service_events e
    LEFT JOIN accounts a ON a.id = e.actor_account_id
    WHERE e.service_id = ? ORDER BY e.created_at DESC, e.id DESC LIMIT 20
  `).all(serviceId);
}

export function createExpiredRenewalInvoice(serviceId: string, accountId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  if (!isCheckoutAvailable()) throw new Error('checkout unavailable');

  const db = database();
  const now = Date.now();
  const run = db.transaction(() => {
    const service = db.query<ShopService & { account_id: number; term_months: number; monthly_price: number }, [string, number, string]>(`
      SELECT s.*, o.account_id, o.term_months, o.monthly_price
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ? AND o.account_id = ? AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
    `).get(serviceId, accountId, demoProductId);
    if (!service || service.status !== 'active' || service.expires_at > now) throw new Error('service unavailable');
    if (service.panel_type === 'vps' && (!service.proxmox_node || !service.proxmox_vmid) && !(service.docker_container_id && service.infra_node_id) && !service.ip_address) {
      throw new Error('VPS đang chờ khởi tạo xong nên chưa thể gia hạn.');
    }

    const open = db.query<{ id: string; number: string; amount: number }, [string]>(`
      SELECT id, number, amount FROM invoices WHERE order_id = ? AND status = 'unpaid'
      ORDER BY period_start DESC LIMIT 1
    `).get(service.order_id);
    if (open) return { ...open, created: false };

    const latest = db.query<{ period_start: number }, [string]>(
      'SELECT period_start FROM invoices WHERE order_id = ? ORDER BY period_start DESC LIMIT 1'
    ).get(service.order_id);
    const start = Math.max(now, service.expires_at, (latest?.period_start ?? 0) + 1);
    const end = addBillingMonths(start, service.term_months, start);
    const amount = service.monthly_price * service.term_months;
    if (!Number.isSafeInteger(amount) || amount < 1) throw new Error('invalid amount');

    const id = randomUUID();
    const number = `MICA-${new Date(start).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().slice(0, 6).toUpperCase()}`;
    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, due_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'unpaid', ?, ?, ?)`)
      .run(id, service.order_id, accountId, number, amount, now + 24 * 60 * 60 * 1000, start, end);
    snapshotInvoicePaymentDetails(db, id);
    recordServiceEvent(db, serviceId, accountId, 'renewal_invoice', service.status, service.status, `Đã tạo hóa đơn gia hạn ${number}`, now);
    return { id, number, amount, created: true };
  });

  return run.immediate();
}

export function setServiceAutoRenewal(serviceId: string, accountId: number, enabled: boolean) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const db = database();
  const run = db.transaction(() => {
    const service = db.query<{ order_id: string; status: string; expires_at: number; panel_type: string; proxmox_node: string | null; proxmox_vmid: number | null; docker_container_id: string | null; infra_node_id: string | null; ip_address: string | null; product_id: string; product_name: string }, [string, number]>(`
      SELECT s.order_id, s.status, s.expires_at, s.panel_type, s.proxmox_node, s.proxmox_vmid, s.docker_container_id, s.infra_node_id, s.ip_address, o.product_id, o.product_name
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ? AND s.account_id = ?
    `).get(serviceId, accountId);
    if (!service || service.status !== 'active' || isLegacyDemoProduct(service.product_id, service.product_name)) throw new Error('service unavailable');
    if (enabled && service.panel_type === 'vps' && (!service.proxmox_node || !service.proxmox_vmid) && !(service.docker_container_id && service.infra_node_id) && !service.ip_address) {
      throw new Error('VPS đang chờ khởi tạo xong nên chưa thể bật gia hạn tự động.');
    }

    const now = Date.now();
    if (!enabled) {
      const renewal = db.query<{ id: string; number: string; payment_pending: number }, [string, number]>(`
        SELECT i.id, i.number, EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.status = 'pending') AS payment_pending
        FROM invoices i WHERE i.order_id = ? AND i.status = 'unpaid' AND i.period_start >= ?
        ORDER BY i.period_start LIMIT 1
      `).get(service.order_id, service.expires_at);
      if (renewal?.payment_pending) throw new Error('payment pending');
      if (renewal) {
        db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'").run(renewal.id);
        recordServiceEvent(db, serviceId, accountId, 'renewal_invoice', null, null, `Đã hủy hóa đơn gia hạn ${renewal.number}`, now);
      }
    }

    db.query(`INSERT INTO service_preferences (service_id, auto_renew, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(service_id) DO UPDATE SET auto_renew = excluded.auto_renew, updated_at = excluded.updated_at`)
      .run(serviceId, enabled ? 1 : 0, now);
  });
  run.immediate();
}

export function listAdminServices() {
  return database().query<ShopService, []>(`SELECT s.*, a.email, o.ssh_public_key, o.ptero_databases, o.ptero_allocations, o.ptero_backups, (o.product_id = '${demoProductId}' OR o.product_name LIKE 'DEMO %') AS is_demo,
    (SELECT status FROM proxmox_provision_jobs p WHERE p.service_id = s.id ORDER BY p.created_at DESC LIMIT 1) AS provision_job_status,
    (SELECT phase FROM proxmox_provision_jobs p WHERE p.service_id = s.id ORDER BY p.created_at DESC LIMIT 1) AS provision_job_phase,
    (SELECT task_id FROM proxmox_provision_jobs p WHERE p.service_id = s.id ORDER BY p.created_at DESC LIMIT 1) AS provision_task_id,
    (SELECT error FROM proxmox_provision_jobs p WHERE p.service_id = s.id ORDER BY p.created_at DESC LIMIT 1) AS provision_error
    FROM services s JOIN accounts a ON a.id = s.account_id JOIN orders o ON o.id = s.order_id
    ORDER BY CASE s.status WHEN 'pending' THEN 0 WHEN 'provisioning' THEN 1 ELSE 2 END, s.created_at`).all();
}

type ServiceConnectionInput = {
  hostname: string;
  ipAddress: string;
  managementUrl: string;
  sshUsername?: string;
  sshPort?: string | number;
  proxmoxNode?: string;
  proxmoxVmid?: string | number;
  infraDriver?: string;
  infraNodeId?: string;
  dockerContainerId?: string;
  dockerImage?: string;
  workspaceRoot?: string;
};

function cleanWorkspaceRoot(value?: string) {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  if (raw.length > 160 || /[\u0000-\u001f]/.test(raw) || !raw.startsWith('/') || /(?:^|\/)\.\.(?:\/|$)/.test(raw)) {
    throw new Error('invalid workspace root');
  }
  return raw === '/' ? '/' : raw.replace(/\/+$/, '');
}

function serviceConnection(fields: ServiceConnectionInput, allowMissingAddress = false) {
  const hostname = fields.hostname.trim().toLowerCase();
  const ipAddress = fields.ipAddress.trim();
  const managementUrl = fields.managementUrl.trim();
  const sshUsername = (fields.sshUsername ?? '').trim().toLowerCase();
  const sshPortText = String(fields.sshPort ?? '').trim();
  const sshPort = sshPortText ? Number(sshPortText) : null;
  const proxmoxNode = (fields.proxmoxNode ?? '').trim();
  const proxmoxVmidText = String(fields.proxmoxVmid ?? '').trim();
  const proxmoxVmid = proxmoxVmidText ? Number(proxmoxVmidText) : null;
  const dockerContainerId = (fields.dockerContainerId ?? '').trim();
  const dockerImage = (fields.dockerImage ?? '').trim();
  const workspaceRoot = cleanWorkspaceRoot(fields.workspaceRoot);
  const rawDriver = (fields.infraDriver ?? '').trim().toLowerCase();
  const infraNodeId = (fields.infraNodeId ?? '').trim() || null;

  if (hostname && !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/i.test(hostname)) throw new Error('invalid hostname');
  if (ipAddress && isIP(ipAddress) === 0) throw new Error('invalid IP');
  if (!allowMissingAddress && !ipAddress && !hostname) throw new Error('missing address');
  if (managementUrl) {
    const url = new URL(managementUrl);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid management URL');
  }
  if (sshUsername && !/^[a-z_][a-z0-9_-]{0,31}$/.test(sshUsername)) throw new Error('invalid SSH username');
  if (sshPortText && (!Number.isInteger(sshPort) || sshPort! < 1 || sshPort! > 65535)) throw new Error('invalid SSH port');
  if (!proxmoxNode && proxmoxVmidText) throw new Error('incomplete Proxmox mapping');
  if (proxmoxNode && !/^[a-z0-9_.-]{1,64}$/i.test(proxmoxNode)) throw new Error('invalid Proxmox node');
  if (proxmoxVmidText && (!Number.isInteger(proxmoxVmid) || proxmoxVmid! < 100 || proxmoxVmid! > 999999999)) throw new Error('invalid Proxmox VMID');
  if (dockerContainerId && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(dockerContainerId)) throw new Error('invalid Docker container ID');
  if (dockerImage.length > 180 || /[\u0000-\u001f]/.test(dockerImage)) throw new Error('invalid Docker image');
  if (infraNodeId && !/^[0-9a-f-]{36}$/i.test(infraNodeId)) throw new Error('invalid infra node');

  const infraDriver = rawDriver === 'docker' || (rawDriver !== 'proxmox' && rawDriver !== 'manual' && dockerContainerId)
    ? 'docker'
    : rawDriver === 'proxmox' || (rawDriver !== 'manual' && proxmoxNode && proxmoxVmid)
      ? 'proxmox'
      : rawDriver === 'manual'
        ? 'manual'
        : null;

  return {
    hostname,
    ipAddress,
    managementUrl,
    sshUsername: sshUsername || null,
    sshPort: sshUsername ? sshPort ?? 22 : null,
    proxmoxNode: proxmoxNode || null,
    proxmoxVmid,
    infraDriver,
    infraNodeId,
    dockerContainerId: dockerContainerId || null,
    dockerImage: dockerImage || null,
    workspaceRoot,
  };
}

export function activateService(serviceId: string, fields: ServiceConnectionInput, adminId: number | null, pterodactylIdentifier = '', hostingUsername = '') {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const pterodactylId = pterodactylIdentifier.trim();
  const directAdminUsername = hostingUsername.trim().toLowerCase();
  if (pterodactylId && !/^[a-z0-9-]{8,64}$/i.test(pterodactylId)) throw new Error('invalid server identifier');
  if (directAdminUsername && !/^[a-z][a-z0-9]{3,7}$/.test(directAdminUsername)) throw new Error('invalid hosting username');
  const connection = serviceConnection(fields, Boolean(pterodactylId));

  const db = database();
  const run = db.transaction(() => {
    const service = db.query<{ status: string; kind: string; panel_type: string; order_id: string; product_name: string; product_id: string; activated_at: number | null; location: string }, [string]>(
      'SELECT s.status, s.kind, s.panel_type, s.order_id, s.product_name, o.product_id, s.activated_at, s.location FROM services s JOIN orders o ON o.id = s.order_id WHERE s.id = ?'
    ).get(serviceId);
    if (!service || !['pending', 'provisioning', 'failed', 'active'].includes(service.status)) throw new Error('service unavailable');
    if (isLegacyDemoProduct(service.product_id, service.product_name)) throw new Error('legacy demo service is read-only');
    if (service.kind !== 'vps' && connection.sshUsername) throw new Error('SSH is only available for VPS');
    if (service.panel_type === 'vps' && (!connection.proxmoxNode || !connection.proxmoxVmid) && !connection.ipAddress && !connection.hostname) {
      throw new Error('Cần nhập địa chỉ IP/Hostname hoặc gắn Proxmox Node và VMID trước khi kích hoạt.');
    }
    if (service.panel_type === 'game' && !pterodactylId) throw new Error('Pterodactyl server is required');
    if (pterodactylId && service.panel_type !== 'game') throw new Error('Pterodactyl is only available for game servers');
    if (directAdminUsername && service.panel_type !== 'web') throw new Error('DirectAdmin is only available for hosting');

    const now = Date.now();
    if (service.activated_at === null) {
      /* Hạn thuê bắt đầu khi máy được cấp để thời gian chờ thao tác không trừ vào gói. */
      const order = db.query<{ term_months: number }, [string]>(
        'SELECT term_months FROM orders WHERE id = ?'
      ).get(service.order_id);
      if (!order) throw new Error('order missing');
      const periodEnd = addBillingMonths(now, order.term_months, now);
      const invoice = db.query<{ id: string }, [string]>(
        "SELECT id FROM invoices WHERE order_id = ? AND status = 'paid' ORDER BY paid_at LIMIT 1"
      ).get(service.order_id);
      if (invoice) db.query('UPDATE invoices SET period_start = ?, period_end = ? WHERE id = ?')
        .run(now, periodEnd, invoice.id);
      db.query('UPDATE orders SET billing_anchor_at = ? WHERE id = ?').run(now, service.order_id);
      db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(periodEnd, serviceId);
    }

    db.query("UPDATE services SET status = 'active', status_note = NULL, pterodactyl_identifier = COALESCE(?, pterodactyl_identifier), hosting_username = COALESCE(?, hosting_username), hostname = ?, ip_address = ?, management_url = ?, ssh_username = ?, ssh_port = ?, proxmox_node = ?, proxmox_vmid = ?, infra_driver = ?, infra_node_id = ?, docker_container_id = ?, docker_image = ?, workspace_root = ?, activated_at = COALESCE(activated_at, ?) WHERE id = ?")
      .run(pterodactylId || null, directAdminUsername || null, connection.hostname || null, connection.ipAddress || null, connection.managementUrl || null, connection.sshUsername, connection.sshPort, connection.proxmoxNode, connection.proxmoxVmid, connection.infraDriver, connection.infraNodeId, connection.dockerContainerId, connection.dockerImage, connection.workspaceRoot, now, serviceId);
    if (service.kind === 'vps') {
      const targetNode = connection.infraNodeId ? getInfraNode(connection.infraNodeId) : selectBestNatNode(service.location);
      if (targetNode && targetNode.enabled === 1 && targetNode.nat_enabled === 1) {
        allocateNatBlockOnNode(db, targetNode, serviceId);
      }
    }
    syncServiceIpAssignment(db, serviceId, connection.ipAddress || null, { location: service.location, node: connection.proxmoxNode });
    db.query("UPDATE orders SET status = 'active' WHERE id = ?").run(service.order_id);
    const detail = service.panel_type === 'game' ? ' và liên kết Pterodactyl' : directAdminUsername ? ' và tạo tài khoản DirectAdmin' : '';
    recordServiceEvent(db, serviceId, adminId, 'status', service.status, 'active', `Đã cấp phát ${service.product_name}${detail}`, now);
  });
  run.immediate();
}

export function updateServiceConnection(serviceId: string, fields: ServiceConnectionInput, adminId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const connection = serviceConnection(fields);
  const db = database();
  const run = db.transaction(() => {
    const service = db.query<{ kind: string; status: string; location: string }, [string]>('SELECT kind, status, location FROM services WHERE id = ?').get(serviceId);
    if (!service || service.kind !== 'vps' || !['active', 'suspended'].includes(service.status)) throw new Error('service unavailable');
    if (service.status === 'active' && (!connection.proxmoxNode || !connection.proxmoxVmid)) {
      throw new Error('VPS đang hoạt động phải được liên kết với một VM Proxmox.');
    }
    db.query('UPDATE services SET hostname = ?, ip_address = ?, management_url = ?, ssh_username = ?, ssh_port = ?, proxmox_node = ?, proxmox_vmid = ?, infra_driver = ?, infra_node_id = ?, docker_container_id = ?, docker_image = ?, workspace_root = ? WHERE id = ?')
      .run(connection.hostname || null, connection.ipAddress || null, connection.managementUrl || null, connection.sshUsername, connection.sshPort, connection.proxmoxNode, connection.proxmoxVmid, connection.infraDriver, connection.infraNodeId, connection.dockerContainerId, connection.dockerImage, connection.workspaceRoot, serviceId);
    syncServiceIpAssignment(db, serviceId, connection.ipAddress || null, { location: service.location, node: connection.proxmoxNode });
    recordServiceEvent(db, serviceId, adminId, 'status', service.status, service.status, 'Đã cập nhật thông tin kết nối', Date.now());
  });
  run.immediate();
}

export function setPterodactylServerIdentifier(serviceId: string, identifier: string, adminId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const value = identifier.trim();
  if (value && !/^[a-z0-9-]{8,64}$/i.test(value)) throw new Error('invalid server identifier');
  const db = database();
  const service = db.query<{ panel_type: string; status: string; product_id: string; product_name: string }, [string]>(
    'SELECT s.panel_type, s.status, o.product_id, s.product_name FROM services s JOIN orders o ON o.id = s.order_id WHERE s.id = ?'
  ).get(serviceId);
  if (!service || service.panel_type !== 'game' || service.status === 'terminated' || isLegacyDemoProduct(service.product_id, service.product_name)) throw new Error('service unavailable');
  db.query('UPDATE services SET pterodactyl_identifier = ? WHERE id = ?').run(value || null, serviceId);
  recordServiceEvent(db, serviceId, adminId, 'status', service.status, service.status, value ? 'Đã liên kết máy chủ Pterodactyl' : 'Đã gỡ liên kết Pterodactyl', Date.now());
}

export function setServiceStatus(serviceId: string, status: 'active' | 'suspended' | 'terminated' | 'failed' | 'provisioning', adminId: number, customerNote = '') {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const db = database();
  const run = db.transaction(() => {
    const before = db.query<{ status: string; product_name: string; panel_type: string; proxmox_node: string | null; proxmox_vmid: number | null }, [string]>(
      'SELECT status, product_name, panel_type, proxmox_node, proxmox_vmid FROM services WHERE id = ?'
    ).get(serviceId);
    if (!before) throw new Error('service unavailable');
    if (before.status === status) return false;
    if (status === 'active' && before.panel_type === 'vps' && (!before.proxmox_node || !before.proxmox_vmid)) {
      throw new Error('Cần gắn VPS với Proxmox Node và VMID trước khi kích hoạt.');
    }
    customerNote = customerNote.trim();
    if (customerNote.length > 240 || (customerNote && (customerNote.length < 4 || /[<>\r\n]/.test(customerNote)))) throw new Error('invalid status note');
    const service = db.query<{ order_id: string }, [string, string, string, string, string, string, string]>(`
      UPDATE services SET status = ? WHERE id = ? AND (
        (? = 'active' AND status = 'suspended') OR
        (? = 'suspended' AND status = 'active') OR
        (? = 'terminated' AND status IN ('active', 'suspended')) OR
        (? = 'failed' AND status IN ('pending', 'provisioning')) OR
        (? = 'provisioning' AND status IN ('pending', 'failed'))
      ) RETURNING order_id
    `).get(status, serviceId, status, status, status, status, status);
    if (!service) throw new Error('service unavailable');
    if (status !== 'suspended') {
      db.query('UPDATE orders SET status = ? WHERE id = ?').run(status === 'terminated' ? 'cancelled' : status, service.order_id);
    }
    const statusNotes = { active: 'Dịch vụ đã được khôi phục', suspended: 'Dịch vụ đang tạm ngưng', terminated: 'Dịch vụ đã chấm dứt', failed: 'Chưa thể cấp phát máy chủ', provisioning: 'Tiếp tục xử lý cấp phát' };
    const eventNote = customerNote ? `${before.product_name}: ${customerNote}` : `${before.product_name}: ${statusNotes[status]}`;
    recordServiceEvent(db, serviceId, adminId, 'status', before.status, status, eventNote, Date.now());
    if (status === 'terminated') {
      const now = Date.now();
      syncServiceIpAssignment(db, serviceId, null);
      db.query(`UPDATE payments SET status = 'rejected', reviewed_at = ?, reviewed_by = ?
        WHERE status = 'pending' AND invoice_id IN (SELECT id FROM invoices WHERE order_id = ? AND status = 'unpaid')`)
        .run(now, adminId, service.order_id);
      db.query("UPDATE invoices SET status = 'cancelled' WHERE order_id = ? AND status = 'unpaid'").run(service.order_id);
    }
    return true;
  });
  return run.immediate();
}

export function updateServiceDisplayName(serviceId: string, accountId: number, displayName: string) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const clean = displayName.trim().replace(/\s+/g, ' ');
  if (clean.length > 60 || /[<>\r\n]/.test(clean)) throw new Error('invalid display name');
  if (clean && clean.length < 2) throw new Error('invalid display name');
  const db = database();
  const run = db.transaction(() => {
    const existing = db.query<{ status: string; product_name: string }, [string, number]>(
      'SELECT status, product_name FROM services WHERE id = ? AND account_id = ?'
    ).get(serviceId, accountId);
    if (!existing || existing.status === 'terminated') throw new Error('service unavailable');
    db.query('UPDATE services SET display_name = ? WHERE id = ? AND account_id = ?')
      .run(clean || null, serviceId, accountId);
    recordServiceEvent(
      db,
      serviceId,
      accountId,
      'status',
      existing.status,
      existing.status,
      clean ? `Đổi tên hiển thị máy chủ thành "${clean}"` : `Đặt lại tên mặc định (${existing.product_name})`,
      Date.now(),
    );
  });
  run.immediate();
}

export function updateServiceSshPublicKey(serviceId: string, accountId: number, sshPublicKeyInput: string) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const normalized = normalizeSshPublicKey(sshPublicKeyInput);
  const db = database();
  const run = db.transaction(() => {
    const existing = db.query<{ order_id: string; kind: string; status: string }, [string, number]>(
      'SELECT order_id, kind, status FROM services WHERE id = ? AND account_id = ?'
    ).get(serviceId, accountId);
    if (!existing || existing.kind !== 'vps' || existing.status === 'terminated') throw new Error('service unavailable');
    db.query('UPDATE orders SET ssh_public_key = ? WHERE id = ?').run(normalized || null, existing.order_id);
    recordServiceEvent(
      db,
      serviceId,
      accountId,
      'status',
      existing.status,
      existing.status,
      normalized ? 'Đã cập nhật SSH public key trong hồ sơ dịch vụ' : 'Đã xóa SSH public key khỏi hồ sơ dịch vụ',
      Date.now(),
    );
  });
  run.immediate();
}

export function updateServiceSelectedOs(serviceId: string, accountId: number, selectedOsInput: string, isAdmin = false) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const selectedOs = selectedOsInput.trim();
  if (!VPS_OS_OPTIONS.includes(selectedOs as (typeof VPS_OS_OPTIONS)[number])) {
    throw new Error('Hệ điều hành không thuộc danh sách hỗ trợ.');
  }
  const db = database();
  const run = db.transaction(() => {
    const existing = isAdmin
      ? db.query<{ order_id: string; kind: string; status: string; account_id: number }, [string]>(
          'SELECT order_id, kind, status, account_id FROM services WHERE id = ?'
        ).get(serviceId)
      : db.query<{ order_id: string; kind: string; status: string; account_id: number }, [string, number]>(
          'SELECT order_id, kind, status, account_id FROM services WHERE id = ? AND account_id = ?'
        ).get(serviceId, accountId);
    if (!existing || existing.kind !== 'vps' || existing.status === 'terminated') {
      throw new Error('Dịch vụ không thể cài lại hệ điều hành.');
    }
    db.query('UPDATE services SET selected_os = ? WHERE id = ?').run(selectedOs, serviceId);
    db.query('UPDATE orders SET selected_os = ? WHERE id = ?').run(selectedOs, existing.order_id);
    recordServiceEvent(
      db,
      serviceId,
      accountId,
      'status',
      existing.status,
      existing.status,
      `Yêu cầu cài lại hệ điều hành: ${selectedOs}`,
      Date.now(),
    );
  });
  run.immediate();
}

export function recordPanelOperation(serviceId: string, accountId: number, note: string) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) return;
  const cleanNote = note.trim().slice(0, 240);
  if (!cleanNote) return;
  const db = database();
  const existing = db.query<{ status: string }, [string, number]>(
    'SELECT status FROM services WHERE id = ? AND account_id = ?'
  ).get(serviceId, accountId);
  if (!existing) return;
  recordServiceEvent(db, serviceId, accountId, 'status', existing.status, existing.status, cleanNote, Date.now());
}

export async function queueProxmoxProvision(
  serviceId: string,
  adminId: number,
  input: ProvisionProxmoxVmInput,
  allowRebuild = false,
  claimedProvision = false,
): Promise<ProxmoxPowerTask> {
  const safeInput = validateProxmoxProvisionInput(input);
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('Dịch vụ cần cấp phát không hợp lệ.');
  const db = database();
  const jobId = randomUUID();
  const now = Date.now();
  const allowedStatuses = allowRebuild
    ? ['pending', 'failed', 'active', 'suspended']
    : claimedProvision ? ['provisioning'] : ['pending', 'failed'];
  const reserve = db.transaction(() => {
    const service = db.query<{ status: ShopService['status']; kind: string; order_id: string; account_id: number }, [string]>(
      'SELECT status, kind, order_id, account_id FROM services WHERE id = ?'
    ).get(serviceId);
    if (!service || service.kind !== 'vps' || !allowedStatuses.includes(service.status)) {
      throw new Error('Dịch vụ không còn chờ cấp phát.');
    }
    const current = db.query<{ id: string }, [string]>(
      "SELECT id FROM proxmox_provision_jobs WHERE service_id = ? AND status IN ('starting', 'running') LIMIT 1"
    ).get(serviceId);
    if (current) throw new Error('Dịch vụ này đã có task Proxmox đang xử lý.');

    db.query(`INSERT INTO proxmox_provision_jobs
      (id, service_id, actor_account_id, node, vmid, phase, task_id, input_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'clone', NULL, ?, 'starting', ?, ?)`)
      .run(jobId, serviceId, adminId, safeInput.node, safeInput.newVmid, JSON.stringify(safeInput), now, now);
    db.query(`UPDATE services SET status = 'provisioning', hostname = ?, ip_address = CASE WHEN ? = 1 THEN ip_address ELSE NULL END,
      ssh_username = ?, ssh_port = COALESCE(ssh_port, 22), proxmox_node = ?, proxmox_vmid = ? WHERE id = ?`)
      .run(safeInput.hostname, allowRebuild ? 1 : 0, safeInput.sshUsername ?? null, safeInput.node, safeInput.newVmid, serviceId);
    db.query("UPDATE orders SET status = 'provisioning' WHERE id = ?").run(service.order_id);
    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'status',
      service.status,
      'provisioning',
      `Đã gửi yêu cầu clone VM Proxmox ${safeInput.node} · VMID ${safeInput.newVmid}`,
      now,
    );
  });
  reserve.immediate();

  try {
    const task = await startProxmoxVmClone(safeInput);
    db.query("UPDATE proxmox_provision_jobs SET task_id = ?, status = 'running', updated_at = ? WHERE id = ? AND status = 'starting'")
      .run(task.taskId, Date.now(), jobId);
    return task;
  } catch (error) {
    failProxmoxProvisionJob(jobId, error instanceof Error ? error.message : 'Không thể tạo task clone Proxmox.');
    throw error;
  }
}

function failProxmoxProvisionJob(jobId: string, reason: string) {
  const db = database();
  const note = reason.trim().slice(0, 240) || 'Task cấp phát Proxmox thất bại.';
  const run = db.transaction(() => {
    const job = db.query<ProxmoxProvisionJob, [string]>(
      "SELECT * FROM proxmox_provision_jobs WHERE id = ? AND status IN ('starting', 'running')"
    ).get(jobId);
    if (!job) return;
    db.query("UPDATE proxmox_provision_jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
      .run(note, Date.now(), jobId);
    const service = db.query<{ status: ShopService['status']; order_id: string }, [string]>(
      'SELECT status, order_id FROM services WHERE id = ?'
    ).get(job.service_id);
    if (!service || service.status !== 'provisioning') return;
    db.query("UPDATE services SET status = 'failed' WHERE id = ?").run(job.service_id);
    db.query("UPDATE orders SET status = 'failed' WHERE id = ?").run(service.order_id);
    recordServiceEvent(
      db,
      job.service_id,
      job.actor_account_id,
      'status',
      'provisioning',
      'failed',
      `Task Proxmox ${job.phase} thất bại · ${note}`,
      Date.now(),
    );
  });
  run.immediate();
}

async function processProxmoxProvisionJob(job: ProxmoxProvisionJob) {
  if (!job.task_id) {
    if (Date.now() - job.updated_at > 5 * 60 * 1000) {
      failProxmoxProvisionJob(job.id, 'Không lưu được mã task Proxmox. Kiểm tra task trên node trước khi cấp phát lại.');
    }
    return;
  }

  let task: Awaited<ReturnType<typeof getProxmoxTaskStatus>>;
  try {
    task = await getProxmoxTaskStatus(job.node, job.task_id);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Không đọc được trạng thái task Proxmox.';
    if (/từ chối xác thực|chưa có đủ quyền|không tìm thấy tài nguyên|từ chối yêu cầu \(HTTP 4\d\d\)/i.test(message)) {
      failProxmoxProvisionJob(job.id, message);
    } else {
      database().query("UPDATE proxmox_provision_jobs SET error = ?, updated_at = ? WHERE id = ? AND status = 'running'")
        .run(message.slice(0, 240), Date.now(), job.id);
      console.error(`proxmox: không đọc được task ${job.task_id}`, error);
    }
    return;
  }
  if (job.error) database().query("UPDATE proxmox_provision_jobs SET error = NULL, updated_at = ? WHERE id = ? AND status = 'running'")
    .run(Date.now(), job.id);
  if (task.status === 'running') return;
  if (task.exitstatus !== 'OK') {
    failProxmoxProvisionJob(job.id, `Task Proxmox kết thúc với trạng thái ${task.exitstatus || 'không rõ'}.`);
    return;
  }

  try {
    const input = validateProxmoxProvisionInput(JSON.parse(job.input_json) as ProvisionProxmoxVmInput);
    if (job.phase === 'clone') {
      await configureProxmoxVmFromTemplate(input);
      if (input.startAfterCreate) {
        database().query("UPDATE proxmox_provision_jobs SET phase = 'start', task_id = NULL, status = 'starting', updated_at = ? WHERE id = ? AND status = 'running'")
          .run(Date.now(), job.id);
        const startTask = await runProxmoxPowerAction(job.node, job.vmid, 'start');
        database().query("UPDATE proxmox_provision_jobs SET task_id = ?, status = 'running', updated_at = ? WHERE id = ? AND status = 'starting'")
          .run(startTask.taskId, Date.now(), job.id);
        return;
      }
    }

    let ipAddress = input.ipCidr && input.ipCidr.toLowerCase() !== 'dhcp' ? input.ipCidr.split('/')[0] : undefined;
    if (!ipAddress && input.startAfterCreate) {
      ipAddress = await getProxmoxVmAgentIp(job.node, job.vmid);
    }
    attachProxmoxProvisionedVm(job.service_id, job.actor_account_id, {
      proxmoxNode: job.node,
      proxmoxVmid: job.vmid,
      hostname: input.hostname,
      ipAddress,
      sshUsername: input.sshUsername,
      started: input.startAfterCreate,
    }, job.id);
  } catch (error) {
    failProxmoxProvisionJob(job.id, error instanceof Error ? error.message : 'Không hoàn tất được cấu hình Proxmox.');
  }
}

let proxmoxProvisionTimer: ReturnType<typeof setInterval> | undefined;
let processingProxmoxJobs = false;

export function startProxmoxProvisionScheduler() {
  if (proxmoxProvisionTimer) return;
  const run = async () => {
    if (processingProxmoxJobs || !proxmoxConfigured()) return;
    processingProxmoxJobs = true;
    try {
      const jobs = database().query<ProxmoxProvisionJob, []>(
        "SELECT * FROM proxmox_provision_jobs WHERE status IN ('starting', 'running') ORDER BY created_at LIMIT 20"
      ).all();
      for (const job of jobs) await processProxmoxProvisionJob(job);
    } catch (error) {
      console.error('proxmox: provisioning queue failed', error);
    } finally {
      processingProxmoxJobs = false;
    }
  };
  void run();
  proxmoxProvisionTimer = setInterval(() => void run(), 5000);
}

export function attachProxmoxProvisionedVm(
  serviceId: string,
  adminId: number,
  fields: { proxmoxNode: string; proxmoxVmid: number; hostname: string; ipAddress?: string; sshUsername?: string; started?: boolean },
  provisionJobId?: string,
) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const db = database();
  const run = db.transaction(() => {
    const service = db.query<{ status: string; kind: string; order_id: string; product_name: string; activated_at: number | null }, [string]>(
      'SELECT status, kind, order_id, product_name, activated_at FROM services WHERE id = ?'
    ).get(serviceId);
    if (!service || service.kind !== 'vps' || !['pending', 'provisioning', 'failed'].includes(service.status)) {
      throw new Error('service unavailable');
    }
    const cleanHost = fields.hostname.trim().toLowerCase();
    const cleanIp = (fields.ipAddress ?? '').trim().split('/')[0];
    if (cleanIp && isIP(cleanIp) === 0) throw new Error('invalid IP');
    const cleanUser = (fields.sshUsername ?? '').trim().toLowerCase() || null;
    const now = Date.now();
    const started = fields.started !== false;
    const nextStatus = cleanIp && started ? 'active' : 'provisioning';

    if (nextStatus === 'active' && service.activated_at === null) {
      const order = db.query<{ term_months: number }, [string]>('SELECT term_months FROM orders WHERE id = ?').get(service.order_id);
      if (!order) throw new Error('order missing');
      const periodEnd = addBillingMonths(now, order.term_months, now);
      const invoice = db.query<{ id: string }, [string]>(
        "SELECT id FROM invoices WHERE order_id = ? AND status = 'paid' ORDER BY paid_at LIMIT 1"
      ).get(service.order_id);
      if (invoice) db.query('UPDATE invoices SET period_start = ?, period_end = ? WHERE id = ?').run(now, periodEnd, invoice.id);
      db.query('UPDATE orders SET billing_anchor_at = ? WHERE id = ?').run(now, service.order_id);
      db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(periodEnd, serviceId);
    }

    db.query(`UPDATE services SET status = ?, status_note = CASE WHEN ? = 'active' THEN NULL ELSE status_note END, hostname = ?, ip_address = ?, ssh_username = COALESCE(?, ssh_username),
      ssh_port = COALESCE(ssh_port, 22), proxmox_node = ?, proxmox_vmid = ?,
      activated_at = CASE WHEN ? = 'active' THEN COALESCE(activated_at, ?) ELSE activated_at END
      WHERE id = ?`)
      .run(nextStatus, nextStatus, nextStatus === 'active' ? cleanHost || null : null, cleanIp || null, cleanUser, fields.proxmoxNode, fields.proxmoxVmid, nextStatus, now, serviceId);
    if (cleanIp) {
      const loc = db.query<{ location: string }, [string]>('SELECT location FROM services WHERE id = ?').get(serviceId)?.location ?? '';
      syncServiceIpAssignment(db, serviceId, cleanIp, { location: loc, node: fields.proxmoxNode });
    }
    db.query('UPDATE orders SET status = ? WHERE id = ?').run(nextStatus, service.order_id);
    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'status',
      service.status,
      nextStatus,
      nextStatus === 'active'
        ? `Đã cấp phát VPS Proxmox ${fields.proxmoxNode} · VMID ${fields.proxmoxVmid}`
        : started
          ? `Đã tạo VM Proxmox ${fields.proxmoxNode} · VMID ${fields.proxmoxVmid}; chờ nhập địa chỉ kết nối`
          : `Đã tạo VM Proxmox ${fields.proxmoxNode} · VMID ${fields.proxmoxVmid} và giữ máy tắt theo lựa chọn`,
      now,
    );
    if (provisionJobId) {
      const result = db.query(`UPDATE proxmox_provision_jobs
        SET status = 'complete', phase = CASE WHEN ? = 1 THEN phase ELSE 'stopped' END, error = NULL, updated_at = ?
        WHERE id = ? AND status = 'running'`)
        .run(started ? 1 : 0, now, provisionJobId);
      if (!result.changes) throw new Error('provision job unavailable');
    }
  });
  run.immediate();
}

export function listServerSchedules(serviceId: string, accountId: number): ServerSchedule[] {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) return [];
  return database().query<ServerSchedule, [string, number]>(
    'SELECT * FROM server_schedules WHERE service_id = ? AND account_id = ? ORDER BY run_hour, run_minute, created_at DESC'
  ).all(serviceId, accountId);
}

export function createServerSchedule(
  serviceId: string,
  accountId: number,
  input: { name: string; action: string; frequency: string; weekday?: number | null; runHour: number; runMinute: number },
) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const name = input.name.trim().replace(/\s+/g, ' ');
  const allowedActions: ServerScheduleAction[] = ['start', 'shutdown', 'reboot', 'snapshot', 'backup'];
  if (name.length < 2 || name.length > 60 || /[<>\r\n]/.test(name)) throw new Error('invalid schedule name');
  if (!allowedActions.includes(input.action as ServerScheduleAction)) throw new Error('invalid schedule action');
  if (input.frequency !== 'daily' && input.frequency !== 'weekly') throw new Error('invalid schedule frequency');
  if (!Number.isInteger(input.runHour) || input.runHour < 0 || input.runHour > 23) throw new Error('invalid schedule time');
  if (!Number.isInteger(input.runMinute) || input.runMinute < 0 || input.runMinute > 59) throw new Error('invalid schedule time');
  const weekday = input.frequency === 'weekly' ? Number(input.weekday) : null;
  if (input.frequency === 'weekly' && (!Number.isInteger(weekday) || weekday! < 0 || weekday! > 6)) throw new Error('invalid weekday');

  const db = database();
  const run = db.transaction(() => {
    const existing = db.query<{ status: string; kind: string }, [string, number]>(
      'SELECT status, kind FROM services WHERE id = ? AND account_id = ?'
    ).get(serviceId, accountId);
    if (!existing || existing.kind !== 'vps' || existing.status === 'terminated') throw new Error('service unavailable');
    const count = db.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM server_schedules WHERE service_id = ?').get(serviceId)?.n ?? 0;
    if (count >= 12) throw new Error('schedule limit reached');
    const now = Date.now();
    db.query(`INSERT INTO server_schedules
      (id, service_id, account_id, name, action, frequency, weekday, run_hour, run_minute, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(randomUUID(), serviceId, accountId, name, input.action, input.frequency, weekday, input.runHour, input.runMinute, now);
    recordServiceEvent(db, serviceId, accountId, 'status', existing.status, existing.status, `Tạo lịch tác vụ "${name}" (${input.action})`, now);
  });
  run.immediate();
}

export function toggleServerSchedule(scheduleId: string, serviceId: string, accountId: number, enabled: boolean) {
  if (!/^[0-9a-f-]{36}$/i.test(scheduleId) || !/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid schedule');
  const result = database().query(
    'UPDATE server_schedules SET enabled = ? WHERE id = ? AND service_id = ? AND account_id = ?'
  ).run(enabled ? 1 : 0, scheduleId, serviceId, accountId);
  if (!result.changes) throw new Error('schedule not found');
}

export function deleteServerSchedule(scheduleId: string, serviceId: string, accountId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(scheduleId) || !/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid schedule');
  const result = database().query(
    'DELETE FROM server_schedules WHERE id = ? AND service_id = ? AND account_id = ?'
  ).run(scheduleId, serviceId, accountId);
  if (!result.changes) throw new Error('schedule not found');
}

export async function runDueServerSchedules(now = Date.now()) {
  if (!proxmoxConfigured()) return 0;
  const db = database();
  /* Lịch dùng giờ Việt Nam; tính lần chạy gần nhất để vẫn bắt được lịch sát nửa đêm. */
  const offset = 7 * 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;
  const runWindow = 30 * 60 * 1000;
  const vnNow = new Date(now + offset);
  const currentDay = vnNow.getUTCDay();
  const vnTodayStart = Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate()) - offset;

  const due = db.query<ServerSchedule & { proxmox_node: string; proxmox_vmid: number }, [number]>(`
    SELECT sc.*, s.proxmox_node, s.proxmox_vmid
    FROM server_schedules sc
    JOIN services s ON s.id = sc.service_id
    WHERE sc.enabled = 1
      AND s.status = 'active'
      AND s.expires_at > ?
      AND s.proxmox_node IS NOT NULL
      AND s.proxmox_vmid IS NOT NULL
  `).all(now);

  let submitted = 0;
  for (const item of due) {
    const scheduledMinutes = item.run_hour * 60 + item.run_minute;
    const todayRunAt = vnTodayStart + scheduledMinutes * 60 * 1000;
    const scheduledAt = todayRunAt <= now ? todayRunAt : todayRunAt - dayMs;
    const scheduledDay = scheduledAt < vnTodayStart ? (currentDay + 6) % 7 : currentDay;

    if (now - scheduledAt > runWindow) continue;
    if (item.frequency === 'weekly' && item.weekday !== scheduledDay) continue;
    if (item.last_run_at !== null && item.last_run_at >= scheduledAt) continue;

    let statusText = 'Đã gửi task; chưa xác nhận kết quả';
    try {
      let task: ProxmoxPowerTask;
      if (item.action === 'snapshot') {
        const localRunDate = new Date(scheduledAt + offset).toISOString().slice(0, 10).replaceAll('-', '');
        const snapName = `auto_${localRunDate}_${String(item.run_hour).padStart(2, '0')}${String(item.run_minute).padStart(2, '0')}`;
        task = await createProxmoxSnapshot(item.proxmox_node, item.proxmox_vmid, snapName, `Lịch: ${item.name}`);
      } else if (item.action === 'backup') {
        task = await createProxmoxBackup(item.proxmox_node, item.proxmox_vmid, undefined, `micahost-${item.service_id.slice(0, 8)}`);
      } else {
        task = await runProxmoxPowerAction(item.proxmox_node, item.proxmox_vmid, item.action);
      }
      submitted++;
      statusText = `Đã gửi task ${task.taskId}`;
      recordServiceEvent(db, item.service_id, null, 'status', 'active', 'active', `Đã gửi lịch "${item.name}" (${item.action}) tới Proxmox · ${task.taskId}`, now);
    } catch (error) {
      statusText = error instanceof Error ? `Lỗi: ${error.message.slice(0, 120)}` : 'Lỗi gửi tác vụ';
    }
    db.query('UPDATE server_schedules SET last_run_at = ?, last_status = ? WHERE id = ?').run(now, statusText, item.id);
  }
  return submitted;
}

export type InfraDriver = 'proxmox' | 'docker';

export interface InfraNode {
  id: string;
  name: string;
  driver: InfraDriver;
  endpoint: string;
  auth_token: string;
  default_node: string;
  location: string;
  cpu_cores: number;
  ram_gb: number;
  disk_gb: number;
  nat_enabled: number;
  nat_public_host: string;
  nat_port_start: number;
  nat_port_end: number;
  nat_ports_per_vps: number;
  nat_internal_cidr: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export function listInfraNodes(): InfraNode[] {
  return database()
    .query<InfraNode, []>('SELECT * FROM infra_nodes ORDER BY enabled DESC, driver, name')
    .all();
}

export function getInfraNode(id: string): InfraNode | null {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return database().query<InfraNode, [string]>('SELECT * FROM infra_nodes WHERE id = ?').get(id) ?? null;
}

export function saveInfraNode(input: {
  id?: string;
  name: string;
  driver: string;
  endpoint: string;
  authToken?: string;
  defaultNode?: string;
  location?: string;
  cpuCores?: number;
  ramGb?: number;
  diskGb?: number;
  natEnabled?: boolean;
  natPublicHost?: string;
  natPortStart?: number;
  natPortEnd?: number;
  natPortsPerVps?: number;
  natInternalCidr?: string;
  enabled?: boolean;
}): InfraNode {
  const name = input.name.trim().replace(/\s+/g, ' ');
  const driver = input.driver.trim().toLowerCase() as InfraDriver;
  const endpoint = input.endpoint.trim().replace(/\/+$/, '');
  const defaultNode = (input.defaultNode ?? '').trim();
  const location = (input.location ?? '').trim().replace(/\s+/g, ' ');
  const cpuCores = Math.round(Number(input.cpuCores ?? 16));
  const ramGb = Math.round(Number(input.ramGb ?? 64));
  const diskGb = Math.round(Number(input.diskGb ?? 1000));
  const enabled = input.enabled === false ? 0 : 1;

  if (name.length < 2 || name.length > 64 || /[<>\r\n]/.test(name)) throw new Error('invalid infra node name');
  if (driver !== 'proxmox' && driver !== 'docker') throw new Error('invalid infra driver');
  if (endpoint.length < 4 || endpoint.length > 512 || /[\r\n\0]/.test(endpoint)) throw new Error('invalid infra endpoint');
  if (driver === 'proxmox') {
    if (!/^https:\/\/[^/?#]+$/i.test(endpoint)) throw new Error('Proxmox endpoint requires https://host:port');
  } else {
    if (!/^(?:https?:\/\/[^/?#]+|unix:\/\/\/[^\s?#]+|npipe:\/\/\/\/\.\/pipe\/[^\s?#]+)$/i.test(endpoint)) {
      throw new Error('Docker endpoint requires http://, https://, unix:/// or npipe://');
    }
  }
  if (defaultNode.length > 160 || /[\r\n\0]/.test(defaultNode)) throw new Error('invalid default node');
  if (location.length > 64 || /[<>\r\n]/.test(location)) throw new Error('invalid location');
  if (!Number.isInteger(cpuCores) || cpuCores < 1 || cpuCores > 1024) throw new Error('invalid cpu cores');
  if (!Number.isInteger(ramGb) || ramGb < 1 || ramGb > 4096) throw new Error('invalid ram gb');
  if (!Number.isInteger(diskGb) || diskGb < 10 || diskGb > 500_000) throw new Error('invalid disk gb');

  const db = database();
  const now = Date.now();
  const existing = input.id ? getInfraNode(input.id) : null;
  const id = existing?.id ?? randomUUID();
  const rawToken = (input.authToken ?? '').trim();
  if (/[\r\n\0]/.test(rawToken) || rawToken.length > 1024) throw new Error('invalid auth token');
  const tokenToSave = rawToken || existing?.auth_token || '';

  const natEnabled = input.natEnabled !== undefined ? (input.natEnabled ? 1 : 0) : (existing?.nat_enabled ?? 0);
  const natPublicHost = (input.natPublicHost !== undefined ? input.natPublicHost : (existing?.nat_public_host ?? '')).trim();
  if (natPublicHost.length > 253 || (natPublicHost && !/^[a-z0-9.:-]+$/i.test(natPublicHost))) {
    throw new Error('invalid NAT public host');
  }
  const natPortStart = Math.round(Number(input.natPortStart ?? existing?.nat_port_start ?? 20000));
  const natPortEnd = Math.round(Number(input.natPortEnd ?? existing?.nat_port_end ?? 29999));
  const natPortsPerVps = Math.round(Number(input.natPortsPerVps ?? existing?.nat_ports_per_vps ?? 20));
  if (!Number.isInteger(natPortStart) || natPortStart < 1024 || natPortStart > 65000) throw new Error('invalid NAT port start');
  if (!Number.isInteger(natPortEnd) || natPortEnd <= natPortStart || natPortEnd > 65535) throw new Error('invalid NAT port end');
  if (!Number.isInteger(natPortsPerVps) || natPortsPerVps < 2 || natPortsPerVps > 1000) throw new Error('invalid NAT ports per VPS');
  const natInternalCidr = (input.natInternalCidr !== undefined ? input.natInternalCidr : (existing?.nat_internal_cidr ?? '10.10.0.0/24')).trim() || '10.10.0.0/24';
  if (!/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(natInternalCidr)) throw new Error('invalid NAT internal CIDR');

  db.query(`
    INSERT INTO infra_nodes
      (id, name, driver, endpoint, auth_token, default_node, location, cpu_cores, ram_gb, disk_gb,
       nat_enabled, nat_public_host, nat_port_start, nat_port_end, nat_ports_per_vps, nat_internal_cidr,
       enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      driver = excluded.driver,
      endpoint = excluded.endpoint,
      auth_token = excluded.auth_token,
      default_node = excluded.default_node,
      location = excluded.location,
      cpu_cores = excluded.cpu_cores,
      ram_gb = excluded.ram_gb,
      disk_gb = excluded.disk_gb,
      nat_enabled = excluded.nat_enabled,
      nat_public_host = excluded.nat_public_host,
      nat_port_start = excluded.nat_port_start,
      nat_port_end = excluded.nat_port_end,
      nat_ports_per_vps = excluded.nat_ports_per_vps,
      nat_internal_cidr = excluded.nat_internal_cidr,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(
    id, name, driver, endpoint, tokenToSave, defaultNode, location, cpuCores, ramGb, diskGb,
    natEnabled, natPublicHost, natPortStart, natPortEnd, natPortsPerVps, natInternalCidr,
    enabled, existing?.created_at ?? now, now,
  );

  return getInfraNode(id)!;
}

export function getInfraNodeNatStats(node: InfraNode) {
  const step = Math.max(2, node.nat_ports_per_vps || 20);
  const totalSlots = node.nat_enabled === 1 && node.nat_port_end > node.nat_port_start
    ? Math.floor((node.nat_port_end - node.nat_port_start + 1) / step)
    : 0;
  const usedRows = database()
    .query<{ id: string; ssh_port: number | null; nat_port_start: number | null }, [string]>(
      "SELECT id, ssh_port, nat_port_start FROM services WHERE infra_node_id = ? AND status <> 'terminated'"
    )
    .all(node.id);
  const usedSlots = usedRows.length;
  return {
    totalSlots,
    usedSlots,
    freeSlots: Math.max(0, totalSlots - usedSlots),
    usedPorts: usedRows.map((r) => r.ssh_port).filter((p): p is number => typeof p === 'number'),
  };
}

export function selectBestNatNode(location?: string): InfraNode | null {
  const nodes = listInfraNodes().filter((n) => n.enabled === 1 && n.nat_enabled === 1);
  if (!nodes.length) return null;
  const loc = (location ?? '').trim().toLowerCase();
  const candidates = nodes
    .map((node) => ({ node, stats: getInfraNodeNatStats(node) }))
    .filter((entry) => entry.stats.freeSlots > 0);
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const aLoc = loc && a.node.location.toLowerCase() === loc ? 0 : 1;
    const bLoc = loc && b.node.location.toLowerCase() === loc ? 0 : 1;
    if (aLoc !== bLoc) return aLoc - bLoc;
    const aRatio = a.stats.totalSlots > 0 ? a.stats.usedSlots / a.stats.totalSlots : 1;
    const bRatio = b.stats.totalSlots > 0 ? b.stats.usedSlots / b.stats.totalSlots : 1;
    return aRatio - bRatio;
  });
  return candidates[0].node;
}

function natSlotInternalIp(cidr: string, slotIndex: number): string {
  const [baseIp] = cidr.split('/');
  const parts = baseIp.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return `10.10.0.${Math.min(254, 2 + slotIndex)}`;
  }
  const hostOffset = 2 + slotIndex;
  const third = parts[2] + Math.floor(hostOffset / 250);
  const fourth = 2 + (hostOffset % 250);
  return `${parts[0]}.${parts[1]}.${Math.min(254, third)}.${fourth}`;
}

export function allocateNatBlockOnNode(db: ReturnType<typeof database>, node: InfraNode, serviceId: string) {
  const step = Math.max(2, node.nat_ports_per_vps || 20);
  const totalSlots = Math.floor((node.nat_port_end - node.nat_port_start + 1) / step);
  if (totalSlots <= 0) throw new Error('Node NAT port pool exhausted');
  const taken = db
    .query<{ ssh_port: number | null }, [string, string]>(
      "SELECT ssh_port FROM services WHERE infra_node_id = ? AND id <> ? AND status <> 'terminated' AND ssh_port IS NOT NULL"
    )
    .all(node.id, serviceId)
    .map((r) => r.ssh_port as number);
  const takenSet = new Set(taken);
  let chosenSlot = -1;
  for (let i = 0; i < totalSlots; i += 1) {
    const sshPort = node.nat_port_start + i * step;
    if (!takenSet.has(sshPort)) {
      chosenSlot = i;
      break;
    }
  }
  if (chosenSlot < 0) throw new Error('No free NAT port slots on node');
  const sshPort = node.nat_port_start + chosenSlot * step;
  const natPortStart = sshPort + 1;
  const natPortEnd = sshPort + step - 1;
  const internalIp = natSlotInternalIp(node.nat_internal_cidr || '10.10.0.0/24', chosenSlot);
  const host = node.nat_public_host || getInfraNetworkConfig().natPublicHost;
  db.query(
    `UPDATE services
     SET infra_node_id = ?,
         proxmox_node = COALESCE(NULLIF(proxmox_node, ''), ?),
         ip_address = COALESCE(NULLIF(ip_address, ''), ?),
         ssh_port = ?,
         nat_public_host = ?,
         nat_port_start = ?,
         nat_port_end = ?
     WHERE id = ?`
  ).run(node.id, node.default_node || node.name, internalIp, sshPort, host || null, natPortStart, natPortEnd, serviceId);
  return { node, sshPort, natPortStart, natPortEnd, internalIp, publicHost: host };
}

export function adminAssignServiceNatNode(serviceId: string, nodeId?: string, adminId = 0) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const db = database();
  const run = db.transaction(() => {
    const srv = db.query<{ id: string; location: string; status: string }, [string]>(
      'SELECT id, location, status FROM services WHERE id = ?'
    ).get(serviceId);
    if (!srv || srv.status === 'terminated') throw new Error('service unavailable');
    const node = nodeId ? getInfraNode(nodeId) : selectBestNatNode(srv.location);
    if (!node || node.enabled !== 1 || node.nat_enabled !== 1) throw new Error('No active NAT node available');
    const res = allocateNatBlockOnNode(db, node, serviceId);
    if (adminId > 0) {
      recordServiceEvent(
        db,
        serviceId,
        adminId,
        'status',
        '',
        `${res.publicHost || res.internalIp}:${res.sshPort}`,
        `Gán node NAT ${node.name} (${res.internalIp}, SSH :${res.sshPort}, Ports ${res.natPortStart}-${res.natPortEnd})`,
        Date.now(),
      );
    }
    return res;
  });
  return run.immediate();
}

export function deleteInfraNode(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('invalid infra node');
  const db = database();
  const run = db.transaction(() => {
    db.query('UPDATE services SET infra_node_id = NULL WHERE infra_node_id = ?').run(id);
    db.query('DELETE FROM infra_nodes WHERE id = ?').run(id);
  });
  run.immediate();
}

export function attachDockerProvisionedContainer(
  serviceId: string,
  adminId: number | null,
  fields: {
    infraNodeId?: string;
    containerId: string;
    image: string;
    hostname: string;
    ipAddress?: string;
    workspaceRoot?: string;
  },
) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const cleanContainer = fields.containerId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(cleanContainer)) throw new Error('invalid container ID');
  const cleanHost = fields.hostname.trim().toLowerCase();
  const cleanIp = (fields.ipAddress ?? '').trim().split('/')[0];
  if (cleanIp && isIP(cleanIp) === 0) throw new Error('invalid IP');
  const cleanRoot = cleanWorkspaceRoot(fields.workspaceRoot);

  const db = database();
  const run = db.transaction(() => {
    const service = db.query<{ status: string; kind: string; panel_type: string; order_id: string; product_name: string; activated_at: number | null }, [string]>(
      'SELECT status, kind, panel_type, order_id, product_name, activated_at FROM services WHERE id = ?'
    ).get(serviceId);
    if (!service || (service.kind !== 'vps' && service.panel_type !== 'web') || !['pending', 'provisioning', 'failed'].includes(service.status)) {
      throw new Error('service unavailable');
    }
    const now = Date.now();
    if (service.activated_at === null) {
      const order = db.query<{ term_months: number }, [string]>('SELECT term_months FROM orders WHERE id = ?').get(service.order_id);
      if (!order) throw new Error('order missing');
      const periodEnd = addBillingMonths(now, order.term_months, now);
      const invoice = db.query<{ id: string }, [string]>(
        "SELECT id FROM invoices WHERE order_id = ? AND status = 'paid' ORDER BY paid_at LIMIT 1"
      ).get(service.order_id);
      if (invoice) db.query('UPDATE invoices SET period_start = ?, period_end = ? WHERE id = ?').run(now, periodEnd, invoice.id);
      db.query('UPDATE orders SET billing_anchor_at = ? WHERE id = ?').run(now, service.order_id);
      db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(periodEnd, serviceId);
    }

    db.query(`UPDATE services SET status = 'active', status_note = NULL, hostname = ?, ip_address = ?,
      infra_driver = 'docker', infra_node_id = ?, docker_container_id = ?, docker_image = ?, workspace_root = ?,
      activated_at = COALESCE(activated_at, ?) WHERE id = ?`)
      .run(cleanHost || null, cleanIp || null, fields.infraNodeId ?? null, cleanContainer, fields.image.trim(), cleanRoot, now, serviceId);
    if (cleanIp) {
      const loc = db.query<{ location: string }, [string]>('SELECT location FROM services WHERE id = ?').get(serviceId)?.location ?? '';
      syncServiceIpAssignment(db, serviceId, cleanIp, { location: loc });
    }
    db.query("UPDATE orders SET status = 'active' WHERE id = ?").run(service.order_id);
    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'status',
      service.status,
      'active',
      `Đã tạo và gắn Docker container ${cleanContainer.slice(0, 16)} (${fields.image.trim()})`,
      now,
    );
  });
  run.immediate();
}

function parseSpecCores(cpu: string): number {
  const m = /(\d+(?:\.\d+)?)/.exec(cpu);
  const val = m ? Math.round(Number(m[1])) : 1;
  return Math.max(1, Math.min(128, val || 1));
}

function parseSpecMb(value: string, fallbackMb: number): number {
  const m = /(\d+(?:\.\d+)?)\s*(tb|gb|mb)?/i.exec(value);
  if (!m) return fallbackMb;
  const num = Number(m[1]);
  const unit = (m[2] ?? 'gb').toLowerCase();
  const mb = unit === 'tb' ? num * 1024 * 1024 : unit === 'mb' ? num : num * 1024;
  return Math.max(256, Math.round(mb));
}

export function markServiceProvisionFailed(serviceId: string, actorId: number | null, reason: string) {
  const db = database();
  const note = reason.trim().slice(0, 240) || 'Không thể tự động cấp phát dịch vụ.';
  const run = db.transaction(() => {
    const svc = db.query<{ status: string; order_id: string }, [string]>(
      'SELECT status, order_id FROM services WHERE id = ?'
    ).get(serviceId);
    if (!svc || svc.status !== 'provisioning') return;
    const changed = db.query(
      "UPDATE services SET status = 'failed', status_note = ? WHERE id = ? AND status = 'provisioning'"
    ).run(note, serviceId);
    if (changed.changes !== 1) return;
    db.query("UPDATE orders SET status = 'failed' WHERE id = ?").run(svc.order_id);
    recordServiceEvent(db, serviceId, actorId, 'status', 'provisioning', 'failed', `Cấp phát tự động lỗi · ${note}`, Date.now());
  });
  run.immediate();
}

export function claimServiceProvision(serviceId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const result = database().query(
    "UPDATE services SET status = 'provisioning', status_note = NULL WHERE id = ? AND status IN ('pending', 'failed')"
  ).run(serviceId);
  return result.changes === 1;
}

export async function autoProvisionService(
  serviceId: string,
  actorId: number | null = null,
  force = false,
): Promise<{ triggered: boolean; status: string; message?: string }> {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const db = database();
  const row = db.query<{
    id: string;
    order_id: string;
    account_id: number;
    product_name: string;
    kind: string;
    panel_type: 'web' | 'game' | 'vps';
    location: string;
    cpu: string;
    ram: string;
    disk: string;
    status: string;
    email: string;
    ssh_public_key: string | null;
    ptero_databases: number;
    ptero_allocations: number;
    ptero_backups: number;
    provision_config: string | null;
    is_demo: number;
  }, [string]>(`
    SELECT s.id, s.order_id, s.account_id, s.product_name, s.kind, s.panel_type, s.location, s.cpu, s.ram, s.disk, s.status,
           a.email, o.ssh_public_key, o.ptero_databases, o.ptero_allocations, o.ptero_backups, cp.provision_config,
           (o.product_id = '${demoProductId}' OR o.product_name LIKE 'DEMO %') AS is_demo
    FROM services s
    JOIN accounts a ON a.id = s.account_id
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE s.id = ?
  `).get(serviceId);

  if (!row || row.is_demo) return { triggered: false, status: 'ignored' };
  if (!['pending', 'failed'].includes(row.status)) {
    return { triggered: false, status: row.status };
  }

  let cfg: ProductProvisionConfig | null = null;
  if (row.provision_config) {
    try { cfg = sanitizeProvisionConfig(JSON.parse(row.provision_config)); } catch { cfg = null; }
  }

  /* Gói chưa bật cấu hình tự động: giữ nguyên pending để admin xử lý thủ công trừ khi bấm Retry rõ ràng. */
  if (!cfg && !force) {
    return { triggered: false, status: row.status };
  }
  if (row.panel_type === 'vps') {
    const currentJob = db.query<{ id: string }, [string]>(
      "SELECT id FROM proxmox_provision_jobs WHERE service_id = ? AND status IN ('starting', 'running') LIMIT 1"
    ).get(serviceId);
    if (currentJob) return { triggered: false, status: 'provisioning' };
  }
  if (!claimServiceProvision(serviceId)) {
    const current = db.query<{ status: string }, [string]>('SELECT status FROM services WHERE id = ?').get(serviceId);
    return { triggered: false, status: current?.status ?? row.status };
  }
  if (!cfg) {
    const msg = 'Gói chưa thiết lập thông số tự động cấp phát trong Admin (Tab Cấp phát).';
    markServiceProvisionFailed(serviceId, actorId, msg);
    return { triggered: true, status: 'failed', message: msg };
  }

  const cores = parseSpecCores(row.cpu);
  const memoryMb = parseSpecMb(row.ram, 1024);
  const diskMb = parseSpecMb(row.disk, 10240);

  try {
    const useDockerFallback =
      (row.panel_type === 'web') ||
      (row.panel_type === 'vps' && !proxmoxConfigured(cfg.pveNode) && Boolean(cfg.dockerImage)) ||
      (row.panel_type === 'game' && (!cfg.nestId || !cfg.eggId || !cfg.nodeId) && Boolean(cfg.dockerImage));

    if (row.panel_type === 'game' && !useDockerFallback) {
      if (!cfg.nestId || !cfg.eggId || !cfg.nodeId) {
        throw new Error('Thiếu Nest ID, Egg ID hoặc Node ID trong cấu hình cấp phát gói Game Server.');
      }
      const allocationId = await findFreePterodactylAllocation(cfg.nodeId);
      const server = await createPterodactylServer({
        accountId: row.account_id,
        customerEmail: row.email,
        serviceId: row.id,
        serviceName: row.product_name,
        nestId: cfg.nestId,
        eggId: cfg.eggId,
        allocationId,
        cpuPercent: cores * 100,
        memoryMb,
        diskMb,
        environmentJson: '{}',
        startOnCompletion: true,
        featureLimits: {
          databases: row.ptero_databases ?? 0,
          allocations: row.ptero_allocations ?? 0,
          backups: row.ptero_backups ?? 0,
        },
        dockerImage: cfg.image,
        startup: cfg.startup,
      });
      activateService(row.id, { hostname: '', ipAddress: '', managementUrl: '' }, actorId, server.identifier);
      void emailCustomer(
        row.account_id,
        `Game Server ${row.product_name} đã sẵn sàng`,
        `Hệ thống đã tự động khởi tạo máy chủ ${row.product_name}. Bạn có thể mở bảng điều khiển tại Micahost ngay bây giờ.`,
        `/panel/${row.id}/`,
      );
      return { triggered: true, status: 'active', message: `Đã cấp Pterodactyl ${server.identifier}` };
    }

    if (row.panel_type === 'vps' && !useDockerFallback) {
      if (!proxmoxConfigured(cfg.pveNode)) {
        throw new Error('Chưa cấu hình biến môi trường PROXMOX_* hoặc Node Proxmox đang bật.');
      }
      const assignedNode = cfg.infraNodeId ? getInfraNode(cfg.infraNodeId) : null;
      const targetPveNode = cfg.pveNode || assignedNode?.default_node || assignedNode?.name || '';
      if (!targetPveNode || !cfg.templateVmid) {
        throw new Error('Thiếu Proxmox Node hoặc Template VMID trong cấu hình gói VPS.');
      }
      const newVmid = await getNextProxmoxVmid();
      if (!newVmid) throw new Error('Không lấy được VMID kế tiếp từ Proxmox cluster.');
      const hostname = `vps-${row.id.slice(0, 8)}.micahost.local`;
      const diskGb = Math.max(10, Math.round(diskMb / 1024));
      const allocatedIp = allocateIpFromPool(db, {
        serviceId: row.id,
        node: targetPveNode,
        location: row.location,
      });
      if (assignedNode) {
        db.query('UPDATE services SET infra_node_id = ? WHERE id = ?').run(assignedNode.id, row.id);
      }
      try {
        await queueProxmoxProvision(row.id, actorId ?? row.account_id, {
          node: targetPveNode,
          templateVmid: cfg.templateVmid,
          newVmid,
          hostname,
          storage: cfg.storage || 'local-lvm',
          bridge: allocatedIp?.bridge || cfg.bridge || 'vmbr0',
          cores,
          memoryMb,
          diskGb,
          ipCidr: allocatedIp ? `${allocatedIp.ip_address}/${allocatedIp.cidr_prefix}` : undefined,
          gateway: allocatedIp?.gateway || undefined,
          sshUsername: 'root',
          sshPublicKey: row.ssh_public_key || undefined,
          startAfterCreate: true,
        }, false, true);
      } catch (err) {
        if (allocatedIp) syncServiceIpAssignment(db, row.id, null);
        throw err;
      }
      return { triggered: true, status: 'provisioning', message: `Đang clone VM ${newVmid} trên ${targetPveNode}` };
    }

    /* Docker Container provisioning (Web / Python / VPS Linux / Game Container) */
    const nodes = listInfraNodes().filter((n) => n.driver === 'docker' && n.enabled === 1);
    const targetNode = (cfg.infraNodeId
      ? nodes.find((n) => n.id === cfg.infraNodeId)
      : undefined)
      ?? (cfg.infraNode
        ? nodes.find((n) => n.id === cfg.infraNode || n.name === cfg.infraNode)
        : undefined)
      ?? nodes[0];
    if (!targetNode || !cfg.dockerImage) {
      throw new Error('Thiếu Docker Infra Node đang bật hoặc Docker Image trong cấu hình cấp phát.');
    }
    const envList = cfg.env
      ? cfg.env.split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean)
      : [];
    const exposedPort = cfg.port || (row.panel_type === 'web' ? 80 : undefined);
    const created = await provisionDockerContainer(targetNode, {
      name: `mica-${row.id.slice(0, 12)}`,
      image: cfg.dockerImage,
      memoryMb,
      nanoCpus: cores * 1_000_000_000,
      port: exposedPort,
      env: envList,
    });
    const publicHost = (targetNode.nat_public_host || '').trim() || created.ipAddress || '';
    attachDockerProvisionedContainer(row.id, actorId, {
      infraNodeId: targetNode.id,
      containerId: created.containerId,
      image: cfg.dockerImage,
      hostname: `srv-${row.id.slice(0, 8)}.micahost.local`,
      ipAddress: publicHost || undefined,
      workspaceRoot: '/app',
    });
    if (row.panel_type === 'vps') {
      db.query('UPDATE services SET ssh_username = ?, ssh_port = ? WHERE id = ?')
        .run('root', created.hostPort ?? 22, row.id);
    } else if (publicHost && created.hostPort) {
      db.query('UPDATE services SET management_url = ? WHERE id = ?')
        .run(`http://${publicHost}:${created.hostPort}/`, row.id);
    }
    void emailCustomer(
      row.account_id,
      `${row.product_name} đã sẵn sàng`,
      `Hệ thống đã khởi tạo xong ${row.product_name} và đang chạy. Mở bảng điều khiển tại Micahost để thao tác ngay.`,
      `/panel/${row.id}/`,
    );
    return { triggered: true, status: 'active', message: `Đã tạo container ${created.containerId.slice(0, 12)}` };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Lỗi không xác định khi cấp phát tự động.';
    markServiceProvisionFailed(row.id, actorId, msg);
    return { triggered: true, status: 'failed', message: msg };
  }
}

export async function retryServiceProvision(serviceId: string, adminId: number) {
  const result = await autoProvisionService(serviceId, adminId, true);
  if (!result.triggered) {
    throw new Error(result.status === 'provisioning' ? 'Dịch vụ đang được cấp phát.' : 'Dịch vụ không còn chờ cấp phát.');
  }
  return result;
}

export interface WalletTransaction {
  id: string;
  account_id: number;
  type: 'topup' | 'payment' | 'refund' | 'admin_adjust';
  amount: number;
  balance_after: number;
  reference_type: string;
  reference_id: string;
  note: string;
  created_at: number;
}

function ensureWalletTopupCatalog(db: ReturnType<typeof database>, now: number) {
  db.query(`
    INSERT OR IGNORE INTO catalog_products
      (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES (?, 'hosting', 'wallet', 'Nạp tiền vào Ví Micahost', '-', '-', '-', 'Nạp số dư ví trả trước', NULL, '[]', 0, 0, ?)
  `).run(walletTopupProductId, now);
}

export function listAccountWalletTransactions(accountId: number, limit = 50): WalletTransaction[] {
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
  return database().query<WalletTransaction, [number, number]>(
    'SELECT * FROM wallet_transactions WHERE account_id = ? ORDER BY created_at DESC LIMIT ?'
  ).all(accountId, safeLimit);
}

export function createWalletTopupInvoice(accountId: number, rawAmount: number) {
  const amount = Math.round(Number(rawAmount));
  if (!Number.isSafeInteger(amount) || amount < 10_000 || amount > 100_000_000) {
    throw new Error('Số tiền nạp hợp lệ từ 10.000 ₫ đến 100.000.000 ₫.');
  }
  if (!isCheckoutAvailable()) throw new Error('checkout unavailable');

  const db = database();
  const now = Date.now();
  const orderId = randomUUID();
  const invoiceId = randomUUID();
  const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().slice(0, 6).toUpperCase()}`;

  const run = db.transaction(() => {
    ensureWalletTopupCatalog(db, now);
    db.query(`INSERT INTO orders
      (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
      VALUES (?, ?, ?, 'Nạp tiền vào Ví Micahost', 'hosting', 'wallet', 'Ví tài khoản', '-', '-', '-', 1, ?, ?, 'pending_payment', ?)`)
      .run(orderId, accountId, walletTopupProductId, amount, amount, now);
    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'unpaid', 'topup', 1, ?, ?, ?)`)
      .run(invoiceId, orderId, accountId, number, amount, now + 24 * 60 * 60 * 1000, now, now + 30 * 86_400_000);
    snapshotInvoicePaymentDetails(db, invoiceId);
    return { orderId, invoiceId, number, amount };
  });

  return run.immediate();
}

export function payInvoiceWithBalance(invoiceId: string, accountId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw new Error('Hóa đơn không hợp lệ.');
  const db = database();
  const now = Date.now();

  const run = db.transaction(() => {
    const invoice = db.query<{
      id: string;
      order_id: string;
      account_id: number;
      number: string;
      amount: number;
      status: string;
      invoice_type: string | null;
      product_id: string;
      panel_type: string;
      product_name: string;
      payment_pending: number;
    }, [string, number]>(`
      SELECT i.id, i.order_id, i.account_id, i.number, i.amount, i.status, i.invoice_type, o.product_id, o.product_name, o.panel_type,
        EXISTS(SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.status = 'pending') AS payment_pending
      FROM invoices i JOIN orders o ON o.id = i.order_id
      WHERE i.id = ? AND i.account_id = ?
    `).get(invoiceId, accountId);

    if (!invoice) throw new Error('Không tìm thấy hóa đơn.');
    if (isLegacyDemoProduct(invoice.product_id, invoice.product_name)) throw new Error('legacy demo invoice is read-only');
    if (invoice.status === 'paid') {
      const balanceAfter = db.query<{ balance: number }, [number]>('SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?')
        .get(accountId)?.balance ?? 0;
      return {
        invoiceNumber: invoice.number,
        amount: invoice.amount,
        balanceAfter,
        serviceId: undefined,
        isRenewal: false,
        isUpgrade: false,
        alreadyPaid: true,
      };
    }
    if (invoice.status !== 'unpaid') throw new Error('Hóa đơn không ở trạng thái chờ thanh toán.');
    if (!canStartInvoicePayment(invoiceId, accountId)) throw new Error('invoice infrastructure unavailable');
    if (invoice.invoice_type === 'topup' || invoice.product_id === walletTopupProductId || invoice.panel_type === 'wallet') {
      throw new Error('Không thể dùng số dư ví để thanh toán hóa đơn nạp ví.');
    }
    if (invoice.payment_pending) {
      throw new Error('payment pending');
    }

    const debited = db.query('UPDATE accounts SET balance = COALESCE(balance, 0) - ? WHERE id = ? AND COALESCE(balance, 0) >= ?')
      .run(invoice.amount, accountId, invoice.amount);
    if (debited.changes !== 1) throw new Error('insufficient balance');

    const balanceAfter = db.query<{ balance: number }, [number]>('SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?')
      .get(accountId)?.balance ?? 0;
    db.query(`INSERT INTO wallet_transactions
      (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
      VALUES (?, ?, 'payment', ?, ?, 'invoice', ?, ?, ?)`)
      .run(randomUUID(), accountId, -invoice.amount, balanceAfter, invoice.id, `Thanh toán hóa đơn ${invoice.number} bằng Ví`, now);

    db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, status, created_at, reviewed_at)
      VALUES (?, ?, ?, ?, 'balance', 'confirmed', ?, ?)`)
      .run(randomUUID(), invoice.id, accountId, `WALLET-${invoice.number}`, now, now);

    const transition = applyInvoicePaidTransition(db, {
      invoiceId: invoice.id,
      orderId: invoice.order_id,
      actorId: accountId,
      now,
      sourceLabel: 'Đã thanh toán tức thì bằng Số dư Ví; dịch vụ chờ cấp phát',
    });

    return {
      invoiceNumber: invoice.number,
      amount: invoice.amount,
      balanceAfter,
      serviceId: transition.serviceId,
      isRenewal: transition.isRenewal,
      isUpgrade: transition.isUpgrade,
      alreadyPaid: false,
    };
  });

  const outcome = run.immediate();
  if (outcome.alreadyPaid) return outcome;
  if (outcome.serviceId && !outcome.isRenewal) {
    void autoProvisionService(outcome.serviceId, accountId, false);
  }
  void emailCustomer(
    accountId,
    `Đã thanh toán ${outcome.invoiceNumber} bằng Số dư Ví`,
    `Số tiền ${new Intl.NumberFormat('vi-VN').format(outcome.amount)} ₫ đã được trừ từ Ví Micahost. Số dư còn lại: ${new Intl.NumberFormat('vi-VN').format(outcome.balanceAfter)} ₫.`,
    `/customer/invoices/${invoiceId}/`,
  );
  return outcome;
}

export function adminAdjustAccountBalance(targetAccountId: number, deltaAmount: number, noteInput: string, adminId: number) {
  const delta = Math.round(Number(deltaAmount));
  if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > 500_000_000) {
    throw new Error('Số tiền điều chỉnh không hợp lệ (khác 0 và tối đa 500.000.000 ₫).');
  }
  const note = noteInput.trim().slice(0, 200);
  if (note.length < 3 || /[<>\r\n]/.test(note)) {
    throw new Error('Vui lòng nhập lý do điều chỉnh số dư (ít nhất 3 ký tự).');
  }
  const db = database();
  const now = Date.now();

  const run = db.transaction(() => {
    const target = db.query<{ id: number; email: string; balance: number }, [number]>(
      'SELECT id, email, COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?'
    ).get(targetAccountId);
    if (!target) throw new Error('Tài khoản không tồn tại.');
    const nextBalance = target.balance + delta;
    if (nextBalance < 0) throw new Error('Không thể trừ vượt quá số dư hiện có của khách hàng.');

    db.query('UPDATE accounts SET balance = ? WHERE id = ?').run(nextBalance, targetAccountId);

    db.query(`INSERT INTO wallet_transactions
      (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
      VALUES (?, ?, 'admin_adjust', ?, ?, 'admin', ?, ?, ?)`)
      .run(randomUUID(), targetAccountId, delta, nextBalance, String(adminId), note, now);
    return { email: target.email, nextBalance, delta };
  });

  const outcome = run.immediate();
  const formattedDelta = `${outcome.delta > 0 ? '+' : ''}${new Intl.NumberFormat('vi-VN').format(outcome.delta)} ₫`;
  void emailCustomer(
    targetAccountId,
    `Cập nhật số dư Ví Micahost (${formattedDelta})`,
    `Quản trị viên đã điều chỉnh số dư Ví của bạn (${formattedDelta}). Lý do: ${note}. Số dư mới: ${new Intl.NumberFormat('vi-VN').format(outcome.nextBalance)} ₫.`,
    '/customer/wallet/',
  );
  return outcome;
}

export function createManualRenewalInvoice(serviceId: string, accountId: number, requestedMonthsInput: number) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const requestedMonths = Math.trunc(Number(requestedMonthsInput));
  if (![1, 3, 6, 12].includes(requestedMonths)) throw new Error('invalid term');
  if (!isCheckoutAvailable()) throw new Error('checkout unavailable');

  const db = database();
  const now = Date.now();
  const run = db.transaction(() => {
    const service = db.query<ShopService & { account_id: number; term_months: number; monthly_price: number }, [string, number, string]>(`
      SELECT s.*, o.account_id, o.term_months, o.monthly_price
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ? AND o.account_id = ? AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
    `).get(serviceId, accountId, demoProductId);
    if (!service || service.status !== 'active') throw new Error('service unavailable');
    if (service.panel_type === 'vps' && (!service.proxmox_node || !service.proxmox_vmid) && !(service.docker_container_id && service.infra_node_id) && !service.ip_address) {
      throw new Error('VPS đang chờ khởi tạo xong nên chưa thể gia hạn.');
    }

    const open = db.query<{
      id: string;
      number: string;
      amount: number;
      term_months: number | null;
      payment_pending: number;
    }, [string]>(`
      SELECT i.id, i.number, i.amount, COALESCE(i.term_months, o.term_months) AS term_months,
        EXISTS(SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.status = 'pending') AS payment_pending
      FROM invoices i JOIN orders o ON o.id = i.order_id
      WHERE i.order_id = ? AND i.status = 'unpaid' AND COALESCE(i.invoice_type, 'service') <> 'upgrade'
      ORDER BY i.period_start DESC LIMIT 1
    `).get(service.order_id);

    if (open) {
      if (open.payment_pending) throw new Error('payment pending');
      if (open.term_months === requestedMonths) {
        return { id: open.id, number: open.number, amount: open.amount, created: false };
      }
      db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'").run(open.id);
    }

    const latest = db.query<{ period_start: number }, [string]>(
      'SELECT period_start FROM invoices WHERE order_id = ? ORDER BY period_start DESC LIMIT 1'
    ).get(service.order_id);
    const start = Math.max(now, service.expires_at, (latest?.period_start ?? 0) + 1);
    const end = addBillingMonths(start, requestedMonths, start);
    const amount = service.monthly_price * requestedMonths;
    if (!Number.isSafeInteger(amount) || amount < 1) throw new Error('invalid amount');

    const id = randomUUID();
    const number = `MICA-${new Date(start).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().slice(0, 6).toUpperCase()}`;
    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'unpaid', 'service', ?, ?, ?, ?)`)
      .run(id, service.order_id, accountId, number, amount, requestedMonths, now + 24 * 60 * 60 * 1000, start, end);
    snapshotInvoicePaymentDetails(db, id);
    recordServiceEvent(db, serviceId, accountId, 'renewal_invoice', service.status, service.status, `Đã tạo hóa đơn gia hạn ${requestedMonths} tháng (${number})`, now);
    return { id, number, amount, created: true };
  });

  return run.immediate();
}

export async function requestVpsOsReinstall(
  serviceId: string,
  accountId: number,
  targetOsInput: string,
  sshPublicKeyInput = '',
) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('invalid service');
  const targetOs = targetOsInput.trim();
  if (!VPS_OS_OPTIONS.includes(targetOs as (typeof VPS_OS_OPTIONS)[number])) {
    throw new Error('Hệ điều hành không được hỗ trợ.');
  }
  const normalizedSsh = sshPublicKeyInput.trim() ? normalizeSshPublicKey(sshPublicKeyInput) : '';

  const db = database();
  const service = db.query<ShopService & { ssh_public_key: string | null }, [string, number, string]>(`
    SELECT s.*, o.ssh_public_key
    FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.id = ? AND s.account_id = ? AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
  `).get(serviceId, accountId, demoProductId);

  if (!service || service.panel_type !== 'vps' || service.status !== 'active' || service.expires_at <= Date.now()) {
    throw new Error('Dịch vụ Cloud VPS không sẵn sàng hoặc đã hết hạn.');
  }

  let appliedToProxmox = false;
  if (service.proxmox_node && service.proxmox_vmid && proxmoxConfigured()) {
    await updateProxmoxVmBootSettings(service.proxmox_node, service.proxmox_vmid, {
      sshKeys: normalizedSsh || service.ssh_public_key || undefined,
    });
    appliedToProxmox = true;
  }

  const now = Date.now();
  const noteParts = [`Đã lưu OS ưu tiên ${targetOs}`];
  if (normalizedSsh) {
    noteParts.push(appliedToProxmox
      ? `đã cập nhật SSH key Cloud-Init trên Proxmox VM ${service.proxmox_vmid}`
      : 'đã lưu SSH key vào hồ sơ máy chủ');
  }

  const run = db.transaction(() => {
    db.query('UPDATE services SET selected_os = ? WHERE id = ?').run(targetOs, serviceId);
    db.query('UPDATE orders SET selected_os = ? WHERE id = ?').run(targetOs, service.order_id);
    if (normalizedSsh) {
      db.query('UPDATE orders SET ssh_public_key = ? WHERE id = ?').run(normalizedSsh, service.order_id);
    }
    recordServiceEvent(db, serviceId, accountId, 'status', service.status, service.status, noteParts.join(' · '), now);
  });
  run.immediate();
  return { targetOs, appliedToProxmox };
}

export interface DailyRevenuePoint {
  day: string;
  label: string;
  revenue: number;
  orders: number;
  paidCount: number;
}

export interface AdminAnalyticsSeries {
  days: DailyRevenuePoint[];
  totalRevenue: number;
  totalPaidInvoices: number;
  averageOrderValue: number;
  byPaymentMethod: Array<{ method: string; label: string; count: number; amount: number }>;
  byProductKind: Array<{ kind: string; label: string; count: number; amount: number }>;
}

const vnDayKey = (ts: number) => new Date(ts + 7 * 3600_000).toISOString().slice(0, 10);

export function getAdminAnalyticsSeries(daysCount = 14): AdminAnalyticsSeries {
  const safeDays = Math.max(7, Math.min(30, Math.trunc(daysCount)));
  const now = Date.now();
  const map = new Map<string, DailyRevenuePoint>();
  for (let i = safeDays - 1; i >= 0; i--) {
    const ts = now - i * 86_400_000;
    const key = vnDayKey(ts);
    const [, mm, dd] = key.split('-');
    map.set(key, { day: key, label: `${dd}/${mm}`, revenue: 0, orders: 0, paidCount: 0 });
  }

  const startBound = now - safeDays * 86_400_000;
  const db = database();

  const paidRows = db.query<{ amount: number; paid_at: number; panel_type: string }, [number, string]>(`
    SELECT i.amount, COALESCE(i.paid_at, i.period_start) AS paid_at, o.panel_type
    FROM invoices i JOIN orders o ON o.id = i.order_id
    WHERE i.status = 'paid' AND i.refunded_at IS NULL AND COALESCE(i.paid_at, i.period_start) >= ?
      AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
  `).all(startBound, demoProductId);

  const orderRows = db.query<{ created_at: number }, [number, string, string]>(`
    SELECT created_at FROM orders
    WHERE created_at >= ? AND product_id NOT IN (?, ?) AND product_name NOT LIKE 'DEMO %'
  `).all(startBound, demoProductId, walletTopupProductId);

  for (const row of paidRows) {
    const slot = map.get(vnDayKey(row.paid_at));
    if (slot) {
      slot.revenue += row.amount;
      slot.paidCount += 1;
    }
  }
  for (const row of orderRows) {
    const slot = map.get(vnDayKey(row.created_at));
    if (slot) slot.orders += 1;
  }

  const allPaid = db.query<{ amount: number; panel_type: string; method: string | null }, [string]>(`
    SELECT i.amount, o.panel_type,
      (SELECT p.method FROM payments p WHERE p.invoice_id = i.id AND p.status = 'confirmed' ORDER BY p.reviewed_at DESC LIMIT 1) AS method
    FROM invoices i JOIN orders o ON o.id = i.order_id
    WHERE i.status = 'paid' AND i.refunded_at IS NULL AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
  `).all(demoProductId);

  const methodLabels: Record<string, string> = {
    sepay: 'SePay QR tự động',
    crypto: 'Crypto (USDT / BTC)',
    paypal: 'PayPal Quốc tế',
    balance: 'Số dư Ví Micahost',
    bank_transfer: 'Chuyển khoản thủ công',
  };
  const kindLabels: Record<string, string> = {
    vps: 'Cloud VPS',
    game: 'Game Server',
    web: 'Server / Container',
    wallet: 'Nạp tiền Ví',
  };

  const methodMap = new Map<string, { method: string; label: string; count: number; amount: number }>();
  const kindMap = new Map<string, { kind: string; label: string; count: number; amount: number }>();
  let totalRevenue = 0;

  for (const row of allPaid) {
    totalRevenue += row.amount;
    const mKey = row.method || 'bank_transfer';
    const mItem = methodMap.get(mKey) ?? { method: mKey, label: methodLabels[mKey] ?? mKey, count: 0, amount: 0 };
    mItem.count += 1;
    mItem.amount += row.amount;
    methodMap.set(mKey, mItem);

    const kKey = row.panel_type || 'web';
    const kItem = kindMap.get(kKey) ?? { kind: kKey, label: kindLabels[kKey] ?? kKey, count: 0, amount: 0 };
    kItem.count += 1;
    kItem.amount += row.amount;
    kindMap.set(kKey, kItem);
  }

  const totalPaidInvoices = allPaid.length;
  return {
    days: Array.from(map.values()),
    totalRevenue,
    totalPaidInvoices,
    averageOrderValue: totalPaidInvoices > 0 ? Math.round(totalRevenue / totalPaidInvoices) : 0,
    byPaymentMethod: Array.from(methodMap.values()).sort((a, b) => b.amount - a.amount),
    byProductKind: Array.from(kindMap.values()).sort((a, b) => b.amount - a.amount),
  };
}

export function getCustomerSpendingSeries(accountId: number, daysCount = 14) {
  const safeDays = Math.max(7, Math.min(30, Math.trunc(daysCount)));
  const now = Date.now();
  const map = new Map<string, DailyRevenuePoint>();
  for (let i = safeDays - 1; i >= 0; i--) {
    const ts = now - i * 86_400_000;
    const key = vnDayKey(ts);
    const [, mm, dd] = key.split('-');
    map.set(key, { day: key, label: `${dd}/${mm}`, revenue: 0, orders: 0, paidCount: 0 });
  }
  const rows = database().query<{ amount: number; paid_at: number }, [number, number]>(`
    SELECT amount, COALESCE(paid_at, period_start) AS paid_at
    FROM invoices WHERE account_id = ? AND status = 'paid' AND refunded_at IS NULL AND COALESCE(paid_at, period_start) >= ?
  `).all(accountId, now - safeDays * 86_400_000);
  for (const row of rows) {
    const slot = map.get(vnDayKey(row.paid_at));
    if (slot) {
      slot.revenue += row.amount;
      slot.paidCount += 1;
      slot.orders += 1;
    }
  }
  return Array.from(map.values());
}

export interface UpgradePlanOption {
  productId: string;
  name: string;
  cpu: string;
  ram: string;
  disk: string;
  monthlyPrice: number;
  currentMonthlyPrice: number;
  proratedAmount: number;
  remainingDays: number;
}

export function listEligibleUpgradePlans(serviceId: string, accountId: number): UpgradePlanOption[] {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) return [];
  const db = database();
  const now = Date.now();
  const service = db.query<ShopService & { product_id: string; monthly_price: number; term_months: number }, [string, number, string]>(`
    SELECT s.*, o.product_id, o.monthly_price, o.term_months
    FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.id = ? AND s.account_id = ? AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
  `).get(serviceId, accountId, demoProductId);

  if (!service || service.status !== 'active' || service.expires_at <= now) return [];
  const remainingDays = Math.max(1, Math.ceil((service.expires_at - now) / 86_400_000));
  const cycleDays = Math.max(30, service.term_months * 30);
  const ratio = Math.min(1, Math.max(0.05, remainingDays / cycleDays));

  return listCatalogProducts(true)
    .filter((plan) =>
      plan.id !== service.product_id
      && plan.panel_type === service.panel_type
      && plan.monthly_price !== null
      && plan.monthly_price > service.monthly_price
      && plan.locations.includes(service.location),
    )
    .map((plan) => {
      const targetMonthly = plan.monthly_price ?? 0;
      const fullDiff = (targetMonthly - service.monthly_price) * Math.max(1, service.term_months);
      const proratedAmount = Math.max(5_000, Math.round((fullDiff * ratio) / 1_000) * 1_000);
      return {
        productId: plan.id,
        name: plan.name,
        cpu: plan.cpu,
        ram: plan.ram,
        disk: plan.disk,
        monthlyPrice: targetMonthly,
        currentMonthlyPrice: service.monthly_price,
        proratedAmount,
        remainingDays,
      };
    })
    .sort((a, b) => a.monthlyPrice - b.monthlyPrice);
}

export function createPlanUpgradeInvoice(serviceId: string, accountId: number, targetProductId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const options = listEligibleUpgradePlans(serviceId, accountId);
  const selected = options.find((opt) => opt.productId === targetProductId);
  if (!selected) throw new Error('Gói đích không khả dụng để nâng cấp.');
  if (!isCheckoutAvailable()) throw new Error('Cổng thanh toán chưa sẵn sàng.');

  const db = database();
  const now = Date.now();
  const run = db.transaction(() => {
    const service = db.query<ShopService & { order_id: string; term_months: number }, [string, number]>(`
      SELECT s.*, o.term_months
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ? AND s.account_id = ?
    `).get(serviceId, accountId);
    if (!service || service.status !== 'active' || service.expires_at <= now) {
      throw new Error('Chỉ có thể nâng cấp dịch vụ đang chạy và còn hạn.');
    }

    const openUpgrade = db.query<{
      id: string;
      number: string;
      amount: number;
      upgrade_target_product_id: string | null;
      payment_pending: number;
    }, [string]>(`
      SELECT i.id, i.number, i.amount, i.upgrade_target_product_id,
        EXISTS(SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.status = 'pending') AS payment_pending
      FROM invoices i
      WHERE i.order_id = ? AND i.status = 'unpaid' AND i.invoice_type = 'upgrade'
      ORDER BY i.period_start DESC LIMIT 1
    `).get(service.order_id);

    if (openUpgrade) {
      if (openUpgrade.payment_pending) {
        throw new Error('Đang có hóa đơn nâng cấp chờ đối soát.');
      }
      if (openUpgrade.upgrade_target_product_id === selected.productId) {
        return { id: openUpgrade.id, number: openUpgrade.number, amount: openUpgrade.amount, created: false };
      }
      db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'").run(openUpgrade.id);
    }

    const latest = db.query<{ period_start: number }, [string]>(
      'SELECT period_start FROM invoices WHERE order_id = ? ORDER BY period_start DESC LIMIT 1'
    ).get(service.order_id);
    const periodStart = Math.max(now, (latest?.period_start ?? 0) + 1);
    const periodEnd = Math.max(service.expires_at, periodStart + 86_400_000);
    const id = randomUUID();
    const number = `UPG-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().slice(0, 6).toUpperCase()}`;

    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, invoice_type, term_months, upgrade_target_product_id, due_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'unpaid', 'upgrade', ?, ?, ?, ?, ?)`)
      .run(id, service.order_id, accountId, number, selected.proratedAmount, service.term_months, selected.productId, now + 24 * 60 * 60 * 1000, periodStart, periodEnd);
    snapshotInvoicePaymentDetails(db, id);
    recordServiceEvent(
      db,
      serviceId,
      accountId,
      'status',
      service.status,
      service.status,
      `Đã tạo hóa đơn nâng cấp lên ${selected.name} (${number})`,
      now,
    );
    return { id, number, amount: selected.proratedAmount, created: true };
  });

  return run.immediate();
}

export function adminRefundInvoiceToWallet(
  invoiceId: string,
  adminId: number,
  noteInput: string,
  suspendService = false,
) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw new Error('Hóa đơn không hợp lệ.');
  const note = noteInput.trim().slice(0, 200);
  if (note.length < 4 || /[<>\r\n]/.test(note)) {
    throw new Error('Vui lòng nhập lý do hoàn tiền (tối thiểu 4 ký tự).');
  }

  const db = database();
  const now = Date.now();
  const run = db.transaction(() => {
    const invoice = db.query<{
      id: string;
      order_id: string;
      account_id: number;
      number: string;
      amount: number;
      status: string;
      invoice_type: string | null;
      refunded_at: number | null;
      product_id: string;
      product_name: string;
    }, [string]>(`
      SELECT i.id, i.order_id, i.account_id, i.number, i.amount, i.status, i.invoice_type, i.refunded_at, o.product_id, o.product_name
      FROM invoices i JOIN orders o ON o.id = i.order_id
      WHERE i.id = ?
    `).get(invoiceId);

    if (!invoice) throw new Error('Không tìm thấy hóa đơn.');
    if (isLegacyDemoProduct(invoice.product_id, invoice.product_name)) {
      throw new Error('Không thể hoàn tiền bản ghi demo.');
    }
    if (invoice.status !== 'paid') {
      throw new Error('Chỉ hoàn tiền được hóa đơn đã thanh toán.');
    }
    if (invoice.refunded_at) {
      throw new Error('Hóa đơn này đã được hoàn tiền trước đó.');
    }
    if (invoice.invoice_type === 'topup' || invoice.product_id === walletTopupProductId) {
      throw new Error('Không thể hoàn trực tiếp hóa đơn nạp ví để tránh trùng số dư; hãy dùng Điều chỉnh số dư.');
    }

    const currentBal = db.query<{ balance: number }, [number]>(
      'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?'
    ).get(invoice.account_id)?.balance ?? 0;
    const balanceAfter = currentBal + invoice.amount;

    db.query('UPDATE accounts SET balance = ? WHERE id = ?').run(balanceAfter, invoice.account_id);
    db.query('UPDATE invoices SET refunded_at = ?, refund_note = ? WHERE id = ?').run(now, note, invoice.id);
    db.query(`INSERT INTO wallet_transactions
      (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
      VALUES (?, ?, 'refund', ?, ?, 'invoice', ?, ?, ?)`)
      .run(randomUUID(), invoice.account_id, invoice.amount, balanceAfter, invoice.id, `Hoàn tiền hóa đơn ${invoice.number}: ${note}`, now);

    if (suspendService) {
      const svc = db.query<{ id: string; status: string }, [string]>(
        'SELECT id, status FROM services WHERE order_id = ?'
      ).get(invoice.order_id);
      if (svc && svc.status !== 'terminated' && svc.status !== 'suspended') {
        db.query("UPDATE services SET status = 'suspended', status_note = ? WHERE id = ?")
          .run(`Tạm ngưng do hoàn tiền hóa đơn ${invoice.number}`, svc.id);
        recordServiceEvent(db, svc.id, adminId, 'status', svc.status, 'suspended', `Hoàn tiền ${invoice.number}: ${note}`, now);
      }
    }

    const adminEmail = db.query<{ email: string }, [number]>('SELECT email FROM accounts WHERE id = ?').get(adminId)?.email ?? 'admin';
    const customerEmail = db.query<{ email: string }, [number]>('SELECT email FROM accounts WHERE id = ?').get(invoice.account_id)?.email ?? `#${invoice.account_id}`;
    const auditDetail = `Hoàn ${new Intl.NumberFormat('vi-VN').format(invoice.amount)} ₫ hóa đơn ${invoice.number} về Ví ${customerEmail} (${note}${suspendService ? '; tạm ngưng dịch vụ' : ''})`.slice(0, 500);
    db.query(`
      INSERT INTO admin_audit_logs (actor_id, actor_email, action, target_type, target_id, detail, created_at)
      VALUES (?, ?, 'invoice.refund', 'invoice', ?, ?, ?)
    `).run(adminId, adminEmail, invoice.id, auditDetail, now);

    return {
      invoiceNumber: invoice.number,
      accountId: invoice.account_id,
      amount: invoice.amount,
      balanceAfter,
    };
  });

  const outcome = run.immediate();
  void emailCustomer(
    outcome.accountId,
    `Hoàn tiền hóa đơn ${outcome.invoiceNumber} (+${new Intl.NumberFormat('vi-VN').format(outcome.amount)} ₫)`,
    `Khoản hoàn tiền ${new Intl.NumberFormat('vi-VN').format(outcome.amount)} ₫ cho hóa đơn ${outcome.invoiceNumber} đã được cộng vào Ví Micahost (${note}). Số dư mới: ${new Intl.NumberFormat('vi-VN').format(outcome.balanceAfter)} ₫.`,
    '/customer/wallet/',
  );
  return outcome;
}

export interface CustomerActivityItem {
  id: string;
  kind: 'service' | 'wallet';
  action: 'created' | 'status' | 'renewal' | 'renewal_invoice' | 'topup' | 'payment' | 'refund' | 'admin_adjust';
  title: string;
  detail: string;
  href: string;
  createdAt: number;
  awaitingInfrastructure?: boolean;
}

export function formatServiceEventNote(note: string) {
  return note
    .replace(/^Cài lại \/ chuyển OS sang /, 'Đã lưu OS ưu tiên ')
    .replace('đã ghi nhận cấu hình vào hồ sơ máy chủ', 'OS chỉ được lưu trong hồ sơ; VPS chưa được cài lại');
}

export function listCustomerRecentActivity(accountId: number, limit = 10): CustomerActivityItem[] {
  const safeLimit = Math.max(1, Math.min(30, Math.trunc(limit)));
  const db = database();

  const serviceRows = db.query<{ id: number; service_id: string; product_name: string; panel_type: string; status: string; proxmox_node: string | null; proxmox_vmid: number | null; event_type: ServiceEvent['event_type']; note: string; created_at: number }, [number, number]>(`
    SELECT se.id, se.service_id, s.product_name, s.panel_type, s.status, s.proxmox_node, s.proxmox_vmid, se.event_type, se.note, se.created_at
    FROM service_events se
    JOIN services s ON s.id = se.service_id
    WHERE s.account_id = ?
    ORDER BY se.created_at DESC
    LIMIT ?
  `).all(accountId, safeLimit);

  const walletRows = db.query<{ id: string; type: WalletTransaction['type']; reference_type: string; amount: number; note: string; created_at: number }, [number, number]>(`
    SELECT id, type, reference_type, amount, note, created_at
    FROM wallet_transactions
    WHERE account_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(accountId, safeLimit);

  const items: CustomerActivityItem[] = [
    ...serviceRows.map((row) => ({
      id: `svc-${row.id}`,
      kind: 'service' as const,
      action: row.event_type,
      title: row.product_name,
      detail: formatServiceEventNote(row.note),
      href: `/customer/services/${row.service_id}/`,
      createdAt: row.created_at,
      awaitingInfrastructure: row.panel_type === 'vps' && row.status === 'active' && (!row.proxmox_node || !row.proxmox_vmid),
    })),
    ...walletRows.map((row) => ({
      id: `wal-${row.id}`,
      kind: 'wallet' as const,
      action: row.reference_type === 'admin' ? 'admin_adjust' : row.type,
      title: `${row.amount >= 0 ? '+' : ''}${new Intl.NumberFormat('vi-VN').format(row.amount)} ₫`,
      detail: row.note,
      href: '/customer/wallet/',
      createdAt: row.created_at,
    })),
  ];

  return items.sort((a, b) => b.createdAt - a.createdAt).slice(0, safeLimit);
}

export interface IpPoolRow {
  id: string;
  ip_address: string;
  cidr_prefix: number;
  gateway: string;
  node: string;
  location: string;
  bridge: string;
  status: 'available' | 'assigned' | 'reserved';
  service_id: string | null;
  notes: string;
  created_at: number;
  updated_at: number;
  service_name?: string | null;
  service_email?: string | null;
  service_hostname?: string | null;
}

export function listIpPool(filters?: { status?: string; location?: string; query?: string }): IpPoolRow[] {
  const rows = database().query<IpPoolRow, []>(`
    SELECT ip.*, s.product_name AS service_name, s.hostname AS service_hostname, a.email AS service_email
    FROM ip_pool ip
    LEFT JOIN services s ON s.id = ip.service_id
    LEFT JOIN accounts a ON a.id = s.account_id
    ORDER BY
      CASE ip.status WHEN 'available' THEN 0 WHEN 'assigned' THEN 1 ELSE 2 END,
      ip.location ASC,
      ip.ip_address ASC
  `).all();
  const statusFilter = (filters?.status ?? '').trim();
  const locFilter = (filters?.location ?? '').trim();
  const query = (filters?.query ?? '').trim().toLocaleLowerCase('vi');
  return rows.filter((row) => {
    if (statusFilter && statusFilter !== 'all' && row.status !== statusFilter) return false;
    if (locFilter && locFilter !== 'all' && row.location !== locFilter) return false;
    if (query) {
      const hay = `${row.ip_address} ${row.gateway} ${row.node} ${row.location} ${row.service_email ?? ''} ${row.service_hostname ?? ''} ${row.notes}`.toLocaleLowerCase('vi');
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}

function defaultGatewayForIp(ip: string): string {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!parts) return '';
  return `${parts[1]}.${parts[2]}.${parts[3]}.1`;
}

function parseIpRangeTokens(rawInput: string, fallbackPrefix = 24): Array<{ ip: string; prefix: number }> {
  const tokens = rawInput
    .split(/[\r\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (!tokens.length) throw new Error('Vui lòng nhập ít nhất một địa chỉ IP hoặc dải IPv4.');

  const out: Array<{ ip: string; prefix: number }> = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    const rangeMatch = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.(\d{1,3})\s*-\s*(?:(\d{1,3}\.\d{1,3}\.\d{1,3})\.)?(\d{1,3})$/.exec(token);
    if (rangeMatch) {
      const prefixA = rangeMatch[1];
      const start = Number(rangeMatch[2]);
      const prefixB = rangeMatch[3] || prefixA;
      const end = Number(rangeMatch[4]);
      if (prefixA !== prefixB) {
        throw new Error(`Dải IP phải thuộc cùng subnet /24: ${token}`);
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 254 || start > end) {
        throw new Error(`Khoảng cuối dải IP không hợp lệ (1-254): ${token}`);
      }
      if (out.length + (end - start + 1) > 256) {
        throw new Error('Chỉ nhập tối đa 256 địa chỉ IP mỗi lần.');
      }
      for (let last = start; last <= end; last++) {
        const ip = `${prefixA}.${last}`;
        if (isIP(ip) !== 4) throw new Error(`Địa chỉ IPv4 không hợp lệ: ${ip}`);
        if (!seen.has(ip)) {
          seen.add(ip);
          out.push({ ip, prefix: Math.min(32, Math.max(8, fallbackPrefix)) });
        }
      }
      continue;
    }

    const [addrPart, prefixPart] = token.split('/');
    const addr = (addrPart ?? '').trim();
    const version = isIP(addr);
    if (version === 0) throw new Error(`Địa chỉ IP không hợp lệ: ${token}`);
    const maxPrefix = version === 6 ? 128 : 32;
    const prefix = prefixPart !== undefined
      ? Number(prefixPart)
      : (version === 6 && fallbackPrefix <= 32 ? 64 : fallbackPrefix);
    if (!Number.isInteger(prefix) || prefix < 8 || prefix > maxPrefix) {
      throw new Error(`CIDR prefix không hợp lệ: ${token}`);
    }
    if (out.length + 1 > 256) throw new Error('Chỉ nhập tối đa 256 địa chỉ IP mỗi lần.');
    if (!seen.has(addr)) {
      seen.add(addr);
      out.push({ ip: addr, prefix });
    }
  }
  return out;
}

export function addIpPoolBatch(
  input: {
    ipInput: string;
    cidrPrefix?: number;
    gateway?: string;
    node?: string;
    location?: string;
    bridge?: string;
    status?: 'available' | 'reserved';
    notes?: string;
  },
  _adminId?: number | null,
) {
  const cidrRaw = input.cidrPrefix ? Math.trunc(Number(input.cidrPrefix)) : 24;
  if (!Number.isInteger(cidrRaw) || cidrRaw < 8 || cidrRaw > 128) {
    throw new Error('Prefix CIDR phải từ 8 đến 128.');
  }
  const gateway = (input.gateway ?? '').trim();
  if (gateway && isIP(gateway) === 0) throw new Error('Địa chỉ Gateway không hợp lệ.');
  const node = (input.node ?? '').trim().slice(0, 64);
  if (/[\r\n<>]/.test(node)) throw new Error('Tên Node không hợp lệ.');
  const location = (input.location ?? '').trim().slice(0, 60);
  if (location && !listLocations().includes(location)) throw new Error('Vị trí máy chủ không tồn tại.');
  const bridge = (input.bridge ?? '').trim().slice(0, 32) || 'vmbr0';
  if (!/^[a-z0-9_.-]{1,32}$/i.test(bridge)) throw new Error('Tên Bridge mạng không hợp lệ.');
  const status: 'available' | 'reserved' = input.status === 'reserved' ? 'reserved' : 'available';
  const notes = (input.notes ?? '').trim().slice(0, 160);
  if (/[\r\n<>]/.test(notes)) throw new Error('Ghi chú chứa ký tự không hợp lệ.');

  const parsed = parseIpRangeTokens(input.ipInput, cidrRaw);
  const db = database();
  const now = Date.now();
  const stmt = db.query(`
    INSERT OR IGNORE INTO ip_pool
      (id, ip_address, cidr_prefix, gateway, node, location, bridge, status, service_id, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
  `);

  let added = 0;
  const run = db.transaction(() => {
    for (const item of parsed) {
      const itemGateway = gateway || (isIP(item.ip) === 4 ? defaultGatewayForIp(item.ip) : '');
      const res = stmt.run(randomUUID(), item.ip, item.prefix, itemGateway, node, location, bridge, status, notes, now, now);
      if (res.changes > 0) added++;
    }
  });
  run.immediate();

  return { added, skipped: parsed.length - added, totalRequested: parsed.length };
}

export function updateIpPoolEntry(
  id: string,
  input: {
    status?: 'available' | 'reserved';
    gateway?: string;
    cidrPrefix?: number;
    node?: string;
    location?: string;
    bridge?: string;
    notes?: string;
  },
) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('IP không hợp lệ.');
  const db = database();
  const existing = db.query<IpPoolRow, [string]>('SELECT * FROM ip_pool WHERE id = ?').get(id);
  if (!existing) throw new Error('Không tìm thấy địa chỉ IP.');

  const nextGateway = input.gateway !== undefined ? input.gateway.trim() : existing.gateway;
  if (nextGateway && isIP(nextGateway) === 0) throw new Error('Gateway không hợp lệ.');
  const nextPrefix = input.cidrPrefix !== undefined ? Math.trunc(Number(input.cidrPrefix)) : existing.cidr_prefix;
  if (!Number.isInteger(nextPrefix) || nextPrefix < 8 || nextPrefix > 128) throw new Error('Prefix CIDR không hợp lệ.');
  const nextNode = input.node !== undefined ? input.node.trim().slice(0, 64) : existing.node;
  const nextLoc = input.location !== undefined ? input.location.trim().slice(0, 60) : existing.location;
  const nextBridge = input.bridge !== undefined ? (input.bridge.trim().slice(0, 32) || 'vmbr0') : existing.bridge;
  const nextNotes = input.notes !== undefined ? input.notes.trim().slice(0, 160) : existing.notes;
  const requestedStatus = input.status ?? (existing.status === 'assigned' ? 'available' : existing.status);

  const run = db.transaction(() => {
    if (existing.status === 'assigned' && requestedStatus !== 'available') {
      throw new Error('Hãy thu hồi IP về Trống trước khi chuyển sang Giữ chỗ.');
    }
    const nextServiceId = requestedStatus === 'available' ? null : existing.service_id;
    db.query(`
      UPDATE ip_pool
      SET status = ?, service_id = ?, gateway = ?, cidr_prefix = ?, node = ?, location = ?, bridge = ?, notes = ?, updated_at = ?
      WHERE id = ?
    `).run(requestedStatus, nextServiceId, nextGateway, nextPrefix, nextNode, nextLoc, nextBridge, nextNotes, Date.now(), id);
  });
  run.immediate();
}

export function deleteIpPoolEntry(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('IP không hợp lệ.');
  const db = database();
  const row = db.query<{ status: string; service_id: string | null; svc_status: string | null }, [string]>(`
    SELECT ip.status, ip.service_id, s.status AS svc_status
    FROM ip_pool ip LEFT JOIN services s ON s.id = ip.service_id
    WHERE ip.id = ?
  `).get(id);
  if (!row) throw new Error('Không tìm thấy địa chỉ IP.');
  if (row.status === 'assigned' && row.service_id && row.svc_status && row.svc_status !== 'terminated') {
    throw new Error('Không thể xóa IP đang gắn với máy chủ hoạt động. Hãy đổi hoặc thu hồi IP trước.');
  }
  db.query('DELETE FROM ip_pool WHERE id = ?').run(id);
}

function syncServiceIpAssignment(
  db: ReturnType<typeof database>,
  serviceId: string,
  ipAddress: string | null,
  meta?: { location?: string; node?: string | null; bridge?: string | null },
) {
  const cleanIp = (ipAddress ?? '').trim();
  const now = Date.now();
  if (cleanIp) {
    db.query("UPDATE ip_pool SET status = 'available', service_id = NULL, updated_at = ? WHERE service_id = ? AND ip_address <> ?")
      .run(now, serviceId, cleanIp);
  } else {
    db.query("UPDATE ip_pool SET status = 'available', service_id = NULL, updated_at = ? WHERE service_id = ?")
      .run(now, serviceId);
    return;
  }

  const version = isIP(cleanIp);
  if (version === 0) return;
  const existing = db.query<{ id: string }, [string]>('SELECT id FROM ip_pool WHERE ip_address = ?').get(cleanIp);
  if (existing) {
    db.query("UPDATE ip_pool SET status = 'assigned', service_id = ?, updated_at = ? WHERE id = ?")
      .run(serviceId, now, existing.id);
    return;
  }
  const prefix = version === 6 ? 64 : 24;
  const gateway = version === 4 ? defaultGatewayForIp(cleanIp) : '';
  db.query(`
    INSERT OR IGNORE INTO ip_pool
      (id, ip_address, cidr_prefix, gateway, node, location, bridge, status, service_id, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'assigned', ?, 'Đồng bộ khi gán máy chủ', ?, ?)
  `).run(randomUUID(), cleanIp, prefix, gateway, (meta?.node ?? '').trim(), (meta?.location ?? '').trim(), (meta?.bridge ?? 'vmbr0').trim() || 'vmbr0', serviceId, now, now);
}

function pickAvailableIpFromPool(
  db: ReturnType<typeof database>,
  opts: { node?: string | null; location?: string | null; preferredIpId?: string | null; preferredIpAddress?: string | null },
): IpPoolRow | null {
  const prefId = (opts.preferredIpId ?? '').trim();
  const prefIp = (opts.preferredIpAddress ?? '').trim();

  if (prefId && /^[0-9a-f-]{36}$/i.test(prefId)) {
    const picked = db.query<IpPoolRow, [string]>("SELECT * FROM ip_pool WHERE id = ? AND status = 'available'").get(prefId) ?? null;
    if (!picked) throw new Error('IP đã chọn không còn trống hoặc không tồn tại trong Kho IP.');
    return picked;
  }
  if (prefIp && isIP(prefIp) !== 0) {
    return db.query<IpPoolRow, [string]>("SELECT * FROM ip_pool WHERE ip_address = ? AND status = 'available'").get(prefIp) ?? null;
  }
  const node = (opts.node ?? '').trim();
  const loc = (opts.location ?? '').trim();
  return db.query<IpPoolRow, [string, string, string, string, string, string]>(`
    SELECT * FROM ip_pool
    WHERE status = 'available'
    ORDER BY
      CASE
        WHEN (? <> '' AND node = ? AND ? <> '' AND location = ?) THEN 0
        WHEN (? <> '' AND location = ?) THEN 1
        WHEN location = '' THEN 2
        ELSE 3
      END,
      created_at ASC,
      ip_address ASC
    LIMIT 1
  `).get(node, node, loc, loc, loc, loc) ?? null;
}

function allocateIpFromPool(
  db: ReturnType<typeof database>,
  opts: { serviceId: string; node?: string | null; location?: string | null; preferredIpId?: string | null; preferredIpAddress?: string | null },
): IpPoolRow | null {
  const now = Date.now();
  const picked = pickAvailableIpFromPool(db, opts);
  if (!picked) return null;
  const updated = db.query("UPDATE ip_pool SET status = 'assigned', service_id = ?, updated_at = ? WHERE id = ? AND status = 'available'")
    .run(opts.serviceId, now, picked.id);
  if (updated.changes !== 1) return null;
  return { ...picked, status: 'assigned', service_id: opts.serviceId, updated_at: now };
}

export async function quickProvisionVpsFromPool(
  serviceId: string,
  adminId: number | null,
  options?: {
    ipPoolId?: string;
    selectedOs?: string;
    hostname?: string;
    sshUsername?: string;
    sshPort?: number;
    proxmoxNode?: string;
    proxmoxVmid?: number;
  },
) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const db = database();
  const row = db.query<ShopService & { product_id: string; order_id: string }, [string]>(`
    SELECT s.*, o.product_id, o.id AS order_id
    FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.id = ?
  `).get(serviceId);
  if (!row || row.panel_type !== 'vps' || isLegacyDemoProduct(row.product_id, row.product_name) || !['pending', 'provisioning', 'failed'].includes(row.status)) {
    throw new Error('Dịch vụ không sẵn sàng để cấp phát nhanh.');
  }

  const targetOs = (options?.selectedOs ?? '').trim();
  if (targetOs && !VPS_OS_OPTIONS.includes(targetOs as (typeof VPS_OS_OPTIONS)[number])) {
    throw new Error('Hệ điều hành không hợp lệ.');
  }

  const cleanNode = (options?.proxmoxNode ?? '').trim() || row.proxmox_node || '';
  const requestedVmid = options?.proxmoxVmid ?? row.proxmox_vmid;
  const cleanVmid = typeof requestedVmid === 'number' && Number.isInteger(requestedVmid) && requestedVmid >= 100 && requestedVmid <= 999999999
    ? requestedVmid
    : null;
  if (cleanNode && !/^[a-z0-9_.-]{1,64}$/i.test(cleanNode)) throw new Error('Proxmox Node không hợp lệ.');

  const allocated = allocateIpFromPool(db, {
    serviceId,
    node: cleanNode || undefined,
    location: row.location,
    preferredIpId: options?.ipPoolId,
  });
  if (!allocated) {
    throw new Error('Kho IP không còn địa chỉ trống phù hợp. Hãy thêm IP tại mục Hạ tầng -> Kho IP hoặc nhập IP thủ công.');
  }

  const cleanHost = (options?.hostname ?? '').trim().toLowerCase() || row.hostname || `vps-${serviceId.slice(0, 8)}.micahost.vn`;
  try {
    if (targetOs && row.kind === 'vps') {
      db.query('UPDATE services SET selected_os = ? WHERE id = ?').run(targetOs, serviceId);
      db.query('UPDATE orders SET selected_os = ? WHERE id = ?').run(targetOs, row.order_id);
    }
    activateService(
      serviceId,
      {
        hostname: cleanHost,
        ipAddress: allocated.ip_address,
        managementUrl: row.management_url ?? '',
        sshUsername: row.kind === 'vps' ? ((options?.sshUsername ?? '').trim() || row.ssh_username || 'root') : undefined,
        sshPort: row.kind === 'vps' ? (options?.sshPort || row.ssh_port || 22) : undefined,
        proxmoxNode: cleanNode || undefined,
        proxmoxVmid: cleanVmid ?? undefined,
      },
      adminId,
      row.pterodactyl_identifier ?? '',
      row.hosting_username ?? '',
    );
  } catch (error) {
    syncServiceIpAssignment(db, serviceId, null);
    throw error;
  }

  recordAdminAudit(
    adminId,
    'Gán IP cho VM Proxmox có sẵn',
    'service',
    serviceId,
    `${row.product_name} · ${allocated.ip_address} (${cleanHost}) · ${cleanNode} VM ${cleanVmid}`,
  );
  void emailCustomer(
    row.account_id,
    `Máy chủ ${row.product_name} đã sẵn sàng`,
    `Micahost đã cấp phát xong ${row.product_name} với địa chỉ IP ${allocated.ip_address}. Truy cập khu vực Dịch vụ để xem thông tin kết nối.`,
    `/customer/services/${serviceId}/`,
  );
  return { serviceId, ipAddress: allocated.ip_address, hostname: cleanHost, node: cleanNode, vmid: cleanVmid };
}

export function adminCreateDirectService(
  input: {
    accountId: number;
    productId: string;
    location: string;
    termMonths: number;
    selectedOs?: string;
    billingMode: 'paid_free' | 'unpaid_invoice';
    provisionMode: 'auto_pool' | 'pending';
    ipPoolId?: string;
    customIp?: string;
    hostname?: string;
    note?: string;
  },
  adminId: number,
) {
  const accountId = Math.trunc(Number(input.accountId));
  const months = Math.trunc(Number(input.termMonths));
  const location = input.location.trim();
  const billingMode = input.billingMode === 'unpaid_invoice' ? 'unpaid_invoice' : 'paid_free';
  const provisionMode = input.provisionMode === 'auto_pool' ? 'auto_pool' : 'pending';
  const customIp = (input.customIp ?? '').trim();
  const customHost = (input.hostname ?? '').trim().toLowerCase();
  const adminNote = (input.note ?? '').trim().slice(0, 200);

  if (!Number.isInteger(accountId) || accountId <= 0) throw new Error('Tài khoản khách hàng không hợp lệ.');
  if (![1, 3, 6, 12].includes(months)) throw new Error('Kỳ hạn phải là 1, 3, 6 hoặc 12 tháng.');
  if (!listLocations().includes(location)) throw new Error('Vị trí máy chủ không hợp lệ.');
  if (customIp && isIP(customIp) === 0) throw new Error('Địa chỉ IP tùy chỉnh không hợp lệ.');
  if (customHost && !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/i.test(customHost)) {
    throw new Error('Hostname không hợp lệ.');
  }

  const db = database();
  const now = Date.now();
  const customer = db.query<{ id: number; email: string }, [number]>('SELECT id, email FROM accounts WHERE id = ?').get(accountId);
  if (!customer) throw new Error('Không tìm thấy tài khoản khách hàng.');

  seedCatalog();
  const row = db.query<CatalogRow, [string, string, string]>(
    'SELECT * FROM catalog_products WHERE id = ? AND id NOT IN (?, ?)'
  ).get(input.productId.trim(), demoProductId, walletTopupProductId);
  if (!row || isLegacyDemoProduct(row.id, row.name)) throw new Error('Gói dịch vụ không hợp lệ.');
  const pkg = product(row);
  const monthlyPrice = pkg.monthly_price ?? 0;
  if (billingMode === 'unpaid_invoice' && monthlyPrice <= 0) {
    throw new Error('Gói chưa có giá tháng; hãy thiết lập giá trước khi tạo hóa đơn thu tiền.');
  }

  const chosenOs = (input.selectedOs ?? '').trim();
  const finalOs = pkg.panel_type === 'vps'
    ? (chosenOs && VPS_OS_OPTIONS.includes(chosenOs as (typeof VPS_OS_OPTIONS)[number]) ? chosenOs : (pkg.provision_config?.os ?? VPS_OS_OPTIONS[0]))
    : (pkg.provision_config?.os ?? null);

  const orderId = randomUUID();
  const invoiceId = randomUUID();
  const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().slice(0, 6).toUpperCase()}`;
  const periodEnd = addBillingMonths(now, months, now);
  const charge = monthlyPrice * months;

  const run = db.transaction(() => {
    if (billingMode === 'unpaid_invoice') {
      db.query(`INSERT INTO orders
        (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, selected_os, ptero_databases, ptero_allocations, ptero_backups, term_months, monthly_price, amount, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment', ?)`)
        .run(orderId, customer.id, pkg.id, pkg.name, pkg.kind, pkg.panel_type, location, pkg.cpu, pkg.ram, pkg.disk, finalOs, pkg.ptero_databases, pkg.ptero_allocations, pkg.ptero_backups, months, monthlyPrice, charge, now);
      db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, due_at, period_start, period_end)
        VALUES (?, ?, ?, ?, ?, 'unpaid', ?, ?, ?)`)
        .run(invoiceId, orderId, customer.id, number, charge, now + 3 * 86_400_000, now, periodEnd);
      snapshotInvoicePaymentDetails(db, invoiceId);
      return { orderId, invoiceId, invoiceNumber: number, serviceId: null as string | null, ipAddress: null as string | null, status: 'pending_payment' };
    }

    const serviceId = randomUUID();
    let finalIp = '';
    let poolNode = pkg.provision_config?.pveNode ?? '';
    let poolEntry: IpPoolRow | null = null;

    if (provisionMode === 'auto_pool') {
      if (customIp) {
        const conflict = db.query<{ status: string; service_id: string | null }, [string]>('SELECT status, service_id FROM ip_pool WHERE ip_address = ?').get(customIp);
        if (conflict && (conflict.status === 'assigned' || conflict.status === 'reserved')) {
          throw new Error(`Địa chỉ IP ${customIp} đang ở trạng thái ${conflict.status}.`);
        }
        finalIp = customIp;
      } else {
        poolEntry = pickAvailableIpFromPool(db, {
          location,
          node: poolNode,
          preferredIpId: input.ipPoolId,
        });
        if (!poolEntry && pkg.kind === 'vps') {
          throw new Error('Kho IP không còn địa chỉ trống để cấp tự động. Hãy chọn đưa vào hàng đợi hoặc thêm IP vào Kho IP.');
        }
        if (poolEntry) {
          finalIp = poolEntry.ip_address;
          poolNode = poolEntry.node || poolNode;
        }
      }
    }

    const finalHostname = customHost || (provisionMode === 'auto_pool' ? `vps-${serviceId.slice(0, 8)}.micahost.vn` : '');
    const activeImmediate = provisionMode === 'auto_pool' && (Boolean(finalIp) || Boolean(finalHostname));
    const orderStatus = activeImmediate ? 'active' : 'provisioning';
    const serviceStatus = activeImmediate ? 'active' : 'pending';

    db.query(`INSERT INTO orders
      (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, selected_os, ptero_databases, ptero_allocations, ptero_backups, term_months, monthly_price, amount, status, billing_anchor_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(orderId, customer.id, pkg.id, pkg.name, pkg.kind, pkg.panel_type, location, pkg.cpu, pkg.ram, pkg.disk, finalOs, pkg.ptero_databases, pkg.ptero_allocations, pkg.ptero_backups, months, monthlyPrice, charge, orderStatus, now, now);

    db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, due_at, paid_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?)`)
      .run(invoiceId, orderId, customer.id, number, charge, now, now, now, periodEnd);
    snapshotInvoicePaymentDetails(db, invoiceId);
    db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, status, created_at, reviewed_at, reviewed_by)
      VALUES (?, ?, ?, ?, 'admin_direct', 'confirmed', ?, ?, ?)`)
      .run(randomUUID(), invoiceId, customer.id, `ADMIN-DIRECT-${number}`, now, now, adminId);

    db.query(`INSERT INTO services
      (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, selected_os, status, hostname, ip_address, ssh_username, ssh_port, proxmox_node, created_at, activated_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        serviceId,
        orderId,
        customer.id,
        pkg.name,
        pkg.kind,
        pkg.panel_type,
        location,
        pkg.cpu,
        pkg.ram,
        pkg.disk,
        finalOs,
        serviceStatus,
        finalHostname || null,
        finalIp || null,
        pkg.kind === 'vps' && activeImmediate ? 'root' : null,
        pkg.kind === 'vps' && activeImmediate ? 22 : null,
        poolNode || null,
        now,
        activeImmediate ? now : null,
        periodEnd,
      );

    if (activeImmediate && finalIp) {
      syncServiceIpAssignment(db, serviceId, finalIp, { location, node: poolNode });
    }
    const eventNote = activeImmediate
      ? `Admin tạo & kích hoạt trực tiếp${finalIp ? ` · IP ${finalIp}` : ''}${adminNote ? ` (${adminNote})` : ''}`
      : `Admin tạo đơn trực tiếp; đưa vào hàng đợi cấp phát${adminNote ? ` (${adminNote})` : ''}`;
    recordServiceEvent(db, serviceId, adminId, 'created', null, serviceStatus, eventNote, now);

    return { orderId, invoiceId, invoiceNumber: number, serviceId, ipAddress: finalIp || null, status: serviceStatus };
  });

  const outcome = run.immediate();
  recordAdminAudit(
    adminId,
    'Tạo & cấp dịch vụ trực tiếp',
    outcome.serviceId ? 'service' : 'invoice',
    outcome.serviceId ?? outcome.invoiceId,
    `${customer.email} · ${pkg.name} (${location}, ${months}T, ${billingMode}/${provisionMode}${outcome.ipAddress ? `, IP ${outcome.ipAddress}` : ''})`,
  );
  if (outcome.serviceId) {
    void emailCustomer(
      customer.id,
      outcome.status === 'active' ? `Dịch vụ ${pkg.name} đã được kích hoạt` : `Đã khởi tạo dịch vụ ${pkg.name}`,
      outcome.status === 'active'
        ? `Quản trị viên đã kích hoạt dịch vụ ${pkg.name} cho bạn${outcome.ipAddress ? ` với IP ${outcome.ipAddress}` : ''}.`
        : `Dịch vụ ${pkg.name} đã được khởi tạo và đang chờ cấp phát máy chủ.`,
      `/customer/services/${outcome.serviceId}/`,
    );
  } else {
    void emailCustomer(
      customer.id,
      `Hóa đơn mới ${outcome.invoiceNumber} từ Micahost`,
      `Quản trị viên đã tạo đơn dịch vụ ${pkg.name} (${months} tháng). Vui lòng hoàn tất thanh toán hóa đơn ${outcome.invoiceNumber}.`,
      `/customer/invoices/${outcome.invoiceId}/`,
    );
  }
  return outcome;
}

export function adminAdjustServiceExpiry(
  serviceId: string,
  deltaDaysInput: number,
  noteInput: string,
  adminId: number,
  unsuspendIfActive = false,
) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const deltaDays = Math.trunc(Number(deltaDaysInput));
  if (!Number.isSafeInteger(deltaDays) || deltaDays === 0 || deltaDays < -365 || deltaDays > 3650) {
    throw new Error('Số ngày điều chỉnh phải khác 0 và trong khoảng -365 đến +3650.');
  }
  const note = noteInput.trim().slice(0, 200);
  if (note.length < 3 || /[<>\r\n]/.test(note)) {
    throw new Error('Vui lòng nhập lý do điều chỉnh hạn dùng (tối thiểu 3 ký tự).');
  }

  const db = database();
  const now = Date.now();
  const run = db.transaction(() => {
    const svc = db.query<{
      id: string;
      account_id: number;
      order_id: string;
      product_name: string;
      status: string;
      expires_at: number;
      product_id: string;
    }, [string]>(`
      SELECT s.id, s.account_id, s.order_id, s.product_name, s.status, s.expires_at, o.product_id
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ?
    `).get(serviceId);
    if (!svc || isLegacyDemoProduct(svc.product_id, svc.product_name) || svc.status === 'terminated') {
      throw new Error('Dịch vụ không thể điều chỉnh hạn dùng.');
    }

    const nextExpiresAt = svc.expires_at + deltaDays * 86_400_000;
    if (nextExpiresAt < now - 3650 * 86_400_000) throw new Error('Ngày hết hạn sau điều chỉnh không hợp lệ.');

    const shouldUnsuspend = Boolean(unsuspendIfActive && svc.status === 'suspended' && nextExpiresAt > now);
    const nextStatus = shouldUnsuspend ? 'active' : svc.status;

    db.query('UPDATE services SET expires_at = ?, status = ?, status_note = CASE WHEN ? = 1 THEN NULL ELSE status_note END WHERE id = ?')
      .run(nextExpiresAt, nextStatus, shouldUnsuspend ? 1 : 0, serviceId);
    db.query(`
      UPDATE invoices SET period_end = ?
      WHERE id = (SELECT id FROM invoices WHERE order_id = ? ORDER BY period_start DESC LIMIT 1)
    `).run(nextExpiresAt, svc.order_id);

    const sign = deltaDays > 0 ? `+${deltaDays}` : String(deltaDays);
    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'renewal',
      svc.status,
      nextStatus,
      `Admin điều chỉnh hạn dùng ${sign} ngày (${note})${shouldUnsuspend ? ' · tự động mở lại dịch vụ' : ''}`,
      now,
    );
    return { accountId: svc.account_id, productName: svc.product_name, nextExpiresAt, nextStatus, deltaDays };
  });

  const outcome = run.immediate();
  recordAdminAudit(
    adminId,
    'Điều chỉnh hạn dùng dịch vụ',
    'service',
    serviceId,
    `${outcome.productName}: ${outcome.deltaDays > 0 ? '+' : ''}${outcome.deltaDays} ngày (${note})`,
  );
  return outcome;
}

export function parseServiceSpecNumbers(cpu: string, ram: string, disk: string): {
  cores?: number;
  memoryMb?: number;
  diskGb?: number;
} {
  const cpuMatch = /(\d+)/.exec(cpu);
  const parsedCores = cpuMatch ? Math.trunc(Number(cpuMatch[1])) : undefined;
  const cores = parsedCores && parsedCores >= 1 && parsedCores <= 128 ? parsedCores : undefined;

  let memoryMb: number | undefined;
  const ramMatch = /(\d+(?:\.\d+)?)\s*(GB|G|MB|M)?/i.exec(ram);
  if (ramMatch) {
    const num = Number(ramMatch[1]);
    const unit = (ramMatch[2] ?? '').toUpperCase();
    const mb = unit.startsWith('M') ? Math.round(num) : Math.round(num * 1024);
    if (Number.isInteger(mb) && mb >= 256 && mb <= 524288) memoryMb = mb;
  }

  let diskGb: number | undefined;
  const diskMatch = /(\d+(?:\.\d+)?)\s*(TB|T|GB|G)?/i.exec(disk);
  if (diskMatch) {
    const num = Number(diskMatch[1]);
    const unit = (diskMatch[2] ?? '').toUpperCase();
    const gb = unit.startsWith('T') ? Math.round(num * 1024) : Math.round(num);
    if (Number.isInteger(gb) && gb >= 10 && gb <= 65536) diskGb = gb;
  }

  return { cores, memoryMb, diskGb };
}

export function adminResizeServiceSpecs(
  serviceId: string,
  input: {
    cpu: string;
    ram: string;
    disk: string;
    selectedOs?: string;
    productName?: string;
    vlanTag?: number;
    rateLimitMb?: number;
    syncProxmox?: boolean;
  },
  adminId: number,
) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const cpu = input.cpu.trim().replace(/\s+/g, ' ');
  const ram = input.ram.trim().replace(/\s+/g, ' ');
  const disk = input.disk.trim().replace(/\s+/g, ' ');
  const selectedOs = (input.selectedOs ?? '').trim();
  const productName = (input.productName ?? '').trim().replace(/\s+/g, ' ');

  if (!cpu || cpu.length > 60 || /[<>\r\n]/.test(cpu)) throw new Error('CPU không hợp lệ.');
  if (!ram || ram.length > 60 || /[<>\r\n]/.test(ram)) throw new Error('RAM không hợp lệ.');
  if (!disk || disk.length > 60 || /[<>\r\n]/.test(disk)) throw new Error('Ổ đĩa không hợp lệ.');
  if (selectedOs && (selectedOs.length > 80 || /[<>\r\n]/.test(selectedOs))) throw new Error('Hệ điều hành không hợp lệ.');
  if (productName && (productName.length < 2 || productName.length > 80 || /[<>\r\n]/.test(productName))) {
    throw new Error('Tên gói không hợp lệ.');
  }

  const db = database();
  const now = Date.now();
  const run = db.transaction(() => {
    const svc = db.query<{
      id: string;
      order_id: string;
      product_name: string;
      status: string;
      selected_os: string | null;
      proxmox_node: string | null;
      proxmox_vmid: number | null;
      product_id: string;
    }, [string]>(`
      SELECT s.id, s.order_id, s.product_name, s.status, s.selected_os, s.proxmox_node, s.proxmox_vmid, o.product_id
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ?
    `).get(serviceId);
    if (!svc || isLegacyDemoProduct(svc.product_id, svc.product_name) || svc.status === 'terminated') {
      throw new Error('Dịch vụ không thể chỉnh sửa cấu hình.');
    }

    const nextName = productName || svc.product_name;
    const nextOs = selectedOs || svc.selected_os;
    db.query('UPDATE services SET product_name = ?, cpu = ?, ram = ?, disk = ?, selected_os = ? WHERE id = ?')
      .run(nextName, cpu, ram, disk, nextOs, serviceId);
    db.query('UPDATE orders SET product_name = ?, cpu = ?, ram = ?, disk = ?, selected_os = ? WHERE id = ?')
      .run(nextName, cpu, ram, disk, nextOs, svc.order_id);

    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'status',
      svc.status,
      svc.status,
      `Admin cập nhật cấu hình: ${cpu} · ${ram} · ${disk}${nextOs ? ` · ${nextOs}` : ''}`,
      now,
    );
    return {
      nextName,
      cpu,
      ram,
      disk,
      nextOs,
      proxmoxNode: svc.proxmox_node,
      proxmoxVmid: svc.proxmox_vmid,
    };
  });

  const outcome = run.immediate();
  recordAdminAudit(
    adminId,
    'Đổi cấu hình tài nguyên dịch vụ',
    'service',
    serviceId,
    `${outcome.nextName}: ${outcome.cpu} · ${outcome.ram} · ${outcome.disk}${outcome.nextOs ? ` · ${outcome.nextOs}` : ''}`,
  );
  if (input.syncProxmox !== false && outcome.proxmoxNode && outcome.proxmoxVmid && proxmoxConfigured(outcome.proxmoxNode)) {
    const parsed = parseServiceSpecNumbers(outcome.cpu, outcome.ram, outcome.disk);
    void updateProxmoxVmResources(outcome.proxmoxNode, outcome.proxmoxVmid, {
      cores: parsed.cores,
      memoryMb: parsed.memoryMb,
      diskGb: parsed.diskGb,
      vlanTag: input.vlanTag,
      rateLimitMb: input.rateLimitMb,
    }).catch(() => {});
  }
  return outcome;
}

export function adminReassignServiceIp(serviceId: string, newIpPoolIdOrAddress: string, adminId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const raw = newIpPoolIdOrAddress.trim();
  if (!raw) throw new Error('Vui lòng chọn hoặc nhập địa chỉ IP mới.');

  const db = database();
  const now = Date.now();
  const run = db.transaction(() => {
    const svc = db.query<{
      id: string;
      account_id: number;
      product_name: string;
      location: string;
      status: string;
      ip_address: string | null;
      proxmox_node: string | null;
      proxmox_vmid: number | null;
      product_id: string;
    }, [string]>(`
      SELECT s.id, s.account_id, s.product_name, s.location, s.status, s.ip_address, s.proxmox_node, s.proxmox_vmid, o.product_id
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ?
    `).get(serviceId);
    if (!svc || isLegacyDemoProduct(svc.product_id, svc.product_name) || !['active', 'suspended'].includes(svc.status)) {
      throw new Error('Chỉ đổi được IP cho máy chủ đang hoạt động hoặc tạm ngưng.');
    }

    let nextIp = '';
    let nextNode = svc.proxmox_node ?? '';
    let cidrPrefix: number | undefined;
    let gateway: string | undefined;

    if (raw === '__auto__') {
      const picked = pickAvailableIpFromPool(db, {
        node: svc.proxmox_node,
        location: svc.location,
      });
      if (!picked) throw new Error('Kho IP không còn địa chỉ trống phù hợp.');
      nextIp = picked.ip_address;
      nextNode = picked.node || nextNode;
      cidrPrefix = picked.cidr_prefix;
      gateway = picked.gateway || undefined;
    } else if (/^[0-9a-f-]{36}$/i.test(raw)) {
      const entry = db.query<IpPoolRow, [string]>('SELECT * FROM ip_pool WHERE id = ?').get(raw);
      if (!entry) throw new Error('Không tìm thấy IP trong Kho IP.');
      if (entry.status !== 'available') throw new Error('IP đã chọn không ở trạng thái trống.');
      nextIp = entry.ip_address;
      nextNode = entry.node || nextNode;
      cidrPrefix = entry.cidr_prefix;
      gateway = entry.gateway || undefined;
    } else if (isIP(raw) !== 0) {
      const entry = db.query<{ status: string; service_id: string | null; cidr_prefix: number; gateway: string }, [string]>(
        'SELECT status, service_id, cidr_prefix, gateway FROM ip_pool WHERE ip_address = ?'
      ).get(raw);
      if (entry) {
        if (entry.status === 'assigned' && entry.service_id !== serviceId) {
          throw new Error('Địa chỉ IP này đang được gán cho máy chủ khác.');
        }
        if (entry.status === 'reserved') {
          throw new Error('Địa chỉ IP này đang được giữ chỗ (reserved).');
        }
        cidrPrefix = entry.cidr_prefix;
        gateway = entry.gateway || undefined;
      }
      nextIp = raw;
    } else {
      throw new Error('Vui lòng chọn IP từ Kho IP hoặc nhập đúng địa chỉ IPv4/IPv6.');
    }

    if (svc.ip_address === nextIp) throw new Error('Máy chủ đang sử dụng địa chỉ IP này.');

    db.query('UPDATE services SET ip_address = ?, proxmox_node = COALESCE(NULLIF(?, \'\'), proxmox_node) WHERE id = ?')
      .run(nextIp, nextNode, serviceId);
    syncServiceIpAssignment(db, serviceId, nextIp, { location: svc.location, node: nextNode });
    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'status',
      svc.status,
      svc.status,
      `Đổi địa chỉ IP từ ${svc.ip_address || 'trống'} sang ${nextIp}`,
      now,
    );
    return {
      accountId: svc.account_id,
      productName: svc.product_name,
      oldIp: svc.ip_address || 'trống',
      newIp: nextIp,
      proxmoxNode: nextNode || svc.proxmox_node,
      proxmoxVmid: svc.proxmox_vmid,
      cidrPrefix,
      gateway,
    };
  });

  const outcome = run.immediate();
  recordAdminAudit(
    adminId,
    'Đổi IP dịch vụ',
    'service',
    serviceId,
    `${outcome.productName}: ${outcome.oldIp} -> ${outcome.newIp}`,
  );
  if (outcome.proxmoxNode && outcome.proxmoxVmid && proxmoxConfigured(outcome.proxmoxNode)) {
    const prefix = outcome.cidrPrefix ?? (isIP(outcome.newIp) === 6 ? 64 : 24);
    void updateProxmoxVmCloudInit(outcome.proxmoxNode, outcome.proxmoxVmid, {
      ipCidr: `${outcome.newIp}/${prefix}`,
      gateway: outcome.gateway,
    }).catch(() => {});
  }
  void emailCustomer(
    outcome.accountId,
    `Cập nhật địa chỉ IP cho ${outcome.productName}`,
    `Địa chỉ IP của máy chủ ${outcome.productName} đã được đổi từ ${outcome.oldIp} sang ${outcome.newIp}.`,
    `/customer/services/${serviceId}/`,
  );
  return outcome;
}

export function suspendExpiredServices(now = Date.now(), graceHours = 24) {
  const cutoff = now - Math.max(0, Math.min(720, graceHours)) * 3_600_000;
  const db = database();
  const expiredRows = db.query<{ id: string; account_id: number; product_name: string }, [number, string]>(`
    SELECT s.id, s.account_id, s.product_name
    FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE s.status = 'active'
      AND s.expires_at <= ?
      AND o.product_id <> ?
      AND o.product_name NOT LIKE 'DEMO %'
  `).all(cutoff, demoProductId);

  if (!expiredRows.length) return 0;

  const run = db.transaction(() => {
    for (const svc of expiredRows) {
      db.query("UPDATE services SET status = 'suspended', status_note = 'Tự động tạm ngưng do quá hạn gia hạn' WHERE id = ? AND status = 'active'")
        .run(svc.id);
      recordServiceEvent(db, svc.id, null, 'status', 'active', 'suspended', `${svc.product_name}: Tự động tạm ngưng do quá hạn gia hạn`, now);
    }
  });
  run.immediate();

  for (const svc of expiredRows) {
    void emailCustomer(
      svc.account_id,
      `Dịch vụ ${svc.product_name} đã bị tạm ngưng do quá hạn`,
      `Dịch vụ ${svc.product_name} đã hết hạn thanh toán và vừa được chuyển sang trạng thái tạm ngưng. Vui lòng gia hạn để khôi phục hoạt động.`,
      `/customer/services/${svc.id}/`,
    );
  }
  return expiredRows.length;
}

export function runAdminMaintenanceTasks(adminId: number) {
  const issuedInvoices = issueRenewalInvoices();
  const cancelledInvoices = cancelStaleInvoices();
  const suspendedServices = suspendExpiredServices(Date.now(), 0);
  recordAdminAudit(
    adminId,
    'Chạy tác vụ vận hành định kỳ',
    'system',
    'billing-ops',
    `Tạo ${issuedInvoices} hóa đơn gia hạn, hủy ${cancelledInvoices} hóa đơn quá hạn, tạm ngưng ${suspendedServices} dịch vụ hết hạn`,
  );
  return { issuedInvoices, cancelledInvoices, suspendedServices };
}

export function getIpPoolEntry(id: string): IpPoolRow | null {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return database().query<IpPoolRow, [string]>('SELECT * FROM ip_pool WHERE id = ?').get(id) ?? null;
}

export async function adminProxmoxPowerAction(
  serviceId: string,
  action: ProxmoxPowerAction,
  adminId: number,
) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  if (!['start', 'shutdown', 'reboot', 'stop', 'reset', 'suspend', 'resume'].includes(action)) {
    throw new Error('Thao tác nguồn Proxmox không hợp lệ.');
  }

  const db = database();
  const svc = db.query<{
    id: string;
    product_name: string;
    kind: string;
    status: string;
    proxmox_node: string | null;
    proxmox_vmid: number | null;
    product_id: string;
  }, [string]>(`
    SELECT s.id, s.product_name, s.kind, s.status, s.proxmox_node, s.proxmox_vmid, o.product_id
    FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.id = ?
  `).get(serviceId);
  if (!svc || svc.kind !== 'vps' || svc.status === 'terminated' || isLegacyDemoProduct(svc.product_id, svc.product_name)) {
    throw new Error('Dịch vụ không hỗ trợ điều khiển nguồn.');
  }
  if (!svc.proxmox_node || !svc.proxmox_vmid) {
    throw new Error('Máy chủ đang được khởi tạo hoặc chưa sẵn sàng kết nối console.');
  }
  if (!proxmoxConfigured(svc.proxmox_node)) {
    throw new Error(`Chưa cấu hình kết nối Proxmox API cho node ${svc.proxmox_node}.`);
  }

  const task = await runProxmoxPowerAction(svc.proxmox_node, svc.proxmox_vmid, action);
  const now = Date.now();
  recordServiceEvent(
    db,
    serviceId,
    adminId,
    'status',
    svc.status,
    svc.status,
    `Admin gửi lệnh nguồn Proxmox: ${action} (${svc.proxmox_node} · VM ${svc.proxmox_vmid})`,
    now,
  );
  recordAdminAudit(
    adminId,
    'Điều khiển nguồn Proxmox',
    'service',
    serviceId,
    `${svc.product_name} (${svc.proxmox_node} VM ${svc.proxmox_vmid}): ${action}`,
  );
  return task;
}

export async function adminUpdateServiceProxmoxCloudInit(
  serviceId: string,
  adminId: number,
  input: {
    sshUsername?: string;
    ciPassword?: string;
    nameserver?: string;
    searchdomain?: string;
    sshPublicKey?: string;
    vlanTag?: number;
    rateLimitMb?: number;
    rebootAfter?: boolean;
  },
) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('Dịch vụ không hợp lệ.');

  const sshUsername = (input.sshUsername ?? '').trim();
  if (sshUsername && !/^[a-z_][a-z0-9_-]{0,31}$/.test(sshUsername)) {
    throw new Error('Tên user Cloud-Init không hợp lệ.');
  }
  const ciPassword = input.ciPassword ?? '';
  if (ciPassword && (/[\r\n\0]/.test(ciPassword) || ciPassword.length > 128)) {
    throw new Error('Mật khẩu Cloud-Init tối đa 128 ký tự và không chứa ký tự xuống dòng.');
  }
  const normalizedSshKey = input.sshPublicKey?.trim() ? normalizeSshPublicKey(input.sshPublicKey) : undefined;
  if (input.sshPublicKey?.trim() && !normalizedSshKey) {
    throw new Error('SSH public key không hợp lệ.');
  }

  const db = database();
  const svc = db.query<{
    id: string;
    order_id: string;
    product_name: string;
    kind: string;
    status: string;
    proxmox_node: string | null;
    proxmox_vmid: number | null;
    product_id: string;
  }, [string]>(`
    SELECT s.id, s.order_id, s.product_name, s.kind, s.status, s.proxmox_node, s.proxmox_vmid, o.product_id
    FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.id = ?
  `).get(serviceId);
  if (!svc || svc.kind !== 'vps' || svc.status === 'terminated' || isLegacyDemoProduct(svc.product_id, svc.product_name)) {
    throw new Error('Dịch vụ không thể cập nhật Cloud-Init.');
  }

  let proxmoxSynced = false;
  const hasProxmoxTarget = Boolean(svc.proxmox_node && svc.proxmox_vmid && proxmoxConfigured(svc.proxmox_node));
  if (hasProxmoxTarget && svc.proxmox_node && svc.proxmox_vmid) {
    const hasCiFields = Boolean(sshUsername || ciPassword || input.nameserver?.trim() || input.searchdomain?.trim() || normalizedSshKey);
    if (hasCiFields) {
      await updateProxmoxVmCloudInit(svc.proxmox_node, svc.proxmox_vmid, {
        ciuser: sshUsername || undefined,
        cipassword: ciPassword || undefined,
        nameserver: input.nameserver?.trim() || undefined,
        searchdomain: input.searchdomain?.trim() || undefined,
        sshPublicKey: normalizedSshKey,
      });
      proxmoxSynced = true;
    }
    if ((input.vlanTag && input.vlanTag > 0) || (input.rateLimitMb && input.rateLimitMb > 0)) {
      await updateProxmoxVmResources(svc.proxmox_node, svc.proxmox_vmid, {
        vlanTag: input.vlanTag && input.vlanTag > 0 ? input.vlanTag : undefined,
        rateLimitMb: input.rateLimitMb && input.rateLimitMb > 0 ? input.rateLimitMb : undefined,
      });
      proxmoxSynced = true;
    }
    if (input.rebootAfter) {
      await runProxmoxPowerAction(svc.proxmox_node, svc.proxmox_vmid, 'reboot');
    }
  }

  const now = Date.now();
  const run = db.transaction(() => {
    if (sshUsername) {
      db.query('UPDATE services SET ssh_username = ? WHERE id = ?').run(sshUsername, serviceId);
    }
    if (normalizedSshKey) {
      db.query('UPDATE orders SET ssh_public_key = ? WHERE id = ?').run(normalizedSshKey, svc.order_id);
    }
    const details = [
      sshUsername ? `user=${sshUsername}` : '',
      ciPassword ? 'đổi mật khẩu root/CI' : '',
      input.nameserver?.trim() ? `DNS=${input.nameserver.trim()}` : '',
      input.vlanTag ? `VLAN=${input.vlanTag}` : '',
      input.rateLimitMb ? `Rate=${input.rateLimitMb}MB/s` : '',
      proxmoxSynced ? 'đã đẩy xuống Proxmox Cloud-Init' : 'đã lưu hồ sơ',
      input.rebootAfter && hasProxmoxTarget ? 'đã gửi reboot' : '',
    ].filter(Boolean).join(', ');
    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'status',
      svc.status,
      svc.status,
      `Cập nhật Cloud-Init / Mạng: ${details || 'đã lưu cấu hình'}`,
      now,
    );
  });
  run.immediate();

  recordAdminAudit(
    adminId,
    'Cập nhật Cloud-Init Proxmox',
    'service',
    serviceId,
    `${svc.product_name}${proxmoxSynced ? ` (${svc.proxmox_node} VM ${svc.proxmox_vmid})` : ' (chỉ hồ sơ)'}`,
  );
  return { proxmoxSynced };
}

export async function adminSyncServiceAgentIp(serviceId: string, adminId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('Dịch vụ không hợp lệ.');

  const db = database();
  const svc = db.query<{
    id: string;
    product_name: string;
    kind: string;
    status: string;
    location: string;
    ip_address: string | null;
    proxmox_node: string | null;
    proxmox_vmid: number | null;
    product_id: string;
  }, [string]>(`
    SELECT s.id, s.product_name, s.kind, s.status, s.location, s.ip_address, s.proxmox_node, s.proxmox_vmid, o.product_id
    FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.id = ?
  `).get(serviceId);
  if (!svc || svc.kind !== 'vps' || svc.status === 'terminated' || isLegacyDemoProduct(svc.product_id, svc.product_name)) {
    throw new Error('Dịch vụ không thể đồng bộ IP.');
  }
  if (!svc.proxmox_node || !svc.proxmox_vmid) {
    throw new Error('Máy chủ đang được khởi tạo hoặc chưa sẵn sàng kết nối console.');
  }
  if (!proxmoxConfigured(svc.proxmox_node)) {
    throw new Error(`Chưa cấu hình kết nối Proxmox API cho node ${svc.proxmox_node}.`);
  }

  const agentIp = await getProxmoxVmAgentIp(svc.proxmox_node, svc.proxmox_vmid);
  if (!agentIp || isIP(agentIp) === 0) {
    throw new Error('QEMU Guest Agent chưa phản hồi địa chỉ IP hoặc VM đang tắt.');
  }

  const now = Date.now();
  const run = db.transaction(() => {
    db.query('UPDATE services SET ip_address = ? WHERE id = ?').run(agentIp, serviceId);
    syncServiceIpAssignment(db, serviceId, agentIp, { location: svc.location, node: svc.proxmox_node });
    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'status',
      svc.status,
      svc.status,
      `Đồng bộ IP từ QEMU Guest Agent: ${svc.ip_address || 'trống'} -> ${agentIp}`,
      now,
    );
  });
  run.immediate();

  recordAdminAudit(
    adminId,
    'Đồng bộ IP từ Guest Agent',
    'service',
    serviceId,
    `${svc.product_name}: ${agentIp}`,
  );
  return { ipAddress: agentIp };
}

export async function adminReinstallServiceOs(
  serviceId: string,
  adminId: number,
  input: {
    selectedOs: string;
    templateVmid?: number;
    ciPassword?: string;
    sshPublicKey?: string;
  },
) {
  if (!/^[0-9a-f-]{36}$/i.test(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const selectedOs = input.selectedOs.trim();
  if (!VPS_OS_OPTIONS.includes(selectedOs as (typeof VPS_OS_OPTIONS)[number])) {
    throw new Error('Hệ điều hành không thuộc danh sách hỗ trợ.');
  }
  const normalizedSshKey = input.sshPublicKey?.trim() ? normalizeSshPublicKey(input.sshPublicKey) : undefined;
  if (input.sshPublicKey?.trim() && !normalizedSshKey) {
    throw new Error('SSH public key không hợp lệ.');
  }

  const db = database();
  const svc = db.query<{
    id: string;
    order_id: string;
    account_id: number;
    product_name: string;
    kind: string;
    status: string;
    location: string;
    cpu: string;
    ram: string;
    disk: string;
    hostname: string | null;
    ip_address: string | null;
    ssh_username: string | null;
    proxmox_node: string | null;
    ssh_public_key: string | null;
    product_id: string;
  }, [string]>(`
    SELECT s.id, s.order_id, s.account_id, s.product_name, s.kind, s.status, s.location,
           s.cpu, s.ram, s.disk, s.hostname, s.ip_address, s.ssh_username, s.proxmox_node,
           o.ssh_public_key, o.product_id
    FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.id = ?
  `).get(serviceId);
  if (!svc || svc.kind !== 'vps' || svc.status === 'terminated' || isLegacyDemoProduct(svc.product_id, svc.product_name)) {
    throw new Error('Dịch vụ không thể cài lại hệ điều hành.');
  }

  const now = Date.now();
  const updateTx = db.transaction(() => {
    db.query('UPDATE services SET selected_os = ? WHERE id = ?').run(selectedOs, serviceId);
    db.query('UPDATE orders SET selected_os = ?, ssh_public_key = COALESCE(?, ssh_public_key) WHERE id = ?')
      .run(selectedOs, normalizedSshKey ?? null, svc.order_id);
    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'status',
      svc.status,
      svc.status,
      `Cài lại hệ điều hành: ${selectedOs}`,
      now,
    );
  });
  updateTx.immediate();

  recordAdminAudit(
    adminId,
    'Cài lại OS / Rebuild VPS',
    'service',
    serviceId,
    `${svc.product_name} -> ${selectedOs}${input.templateVmid ? ` (Template ${input.templateVmid})` : ''}`,
  );

  let taskId: string | undefined;
  const tplVmid = input.templateVmid ? Math.trunc(Number(input.templateVmid)) : undefined;
  if (tplVmid && tplVmid >= 100) {
    if (!svc.proxmox_node) throw new Error('Cần gắn Proxmox Node cho VPS trước khi clone lại từ Template.');
    if (!proxmoxConfigured(svc.proxmox_node)) {
      throw new Error(`Chưa cấu hình kết nối Proxmox API cho node ${svc.proxmox_node}.`);
    }
    const nextVmid = await getNextProxmoxVmid(svc.proxmox_node);
    if (!nextVmid) throw new Error('Không lấy được VMID trống tiếp theo từ Proxmox.');

    const ipRow = svc.ip_address
      ? db.query<{ cidr_prefix: number; gateway: string; bridge: string }, [string]>(
          'SELECT cidr_prefix, gateway, bridge FROM ip_pool WHERE ip_address = ?'
        ).get(svc.ip_address)
      : null;

    const specs = parseServiceSpecNumbers(svc.cpu, svc.ram, svc.disk);
    const hostname = svc.hostname || `vps-${serviceId.slice(0, 8)}.micahost.vn`;
    const prefix = ipRow?.cidr_prefix ?? (svc.ip_address && isIP(svc.ip_address) === 6 ? 64 : 24);
    const task = await queueProxmoxProvision(
      serviceId,
      adminId,
      {
        node: svc.proxmox_node,
        templateVmid: tplVmid,
        newVmid: nextVmid,
        hostname,
        bridge: ipRow?.bridge || 'vmbr0',
        cores: specs.cores,
        memoryMb: specs.memoryMb,
        diskGb: specs.diskGb,
        ipCidr: svc.ip_address ? `${svc.ip_address}/${prefix}` : 'dhcp',
        gateway: ipRow?.gateway || undefined,
        sshUsername: svc.ssh_username || 'root',
        sshPublicKey: normalizedSshKey ?? svc.ssh_public_key ?? undefined,
        ciPassword: input.ciPassword || undefined,
        startAfterCreate: true,
      },
      true,
    );
    taskId = task.taskId;
  }

  return { selectedOs, taskId };
}

export interface OvhSyncItemResult {
  productId: string;
  productName: string;
  ovhPlanCode: string;
  sourcePrice: number;
  currency: string;
  previousPrice: number | null;
  newPrice: number;
  updated: boolean;
}

export interface OvhSyncReport {
  source: 'live' | 'cache' | 'curated';
  warning?: string;
  dryRun: boolean;
  checkedCount: number;
  updatedCount: number;
  items: OvhSyncItemResult[];
  syncedAt: number;
}

export function linkCatalogProductToOvh(
  adminUserId: number,
  productId: string,
  input: {
    ovhPlanCode: string;
    ovhAutoSync: boolean;
    ovhMarkupOverride?: number | null;
    applyCalculatedPriceNow?: boolean;
  },
) {
  const cleanProductId = productId.trim();
  const cleanPlanCode = input.ovhPlanCode.trim();
  if (!cleanProductId) throw new Error('Thiếu mã sản phẩm cần liên kết.');

  const db = database();
  const row = db.query<CatalogRow, [string, string, string]>(
    'SELECT * FROM catalog_products WHERE id = ? AND id NOT IN (?, ?)',
  ).get(cleanProductId, demoProductId, walletTopupProductId);
  if (!row) throw new Error('Không tìm thấy sản phẩm trong danh mục.');

  const existingCfg = product(row).provision_config ?? {};
  const nextCfg: ProductProvisionConfig = { ...existingCfg };
  const ovhSettings = getOvhCloudSettings();

  if (!cleanPlanCode) {
    delete nextCfg.ovhPlanCode;
    delete nextCfg.ovhSourcePrice;
    delete nextCfg.ovhCurrency;
    delete nextCfg.ovhMarkupOverride;
    delete nextCfg.ovhAutoSync;
    delete nextCfg.ovhLastSyncAt;
    const cleaned = sanitizeProvisionConfig(nextCfg);
    db.query('UPDATE catalog_products SET provision_config = ? WHERE id = ?')
      .run(cleaned ? JSON.stringify(cleaned) : null, cleanProductId);
    recordAdminAudit(adminUserId, 'Gỡ liên kết OVHcloud', 'product', cleanProductId, row.name);
    return { productId: cleanProductId, ovhPlanCode: '', retailVnd: row.monthly_price };
  }

  const ovhPlan = findCuratedOvhPlan(cleanPlanCode, ovhSettings.sourceCurrency);
  if (!ovhPlan) throw new Error(`Mã gói OVHcloud "${cleanPlanCode}" không nằm trong danh sách hỗ trợ.`);

  const override =
    input.ovhMarkupOverride !== undefined &&
    input.ovhMarkupOverride !== null &&
    Number.isFinite(Number(input.ovhMarkupOverride))
      ? Math.max(-20, Math.min(500, Math.round(Number(input.ovhMarkupOverride) * 10) / 10))
      : undefined;

  nextCfg.ovhPlanCode = ovhPlan.planCode;
  nextCfg.ovhSourcePrice = ovhPlan.sourcePrice;
  nextCfg.ovhCurrency = ovhPlan.currency;
  nextCfg.ovhAutoSync = Boolean(input.ovhAutoSync);
  if (override !== undefined) nextCfg.ovhMarkupOverride = override;
  else delete nextCfg.ovhMarkupOverride;

  let nextPrice = row.monthly_price;
  const pricing = calculateOvhRetailPriceVnd(ovhPlan.sourcePrice, ovhSettings, override ?? null);
  if (input.applyCalculatedPriceNow) {
    nextPrice = pricing.retailVnd;
    nextCfg.ovhLastSyncAt = Date.now();
  }

  const cleaned = sanitizeProvisionConfig(nextCfg);
  const canPublish = row.enabled === 1 && nextPrice !== null && nextPrice > 0 && product(row).locations.length > 0;
  db.query('UPDATE catalog_products SET monthly_price = ?, is_template = CASE WHEN ? > 0 THEN 0 ELSE is_template END, enabled = ?, provision_config = ? WHERE id = ?')
    .run(nextPrice, nextPrice ?? 0, canPublish ? 1 : row.enabled, cleaned ? JSON.stringify(cleaned) : null, cleanProductId);

  recordAdminAudit(
    adminUserId,
    'Liên kết gói với OVHcloud',
    'product',
    cleanProductId,
    `${row.name} <-> ${ovhPlan.planCode} (${ovhPlan.sourcePrice} ${ovhPlan.currency})${input.applyCalculatedPriceNow ? ` · giá mới ${nextPrice}₫` : ''}`,
  );
  return { productId: cleanProductId, ovhPlanCode: ovhPlan.planCode, retailVnd: pricing.retailVnd };
}

export async function syncCatalogPricesFromOvh(
  adminUserId: number,
  options?: { dryRun?: boolean; onlyAutoSync?: boolean; forceFallback?: boolean },
): Promise<OvhSyncReport> {
  const settings = getOvhCloudSettings();
  const catalogResult = options?.forceFallback
    ? { plans: CURATED_OVH_VPS_CATALOG.map((p) => findCuratedOvhPlan(p.planCode, settings.sourceCurrency)!).filter(Boolean), source: 'curated' as const, fetchedAt: Date.now() }
    : await fetchOvhPublicVpsCatalog({ live: true });

  const planByCode = new Map<string, OvhCatalogPlan>();
  for (const plan of catalogResult.plans) {
    planByCode.set(plan.planCode, plan);
  }

  const allProducts = listCatalogProducts(false);
  const dryRun = Boolean(options?.dryRun);
  const onlyAuto = options?.onlyAutoSync !== false;
  const now = Date.now();
  const items: OvhSyncItemResult[] = [];
  let updatedCount = 0;

  const db = database();
  const applyTx = db.transaction((updates: Array<{ id: string; price: number; cfgJson: string; autoPublish: boolean }>) => {
    for (const u of updates) {
      db.query(`
        UPDATE catalog_products
        SET monthly_price = ?,
            is_template = 0,
            enabled = CASE WHEN ? = 1 AND locations <> '[]' THEN 1 ELSE enabled END,
            provision_config = ?
        WHERE id = ?
      `).run(u.price, u.autoPublish ? 1 : 0, u.cfgJson, u.id);
    }
  });

  const pendingUpdates: Array<{ id: string; price: number; cfgJson: string; autoPublish: boolean }> = [];

  for (const prod of allProducts) {
    const cfg = prod.provision_config;
    const planCode = cfg?.ovhPlanCode?.trim();
    if (!planCode) continue;
    if (onlyAuto && cfg?.ovhAutoSync === false) continue;

    const ovhPlan = planByCode.get(planCode);
    if (!ovhPlan) continue;

    const calc = calculateOvhRetailPriceVnd(ovhPlan.sourcePrice, settings, cfg?.ovhMarkupOverride ?? null);
    const changed = prod.monthly_price !== calc.retailVnd || cfg?.ovhSourcePrice !== ovhPlan.sourcePrice || cfg?.ovhCurrency !== ovhPlan.currency;

    items.push({
      productId: prod.id,
      productName: prod.name,
      ovhPlanCode: planCode,
      sourcePrice: ovhPlan.sourcePrice,
      currency: ovhPlan.currency,
      previousPrice: prod.monthly_price,
      newPrice: calc.retailVnd,
      updated: changed && !dryRun,
    });

    if (!dryRun && changed) {
      updatedCount++;
      const nextCfg: ProductProvisionConfig = {
        ...cfg,
        ovhPlanCode: planCode,
        ovhSourcePrice: ovhPlan.sourcePrice,
        ovhCurrency: ovhPlan.currency,
        ovhLastSyncAt: now,
      };
      pendingUpdates.push({
        id: prod.id,
        price: calc.retailVnd,
        cfgJson: JSON.stringify(sanitizeProvisionConfig(nextCfg) ?? nextCfg),
        autoPublish: settings.autoPublishImported,
      });
    }
  }

  if (!dryRun && pendingUpdates.length > 0) {
    applyTx.immediate(pendingUpdates);
  }

  const summaryText = dryRun
    ? `Xem trước ${items.length} gói liên kết (${catalogResult.source})`
    : `Đã đồng bộ ${updatedCount}/${items.length} gói từ nguồn ${catalogResult.source}`;

  if (!dryRun) {
    saveOvhCloudSettings({
      lastSyncAt: now,
      lastSyncSummary: summaryText,
    });
    recordAdminAudit(adminUserId, 'Đồng bộ giá từ OVHcloud', 'ovhcloud', catalogResult.source, summaryText);
  }

  return {
    source: catalogResult.source,
    warning: 'warning' in catalogResult ? catalogResult.warning : undefined,
    dryRun,
    checkedCount: items.length,
    updatedCount,
    items,
    syncedAt: now,
  };
}

export interface AdminFinancialReport {
  totalNetRevenue: number;
  estimatedMrr: number;
  averageOrderValue: number;
  unpaidAmount: number;
  unpaidCount: number;
  paidOrderCount: number;
  totalOrderCount: number;
  conversionRatePercent: number;
  activeServicesCount: number;
  suspendedServicesCount: number;
  pendingProvisionCount: number;
  monthlySeries: Array<{ key: string; label: string; revenue: number; paidCount: number }>;
  categoryBreakdown: Array<{ kind: string; label: string; revenue: number; paidCount: number; activeCount: number }>;
  topCustomers: Array<{ accountId: number; email: string; totalSpent: number; paidCount: number; activeServices: number }>;
}

export function getAdminFinancialReport(): AdminFinancialReport {
  const db = database();
  const now = Date.now();

  const paidInvoices = db.query<{ amount: number; paid_at: number; panel_type: string; kind: string; account_id: number }, [string]>(`
    SELECT i.amount, COALESCE(i.paid_at, i.period_start) AS paid_at, o.panel_type, o.kind, i.account_id
    FROM invoices i
    JOIN orders o ON o.id = i.order_id
    WHERE i.status = 'paid' AND i.refunded_at IS NULL AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
  `).all(demoProductId);

  const unpaidRow = db.query<{ cnt: number; total: number }, [string]>(`
    SELECT COUNT(*) AS cnt, COALESCE(SUM(i.amount), 0) AS total
    FROM invoices i
    JOIN orders o ON o.id = i.order_id
    WHERE i.status = 'unpaid' AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
  `).get(demoProductId);

  const orderTotals = db.query<{ total: number; paid: number }, [string, string]>(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN status IN ('paid', 'provisioning', 'active') THEN 1 ELSE 0 END) AS paid
    FROM orders
    WHERE product_id NOT IN (?, ?) AND product_name NOT LIKE 'DEMO %'
  `).get(demoProductId, walletTopupProductId);

  const mrrRow = db.query<{ mrr: number }, [number, string]>(`
    SELECT COALESCE(SUM(o.monthly_price), 0) AS mrr
    FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE s.status = 'active' AND s.expires_at > ? AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
  `).get(now, demoProductId);

  const svcCounts = db.query<{ active: number; suspended: number; pending_prov: number }, [number, string]>(`
    SELECT
      SUM(CASE WHEN s.status = 'active' AND s.expires_at > ? THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN s.status = 'suspended' THEN 1 ELSE 0 END) AS suspended,
      SUM(CASE WHEN s.status IN ('pending', 'provisioning') THEN 1 ELSE 0 END) AS pending_prov
    FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
  `).get(now, demoProductId);

  /* Dựng 6 tháng gần nhất theo giờ Việt Nam để biểu đồ luôn đủ trục ngay cả khi tháng chưa có doanh thu */
  const vnDate = new Date(now + 7 * 3600_000);
  const monthMap = new Map<string, { key: string; label: string; revenue: number; paidCount: number }>();
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(vnDate.getUTCFullYear(), vnDate.getUTCMonth() - i, 1));
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const label = `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
    monthMap.set(ym, { key: ym, label, revenue: 0, paidCount: 0 });
  }

  const kindLabels: Record<string, string> = {
    vps: 'Cloud VPS',
    game: 'Game Server',
    web: 'Server / Container',
    wallet: 'Nạp tiền Ví',
  };
  const categoryMap = new Map<string, { kind: string; label: string; revenue: number; paidCount: number; activeCount: number }>();
  for (const [kind, label] of Object.entries(kindLabels)) {
    categoryMap.set(kind, { kind, label, revenue: 0, paidCount: 0, activeCount: 0 });
  }

  let totalNetRevenue = 0;
  for (const inv of paidInvoices) {
    totalNetRevenue += inv.amount;
    const d = new Date(inv.paid_at + 7 * 3600_000);
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const slot = monthMap.get(ym);
    if (slot) {
      slot.revenue += inv.amount;
      slot.paidCount += 1;
    }
    const kKey = inv.panel_type || (inv.kind === 'vps' ? 'vps' : 'web');
    const cat = categoryMap.get(kKey) ?? { kind: kKey, label: kindLabels[kKey] ?? kKey, revenue: 0, paidCount: 0, activeCount: 0 };
    cat.revenue += inv.amount;
    cat.paidCount += 1;
    categoryMap.set(kKey, cat);
  }

  const activeByPanel = db.query<{ panel_key: string; cnt: number }, [number, string]>(`
    SELECT COALESCE(NULLIF(s.panel_type, ''), o.panel_type) AS panel_key, COUNT(*) AS cnt
    FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE s.status = 'active' AND s.expires_at > ? AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
    GROUP BY panel_key
  `).all(now, demoProductId);
  for (const row of activeByPanel) {
    const cat = categoryMap.get(row.panel_key);
    if (cat) cat.activeCount = row.cnt;
  }

  const topCustomers = db.query<{ accountId: number; email: string; totalSpent: number; paidCount: number; activeServices: number }, [number, string]>(`
    SELECT a.id AS accountId, a.email,
      COALESCE(SUM(CASE WHEN i.status = 'paid' AND i.refunded_at IS NULL THEN i.amount ELSE 0 END), 0) AS totalSpent,
      SUM(CASE WHEN i.status = 'paid' AND i.refunded_at IS NULL THEN 1 ELSE 0 END) AS paidCount,
      (SELECT COUNT(*) FROM services s WHERE s.account_id = a.id AND s.status = 'active' AND s.expires_at > ?) AS activeServices
    FROM accounts a
    JOIN invoices i ON i.account_id = a.id
    JOIN orders o ON o.id = i.order_id
    WHERE o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
    GROUP BY a.id, a.email
    HAVING totalSpent > 0
    ORDER BY totalSpent DESC
    LIMIT 10
  `).all(now, demoProductId);

  const paidOrderCount = Number(orderTotals?.paid ?? 0);
  const totalOrderCount = Number(orderTotals?.total ?? 0);
  const paidCountAll = paidInvoices.length;

  return {
    totalNetRevenue,
    estimatedMrr: Number(mrrRow?.mrr ?? 0),
    averageOrderValue: paidCountAll > 0 ? Math.round(totalNetRevenue / paidCountAll) : 0,
    unpaidAmount: Number(unpaidRow?.total ?? 0),
    unpaidCount: Number(unpaidRow?.cnt ?? 0),
    paidOrderCount,
    totalOrderCount,
    conversionRatePercent: totalOrderCount > 0 ? Math.round((paidOrderCount / totalOrderCount) * 1000) / 10 : 0,
    activeServicesCount: Number(svcCounts?.active ?? 0),
    suspendedServicesCount: Number(svcCounts?.suspended ?? 0),
    pendingProvisionCount: Number(svcCounts?.pending_prov ?? 0),
    monthlySeries: Array.from(monthMap.values()),
    categoryBreakdown: Array.from(categoryMap.values()).sort((a, b) => b.revenue - a.revenue),
    topCustomers,
  };
}

export interface AutomationSettings {
  renewalLeadDays: number;
  staleInvoiceCancelDays: number;
  suspendGraceHours: number;
  autoSyncOvhEnabled: boolean;
  lastSweepAt: number | null;
  lastSweepSummary: string;
}

const AUTOMATION_SETTINGS_KEY = 'automation_settings';

export function getAutomationSettings(): AutomationSettings {
  const row = database().query<{ value: string }, [string]>('SELECT value FROM shop_settings WHERE key = ?').get(AUTOMATION_SETTINGS_KEY);
  let parsed: Partial<AutomationSettings> = {};
  if (row?.value) {
    try { parsed = JSON.parse(row.value) as Partial<AutomationSettings>; } catch {}
  }
  const lead = Number(parsed.renewalLeadDays);
  const stale = Number(parsed.staleInvoiceCancelDays);
  const grace = Number(parsed.suspendGraceHours);
  return {
    renewalLeadDays: Number.isInteger(lead) && lead >= 1 && lead <= 30 ? lead : 7,
    staleInvoiceCancelDays: Number.isInteger(stale) && stale >= 1 && stale <= 30 ? stale : 3,
    suspendGraceHours: Number.isInteger(grace) && grace >= 0 && grace <= 720 ? grace : 24,
    autoSyncOvhEnabled: Boolean(parsed.autoSyncOvhEnabled),
    lastSweepAt: typeof parsed.lastSweepAt === 'number' && Number.isFinite(parsed.lastSweepAt) ? parsed.lastSweepAt : null,
    lastSweepSummary: typeof parsed.lastSweepSummary === 'string' ? parsed.lastSweepSummary : '',
  };
}

export function saveAutomationSettings(adminUserId: number, input: Partial<AutomationSettings>): AutomationSettings {
  const current = getAutomationSettings();
  const lead = input.renewalLeadDays !== undefined ? Math.trunc(Number(input.renewalLeadDays)) : current.renewalLeadDays;
  const stale = input.staleInvoiceCancelDays !== undefined ? Math.trunc(Number(input.staleInvoiceCancelDays)) : current.staleInvoiceCancelDays;
  const grace = input.suspendGraceHours !== undefined ? Math.trunc(Number(input.suspendGraceHours)) : current.suspendGraceHours;

  if (!Number.isFinite(lead) || lead < 1 || lead > 30) throw new Error('Số ngày tạo hóa đơn gia hạn trước hạn phải từ 1–30 ngày.');
  if (!Number.isFinite(stale) || stale < 1 || stale > 30) throw new Error('Số ngày hủy hóa đơn quá hạn phải từ 1–30 ngày.');
  if (!Number.isFinite(grace) || grace < 0 || grace > 720) throw new Error('Thời gian ân hạn trước khi tạm ngưng phải từ 0–720 giờ.');

  const next: AutomationSettings = {
    renewalLeadDays: lead,
    staleInvoiceCancelDays: stale,
    suspendGraceHours: grace,
    autoSyncOvhEnabled: input.autoSyncOvhEnabled !== undefined ? Boolean(input.autoSyncOvhEnabled) : current.autoSyncOvhEnabled,
    lastSweepAt: input.lastSweepAt !== undefined ? input.lastSweepAt : current.lastSweepAt,
    lastSweepSummary: input.lastSweepSummary !== undefined ? input.lastSweepSummary.slice(0, 240) : current.lastSweepSummary,
  };

  database()
    .query('INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(AUTOMATION_SETTINGS_KEY, JSON.stringify(next), Date.now());
  recordAdminAudit(
    adminUserId,
    'Cấu hình Tự động hóa',
    'settings',
    AUTOMATION_SETTINGS_KEY,
    `Gia hạn trước ${lead}d · Hủy HD ${stale}d · Ân hạn ngưng ${grace}h`,
  );
  return next;
}

export interface AdminServerScheduleRow extends ServerSchedule {
  service_name: string;
  customer_email: string;
  proxmox_node: string | null;
  proxmox_vmid: number | null;
}

export function listAllAdminServerSchedules(): AdminServerScheduleRow[] {
  return database().query<AdminServerScheduleRow, []>(`
    SELECT sc.*, s.product_name AS service_name, a.email AS customer_email, s.proxmox_node, s.proxmox_vmid
    FROM server_schedules sc
    JOIN services s ON s.id = sc.service_id
    JOIN accounts a ON a.id = sc.account_id
    ORDER BY sc.enabled DESC, sc.run_hour ASC, sc.run_minute ASC, sc.created_at DESC
    LIMIT 100
  `).all();
}

export function adminToggleServerSchedule(adminUserId: number, scheduleId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(scheduleId)) throw new Error('Mã lịch tác vụ không hợp lệ.');
  const db = database();
  const row = db.query<{ id: string; enabled: number; name: string }, [string]>(
    'SELECT id, enabled, name FROM server_schedules WHERE id = ?',
  ).get(scheduleId);
  if (!row) throw new Error('Không tìm thấy lịch tác vụ.');
  const nextEnabled = row.enabled === 1 ? 0 : 1;
  db.query('UPDATE server_schedules SET enabled = ? WHERE id = ?').run(nextEnabled, scheduleId);
  recordAdminAudit(adminUserId, nextEnabled ? 'Bật lịch tác vụ máy chủ' : 'Tạm dừng lịch tác vụ máy chủ', 'schedule', scheduleId, row.name);
  return { enabled: nextEnabled === 1 };
}

export function adminDeleteServerSchedule(adminUserId: number, scheduleId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(scheduleId)) throw new Error('Mã lịch tác vụ không hợp lệ.');
  const db = database();
  const row = db.query<{ id: string; name: string }, [string]>(
    'SELECT id, name FROM server_schedules WHERE id = ?',
  ).get(scheduleId);
  if (!row) throw new Error('Không tìm thấy lịch tác vụ.');
  db.query('DELETE FROM server_schedules WHERE id = ?').run(scheduleId);
  recordAdminAudit(adminUserId, 'Xóa lịch tác vụ máy chủ', 'schedule', scheduleId, row.name);
}

export interface SystemHealthDiagnostics {
  dbPath: string;
  journalMode: string;
  dbSizeBytes: number;
  uptimeSeconds: number;
  runtimeVersion: string;
  schedulerActive: boolean;
  proxmoxProvisionActive: boolean;
  tableCounts: {
    accounts: number;
    catalogProducts: number;
    orders: number;
    invoices: number;
    services: number;
    ipPool: number;
    infraNodes: number;
    coupons: number;
    schedules: number;
    auditLogs: number;
  };
}

export function getSystemHealthDiagnostics(): SystemHealthDiagnostics {
  const db = database();
  const dbPath = process.env.MICAHOST_DB ?? resolve('data', 'micahost.sqlite');
  let dbSizeBytes = 0;
  if (dbPath !== ':memory:') {
    try { dbSizeBytes = statSync(dbPath).size; } catch {}
  }
  if (!dbSizeBytes) {
    try {
      const pageCount = db.query<{ page_count: number }, []>('PRAGMA page_count').get()?.page_count ?? 0;
      const pageSize = db.query<{ page_size: number }, []>('PRAGMA page_size').get()?.page_size ?? 4096;
      dbSizeBytes = pageCount * pageSize;
    } catch {}
  }
  const journalRow = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get();
  const countTable = (table: string) => db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0;

  return {
    dbPath,
    journalMode: String(journalRow?.journal_mode ?? 'wal').toUpperCase(),
    dbSizeBytes,
    uptimeSeconds: Math.floor(process.uptime()),
    runtimeVersion: `Bun ${typeof Bun !== 'undefined' ? Bun.version : process.version}`,
    schedulerActive: Boolean(scheduler),
    proxmoxProvisionActive: Boolean(proxmoxProvisionTimer),
    tableCounts: {
      accounts: countTable('accounts'),
      catalogProducts: countTable('catalog_products'),
      orders: countTable('orders'),
      invoices: countTable('invoices'),
      services: countTable('services'),
      ipPool: countTable('ip_pool'),
      infraNodes: countTable('infra_nodes'),
      coupons: countTable('coupons'),
      schedules: countTable('server_schedules'),
      auditLogs: countTable('admin_audit_logs'),
    },
  };
}

export const ABUSE_CATEGORIES = [
  'ddos',
  'spam',
  'phishing',
  'malware',
  'scanning',
  'bruteforce',
  'mining',
  'dmca',
  'proxy_tor',
  'resource_abuse',
  'tos_violation',
  'other',
] as const;
export type AbuseCategory = (typeof ABUSE_CATEGORIES)[number];
export type AbuseSeverity = 'low' | 'medium' | 'high';
export type AbuseStatus = 'pending' | 'actioned' | 'resolved';

export interface AbuseReportRow {
  id: string;
  service_id: string;
  account_id: number;
  customer_email: string;
  service_label: string;
  service_status: string;
  ip_address: string;
  category: AbuseCategory;
  severity: AbuseSeverity;
  summary: string;
  status: AbuseStatus;
  action_taken: string;
  resolution_note: string;
  created_by_admin_id: number | null;
  resolved_by_admin_id: number | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
}

export function listAbuseReports(statusFilter?: string): AbuseReportRow[] {
  const db = database();
  const cleanFilter = statusFilter && ['pending', 'actioned', 'resolved'].includes(statusFilter) ? statusFilter : '';
  const where = cleanFilter ? 'WHERE r.status = ?' : '';
  const stmt = db.query<AbuseReportRow, string[]>(`
    SELECT r.*, a.email AS customer_email,
           COALESCE(NULLIF(s.display_name, ''), NULLIF(s.hostname, ''), o.product_name, r.service_id) AS service_label,
           COALESCE(s.status, 'unknown') AS service_status,
           COALESCE(s.ip_address, '') AS ip_address
    FROM abuse_reports r
    JOIN accounts a ON a.id = r.account_id
    LEFT JOIN services s ON s.id = r.service_id
    LEFT JOIN orders o ON o.id = s.order_id
    ${where}
    ORDER BY CASE r.status WHEN 'pending' THEN 0 WHEN 'actioned' THEN 1 ELSE 2 END, r.created_at DESC
  `);
  return cleanFilter ? stmt.all(cleanFilter) : stmt.all();
}

export function createAbuseReport(input: {
  serviceId: string;
  category: AbuseCategory;
  severity: AbuseSeverity;
  summary: string;
  suspendNow?: boolean;
  adminId: number;
  adminEmail: string;
}): AbuseReportRow {
  const summary = input.summary.trim();
  if (summary.length < 4 || summary.length > 1000) throw new Error('Mô tả vi phạm cần từ 4 đến 1000 ký tự.');
  const category: AbuseCategory = (ABUSE_CATEGORIES as readonly string[]).includes(input.category) ? input.category : 'other';
  const severity: AbuseSeverity = ['low', 'medium', 'high'].includes(input.severity) ? input.severity : 'medium';

  const db = database();
  const svc = db.query<{ id: string; account_id: number; status: string }, [string]>(
    'SELECT id, account_id, status FROM services WHERE id = ?'
  ).get(input.serviceId.trim());
  if (!svc) throw new Error('Không tìm thấy dịch vụ.');

  const id = randomUUID();
  const now = Date.now();
  const status: AbuseStatus = input.suspendNow ? 'actioned' : 'pending';
  const actionTaken = input.suspendNow ? 'Tạm ngưng dịch vụ' : '';

  db.query(`
    INSERT INTO abuse_reports (id, service_id, account_id, category, severity, summary, status, action_taken, resolution_note, created_by_admin_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)
  `).run(id, svc.id, svc.account_id, category, severity, summary, status, actionTaken, input.adminId, now, now);

  if (input.suspendNow && svc.status !== 'suspended' && svc.status !== 'terminated') {
    setServiceStatus(svc.id, 'suspended', input.adminId, `Vi phạm (${category.toUpperCase()}): ${summary}`);
    db.query('INSERT INTO service_events (service_id, event_type, message, created_at) VALUES (?, ?, ?, ?)').run(
      svc.id,
      'abuse_suspend',
      `Tạm ngưng do vi phạm (${category.toUpperCase()}): ${summary}`,
      now,
    );
  }

  recordAdminAudit(
    input.adminId,
    input.suspendNow ? 'Ghi nhận vi phạm & Tạm ngưng dịch vụ' : 'Ghi nhận báo cáo vi phạm',
    'service',
    svc.id,
    `[${category.toUpperCase()} / ${severity}] ${summary}`,
    input.adminEmail,
  );

  return listAbuseReports().find((r) => r.id === id)!;
}

export function actOnAbuseReport(input: {
  id: string;
  action: 'suspend' | 'resolve';
  note: string;
  adminId: number;
  adminEmail: string;
}) {
  const db = database();
  const report = db.query<{ id: string; service_id: string; account_id: number; category: string; status: string }, [string]>(
    'SELECT id, service_id, account_id, category, status FROM abuse_reports WHERE id = ?'
  ).get(input.id.trim());
  if (!report) throw new Error('Không tìm thấy báo cáo vi phạm.');

  const note = input.note.trim();
  const now = Date.now();

  if (input.action === 'suspend') {
    const svc = db.query<{ status: string }, [string]>('SELECT status FROM services WHERE id = ?').get(report.service_id);
    if (svc && svc.status !== 'suspended' && svc.status !== 'terminated') {
      setServiceStatus(report.service_id, 'suspended', input.adminId, note || 'Tạm ngưng dịch vụ do vi phạm chính sách.');
    }
    db.query("UPDATE abuse_reports SET status = 'actioned', action_taken = 'Tạm ngưng dịch vụ', resolution_note = ?, updated_at = ? WHERE id = ?")
      .run(note || 'Tạm ngưng dịch vụ do vi phạm chính sách.', now, report.id);
    db.query('INSERT INTO service_events (service_id, event_type, message, created_at) VALUES (?, ?, ?, ?)').run(
      report.service_id,
      'abuse_suspend',
      `Admin tạm ngưng dịch vụ do vi phạm (${report.category.toUpperCase()})${note ? `: ${note}` : ''}`,
      now,
    );
    recordAdminAudit(input.adminId, 'Xử phạt vi phạm (Tạm ngưng)', 'service', report.service_id, note || `Report ${report.id}`, input.adminEmail);
    return;
  }

  if (note.length < 3) throw new Error('Vui lòng nhập ghi chú giải trình (tối thiểu 3 ký tự) khi đánh dấu đã giải quyết.');
  const svc = db.query<{ status: string }, [string]>('SELECT status FROM services WHERE id = ?').get(report.service_id);
  if (svc && svc.status === 'suspended') {
    setServiceStatus(report.service_id, 'active', input.adminId, `Mở khóa sau xử lý vi phạm: ${note}`);
    db.query('INSERT INTO service_events (service_id, event_type, message, created_at) VALUES (?, ?, ?, ?)').run(
      report.service_id,
      'abuse_resolve',
      `Mở khóa dịch vụ sau xử lý vi phạm: ${note}`,
      now,
    );
  }
  db.query("UPDATE abuse_reports SET status = 'resolved', resolution_note = ?, resolved_by_admin_id = ?, resolved_at = ?, updated_at = ? WHERE id = ?")
    .run(note, input.adminId, now, now, report.id);
  recordAdminAudit(input.adminId, 'Giải quyết báo cáo vi phạm', 'service', report.service_id, note, input.adminEmail);
}

export interface ServiceDomainRow {
  id: string;
  service_id: string;
  account_id: number;
  customer_email: string;
  service_label: string;
  ip_address: string;
  domain: string;
  target_port: number;
  ssl_status: 'pending' | 'active' | 'error';
  created_at: number;
  updated_at: number;
}

export function listServiceDomains(accountId?: number): ServiceDomainRow[] {
  const db = database();
  const baseSql = `
    SELECT d.*, a.email AS customer_email,
           COALESCE(NULLIF(s.display_name, ''), NULLIF(s.hostname, ''), o.product_name, d.service_id) AS service_label,
           COALESCE(s.ip_address, '') AS ip_address
    FROM service_domains d
    JOIN accounts a ON a.id = d.account_id
    LEFT JOIN services s ON s.id = d.service_id
    LEFT JOIN orders o ON o.id = s.order_id
  `;
  if (typeof accountId === 'number') {
    return db.query<ServiceDomainRow, [number]>(`${baseSql} WHERE d.account_id = ? ORDER BY d.created_at DESC`).all(accountId);
  }
  return db.query<ServiceDomainRow, []>(`${baseSql} ORDER BY d.created_at DESC`).all();
}

export function addServiceDomain(input: { accountId: number; serviceId: string; domain: string; targetPort: number }): ServiceDomainRow {
  const domain = input.domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!/^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new Error('Tên miền không hợp lệ (ví dụ: app.example.com).');
  }
  const port = Math.trunc(Number(input.targetPort) || 0);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Cổng đích (port) phải nằm trong khoảng 1–65535.');
  }
  const db = database();
  const svc = db.query<{ id: string; account_id: number; status: string }, [string]>(
    'SELECT id, account_id, status FROM services WHERE id = ?'
  ).get(input.serviceId.trim());
  if (!svc || svc.account_id !== input.accountId || svc.status === 'terminated') {
    throw new Error('Dịch vụ không hợp lệ hoặc đã chấm dứt.');
  }
  const dup = db.query<{ id: string }, [string]>('SELECT id FROM service_domains WHERE domain = ?').get(domain);
  if (dup) throw new Error('Tên miền này đã được gắn trên hệ thống.');

  const id = randomUUID();
  const now = Date.now();
  db.query(`
    INSERT INTO service_domains (id, service_id, account_id, domain, target_port, ssl_status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(id, svc.id, input.accountId, domain, port, now, now);

  return listServiceDomains(input.accountId).find((d) => d.id === id)!;
}

export function deleteServiceDomain(input: { id: string; accountId: number; isAdmin: boolean }) {
  const db = database();
  const row = db.query<{ id: string; account_id: number; domain: string }, [string]>(
    'SELECT id, account_id, domain FROM service_domains WHERE id = ?'
  ).get(input.id.trim());
  if (!row) throw new Error('Không tìm thấy tên miền.');
  if (!input.isAdmin && row.account_id !== input.accountId) throw new Error('Không có quyền xóa tên miền này.');
  db.query('DELETE FROM service_domains WHERE id = ?').run(row.id);
}

export function adminUpdateServiceDomainSsl(input: { id: string; sslStatus: 'pending' | 'active' | 'error'; adminId: number; adminEmail: string }) {
  if (!['pending', 'active', 'error'].includes(input.sslStatus)) throw new Error('Trạng thái SSL không hợp lệ.');
  const db = database();
  const row = db.query<{ id: string; domain: string }, [string]>('SELECT id, domain FROM service_domains WHERE id = ?').get(input.id.trim());
  if (!row) throw new Error('Không tìm thấy tên miền.');
  db.query('UPDATE service_domains SET ssl_status = ?, updated_at = ? WHERE id = ?').run(input.sslStatus, Date.now(), row.id);
  recordAdminAudit(input.adminId, 'Cập nhật SSL tên miền khách', 'domain', row.domain, input.sslStatus, input.adminEmail);
}

const INFRA_NETWORK_CONFIG_KEY = 'infra_network_config';

export type InfraNetworkConfig = {
  networkMode: 'nat' | 'dedicated';
  natPublicHost: string;
  natSshPortBase: number;
  natPortsPerVps: number;
  natPortNote: string;
  serverPanelUrl: string;
};

export function getInfraNetworkConfig(): InfraNetworkConfig {
  const envPanelUrl = (process.env.MICAHOST_SERVER_PANEL_URL ?? '').trim().replace(/\/+$/, '');
  const envNatHost = (process.env.MICAHOST_NAT_PUBLIC_HOST ?? '').trim();
  const fallback: InfraNetworkConfig = {
    networkMode: 'nat',
    natPublicHost: envNatHost,
    natSshPortBase: 2200,
    natPortsPerVps: 20,
    natPortNote: '',
    serverPanelUrl: envPanelUrl,
  };
  try {
    const row = database()
      .query<{ value: string }, [string]>('SELECT value FROM shop_settings WHERE key = ?')
      .get(INFRA_NETWORK_CONFIG_KEY);
    if (!row?.value) return fallback;
    const parsed = JSON.parse(row.value) as Partial<InfraNetworkConfig>;
    return {
      networkMode: parsed.networkMode === 'dedicated' ? 'dedicated' : 'nat',
      natPublicHost: typeof parsed.natPublicHost === 'string' ? parsed.natPublicHost.trim() : fallback.natPublicHost,
      natSshPortBase:
        typeof parsed.natSshPortBase === 'number' && Number.isInteger(parsed.natSshPortBase) && parsed.natSshPortBase >= 1 && parsed.natSshPortBase <= 65535
          ? parsed.natSshPortBase
          : fallback.natSshPortBase,
      natPortsPerVps:
        typeof parsed.natPortsPerVps === 'number' && Number.isInteger(parsed.natPortsPerVps) && parsed.natPortsPerVps >= 1 && parsed.natPortsPerVps <= 1000
          ? parsed.natPortsPerVps
          : fallback.natPortsPerVps,
      natPortNote: typeof parsed.natPortNote === 'string' ? parsed.natPortNote.trim() : '',
      serverPanelUrl: typeof parsed.serverPanelUrl === 'string' && parsed.serverPanelUrl.trim() ? parsed.serverPanelUrl.trim().replace(/\/+$/, '') : fallback.serverPanelUrl,
    };
  } catch {
    return fallback;
  }
}

export function saveInfraNetworkConfig(input: {
  networkMode?: string;
  natPublicHost?: string;
  natSshPortBase?: number | string;
  natPortsPerVps?: number | string;
  natPortNote?: string;
  serverPanelUrl?: string;
}): InfraNetworkConfig {
  const networkMode: 'nat' | 'dedicated' = input.networkMode === 'dedicated' ? 'dedicated' : 'nat';
  const natPublicHost = (input.natPublicHost ?? '').trim();
  if (natPublicHost.length > 253) throw new Error('IP / Hostname NAT tối đa 253 ký tự.');
  if (natPublicHost && !/^[a-z0-9.:-]+$/i.test(natPublicHost)) {
    throw new Error('IP / Hostname NAT chỉ được chứa chữ, số, dấu chấm, dấu hai chấm hoặc gạch ngang.');
  }

  const rawBase = Number(input.natSshPortBase ?? 2200);
  const natSshPortBase = Number.isFinite(rawBase) && rawBase > 0 ? Math.trunc(rawBase) : 2200;
  if (natSshPortBase < 1 || natSshPortBase > 65535) {
    throw new Error('Cổng SSH NAT bắt đầu phải nằm trong khoảng 1–65535.');
  }

  const rawPorts = Number(input.natPortsPerVps ?? 20);
  const natPortsPerVps = Number.isFinite(rawPorts) && rawPorts > 0 ? Math.trunc(rawPorts) : 20;
  if (natPortsPerVps < 1 || natPortsPerVps > 1000) {
    throw new Error('Số cổng NAT mỗi VPS phải nằm trong khoảng 1–1000.');
  }

  const natPortNote = (input.natPortNote ?? '').trim().slice(0, 300);

  let serverPanelUrl = (input.serverPanelUrl ?? '').trim().replace(/\/+$/, '');
  if (serverPanelUrl) {
    let parsed: URL;
    try {
      parsed = new URL(serverPanelUrl);
    } catch {
      throw new Error('URL Panel Server không hợp lệ (ví dụ: https://panel.example.com).');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('URL Panel Server phải dùng http:// hoặc https://.');
    }
    serverPanelUrl = parsed.toString().replace(/\/+$/, '');
  }

  const next: InfraNetworkConfig = {
    networkMode,
    natPublicHost,
    natSshPortBase,
    natPortsPerVps,
    natPortNote,
    serverPanelUrl,
  };
  database()
    .query(
      'INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    )
    .run(INFRA_NETWORK_CONFIG_KEY, JSON.stringify(next), Date.now());
  return next;
}

export function resolveServiceConnectionView(
  service: Pick<ShopService, 'ip_address' | 'hostname' | 'ssh_port' | 'management_url' | 'panel_type' | 'nat_public_host' | 'nat_port_start' | 'nat_port_end'>,
  net: InfraNetworkConfig,
) {
  const internalIp = (service.ip_address ?? '').trim();
  const nodeNatHost = (service.nat_public_host ?? '').trim();
  const natPublic = nodeNatHost || (net.networkMode === 'nat' && net.natPublicHost ? net.natPublicHost : '');
  const connectHost = natPublic || internalIp || (service.hostname ?? '').trim();
  const hasSeparateNat = Boolean(natPublic && internalIp && natPublic !== internalIp);
  const sshPort = service.ssh_port ?? 22;
  const panelUrl = (service.management_url ?? '').trim() || (service.panel_type !== 'vps' ? net.serverPanelUrl : '');
  const natPortRange =
    service.nat_port_start && service.nat_port_end
      ? `${service.nat_port_start}-${service.nat_port_end}`
      : '';
  return {
    isNat: Boolean(nodeNatHost) || net.networkMode === 'nat',
    connectHost,
    internalIp,
    natPublicHost: natPublic,
    hasSeparateNat,
    sshPort,
    natPortRange,
    panelUrl,
  };
}

export interface CustomPlanTierConfig {
  enabled: boolean;
  basePrice: number;
  cpuMin: number;
  cpuMax: number;
  cpuStep: number;
  cpuPrice: number;
  ramMin: number;
  ramMax: number;
  ramStep: number;
  ramPrice: number;
  diskMin: number;
  diskMax: number;
  diskStep: number;
  diskPrice: number;
  roundTo: number;
}

export type CustomPlanKind = 'hosting' | 'vps' | 'game';
export type CustomPlanPricingConfig = Record<CustomPlanKind, CustomPlanTierConfig>;

const defaultCustomPlanPricing: CustomPlanPricingConfig = {
  hosting: {
    enabled: true,
    basePrice: 15000,
    cpuMin: 1,
    cpuMax: 8,
    cpuStep: 1,
    cpuPrice: 20000,
    ramMin: 1,
    ramMax: 16,
    ramStep: 1,
    ramPrice: 15000,
    diskMin: 10,
    diskMax: 200,
    diskStep: 10,
    diskPrice: 1000,
    roundTo: 1000,
  },
  vps: {
    enabled: true,
    basePrice: 30000,
    cpuMin: 1,
    cpuMax: 16,
    cpuStep: 1,
    cpuPrice: 35000,
    ramMin: 1,
    ramMax: 64,
    ramStep: 1,
    ramPrice: 25000,
    diskMin: 20,
    diskMax: 500,
    diskStep: 10,
    diskPrice: 1500,
    roundTo: 5000,
  },
  game: {
    enabled: true,
    basePrice: 25000,
    cpuMin: 1,
    cpuMax: 12,
    cpuStep: 1,
    cpuPrice: 30000,
    ramMin: 2,
    ramMax: 32,
    ramStep: 2,
    ramPrice: 22000,
    diskMin: 15,
    diskMax: 300,
    diskStep: 15,
    diskPrice: 1200,
    roundTo: 5000,
  },
};

function ensureCustomPlanTable() {
  database().exec(`
    CREATE TABLE IF NOT EXISTS custom_plan_pricing (
      kind TEXT PRIMARY KEY,
      config_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
}

function sanitizeTierConfig(raw: Partial<CustomPlanTierConfig> | undefined, fallback: CustomPlanTierConfig): CustomPlanTierConfig {
  const num = (v: unknown, def: number, min: number, max: number) => {
    const n = Math.trunc(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
  };
  const cpuMin = num(raw?.cpuMin, fallback.cpuMin, 1, 64);
  const cpuMax = Math.max(cpuMin, num(raw?.cpuMax, fallback.cpuMax, cpuMin, 128));
  const ramMin = num(raw?.ramMin, fallback.ramMin, 1, 256);
  const ramMax = Math.max(ramMin, num(raw?.ramMax, fallback.ramMax, ramMin, 512));
  const diskMin = num(raw?.diskMin, fallback.diskMin, 5, 2000);
  const diskMax = Math.max(diskMin, num(raw?.diskMax, fallback.diskMax, diskMin, 10000));
  const roundRaw = num(raw?.roundTo, fallback.roundTo, 1, 100000);
  return {
    enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : fallback.enabled,
    basePrice: num(raw?.basePrice, fallback.basePrice, 0, 50_000_000),
    cpuMin,
    cpuMax,
    cpuStep: num(raw?.cpuStep, fallback.cpuStep, 1, 16),
    cpuPrice: num(raw?.cpuPrice, fallback.cpuPrice, 0, 10_000_000),
    ramMin,
    ramMax,
    ramStep: num(raw?.ramStep, fallback.ramStep, 1, 32),
    ramPrice: num(raw?.ramPrice, fallback.ramPrice, 0, 10_000_000),
    diskMin,
    diskMax,
    diskStep: num(raw?.diskStep, fallback.diskStep, 1, 100),
    diskPrice: num(raw?.diskPrice, fallback.diskPrice, 0, 1_000_000),
    roundTo: roundRaw > 0 ? roundRaw : 1000,
  };
}

export function getCustomPlanPricing(): CustomPlanPricingConfig {
  ensureCustomPlanTable();
  const rows = database().query<{ kind: string; config_json: string }, []>('SELECT kind, config_json FROM custom_plan_pricing').all();
  const out: CustomPlanPricingConfig = {
    hosting: { ...defaultCustomPlanPricing.hosting },
    vps: { ...defaultCustomPlanPricing.vps },
    game: { ...defaultCustomPlanPricing.game },
  };
  for (const row of rows) {
    if (row.kind === 'hosting' || row.kind === 'vps' || row.kind === 'game') {
      try {
        out[row.kind] = sanitizeTierConfig(JSON.parse(row.config_json), defaultCustomPlanPricing[row.kind]);
      } catch {
        // fallback to default
      }
    }
  }
  return out;
}

export function saveCustomPlanPricing(kind: CustomPlanKind, input: Partial<CustomPlanTierConfig>): CustomPlanTierConfig {
  ensureCustomPlanTable();
  const current = getCustomPlanPricing()[kind];
  const next = sanitizeTierConfig(input, current);
  database().query(`
    INSERT INTO custom_plan_pricing (kind, config_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(kind) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at
  `).run(kind, JSON.stringify(next), Date.now());
  return next;
}

function snapSliderValue(value: number, min: number, max: number, step: number) {
  const clamped = Math.min(max, Math.max(min, Math.trunc(value)));
  const snapped = min + Math.round((clamped - min) / step) * step;
  return Math.min(max, Math.max(min, snapped));
}

export function calculateCustomPlanMonthlyPrice(kind: CustomPlanKind, cpuInput: number, ramInput: number, diskInput: number) {
  const cfg = getCustomPlanPricing()[kind];
  const cpu = snapSliderValue(cpuInput, cfg.cpuMin, cfg.cpuMax, cfg.cpuStep);
  const ram = snapSliderValue(ramInput, cfg.ramMin, cfg.ramMax, cfg.ramStep);
  const disk = snapSliderValue(diskInput, cfg.diskMin, cfg.diskMax, cfg.diskStep);
  const raw = cfg.basePrice + cpu * cfg.cpuPrice + ram * cfg.ramPrice + disk * cfg.diskPrice;
  const roundTo = cfg.roundTo > 0 ? cfg.roundTo : 1000;
  const monthlyPrice = Math.max(roundTo, Math.round(raw / roundTo) * roundTo);
  return { cfg, cpu, ram, disk, monthlyPrice };
}

export function createCustomOrder(
  accountId: number,
  kind: CustomPlanKind,
  cpuInput: number,
  ramInput: number,
  diskInput: number,
  location: string,
  months: number,
  idempotencyKey = '',
  sshPublicKeyInput = '',
  couponCodeInput = '',
  selectedOsInput = '',
  allowWalletCheckout = false
) {
  const { cfg, cpu, ram, disk, monthlyPrice } = calculateCustomPlanMonthlyPrice(kind, cpuInput, ramInput, diskInput);
  if (!cfg.enabled) throw new Error('custom plan disabled');

  const productId = `custom-${kind}-${cpu}c-${ram}g-${disk}d`;
  const kindLabel = kind === 'vps' ? 'Cloud VPS' : kind === 'game' ? 'Game Server' : 'Hosting';
  const panelType = kind === 'vps' ? 'vps' : kind === 'game' ? 'game' : 'web';

  saveCatalogProduct({
    id: productId,
    kind: kind === 'vps' ? 'vps' : 'hosting',
    panelType,
    name: `Custom ${kindLabel} (${cpu} vCPU · ${ram} GB RAM · ${disk} GB NVMe)`,
    cpu: `${cpu} vCPU`,
    ram: `${ram} GB`,
    disk: `${disk} GB NVMe`,
    useCase: 'Cấu hình tự chọn',
    price: monthlyPrice,
    enabled: true,
    selectedLocations: listLocations(),
  });

  return createOrder(accountId, productId, location, months, idempotencyKey, sshPublicKeyInput, couponCodeInput, selectedOsInput, allowWalletCheckout);
}





