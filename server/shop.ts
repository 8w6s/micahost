import { Buffer } from 'node:buffer';
import { statSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { BANKS } from 'vietqr';
import { database, getAccountBanStatus, isFullAdmin, purgeExpiredAuthTokensChunked, setAccountBanStatus } from './accounts';
export { getAccountBanStatus, setAccountBanStatus };
import { customerEmailQueueDepth, emailCustomerBilingual, enqueueCustomerEmailBilingual, resumeCustomerEmailQueue } from './notifications';
import { recordGuestRefundHold } from './guest-refund-holds';
import { clampLimit, clampOffset, type AdminListFilter } from './pagination';
import { idempotencyFingerprint, runIdempotentSync } from './idempotency';
import { ensureSearchFoldFunction, foldedLikeContains } from './search-fold';
import { ensurePaymentReconciliationSchema } from './payment-reconciliation';
import { recordHeartbeat, recordHeartbeatError } from './heartbeat';
import { createLogger } from './logger';
import { recordSchedulerRun } from './metrics';
import { isRestoreInProgress } from './service-locks';
import { isProductionEnv } from './env-validation';
import { decryptInfraNodeToken, decryptSecret, decryptSettingSecrets, encryptInfraNodeToken, encryptSecret, encryptSettingSecrets, isEncryptedSecret } from './secret-box';
import { locationStockFull, parseLocationStock, usedLocationPlacesMap, validateLocationStockInput } from './location-stock';
import { validateInfraEndpoint } from './infra-endpoint';
export { validateInfraEndpoint };

const log = createLogger({ component: 'shop' });
import { isCryptoPaymentReady, isPaypalPaymentReady, isSepayPaymentReady } from './payment-readiness';
import { isVpsProvisioned } from '../src/lib/service-state';
import { redactOriginText } from '../src/lib/public-address';
import { PRODUCT_REGIONS, formatProductCode, isLegacyProductCode, nextProductCode, parseProductCode, productRegion } from '../src/lib/id';
import {
  configureProxmoxVmFromTemplate,
  createProxmoxBackup,
  deleteProxmoxVm,
  createProxmoxSnapshot,
  getNextProxmoxVmid,
  getProxmoxTaskStatus,
  getProxmoxVmStatus,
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
import { provisionDockerContainer, updateDockerContainerLimits } from './docker';
import {
  buildAgentEggProvision,
  deleteContainerCore,
  inspectContainerCore,
  provisionAgentServer,
  runContainerCorePower,
  updateAgentResources,
} from './mica-agent';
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
import {
  CODE_MINI_LIST_VND,
  PROMO_COUPON_CODE_MINI,
  PROMO_COUPON_CODE_MINI_RETIRED,
  PROMO_COUPON_FIRST_MONTH,
  getPricingConfig,
  parseRamGb,
  parseSpecCores,
  parseSpecMb,
  assertPlanSpecTruth,
  topupBonusVnd,
} from './pricing';
export * from './pricing';
import { gameDraftProducts, gameEggById, isPinnedDockerImage, PROVISION_STARTUP_MAX_LENGTH } from './games-catalog';
import { provisionedVersionLabel, versionIdentity } from './version-profile';
import { assertSafeStartupTemplate, hasShellMetacharacters, substituteStartupCommand } from './startup-quote';
import { isDangerousEnvKey } from './dangerous-env';
import { assertProvisionImageAllowed, hasDigestPin, RegistryClient } from './image-pinning';
import {
  isKnownDefaultSecret, isPasswordLikeVariable, variableNeedsGeneratedSecret,
  type MicaEgg,
} from './mica-egg';
import {
  buildCodeContainerLimits,
  codeEggById,
  codeEgressForTierId,
  codeEnvForProvision,
  codeTier,
  codeTierStrict,
  eggAllowsInbound,
  egressCycleAnchorDayFor,
  isBlockedCodeEnvKey,
  seedCodeCatalogDrafts,
  toAgentContainerLimits,
  type AgentContainerLimits,
} from './code-hosting';
export * from './code-hosting';

export const demoProductId = 'micahost-demo-vps';
export const walletTopupProductId = '__wallet_topup__';
const retiredDemoLocation = 'DEMO · Local';
export const isLegacyDemoProduct = (id: string, name: string) => id === demoProductId || /^DEMO\s/i.test(name);

export interface ProductProvisionConfig {
  /* Docker image của gói game/web (config cũ); dockerImage là field chính,
     image giữ để config cũ trong DB vẫn cấp phát được qua Docker core. */
  image?: string;
  startup?: string;
  environmentJson?: string;
  pveNode?: string;
  templateVmid?: number;
  storage?: string;
  bridge?: string;
  os?: string;
  infraNodeId?: string;
  infraNode?: string;
  dockerImage?: string;
  /* Mica Egg gắn với gói game (eggs/<eggId>.mica.json). */
  eggId?: string;
  port?: number;
  env?: string;
  ovhPlanCode?: string;
  ovhSourcePrice?: number;
  ovhCurrency?: string;
  ovhMarkupOverride?: number;
  ovhAutoSync?: boolean;
  ovhLastSyncAt?: number;
  /* Code/tool line: egg + limit tier (server/code-hosting.ts). */
  codeEggId?: string;
  codeTier?: string;
  /* Pay-by-play plan type (auto-sleep round 2, server/shop/sleep.ts):
     billingType 'pay_by_play' = no monthly fee; play hours + disk fee
     while asleep. monthly_price stays the reference for deriving rates
     and the default 30-day spending cap. */
  billingType?: 'monthly' | 'pay_by_play';
  diskFeeMonthlyVnd?: number;
  hourlyPriceVnd?: number;
  meteringMinutes?: 1 | 15;
  /* Session pricing overrides (mặc định theo RAM, server/pricing.ts). */
  session3hPriceVnd?: number;
  sessionExtendHourlyVnd?: number;
}

export interface CatalogProduct {
  id: string;
  kind: 'hosting' | 'vps';
  panel_type: 'web' | 'game' | 'vps' | 'code';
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
  /** Mã sản phẩm M*-xRRX (src/lib/id.ts); null = chưa cấp. */
  product_code?: string | null;
}
export type CatalogRow = Omit<CatalogProduct, 'locations' | 'provision_config' | 'location_stock' | 'location_remaining'> & { locations: string; provision_config?: string | null; location_stock?: string | null };

export interface ShopOrder {
  id: string;
  account_id: number;
  product_id: string;
  product_name: string;
  kind: 'hosting' | 'vps';
  panel_type: 'web' | 'game' | 'vps' | 'code' | 'wallet';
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
  invoice_type?: 'service' | 'topup' | 'upgrade' | 'session_share' | 'session';
  upgrade_target_product_id?: string | null;
  upgrade_target_product_name?: string | null;
  refunded_at?: number | null;
  refund_note?: string | null;
  refund_destination?: 'wallet' | 'bank' | null;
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
  /** When the customer reported the latest payment (ux10 queue age). */
  payment_reported_at?: number | null;
  order_status: string;
  service_status: ShopService['status'] | null;
  coupon_code?: string | null;
  discount_amount?: number;
  /** hunt57: one-time setup fee, initial invoice only (0 on renewal/upgrade). */
  setup_fee?: number;
  selected_os?: string | null;
  email?: string;
  account_name?: string | null;
  service_id?: string | null;
  /** Gateway money already received toward this invoice (underpayments). */
  partial_paid_amount?: number;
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
  /** True attempt count for the invoice when the list is capped
   *  to the latest rows (bughunt23); absent on uncapped lists. */
  attempt_total?: number;
}

export interface ShopService {
  id: string;
  order_id: string;
  account_id: number;
  product_name: string;
  kind: 'hosting' | 'vps';
  panel_type: 'web' | 'game' | 'vps' | 'code';
  hosting_username?: string | null;
  location: string;
  cpu: string;
  ram: string;
  disk: string;
  /** Bughunt53: plan's published network spec ('' = not published),
   *  joined from the ordered product so the panel bandwidth row can
   *  state the same figure the order page showed. */
  network_spec?: string | null;
  /** Mã sản phẩm M*-xRRX của gói đã đặt (join catalog_products). */
  product_code?: string | null;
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
  infra_driver?: 'proxmox' | 'docker' | 'mica-agent' | 'manual' | null;
  infra_node_id?: string | null;
  nat_public_host?: string | null;
  nat_port_start?: number | null;
  nat_port_end?: number | null;
  /** Bughunt58: assigned main host port on the shared node host
   *  (game/code allocation). s.* selects already carried it; the
   *  type omission hid it from address surfaces. */
  published_host_port?: number | null;
  /** Bughunt58: node's current shared public host (joined), preferred
   *  over the host recorded at provisioning. */
  node_nat_public_host?: string | null;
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
  monthly_price?: number;
  /** Ux12 + bughunt39: why a monthly renewal invoice must not be
   *  offered, if any (provisioning = VPS with no VM/container/IP yet,
   *  which the renewal core also refuses). */
  renewal_blocked?: 'session' | 'pay_by_play' | 'free' | 'licensing' | 'provisioning' | null;
  /** Bughunt39: the already-open renewal invoice, if any — surfaces
   *  must link it instead of offering a second priced create that
   *  dead-ends on a different term or a pending payment. */
  open_renewal_invoice?: {
    id: string; number: string; amount: number; remaining_amount: number;
    term_months: number; payment_pending: number;
  } | null;
  /** Bughunt39: the already-open upgrade invoice, if any — choosing
   *  another target cancels it, so the surface must say so first. */
  open_upgrade_invoice?: {
    id: string; number: string; amount: number; remaining_amount: number;
    target_product_id: string | null; target_name: string | null;
    payment_pending: number;
  } | null;
  auto_renew?: number;
  email?: string;
  provision_job_status?: 'starting' | 'running' | 'failed' | 'complete' | null;
  provision_job_phase?: 'clone' | 'start' | 'stopped' | null;
  provision_task_id?: string | null;
  provision_error?: string | null;
  status_note?: string | null;
  /** Bughunt59: stamped when the terminated-service sweep deleted
   *  the container/files on the node; null = deletion still queued.
   *  s.* selects already carry it; ux25 surfaces deleted vs queued. */
  container_deleted_at?: number | null;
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
  last_attempt_at: number | null;
  attempt_count: number;
  /** Hunt60: when the schedule was last switched on (create/enable);
   *  the runner never retro-fires a slot from before this moment. */
  enabled_at?: number | null;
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
  task_read_failures?: number;
  claim_token?: string | null;
  claimed_until?: number | null;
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

/* Round9: BANKS is a static package table; filtering + localeCompare
   sorting it ran on every checkout-availability / payment-snapshot
   call. Compute once; hand out a copy so a caller sorting/splicing
   its list cannot poison the cache. */
let paymentBanksCache: Array<{ bin: string; code: string; short_name: string; name: string }> | null = null;
export function listPaymentBanks() {
  paymentBanksCache ??= BANKS.filter((bank) => bank.transferSupported === 1)
    .map((bank) => ({ bin: bank.bin, code: bank.code, short_name: bank.shortName, name: bank.name }))
    .sort((a, b) => a.short_name.localeCompare(b.short_name, 'vi'));
  return paymentBanksCache.slice();
}

/* Round9: shop_settings also holds large JSON blobs and encrypted
   credential settings; reading the whole table on every checkout /
   invoice-snapshot call materialized all of it to use five keys.
   Select only the keys each reader actually consumes. */
function shopSettingValues(keys: readonly string[]): Record<string, string> {
  const rows = database().query<{ key: string; value: string }, string[]>(
    `SELECT key, value FROM shop_settings WHERE key IN (${keys.map(() => '?').join(', ')})`,
  ).all(...keys);
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

export function getPaymentSettings(): PaymentSettings {
  const values = shopSettingValues(
    ['bank_name', 'bank_bin', 'account_number', 'account_name', 'payment_note'],
  );
  return {
    bank_name: values.bank_name ?? '',
    bank_bin: values.bank_bin ?? '',
    account_number: values.account_number ?? '',
    account_name: values.account_name ?? '',
    note: values.payment_note ?? '',
  };
}

/* Stored credential vs env: JSON null is the admin-cleared sentinel and
   must not resurrect the env value; blank/missing legacy values still
   fall back to env. Stored secrets here are ciphertext — presence only. */
function storedCredentialOrEnv(stored: unknown, envValue: string | undefined): string {
  if (stored === null) return '';
  if (typeof stored === 'string' && stored) return stored;
  return envValue ?? '';
}

export function snapshotInvoicePaymentDetails(db: ReturnType<typeof database>, invoiceId: string) {
  const settings = getPaymentSettings();
  const stored = db.query<{ value: string }, [string]>(
    'SELECT value FROM shop_settings WHERE key = ?'
  ).get('sepay_settings');
  let sepay: Record<string, unknown> | null = null;
  try {
    sepay = stored?.value ? JSON.parse(stored.value) : null;
    if (sepay !== null && (typeof sepay !== 'object' || Array.isArray(sepay))) {
      sepay = { enabled: false, webhook_token: null };
    }
  } catch {
    /* Round11: present-but-corrupt row != not configured; env SePay
       must not resurrect into a fresh invoice snapshot. */
    sepay = { enabled: false, webhook_token: null };
  }
  const banks = listPaymentBanks();
  /* Env-only SePay (documented production path) must snapshot the same
     account the webhook will match against; empty DB strings fall
     through to SEPAY_* env, mirroring getSepaySettings(). */
  const envCode = (process.env.SEPAY_BANK_CODE ?? '').trim().toUpperCase();
  const sepayBank = banks.find(
    (bank) => bank.code.toUpperCase()
      === (String(sepay?.bank_code ?? '').trim().toUpperCase() || envCode),
  ) ?? banks.find((bank) => bank.bin === settings.bank_bin);
  const accountNumber = (typeof sepay?.account_number === 'string' && sepay.account_number)
    || settings.account_number || (process.env.SEPAY_ACCOUNT_NUMBER ?? '').trim();
  const accountName = (typeof sepay?.account_name === 'string' && sepay.account_name)
    || settings.account_name || (process.env.SEPAY_ACCOUNT_NAME ?? '').trim();
  const envToken = (process.env.SEPAY_WEBHOOK_TOKEN ?? '').trim();
  const sepayReady = isSepayPaymentReady({
    enabled: sepay ? Boolean(sepay.enabled) : Boolean(envToken && accountNumber),
    account_number: accountNumber,
    account_name: accountName,
    bank_code: sepayBank?.code,
    webhook_token: storedCredentialOrEnv(sepay?.webhook_token, envToken),
  });
  const memoPrefix = (typeof sepay?.memo_prefix === 'string' && sepay.memo_prefix.trim()
    ? sepay.memo_prefix
    : process.env.SEPAY_MEMO_PREFIX ?? 'MH')
    .trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'MH';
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
  const values = shopSettingValues([
    'bank_name', 'bank_bin', 'account_number', 'account_name',
    'sepay_settings', 'fx_rates', 'crypto_settings', 'paypal_settings',
  ]);
  const bankReady = Boolean(values.bank_name && values.account_number && values.account_name);
  if (bankReady) return true;
  let sepay: Record<string, unknown> | null = null;
  try {
    sepay = values.sepay_settings ? JSON.parse(values.sepay_settings) : null;
    if (sepay !== null && (typeof sepay !== 'object' || Array.isArray(sepay))) {
      sepay = { enabled: false, webhook_token: null };
    }
  } catch {
    sepay = { enabled: false, webhook_token: null };
  }
  const sepayBanks = listPaymentBanks();
  const envSepayCode = (process.env.SEPAY_BANK_CODE ?? '').trim().toUpperCase();
  const sepayBank = sepayBanks.find(
    (bank) => bank.code.toUpperCase()
      === (String(sepay?.bank_code ?? '').trim().toUpperCase() || envSepayCode),
  ) ?? sepayBanks.find((bank) => bank.bin === values.bank_bin);
  const envSepayToken = (process.env.SEPAY_WEBHOOK_TOKEN ?? '').trim();
  const sepayAccount = (typeof sepay?.account_number === 'string' && sepay.account_number)
    || values.account_number || (process.env.SEPAY_ACCOUNT_NUMBER ?? '').trim();
  if (isSepayPaymentReady({
    enabled: sepay ? Boolean(sepay.enabled) : Boolean(envSepayToken && sepayAccount),
    account_number: sepayAccount,
    account_name: (typeof sepay?.account_name === 'string' && sepay.account_name)
      || values.account_name || (process.env.SEPAY_ACCOUNT_NAME ?? '').trim(),
    bank_code: sepayBank?.code,
    webhook_token: storedCredentialOrEnv(sepay?.webhook_token, envSepayToken),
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
      nowpayments_api_key: storedCredentialOrEnv(crypto?.nowpayments_api_key, process.env.NOWPAYMENTS_API_KEY),
      nowpayments_ipn_secret: storedCredentialOrEnv(crypto?.nowpayments_ipn_secret, process.env.NOWPAYMENTS_IPN_SECRET),
    })) return true;
  } catch {}
  try {
    const paypal = values.paypal_settings ? JSON.parse(values.paypal_settings) : null;
    if (isPaypalPaymentReady({
      enabled: paypal?.enabled,
      mode: paypal?.mode || process.env.PAYPAL_MODE || 'sandbox',
      currency: paypal?.currency || 'USD',
      fx_rates: fxRates,
      client_id: storedCredentialOrEnv(paypal?.client_id, process.env.PAYPAL_CLIENT_ID),
      client_secret: storedCredentialOrEnv(paypal?.client_secret, process.env.PAYPAL_CLIENT_SECRET),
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

/* Keyed by Database instance, not a bare boolean: database() reopens
 * when MICAHOST_DB changes (accounts.ts bughunt51), and a stale `true`
 * from the previous file would skip seeding the fresh DB entirely —
 * in the test suite that left later files with an empty catalog
 * (product-codes seed tests saw 0 products). Re-seeding the same file
 * after a reopen is safe: catalogSeededOnce + INSERT OR IGNORE +
 * backfill are all idempotent. */
let seededDb: ReturnType<typeof database> | undefined;

/**
 * L4 (bughunt11): seed-once marker. Deleted promo coupons / draft
 * templates must not resurrect on restart. Existing DBs (catalog or
 * coupons already present, no marker yet) are treated as seeded.
 * Draft provision-config refresh still runs every boot.
 */
export function catalogSeededOnce(db = database()): boolean {
  const marker = db.query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key = 'catalog_seeded_v1'").get();
  if (marker) return true;
  const existing = db.query<{ n: number }, [string, string]>(`
    SELECT (SELECT COUNT(*) FROM catalog_products)
         + (SELECT COUNT(*) FROM coupons WHERE code IN (?, ?)) AS n`,
  ).get(PROMO_COUPON_FIRST_MONTH, PROMO_COUPON_CODE_MINI)?.n ?? 0;
  if (existing > 0) {
    db.query(`INSERT OR IGNORE INTO shop_settings (key, value, updated_at) VALUES ('catalog_seeded_v1', '1', ?)`)
      .run(Date.now());
    return true;
  }
  return false;
}

function markCatalogSeeded(db: ReturnType<typeof database>) {
  db.query(`INSERT OR IGNORE INTO shop_settings (key, value, updated_at) VALUES ('catalog_seeded_v1', '1', ?)`)
    .run(Date.now());
}

export function seedCatalog() {
  const db = database();
  if (seededDb === db) return;
  const alreadySeeded = catalogSeededOnce(db);
  const insert = db.query(`
    INSERT OR IGNORE INTO catalog_products
      (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', 0, 1, ?)
  `);
  const markTemplate = db.query("UPDATE catalog_products SET is_template = 1 WHERE id = ? AND monthly_price IS NULL AND enabled = 0 AND locations = '[]'");
  if (!alreadySeeded) {
    for (const plan of plans) {
      const id = plan.name.toLowerCase().replace(/\s+/g, '-');
      const panelType = plan.kind === 'vps' ? 'vps' : 'web';
      insert.run(id, plan.kind, panelType, plan.name, plan.cpu, plan.ram, plan.disk, plan.use, Date.now());
      markTemplate.run(id);
    }
  }
  seedGameDraftProducts(!alreadySeeded);
  /* Code/tool draft products (egg x tier, disabled until admin publishes). */
  seedCodeCatalogDrafts(db, !alreadySeeded);
  if (!alreadySeeded) {
    seedPromoCoupons(db);
    markCatalogSeeded(db);
  }
  backfillProductCodes(db);
  seededDb = db;
}

/**
 * Cấp mã sản phẩm M*-xRRX cho mọi dòng catalog chưa có mã (và migrate
 * mã cũ M*-xX bằng cách chèn mã vùng, giữ nhóm + thứ tự) (trừ artifact
 * demo/custom/wallet không phải sản phẩm bán). Thứ tự cấp ổn định theo
 * dịch vụ -> nhóm -> id để DB mới nào cũng ra cùng một bảng mã; mã đã
 * cấp không bao giờ bị đổi (chỉ điền vào chỗ NULL).
 */
export function backfillProductCodes(db = database()): number {
  const rows = db.query<{
    id: string; kind: string; panel_type: string; ram: string; locations: string; provision_config: string | null; product_code: string | null;
  }, [string, string]>(
    `SELECT id, kind, panel_type, ram, locations, provision_config, product_code FROM catalog_products
      WHERE id NOT IN (?, ?) AND id NOT LIKE 'custom-%' AND name NOT LIKE 'DEMO %'`,
  ).all(demoProductId, walletTopupProductId);
  const parseLocations = (raw: string): string[] => {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch { return []; }
  };
  // Migrate mã cũ M*-xX sang M*-xRRX: giữ nhóm + thứ tự, vùng theo
  // location của sản phẩm (chưa gắn location thì vùng mặc định 81).
  const migrate = db.query('UPDATE catalog_products SET product_code = ? WHERE id = ? AND product_code = ?');
  for (const row of rows) {
    if (!isLegacyProductCode(row.product_code)) continue;
    const parsed = parseProductCode(row.product_code)!;
    const migrated = formatProductCode({ ...parsed, region: productRegion(parseLocations(row.locations)) });
    migrate.run(migrated, row.id, row.product_code);
    row.product_code = migrated;
  }
  const taken = rows.map((row) => row.product_code).filter(Boolean) as string[];
  const missing = rows
    .filter((row) => !parseProductCode(row.product_code))
    .map((row) => {
      let cfg: ProductProvisionConfig | null = null;
      try { cfg = row.provision_config ? JSON.parse(row.provision_config) : null; } catch { cfg = null; }
      return { row, cfg };
    })
    .sort((a, b) => {
      const ramGb = (ram: string) => {
        const match = /([0-9.]+)\s*(GB|MB)/i.exec(ram);
        if (!match) return 0;
        const value = Number(match[1]);
        return match[2].toUpperCase() === 'MB' ? value / 1024 : value;
      };
      const key = (item: typeof a) => [
        item.row.panel_type,
        item.cfg?.codeTier ?? '',
        item.cfg?.eggId ?? item.cfg?.codeEggId ?? '',
        String(ramGb(item.row.ram)).padStart(8, '0'),
        item.row.id,
      ].join('\u0000');
      return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
    });
  const update = db.query('UPDATE catalog_products SET product_code = ? WHERE id = ? AND product_code IS NULL');
  let assigned = 0;
  for (const { row, cfg } of missing) {
    const code = nextProductCode(taken, {
      panelType: row.panel_type,
      kind: row.kind,
      eggId: cfg?.eggId ?? null,
      codeTier: cfg?.codeTier ?? null,
      locations: parseLocations(row.locations),
    });
    update.run(code, row.id);
    taken.push(code);
    assigned += 1;
  }
  return assigned;
}

/**
 * Coupon promo theo giá đã duyệt 2026-12-26: tháng đầu game -25% trong
 * quota slot tháng, Code Mini (niêm yết 9.000 ₫) tháng đầu giảm 50% còn
 * 4.500 ₫ bằng mã CODEMINI50. INSERT OR IGNORE: admin tắt/sửa mã thì
 * seed không bật lại. Ngoại lệ duy nhất: mã cũ CODEMINI9K bị tắt vì
 * giảm cố định 10.000 ₫ trên giá Mini 9.000 ₫ sẽ thành miễn phí ngoài
 * ý muốn. Guard một-lần/tài khoản ở evaluateCoupon (coupons-audit.ts).
 */
export function seedPromoCoupons(db = database()) {
  const cfg = getPricingConfig();
  const insert = db.query(`INSERT OR IGNORE INTO coupons
    (code, description, discount_type, discount_value, max_discount, min_amount, applies_to, max_uses, used_count, expires_at, enabled, created_at)
    VALUES (?, ?, ?, ?, 0, 0, ?, 0, 0, NULL, 1, ?)`);
  insert.run(
    PROMO_COUPON_FIRST_MONTH,
    `Tháng đầu gói game giảm ${cfg.promo.firstMonthDiscountPercent}% (một lần/tài khoản, trong quota slot tháng; gia hạn giá đầy đủ)`,
    'percent', cfg.promo.firstMonthDiscountPercent, 'game', Date.now(),
  );
  const codeMiniBase = db.query<{ monthly_price: number | null }, []>(
    `SELECT monthly_price FROM catalog_products WHERE panel_type = 'code' AND monthly_price > 0 AND enabled = 1
       AND (id LIKE '%mini%' OR name LIKE '%Mini%') ORDER BY monthly_price ASC LIMIT 1`,
  ).get()?.monthly_price ?? CODE_MINI_LIST_VND;
  // Fixed discount: lands exactly on the advertised first-month price
  // even when the Mini base price is not a round number.
  insert.run(
    PROMO_COUPON_CODE_MINI,
    `Code Mini tháng đầu còn ${new Intl.NumberFormat('vi-VN').format(cfg.promo.codeMiniFirstMonthVnd)} ₫ (một lần/tài khoản)`,
    'fixed', Math.max(1, codeMiniBase - cfg.promo.codeMiniFirstMonthVnd), 'all', Date.now(),
  );
  db.query('UPDATE coupons SET enabled = 0 WHERE code = ?')
    .run(PROMO_COUPON_CODE_MINI_RETIRED);
}

/**
 * Seed sản phẩm game dạng nháp (is_template=1, enabled=0, chưa location)
 * theo preset của từng Mica Egg, kèm giá tháng GỢI Ý theo thang đã duyệt
 * (= trần 30 ngày cùng RAM; preset 32GB giá NULL = không xuất bản
 * tháng). INSERT OR IGNORE + chỉ điền giá khi monthly_price còn NULL và
 * draft vẫn chưa mở bán: không bao giờ ghi đè giá/trạng thái admin đã đặt.
 * Trả về số dòng đã xét.
 */
export function seedGameDraftProducts(allowInsert = true) {
  const db = database();
  const insert = db.query(`
    INSERT OR IGNORE INTO catalog_products
      (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
       ptero_databases, ptero_allocations, ptero_backups, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', ?, ?, ?, ?, ?, ?, '[]', ?, ?, 3, 0, 1, ?, ?)
  `);
  const fillSuggested = db.query(`
    UPDATE catalog_products SET monthly_price = ?
    WHERE id = ? AND monthly_price IS NULL AND enabled = 0 AND is_template = 1
  `);
  // Nháp template chưa ai sửa (is_template=1, chưa mở bán; admin sửa
  // qua catalog editor sẽ tắt is_template): đồng bộ provision_config
  // theo egg hiện tại để đợt pin image (images:pin --write) tới được
  // DB cũ. Giá/trạng thái không đụng.
  const refreshDraft = db.query(`
    UPDATE catalog_products SET provision_config = ?
    WHERE id = ? AND enabled = 0 AND is_template = 1 AND provision_config IS NOT ?
  `);
  const drafts = gameDraftProducts();
  for (const draft of drafts) {
    if (allowInsert) {
      insert.run(draft.id, draft.name, draft.cpu, draft.ram, draft.disk, draft.useCase,
        draft.suggestedMonthlyPriceVnd,
        draft.databases, draft.allocations, JSON.stringify(draft.provisionConfig), Date.now());
    }
    if (draft.suggestedMonthlyPriceVnd) {
      fillSuggested.run(draft.suggestedMonthlyPriceVnd, draft.id);
    }
    const provisionJson = JSON.stringify(draft.provisionConfig);
    refreshDraft.run(provisionJson, draft.id, provisionJson);
  }
  return drafts.length;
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
  /* Field thừa trong config cũ bị bỏ qua khi parse. */
  const image = str(src.image, 240); if (image) out.image = image;
  const startup = str(src.startup, PROVISION_STARTUP_MAX_LENGTH);
  if (startup) {
    // Fail-closed: a startup template with a placeholder inside
    // $(...)/backticks/arithmetic/unquoted heredoc is dropped here
    // (saveCatalogProduct rejects it loudly at write time).
    try { assertSafeStartupTemplate(startup); out.startup = startup; }
    catch { /* unsafe template never reaches provisioning */ }
  }
  const environmentJson = str(src.environmentJson, 12000);
  if (environmentJson) {
    try {
      const parsedEnv = JSON.parse(environmentJson);
      if (parsedEnv && typeof parsedEnv === 'object' && !Array.isArray(parsedEnv)) {
        // Dangerous-env blocklist applies to every panel type.
        const cleanEnv = Object.fromEntries(Object.entries(parsedEnv)
          .filter(([key]) => !isDangerousEnvKey(key)));
        out.environmentJson = JSON.stringify(cleanEnv);
      }
    } catch { /* ignore invalid JSON env */ }
  }

  const pveNode = str(src.pveNode, 64); if (pveNode) out.pveNode = pveNode;
  const templateVmid = posInt(src.templateVmid); if (templateVmid && templateVmid >= 100) out.templateVmid = templateVmid;
  const storage = str(src.storage, 64); if (storage) out.storage = storage;
  const bridge = str(src.bridge, 64); if (bridge) out.bridge = bridge;
  const os = str(src.os, 80); if (os) out.os = os;

  const infraNodeId = str(src.infraNodeId, 64);
  if (infraNodeId && /^[0-9a-f-]{36}$/i.test(infraNodeId)) out.infraNodeId = infraNodeId;
  const infraNode = str(src.infraNode, 64); if (infraNode) out.infraNode = infraNode;
  const dockerImage = str(src.dockerImage, 240); if (dockerImage) out.dockerImage = dockerImage;
  const eggId = str(src.eggId, 64); if (eggId && /^[a-z0-9-]+$/.test(eggId)) out.eggId = eggId;
  const port = posInt(src.port); if (port && port <= 65535) out.port = port;
  const env = str(src.env, 1000);
  if (env) {
    const cleanEntries = env.split(/[\r\n,;]+/).map((entry) => entry.trim())
      .filter(Boolean)
      .filter((entry) => {
        const eq = entry.indexOf('=');
        return !isDangerousEnvKey(eq > 0 ? entry.slice(0, eq) : entry);
      });
    if (cleanEntries.length) out.env = cleanEntries.join('\n');
  }

  if (src.billingType === 'pay_by_play') out.billingType = 'pay_by_play';
  else if (src.billingType === 'monthly') out.billingType = 'monthly';
  const diskFee = posInt(src.diskFeeMonthlyVnd);
  if (diskFee && diskFee <= 100_000_000) out.diskFeeMonthlyVnd = diskFee;
  const hourlyPrice = posInt(src.hourlyPriceVnd);
  if (hourlyPrice && hourlyPrice <= 100_000_000) out.hourlyPriceVnd = hourlyPrice;
  if (src.meteringMinutes === 1 || src.meteringMinutes === 15) out.meteringMinutes = src.meteringMinutes;
  const session3h = posInt(src.session3hPriceVnd);
  if (session3h && session3h <= 100_000_000) out.session3hPriceVnd = session3h;
  const sessionExtend = posInt(src.sessionExtendHourlyVnd);
  if (sessionExtend && sessionExtend <= 100_000_000) out.sessionExtendHourlyVnd = sessionExtend;

  const codeEggId = str(src.codeEggId, 64);
  if (codeEggId && /^[a-z0-9-]{2,64}$/.test(codeEggId)) out.codeEggId = codeEggId;
  const codeTierId = str(src.codeTier, 16);
  if (codeTierId && ['free', 'mini', 'standard', 'plus', 'pro'].includes(codeTierId)) out.codeTier = codeTierId;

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

export function product(row: CatalogRow, usedMap?: Map<string, number>): CatalogProduct {
  let choices: unknown;
  try { choices = JSON.parse(row.locations); } catch { choices = []; }
  const locations = Array.isArray(choices) ? choices.filter((value): value is string => typeof value === 'string') : [];
  let prov: ProductProvisionConfig | null = null;
  if (row.provision_config) {
    try { prov = sanitizeProvisionConfig(JSON.parse(row.provision_config)); } catch { prov = null; }
  }
  const locationStock = parseLocationStock(row.location_stock, locations);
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


/* Round7: billing months anchor on the VIETNAM calendar day. Public
   copy promises expiry/renewal in Vietnam time (GMT+7), but the old
   UTC math gave a Jan 31 00:30 VN purchase (Jan 30 UTC) a Feb 28
   17:30 UTC = Mar 1 VN expiry — a free day every month-end cycle
   bought in the small hours. Shift into VN wall-clock, do the month
   math there, shift back. Vietnam has no DST, so a fixed offset is
   exact. */
export const VIETNAM_UTC_OFFSET_MS = 7 * 3_600_000;
export function addBillingMonths(timestamp: number, months: number, anchorTimestamp = timestamp) {
  if (!Number.isFinite(timestamp) || !Number.isFinite(months) || !Number.isFinite(anchorTimestamp)) {
    throw new Error('invalid billing period');
  }
  const wholeMonths = Math.trunc(months);
  const target = new Date(timestamp + VIETNAM_UTC_OFFSET_MS);
  const anchor = new Date(anchorTimestamp + VIETNAM_UTC_OFFSET_MS);
  const anchorDay = anchor.getUTCDate();
  const anchorEnd = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, 0)).getUTCDate();

  /* Giữ ngày cuối tháng khi chu kỳ bắt đầu vào ngày cuối tháng; setUTCMonth trực tiếp sẽ tràn sang tháng sau. */
  target.setUTCDate(1);
  target.setUTCMonth(target.getUTCMonth() + wholeMonths);
  const targetEnd = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(anchorDay === anchorEnd ? targetEnd : Math.min(anchorDay, targetEnd));
  return target.getTime() - VIETNAM_UTC_OFFSET_MS;
}

export function listCatalogProducts(availableOnly = false) {
  seedCatalog();
  const rows = availableOnly
    ? database().query<CatalogRow, [string, string]>(
        // Generated custom-* products are checkout artifacts, not plans:
        // keep them out of the storefront/upgrade catalog.
        "SELECT * FROM catalog_products WHERE id NOT IN (?, ?) AND id NOT LIKE 'custom-%' AND name NOT LIKE 'DEMO %' AND is_template = 0 AND enabled = 1 AND monthly_price > 0 ORDER BY kind, monthly_price ASC, name ASC, id ASC"
      ).all(demoProductId, walletTopupProductId)
    : database().query<CatalogRow, [string, string]>(
        "SELECT * FROM catalog_products WHERE id NOT IN (?, ?) AND name NOT LIKE 'DEMO %' ORDER BY kind, CASE WHEN monthly_price > 0 THEN 0 ELSE 1 END, monthly_price ASC, name ASC, id ASC"
      ).all(demoProductId, walletTopupProductId);
  const stockedIds = rows
    .filter((row) => Object.keys(parseLocationStock(row.location_stock)).length > 0)
    .map((row) => row.id);
  const usedMap = stockedIds.length ? usedLocationPlacesMap(stockedIds) : undefined;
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
  /** H1: staff actor for publish guardrails + audit; null/omitted = not full admin. */
  actorId?: number | null;
  quotaOverrideReason?: string;
  /** Internal checkout artifact (custom slider): price comes from admin-set
   * slider config and quota is checked in createOrder, so publish
   * guardrails do not apply. Never set from request input. */
  systemGenerated?: boolean;
  /** Mã vùng sản phẩm (bảng PRODUCT_REGIONS); đổi vùng sẽ tái mã. */
  region?: string;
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
  if (!['web', 'game', 'vps', 'code'].includes(panelType) || input.kind !== kind || name.length < 2 || name.length > 80 || cpu.length > 40 || ram.length > 40 || disk.length > 60 || useCase.length > 240 || !cpu || !ram || !disk || useCase.length < 4 || !Number.isSafeInteger(input.price) || input.price < 0 || input.price > 100_000_000 || !validQuota(pteroDatabases) || !validQuota(pteroAllocations) || !validQuota(pteroBackups)) {
    throw new Error('invalid product');
  }
  const id = input.id || `${name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)}-${randomUUID().slice(0, 6)}`;
  if (!/^[a-z0-9-]{1,60}$/.test(id)) throw new Error('invalid product id');
  const current = input.id ? database().query<{ name: string; monthly_price: number | null; ram: string; enabled: number; locations: string; provision_config: string | null; location_stock: string | null; setup_fee: number; is_preorder: number; preorder_days: number; cpu_group: string; network_spec: string; ram_type: string; storage_spec: string; product_code: string | null }, [string]>('SELECT name, monthly_price, ram, enabled, locations, provision_config, location_stock, setup_fee, is_preorder, preorder_days, cpu_group, network_spec, ram_type, storage_spec, product_code FROM catalog_products WHERE id = ?').get(id) : null;
  if (isLegacyDemoProduct(id, current?.name ?? name)) throw new Error('legacy demo product is read-only');
  const choices = [...new Set(input.selectedLocations)].filter((item) => listLocations().includes(item));
  const visible = input.enabled && input.price > 0 && choices.length > 0;
  const provisionJson = input.provisionConfig === undefined
    ? (current?.provision_config ?? null)
    : (() => {
        const clean = sanitizeProvisionConfig(input.provisionConfig);
        if (!clean) return current?.provision_config ?? null;
        // Bughunt16: the catalog editor form has no egg fields, so a
        // plain replace silently deleted eggId/codeEggId/codeTier (and a
        // pinned mica-agent infraNodeId) — wiping the GSP licensing hold
        // and making a blocked game sellable by merely editing its price.
        // Preserve identity fields the input did not declare.
        let prior: Record<string, unknown> = {};
        try { prior = current?.provision_config ? JSON.parse(current.provision_config) : {}; } catch { prior = {}; }
        const merged: Record<string, unknown> = { ...clean };
        for (const key of ['eggId', 'codeEggId', 'codeTier', 'infraNodeId'] as const) {
          if (merged[key] === undefined && prior[key] !== undefined) merged[key] = prior[key];
        }
        return JSON.stringify(merged);
      })();
  // L3: publishing (enabled + priced + located) a game/code product with a
  // floating Docker image lets the runtime change under paying customers.
  // Drafts may keep floating images; opening for sale requires a pin.
  // Startup template gate at save time (any panel type): placeholder
  // inside $(...)/backticks/arithmetic/unquoted heredoc is refused
  // loudly instead of being silently dropped by sanitize on read.
  {
    let cfg: ProductProvisionConfig | null = null;
    try { cfg = provisionJson ? JSON.parse(provisionJson) as ProductProvisionConfig : null; } catch { cfg = null; }
    const rawStartup = typeof input.provisionConfig?.startup === 'string'
      ? input.provisionConfig.startup : cfg?.startup;
    if (rawStartup) assertSafeStartupTemplate(rawStartup);
  }
  if (visible && (panelType === 'game' || panelType === 'code')) {
    let cfg: ProductProvisionConfig | null = null;
    try { cfg = provisionJson ? JSON.parse(provisionJson) as ProductProvisionConfig : null; } catch { cfg = null; }
    const image = cfg?.dockerImage || cfg?.image || '';
    // Publish gate: allowlisted registry + pin (digest or specific
    // version tag). Provisioning is stricter — digest only — so a
    // version-tag plan can be edited/published but will refuse to
    // provision until the operator pins a digest (images:pin).
    if (image) {
      assertProvisionImageAllowed(image);
      if (!isPinnedDockerImage(image)) {
        throw new Error(`unpinned Docker image: ${image} — pin a digest (@sha256:…) or specific version tag before publishing`);
      }
    }
    if (cfg?.startup && cfg.startup.length > PROVISION_STARTUP_MAX_LENGTH) {
      throw new Error('startup command too long');
    }
  }
  // H1 (bughunt11): opening/repricing a plan through the catalog editor
  // passes the same publish money guardrails as bulk publish.
  if (visible && !input.systemGenerated) {
    let eggId: string | null = null;
    try {
      const cfg = provisionJson ? JSON.parse(provisionJson) as ProductProvisionConfig : null;
      eggId = cfg?.eggId ?? null;
    } catch { eggId = null; }
    assertCatalogSaveAllowed(input.actorId ?? null, {
      name, panelType, ram, price: input.price,
      previous: current ? { monthly_price: current.monthly_price, ram: current.ram, enabled: current.enabled } : null,
      overrideReason: input.quotaOverrideReason,
      eggId,
    });
  }
  // A5: an out-of-range stock entry is an admin input error — throw
  // instead of silently dropping it and uncapping the location.
  const locationStockJson = input.locationStock === undefined
    ? (current?.location_stock ?? '{}')
    : JSON.stringify(validateLocationStockInput(input.locationStock));
  const setupFee = input.setupFee === undefined ? (current?.setup_fee ?? 0) : Math.max(0, Math.min(100_000_000, Math.trunc(Number(input.setupFee) || 0)));
  const isPreorder = input.isPreorder === undefined ? (current?.is_preorder ?? 0) : (input.isPreorder ? 1 : 0);
  const preorderDays = input.preorderDays === undefined ? (current?.preorder_days ?? 7) : Math.max(1, Math.min(90, Math.trunc(Number(input.preorderDays) || 7)));
  const cpuGroup = input.cpuGroup === undefined ? (current?.cpu_group ?? '') : input.cpuGroup.trim().slice(0, 80);
  const networkSpec = input.networkSpec === undefined ? (current?.network_spec ?? '') : input.networkSpec.trim().slice(0, 80);
  // Bughunt50: advertised cpu/ram/disk + cpu-model claim must match
  // what provisioning applies before the plan opens for sale.
  // Bughunt53: same gate for the network_spec port-speed claim.
  if (visible && !input.systemGenerated) {
    let infraNodeId: string | null = null;
    try {
      const cfg = provisionJson ? JSON.parse(provisionJson) as ProductProvisionConfig : null;
      infraNodeId = cfg?.infraNodeId ?? null;
    } catch { infraNodeId = null; }
    assertPlanSpecTruth({ name, cpu, ram, disk, cpuGroup, infraNodeId, panelType, networkSpec, useCase });
  }
  const ramType = input.ramType === undefined ? (current?.ram_type ?? '') : input.ramType.trim().slice(0, 60);
  const storageSpec = input.storageSpec === undefined ? (current?.storage_spec ?? '') : input.storageSpec.trim().slice(0, 80);
  const auditDetail = [
    `${current?.name ?? '(mới)'} → ${name}`,
    `giá ${current?.monthly_price ?? 'chưa có'} → ${input.price || 'chưa có'} ₫/tháng`,
    `RAM ${current?.ram ?? '—'} → ${ram}`,
    `khu vực ${current?.locations ?? '[]'} → ${JSON.stringify(choices)}`,
    visible ? 'đang mở bán' : 'bản nháp',
    input.quotaOverrideReason?.trim() ? `OVERRIDE quota: ${input.quotaOverrideReason.trim().slice(0, 300)}` : '',
  ].filter(Boolean).join(' · ').slice(0, 500);
  const write = database().transaction(() => {
    // Mã sản phẩm M*-xRRX: giữ nguyên mã đã cấp (mã cũ được migrate); sản phẩm bán thật mới
    // được cấp mã trống tiếp theo trong nhóm (artifact hệ thống thì không).
    const existingParts = parseProductCode(current?.product_code);
    const requestedRegion = input.region && PRODUCT_REGIONS[input.region] ? input.region : null;
    let productCode = existingParts ? formatProductCode(existingParts) : null;
    if (existingParts && requestedRegion && requestedRegion !== existingParts.region) {
      // Đổi vùng: giữ dịch vụ + nhóm + thứ tự nếu mã đích còn trống,
      // không thì cấp thứ tự trống tiếp theo trong nhóm tại vùng mới.
      const taken = database().query<{ product_code: string }, [string]>(
        'SELECT product_code FROM catalog_products WHERE product_code IS NOT NULL AND id <> ?').all(id)
        .map((row) => row.product_code);
      const sameOrder = formatProductCode({ ...existingParts, region: requestedRegion });
      productCode = taken.includes(sameOrder)
        ? nextProductCode(taken, { panelType, kind, region: requestedRegion, group: existingParts.group })
        : sameOrder;
    }
    if (!productCode && !input.systemGenerated) {
      let cfg: ProductProvisionConfig | null = null;
      try { cfg = provisionJson ? JSON.parse(provisionJson) : null; } catch { cfg = null; }
      const taken = database().query<{ product_code: string }, []>(
        'SELECT product_code FROM catalog_products WHERE product_code IS NOT NULL').all()
        .map((row) => row.product_code);
      productCode = nextProductCode(taken, {
        panelType, kind, eggId: cfg?.eggId ?? null, codeTier: cfg?.codeTier ?? null,
        locations: choices,
        region: requestedRegion,
      });
    }
    database().query(`INSERT INTO catalog_products
      (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_databases, ptero_allocations, ptero_backups, enabled, is_template, provision_config, location_stock, setup_fee, is_preorder, preorder_days, cpu_group, network_spec, ram_type, storage_spec, product_code, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, panel_type=excluded.panel_type, name=excluded.name, cpu=excluded.cpu,
        ram=excluded.ram, disk=excluded.disk, use_case=excluded.use_case, monthly_price=excluded.monthly_price,
        locations=excluded.locations, ptero_databases=excluded.ptero_databases, ptero_allocations=excluded.ptero_allocations,
        ptero_backups=excluded.ptero_backups, enabled=excluded.enabled, is_template=0, provision_config=excluded.provision_config, location_stock=excluded.location_stock,
        setup_fee=excluded.setup_fee, is_preorder=excluded.is_preorder, preorder_days=excluded.preorder_days, cpu_group=excluded.cpu_group, network_spec=excluded.network_spec, ram_type=excluded.ram_type, storage_spec=excluded.storage_spec, product_code=excluded.product_code, updated_at=excluded.updated_at`)
      .run(id, kind, panelType, name, cpu, ram, disk, useCase, input.price || null, JSON.stringify(choices), pteroDatabases, pteroAllocations, pteroBackups, visible ? 1 : 0, provisionJson, locationStockJson, setupFee, isPreorder, preorderDays, cpuGroup, networkSpec, ramType, storageSpec, productCode, Date.now());
    if (input.actorId) {
      recordAdminAudit(input.actorId, current ? 'Cập nhật gói dịch vụ' : 'Tạo gói dịch vụ', 'product', id, auditDetail);
    }
  });
  write.immediate();
  // M2 (bughunt15): publishing through the catalog editor is a sales-open
  // transition just like bulk publish / node enable — interest + waitlist
  // must be notified here too, not only when an admin later clicks the
  // manual notify button. Claim-first idempotent; never blocks the save.
  if (visible && !input.systemGenerated && (!current || current.enabled !== 1)) {
    void notifySalesOpenAfterNodeEnable(
      { id: `product:${id}`, name: `xuất bản gói ${name}` },
      input.actorId ?? null,
    ).catch(() => {});
  }
  return { published: Boolean(visible), id, auditDetail };
}

/**
 * Xóa gói khỏi catalog. Chặn khi đã có đơn hàng tham chiếu (giữ lịch sử
 * bán hàng): admin tắt mở bán thay vì xóa. Artifact demo/custom/wallet
 * không xóa qua đường này.
 */
export function deleteCatalogProduct(id: string, actorId?: number | null) {
  seedCatalog();
  if (!id || id === demoProductId || id === walletTopupProductId || id.startsWith('custom-')) {
    throw new Error('product not deletable');
  }
  const db = database();
  const run = db.transaction(() => {
    const row = db.query<{ name: string; product_code: string | null }, [string]>(
      'SELECT name, product_code FROM catalog_products WHERE id = ?').get(id);
    if (!row) throw new Error('product not found');
    const orders = db.query<{ n: number }, [string]>(
      'SELECT COUNT(*) AS n FROM orders WHERE product_id = ?').get(id)?.n ?? 0;
    if (orders > 0) throw new Error('product has orders');
    db.query('DELETE FROM catalog_products WHERE id = ?').run(id);
    if (actorId) {
      recordAdminAudit(actorId, 'Xóa gói dịch vụ', 'product', id,
        `${row.name}${row.product_code ? ` (${row.product_code})` : ''}`);
    }
    return row;
  });
  return run.immediate();
}

export function normalizeSshPublicKey(value: string) {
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

export const MAX_CUSTOMER_SSH_KEYS = 20;

export function saveCustomerSshKey(accountId: number, labelInput: string, publicKeyInput: string) {
  const normalized = normalizeSshPublicKey(publicKeyInput);
  if (!normalized) throw new Error('invalid SSH public key');
  const label = labelInput.trim().replace(/\s+/g, ' ').slice(0, 60) || normalized.split(/\s+/)[2]?.slice(0, 60) || 'SSH Key';
  const fingerprint = sshKeyFingerprint(normalized);
  const db = database();
  // Round7: cap + upsert in one immediate transaction (concurrent
  // saves could not race past the cap), and RETURNING the real row id
  // — the conflict-update path previously returned a fresh phantom id
  // that delete-by-id could never find.
  const run = db.transaction(() => {
    const existing = db.query<{ id: string }, [number, string]>(
      'SELECT id FROM customer_ssh_keys WHERE account_id = ? AND fingerprint = ?',
    ).get(accountId, fingerprint);
    if (!existing) {
      const count = db.query<{ n: number }, [number]>(
        'SELECT COUNT(*) AS n FROM customer_ssh_keys WHERE account_id = ?',
      ).get(accountId)?.n ?? 0;
      if (count >= MAX_CUSTOMER_SSH_KEYS) {
        throw new Error(`Mỗi tài khoản lưu tối đa ${MAX_CUSTOMER_SSH_KEYS} khóa SSH. Hãy xóa khóa cũ trước.`);
      }
    }
    return db.query<{ id: string }, [string, number, string, string, string, number]>(
      `INSERT INTO customer_ssh_keys (id, account_id, label, public_key, fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, fingerprint) DO UPDATE SET label=excluded.label, public_key=excluded.public_key
       RETURNING id`,
    ).get(randomUUID(), accountId, label, normalized, fingerprint, Date.now())!;
  });
  const row = run.immediate();
  return { id: row.id, label, fingerprint, public_key: normalized };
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

import { recordAdminAudit } from "./shop/coupons-audit";
import { eggIdFromProvisionConfig, gspBlockReasonVi, gspPolicyForEggId } from './gsp-licensing';
import { reverifyStaleServiceDomains } from './shop/domains';
import { releaseSubdomainForTerminatedService } from './shop/subdomain';
import {
  assertCatalogSaveAllowed,
  enqueueWaitlistForQuotaBlock,
  fulfillInterestForOrder,
  fulfillWaitlistForOrder,
  monthlyQuotaFitsDelta,
  notifyInterestIfSalesOpen,
  notifyWaitlistIfSlotFree,
  restoreWaitlistAfterOrderCancel,
} from './publish';
export * from './publish';
export * from './shop/coupons-audit';


export function deleteCustomerSshKey(accountId: number, keyId: string) {
  return database().query('DELETE FROM customer_ssh_keys WHERE id = ? AND account_id = ?').run(keyId, accountId).changes > 0;
}

export function isCatalogProductOrderable(item: CatalogProduct) {
  // Bughunt27: a game/code plan with no sales location can never be
  // ordered (createOrder requires the location on the product), so
  // every surface gating on this flag advertised a dead order link.
  if ((item.panel_type === 'game' || item.panel_type === 'code')
    && !item.locations?.some((loc) => loc.trim())) return false;
  if (item.panel_type === 'code') {
    return Boolean(item.provision_config?.codeEggId && (item.provision_config?.dockerImage || item.provision_config?.image));
  }
  if (item.panel_type !== 'game') return true;
  // Bughunt24: a legacy/manually-enabled plan for a non-sellable game
  // (GSP licensing hold) is not orderable on ANY surface that gates on
  // this flag (home, order, services, status, coupon, customer) — the
  // /games pages already hid price/CTA, the rest advertised a buyable
  // plan that createOrder then rejected.
  if (!gspPolicyForEggId(item.provision_config?.eggId).sellable) return false;
  // Bughunt29: unreadable RAM can never be sold — createOrder
  // fail-closes monthly quota on it, joinWaitlist rejects it, and
  // session pricing excludes it — yet every surface gating on this
  // flag advertised it as open with a dead order/waitlist CTA.
  if (parseRamGb(item.ram) === null) return false;
  /* Game server chạy trên Docker core: cần Docker image (dockerImage,
     hoặc image trong config cũ) mới cấp phát tự động được. */
  return Boolean(item.provision_config?.dockerImage || item.provision_config?.image);
}

import { createOrder } from './shop/orders';
export * from './shop/orders';


const invoiceSelect = `SELECT i.*, COALESCE(i.invoice_type, 'service') AS invoice_type, ucp.name AS upgrade_target_product_name, o.product_name, (o.product_id = '${demoProductId}' OR o.product_name LIKE 'DEMO %') AS is_demo, o.location, COALESCE(i.term_months, o.term_months) AS term_months,
  CASE WHEN COALESCE(i.invoice_type, 'service') = 'service' AND i.id = (SELECT id FROM invoices WHERE order_id = o.id ORDER BY period_start ASC, rowid ASC LIMIT 1) THEN o.coupon_code END AS coupon_code,
  CASE WHEN COALESCE(i.invoice_type, 'service') = 'service' AND i.id = (SELECT id FROM invoices WHERE order_id = o.id ORDER BY period_start ASC, rowid ASC LIMIT 1) THEN o.discount_amount ELSE 0 END AS discount_amount,
  CASE WHEN COALESCE(i.invoice_type, 'service') = 'service' AND i.id = (SELECT id FROM invoices WHERE order_id = o.id ORDER BY period_start ASC, rowid ASC LIMIT 1) THEN COALESCE(o.setup_fee, 0) ELSE 0 END AS setup_fee,
  o.selected_os, o.status AS order_status, s.status AS service_status,
  p.status AS payment_status, p.reference AS payment_reference, p.method AS payment_method, p.metadata AS payment_metadata, p.created_at AS payment_reported_at, pr.note AS payment_review_note,
  pd.bank_name AS payment_bank_name, pd.bank_bin AS payment_bank_bin, pd.account_number AS payment_account_number,
  pd.account_name AS payment_account_name, pd.note AS payment_note,
  pd.sepay_snapshot_version AS payment_sepay_snapshot_version, pd.sepay_enabled AS payment_sepay_enabled,
  pd.sepay_bank_code AS payment_sepay_bank_code, pd.sepay_bank_name AS payment_sepay_bank_name,
  pd.sepay_account_number AS payment_sepay_account_number, pd.sepay_account_name AS payment_sepay_account_name,
  pd.sepay_memo_prefix AS payment_sepay_memo_prefix,
  COALESCE((SELECT SUM(amount_vnd) FROM gateway_payment_ledger
            WHERE invoice_id = i.id AND disposition = 'partial'), 0) AS partial_paid_amount`;

/**
 * Customer invoice list, bounded (perf3 2026-12-27): previously every
 * invoice the account ever had loaded on every customer page (a
 * 5,087-invoice account: ~20ms fn, 7MB of row objects, and the
 * invoices page rendered all of them). Now the `limit` most recent
 * by due date PLUS every unpaid invoice regardless of age — unpaid
 * rows drive wallet shortfall, pay-now banners and sidebar counts
 * and must never fall out of the window (creation caps keep unpaid
 * <= 20 for new accounts; legacy rows are still all returned).
 * Settled history beyond the window stays reachable by direct
 * invoice link (getCustomerInvoice is unbounded by id). Bughunt23:
 * rowid tie-breaks same-due rows so the window boundary is
 * deterministic (newest-inserted wins), not index-order luck.
 */
export const CUSTOMER_INVOICE_LIST_LIMIT = 500;
export function listCustomerInvoices(accountId: number, limit = CUSTOMER_INVOICE_LIST_LIMIT) {
  ensureGatewayLedger(database());
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(5000, Math.trunc(limit))) : CUSTOMER_INVOICE_LIST_LIMIT;
  return database().query<InvoiceRow, [number, number, number]>(`${invoiceSelect}
    FROM invoices i JOIN orders o ON o.id = i.order_id
    LEFT JOIN catalog_products ucp ON ucp.id = i.upgrade_target_product_id
    LEFT JOIN services s ON s.order_id = o.id
    LEFT JOIN payments p ON p.id = (SELECT id FROM payments WHERE invoice_id = i.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
    LEFT JOIN payment_review_notes pr ON pr.payment_id = p.id
    LEFT JOIN invoice_payment_details pd ON pd.invoice_id = i.id
    WHERE i.account_id = ? AND (i.status = 'unpaid' OR i.id IN (
      SELECT id FROM invoices WHERE account_id = ? ORDER BY due_at DESC, rowid DESC LIMIT ?
    )) ORDER BY i.due_at DESC, i.rowid DESC`).all(accountId, accountId, safeLimit);
}

const adminInvoiceFrom = `
    FROM invoices i JOIN orders o ON o.id = i.order_id JOIN accounts a ON a.id = i.account_id
    LEFT JOIN catalog_products ucp ON ucp.id = i.upgrade_target_product_id
    LEFT JOIN services s ON s.order_id = o.id
    LEFT JOIN payments p ON p.id = (SELECT id FROM payments WHERE invoice_id = i.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
    LEFT JOIN payment_review_notes pr ON pr.payment_id = p.id
    LEFT JOIN invoice_payment_details pd ON pd.invoice_id = i.id`;
const adminInvoiceSelect = `${invoiceSelect}, a.email, COALESCE(a.full_name, '') AS account_name, s.id AS service_id`;

export function listAdminInvoices(limit = 1000, filter: AdminListFilter = {}) {
  const db = database();
  ensureGatewayLedger(db);
  const safeLimit = clampLimit(limit, 1000, 5000);
  // Round7: search/status in SQL BEFORE the limit. Filtering the
  // first 1000 rows in JS (unpaid-first order) hid every paid
  // invoice behind an unpaid backlog, in admin search and CSV
  // export alike — "narrow the filter" could never reach it.
  const where: string[] = [];
  const params: Array<string | number> = [];
  const status = (filter.status ?? 'all').trim();
  if (status === 'pending') {
    where.push("i.status = 'unpaid' AND p.status = 'pending'");
  } else if (status === 'overdue') {
    where.push("i.status = 'unpaid' AND (p.status IS NULL OR p.status <> 'pending') AND i.due_at < ?");
    params.push(Date.now());
  } else if (status && status !== 'all') {
    where.push('i.status = ?');
    params.push(status);
  }
  if (filter.query?.trim()) {
    ensureSearchFoldFunction(db);
    const like = foldedLikeContains(filter.query);
    where.push(`(mica_fold(i.number) LIKE ? ESCAPE '\\' OR mica_fold(i.order_id) LIKE ? ESCAPE '\\'
      OR mica_fold(a.email) LIKE ? ESCAPE '\\' OR mica_fold(o.product_name) LIKE ? ESCAPE '\\'
      OR mica_fold(p.reference) LIKE ? ESCAPE '\\' OR mica_fold(p.method) LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like, like, like);
  }
  return db.query<InvoiceRow, Array<string | number>>(`${adminInvoiceSelect} ${adminInvoiceFrom}
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY CASE i.status WHEN 'unpaid' THEN 0 ELSE 1 END, i.due_at, i.rowid LIMIT ?`)
    .all(...params, safeLimit);
}

/** L7: targeted lookup for payment webhooks — never scan every invoice. */
export function getAdminInvoiceById(invoiceId: string): InvoiceRow | null {
  if (!invoiceId) return null;
  ensureGatewayLedger(database());
  return database().query<InvoiceRow, [string]>(
    `${adminInvoiceSelect} ${adminInvoiceFrom} WHERE i.id = ? LIMIT 1`,
  ).get(invoiceId) ?? null;
}

/** L7: targeted lookup by exact invoice numbers extracted from a memo. */
export function findAdminInvoicesByNumbers(numbers: string[]): InvoiceRow[] {
  const unique = [...new Set(numbers.map((n) => n.trim().toUpperCase()).filter(Boolean))].slice(0, 20);
  if (!unique.length) return [];
  ensureGatewayLedger(database());
  const placeholders = unique.map(() => '?').join(', ');
  return database().query<InvoiceRow, string[]>(
    `${adminInvoiceSelect} ${adminInvoiceFrom} WHERE UPPER(i.number) IN (${placeholders})`,
  ).all(...unique);
}

/** Prefix lookup for memos truncated by the 25-char VietQR purpose
 *  limit (e.g. SEVQR + MICA + date + 10-hex suffix only fits 8 hex).
 *  Returns rows only when the prefix is unambiguous. */
export function findAdminInvoicesByNumberPrefix(prefix: string): InvoiceRow[] {
  const clean = prefix.trim().toUpperCase();
  if (!/^(MICA|UPG)-\d{8}-[0-9A-F]{5,9}$/.test(clean)) return [];
  ensureGatewayLedger(database());
  const rows = database().query<InvoiceRow, [string]>(
    `${adminInvoiceSelect} ${adminInvoiceFrom} WHERE UPPER(i.number) LIKE ? LIMIT 2`,
  ).all(`${clean}%`);
  return rows.length === 1 ? rows : [];
}

export function getCustomerInvoice(invoiceId: string, accountId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) return null;
  ensureGatewayLedger(database());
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
    && !isVpsProvisioned(invoice);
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
  ensureGatewayLedger(database());
  const row = database().query<{
    status: string;
    paid_at: number | null;
    payment_status: string | null;
    service_id: string | null;
    service_status: string | null;
    service_panel_type: 'web' | 'game' | 'vps' | 'code' | null;
    amount: number;
    partial_paid_amount: number;
    invoice_type: string;
  }, [string, number]>(`
    SELECT i.status, i.paid_at, p.status AS payment_status, s.id AS service_id, s.status AS service_status, s.panel_type AS service_panel_type,
      i.amount, COALESCE(i.invoice_type, 'service') AS invoice_type,
      COALESCE((SELECT SUM(amount_vnd) FROM gateway_payment_ledger
                WHERE invoice_id = i.id AND disposition = 'partial'), 0) AS partial_paid_amount
    FROM invoices i
    LEFT JOIN services s ON s.order_id = i.order_id
    LEFT JOIN payments p ON p.id = (SELECT id FROM payments WHERE invoice_id = i.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
    WHERE i.id = ? AND i.account_id = ?
  `).get(invoiceId, accountId);
  if (!row) return null;
  const { amount, ...status } = row;
  return {
    ...status,
    // Bughunt35: a paid top-up must land in the wallet, not services.
    invoice_type: row.invoice_type,
    // Bughunt34: comp10 tells underpayers to pay the remainder, so the
    // live status must carry what was received and what is still due.
    remaining_amount: row.status === 'unpaid'
      ? Math.max(0, amount - row.partial_paid_amount) : 0,
  };
}

export const PAYMENT_ATTEMPTS_PER_INVOICE_CAP = 50;
export function listInvoicePaymentAttempts(invoiceId: string, accountId?: number, limit?: number) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) return [];
  const db = database();
  // Bughunt23: display callers pass a limit — attempts per invoice
  // are unbounded (withdraw + resubmit has no cap), so an uncapped
  // history could render thousands of rows. The latest `limit`
  // attempts come back oldest-first with attempt_total carrying the
  // true count. No limit = every attempt: the NOWPayments webhook
  // finds its pending checkout attempt through this and must never
  // lose it behind newer rows.
  if (limit !== undefined) {
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(500, Math.trunc(limit))) : PAYMENT_ATTEMPTS_PER_INVOICE_CAP;
    return db.query<PaymentAttempt, [string, number | null, number | null, number]>(`
      SELECT p.id, p.invoice_id, p.reference, p.method, p.metadata, p.status, p.created_at, p.reviewed_at,
        n.note AS review_note, reviewer.email AS reviewer_email, p.attempt_total
      FROM (SELECT payments.*, payments.rowid AS payment_rowid, COUNT(*) OVER () AS attempt_total,
              ROW_NUMBER() OVER (ORDER BY payments.created_at DESC, payments.rowid DESC) AS rn
            FROM payments JOIN invoices i ON i.id = payments.invoice_id
            WHERE payments.invoice_id = ? AND (? IS NULL OR i.account_id = ?)) p
      LEFT JOIN payment_review_notes n ON n.payment_id = p.id
      LEFT JOIN accounts reviewer ON reviewer.id = p.reviewed_by
      WHERE p.rn <= ? ORDER BY p.created_at, p.payment_rowid`)
      .all(invoiceId, accountId ?? null, accountId ?? null, safeLimit);
  }
  const query = `SELECT p.id, p.invoice_id, p.reference, p.method, p.metadata, p.status, p.created_at, p.reviewed_at,
      n.note AS review_note, reviewer.email AS reviewer_email
    FROM payments p JOIN invoices i ON i.id = p.invoice_id
    LEFT JOIN payment_review_notes n ON n.payment_id = p.id
    LEFT JOIN accounts reviewer ON reviewer.id = p.reviewed_by
    WHERE p.invoice_id = ? AND (? IS NULL OR i.account_id = ?) ORDER BY p.created_at, p.rowid`;
  return db.query<PaymentAttempt, [string, number | null, number | null]>(query)
    .all(invoiceId, accountId ?? null, accountId ?? null);
}

export function listAdminPaymentAttempts(limit = 1000) {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(5000, Math.trunc(limit))) : 1000;
  // Most recent attempts, presented oldest-first as before (L1 bound).
  return database().query<PaymentAttempt, [number]>(`SELECT p.id, p.invoice_id, p.reference, p.method, p.metadata, p.status, p.created_at, p.reviewed_at,
    n.note AS review_note, reviewer.email AS reviewer_email
    FROM payments p LEFT JOIN payment_review_notes n ON n.payment_id = p.id
    LEFT JOIN accounts reviewer ON reviewer.id = p.reviewed_by ORDER BY p.created_at DESC, p.rowid DESC LIMIT ?`)
    .all(safeLimit).reverse();
}

/**
 * Payment attempts for exactly the invoices an admin page renders
 * (perf3 2026-12-27): the invoices section previously loaded the
 * 1,000 most recent attempts platform-wide (~10ms seeded) although
 * only the <=100 rendered rows + detail invoice display them, and a
 * rendered invoice whose attempts fell outside that global window
 * silently showed no history. Ids come from the already staff-bit
 * gated invoice list, so no extra gating is needed here.
 */
export function listAdminPaymentAttemptsForInvoices(invoiceIds: string[]) {
  const ids = [...new Set(invoiceIds.filter((id) => /^[0-9a-f-]{36}$/i.test(id)))].slice(0, 200);
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(', ');
  // Bughunt23: cap per invoice — perf3 removed the old 1,000-row
  // global bound, and attempts per invoice are unbounded (withdraw +
  // resubmit), so one spammed invoice could load/render thousands of
  // history rows on the admin invoices page. Latest 50 per invoice,
  // oldest-first, attempt_total keeps the count label honest.
  return database().query<PaymentAttempt, [...string[], number]>(`SELECT p.id, p.invoice_id, p.reference, p.method, p.metadata, p.status, p.created_at, p.reviewed_at,
    n.note AS review_note, reviewer.email AS reviewer_email, p.attempt_total
    FROM (SELECT payments.*, payments.rowid AS payment_rowid,
            COUNT(*) OVER (PARTITION BY invoice_id) AS attempt_total,
            ROW_NUMBER() OVER (PARTITION BY invoice_id ORDER BY created_at DESC, rowid DESC) AS rn
          FROM payments WHERE invoice_id IN (${placeholders})) p
    LEFT JOIN payment_review_notes n ON n.payment_id = p.id
    LEFT JOIN accounts reviewer ON reviewer.id = p.reviewed_by
    WHERE p.rn <= ? ORDER BY p.created_at, p.payment_rowid`).all(...ids, PAYMENT_ATTEMPTS_PER_INVOICE_CAP);
}

/* Abuse caps: unpaid orders reserve location stock and coupon uses, so an
   account may only hold a bounded number of them (and create a bounded
   number of orders per hour) before paying or cancelling. */
export const MAX_UNPAID_PENDING_ORDERS = 5;
export const MAX_UNPAID_TOPUP_INVOICES = 3;
export const MAX_UNPAID_INVOICES = 20;
export const MAX_ORDERS_PER_HOUR = 20;

export function assertOrderCreationCaps(
  db: ReturnType<typeof database>,
  accountId: number,
  now = Date.now(),
): void {
  // Session-share orders are minted by whoever holds a guest link (or
  // by the host extending a session) and reserve no shop stock or
  // coupon slot; counting them here let a guest-link holder lock the
  // host out of checkout by minting pending guest QRs.
  const pending = db.query<{ n: number }, [number]>(
    `SELECT COUNT(*) AS n FROM orders o
     WHERE o.account_id = ? AND o.status = 'pending_payment'
       AND NOT EXISTS (SELECT 1 FROM invoices i
         WHERE i.order_id = o.id AND i.invoice_type = 'session_share')`,
  ).get(accountId)?.n ?? 0;
  if (pending >= MAX_UNPAID_PENDING_ORDERS) {
    throw new Error('too many unpaid orders: pay or cancel an existing order first');
  }
  const unpaid = db.query<{ n: number }, [number]>(
    `SELECT COUNT(*) AS n FROM invoices
     WHERE account_id = ? AND status = 'unpaid'
       AND COALESCE(invoice_type, 'service') <> 'session_share'`,
  ).get(accountId)?.n ?? 0;
  if (unpaid >= MAX_UNPAID_INVOICES) {
    throw new Error('too many unpaid invoices: pay or cancel an existing invoice first');
  }
  const recent = db.query<{ n: number }, [number, number]>(
    `SELECT COUNT(*) AS n FROM orders o
     WHERE o.account_id = ? AND o.created_at > ?
       AND NOT EXISTS (SELECT 1 FROM invoices i
         WHERE i.order_id = o.id AND i.invoice_type = 'session_share')`,
  ).get(accountId, now - 3_600_000)?.n ?? 0;
  if (recent >= MAX_ORDERS_PER_HOUR) {
    throw new Error('order creation rate limit: try again later');
  }
}

export function assertTopupCreationCaps(
  db: ReturnType<typeof database>,
  accountId: number,
): void {
  // Member share-QR invoices are topup-typed but belong to a session
  // split, not a wallet topup the member chose to open; joining three
  // sessions must not block topping up the wallet itself.
  const hasMembers = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rental_session_members'",
  ).get();
  const unpaidTopups = db.query<{ n: number }, [number]>(
    `SELECT COUNT(*) AS n FROM invoices i
     WHERE i.account_id = ? AND i.status = 'unpaid' AND i.invoice_type = 'topup'
     ${hasMembers ? `AND NOT EXISTS (SELECT 1 FROM rental_session_members m
         WHERE m.invoice_id = i.id)` : ''}`,
  ).get(accountId)?.n ?? 0;
  if (unpaidTopups >= MAX_UNPAID_TOPUP_INVOICES) {
    throw new Error('too many unpaid topup invoices: pay or cancel an existing topup first');
  }
}

/** Manual payment references expire after a bounded review window so a
 *  bogus reference cannot lock an order/stock/coupon forever. Gateway
 *  attempts (crypto) expire too; a late gateway settlement still credits
 *  via the webhook path. Returns how many were expired. */
export const PENDING_PAYMENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Chunked (perf3 2026-12-27): one UPDATE over every stale pending
 * payment held the write lock for the whole backlog (~195ms at
 * 20k rows measured; unbounded after a long outage) inside the
 * otherwise-chunked billing sweep. Batches of 2,000 commit
 * separately (fsync per batch dominates smaller chunks: 23k rows
 * 1.24s at 500/batch vs 0.54s at 2,000, lock hold ~45ms/batch);
 * the async variant yields between batches. Same rows transition
 * (status CAS via the pending predicate re-selected per batch).
 */
export const EXPIRE_PENDING_CHUNK = 2000;
function expirePendingChunk(now: number, chunk: number): number {
  return database().query(
    `UPDATE payments SET status = 'rejected', reviewed_at = ?
     WHERE id IN (SELECT id FROM payments
       WHERE status = 'pending' AND created_at < ? LIMIT ?)`,
  ).run(now, now - PENDING_PAYMENT_MAX_AGE_MS, chunk).changes;
}
export function expirePendingPayments(now = Date.now(), chunk = EXPIRE_PENDING_CHUNK): number {
  const safeChunk = Number.isFinite(chunk) && Math.trunc(chunk) >= 1
    ? Math.min(5000, Math.trunc(chunk)) : EXPIRE_PENDING_CHUNK;
  let total = 0;
  for (;;) {
    const changed = expirePendingChunk(now, safeChunk);
    total += changed;
    if (changed < safeChunk) return total;
  }
}
export async function expirePendingPaymentsChunked(
  now = Date.now(), chunk = EXPIRE_PENDING_CHUNK, yieldMs = 10,
): Promise<number> {
  const safeChunk = Number.isFinite(chunk) && Math.trunc(chunk) >= 1
    ? Math.min(5000, Math.trunc(chunk)) : EXPIRE_PENDING_CHUNK;
  let total = 0;
  for (;;) {
    const changed = expirePendingChunk(now, safeChunk);
    total += changed;
    if (changed < safeChunk) return total;
    await new Promise((resolve) => setTimeout(resolve, yieldMs));
  }
}

/** Customer withdraws their own pending manual reference, freeing the
 *  invoice for another payment method or cancellation. */
export function withdrawPaymentReference(invoiceId: string, accountId: number): boolean {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw new Error('invalid invoice');
  const db = database();
  const result = db.query(
    `UPDATE payments SET status = 'rejected', reviewed_at = ?
     WHERE invoice_id = ? AND account_id = ? AND status = 'pending'
       AND method IN ('bank_transfer', 'crypto')`,
  ).run(Date.now(), invoiceId, accountId);
  return result.changes > 0;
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
    db.query(`UPDATE payments SET status = 'rejected', reviewed_at = ?
      WHERE invoice_id = ? AND status = 'pending' AND created_at < ?`)
      .run(Date.now(), invoiceId, Date.now() - PENDING_PAYMENT_MAX_AGE_MS);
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

export interface GatewayReservation {
  reference: string;
  /** Set when a previous attempt already created the provider invoice:
   *  reuse it instead of minting another orphaned gateway invoice. */
  existing: { providerInvoiceId: string; invoiceUrl: string } | null;
}

/** Reserve the local pending attempt BEFORE creating a provider invoice
 *  (NOWPayments/PayPal-style flows). Repeat clicks reuse the existing
 *  provider invoice; a payment already pending by another method blocks
 *  creation instead of orphaning a payable gateway invoice. */
export function reserveGatewayPayment(
  invoiceId: string,
  accountId: number,
  method: 'crypto',
  expected?: { fiat?: string; amountVnd?: number },
): GatewayReservation {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw new Error('invalid invoice');
  const db = database();
  const run = db.transaction((): GatewayReservation => {
    const invoice = db.query<{ status: string; account_id: number }, [string]>(
      'SELECT status, account_id FROM invoices WHERE id = ?',
    ).get(invoiceId);
    if (!invoice || invoice.account_id !== accountId || invoice.status !== 'unpaid') {
      throw new Error('invoice unavailable');
    }
    if (!canStartInvoicePayment(invoiceId, accountId)) throw new Error('invoice infrastructure unavailable');
    db.query(`UPDATE payments SET status = 'rejected', reviewed_at = ?
      WHERE invoice_id = ? AND status = 'pending' AND created_at < ?`)
      .run(Date.now(), invoiceId, Date.now() - PENDING_PAYMENT_MAX_AGE_MS);
    const pending = db.query<{ reference: string; method: string; metadata: string | null; created_at: number }, [string]>(
      "SELECT reference, method, metadata, created_at FROM payments WHERE invoice_id = ? AND status = 'pending'",
    ).get(invoiceId);
    if (pending) {
      if (pending.method === method && pending.metadata) {
        try {
          const meta = JSON.parse(pending.metadata) as Record<string, unknown>;
          if (typeof meta.providerInvoiceId === 'string' && typeof meta.invoiceUrl === 'string') {
            /* R5: reuse only the same quote. A partial payment through
               another channel, a fiat change, or a gateway invoice old
               enough to have expired must mint a fresh invoice instead
               of redirecting to a stale/dead one. */
            const staleQuote = (expected?.fiat !== undefined && meta.fiat !== expected.fiat)
              || (expected?.amountVnd !== undefined && meta.amountVnd !== expected.amountVnd)
              || Date.now() - pending.created_at > 24 * 60 * 60 * 1000;
            if (!staleQuote) {
              return {
                reference: pending.reference,
                existing: { providerInvoiceId: meta.providerInvoiceId, invoiceUrl: meta.invoiceUrl },
              };
            }
            db.query("UPDATE payments SET status = 'rejected', reviewed_at = ? WHERE reference = ? AND status = 'pending'")
              .run(Date.now(), pending.reference);
          } else {
            throw new Error('payment already pending');
          }
        } catch (error) {
          if (error instanceof Error && error.message === 'payment already pending') throw error;
          throw new Error('payment already pending');
        }
      } else {
        throw new Error('payment already pending');
      }
    }
    const reference = `NOWPAY-RESERVE-${randomUUID()}`;
    db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, 'pending', ?)`)
      .run(randomUUID(), invoiceId, accountId, reference, method, Date.now());
    return { reference, existing: null };
  });
  return run.immediate();
}

/** Attach the provider invoice to a reservation, or release it on failure. */
export function completeGatewayReservation(
  reservationReference: string,
  providerReference: string,
  metadata: Record<string, unknown>,
): void {
  const db = database();
  const result = db.query(
    "UPDATE payments SET reference = ?, metadata = ? WHERE reference = ? AND status = 'pending'",
  ).run(providerReference, JSON.stringify(metadata), reservationReference);
  if (result.changes !== 1) throw new Error('gateway reservation lost');
}

export function releaseGatewayReservation(reservationReference: string): void {
  database().query(
    "UPDATE payments SET status = 'rejected', reviewed_at = ? WHERE reference = ? AND status = 'pending'",
  ).run(Date.now(), reservationReference);
}

/**
 * Money backlog đợt 21 (A3): return an order's coupon max_uses slot
 * exactly once, claimed atomically on orders.coupon_slot_returned.
 * Every return path (unpaid cancel, expired hold, quota/stock/
 * licensing block, full refund, last open invoice cancelled after a
 * refund) goes through here, so reopen + refund-again or two racing
 * paths can never decrement used_count twice for one order.
 */
function claimCouponSlotReturn(
  db: ReturnType<typeof database>, orderId: string, couponCode: string | null | undefined,
): boolean {
  if (!couponCode) return false;
  const claimed = db.query(
    'UPDATE orders SET coupon_slot_returned = 1 WHERE id = ? AND coupon_code = ? AND COALESCE(coupon_slot_returned, 0) = 0',
  ).run(orderId, couponCode);
  if (claimed.changes !== 1) return false;
  db.query('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?').run(couponCode);
  return true;
}

/**
 * A3: after an invoice cancellation, if the coupon order has no
 * paid-unrefunded or open service/upgrade invoice left AND at least
 * one refunded invoice (the hunt62 refund condition, completed late
 * by this cancellation), the slot finally returns — once.
 */
function maybeReturnCouponSlotAfterCancel(db: ReturnType<typeof database>, orderId: string) {
  const order = db.query<{ coupon_code: string | null }, [string]>(
    'SELECT coupon_code FROM orders WHERE id = ?',
  ).get(orderId);
  if (!order?.coupon_code) return;
  const remaining = db.query<{ n: number }, [string]>(`
    SELECT COUNT(*) AS n FROM invoices
    WHERE order_id = ?
      AND COALESCE(invoice_type, 'service') IN ('service', 'upgrade')
      AND (status = 'unpaid' OR (status = 'paid' AND refunded_at IS NULL))
  `).get(orderId)?.n ?? 0;
  if (remaining > 0) return;
  const refunded = db.query<{ n: number }, [string]>(`
    SELECT COUNT(*) AS n FROM invoices
    WHERE order_id = ? AND status = 'paid' AND refunded_at IS NOT NULL
      AND COALESCE(invoice_type, 'service') IN ('service', 'upgrade')
  `).get(orderId)?.n ?? 0;
  if (refunded === 0) return;
  claimCouponSlotReturn(db, orderId, order.coupon_code);
}

/* Checkout reserves max_uses before payment; cancelling an unpaid first order gives the slot back. */
function releaseCouponReservation(db: ReturnType<typeof database>, orderId: string) {
  const order = db.query<{ coupon_code: string | null; status: string }, [string]>(
    'SELECT coupon_code, status FROM orders WHERE id = ?'
  ).get(orderId);
  if (!order || order.status !== 'pending_payment' || !order.coupon_code) return;
  claimCouponSlotReturn(db, orderId, order.coupon_code);
}

export interface ReleasedCouponHold {
  invoiceId: string;
  orderId: string;
  accountId: number;
  number: string;
  productId: string;
}

/**
 * Hunt62: a coupon order holds its slot for 2 hours (invoice due_at).
 * The billing sweep releases it eventually, but until it runs the
 * expired hold still blocks the promo/max_uses — longer than the
 * published 2 hours if the sweep is delayed or down. Release expired
 * holds for this code lazily at checkout/preview, exactly like the
 * sweep would (no service, no pending payment report). Safe inside a
 * caller transaction or standalone: the conditional order update is
 * the claim, so the slot is returned exactly once. Callers notify via
 * notifyReleasedCouponHolds after any surrounding transaction commits.
 */
export function releaseExpiredCouponHolds(
  normalizedCode: string,
  now = Date.now(),
): ReleasedCouponHold[] {
  if (!normalizedCode) return [];
  const db = database();
  const released: ReleasedCouponHold[] = [];
  const releaseBatch = (): number => {
    const stale = db.query<{ invoice_id: string; order_id: string; account_id: number; number: string; product_id: string }, [string, number]>(`
      SELECT i.id AS invoice_id, i.order_id, i.account_id, i.number, o.product_id
      FROM invoices i JOIN orders o ON o.id = i.order_id
      WHERE o.coupon_code = ? AND o.status = 'pending_payment'
        AND i.status = 'unpaid' AND i.due_at < ?
        AND NOT EXISTS (SELECT 1 FROM services s WHERE s.order_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.status = 'pending')
      ORDER BY i.due_at LIMIT 50
    `).all(normalizedCode, now);
    for (const row of stale) {
      const claimed = db.query(
        "UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'pending_payment'",
      ).run(row.order_id);
      if (claimed.changes !== 1) continue;
      claimCouponSlotReturn(db, row.order_id, normalizedCode);
      db.query("UPDATE invoices SET status = 'cancelled' WHERE order_id = ? AND status = 'unpaid'")
        .run(row.order_id);
      restoreWaitlistAfterOrderCancel(row.account_id, row.product_id);
      released.push({
        invoiceId: row.invoice_id, orderId: row.order_id,
        accountId: row.account_id, number: row.number, productId: row.product_id,
      });
    }
    return stale.length;
  };
  // Money bughunt: claim + slot return + invoice cancel must be one
  // atomic unit (a crash between the loose statements skewed
  // used_count), and a backlog over one batch must not keep blocking
  // max_uses. Inside a caller transaction the caller's atomicity
  // already covers us; standalone we take our own immediate txn.
  const runAll = () => {
    for (let batch = 0; batch < 100; batch++) {
      if (releaseBatch() < 50) break;
    }
  };
  if ((db as unknown as { inTransaction?: boolean }).inTransaction) runAll();
  else db.transaction(runAll).immediate();
  return released;
}

/** Expiry mail + stranded-partial sweep for lazily released holds,
 *  mirroring cancelStaleInvoicesChunk. Call outside transactions. */
export function notifyReleasedCouponHolds(released: ReleasedCouponHold[]) {
  if (released.length === 0) return;
  const db = database();
  const hasLedger = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'gateway_payment_ledger'",
  ).get();
  for (const invoice of released) {
    const partialPaidAmount = hasLedger ? db.query<{ total: number }, [string]>(
      "SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM gateway_payment_ledger WHERE invoice_id = ? AND disposition = 'partial'",
    ).get(invoice.invoiceId)?.total ?? 0 : 0;
    if (partialPaidAmount > 0) {
      enqueueCustomerEmailBilingual(invoice.accountId,
        `Hóa đơn ${invoice.number} đã quá hạn — ${new Intl.NumberFormat('vi-VN').format(partialPaidAmount)} ₫ đã nhận sẽ cộng vào ví`,
        `Invoice ${invoice.number} has expired — ${new Intl.NumberFormat('en-US').format(partialPaidAmount)} VND received will be credited to your wallet`,
        `Hóa đơn ${invoice.number} đã bị hủy vì quá hạn giữ mã giảm giá (2 giờ). Khoản ${new Intl.NumberFormat('vi-VN').format(partialPaidAmount)} ₫ Micahost đã nhận cho hóa đơn này sẽ được cộng vào ví của bạn để dùng cho lần thanh toán sau. Mở cửa hàng trong tài khoản nếu bạn vẫn muốn đặt gói dịch vụ.`,
        `Invoice ${invoice.number} was cancelled because the 2-hour coupon hold expired. The ${new Intl.NumberFormat('en-US').format(partialPaidAmount)} VND Micahost already received for it will be credited to your wallet for your next payment. Open the store in your account if you still want to order a plan.`,
        '/customer/order/');
    } else {
      enqueueCustomerEmailBilingual(invoice.accountId,
        `Hóa đơn ${invoice.number} đã quá hạn`,
        `Invoice ${invoice.number} has expired`,
        `Hóa đơn ${invoice.number} đã bị hủy vì quá hạn giữ mã giảm giá (2 giờ) và không có giao dịch đang đối soát. Mở cửa hàng trong tài khoản nếu bạn vẫn muốn đặt gói dịch vụ.`,
        `Invoice ${invoice.number} was cancelled because the 2-hour coupon hold expired with no payment being reconciled. Open the store in your account if you still want to order a plan.`,
        '/customer/order/');
    }
  }
  sweepStrandedPartialPayments();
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
    const ord = db.query<{ account_id: number; product_id: string }, [string]>(
      'SELECT account_id, product_id FROM orders WHERE id = ?').get(invoice.order_id);
    if (ord) restoreWaitlistAfterOrderCancel(ord.account_id, ord.product_id);
  });
  run.immediate();
  // Bughunt34: a partial already received for this invoice goes to the
  // wallet now (with the sweep's email), not at the next billing tick.
  sweepStrandedPartialPayments();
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
    // Bughunt35: like customer cancel — a pending payment report must be
    // reviewed first, else the cancelled invoice sits in the approve
    // queue where approve can only error.
    if (db.query<{ id: string }, [string]>(
      "SELECT p.id FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE i.order_id = ? AND p.status = 'pending'",
    ).get(orderId)) throw new Error('payment pending');
    releaseCouponReservation(db, orderId);
    db.query("UPDATE invoices SET status = 'cancelled' WHERE order_id = ? AND status = 'unpaid'").run(orderId);
    db.query("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'pending_payment'").run(orderId);
    const ord = db.query<{ account_id: number; product_id: string }, [string]>(
      'SELECT account_id, product_id FROM orders WHERE id = ?').get(orderId);
    if (ord) restoreWaitlistAfterOrderCancel(ord.account_id, ord.product_id);
    return { orderId, productName: order.product_name };
  });
  const outcome = run.immediate();
  sweepStrandedPartialPayments();
  return outcome;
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

/** Round6: true when another non-terminated service now owns this
 *  row's container/VM mapping (reuse after termination). Core power
 *  and container deletion must never act on a reused mapping. */
function coreMappingOwnedByLiveService(
  db: ReturnType<typeof database>,
  serviceId: string,
  svc: {
    docker_container_id: string | null; infra_node_id: string | null;
    proxmox_node: string | null; proxmox_vmid: number | null;
  },
): boolean {
  if (svc.docker_container_id) {
    const clash = svc.infra_node_id
      ? db.query<{ id: string }, [string, string, string]>(
        "SELECT id FROM services WHERE infra_node_id = ? AND docker_container_id = ? AND id <> ? AND status <> 'terminated' LIMIT 1",
      ).get(svc.infra_node_id, svc.docker_container_id, serviceId)
      : db.query<{ id: string }, [string, string]>(
        "SELECT id FROM services WHERE docker_container_id = ? AND id <> ? AND status <> 'terminated' LIMIT 1",
      ).get(svc.docker_container_id, serviceId);
    if (clash) return true;
  }
  if (svc.proxmox_node && svc.proxmox_vmid) {
    const clash = db.query<{ id: string }, [string, number, string]>(
      "SELECT id FROM services WHERE proxmox_node = ? AND proxmox_vmid = ? AND id <> ? AND status <> 'terminated' LIMIT 1",
    ).get(svc.proxmox_node, svc.proxmox_vmid, serviceId);
    if (clash) return true;
  }
  return false;
}

/**
 * Đồng bộ trạng thái nguồn ở core thật (Docker / Proxmox) theo trạng thái
 * dịch vụ trong DB. Idempotent: kiểm tra trạng thái hiện tại trước khi gửi
 * lệnh nên gọi lặp (scheduler retry) là an toàn.
 * DirectAdmin chưa có API suspend export nên hosting web chưa dừng được ở core.
 * Service game cũ không gắn Docker/Proxmox core (core cũ đã gỡ) không crash:
 * ghi sự kiện để admin chuyển sang Docker core.
 */
export async function syncServiceCorePower(
  serviceId: string,
  mode: 'suspend' | 'restore',
): Promise<{ attempted: string[]; failures: string[] }> {
  const db = database();
  const svc = db.query<{
    status: string;
    panel_type: string;
    expires_at: number;
    docker_container_id: string | null;
    infra_node_id: string | null;
    proxmox_node: string | null;
    proxmox_vmid: number | null;
  }, [string]>(
    'SELECT status, panel_type, expires_at, docker_container_id, infra_node_id, proxmox_node, proxmox_vmid FROM services WHERE id = ?',
  ).get(serviceId);
  const attempted: string[] = [];
  const failures: string[] = [];
  if (!svc) return { attempted, failures };
  /* Chỉ tác động khi DB đã ở trạng thái đích: tránh dừng/mở nhầm nếu
     transaction gọi hàm này bị rollback hoặc trạng thái đã đổi tiếp. */
  if (mode === 'suspend' && !['suspended', 'terminated', 'failed'].includes(svc.status)) return { attempted, failures };
  if (mode === 'restore' && (svc.status !== 'active' || svc.expires_at <= Date.now())) return { attempted, failures };
  /* Round6: a terminated service keeps its core mapping on the row,
     and mapping-free checks ignore terminated rows — so the same
     container/VMID can legitimately be re-attached to a new tenant.
     The billing sweep retries core stops for terminated rows forever;
     without this guard it would shut down the NEW tenant's VM every
     tick. Never touch a core another live service now owns. */
  if (coreMappingOwnedByLiveService(db, serviceId, svc)) return { attempted, failures };

  const attempt = async (core: string, fn: () => Promise<void>) => {
    attempted.push(core);
    try {
      await fn();
    } catch (error) {
      failures.push(`${core}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  if (svc.panel_type === 'game' && !(svc.docker_container_id && svc.infra_node_id) && !(svc.proxmox_node && svc.proxmox_vmid)) {
    /* Core cũ không còn hỗ trợ: không có gì để đồng bộ, chỉ ghi sự kiện
       (chống spam khi scheduler retry: tối đa 1 sự kiện/24h). */
    attempted.push('legacy-core');
    const recent = db.query<{ id: number }, [string, number]>(
      "SELECT id FROM service_events WHERE service_id = ? AND note LIKE '%core cũ không còn được hỗ trợ%' AND created_at > ? LIMIT 1",
    ).get(serviceId, Date.now() - 24 * 3_600_000);
    if (!recent) {
      failures.push('legacy-core: dịch vụ game chưa gắn Docker core, core cũ không còn được hỗ trợ; cần chuyển sang Docker core (Mica Agent)');
    }
  }
  // Bughunt21: queued dispatch can run minutes after enqueue; re-check
  // DB state immediately before the power action so a renewal/restore
  // landing during inspect wins over a stale queued suspend (and vv).
  const modeStillValid = () => {
    const current = db.query<{ status: string; expires_at: number }, [string]>(
      'SELECT status, expires_at FROM services WHERE id = ?').get(serviceId);
    if (!current) return false;
    return mode === 'suspend'
      ? ['suspended', 'terminated', 'failed'].includes(current.status)
      : current.status === 'active' && current.expires_at > Date.now();
  };
  if (svc.docker_container_id && svc.infra_node_id) {
    const node = getInfraNodeWithToken(svc.infra_node_id);
    await attempt(node?.driver === 'mica-agent' ? 'mica-agent' : 'docker', async () => {
      if (!node) throw new Error('infra node không tồn tại');
      const status = await inspectContainerCore(node, svc.docker_container_id!);
      if (!modeStillValid()) return;
      if (mode === 'suspend' && status.state === 'running') {
        await runContainerCorePower(node, svc.docker_container_id!, 'stop');
      } else if (mode === 'restore' && status.state !== 'running' && !isRestoreInProgress(serviceId)) {
        // M4: never auto-start into a backup restore in progress.
        await runContainerCorePower(node, svc.docker_container_id!, 'start');
      }
    });
  }
  if (svc.proxmox_node && svc.proxmox_vmid && proxmoxConfigured(svc.proxmox_node)) {
    await attempt('proxmox', async () => {
      const status = await getProxmoxVmStatus(svc.proxmox_node!, svc.proxmox_vmid!);
      if (!modeStillValid()) return;
      if (mode === 'suspend' && status.status === 'running') {
        await runProxmoxPowerAction(svc.proxmox_node!, svc.proxmox_vmid!, 'shutdown');
      } else if (mode === 'restore' && status.status !== 'running') {
        await runProxmoxPowerAction(svc.proxmox_node!, svc.proxmox_vmid!, 'start');
      }
    });
  }

  if (failures.length) {
    log.warn('provisioning.core_failed', { mode, serviceId, failures: failures.join('; ') });
    try {
      recordServiceEvent(
        db, serviceId, null, 'status', svc.status, svc.status,
        `Chưa đồng bộ được trạng thái máy chủ (${mode === 'suspend' ? 'tạm ngưng' : 'khôi phục'}): ${failures.join('; ').slice(0, 300)}`,
        Date.now(),
      );
    } catch {}
  }
  return { attempted, failures };
}

function scheduleCorePowerSync(serviceId: string, mode: 'suspend' | 'restore') {
  /* Chạy sau khi transaction hiện tại commit; helper tự kiểm tra lại trạng thái DB. */
  setTimeout(() => { void syncServiceCorePower(serviceId, mode); }, 0);
}

/**
 * Bounded queue for sweep core-power syncs (perf 2026-12-27). The
 * expiry sweep retries stop-sync for every suspended service; firing
 * them all with `void syncServiceCorePower(...)` runs each legacy-core
 * branch synchronously (service_events insert = autocommit fsync), so
 * a backlog blocks the event loop and barges the SQLite write lock
 * for tens of seconds. Same smoothing as the customer-email queue:
 * bounded concurrency, macrotask gap after each item, dedupe of
 * identical queued work. syncServiceCorePower stays idempotent and
 * re-checks DB state, so delayed dispatch changes no semantics.
 */
const CORE_SYNC_CONCURRENCY = 2;
const CORE_SYNC_GAP_MS = 15;
const coreSyncQueue: { serviceId: string; mode: 'suspend' | 'restore' }[] = [];
const coreSyncQueuedKeys = new Set<string>();
let coreSyncActive = 0;
let coreSyncDrainWaiters: (() => void)[] = [];

function pumpCoreSyncQueue() {
  while (coreSyncActive < CORE_SYNC_CONCURRENCY && coreSyncQueue.length) {
    const item = coreSyncQueue.shift()!;
    coreSyncActive++;
    void (async () => {
      try {
        await syncServiceCorePower(item.serviceId, item.mode);
      } catch { /* syncServiceCorePower records failures itself */ }
      await new Promise((resolve) => setTimeout(resolve, CORE_SYNC_GAP_MS));
      coreSyncQueuedKeys.delete(`${item.mode}:${item.serviceId}`);
      coreSyncActive--;
      pumpCoreSyncQueue();
      if (!coreSyncQueue.length && coreSyncActive === 0) {
        const waiters = coreSyncDrainWaiters;
        coreSyncDrainWaiters = [];
        for (const resolve of waiters) resolve();
      }
    })();
  }
}

export function enqueueCorePowerSync(serviceId: string, mode: 'suspend' | 'restore'): void {
  const key = `${mode}:${serviceId}`;
  if (coreSyncQueuedKeys.has(key)) return;
  coreSyncQueuedKeys.add(key);
  coreSyncQueue.push({ serviceId, mode });
  pumpCoreSyncQueue();
}

/** Resolves when queued core-power syncs have drained (tests/shutdown). */
export function corePowerSyncQueueDrained(): Promise<void> {
  if (!coreSyncQueue.length && coreSyncActive === 0) return Promise.resolve();
  return new Promise((resolve) => coreSyncDrainWaiters.push(resolve));
}

/**
 * Billing sweep chunking (perf 2026-12-27): every sweep phase commits
 * in bounded chunks instead of one backlog-sized transaction, and the
 * scheduler's async sweep yields to the event loop (and releases the
 * SQLite write lock) between chunks. A post-outage backlog therefore
 * drains over seconds without starving the web process past its 5s
 * busy_timeout. Money semantics are unchanged: each row's transition
 * is the same CAS/idempotent update as before, chunk boundaries only
 * split commit points, and a crash mid-sweep leaves the remaining
 * rows for the next run exactly like a crash mid-transaction did
 * (already-committed chunks are not re-processed because every phase
 * selects on the pre-transition status).
 */
export const BILLING_SWEEP_CHUNK = 100;
const sweepYield = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Áp cấu hình gói (CPU/RAM/disk trong DB) xuống core thật sau nâng cấp.
 * Proxmox: update resources. Docker/Mica Agent: update API áp CPU/RAM
 * ngay cho container đang chạy; quota đĩa (StorageOpt) chỉ đặt được lúc
 * tạo container nên nếu lệch với gói mới sẽ báo pendingManual để admin
 * tạo lại container thay vì âm thầm giữ giới hạn cũ. Service game không
 * gắn core nào (core cũ đã gỡ) ghi sự kiện để admin chuyển core.
 */
export async function applyServiceCoreResources(
  serviceId: string,
): Promise<{ applied: string[]; pendingManual: string[]; failures: string[] }> {
  const db = database();
  const svc = db.query<{
    status: string;
    panel_type: string;
    cpu: string;
    ram: string;
    disk: string;
    docker_container_id: string | null;
    infra_node_id: string | null;
    proxmox_node: string | null;
    proxmox_vmid: number | null;
  }, [string]>(
    'SELECT status, panel_type, cpu, ram, disk, docker_container_id, infra_node_id, proxmox_node, proxmox_vmid FROM services WHERE id = ?',
  ).get(serviceId);
  const applied: string[] = [];
  const pendingManual: string[] = [];
  const failures: string[] = [];
  if (!svc || svc.status === 'terminated') return { applied, pendingManual, failures };

  if (svc.proxmox_node && svc.proxmox_vmid && proxmoxConfigured(svc.proxmox_node)) {
    try {
      const parsed = parseServiceSpecNumbers(svc.cpu, svc.ram, svc.disk);
      await updateProxmoxVmResources(svc.proxmox_node, svc.proxmox_vmid, {
        cores: parsed.cores,
        memoryMb: parsed.memoryMb,
        diskGb: parsed.diskGb,
      });
      applied.push('proxmox');
    } catch (error) {
      failures.push(`proxmox: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (svc.docker_container_id && svc.infra_node_id) {
    const node = getInfraNodeWithToken(svc.infra_node_id);
    const core = node?.driver === 'mica-agent' ? 'mica-agent' : 'docker';
    try {
      if (!node) throw new Error('infra node không tồn tại');
      const cores = parseSpecCores(svc.cpu);
      const memoryMb = parseSpecMb(svc.ram, 1024);
      const diskMb = parseSpecMb(svc.disk, 10240);
      const result = node.driver === 'mica-agent'
        ? await updateAgentResources(node, svc.docker_container_id, {
            cpu: Math.round(cores * 100),
            ramMb: memoryMb,
            diskMb,
          })
        : await updateDockerContainerLimits(node, svc.docker_container_id, {
            memoryMb,
            nanoCpus: Math.round(cores * 1_000_000_000),
            diskMb,
          });
      applied.push(core);
      if (result.diskPending) {
        pendingManual.push(`${core}-disk (quota đĩa chỉ đổi được khi tạo lại container)`);
      }
    } catch (error) {
      failures.push(`${core}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (svc.panel_type === 'game' && !(svc.docker_container_id && svc.infra_node_id) && !(svc.proxmox_node && svc.proxmox_vmid)) {
    pendingManual.push('legacy-core (chưa gắn Docker core, core cũ không còn được hỗ trợ)');
  }

  if (pendingManual.length || failures.length) {
    const detail = [
      pendingManual.length ? `cần admin áp dụng giới hạn tài nguyên thủ công ở core: ${pendingManual.join(', ')}` : '',
      failures.length ? `áp dụng thất bại: ${failures.join('; ')}` : '',
    ].filter(Boolean).join(' · ');
    log.warn('provisioning.upgrade_pending', { serviceId, detail });
    try {
      recordServiceEvent(db, serviceId, null, 'status', svc.status, svc.status,
        `Nâng cấp gói: cấu hình mới (${svc.cpu} · ${svc.ram} · ${svc.disk}) ${detail}`.slice(0, 400), Date.now());
    } catch {}
  }
  return { applied, pendingManual, failures };
}

/** H1/H2: gói tháng game (không pay-by-play, không buổi) có tính quota không. */
function isMonthlyGameOrder(
  db: ReturnType<typeof database>,
  order: { panel_type: string; product_id: string },
  serviceId?: string,
): boolean {
  if (order.panel_type !== 'game') return false;
  const cfgRow = db.query<{ provision_config: string | null }, [string]>(
    'SELECT provision_config FROM catalog_products WHERE id = ?',
  ).get(order.product_id);
  try {
    const cfg = JSON.parse(cfgRow?.provision_config ?? '{}') as { billingType?: string };
    if (cfg.billingType === 'pay_by_play') return false;
  } catch { /* config hỏng: vẫn tính quota (fail closed) */ }
  if (serviceId) {
    const hasSleep = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'service_sleep_settings'",
    ).get();
    if (hasSleep) {
      const sleep = db.query<{ billing_type: string }, [string]>(
        'SELECT billing_type FROM service_sleep_settings WHERE service_id = ?',
      ).get(serviceId);
      if (sleep?.billing_type === 'pay_by_play') return false;
    }
    const hasSessions = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rental_sessions'",
    ).get();
    if (hasSessions && db.query<{ id: string }, [string]>(
      'SELECT id FROM rental_sessions WHERE service_id = ?',
    ).get(serviceId)) return false;
  }
  return true;
}

/** M1 (bughunt13): services that must never take a monthly renewal/upgrade
 *  invoice — session rentals (sweep owns lifecycle) and pay-by-play
 *  (converted or product-flagged; play hours + disk fee only). */
export function nonMonthlyBillingReason(
  db: ReturnType<typeof database>,
  serviceId: string,
  productId: string,
): 'session' | 'pay_by_play' | null {
  const hasSessions = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rental_sessions'",
  ).get();
  if (hasSessions && db.query<{ id: string }, [string]>(
    'SELECT id FROM rental_sessions WHERE service_id = ?',
  ).get(serviceId)) return 'session';
  const hasSleep = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'service_sleep_settings'",
  ).get();
  if (hasSleep) {
    const sleep = db.query<{ billing_type: string }, [string]>(
      'SELECT billing_type FROM service_sleep_settings WHERE service_id = ?',
    ).get(serviceId);
    if (sleep?.billing_type === 'pay_by_play') return 'pay_by_play';
  }
  const cfgRow = db.query<{ provision_config: string | null }, [string]>(
    'SELECT provision_config FROM catalog_products WHERE id = ?',
  ).get(productId);
  try {
    const cfg = JSON.parse(cfgRow?.provision_config ?? '{}') as { billingType?: string };
    if (cfg.billingType === 'pay_by_play') return 'pay_by_play';
  } catch { /* malformed config: monthly (fail closed elsewhere) */ }
  return null;
}

/** Bughunt38: an upgrade only changes specs/price in place — it never
 *  reinstalls. The target must therefore be the same game/runtime as
 *  the current plan (egg for game, code egg for code, image/runtime
 *  for web); VPS plans are specs-only. Empty identity never matches a
 *  named one, so a legacy plan with no egg/image cannot silently
 *  become a different game. */
function upgradeIdentity(panelType: string, cfg: ProductProvisionConfig | null | undefined): string {
  if (!cfg) return '';
  // Bughunt48: egg alone is not identity — a bigger plan on the same
  // egg but another Minecraft version / software / loader / Terraria
  // mode would flip the addon+micasnap profile at payment while the
  // jar/world stay on the old version (upgrade never reinstalls).
  if (panelType === 'game') return cfg.eggId ? versionIdentity(cfg) : cfg.dockerImage || cfg.image ? `image:${cfg.dockerImage || cfg.image}` : '';
  if (panelType === 'code') return cfg.codeEggId ? `code:${cfg.codeEggId}` : '';
  if (panelType === 'web') return cfg.dockerImage || cfg.image || cfg.os ? `web:${cfg.dockerImage || cfg.image || cfg.os}` : '';
  return '';
}

function parseProvisionConfig(raw: string | null | undefined): ProductProvisionConfig | null {
  if (!raw) return null;
  try { return sanitizeProvisionConfig(JSON.parse(raw)); } catch { return null; }
}

/** Canonical expiry-sweep suspension note (bughunt40). Only this
 *  exact note is a non-payment suspension a renewal may restore;
 *  an admin/abuse note that merely mentions expiry must not match. */
export const EXPIRY_SUSPENSION_NOTE = 'Tự động tạm ngưng do quá hạn gia hạn';
export function isExpirySuspensionNote(note: string | null | undefined): boolean {
  return note === EXPIRY_SUSPENSION_NOTE;
}

/** Bughunt38: free code tier upgrades in place while active, or after
 *  expiry when the suspension is the expiry sweep's — never while
 *  admin/abuse-suspended (published terms: suspended at payment ->
 *  wallet credit), in-term or expired. */
function freeCodeUpgradeEligible(
  panelType: string, monthlyPrice: number, status: string,
  expiresAt: number, statusNote: string | null | undefined, now: number,
): boolean {
  if (panelType !== 'code' || monthlyPrice !== 0) return false;
  if (status === 'active') return true;
  return status === 'suspended' && expiresAt <= now
    && isExpirySuspensionNote(statusNote);
}

/** Bughunt38: prorate against the actual paid segment ending at the
 *  service expiry (a calendar month is 28-31 days, not 30), falling
 *  back to term*30 when no paid segment covers the expiry. Stacked
 *  renewals leave remainingDays >> segmentDays, so the ratio stays
 *  uncapped and charges the diff for every day left. */
function upgradeProration(
  db: ReturnType<typeof database>, orderId: string, expiresAt: number, fallbackTermMonths: number,
): { segmentDays: number; termMonths: number } {
  const segment = db.query<{ period_start: number; period_end: number; term_months: number | null }, [string, number]>(`
    SELECT period_start, period_end, term_months FROM invoices
    WHERE order_id = ? AND status = 'paid' AND refunded_at IS NULL
      AND COALESCE(invoice_type, 'service') = 'service' AND period_end >= ?
    ORDER BY period_end DESC LIMIT 1
  `).get(orderId, expiresAt - 86_400_000);
  if (segment && segment.period_end > segment.period_start) {
    return {
      segmentDays: Math.max(1, Math.ceil((segment.period_end - segment.period_start) / 86_400_000)),
      termMonths: Math.max(1, segment.term_months ?? fallbackTermMonths),
    };
  }
  const termMonths = Math.max(1, fallbackTermMonths);
  return { segmentDays: termMonths * 30, termMonths };
}

export function applyInvoicePaidTransition(
  db: ReturnType<typeof database>,
  input: {
    invoiceId: string; orderId: string; actorId: number | null; now: number;
    sourceLabel?: string;
    /** 'vietqr' = SePay/chuyển khoản ngân hàng (được tặng bonus nạp ví). */
    paymentChannel?: 'vietqr' | 'other';
  },
) {
  const { invoiceId, orderId, actorId, now, sourceLabel = 'Đã xác nhận thanh toán; dịch vụ chờ cấp phát' } = input;
  // Money bughunt: CAS on the unpaid state so a second direct call
  // (new route/retry forgetting its own guard) cannot credit the
  // wallet / extend the term / refund an upgrade twice.
  const claimed = db.query(
    "UPDATE invoices SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'unpaid'",
  ).run(now, invoiceId);
  if (claimed.changes !== 1) throw new Error('invoice already settled');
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
    upgrade_target_monthly_price: number | null;
    upgrade_from_product_id: string | null;
    upgrade_from_monthly_price: number | null;
    upgrade_target_product_name: string | null;
    upgrade_target_cpu: string | null;
    upgrade_target_ram: string | null;
    upgrade_target_disk: string | null;
    upgrade_target_ptero_databases: number | null;
    upgrade_target_ptero_allocations: number | null;
    upgrade_target_ptero_backups: number | null;
    topup_bonus_vnd: number | null;
  }, [string]>(
    `SELECT number, amount, period_start, period_end, invoice_type, term_months,
       upgrade_target_product_id, upgrade_target_monthly_price,
       upgrade_from_product_id, upgrade_from_monthly_price,
       upgrade_target_product_name, upgrade_target_cpu, upgrade_target_ram,
       upgrade_target_disk, upgrade_target_ptero_databases,
       upgrade_target_ptero_allocations, upgrade_target_ptero_backups,
       topup_bonus_vnd FROM invoices WHERE id = ?`
  ).get(invoiceId);
  if (!invoiceMeta || invoiceMeta.period_end <= invoiceMeta.period_start) throw new Error('invalid billing period');

  /* Hoá đơn phần chia khách mời / gia hạn buổi chơi: tiền không vào ví ai,
     session-rental sync ghi nhận thẳng vào buổi. Chỉ chốt hoá đơn/order. */
  if (invoiceMeta.invoice_type === 'session_share') {
    db.query("UPDATE orders SET status = 'active' WHERE id = ? AND status = 'pending_payment'").run(orderId);
    return { serviceId: undefined as string | undefined, isRenewal: false, isUpgrade: false, isTopup: false, isSessionShare: true, creditedAmount: 0 };
  }

  if (invoiceMeta.invoice_type === 'topup' || order.product_id === walletTopupProductId || order.panel_type === 'wallet') {
    db.query("UPDATE orders SET status = 'active' WHERE id = ? AND status = 'pending_payment'").run(orderId);
    const currentBal = db.query<{ balance: number }, [number]>(
      'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?'
    ).get(order.account_id)?.balance ?? 0;
    /* Bonus nạp VietQR (+2% từ 100k mặc định, pricing mục 5): chỉ hoá đơn
       nạp ví thật qua kênh ngân hàng — không áp phần chia buổi chơi
       (invoice topup của session), crypto/PayPal hay thẻ cào sau này. */
    const isWalletTopup = order.product_id === walletTopupProductId || order.panel_type === 'wallet';
    // L4: QR phần chia buổi chơi (member) không được bonus nạp ví, và
    // bonus chốt tại lúc tạo hoá đơn (topup_bonus_vnd) không đổi theo
    // cấu hình tại thời điểm thanh toán. Hoá đơn cũ (NULL) tính như trước
    // nhưng vẫn loại phần chia buổi.
    const hasMembers = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rental_session_members'",
    ).get();
    const isSessionShareTopup = Boolean(hasMembers && db.query<{ id: string }, [string]>(
      'SELECT id FROM rental_session_members WHERE invoice_id = ?',
    ).get(invoiceId));
    const bonus = !isWalletTopup || isSessionShareTopup || input.paymentChannel !== 'vietqr'
      ? 0
      : invoiceMeta.topup_bonus_vnd !== null && invoiceMeta.topup_bonus_vnd !== undefined
        ? Math.max(0, Math.trunc(invoiceMeta.topup_bonus_vnd))
        : topupBonusVnd(invoiceMeta.amount, 'vietqr');
    let nextBalance = currentBal + invoiceMeta.amount;
    db.query('UPDATE accounts SET balance = ? WHERE id = ?').run(nextBalance + bonus, order.account_id);
    db.query(`INSERT INTO wallet_transactions
      (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
      VALUES (?, ?, 'topup', ?, ?, 'invoice', ?, ?, ?)`)
      .run(randomUUID(), order.account_id, invoiceMeta.amount, nextBalance, invoiceId, `Nạp ví qua hóa đơn ${invoiceMeta.number}`, now);
    if (bonus > 0) {
      nextBalance += bonus;
      const cfg = getPricingConfig();
      db.query(`INSERT INTO wallet_transactions
        (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
        VALUES (?, ?, 'topup', ?, ?, 'invoice', ?, ?, ?)`)
        .run(randomUUID(), order.account_id, bonus, nextBalance, invoiceId,
          `Tặng thêm ${cfg.topupBonusBps / 100}% nạp ví VietQR từ ${new Intl.NumberFormat('vi-VN').format(cfg.topupBonusMinVnd)} ₫ (hóa đơn ${invoiceMeta.number})`, now);
    }
    return { serviceId: undefined as string | undefined, isRenewal: false, isUpgrade: false, isTopup: true, isSessionShare: false, creditedAmount: invoiceMeta.amount + bonus, bonusAmount: bonus };
  }

  db.query("UPDATE orders SET status = 'paid' WHERE id = ? AND status = 'pending_payment'").run(orderId);
  const existing = db.query<{ id: string; product_name: string; status: string; status_note: string | null; expires_at: number; cpu: string; ram: string; disk: string }, [string]>(
    'SELECT id, product_name, status, status_note, expires_at, cpu, ram, disk FROM services WHERE order_id = ?'
  ).get(order.id);
  // H1: tiền về nhưng quota tháng đầy -> cộng ví toàn bộ + vào waitlist,
  // không cấp/gia hạn/nâng cấp vượt quota node.
  // M1 (bughunt11): wallet-credit terminal paths stamp refunded_at so an
  // admin refund can never credit the same invoice a second time.
  const stampWalletCredited = (note: string) => {
    db.query('UPDATE invoices SET refunded_at = ?, refund_note = ? WHERE id = ? AND refunded_at IS NULL')
      .run(now, note.slice(0, 200), invoiceId);
  };
  const quotaBlocked = (ramGb: number, productId: string, productName: string, releaseCoupon = false) => {
    // L3 (bughunt13): a quota-blocked INITIAL order never consumed the
    // coupon — give the max_uses slot back (order is cancelled, so the
    // once-per-account promo guard also frees up).
    if (releaseCoupon) claimCouponSlotReturn(db, order.id, order.coupon_code);
    stampWalletCredited('Đã cộng ví do quota gói tháng đầy khi thanh toán (waitlist)');
    creditWalletAmount(
      db, order.account_id, invoiceMeta.amount,
      `Cộng ví hóa đơn ${invoiceMeta.number} (quota gói tháng đã đầy khi thanh toán; đã đưa vào danh sách chờ)`,
      invoiceId, now,
    );
    enqueueWaitlistForQuotaBlock({
      accountId: order.account_id, productId, productName, ramGb, now,
    });
    fulfillInterestForOrder(order.account_id, productId);
    return {
      serviceId: existing?.id, isRenewal: false, isUpgrade: false, isTopup: false,
      isSessionShare: false, creditedAmount: invoiceMeta.amount, quotaBlocked: true,
    };
  };
  // Bughunt45: money arriving for a place that is no longer free —
  // an expired service renewing after its place was resold, or a
  // first-service order that never reserved stock (admin-issued
  // unpaid invoice, stock lowered since checkout) — credits the
  // wallet exactly once instead of overselling the location.
  const stockBlocked = (releaseCoupon = false) => {
    if (releaseCoupon) claimCouponSlotReturn(db, order.id, order.coupon_code);
    stampWalletCredited(`Đã cộng ví: khu vực ${order.location} đã hết chỗ khi thanh toán`);
    creditWalletAmount(
      db, order.account_id, invoiceMeta.amount,
      `Cộng ví hóa đơn ${invoiceMeta.number} (khu vực ${order.location} đã hết chỗ; chọn khu vực khác hoặc thử lại khi có chỗ trống)`,
      invoiceId, now,
    );
    return {
      serviceId: existing?.id, isRenewal: false, isUpgrade: false, isTopup: false,
      isSessionShare: false, creditedAmount: invoiceMeta.amount, quotaBlocked: true,
    };
  };
  // M1 (bughunt13): a renewal/upgrade invoice that somehow exists for a
  // pay-by-play or session service (created before the creators were
  // guarded, or raced a conversion) must not extend/upgrade it — credit
  // the wallet instead, exactly once via the refunded_at stamp.
  if (existing) {
    const nonMonthly = nonMonthlyBillingReason(db, existing.id, order.product_id);
    if (nonMonthly) {
      stampWalletCredited(nonMonthly === 'session'
        ? 'Đã cộng ví: dịch vụ buổi chơi không gia hạn theo tháng'
        : 'Đã cộng ví: gói trả theo giờ chơi không có phí tháng');
      creditWalletAmount(
        db, order.account_id, invoiceMeta.amount,
        nonMonthly === 'session'
          ? `Cộng ví hóa đơn ${invoiceMeta.number} (dịch vụ buổi chơi gia hạn qua trang buổi chơi, không qua hóa đơn tháng)`
          : `Cộng ví hóa đơn ${invoiceMeta.number} (gói trả theo giờ chơi không có phí tháng; số dư dùng cho giờ chơi)`,
        invoiceId, now,
      );
      recordServiceEvent(
        db, existing.id, actorId, 'status', existing.status, existing.status,
        `Hóa đơn ${invoiceMeta.number} đã được cộng vào ví vì dịch vụ ${nonMonthly === 'session' ? 'buổi chơi' : 'trả theo giờ chơi'} không thanh toán theo tháng`,
        now,
      );
      return { serviceId: existing.id, isRenewal: false, isUpgrade: false, isTopup: false, isSessionShare: false, creditedAmount: invoiceMeta.amount };
    }
  }
  // Bughunt24: payment-time licensing recheck. An invoice issued before
  // a game was held (or for a legacy enabled plan) must not create,
  // extend or upgrade a service when the money arrives — credit the
  // wallet exactly once instead, like the quota/non-monthly paths.
  // The already-paid term is untouched; only new money is refused.
  {
    const productEggId = (productId: string) => {
      const row = db.query<{ panel_type: string; provision_config: string | null }, [string]>(
        'SELECT panel_type, provision_config FROM catalog_products WHERE id = ?',
      ).get(productId);
      return row?.panel_type === 'game'
        ? eggIdFromProvisionConfig(row.provision_config)
        : null;
    };
    const orderEggId = order.panel_type === 'game' ? productEggId(order.product_id) : null;
    const targetEggId = invoiceMeta.invoice_type === 'upgrade'
      && invoiceMeta.upgrade_target_product_id
      ? productEggId(invoiceMeta.upgrade_target_product_id)
      : null;
    const heldEggId = [orderEggId, targetEggId]
      .find((eggId) => eggId !== null && !gspPolicyForEggId(eggId).sellable);
    if (heldEggId !== undefined) {
      stampWalletCredited('Đã cộng ví: game đang chặn giấy phép bán hosting');
      creditWalletAmount(
        db, order.account_id, invoiceMeta.amount,
        `Cộng ví hóa đơn ${invoiceMeta.number} (game chưa mở bán vì đang chờ xác nhận quyền bán từ nhà phát hành; Micahost không thu tiền gói này)`,
        invoiceId, now,
      );
      if (!existing) {
        // Hunt62: like quota/stock blocks, a licensing-blocked initial
        // order never consumed the coupon — return the max_uses slot.
        claimCouponSlotReturn(db, order.id, order.coupon_code);
        db.query("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'paid'")
          .run(order.id);
      } else {
        recordServiceEvent(
          db, existing.id, actorId, 'status', existing.status, existing.status,
          `Hóa đơn ${invoiceMeta.number} đã được cộng vào ví vì game đang chặn giấy phép bán hosting — dịch vụ giữ nguyên hạn đã trả, không gia hạn/nâng cấp thêm`,
          now,
        );
      }
      return {
        serviceId: existing?.id, isRenewal: false, isUpgrade: false, isTopup: false,
        isSessionShare: false, creditedAmount: invoiceMeta.amount,
      };
    }
  }
  if (existing && invoiceMeta.invoice_type === 'upgrade' && invoiceMeta.upgrade_target_product_id) {
    // Bughunt38: every payment-time upgrade refusal credits the wallet
    // exactly once (published terms) — including terminated, which
    // used to throw and strand gateway money in reconciliation.
    const creditUpgradeRefused = (stamp: string, walletNote: string, eventNote: string) => {
      stampWalletCredited(stamp);
      creditWalletAmount(db, order.account_id, invoiceMeta.amount, walletNote, invoiceId, now);
      recordServiceEvent(
        db, existing.id, actorId, 'status', existing.status, existing.status,
        eventNote, now,
      );
      return { serviceId: existing.id, isRenewal: false, isUpgrade: false, isTopup: false, isSessionShare: false, creditedAmount: invoiceMeta.amount };
    };
    // M7 (bughunt13) + bughunt38: expired FREE code tier upgrades in
    // place (workspace kept) only when active or expiry-suspended;
    // admin/abuse suspension credits the wallet like any suspension.
    const freeCodeUpgrade = freeCodeUpgradeEligible(
      order.panel_type, order.monthly_price, existing.status,
      existing.expires_at, existing.status_note, now,
    );
    if (!freeCodeUpgrade && (existing.status !== 'active' || existing.expires_at <= now)) {
      return creditUpgradeRefused(
        'Đã cộng ví: dịch vụ hết hạn/tạm ngưng trước khi thanh toán nâng cấp',
        `Cộng ví hóa đơn nâng cấp ${invoiceMeta.number} (dịch vụ đã hết hạn/tạm ngưng trước khi thanh toán)`,
        `Hóa đơn nâng cấp ${invoiceMeta.number} đã được cộng vào ví vì dịch vụ không còn hoạt động/còn hạn khi thanh toán`,
      );
    }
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
      enabled: number;
      locations: string;
      panel_type: string;
      provision_config: string | null;
      setup_fee: number | null;
      is_preorder: number | null;
      location_stock: string | null;
    }, [string]>(
      `SELECT id, name, cpu, ram, disk, monthly_price, ptero_databases,
         ptero_allocations, ptero_backups, enabled, locations, panel_type,
         provision_config, setup_fee, is_preorder, location_stock
       FROM catalog_products WHERE id = ?`
    ).get(invoiceMeta.upgrade_target_product_id);
    if (!targetPlan || !targetPlan.monthly_price) throw new Error('target product missing');
    // L14 (bughunt11) + bughunt38: a stale upgrade invoice must not
    // upgrade into a plan unpublished / moved / turned into another
    // game, pay-by-play, preorder, setup-fee or stock-full plan since
    // issuance; credit the wallet instead (exactly-once stamp).
    let targetLocations: string[] = [];
    try { const parsed = JSON.parse(targetPlan.locations); if (Array.isArray(parsed)) targetLocations = parsed.filter((v) => typeof v === 'string'); } catch { targetLocations = []; }
    const currentCfgRow = db.query<{ provision_config: string | null }, [string]>(
      'SELECT provision_config FROM catalog_products WHERE id = ?',
    ).get(order.product_id);
    const targetCfg = parseProvisionConfig(targetPlan.provision_config);
    const stockFull = locationStockFull(db, targetPlan.id, order.location, now, order.id);
    if (targetPlan.enabled !== 1 || !targetLocations.includes(order.location)
      || targetPlan.panel_type !== order.panel_type
      || targetCfg?.billingType === 'pay_by_play'
      || upgradeIdentity(order.panel_type, targetCfg)
        !== upgradeIdentity(order.panel_type, parseProvisionConfig(currentCfgRow?.provision_config))
      || targetPlan.is_preorder === 1
      || Math.max(0, targetPlan.setup_fee ?? 0) > Math.max(0, order.setup_fee ?? 0)
      || stockFull) {
      return creditUpgradeRefused(
        'Đã cộng ví: gói đích nâng cấp không còn khả dụng như khi tạo hóa đơn',
        `Cộng ví hóa đơn nâng cấp ${invoiceMeta.number} (gói đích không còn mở bán/không còn cùng game/runtime tại khu vực dịch vụ)`,
        `Hóa đơn nâng cấp ${invoiceMeta.number} đã được cộng vào ví vì gói ${targetPlan.name} không còn khả dụng để nâng cấp tại ${order.location}`,
      );
    }
    // Bughunt38: the invoice was priced from a snapshot plan/expiry.
    // If the service changed plan (another upgrade landed) or renewed
    // for longer since issuance, applying it would downgrade or sell
    // the extra term at the old few-days price — credit and let the
    // customer recreate at the published prorated amount.
    const targetMonthly = invoiceMeta.upgrade_target_monthly_price ?? targetPlan.monthly_price;
    const fromMonthly = invoiceMeta.upgrade_from_monthly_price ?? order.monthly_price;
    const staleFrom = (invoiceMeta.upgrade_from_product_id !== null
        && invoiceMeta.upgrade_from_product_id !== order.product_id)
      || (invoiceMeta.upgrade_from_monthly_price !== null
        && invoiceMeta.upgrade_from_monthly_price !== order.monthly_price)
      || targetMonthly <= order.monthly_price;
    const freeExpired = freeCodeUpgrade && existing.expires_at <= now;
    let staleAmount = false;
    if (!freeExpired && existing.expires_at > now) {
      const { segmentDays, termMonths } = upgradeProration(
        db, order.id, existing.expires_at,
        Math.max(1, invoiceMeta.term_months ?? order.term_months));
      const remainingDays = Math.max(1, Math.ceil((existing.expires_at - now) / 86_400_000));
      const discountedDiff = calculateTermCharge(targetMonthly, termMonths).finalSubtotal
        - calculateTermCharge(fromMonthly, termMonths).finalSubtotal;
      const fullDiff = (targetMonthly - fromMonthly) * termMonths;
      const expected = Math.max(1_000, Math.round(
        (Math.min(fullDiff, Math.max(0, discountedDiff))
          * (remainingDays / segmentDays)) / 1_000) * 1_000);
      staleAmount = invoiceMeta.amount < expected - 1_000;
    }
    if (staleFrom || staleAmount) {
      return creditUpgradeRefused(
        'Đã cộng ví: dịch vụ đã gia hạn/đổi gói trước khi thanh toán nâng cấp',
        `Cộng ví hóa đơn nâng cấp ${invoiceMeta.number} (dịch vụ đã gia hạn thêm hoặc đổi gói trước khi thanh toán; tạo hóa đơn nâng cấp mới theo số ngày còn lại)`,
        `Hóa đơn nâng cấp ${invoiceMeta.number} đã được cộng vào ví vì dịch vụ đã gia hạn thêm hoặc đổi gói trước khi thanh toán`,
      );
    }
    // Bughunt38: deliver the specs snapshot sold on the invoice, not
    // whatever the catalog row says at payment time.
    const delivered = {
      name: invoiceMeta.upgrade_target_product_name ?? targetPlan.name,
      cpu: invoiceMeta.upgrade_target_cpu ?? targetPlan.cpu,
      ram: invoiceMeta.upgrade_target_ram ?? targetPlan.ram,
      disk: invoiceMeta.upgrade_target_disk ?? targetPlan.disk,
      pteroDatabases: invoiceMeta.upgrade_target_ptero_databases ?? targetPlan.ptero_databases,
      pteroAllocations: invoiceMeta.upgrade_target_ptero_allocations ?? targetPlan.ptero_allocations,
      pteroBackups: invoiceMeta.upgrade_target_ptero_backups ?? targetPlan.ptero_backups,
    };
    // Round6: a stale/legacy upgrade invoice whose delivered specs
    // shrink CPU/RAM/disk below the running service is a downgrade,
    // not an upgrade — credit the wallet instead of shrinking limits.
    if (parseSpecMb(delivered.ram, 0) < parseSpecMb(existing.ram, 0)
      || parseSpecCores(delivered.cpu) < parseSpecCores(existing.cpu)
      || parseSpecMb(delivered.disk, 0) < parseSpecMb(existing.disk, 0)) {
      return creditUpgradeRefused(
        'Đã cộng ví: gói đích nâng cấp có cấu hình thấp hơn dịch vụ hiện tại',
        `Cộng ví hóa đơn nâng cấp ${invoiceMeta.number} (gói đích có CPU/RAM/đĩa thấp hơn cấu hình đang chạy nên không áp dụng như nâng cấp)`,
        `Hóa đơn nâng cấp ${invoiceMeta.number} đã được cộng vào ví vì gói ${delivered.name} có cấu hình thấp hơn dịch vụ hiện tại`,
      );
    }
    // M8: backfill pre-upgrade snapshot for invoices issued before the
    // snapshot columns existed, from the still-unmodified order row.
    db.query(`UPDATE invoices SET
        upgrade_from_product_id = COALESCE(upgrade_from_product_id, ?),
        upgrade_from_product_name = COALESCE(upgrade_from_product_name, ?),
        upgrade_from_cpu = COALESCE(upgrade_from_cpu, ?),
        upgrade_from_ram = COALESCE(upgrade_from_ram, ?),
        upgrade_from_disk = COALESCE(upgrade_from_disk, ?),
        upgrade_from_monthly_price = COALESCE(upgrade_from_monthly_price, ?),
        upgrade_from_ptero_databases = COALESCE(upgrade_from_ptero_databases, ?),
        upgrade_from_ptero_allocations = COALESCE(upgrade_from_ptero_allocations, ?),
        upgrade_from_ptero_backups = COALESCE(upgrade_from_ptero_backups, ?)
      WHERE id = ?`)
      .run(order.product_id, order.product_name, order.cpu, order.ram, order.disk,
        order.monthly_price, order.ptero_databases, order.ptero_allocations, order.ptero_backups, invoiceId);
    // H2: nâng cấp chỉ kiểm phần RAM tăng thêm so với quota còn lại.
    if (isMonthlyGameOrder(db, order, existing.id)) {
      const targetRam = parseRamGb(delivered.ram);
      const currentRam = parseRamGb(existing.ram) ?? 0;
      if (targetRam === null
        || !monthlyQuotaFitsDelta({
          accountId: order.account_id,
          deltaRamGb: targetRam - currentRam,
          productId: targetPlan.id,
          now,
        })) {
        const blocked = quotaBlocked(targetRam ?? 0, targetPlan.id, delivered.name);
        recordServiceEvent(
          db, existing.id, actorId, 'status', existing.status, existing.status,
          `Hóa đơn nâng cấp ${invoiceMeta.number} đã được cộng vào ví vì quota gói tháng đã đầy; khách đã vào danh sách chờ gói ${delivered.name}`,
          now,
        );
        return blocked;
      }
    }
    db.query(`UPDATE orders
      SET product_id = ?, product_name = ?, cpu = ?, ram = ?, disk = ?, monthly_price = ?, ptero_databases = ?, ptero_allocations = ?, ptero_backups = ?
      WHERE id = ?`)
      .run(
        targetPlan.id,
        delivered.name,
        delivered.cpu,
        delivered.ram,
        delivered.disk,
        targetMonthly,
        delivered.pteroDatabases,
        delivered.pteroAllocations,
        delivered.pteroBackups,
        order.id,
      );
    db.query(`UPDATE services
      SET product_name = ?, cpu = ?, ram = ?, disk = ?
      WHERE id = ?`)
      .run(delivered.name, delivered.cpu, delivered.ram, delivered.disk, existing.id);
    if (freeCodeUpgrade && existing.expires_at <= now) {
      // Fresh paid term from payment; unsuspend only an expiry suspension,
      // never an admin/abuse suspension (status_note carries the reason).
      const termMonths = invoiceMeta.term_months && invoiceMeta.term_months > 0 ? invoiceMeta.term_months : 1;
      const newExpiresAt = addBillingMonths(now, termMonths, now);
      const svcRow = db.query<{ status_note: string | null }, [string]>(
        'SELECT status_note FROM services WHERE id = ?').get(existing.id);
      const expirySuspended = existing.status === 'suspended'
        && isExpirySuspensionNote(svcRow?.status_note);
      db.query('UPDATE invoices SET period_start = ?, period_end = ? WHERE id = ?')
        .run(now, newExpiresAt, invoiceId);
      db.query(`UPDATE services SET expires_at = ?${expirySuspended ? ", status = 'active', status_note = NULL" : ''} WHERE id = ?`)
        .run(newExpiresAt, existing.id);
      db.query("UPDATE orders SET status = 'active', billing_anchor_at = ? WHERE id = ?")
        .run(now, order.id);
      if (expirySuspended) scheduleCorePowerSync(existing.id, 'restore');
    }
    // Bughunt38: a renewal invoice issued before the upgrade still
    // carries the old plan price; the published terms charge the new
    // price from the next renewal, so reprice open renewal invoices
    // (a partial gateway payment toward one just leaves the rest due).
    const openRenewals = db.query<{ id: string; term_months: number | null }, [string]>(`
      SELECT id, term_months FROM invoices
      WHERE order_id = ? AND status = 'unpaid'
        AND COALESCE(invoice_type, 'service') NOT IN ('upgrade', 'topup', 'session_share', 'session')
    `).all(order.id);
    for (const renewal of openRenewals) {
      db.query('UPDATE invoices SET amount = ? WHERE id = ? AND status = ?')
        .run(calculateTermCharge(targetMonthly, Math.max(1, renewal.term_months ?? order.term_months)).finalSubtotal,
          renewal.id, 'unpaid');
    }
    recordServiceEvent(
      db,
      existing.id,
      actorId,
      'status',
      existing.status,
      existing.status,
      `Đã nâng cấp gói từ ${existing.product_name} lên ${delivered.name} (${delivered.cpu} · ${delivered.ram} · ${delivered.disk})${openRenewals.length ? ' · hóa đơn gia hạn đang mở đã tính lại theo giá gói mới' : ''}`,
      now,
    );
    setTimeout(() => { void applyServiceCoreResources(existing.id); }, 0);
    return { serviceId: existing.id, isRenewal: true, isUpgrade: true, isTopup: false, isSessionShare: false, creditedAmount: 0 };
  }
  if (existing) {
    if (existing.status === 'terminated') throw new Error('service terminated');
    // H1: gia hạn dịch vụ ĐÃ hết hạn là bán lại RAM vào quota (service hết
    // hạn không còn tính sold) nên phải kiểm quota như đơn mới. Gia hạn
    // khi còn hạn không đổi RAM đã bán.
    if (existing.expires_at <= now
      && locationStockFull(db, order.product_id, order.location, now, order.id)) {
      const blocked = stockBlocked();
      recordServiceEvent(
        db, existing.id, actorId, 'status', existing.status, existing.status,
        `Hóa đơn gia hạn ${invoiceMeta.number} đã được cộng vào ví vì khu vực ${order.location} đã hết chỗ sau khi dịch vụ hết hạn`,
        now,
      );
      return blocked;
    }
    if (existing.expires_at <= now && isMonthlyGameOrder(db, order, existing.id)) {
      const ramGb = parseRamGb(existing.ram);
      if (ramGb === null || !monthlyQuotaFitsDelta({
        accountId: order.account_id, deltaRamGb: ramGb, productId: order.product_id, now,
      })) {
        const blocked = quotaBlocked(ramGb ?? 0, order.product_id, order.product_name);
        recordServiceEvent(
          db, existing.id, actorId, 'status', existing.status, existing.status,
          `Hóa đơn gia hạn ${invoiceMeta.number} đã được cộng vào ví vì quota gói tháng đã đầy; khách đã vào danh sách chờ`,
          now,
        );
        return blocked;
      }
    }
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
    /* Bughunt40: only an expiry (non-payment) suspension is restored
       by renewal payment. An admin/abuse suspension keeps holding
       even when the paid term expired meanwhile — the renewal extends
       the term, it does not lift the hold. */
    const restored = existing.status === 'suspended' && expired && expiresAt > now
      && isExpirySuspensionNote(existing.status_note);
    if (restored) {
      db.query("UPDATE services SET expires_at = ?, status = 'active', status_note = NULL WHERE id = ?").run(expiresAt, existing.id);
      db.query("UPDATE orders SET status = 'active' WHERE id = ?").run(order.id);
      scheduleCorePowerSync(existing.id, 'restore');
    } else {
      db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(expiresAt, existing.id);
    }
    if (expired || order.billing_anchor_at === null) {
      db.query('UPDATE orders SET billing_anchor_at = ? WHERE id = ?').run(anchor, order.id);
    }
    recordServiceEvent(db, existing.id, actorId, 'renewal', existing.status, restored ? 'active' : existing.status, `Đã gia hạn ${renewalMonths} tháng${restored ? ' · khôi phục dịch vụ sau tạm ngưng quá hạn' : ''}`, now);
    return { serviceId: existing.id, isRenewal: true, isUpgrade: false, isTopup: false, isSessionShare: false, creditedAmount: 0, restored };
  }
  // Bughunt45: a normal checkout already reserved its place (the
  // pending order counts), so this only fires for orders that never
  // reserved one or a stock limit lowered below live reservations.
  if (locationStockFull(db, order.product_id, order.location, now, order.id)) {
    db.query("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'paid'").run(order.id);
    return stockBlocked(true);
  }
  // H1: kiểm quota ngay trước khi tạo service tháng game đầu tiên.
  if (isMonthlyGameOrder(db, order)) {
    const ramGb = parseRamGb(order.ram);
    if (ramGb === null || !monthlyQuotaFitsDelta({
      accountId: order.account_id, deltaRamGb: ramGb, productId: order.product_id, now,
    })) {
      db.query("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'paid'").run(order.id);
      return quotaBlocked(ramGb ?? 0, order.product_id, order.product_name, true);
    }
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
  // M2 (bughunt13): pay-by-play checkout is a wallet deposit, not a
  // monthly fee. Convert immediately at payment: sleep settings on,
  // billing pay_by_play, and the amount paid (minus any setup fee) is
  // credited to the wallet to be drawn down by play hours + disk fee.
  // The refunded_at stamp marks the deposit as already credited so an
  // admin invoice refund cannot credit it a second time.
  let depositCreditedVnd = 0;
  {
    const cfgRow = db.query<{ provision_config: string | null }, [string]>(
      'SELECT provision_config FROM catalog_products WHERE id = ?',
    ).get(order.product_id);
    let cfg: { billingType?: string; diskFeeMonthlyVnd?: number; meteringMinutes?: number } = {};
    try { cfg = JSON.parse(cfgRow?.provision_config ?? '{}'); } catch { cfg = {}; }
    if (cfg.billingType === 'pay_by_play') {
      db.run(`CREATE TABLE IF NOT EXISTS service_sleep_settings (
        service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        idle_minutes INTEGER NOT NULL DEFAULT 15,
        hourly_price_vnd INTEGER,
        spending_cap_vnd INTEGER,
        billing_type TEXT NOT NULL DEFAULT 'monthly' CHECK (billing_type IN ('monthly', 'pay_by_play')),
        disk_fee_monthly_vnd INTEGER,
        metering_minutes INTEGER NOT NULL DEFAULT 15 CHECK (metering_minutes IN (1, 15)),
        disk_charged_days INTEGER NOT NULL DEFAULT 0,
        converted_at INTEGER,
        state TEXT NOT NULL DEFAULT 'awake' CHECK (state IN ('awake', 'idle_warning', 'stopping', 'sleeping', 'waking')),
        last_activity_at INTEGER,
        awake_since_at INTEGER,
        charged_blocks INTEGER NOT NULL DEFAULT 0,
        last_players INTEGER,
        last_log_scan_at INTEGER,
        last_net_bytes INTEGER,
        warning_sent_at INTEGER,
        low_balance_warned_at INTEGER,
        last_sleep_at INTEGER,
        last_wake_at INTEGER,
        sleep_reason TEXT,
        updated_at INTEGER NOT NULL
      )`);
      const diskFee = Number.isSafeInteger(cfg.diskFeeMonthlyVnd) && (cfg.diskFeeMonthlyVnd ?? 0) > 0
        ? cfg.diskFeeMonthlyVnd : null;
      const metering = cfg.meteringMinutes === 1 ? 1 : 15;
      db.query(`INSERT INTO service_sleep_settings
          (service_id, enabled, billing_type, disk_fee_monthly_vnd, metering_minutes,
           converted_at, state, updated_at)
        VALUES (?, 1, 'pay_by_play', ?, ?, ?, 'sleeping', ?)
        ON CONFLICT(service_id) DO UPDATE SET enabled = 1,
          billing_type = 'pay_by_play', converted_at = excluded.converted_at,
          state = 'sleeping', updated_at = excluded.updated_at`)
        .run(serviceId, diskFee ?? null, metering, now, now);
      depositCreditedVnd = Math.max(0, invoiceMeta.amount - Math.max(0, order.setup_fee ?? 0));
      if (depositCreditedVnd > 0) {
        stampWalletCredited('Đã cộng ví tiền đặt cọc trả theo giờ chơi (trừ dần theo giờ chơi)');
        creditWalletAmount(
          db, order.account_id, depositCreditedVnd,
          `Cộng ví tiền đặt cọc trả theo giờ chơi ${order.product_name} (hóa đơn ${invoiceMeta.number}); trừ dần theo giờ chơi và phí đĩa khi ngủ`,
          invoiceId, now,
        );
      }
      recordServiceEvent(db, serviceId, actorId, 'status', 'pending', 'pending',
        `Gói trả theo giờ chơi: đã bật tự ngủ, ${new Intl.NumberFormat('vi-VN').format(depositCreditedVnd)} ₫ đặt cọc đã vào ví để trừ dần theo giờ chơi (không có phí tháng)`,
        now);
    }
  }
  // M5: thanh toán xong mới đóng entry waitlist của gói này.
  fulfillWaitlistForOrder(order.account_id, order.product_id);
  fulfillInterestForOrder(order.account_id, order.product_id);
  return { serviceId, isRenewal: false, isUpgrade: false, isTopup: false, isSessionShare: false, creditedAmount: depositCreditedVnd, depositCreditedVnd };
}

export type PartialPaymentDisposition = 'settled' | 'credited_wallet';

/** M1: hoá đơn phần chia khách mời (guest) gắn với invoice này, nếu có. */
function guestPaymentForInvoice(db: ReturnType<typeof database>, invoiceId: string) {
  const hasTable = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rental_session_payments'",
  ).get();
  if (!hasTable) return null;
  return db.query<{ id: string; session_id: string; display_name: string }, [string]>(
    `SELECT id, session_id, display_name FROM rental_session_payments
     WHERE invoice_id = ? AND kind = 'guest_share' ORDER BY created_at DESC LIMIT 1`,
  ).get(invoiceId) ?? null;
}

export function reviewPayment(
  invoiceId: string,
  adminId: number,
  approve: boolean,
  reviewNote = '',
  options: { partialDisposition?: PartialPaymentDisposition } = {},
) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw new Error('invalid invoice');
  reviewNote = reviewNote.trim();
  if (!approve && (reviewNote.length < 4 || reviewNote.length > 240 || /[<>\r\n]/.test(reviewNote))) throw new Error('invalid review note');
  const db = database();
  const run = db.transaction(() => {
    const payment = db.query<{ id: string; account_id: number; order_id: string; amount: number; number: string; status: string; reference: string; method: string; metadata: string | null; product_id: string; product_name: string }, [string]>(`
      SELECT p.id, p.account_id, i.order_id, i.amount, i.number, p.status, p.reference, p.method, p.metadata, o.product_id, o.product_name
      FROM payments p JOIN invoices i ON i.id = p.invoice_id JOIN orders o ON o.id = i.order_id
      WHERE p.invoice_id = ? ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1
    `).get(invoiceId);
    if (!payment || payment.status !== 'pending') throw new Error('payment not pending');
    // Money bughunt: a NOWPayments attempt (incl. an unpaid
    // NOWPAY-RESERVE reservation) is gateway money, not a manual
    // transfer. Approving it here would activate/top up with no coin
    // received; only the IPN webhook may settle it. Rejecting stays
    // allowed so admins can clear a stuck reservation.
    if (approve && payment.method === 'crypto') {
      let gateway = '';
      try { gateway = String(JSON.parse(payment.metadata ?? '{}').gateway ?? ''); } catch { /* manual crypto */ }
      if (gateway === 'nowpayments' || payment.reference.startsWith('NOWPAY-RESERVE-')) {
        throw new Error('Thanh toán crypto qua NOWPayments chỉ được chốt tự động qua webhook, không duyệt tay được.');
      }
    }
    if (isLegacyDemoProduct(payment.product_id, payment.product_name) || payment.reference.startsWith('DEMO-')) throw new Error('legacy demo payment is read-only');
    /* Gateway underpayments already received for this invoice. Approving
       a manual reference without deciding what happens to that money let
       the stranded-partial sweep credit it to the wallet afterwards —
       double-crediting when the manual transfer was only the remainder.
       The admin must state explicitly: 'settled' (manual transfer was
       the remainder; partial counts toward the invoice) or
       'credited_wallet' (manual transfer was the full amount; partial
       goes back to the wallet). */
    ensureGatewayLedger(db);
    const partialPaidAmount = db.query<{ total: number }, [string]>(
      "SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM gateway_payment_ledger WHERE invoice_id = ? AND disposition = 'partial'",
    ).get(invoiceId)?.total ?? 0;
    if (approve && partialPaidAmount > 0 && !options.partialDisposition) {
      throw new Error('partial payment disposition required');
    }
    const now = Date.now();
    db.query('UPDATE payments SET status = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ? AND status = \'pending\'')
      .run(approve ? 'confirmed' : 'rejected', now, adminId, payment.id);
    if (!approve) {
      db.query('INSERT INTO payment_review_notes (payment_id, note, created_at) VALUES (?, ?, ?)')
        .run(payment.id, reviewNote, now);
      return { accountId: payment.account_id, invoiceNumber: payment.number, amount: payment.amount, approved: false, serviceId: undefined as string | undefined, isRenewal: false, partialPaidAmount };
    }
    const invoice = db.query<{ status: string }, [string]>('SELECT status FROM invoices WHERE id = ?').get(invoiceId);
    if (!invoice || invoice.status !== 'unpaid') throw new Error('invoice already settled');
    const transition = applyInvoicePaidTransition(db, {
      invoiceId, orderId: payment.order_id, actorId: adminId, now,
      paymentChannel: ['bank_transfer', 'bank', 'sepay', 'vietqr'].includes(payment.method) ? 'vietqr' : 'other',
    });
    if (partialPaidAmount > 0 && options.partialDisposition) {
      // M1: partial của khách mời không vào ví host — vào refund hold.
      const guest = options.partialDisposition === 'credited_wallet'
        ? guestPaymentForInvoice(db, invoiceId)
        : null;
      if (guest) {
        recordGuestRefundHold(db, {
          sessionId: guest.session_id, paymentId: guest.id, invoiceId,
          hostAccountId: payment.account_id, displayName: guest.display_name,
          amount: partialPaidAmount, reason: 'manual_review_partial', now,
        });
        resolveCryptoPartialHolds(db, invoiceId, now);
        db.query("UPDATE gateway_payment_ledger SET disposition = 'guest_refund_hold' WHERE invoice_id = ? AND disposition = 'partial'")
          .run(invoiceId);
      } else {
        if (options.partialDisposition === 'credited_wallet') {
          creditWalletAmount(
            db, payment.account_id, partialPaidAmount,
            `Cộng ví khoản đã chuyển trước cho hóa đơn ${payment.number} (duyệt thủ công đủ số tiền)`,
            invoiceId, now,
          );
        }
        resolveCryptoPartialHolds(db, invoiceId, now);
        db.query('UPDATE gateway_payment_ledger SET disposition = ? WHERE invoice_id = ? AND disposition = \'partial\'')
          .run(options.partialDisposition, invoiceId);
      }
    }
    return { accountId: payment.account_id, invoiceNumber: payment.number, amount: payment.amount, approved: true, serviceId: transition.serviceId, isRenewal: transition.isRenewal, isUpgrade: transition.isUpgrade, isTopup: transition.isTopup, partialPaidAmount, partialDisposition: options.partialDisposition };
  });
  const outcome = run.immediate();
  if (outcome.approved && outcome.serviceId && !outcome.isRenewal) {
    void autoProvisionService(outcome.serviceId, adminId, false);
  } else if (outcome.approved && outcome.isTopup) {
    void emailCustomerBilingual(outcome.accountId, `Đã nạp ${new Intl.NumberFormat('vi-VN').format(outcome.amount)} ₫ vào ví`, `Wallet topped up by ${new Intl.NumberFormat('en-US').format(outcome.amount)} VND`, `Hóa đơn ${outcome.invoiceNumber} đã được xác nhận và cộng tiền vào ví Micahost của bạn.`, `Invoice ${outcome.invoiceNumber} has been confirmed and credited to your Micahost wallet.`, '/customer/wallet/');
  } else if (outcome.approved && outcome.isUpgrade && outcome.serviceId) {
    void emailCustomerBilingual(outcome.accountId, `Đã nâng cấp dịch vụ qua ${outcome.invoiceNumber}`, `Service upgraded via ${outcome.invoiceNumber}`, `Hóa đơn nâng cấp ${outcome.invoiceNumber} đã được xác nhận. Cấu hình mới đang được áp dụng cho dịch vụ của bạn.`, `Upgrade invoice ${outcome.invoiceNumber} has been confirmed. The new configuration is being applied to your service.`, `/customer/services/${outcome.serviceId}/`);
  }
  return outcome;
}

/**
 * Ledger mọi khoản tiền gateway nhận được (kể cả trả thiếu/thừa/hóa đơn đã
 * hủy) để không khoản nào "bay hơi" không dấu vết. Bảng tạo lười tại đây
 * vì schema gốc nằm ở accounts.ts.
 * disposition: partial (đang chờ trả bù) | settled | credited_wallet
 */
const gatewayLedgerReadyFor = new WeakSet<object>();
function ensureGatewayLedger(db: ReturnType<typeof database>) {
  // Perf 2026-12-27: invoice lists call this per render; skip DDL once ready.
  if (gatewayLedgerReadyFor.has(db)) return;
  db.query(`CREATE TABLE IF NOT EXISTS gateway_payment_ledger (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    external_id TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    account_id INTEGER NOT NULL,
    amount_vnd INTEGER NOT NULL,
    disposition TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (provider, external_id)
  )`).run();
  db.query('CREATE INDEX IF NOT EXISTS gateway_ledger_invoice ON gateway_payment_ledger(invoice_id, disposition)').run();
  gatewayLedgerReadyFor.add(db);
}

function creditWalletAmount(
  db: ReturnType<typeof database>,
  accountId: number,
  amount: number,
  note: string,
  referenceId: string,
  now: number,
): number {
  if (amount <= 0) {
    return db.query<{ balance: number }, [number]>(
      'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
    ).get(accountId)?.balance ?? 0;
  }
  db.query('UPDATE accounts SET balance = COALESCE(balance, 0) + ? WHERE id = ?').run(amount, accountId);
  const balanceAfter = db.query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
  ).get(accountId)?.balance ?? amount;
  db.query(`INSERT INTO wallet_transactions
    (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
    VALUES (?, ?, 'topup', ?, ?, 'invoice', ?, ?, ?)`)
    .run(randomUUID(), accountId, amount, balanceAfter, referenceId, note, now);
  return balanceAfter;
}

/**
 * A4: NOWPayments partial holds (crypto-partial:<id> / terminal
 * crypto:<id>) mirror ledger partial rows; once those rows settle or
 * credit the wallet, the holds must close or an admin could credit
 * the same coin a second time from the queue.
 */
function resolveCryptoPartialHolds(db: ReturnType<typeof database>, invoiceId: string, now: number) {
  const hasHolds = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'payment_reconciliation_holds'",
  ).get();
  if (!hasHolds) return;
  const rows = db.query<{ external_id: string }, [string]>(
    "SELECT external_id FROM gateway_payment_ledger WHERE invoice_id = ? AND disposition = 'partial' AND external_id LIKE 'crypto-partial:%'",
  ).all(invoiceId);
  for (const row of rows) {
    const paymentId = row.external_id.slice('crypto-partial:'.length);
    db.query(`UPDATE payment_reconciliation_holds
      SET status = 'resolved', resolved_at = ?, resolution_note = ?, payload = ''
      WHERE provider = 'crypto' AND status = 'pending' AND external_id IN (?, ?)`)
      .run(now, 'NOWPayments partial settled/credited via gateway ledger',
        row.external_id, `crypto:${paymentId}`);
  }
}

/**
 * Money backlog đợt 21 (A2): settle an unpaid invoice in place when
 * gateway partials already in hand cover its (possibly just-lowered)
 * amount — extracted from the hunt57 upgrade-reprice block and reused
 * after downgrade-reprice, renewal reopen, and by the partial sweep.
 * Overpay goes to the wallet (guest share: refund hold). A throwing
 * transition credits the whole partial to the wallet instead of
 * rolling the caller's transaction back. Returns null when the
 * partials do not cover the amount. Caller must be in a transaction.
 */
function settleInvoiceCoveredByPartials(
  db: ReturnType<typeof database>,
  input: {
    invoiceId: string;
    actorId: number | null;
    now: number;
    sourceLabel: string;
    paymentChannel?: 'vietqr' | 'other';
  },
): { overpaidAmount: number; partialPaid: number; creditedToWallet: boolean } | null {
  ensureGatewayLedger(db);
  const invoice = db.query<{
    order_id: string; account_id: number; number: string; amount: number; status: string;
  }, [string]>(
    'SELECT order_id, account_id, number, amount, status FROM invoices WHERE id = ?',
  ).get(input.invoiceId);
  if (!invoice || invoice.status !== 'unpaid' || invoice.amount <= 0) return null;
  const partialRows = db.query<{ provider: string; total: number }, [string]>(
    `SELECT provider, SUM(amount_vnd) AS total FROM gateway_payment_ledger
     WHERE invoice_id = ? AND disposition = 'partial' GROUP BY provider`,
  ).all(input.invoiceId);
  const partialPaid = partialRows.reduce((sum, row) => sum + row.total, 0);
  if (partialPaid < invoice.amount || partialPaid <= 0) return null;
  const overpaidAmount = partialPaid - invoice.amount;
  const guest = guestPaymentForInvoice(db, input.invoiceId);
  const method = partialRows.some((row) => row.provider === 'crypto') ? 'crypto'
    : partialRows.some((row) => row.provider === 'paypal') ? 'paypal' : 'sepay';
  const channel = input.paymentChannel
    ?? (partialRows.every((row) => row.provider === 'sepay') ? 'vietqr' : 'other');

  db.run('SAVEPOINT settle_covered');
  try {
    resolveCryptoPartialHolds(db, input.invoiceId, input.now);
    db.query("UPDATE gateway_payment_ledger SET disposition = 'settled' WHERE invoice_id = ? AND disposition = 'partial'")
      .run(input.invoiceId);
    if (overpaidAmount > 0) {
      if (guest) {
        recordGuestRefundHold(db, {
          sessionId: guest.session_id, paymentId: guest.id, invoiceId: input.invoiceId,
          hostAccountId: invoice.account_id, displayName: guest.display_name,
          amount: overpaidAmount, reason: 'guest_overpay', now: input.now,
        });
      } else {
        creditWalletAmount(db, invoice.account_id, overpaidAmount,
          `Cộng ví phần chuyển thừa cho hóa đơn ${invoice.number}`, input.invoiceId, input.now);
      }
    }
    db.query("UPDATE payments SET status = 'rejected', reviewed_at = ? WHERE invoice_id = ? AND status = 'pending'")
      .run(input.now, input.invoiceId);
    db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, status, created_at, reviewed_at)
      VALUES (?, ?, ?, ?, ?, 'confirmed', ?, ?)`)
      .run(randomUUID(), input.invoiceId, invoice.account_id,
        `PARTIAL-${invoice.number}`, method, input.now, input.now);
    applyInvoicePaidTransition(db, {
      invoiceId: input.invoiceId, orderId: invoice.order_id, actorId: input.actorId,
      now: input.now, sourceLabel: input.sourceLabel, paymentChannel: channel,
    });
    db.run('RELEASE settle_covered');
    return { overpaidAmount, partialPaid, creditedToWallet: false };
  } catch (error) {
    db.run('ROLLBACK TO settle_covered');
    db.run('RELEASE settle_covered');
    // Transition cannot apply (terminated service, invalid period…):
    // the money in hand goes back to the wallet / guest hold, stamped
    // exactly once, mirroring settleInvoiceAutomatically.
    const detail = error instanceof Error ? error.message : 'unknown';
    resolveCryptoPartialHolds(db, input.invoiceId, input.now);
    db.query("UPDATE invoices SET status = 'paid', paid_at = ?, refunded_at = ?, refund_note = ? WHERE id = ? AND status = 'unpaid'")
      .run(input.now, input.now,
        `Đã cộng ví: thanh toán không áp dụng được (${detail})`.slice(0, 200), input.invoiceId);
    if (guest) {
      recordGuestRefundHold(db, {
        sessionId: guest.session_id, paymentId: guest.id, invoiceId: input.invoiceId,
        hostAccountId: invoice.account_id, displayName: guest.display_name,
        amount: partialPaid, reason: 'transition_failed', now: input.now,
      });
      db.query("UPDATE gateway_payment_ledger SET disposition = 'guest_refund_hold' WHERE invoice_id = ? AND disposition = 'partial'")
        .run(input.invoiceId);
    } else {
      creditWalletAmount(db, invoice.account_id, partialPaid,
        `Cộng ví hóa đơn ${invoice.number} (khoản đã chuyển trước không áp dụng được vào dịch vụ)`,
        input.invoiceId, input.now);
      db.query("UPDATE gateway_payment_ledger SET disposition = 'credited_wallet' WHERE invoice_id = ? AND disposition = 'partial'")
        .run(input.invoiceId);
    }
    log.error('settle.covered_transition_failed_credited', { invoiceId: input.invoiceId, err: error });
    return { overpaidAmount, partialPaid, creditedToWallet: true };
  }
}

/** Public wrapper (NOWPayments finished after a recorded partial):
 *  settle in place when gateway partials already cover the invoice. */
export function settleInvoiceCoveredByGatewayPartials(invoiceId: string): boolean {
  const db = database();
  ensureGatewayLedger(db);
  const run = db.transaction(() => settleInvoiceCoveredByPartials(db, {
    invoiceId, actorId: null, now: Date.now(),
    sourceLabel: 'Đã nhận đủ tiền qua cổng thanh toán (khoản trả một phần trước đó)',
  }));
  return run.immediate() !== null;
}

/** Cộng ví các khoản trả thiếu bị kẹt khi hóa đơn không còn unpaid nữa
 *  (hủy quá hạn, hoặc đã trả bằng kênh khác). Trả về số hóa đơn đã quét. */
/** One bounded chunk; credited/held rows leave the 'partial' set. */
function sweepStrandedPartialPaymentsChunk(now: number, limit: number): number {
  const db = database();
  ensureGatewayLedger(db);
  const credited: Array<{ accountId: number; total: number; number: string; invoiceId: string }> = [];
  const run = db.transaction(() => {
    // A2: an unpaid invoice whose partials already cover its amount
    // (repriced down / reopened cheaper after the money arrived) is
    // settled in place — overpay to wallet, term extended — instead
    // of sitting unpaid with nothing left to pay until expiry.
    // Pending manual payments are left for admin review disposition.
    const covered = db.query<{ invoice_id: string }, [number]>(`
      SELECT l.invoice_id FROM gateway_payment_ledger l
      JOIN invoices i ON i.id = l.invoice_id
      WHERE l.disposition = 'partial' AND i.status = 'unpaid' AND i.amount > 0
        AND NOT EXISTS (SELECT 1 FROM payments p
          WHERE p.invoice_id = i.id AND p.status = 'pending')
      GROUP BY l.invoice_id, i.amount
      HAVING SUM(l.amount_vnd) >= i.amount
      LIMIT ?
    `).all(limit);
    let settledCovered = 0;
    for (const row of covered) {
      const outcome = settleInvoiceCoveredByPartials(db, {
        invoiceId: row.invoice_id, actorId: null, now,
        sourceLabel: 'Đã nhận đủ tiền (khoản trả một phần trước đó); dịch vụ chờ cấp phát/gia hạn',
      });
      if (outcome) settledCovered += 1;
    }
    if (settledCovered > 0) return settledCovered;
    const stranded = db.query<{ invoice_id: string; account_id: number; number: string; total: number }, [number]>(`
      SELECT l.invoice_id, l.account_id, i.number, SUM(l.amount_vnd) AS total
      FROM gateway_payment_ledger l JOIN invoices i ON i.id = l.invoice_id
      WHERE l.disposition = 'partial' AND i.status <> 'unpaid'
      GROUP BY l.invoice_id, l.account_id, i.number
      LIMIT ?
    `).all(limit);
    for (const row of stranded) {
      // M1: partial kẹt của khách mời vào refund hold, không vào ví host.
      const guest = guestPaymentForInvoice(db, row.invoice_id);
      if (guest) {
        recordGuestRefundHold(db, {
          sessionId: guest.session_id, paymentId: guest.id, invoiceId: row.invoice_id,
          hostAccountId: row.account_id, displayName: guest.display_name,
          amount: row.total, reason: 'stranded_partial', now,
        });
        // Bughunt21: scope by account group — an unscoped update
        // swallows other accounts' partial groups, which a later
        // chunk then never credits (chunk-boundary money loss).
        resolveCryptoPartialHolds(db, row.invoice_id, now);
        db.query("UPDATE gateway_payment_ledger SET disposition = 'guest_refund_hold' WHERE invoice_id = ? AND account_id = ? AND disposition = 'partial'")
          .run(row.invoice_id, row.account_id);
        continue;
      }
      creditWalletAmount(
        db, row.account_id, row.total,
        `Cộng ví khoản đã chuyển cho hóa đơn ${row.number} (hóa đơn không còn chờ thanh toán)`,
        row.invoice_id, now,
      );
      credited.push({ accountId: row.account_id, total: row.total, number: row.number, invoiceId: row.invoice_id });
      resolveCryptoPartialHolds(db, row.invoice_id, now);
      db.query("UPDATE gateway_payment_ledger SET disposition = 'credited_wallet' WHERE invoice_id = ? AND account_id = ? AND disposition = 'partial'")
        .run(row.invoice_id, row.account_id);
    }
    return stranded.length;
  });
  const swept = run.immediate();
  // Bughunt34: the credit was silent — the customer only saw the
  // invoice cancelled. Tell them the money landed in the wallet.
  for (const row of credited) {
    enqueueCustomerEmailBilingual(
      row.accountId,
      `Đã cộng ${new Intl.NumberFormat('vi-VN').format(row.total)} ₫ vào ví (${row.number})`,
      `Credited ${new Intl.NumberFormat('en-US').format(row.total)} VND to your wallet (${row.number})`,
      `Khoản đã chuyển cho hóa đơn ${row.number} không còn chờ thanh toán nên Micahost đã cộng ${new Intl.NumberFormat('vi-VN').format(row.total)} ₫ vào ví của bạn để dùng cho lần thanh toán sau.`,
      `The amount transferred for invoice ${row.number} is no longer awaiting payment, so Micahost credited ${new Intl.NumberFormat('en-US').format(row.total)} VND to your wallet for your next payment.`,
      '/customer/wallet/',
    );
  }
  return swept;
}

export function sweepStrandedPartialPayments(now = Date.now()): number {
  let swept = 0;
  for (;;) {
    const chunk = sweepStrandedPartialPaymentsChunk(now, BILLING_SWEEP_CHUNK);
    swept += chunk;
    if (chunk < BILLING_SWEEP_CHUNK) return swept;
  }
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
  /** Alternate dedupe ids for the same gateway transaction (SePay
   *  id vs referenceCode shapes). Any alias already recorded makes
   *  this a duplicate; aliases are recorded with the transaction. */
  externalIdAliases?: string[];
}): {
  settled: boolean;
  reason?: string;
  accountId?: number;
  invoiceNumber?: string;
  serviceId?: string;
  isRenewal?: boolean;
  isUpgrade?: boolean;
  isTopup?: boolean;
  isSessionShare?: boolean;
  creditedAmount?: number;
  quotaBlocked?: boolean;
  overpaidAmount?: number;
  receivedAmount?: number;
  remainingAmount?: number;
} {
  if (!/^[0-9a-f-]{36}$/i.test(input.invoiceId)) return { settled: false, reason: 'invalid_invoice' };
  const externalId = input.externalId.trim().slice(0, 120);
  if (!externalId) return { settled: false, reason: 'missing_external_id' };
  if (!Number.isSafeInteger(input.amountVnd) || input.amountVnd <= 0) return { settled: false, reason: 'invalid_amount' };
  const db = database();
  ensureGatewayLedger(db);
  const run = db.transaction(() => {
    const aliasIds = [...new Set([externalId,
      ...(input.externalIdAliases ?? []).map((a) => a.trim().slice(0, 120)).filter(Boolean)])];
    const existingTx = aliasIds.some((candidate) => db.query<{ id: string }, [string, string]>(
      'SELECT id FROM payment_gateway_transactions WHERE provider = ? AND external_id = ?'
    ).get(input.provider, candidate));
    const existingLedger = aliasIds.some((candidate) => db.query<{ id: string }, [string, string]>(
      'SELECT id FROM gateway_payment_ledger WHERE provider = ? AND external_id = ?'
    ).get(input.provider, candidate));
    if (existingTx || existingLedger) return { settled: false, reason: 'duplicate' };

    const invoice = db.query<{ id: string; order_id: string; account_id: number; number: string; amount: number; status: string; product_id: string; product_name: string }, [string]>(
      'SELECT i.id, i.order_id, i.account_id, i.number, i.amount, i.status, o.product_id, o.product_name FROM invoices i JOIN orders o ON o.id = i.order_id WHERE i.id = ?'
    ).get(input.invoiceId);
    if (!invoice) return { settled: false, reason: 'not_found' };
    // M2: guest-share invoices belong to a no-account guest; stray/overpaid
    // money for them goes to a refund hold, never the host wallet.
    const guestPayment = guestPaymentForInvoice(db, invoice.id);
    if (isLegacyDemoProduct(invoice.product_id, invoice.product_name) || /^DEMO-/i.test(input.reference)) {
      return { settled: false, reason: 'legacy_demo', accountId: invoice.account_id, invoiceNumber: invoice.number };
    }
    if (input.provider === 'paypal') {
      const paypalOrderId = input.paypalOrderId?.trim() ?? '';
      const checkout = paypalOrderId
        ? db.query<{ invoice_id: string; account_id: number; invoice_amount: number; currency: string; status: string; capture_id: string | null; capture_value: string | null; mode: string }, [string]>(
          'SELECT invoice_id, account_id, invoice_amount, currency, status, capture_id, capture_value, mode FROM paypal_checkout_orders WHERE paypal_order_id = ?'
        ).get(paypalOrderId)
        : undefined;
      // H4: capture sandbox không settle hoá đơn production.
      if (checkout?.mode === 'sandbox'
        && isProductionEnv()) {
        return { settled: false, reason: 'paypal_sandbox_in_production', accountId: invoice.account_id, invoiceNumber: invoice.number };
      }
      if (!checkout
        || checkout.invoice_id !== invoice.id
        || checkout.account_id !== invoice.account_id
        || checkout.invoice_amount <= 0
        || checkout.invoice_amount > invoice.amount
        || input.amountVnd !== checkout.invoice_amount
        || checkout.currency !== input.currency
        || checkout.status !== 'captured'
        || checkout.capture_id !== externalId
        || checkout.capture_value !== input.providerAmountValue) {
        return { settled: false, reason: 'paypal_order_unmatched', accountId: invoice.account_id, invoiceNumber: invoice.number };
      }
    }

    const now = Date.now();
    const recordGatewayTx = () => {
      for (const candidate of aliasIds) {
        db.query(`INSERT OR IGNORE INTO payment_gateway_transactions
          (id, provider, external_id, invoice_id, currency, amount_display, raw_payload, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            randomUUID(),
            input.provider,
            candidate,
            invoice.id,
            input.currency.slice(0, 24),
            input.amountDisplay.slice(0, 64),
            (input.rawPayload ?? '{}').slice(0, 16000),
            now,
          );
      }
    };
    const recordLedger = (disposition: string) => {
      db.query(`INSERT INTO gateway_payment_ledger
        (id, provider, external_id, invoice_id, account_id, amount_vnd, disposition, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), input.provider, externalId, invoice.id, invoice.account_id, input.amountVnd, disposition, now);
    };
    const priorPartial = db.query<{ total: number }, [string]>(
      "SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM gateway_payment_ledger WHERE invoice_id = ? AND disposition = 'partial'",
    ).get(invoice.id)?.total ?? 0;

    /* Hóa đơn đã hủy/đã thanh toán mà tiền vẫn về: cộng toàn bộ vào ví
       (kèm các khoản trả thiếu trước đó) thay vì lờ đi. */
    if (invoice.status !== 'unpaid') {
      recordGatewayTx();
      const credited = input.amountVnd + priorPartial;
      if (guestPayment) {
        recordLedger('guest_refund_hold');
        recordGuestRefundHold(db, {
          sessionId: guestPayment.session_id, paymentId: guestPayment.id, invoiceId: invoice.id,
          hostAccountId: invoice.account_id, displayName: guestPayment.display_name,
          amount: credited, reason: `invoice_${invoice.status}`, now,
        });
        if (priorPartial > 0) {
          resolveCryptoPartialHolds(db, invoice.id, now);
          db.query("UPDATE gateway_payment_ledger SET disposition = 'guest_refund_hold' WHERE invoice_id = ? AND disposition = 'partial'")
            .run(invoice.id);
        }
        db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at, reviewed_at)
          VALUES (?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`)
          .run(randomUUID(), invoice.id, invoice.account_id, input.reference.slice(0, 120), input.provider,
            input.metadata ? JSON.stringify(input.metadata) : null, now, now);
        return {
          settled: false,
          reason: 'guest_refund_hold',
          accountId: invoice.account_id,
          invoiceNumber: invoice.number,
          creditedAmount: credited,
          isSessionShare: true,
        };
      }
      recordLedger('credited_wallet');
      creditWalletAmount(
        db, invoice.account_id, credited,
        `Cộng ví khoản chuyển cho hóa đơn ${invoice.number} (${invoice.status === 'paid' ? 'đã thanh toán trước đó' : 'đã hủy'})`,
        invoice.id, now,
      );
      if (priorPartial > 0) {
        resolveCryptoPartialHolds(db, invoice.id, now);
        db.query("UPDATE gateway_payment_ledger SET disposition = 'credited_wallet' WHERE invoice_id = ? AND disposition = 'partial'")
          .run(invoice.id);
      }
      db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at, reviewed_at)
        VALUES (?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`)
        .run(randomUUID(), invoice.id, invoice.account_id, input.reference.slice(0, 120), input.provider,
          input.metadata ? JSON.stringify(input.metadata) : null, now, now);
      return {
        settled: false,
        reason: 'credited_to_wallet',
        accountId: invoice.account_id,
        invoiceNumber: invoice.number,
        creditedAmount: credited,
      };
    }

    /* Trả thiếu: ghi nhận khoản đã nhận, cộng dồn cho lần trả bù sau. */
    const receivedTotal = priorPartial + input.amountVnd;
    if (receivedTotal < invoice.amount) {
      recordGatewayTx();
      recordLedger('partial');
      return {
        settled: false,
        reason: 'underpaid',
        accountId: invoice.account_id,
        invoiceNumber: invoice.number,
        isSessionShare: Boolean(guestPayment),
        receivedAmount: receivedTotal,
        remainingAmount: invoice.amount - receivedTotal,
      };
    }

    recordGatewayTx();
    recordLedger('settled');
    if (priorPartial > 0) {
      resolveCryptoPartialHolds(db, invoice.id, now);
      db.query("UPDATE gateway_payment_ledger SET disposition = 'settled' WHERE invoice_id = ? AND disposition = 'partial'")
        .run(invoice.id);
    }
    /* Trả thừa: phần dư cộng vào ví, không mất im lặng. */
    const overpaidAmount = receivedTotal - invoice.amount;
    if (overpaidAmount > 0 && guestPayment) {
      recordGuestRefundHold(db, {
        sessionId: guestPayment.session_id, paymentId: guestPayment.id, invoiceId: invoice.id,
        hostAccountId: invoice.account_id, displayName: guestPayment.display_name,
        amount: overpaidAmount, reason: 'guest_overpay', now,
      });
    } else if (overpaidAmount > 0) {
      creditWalletAmount(
        db, invoice.account_id, overpaidAmount,
        `Cộng ví phần chuyển thừa cho hóa đơn ${invoice.number}`,
        invoice.id, now,
      );
      // L4 (bughunt13): top-up bonus is on money actually received —
      // overpaying a top-up invoice earns bonus on the overpaid part too.
      if (invoice.product_id === walletTopupProductId && input.provider === 'sepay') {
        const extraBonus = topupBonusVnd(receivedTotal, 'vietqr')
          - topupBonusVnd(invoice.amount, 'vietqr');
        if (extraBonus > 0) {
          creditWalletAmount(
            db, invoice.account_id, extraBonus,
            `Tặng thêm nạp ví VietQR cho phần chuyển thừa hóa đơn ${invoice.number}`,
            invoice.id, now,
          );
        }
      }
    }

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
    // External review: a throw inside the transition (terminated
    // service, missing target plan, invalid period) used to roll back
    // the gateway transaction + ledger rows too, making received money
    // invisible. Savepoint the transition only; on failure keep the
    // gateway record and credit the invoice amount to the wallet
    // (overpay was already credited above), stamped exactly once.
    db.run('SAVEPOINT settle_transition');
    let transition: ReturnType<typeof applyInvoicePaidTransition>;
    try {
      transition = applyInvoicePaidTransition(db, {
        invoiceId: invoice.id,
        orderId: invoice.order_id,
        actorId: null,
        now,
        sourceLabel: `Tự động xác nhận qua ${providerLabel}; dịch vụ chờ cấp phát`,
        paymentChannel: input.provider === 'sepay' ? 'vietqr' : 'other',
      });
      db.run('RELEASE settle_transition');
    } catch (error) {
      db.run('ROLLBACK TO settle_transition');
      db.run('RELEASE settle_transition');
      const detail = error instanceof Error ? error.message : 'unknown';
      db.query("UPDATE invoices SET status = 'paid', paid_at = ?, refunded_at = ?, refund_note = ? WHERE id = ?")
        .run(now, now, `Đã cộng ví: thanh toán không áp dụng được (${detail})`.slice(0, 200), invoice.id);
      if (guestPayment) {
        recordGuestRefundHold(db, {
          sessionId: guestPayment.session_id, paymentId: guestPayment.id, invoiceId: invoice.id,
          hostAccountId: invoice.account_id, displayName: guestPayment.display_name,
          amount: invoice.amount, reason: 'transition_failed', now,
        });
        db.query("UPDATE gateway_payment_ledger SET disposition = 'guest_refund_hold' WHERE invoice_id = ? AND provider = ? AND external_id = ?")
          .run(invoice.id, input.provider, externalId);
      } else {
        creditWalletAmount(
          db, invoice.account_id, invoice.amount,
          `Cộng ví hóa đơn ${invoice.number} (thanh toán đã nhận nhưng không áp dụng được vào dịch vụ)`,
          invoice.id, now,
        );
        db.query("UPDATE gateway_payment_ledger SET disposition = 'credited_wallet' WHERE invoice_id = ? AND provider = ? AND external_id = ?")
          .run(invoice.id, input.provider, externalId);
      }
      log.error('settle.transition_failed_credited', { invoiceId: invoice.id, err: error });
      return {
        settled: false,
        reason: guestPayment ? 'guest_refund_hold' : 'transition_failed_credited',
        accountId: invoice.account_id,
        invoiceNumber: invoice.number,
        creditedAmount: invoice.amount + overpaidAmount,
        overpaidAmount,
        isSessionShare: Boolean(guestPayment),
      };
    }
    return { settled: true, accountId: invoice.account_id, invoiceNumber: invoice.number, serviceId: transition.serviceId, isRenewal: transition.isRenewal, isUpgrade: transition.isUpgrade, isTopup: transition.isTopup, isSessionShare: transition.isSessionShare, creditedAmount: transition.creditedAmount, quotaBlocked: 'quotaBlocked' in transition ? transition.quotaBlocked : undefined, overpaidAmount };
  });
  const outcome = run.immediate();
  if (outcome.settled && outcome.serviceId && !outcome.isRenewal) {
    void autoProvisionService(outcome.serviceId, null, false);
  }
  if (outcome.reason === 'underpaid' && !outcome.isSessionShare
    && outcome.accountId && outcome.invoiceNumber) {
    // Bughunt34: comp10 publishes "underpayments accumulate, pay the
    // remainder with the same note" — the payer must be told the
    // received/remaining amounts, not left staring at an unpaid invoice.
    void emailCustomerBilingual(
      outcome.accountId,
      `Đã nhận một phần cho hóa đơn ${outcome.invoiceNumber} — còn thiếu ${new Intl.NumberFormat('vi-VN').format(outcome.remainingAmount ?? 0)} ₫`,
      `Partial payment received for invoice ${outcome.invoiceNumber} — ${new Intl.NumberFormat('en-US').format(outcome.remainingAmount ?? 0)} VND still due`,
      `Micahost đã nhận ${new Intl.NumberFormat('vi-VN').format(outcome.receivedAmount ?? input.amountVnd)} ₫ cho hóa đơn ${outcome.invoiceNumber}. Khoản này được cộng dồn; chuyển bù ${new Intl.NumberFormat('vi-VN').format(outcome.remainingAmount ?? 0)} ₫ bằng cùng nội dung chuyển khoản (mã QR trên trang hóa đơn đã cập nhật số còn thiếu) trước hạn hiển thị trên hóa đơn. Nếu hóa đơn hết hiệu lực trước khi trả bù, khoản đã nhận sẽ được cộng vào ví Micahost.`,
      `Micahost received ${new Intl.NumberFormat('en-US').format(outcome.receivedAmount ?? input.amountVnd)} VND toward invoice ${outcome.invoiceNumber}. It accumulates toward the invoice; transfer the remaining ${new Intl.NumberFormat('en-US').format(outcome.remainingAmount ?? 0)} VND with the same transfer note (the QR on the invoice page now shows the remaining amount) before the due time shown on the invoice. If the invoice expires before you top up, the amount received is credited to your Micahost wallet.`,
      `/customer/invoices/${input.invoiceId}/`,
    );
  }
  if ((outcome.reason === 'credited_to_wallet' || outcome.reason === 'transition_failed_credited') && outcome.accountId && outcome.invoiceNumber) {
    void emailCustomerBilingual(
      outcome.accountId,
      `Đã cộng ${new Intl.NumberFormat('vi-VN').format(outcome.creditedAmount ?? input.amountVnd)} ₫ vào ví`,
      `Credited ${new Intl.NumberFormat('en-US').format(outcome.creditedAmount ?? input.amountVnd)} VND to your wallet`,
      `Hệ thống nhận được khoản chuyển cho hóa đơn ${outcome.invoiceNumber} không còn chờ thanh toán nên đã cộng toàn bộ vào ví Micahost của bạn để dùng cho lần thanh toán sau.`,
      `We received a transfer for invoice ${outcome.invoiceNumber}, which is no longer awaiting payment, so the full amount was credited to your Micahost wallet for your next payment.`,
      '/customer/wallet/',
    );
  }
  if (outcome.settled && outcome.accountId && outcome.invoiceNumber) {
    const providerLabel = input.provider === 'sepay' ? 'SePay' : input.provider === 'paypal' ? 'PayPal' : 'Crypto';
    if (outcome.quotaBlocked) {
      void emailCustomerBilingual(
        outcome.accountId,
        `Đã cộng ví ${outcome.invoiceNumber} (quota gói tháng đã đầy)`,
        `Wallet credited for ${outcome.invoiceNumber} (monthly quota full)`,
        `Micahost đã nhận thanh toán cho hóa đơn ${outcome.invoiceNumber}, nhưng gói tháng vừa hết chỗ nên toàn bộ số tiền đã được cộng vào ví Micahost và bạn đã vào danh sách chờ. Có chỗ trống, Micahost sẽ báo để bạn đặt lại bằng số dư ví.`,
        `We received payment for invoice ${outcome.invoiceNumber}, but the monthly-plan quota just filled up, so the full amount was credited to your Micahost wallet and you joined the waitlist. When a slot opens we will let you know so you can order again with your wallet balance.`,
        '/customer/wallet/',
      );
    } else if (outcome.isTopup) {
      void emailCustomerBilingual(
        outcome.accountId,
        `Nạp ví thành công +${new Intl.NumberFormat('vi-VN').format(outcome.creditedAmount ?? input.amountVnd)} ₫`,
        `Wallet top-up successful +${new Intl.NumberFormat('en-US').format(outcome.creditedAmount ?? input.amountVnd)} VND`,
        `Micahost đã nhận ${input.amountDisplay} qua ${providerLabel} cho hóa đơn ${outcome.invoiceNumber} và cộng tiền vào ví Micahost.`,
        `We received ${input.amountDisplay} via ${providerLabel} for invoice ${outcome.invoiceNumber} and credited it directly to your Micahost wallet.`,
        '/customer/wallet/',
      );
    } else if (outcome.isSessionShare) {
      void emailCustomerBilingual(
        outcome.accountId,
        `Đã nhận khoản buổi chơi (${outcome.invoiceNumber})`,
        `Session payment received (${outcome.invoiceNumber})`,
        `Micahost đã nhận ${input.amountDisplay} qua ${providerLabel} cho buổi chơi của bạn và ghi nhận vào buổi (cộng giờ chơi/gia hạn).${outcome.overpaidAmount ? ` Phần chuyển thừa ${new Intl.NumberFormat('vi-VN').format(outcome.overpaidAmount)} ₫ được giữ để hoàn lại cho người chuyển.` : ''}`,
        `We received ${input.amountDisplay} via ${providerLabel} for your play session and applied it to the session (added play time / extension).${outcome.overpaidAmount ? ` The overpaid ${new Intl.NumberFormat('en-US').format(outcome.overpaidAmount)} VND is held for refund to the sender.` : ''}`,
        '/customer/sessions/',
      );
    } else if (outcome.isUpgrade && outcome.serviceId) {
      void emailCustomerBilingual(
        outcome.accountId,
        `Nâng cấp dịch vụ thành công (${outcome.invoiceNumber})`,
        `Service upgrade successful (${outcome.invoiceNumber})`,
        `Micahost đã nhận ${input.amountDisplay} qua ${providerLabel}. Cấu hình gói mới đang được áp dụng cho dịch vụ của bạn.`,
        `We received ${input.amountDisplay} via ${providerLabel}. The new plan configuration is being applied to your service.`,
        `/customer/services/${outcome.serviceId}/`,
      );
    } else {
      void emailCustomerBilingual(
        outcome.accountId,
        `Đã xác nhận thanh toán ${outcome.invoiceNumber}`,
        `Payment confirmed ${outcome.invoiceNumber}`,
        `Hệ thống đã ghi nhận thanh toán (${input.amountDisplay}) qua ${providerLabel} cho hóa đơn ${outcome.invoiceNumber}. Dịch vụ đang được chuyển sang hàng đợi cấp phát.${outcome.overpaidAmount ? ` Phần chuyển thừa ${new Intl.NumberFormat('vi-VN').format(outcome.overpaidAmount)} ₫ đã được cộng vào ví.` : ''}`,
        `We recorded your payment (${input.amountDisplay}) via ${providerLabel} for invoice ${outcome.invoiceNumber}. Your service is moving to the provisioning queue.${outcome.overpaidAmount ? ` The overpaid ${new Intl.NumberFormat('en-US').format(outcome.overpaidAmount)} VND was credited to your wallet.` : ''}`,
        `/customer/invoices/${input.invoiceId}/`,
      );
    }
  }
  return outcome;
}

/**
 * SQL fragment excluding pay-by-play services (converted, or product flagged
 * pay_by_play) from monthly billing: they must never get renewal invoices
 * or expiry suspensions — play hours + disk fee are their only charges.
 * The sleep settings table may not exist before the first sleep call.
 */
function payByPlayExclusion(serviceAlias: string): string {
  const db = database();
  const hasSleepTable = Boolean(db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'service_sleep_settings'",
  ).get());
  const converted = hasSleepTable
    ? `AND NOT EXISTS (SELECT 1 FROM service_sleep_settings ss WHERE ss.service_id = ${serviceAlias}.id AND ss.billing_type = 'pay_by_play')`
    : '';
  return `${converted}
      AND NOT EXISTS (SELECT 1 FROM catalog_products cp WHERE cp.id = o.product_id
        AND json_extract(cp.provision_config, '$.billingType') = 'pay_by_play')`;
}

/** H5: session-rental services are not monthly services — the rental
 *  sweep owns their lifecycle. Exclude them from renewal invoices and
 *  expiry suspension or hosts get a full-month invoice minutes after a
 *  session starts (and a paid month stranded by the session sweep). */
function sessionServiceExclusion(serviceAlias: string): string {
  const db = database();
  const hasTable = Boolean(db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rental_sessions'",
  ).get());
  return hasTable
    ? `AND NOT EXISTS (SELECT 1 FROM rental_sessions rs WHERE rs.service_id = ${serviceAlias}.id)`
    : '';
}

type RenewalCursor = { expiresAt: number; id: string } | null;

/** One bounded chunk of renewal issuance. Cursor-paginated by
 *  (expires_at, id) because skipped services (overlapping manual
 *  invoice, invalid amount, expired cancelled invoice) stay in the
 *  due set and must be scanned once per run, not re-selected. */
function issueRenewalInvoicesChunk(
  now: number, leadDays: number, cursor: RenewalCursor, limit: number,
): { issued: number; scanned: number; nextCursor: RenewalCursor } {
  const lead = Math.max(0, Math.min(30, leadDays)) * 24 * 60 * 60 * 1000;
  const db = database();
  const due = db.query<ShopService & { account_id: number; term_months: number; monthly_price: number; order_product_id: string; billing_anchor_at: number }, [number, string, number, number, string, number]>(`
    SELECT s.*, o.term_months, o.monthly_price, o.product_id AS order_product_id, COALESCE(o.billing_anchor_at, o.created_at) AS billing_anchor_at FROM services s JOIN orders o ON o.id = s.order_id
    LEFT JOIN service_preferences pref ON pref.service_id = s.id
    WHERE s.status = 'active' AND COALESCE(pref.auto_renew, 1) = 1 AND s.expires_at <= ? AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
      AND (s.expires_at > ? OR (s.expires_at = ? AND s.id > ?))
      AND (s.panel_type <> 'vps' OR (s.proxmox_node IS NOT NULL AND s.proxmox_vmid IS NOT NULL) OR (s.docker_container_id IS NOT NULL AND s.infra_node_id IS NOT NULL) OR TRIM(COALESCE(s.ip_address, '')) <> '')
      ${payByPlayExclusion('s')}
      ${sessionServiceExclusion('s')}
    ORDER BY s.expires_at, s.id LIMIT ?
  `).all(now + lead, demoProductId, cursor?.expiresAt ?? Number.MIN_SAFE_INTEGER, cursor?.expiresAt ?? Number.MIN_SAFE_INTEGER, cursor?.id ?? '', limit);
  let issued = 0;
  const notifications: { accountId: number; invoiceId: string; number: string; amount: number }[] = [];
  const create = db.query(`INSERT OR IGNORE INTO invoices
    (id, order_id, account_id, number, amount, status, due_at, period_start, period_end, term_months, invoice_type)
    VALUES (?, ?, ?, ?, ?, 'unpaid', ?, ?, ?, ?, 'service')`);
  const run = db.transaction(() => {
    for (const service of due) {
      // Bughunt24: never issue a renewal invoice for a licensing-held
      // game (payment-time recheck would only wallet-credit it).
      if (service.panel_type === 'game') {
        const cfgRow = db.query<{ provision_config: string | null }, [string]>(
          'SELECT provision_config FROM catalog_products WHERE id = ?',
        ).get(service.order_product_id);
        if (!gspPolicyForEggId(eggIdFromProvisionConfig(cfgRow?.provision_config)).sellable) continue;
      }
      const start = service.expires_at;
      const end = addBillingMonths(start, service.term_months, service.billing_anchor_at);
      const amount = calculateTermCharge(service.monthly_price, service.term_months).finalSubtotal;
      if (!Number.isSafeInteger(amount) || amount < 1) continue;
      const number = `MICA-${new Date(start).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
      // L14: a manual renewal invoice for an overlapping period is
      // already payable — issuing the auto one too double-bills.
      const overlappingOpen = db.query<{ id: string }, [string, number, number]>(`
        SELECT id FROM invoices WHERE order_id = ? AND status = 'unpaid'
          AND COALESCE(invoice_type, 'service') NOT IN ('upgrade', 'topup', 'session', 'session_share')
          AND period_start < ? AND period_end > ? LIMIT 1`,
      ).get(service.order_id, end, start);
      if (overlappingOpen) continue;
      const previous = db.query<{ id: string; number: string; status: string; refunded_at: number | null }, [string, number]>(
        'SELECT id, number, status, refunded_at FROM invoices WHERE order_id = ? AND period_start = ?'
      ).get(service.order_id, start);
      // Money bughunt: a refunded paid invoice for this period also
      // reopens (its UNIQUE(order_id, period_start) row otherwise
      // silently swallows every new invoice and the service expires
      // with auto-renew on). The refund itself stays in the ledger.
      if (previous?.status === 'cancelled' || (previous?.status === 'paid' && previous.refunded_at)) {
        /*
         * Cho mở lại hóa đơn nếu khách bật gia hạn trước ngày hết hạn.
         * Hóa đơn quá hạn đã đóng phải giữ nguyên trạng thái đã hủy.
         */
        if (service.expires_at <= now) continue;
        // L14: reopen with CURRENT amount/period, not the stale snapshot.
        // Money bughunt: reopen must sync term_months/type and clear
        // refund stamps — a cancelled 12-month manual invoice reopened
        // at the 1-month amount previously still granted 12 months.
        db.query(`UPDATE invoices SET status = 'unpaid', due_at = ?, paid_at = NULL, amount = ?,
            period_end = ?, term_months = ?, invoice_type = 'service',
            refunded_at = NULL, refund_note = NULL, refund_destination = NULL,
            diff_credited_amount = 0
          WHERE id = ?`)
          .run(Math.max(start, now + 24 * 60 * 60 * 1000), amount, end, service.term_months, previous.id);
        snapshotInvoicePaymentDetails(db, previous.id);
        // A2: partials received before cancellation may already cover
        // the reopened (possibly cheaper) amount — settle in place
        // instead of reopening an invoice with nothing left to pay.
        const covered = settleInvoiceCoveredByPartials(db, {
          invoiceId: previous.id, actorId: null, now,
          sourceLabel: 'Đã nhận đủ tiền gia hạn (khoản trả một phần trước đó)',
        });
        if (covered) {
          recordServiceEvent(db, service.id, null, 'renewal_invoice', service.status, service.status, `Đã mở lại và chốt hóa đơn gia hạn ${previous.number} bằng khoản đã chuyển trước`, now);
          issued++;
          continue;
        }
        recordServiceEvent(db, service.id, null, 'renewal_invoice', service.status, service.status, `Đã mở lại hóa đơn gia hạn ${previous.number}`, now);
        issued++;
        notifications.push({ accountId: service.account_id, invoiceId: previous.id, number: previous.number, amount });
        continue;
      }
      const invoiceId = randomUUID();
      // L14: scheduler down past lead+grace must not issue an already
      // past-due invoice that the same run cancels (double email):
      // due date gets at least 24h from issue.
      const dueAt = Math.max(start, now + 24 * 60 * 60 * 1000);
      const result = create.run(invoiceId, service.order_id, service.account_id, number, amount, dueAt, start, end, service.term_months);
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
    enqueueCustomerEmailBilingual(item.accountId, `Hóa đơn gia hạn ${item.number}`, `Renewal invoice ${item.number}`, `Hóa đơn gia hạn dịch vụ của bạn đã được tạo. Số tiền: ${new Intl.NumberFormat('vi-VN').format(item.amount)} ₫. Vui lòng thanh toán trước ngày đến hạn hiển thị trong tài khoản.`, `A renewal invoice for your service has been created. Amount: ${new Intl.NumberFormat('en-US').format(item.amount)} VND. Please pay before the due date shown in your account.`, `/customer/invoices/${item.invoiceId}/`);
  }
  const last = due[due.length - 1];
  return {
    issued,
    scanned: due.length,
    nextCursor: last ? { expiresAt: last.expires_at, id: last.id } : cursor,
  };
}

export function issueRenewalInvoices(now = Date.now(), leadDays = 7) {
  let issued = 0;
  let cursor: RenewalCursor = null;
  for (;;) {
    const chunk = issueRenewalInvoicesChunk(now, leadDays, cursor, BILLING_SWEEP_CHUNK);
    issued += chunk.issued;
    cursor = chunk.nextCursor;
    if (chunk.scanned < BILLING_SWEEP_CHUNK) return issued;
  }
}

/** One bounded chunk of stale-invoice cancellation. Cancelled rows
 *  leave the stale set, so no cursor is needed; the caller loops
 *  until a short chunk. expirePendingPayments runs once per full
 *  run in the wrappers, not per chunk. */
function cancelStaleInvoicesChunk(now: number, graceDays: number, limit: number): number {
  const grace = Math.max(1, Math.min(14, graceDays)) * 24 * 60 * 60 * 1000;
  const db = database();
  ensureGatewayLedger(db);
  const run = db.transaction(() => {
    // L3: hoá đơn đơn-coupon hủy ngay khi quá due_at (2h) để nhả lượt
    // coupon; hoá đơn thường giữ ân hạn graceDays như cũ.
    // Bughunt40: a game/code renewal invoice must stay payable
    // through the published restore/export window (default 7 days
    // from expiry, MICAHOST_SNAP_WINDOW_DAYS). Stale-cancelling it at
    // expiry+3d meant paying its QR inside the window only
    // wallet-credited instead of restoring the service. Termination
    // at the window end cancels it; after the window stale rules
    // apply again.
    const snapWindowDaysRaw = Number(process.env.MICAHOST_SNAP_WINDOW_DAYS);
    const snapWindowMs = (Number.isInteger(snapWindowDaysRaw)
      && snapWindowDaysRaw >= 1 && snapWindowDaysRaw <= 90
      ? snapWindowDaysRaw : 7) * 86_400_000;
    const stale = db.query<{ id: string; order_id: string; account_id: number; number: string }, [number, number, number, number, number]>(`
      UPDATE invoices SET status = 'cancelled'
      WHERE id IN (
        SELECT id FROM invoices
        WHERE status = 'unpaid'
          AND (due_at < ?
            OR (due_at < ? AND EXISTS (
              SELECT 1 FROM orders o WHERE o.id = invoices.order_id
                AND o.coupon_code IS NOT NULL AND o.status = 'pending_payment')))
          AND NOT EXISTS (SELECT 1 FROM payments WHERE payments.invoice_id = invoices.id AND payments.status = 'pending')
          AND NOT EXISTS (
            SELECT 1 FROM services s
            WHERE s.order_id = invoices.order_id
              AND s.panel_type IN ('game', 'code')
              AND s.status IN ('active', 'suspended')
              AND COALESCE(invoices.invoice_type, 'service') = 'service'
              AND invoices.period_start >= s.expires_at
              AND s.expires_at <= ?
              AND s.expires_at > ?)
        ORDER BY due_at LIMIT ?
      )
      RETURNING id, order_id, account_id, number
    `).all(now - grace, now, now, now - snapWindowMs, limit);
    return stale.map((invoice) => {
      const service = db.query<{ id: string }, [string]>(
        'SELECT id FROM services WHERE order_id = ?'
      ).get(invoice.order_id);
      if (!service) {
        releaseCouponReservation(db, invoice.order_id);
        db.query(`UPDATE orders SET status = 'cancelled' WHERE id = ?
          AND NOT EXISTS (SELECT 1 FROM services WHERE services.order_id = orders.id)`).run(invoice.order_id);
        const ord = db.query<{ product_id: string }, [string]>(
          'SELECT product_id FROM orders WHERE id = ?').get(invoice.order_id);
        if (ord) restoreWaitlistAfterOrderCancel(invoice.account_id, ord.product_id);
      } else {
        // A3: this cancellation may be the last open invoice keeping a
        // refunded coupon order's slot held — return it (once).
        maybeReturnCouponSlotAfterCancel(db, invoice.order_id);
      }
      // Bughunt34: a partial already received must not be emailed as
      // "no payment being reconciled" — it is swept to the wallet.
      const partialPaidAmount = db.query<{ total: number }, [string]>(
        "SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM gateway_payment_ledger WHERE invoice_id = ? AND disposition = 'partial'",
      ).get(invoice.id)?.total ?? 0;
      return { ...invoice, serviceId: service?.id ?? null, partialPaidAmount };
    });
  });
  const cancelled = run.immediate();
  for (const invoice of cancelled) {
    const path = invoice.serviceId ? `/customer/services/${invoice.serviceId}/` : '/customer/order/';
    const next = invoice.serviceId
      ? 'Mở dịch vụ trong tài khoản nếu bạn muốn tạo hóa đơn gia hạn mới.'
      : 'Mở cửa hàng trong tài khoản nếu bạn vẫn muốn đặt gói dịch vụ.';
    const nextEn = invoice.serviceId
      ? 'Open the service in your account if you want to create a new renewal invoice.'
      : 'Open the store in your account if you still want to order a plan.';
    if (invoice.partialPaidAmount > 0) {
      enqueueCustomerEmailBilingual(invoice.account_id,
        `Hóa đơn ${invoice.number} đã quá hạn — ${new Intl.NumberFormat('vi-VN').format(invoice.partialPaidAmount)} ₫ đã nhận sẽ cộng vào ví`,
        `Invoice ${invoice.number} has expired — ${new Intl.NumberFormat('en-US').format(invoice.partialPaidAmount)} VND received will be credited to your wallet`,
        `Hóa đơn ${invoice.number} đã bị hủy vì quá hạn. Khoản ${new Intl.NumberFormat('vi-VN').format(invoice.partialPaidAmount)} ₫ Micahost đã nhận cho hóa đơn này sẽ được cộng vào ví của bạn để dùng cho lần thanh toán sau. ${next}`,
        `Invoice ${invoice.number} was cancelled because it expired. The ${new Intl.NumberFormat('en-US').format(invoice.partialPaidAmount)} VND Micahost already received for it will be credited to your wallet for your next payment. ${nextEn}`,
        path);
    } else {
      enqueueCustomerEmailBilingual(invoice.account_id, `Hóa đơn ${invoice.number} đã quá hạn`, `Invoice ${invoice.number} has expired`, `Hóa đơn ${invoice.number} đã bị hủy vì quá hạn và không có giao dịch đang đối soát. ${next}`, `Invoice ${invoice.number} was cancelled because it expired with no payment being reconciled. ${nextEn}`, path);
    }
  }
  return cancelled.length;
}

export function cancelStaleInvoices(now = Date.now(), graceDays = 3) {
  expirePendingPayments(now);
  let cancelled = 0;
  for (;;) {
    const chunk = cancelStaleInvoicesChunk(now, graceDays, BILLING_SWEEP_CHUNK);
    cancelled += chunk;
    if (chunk < BILLING_SWEEP_CHUNK) return cancelled;
  }
}

export interface BillingSweepResult {
  issued: number;
  cancelled: number;
  suspended: number;
  expiredPending: number;
  sweptPartials: number;
  coreStopsQueued: number;
}

/** Rotation offset for the suspended core-stop retry set, which does
 *  not shrink as it is processed. In-memory only: a restart simply
 *  re-queues from the oldest expiry, and dispatch dedupes. */
let coreStopRotationOffset = 0;
export const BILLING_CORE_STOP_LIMIT = 500;

/**
 * Async chunked billing sweep used by the scheduler (perf
 * 2026-12-27). Same phases, order and per-row transitions as the
 * sync functions (which admin maintenance/tests still call), but
 * every phase commits in BILLING_SWEEP_CHUNK-sized transactions and
 * yields `yieldMs` between chunks so the web process can take the
 * SQLite write lock and this process can serve HTTP while a
 * post-outage backlog drains. Customer mail and core-power syncs
 * are dispatched through their bounded queues, not awaited here.
 */
export async function runBillingSweepChunked(options: {
  now?: number;
  renewalLeadDays?: number;
  staleInvoiceCancelDays?: number;
  suspendGraceHours?: number;
  chunkSize?: number;
  yieldMs?: number;
  coreStopLimit?: number;
} = {}): Promise<BillingSweepResult> {
  const now = options.now ?? Date.now();
  const chunkSize = Math.max(1, Math.min(1000, Math.trunc(options.chunkSize ?? BILLING_SWEEP_CHUNK)));
  const yieldMs = Math.max(0, options.yieldMs ?? 25);
  const pause = async () => {
    await sweepYield(yieldMs);
    // Bughunt21: bound queued-mail memory under a slow/dead SMTP —
    // chunks produce mail faster than the bounded queue drains.
    // Wait for room, but never stall the sweep indefinitely.
    let waited = 0;
    while (customerEmailQueueDepth() > 5_000 && waited < 60_000) {
      await sweepYield(250);
      waited += 250;
    }
  };

  let issued = 0;
  let cursor: RenewalCursor = null;
  for (;;) {
    const chunk = issueRenewalInvoicesChunk(now, options.renewalLeadDays ?? 7, cursor, chunkSize);
    issued += chunk.issued;
    cursor = chunk.nextCursor;
    if (chunk.scanned < chunkSize) break;
    await pause();
  }

  const expiredPending = await expirePendingPaymentsChunked(now, EXPIRE_PENDING_CHUNK, yieldMs);
  let cancelled = 0;
  for (;;) {
    const chunk = cancelStaleInvoicesChunk(now, options.staleInvoiceCancelDays ?? 3, chunkSize);
    cancelled += chunk;
    if (chunk < chunkSize) break;
    await pause();
  }

  const cutoff = now - Math.max(0, Math.min(720, options.suspendGraceHours ?? 24)) * 3_600_000;
  let suspended = 0;
  for (;;) {
    const chunk = suspendExpiredChunk(now, cutoff, chunkSize);
    suspended += chunk.changed;
    if (chunk.selected < chunkSize || chunk.changed === 0) break;
    await pause();
  }
  for (;;) {
    const chunk = failStaleProvisioningChunk(now, cutoff, chunkSize);
    if (chunk.selected < chunkSize || chunk.changed === 0) break;
    await pause();
  }
  for (;;) {
    const chunk = terminateStaleFailedChunk(now, chunkSize);
    if (chunk.selected < chunkSize || chunk.changed === 0) break;
    await pause();
  }
  // Lifecycle đợt 23: crashed/hung container provisions fail by
  // lease expiry (5m) instead of waiting for expires_at.
  failExpiredProvisionLeases(now);
  const coreStopLimit = Math.max(1, Math.trunc(options.coreStopLimit ?? BILLING_CORE_STOP_LIMIT));
  const firstSlice = dispatchSuspendedCoreStops(cutoff, coreStopLimit, coreStopRotationOffset);
  let coreStopsQueued = firstSlice;
  if (firstSlice < coreStopLimit && coreStopRotationOffset > 0) {
    // Wrapped past the end of the retry set: finish this run from
    // the start so a full rotation still covers every service.
    // Bughunt21: the next offset is the wrapped slice length, not
    // the run total — using the total permanently starved the
    // middle slice (dispatched once, never retried).
    const wrapped = dispatchSuspendedCoreStops(cutoff, coreStopLimit - firstSlice, 0);
    coreStopsQueued += wrapped;
    coreStopRotationOffset = wrapped;
  } else {
    coreStopRotationOffset += firstSlice;
  }

  let sweptPartials = 0;
  for (;;) {
    const chunk = sweepStrandedPartialPaymentsChunk(now, chunkSize);
    sweptPartials += chunk;
    if (chunk < chunkSize) break;
    await pause();
  }

  return { issued, cancelled, suspended, expiredPending, sweptPartials, coreStopsQueued };
}

let scheduler: ReturnType<typeof setInterval> | undefined;
let schedulerTickPromise: Promise<void> | null = null;
let schedulerStopped = false;

export function startShopScheduler(intervalMs = 15 * 60 * 1000, tickOverride?: () => Promise<void>) {
  if (scheduler) return;
  schedulerStopped = false;
  // Perf3: drain sweep mail persisted by a previous process before
  // the first sweep adds more (durable email outbox).
  resumeCustomerEmailQueue();
  let running = false;
  const run = async () => {
    if (running || schedulerStopped) return;
    running = true;
    recordHeartbeat('billing', intervalMs);
    const billingStarted = performance.now();
    try {
      /* Round11 phase isolation: phases used to run in one try, so a
         throw in purge/billing permanently starved schedules and
         terminated-container deletion on every tick (and vice versa).
         Each phase now fails alone; the tick still records error. */
      let phaseFailures = 0;
      const phase = async <T>(name: string, runPhase: () => Promise<T>, fallback: T): Promise<T> => {
        try { return await runPhase(); } catch (error) {
          phaseFailures += 1;
          log.error('billing.phase_failed', { phase: name, err: error });
          return fallback;
        }
      };
      const auto = getAutomationSettings();
      const authRecords = await phase('auth-purge', () => purgeExpiredAuthTokensChunked(), 0);
      const { issued, cancelled, suspended, expiredPending, sweptPartials } =
        await phase('billing-sweep', () => runBillingSweepChunked({
          renewalLeadDays: auto.renewalLeadDays,
          staleInvoiceCancelDays: auto.staleInvoiceCancelDays,
          suspendGraceHours: auto.suspendGraceHours,
        }), { issued: 0, cancelled: 0, suspended: 0, expiredPending: 0, sweptPartials: 0, coreStopsQueued: 0 });
      // M5: slot trống do hết hạn/hủy/hold hết hạn cũng phải báo waitlist,
      // không chỉ khi admin bấm tay hay chấm dứt dịch vụ.
      const notifiedWaitlist = await phase('waitlist', () => notifyWaitlistIfSlotFree(), [] as Awaited<ReturnType<typeof notifyWaitlistIfSlotFree>>);
      // M13: tên miền verified quá 30 ngày được kiểm TXT lại định kỳ.
      await phase('domain-reverify', () => reverifyStaleServiceDomains(), 0);
      const schedules = await phase('server-schedules', () => runDueServerSchedules(), 0);
      // Bughunt59: terminated game/code containers/files leave the
      // node on this tick (bounded, backoff inside the sweep).
      await phase('terminated-delete', async () => { await deleteTerminatedServiceContainers(); }, undefined);
      if (phaseFailures > 0) recordHeartbeatError('billing', intervalMs);
      recordSchedulerRun('billing', phaseFailures > 0 ? 'error' : 'ok', (performance.now() - billingStarted) / 1000);
      if (issued || cancelled || suspended || authRecords || schedules || sweptPartials || expiredPending || notifiedWaitlist.length) log.info('billing.run', { issued, cancelled, suspended, schedules, authRecords, expiredPending, sweptPartials, waitlistNotified: notifiedWaitlist.length });
    } catch (error) {
      recordHeartbeatError('billing', intervalMs);
      recordSchedulerRun('billing', 'error', (performance.now() - billingStarted) / 1000);
      log.error('billing.run_failed', { err: error });
    } finally {
      running = false;
    }
  };
  const tick = () => {
    if (schedulerStopped || schedulerTickPromise) return;
    schedulerTickPromise = (tickOverride ?? run)().finally(() => { schedulerTickPromise = null; });
  };
  tick();
  scheduler = setInterval(tick, intervalMs);
  scheduler.unref?.();
  log.info('billing.scheduler_started');
}

/** Đợt 24 shutdown: stop ticking, resolve once the in-flight billing
 *  tick settles (same pattern as stopBackupScheduler). */
export async function stopShopScheduler(): Promise<void> {
  schedulerStopped = true;
  if (scheduler) clearInterval(scheduler);
  scheduler = undefined;
  await schedulerTickPromise?.catch(() => {});
}

export function listCustomerServices(
  accountId: number,
  opts: { limit?: number; offset?: number } = {},
) {
  const db = database();
  /* Đợt 24: bounded (default newest 200) — this loads on every
     customer page; an account with thousands of services paid the
     full scan + batched lookups per render. */
  const rows = db.query<ShopService & { order_product_id: string }, [number, number, number]>(`SELECT s.*, o.ssh_public_key, o.term_months, o.monthly_price, o.product_id AS order_product_id, (o.product_id = '${demoProductId}' OR o.product_name LIKE 'DEMO %') AS is_demo, COALESCE(pref.auto_renew, 1) AS auto_renew, COALESCE(cp.network_spec, '') AS network_spec, n.nat_public_host AS node_nat_public_host
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN service_preferences pref ON pref.service_id = s.id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    LEFT JOIN infra_nodes n ON n.id = s.infra_node_id
    WHERE s.account_id = ? ORDER BY s.created_at DESC LIMIT ? OFFSET ?`)
    .all(accountId, clampLimit(opts.limit ?? 200, 200, 1000), clampOffset(opts.offset ?? 0));
  if (!rows.length) return [];
  // Bughunt39: batched eligibility + open-invoice truth. Ux12 ran
  // 3-4 queries per service here (session/sleep/catalog), and this
  // list loads on every customer page — a heavy account paid it on
  // every render. Four bounded queries total now, however many
  // services the account has.
  const serviceIds = rows.map((row) => row.id);
  const productIds = [...new Set(rows.map((row) => row.order_product_id))];
  const orderIds = [...new Set(rows.map((row) => row.order_id))];
  const marks = (ids: string[]) => ids.map(() => '?').join(',');
  const tableExists = (name: string) => Boolean(db.query<{ name: string }, [string]>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name));
  const sessionServiceIds = new Set<string>(tableExists('rental_sessions')
    ? db.query<{ service_id: string }, string[]>(
      `SELECT DISTINCT service_id FROM rental_sessions WHERE service_id IN (${marks(serviceIds)})`,
    ).all(...serviceIds).map((row) => row.service_id)
    : []);
  const payByPlayServiceIds = new Set<string>(tableExists('service_sleep_settings')
    ? db.query<{ service_id: string }, string[]>(
      `SELECT service_id FROM service_sleep_settings
       WHERE billing_type = 'pay_by_play' AND service_id IN (${marks(serviceIds)})`,
    ).all(...serviceIds).map((row) => row.service_id)
    : []);
  const provisionConfigByProduct = new Map<string, string | null>(
    db.query<{ id: string; provision_config: string | null }, string[]>(
      `SELECT id, provision_config FROM catalog_products WHERE id IN (${marks(productIds)})`,
    ).all(...productIds).map((row) => [row.id, row.provision_config]),
  );
  // Open invoices mirror the core: createManualRenewalInvoice treats
  // any unpaid non-upgrade/non-topup invoice as the open renewal
  // (different term = dead end, pending payment = refusal), and
  // createPlanUpgradeInvoice cancels a different-target open upgrade.
  type OpenInvoiceRow = {
    id: string; order_id: string; number: string; amount: number;
    invoice_type: string | null; term_months: number | null;
    payment_pending: number; partial_paid_amount: number;
    upgrade_target_product_id: string | null; target_name: string | null;
  };
  ensureGatewayLedger(db);
  const openInvoices = db.query<OpenInvoiceRow, string[]>(`
    SELECT i.id, i.order_id, i.number, i.amount,
      COALESCE(i.invoice_type, 'service') AS invoice_type,
      COALESCE(i.term_months, o.term_months) AS term_months,
      EXISTS(SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.status = 'pending') AS payment_pending,
      COALESCE((SELECT SUM(amount_vnd) FROM gateway_payment_ledger
        WHERE invoice_id = i.id AND disposition = 'partial'), 0) AS partial_paid_amount,
      i.upgrade_target_product_id,
      COALESCE(i.upgrade_target_product_name, cp.name) AS target_name
    FROM invoices i
    JOIN orders o ON o.id = i.order_id
    LEFT JOIN catalog_products cp ON cp.id = i.upgrade_target_product_id
    WHERE i.order_id IN (${marks(orderIds)}) AND i.status = 'unpaid'
      AND COALESCE(i.invoice_type, 'service') NOT IN ('topup', 'session', 'session_share')
    ORDER BY i.period_start DESC`).all(...orderIds);
  const openRenewalByOrder = new Map<string, NonNullable<ShopService['open_renewal_invoice']>>();
  const openUpgradeByOrder = new Map<string, NonNullable<ShopService['open_upgrade_invoice']>>();
  for (const invoice of openInvoices) {
    const remaining = Math.max(0, invoice.amount - invoice.partial_paid_amount);
    if (invoice.invoice_type === 'upgrade') {
      if (!openUpgradeByOrder.has(invoice.order_id)) {
        openUpgradeByOrder.set(invoice.order_id, {
          id: invoice.id, number: invoice.number, amount: invoice.amount,
          remaining_amount: remaining,
          target_product_id: invoice.upgrade_target_product_id,
          target_name: invoice.target_name,
          payment_pending: invoice.payment_pending,
        });
      }
    } else if (!openRenewalByOrder.has(invoice.order_id)) {
      openRenewalByOrder.set(invoice.order_id, {
        id: invoice.id, number: invoice.number, amount: invoice.amount,
        remaining_amount: remaining,
        term_months: invoice.term_months ?? 1,
        payment_pending: invoice.payment_pending,
      });
    }
  }
  // Ux12 + bughunt39: the renewal UI must not offer a monthly invoice
  // the billing core will refuse (session / pay-by-play / free /
  // licensing-held / VPS still waiting for infrastructure).
  return rows.map(({ order_product_id, ...service }) => {
    let renewal_blocked: ShopService['renewal_blocked'] = null;
    if (!service.is_demo) {
      const provisionConfig = provisionConfigByProduct.get(order_product_id);
      let productPayByPlay = false;
      try {
        productPayByPlay = (JSON.parse(provisionConfig ?? '{}') as { billingType?: string })
          .billingType === 'pay_by_play';
      } catch { /* malformed config: monthly (fail closed elsewhere) */ }
      if (service.panel_type === 'vps' && ['active', 'suspended'].includes(service.status)
        && !(service.proxmox_node && service.proxmox_vmid)
        && !(service.docker_container_id && service.infra_node_id)
        && !service.ip_address?.trim()) {
        renewal_blocked = 'provisioning';
      } else if (sessionServiceIds.has(service.id)) {
        renewal_blocked = 'session';
      } else if (payByPlayServiceIds.has(service.id) || productPayByPlay) {
        renewal_blocked = 'pay_by_play';
      } else if ((service.monthly_price ?? 0) === 0) {
        renewal_blocked = 'free';
      } else if (service.panel_type === 'game'
        && !gspPolicyForEggId(eggIdFromProvisionConfig(provisionConfig)).sellable) {
        renewal_blocked = 'licensing';
      }
    }
    return {
      ...service,
      renewal_blocked,
      open_renewal_invoice: service.is_demo ? null : openRenewalByOrder.get(service.order_id) ?? null,
      open_upgrade_invoice: service.is_demo ? null : openUpgradeByOrder.get(service.order_id) ?? null,
    };
  });
}

const SERVICE_ID_RE = /^[a-z0-9][a-z0-9-]{1,79}$/i;
export function isValidServiceId(serviceId: string): boolean {
  return SERVICE_ID_RE.test(serviceId);
}

/** Service hostname with 64 bits of the service id (M10): the old
 *  8-hex (32-bit) form birthday-collides around ~65k services, and the
 *  wake-proxy unique index then made provisioning fail identically on
 *  every retry. Deterministic per service so retries keep the name. */
export function serviceHostname(prefix: string, serviceId: string, domain = 'micahost.local'): string {
  const hex = serviceId.replace(/[^a-f0-9]/gi, '').toLowerCase();
  const slug = hex.length >= 16
    ? hex.slice(0, 16)
    : createHash('sha256').update(serviceId).digest('hex').slice(0, 16);
  return `${prefix}-${slug}.${domain}`;
}

export function getCustomerService(serviceId: string, accountId: number, isAdmin = false) {
  if (!isValidServiceId(serviceId)) return null;
  return database().query<ShopService, [string, number, number, string]>(`SELECT s.*, o.ssh_public_key, COALESCE(cp.network_spec, '') AS network_spec, n.nat_public_host AS node_nat_public_host FROM services s JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    LEFT JOIN infra_nodes n ON n.id = s.infra_node_id
    WHERE s.id = ? AND (? = 1 OR s.account_id = ?) AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'`).get(serviceId, isAdmin ? 1 : 0, accountId, demoProductId) ?? null;
}

/**
 * Bughunt58: egg primary container port for a service, resolved the
 * same way provisioning builds the port list (egg specs primary-first,
 * *_PORT env overrides, admin cfg.port remap, code inbound limits).
 * Inspect responses do not order ports primary-first, so address
 * surfaces use this (plus the persisted assigned host port) to pick
 * the main allocation instead of the smallest extra port.
 */
export function primaryContainerPortForService(serviceId: string): number | null {
  if (!isValidServiceId(serviceId)) return null;
  const row = database().query<{ panel_type: string; provision_config: string | null }, [string]>(`
    SELECT s.panel_type, cp.provision_config
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE s.id = ?`).get(serviceId);
  if (!row) return null;
  let cfg: ProductProvisionConfig = {};
  try { cfg = sanitizeProvisionConfig(JSON.parse(row.provision_config ?? '{}')) ?? {}; } catch { cfg = {}; }
  const env: Record<string, string> = {};
  for (const entry of (cfg.env ?? '').split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean)) {
    const eq = entry.indexOf('=');
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  if (cfg.environmentJson) {
    try {
      const parsed = JSON.parse(cfg.environmentJson) as Record<string, unknown>;
      for (const [key, value] of Object.entries(parsed)) {
        if (!(key in env) && (typeof value === 'string' || typeof value === 'number')) {
          env[key] = String(value);
        }
      }
    } catch { /* sanitized on save */ }
  }
  if (row.panel_type === 'code') {
    const egg = codeEggById(cfg.codeEggId);
    if (!egg) return null;
    const limits = buildCodeContainerLimits(egg, codeTier(cfg.codeTier), cfg.port);
    if (!limits.publishPort) return null;
    const provision = buildAgentEggProvision({
      fullEgg: egg,
      fallback: { id: 'micahost-code', name: 'code', image: 'x', startup: '' },
      image: 'x', env, exposedPort: limits.publishPort,
      allowInbound: eggAllowsInbound(egg),
    });
    return provision.ports[0]?.containerPort ?? limits.publishPort;
  }
  const egg = gameEggById(cfg.eggId);
  if (!egg) return cfg.port ?? null;
  const provision = buildAgentEggProvision({
    fullEgg: egg,
    fallback: { id: 'micahost-game', name: 'game', image: 'x', startup: '' },
    image: 'x', env, exposedPort: cfg.port, allowInbound: true,
  });
  return provision.ports[0]?.containerPort ?? null;
}

/** Bughunt58: keep the persisted assigned port in step with the live
 *  primary mapping (container recreated outside the shop changed it;
 *  session/wake/subdomain read the persisted value). */
export function syncPublishedHostPort(serviceId: string, hostPort: number | null | undefined): void {
  if (!isValidServiceId(serviceId)) return;
  if (!hostPort || !Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65_535) return;
  try {
    database().query(
      'UPDATE services SET published_host_port = ? WHERE id = ? AND (published_host_port IS NULL OR published_host_port <> ?)',
    ).run(hostPort, serviceId, hostPort);
  } catch { /* column added by migration; best-effort */ }
}

export function listCustomerServiceEvents(serviceId: string, accountId: number) {
  if (!isValidServiceId(serviceId)) return [];
  return database().query<ServiceEvent, [string, number]>(`
    SELECT e.*, a.role AS actor_role FROM service_events e
    JOIN services s ON s.id = e.service_id
    LEFT JOIN accounts a ON a.id = e.actor_account_id
    WHERE e.service_id = ? AND s.account_id = ?
    ORDER BY e.created_at DESC, e.id DESC LIMIT 20
  `).all(serviceId, accountId);
}

export function listAdminServiceEvents(serviceId: string) {
  if (!isValidServiceId(serviceId)) return [];
  return database().query<ServiceEvent, [string]>(`
    SELECT e.*, a.role AS actor_role FROM service_events e
    LEFT JOIN accounts a ON a.id = e.actor_account_id
    WHERE e.service_id = ? ORDER BY e.created_at DESC, e.id DESC LIMIT 20
  `).all(serviceId);
}

export function createExpiredRenewalInvoice(serviceId: string, accountId: number) {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
  if (!isCheckoutAvailable()) throw new Error('checkout unavailable');

  const db = database();
  const now = Date.now();
  const run = db.transaction(() => {
    const service = db.query<ShopService & { account_id: number; term_months: number; monthly_price: number; product_id: string }, [string, number, string]>(`
      SELECT s.*, o.account_id, o.term_months, o.monthly_price, o.product_id
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ? AND o.account_id = ? AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
    `).get(serviceId, accountId, demoProductId);
    if (!service || !['active', 'suspended'].includes(service.status) || service.expires_at > now) throw new Error('service unavailable');
    // M1 (bughunt13): session / pay-by-play services never get a monthly
    // renewal invoice (double billing / resurrecting a swept session).
    const nonMonthly = nonMonthlyBillingReason(db, serviceId, service.product_id);
    if (nonMonthly === 'session') throw new Error('Dịch vụ buổi chơi gia hạn qua trang buổi chơi, không qua hóa đơn tháng.');
    if (nonMonthly === 'pay_by_play') throw new Error('Gói trả theo giờ chơi không có phí tháng nên không cần gia hạn; nạp ví để chơi tiếp.');
    // Bughunt24: no new renewal money for a licensing-held game; the
    // paid term runs out and the customer keeps their wallet balance.
    if (service.panel_type === 'game') {
      const cfgRow = db.query<{ provision_config: string | null }, [string]>(
        'SELECT provision_config FROM catalog_products WHERE id = ?',
      ).get(service.product_id);
      if (!gspPolicyForEggId(eggIdFromProvisionConfig(cfgRow?.provision_config)).sellable) {
        throw new Error('Game này chưa mở bán vì đang chờ xác nhận quyền bán từ nhà phát hành nên chưa gia hạn được. Dịch vụ giữ nguyên hạn đã trả.');
      }
    }
    if (service.monthly_price === 0) throw new Error('Gói Free không gia hạn được; nâng lên gói trả tiền trong trang dịch vụ để giữ dữ liệu.');
    if (service.panel_type === 'vps' && (!service.proxmox_node || !service.proxmox_vmid) && !(service.docker_container_id && service.infra_node_id) && !service.ip_address) {
      throw new Error('VPS đang chờ khởi tạo xong nên chưa thể gia hạn.');
    }

    const open = db.query<{ id: string; number: string; amount: number }, [string]>(`
      SELECT id, number, amount FROM invoices
      WHERE order_id = ? AND status = 'unpaid'
        AND COALESCE(invoice_type, 'service') NOT IN ('upgrade', 'topup', 'session', 'session_share')
      ORDER BY period_start DESC LIMIT 1
    `).get(service.order_id);
    if (open) return { ...open, created: false };

    const latest = db.query<{ period_start: number }, [string]>(
      'SELECT period_start FROM invoices WHERE order_id = ? ORDER BY period_start DESC LIMIT 1'
    ).get(service.order_id);
    const start = Math.max(now, service.expires_at, (latest?.period_start ?? 0) + 1);
    const end = addBillingMonths(start, service.term_months, start);
    const amount = calculateTermCharge(service.monthly_price, service.term_months).finalSubtotal;
    if (!Number.isSafeInteger(amount) || amount < 1) throw new Error('invalid amount');

    const id = randomUUID();
    const number = `MICA-${new Date(start).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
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
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
  const db = database();
  const run = db.transaction(() => {
    const service = db.query<{ order_id: string; status: string; expires_at: number; panel_type: string; proxmox_node: string | null; proxmox_vmid: number | null; docker_container_id: string | null; infra_node_id: string | null; ip_address: string | null; product_id: string; product_name: string }, [string, number]>(`
      SELECT s.order_id, s.status, s.expires_at, s.panel_type, s.proxmox_node, s.proxmox_vmid, s.docker_container_id, s.infra_node_id, s.ip_address, o.product_id, o.product_name
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ? AND s.account_id = ?
    `).get(serviceId, accountId);
    if (!service || !['active', 'suspended'].includes(service.status) || isLegacyDemoProduct(service.product_id, service.product_name)) throw new Error('service unavailable');
    // M1 (bughunt13): auto-renewal is meaningless (and a double-bill risk)
    // for session / pay-by-play services.
    if (enabled) {
      const nonMonthly = nonMonthlyBillingReason(db, serviceId, service.product_id);
      if (nonMonthly === 'session') throw new Error('Dịch vụ buổi chơi không dùng gia hạn tự động theo tháng.');
      if (nonMonthly === 'pay_by_play') throw new Error('Gói trả theo giờ chơi không có phí tháng nên không bật gia hạn tự động được.');
    }
    if (enabled && service.panel_type === 'vps' && (!service.proxmox_node || !service.proxmox_vmid) && !(service.docker_container_id && service.infra_node_id) && !service.ip_address) {
      throw new Error('VPS đang chờ khởi tạo xong nên chưa thể bật gia hạn tự động.');
    }

    const now = Date.now();
    if (!enabled) {
      /* Cancel every open renewal/service invoice (auto-issued and
         manual), not just the first — a leftover payable renewal would
         surprise-charge a customer who turned auto-renew off. Upgrade
         and topup invoices are separate purchases and stay. */
      const renewals = db.query<{ id: string; number: string; payment_pending: number }, [string]>(`
        SELECT i.id, i.number, EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.status = 'pending') AS payment_pending
        FROM invoices i
        WHERE i.order_id = ? AND i.status = 'unpaid'
          AND COALESCE(i.invoice_type, 'service') NOT IN ('upgrade', 'topup', 'session', 'session_share')
        ORDER BY i.period_start
      `).all(service.order_id);
      if (renewals.some((renewal) => renewal.payment_pending)) throw new Error('payment pending');
      for (const renewal of renewals) {
        db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'").run(renewal.id);
        recordServiceEvent(db, serviceId, accountId, 'renewal_invoice', null, null, `Đã hủy hóa đơn gia hạn ${renewal.number}`, now);
      }
    }

    db.query(`INSERT INTO service_preferences (service_id, auto_renew, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(service_id) DO UPDATE SET auto_renew = excluded.auto_renew, updated_at = excluded.updated_at`)
      .run(serviceId, enabled ? 1 : 0, now);
  });
  run.immediate();
  // Round6: cancelling the open renewal strands any gateway partial
  // already received for it — credit it to the wallet now (with the
  // sweep's email), not at the next billing tick.
  if (!enabled) sweepStrandedPartialPayments();
}

export interface AdminCommerceSummary {
  catalogTotal: number;
  catalogEnabledOrderable: number;
  ordersTotal: number;
  ordersPendingPayment: number;
  invoicesTotal: number;
  invoicesPendingPaymentCount: number;
  invoicesPendingPaymentAmount: number;
  invoicesPaidCount: number;
  invoicesPaidRevenue: number;
  invoicesOverdueCount: number;
  servicesTotal: number;
  servicesActive: number;
  servicesFailed: number;
  servicesPending: number;
  servicesProvisioning: number;
  servicesExpiredActive: number;
  servicesGame: number;
  servicesHosting: number;
  servicesVps: number;
  servicesActionBadge: number;
}

/**
 * COUNT/SUM aggregates for the admin sidebar badge + dashboard stats
 * (perf 2026-12-27). Previously every admin section loaded the full
 * commerce datasets (orders/invoices/attempts/services, 1,000 rows
 * each) just to derive these numbers in Workspace.astro. Definitions
 * mirror those derivations exactly (non-demo rows; invoice
 * payment_status = latest payment), except counts are no longer
 * capped by the 1,000-row list limit. Staff-bit gating is the
 * caller's job: pass false (or omit) for datasets the staff member
 * cannot see and those fields stay zero, as with the old empty lists.
 */
export function adminCommerceSummary(
  now: number,
  // Bughunt21: fail closed — no default-all access. Callers must
  // pass the staff-bit gating explicitly.
  access: { catalog?: boolean; billing?: boolean; services?: boolean } = {},
): AdminCommerceSummary {
  const db = database();
  const summary: AdminCommerceSummary = {
    catalogTotal: 0, catalogEnabledOrderable: 0,
    ordersTotal: 0, ordersPendingPayment: 0,
    invoicesTotal: 0, invoicesPendingPaymentCount: 0, invoicesPendingPaymentAmount: 0,
    invoicesPaidCount: 0, invoicesPaidRevenue: 0, invoicesOverdueCount: 0,
    servicesTotal: 0, servicesActive: 0, servicesFailed: 0, servicesPending: 0,
    servicesProvisioning: 0, servicesExpiredActive: 0, servicesGame: 0,
    servicesHosting: 0, servicesVps: 0, servicesActionBadge: 0,
  };
  // Demo exclusion as a tiny NOT IN set instead of joining orders
  // per row (the join + correlated latest-payment subqueries made
  // this aggregate ~57ms on the seeded DB). Perf3: resolve the demo
  // order ids once per call and inline them as parameters — the
  // subquery form rescanned orders (no product_id index) for each of
  // the three aggregates, and with zero demo orders (the production
  // norm) the exclusion clause disappears entirely.
  // Bughunt23: probe with a LIMIT — inlining an unbounded legacy
  // DEMO order set would build a giant placeholder list (and a
  // per-row NOT IN scan) on every summary recompute. Past the
  // threshold, fall back to the pre-perf3 subquery form.
  const DEMO_INLINE_MAX = 500;
  const demoProbe = (access.billing || access.services)
    ? db.query<{ id: string }, [number]>(
      `SELECT id FROM orders WHERE product_id = '${demoProductId}' OR product_name LIKE 'DEMO %' LIMIT ?`,
    ).all(DEMO_INLINE_MAX + 1).map((row) => row.id)
    : [];
  const demoInline = demoProbe.length <= DEMO_INLINE_MAX;
  const demoOrderIds = demoInline ? demoProbe : [];
  const demoExclusion = (column: string) => !demoInline
    ? `${column} NOT IN (SELECT id FROM orders WHERE product_id = '${demoProductId}' OR product_name LIKE 'DEMO %')`
    : demoOrderIds.length
      ? `${column} NOT IN (${demoOrderIds.map(() => '?').join(', ')})`
      : '1 = 1';
  if (access.catalog) {
    const rows = db.query<CatalogRow, [string, string]>(
      "SELECT * FROM catalog_products WHERE id NOT IN (?, ?) AND name NOT LIKE 'DEMO %'",
    ).all(demoProductId, walletTopupProductId);
    summary.catalogTotal = rows.length;
    summary.catalogEnabledOrderable = rows
      .map((row) => product(row))
      .filter((item) => item.enabled === 1 && isCatalogProductOrderable(item)
        && item.monthly_price !== null && item.monthly_price > 0 && item.locations.length > 0)
      .length;
  }
  if (access.billing) {
    const orders = db.query<{ total: number; pending: number }, []>(`
      SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status = 'pending_payment' THEN 1 ELSE 0 END), 0) AS pending
      FROM orders
      WHERE product_id <> '${demoProductId}' AND product_name NOT LIKE 'DEMO %'`).get();
    summary.ordersTotal = orders?.total ?? 0;
    summary.ordersPendingPayment = orders?.pending ?? 0;
    const invoices = db.query<{
      total: number; paid_count: number; paid_revenue: number; overdue_count: number;
    }, [number, ...string[]]>(`
      SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status = 'paid' AND refunded_at IS NULL THEN 1 ELSE 0 END), 0) AS paid_count,
        COALESCE(SUM(CASE WHEN status = 'paid' AND refunded_at IS NULL THEN amount ELSE 0 END), 0) AS paid_revenue,
        COALESCE(SUM(CASE WHEN status = 'unpaid' AND due_at < ? AND NOT EXISTS (
          SELECT 1 FROM payments p WHERE p.invoice_id = invoices.id AND p.status = 'pending'
            AND NOT EXISTS (SELECT 1 FROM payments p2 WHERE p2.invoice_id = invoices.id
              AND (p2.created_at > p.created_at
                OR (p2.created_at = p.created_at AND p2.rowid > p.rowid)))
        ) THEN 1 ELSE 0 END), 0) AS overdue_count
      FROM invoices WHERE ${demoExclusion('order_id')}`).get(now, ...demoOrderIds);
    summary.invoicesTotal = invoices?.total ?? 0;
    summary.invoicesPaidCount = invoices?.paid_count ?? 0;
    summary.invoicesPaidRevenue = invoices?.paid_revenue ?? 0;
    summary.invoicesOverdueCount = invoices?.overdue_count ?? 0;
    // Latest-payment-pending, driven from the (small) pending set.
    const pending = db.query<{ count: number; amount: number }, string[]>(`
      SELECT COUNT(*) AS count, COALESCE(SUM(i.amount), 0) AS amount
      FROM payments p JOIN invoices i ON i.id = p.invoice_id
      WHERE p.status = 'pending' AND ${demoExclusion('i.order_id')}
        AND NOT EXISTS (SELECT 1 FROM payments p2 WHERE p2.invoice_id = p.invoice_id
          AND (p2.created_at > p.created_at
            OR (p2.created_at = p.created_at AND p2.rowid > p.rowid)))`).get(...demoOrderIds);
    summary.invoicesPendingPaymentCount = pending?.count ?? 0;
    summary.invoicesPendingPaymentAmount = pending?.amount ?? 0;
  }
  if (access.services) {
    const services = db.query<{
      total: number; active: number; failed: number; pending: number;
      provisioning: number; expired_active: number; game: number;
      hosting: number; vps: number; action_badge: number;
    }, [number, number, ...string[]]>(`
      SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status = 'active' AND expires_at > ? THEN 1 ELSE 0 END), 0) AS active,
        COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
        COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
        COALESCE(SUM(CASE WHEN status = 'provisioning' THEN 1 ELSE 0 END), 0) AS provisioning,
        COALESCE(SUM(CASE WHEN status = 'active' AND expires_at <= ? THEN 1 ELSE 0 END), 0) AS expired_active,
        COALESCE(SUM(CASE WHEN panel_type = 'game' THEN 1 ELSE 0 END), 0) AS game,
        COALESCE(SUM(CASE WHEN panel_type = 'web' THEN 1 ELSE 0 END), 0) AS hosting,
        COALESCE(SUM(CASE WHEN kind = 'vps' THEN 1 ELSE 0 END), 0) AS vps,
        COALESCE(SUM(CASE WHEN status IN ('failed', 'pending', 'provisioning') THEN 1 ELSE 0 END), 0) AS action_badge
      FROM services WHERE ${demoExclusion('order_id')}`).get(now, now, ...demoOrderIds);
    summary.servicesTotal = services?.total ?? 0;
    summary.servicesActive = services?.active ?? 0;
    summary.servicesFailed = services?.failed ?? 0;
    summary.servicesPending = services?.pending ?? 0;
    summary.servicesProvisioning = services?.provisioning ?? 0;
    summary.servicesExpiredActive = services?.expired_active ?? 0;
    summary.servicesGame = services?.game ?? 0;
    summary.servicesHosting = services?.hosting ?? 0;
    summary.servicesVps = services?.vps ?? 0;
    summary.servicesActionBadge = services?.action_badge ?? 0;
  }
  return summary;
}

/**
 * TTL-cached summary for admin page renders (perf3 2026-12-27): the
 * aggregate is ~15ms on the seeded DB and runs on every admin
 * section for the sidebar badge + dashboard stats. Badge/stat lag
 * of up to the TTL after a payment review is acceptable (the
 * invoices/orders sections themselves always read live rows); the
 * uncached function stays the exact derivation for tests/callers
 * that need fresh numbers. Keyed by the access-bit combination so
 * a limited staff member never sees a full-admin cached summary.
 */
const adminSummaryCache = new Map<string, { at: number; value: AdminCommerceSummary }>();
export function adminCommerceSummaryCached(
  now: number,
  access: { catalog?: boolean; billing?: boolean; services?: boolean } = {},
  ttlMs = 10_000,
): AdminCommerceSummary {
  const key = `${access.catalog ? 1 : 0}${access.billing ? 1 : 0}${access.services ? 1 : 0}`;
  const hit = adminSummaryCache.get(key);
  // Bughunt23: hand out copies — returning the cached object let any
  // caller mutation poison the summary for every later reader.
  if (hit && now - hit.at < ttlMs && now >= hit.at) return { ...hit.value };
  const value = adminCommerceSummary(now, access);
  adminSummaryCache.set(key, { at: now, value });
  return { ...value };
}

/**
 * Recent service-event history for the admin services page, batched
 * (perf 2026-12-27): previously one listAdminServiceEvents query per
 * service (1,000 queries) and every service with events rendered.
 * Returns the most recently active `limitServices` services with up
 * to 6 events each, newest activity first.
 */
export function listRecentAdminServiceHistory(limitServices = 20) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limitServices) || 20));
  // Bughunt21: pick the most recently active services first, then
  // cap events per service in SQL — a flat LIMIT over newest events
  // let one chatty service (core-sync retries) starve every other
  // service out of the history entirely.
  const rows = database().query<{
    service_id: string; product_name: string; location: string; email: string;
    is_demo: number; event_type: string; note: string; created_at: number;
    actor_role: string | null;
  }, [number]>(`
    WITH recent_services AS (
      SELECT service_id, MAX(created_at) AS last_at, MAX(id) AS last_id
      FROM service_events GROUP BY service_id
      ORDER BY last_at DESC, last_id DESC LIMIT ?
    ), ranked AS (
      SELECT e.*, ROW_NUMBER() OVER (
        PARTITION BY e.service_id ORDER BY e.created_at DESC, e.id DESC
      ) AS rn
      FROM service_events e
      JOIN recent_services rs ON rs.service_id = e.service_id
    )
    SELECT s.id AS service_id, s.product_name, s.location, a.email,
      (o.product_id = '${demoProductId}' OR o.product_name LIKE 'DEMO %') AS is_demo,
      e.event_type, e.note, e.created_at, actor.role AS actor_role
    FROM ranked e
    JOIN services s ON s.id = e.service_id
    JOIN orders o ON o.id = s.order_id
    JOIN accounts a ON a.id = s.account_id
    LEFT JOIN accounts actor ON actor.id = e.actor_account_id
    WHERE e.rn <= 6
    ORDER BY e.created_at DESC, e.id DESC`).all(safeLimit);
  const byService = new Map<string, {
    serviceId: string; productName: string; location: string; email: string;
    isDemo: boolean; events: { note: string; createdAt: number; actorRole: string | null }[];
  }>();
  for (const row of rows) {
    let entry = byService.get(row.service_id);
    if (!entry) {
      if (byService.size >= safeLimit) continue;
      entry = {
        serviceId: row.service_id, productName: row.product_name,
        location: row.location, email: row.email, isDemo: row.is_demo === 1, events: [],
      };
      byService.set(row.service_id, entry);
    }
    if (entry.events.length < 6) {
      entry.events.push({ note: row.note, createdAt: row.created_at, actorRole: row.actor_role });
    }
  }
  return [...byService.values()];
}

const adminServiceSelect = `SELECT s.*, a.email, o.ssh_public_key, o.ptero_databases, o.ptero_allocations, o.ptero_backups, COALESCE(cp.network_spec, '') AS network_spec, cp.product_code AS product_code, (o.product_id = '${demoProductId}' OR o.product_name LIKE 'DEMO %') AS is_demo,
    (SELECT status FROM proxmox_provision_jobs p WHERE p.service_id = s.id ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1) AS provision_job_status,
    (SELECT phase FROM proxmox_provision_jobs p WHERE p.service_id = s.id ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1) AS provision_job_phase,
    (SELECT task_id FROM proxmox_provision_jobs p WHERE p.service_id = s.id ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1) AS provision_task_id,
    (SELECT error FROM proxmox_provision_jobs p WHERE p.service_id = s.id ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1) AS provision_error, n.nat_public_host AS node_nat_public_host
    FROM services s JOIN accounts a ON a.id = s.account_id JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    LEFT JOIN infra_nodes n ON n.id = s.infra_node_id`;

export function listAdminServices(limit = 1000, filter: AdminListFilter = {}) {
  const db = database();
  const safeLimit = clampLimit(limit, 1000, 5000);
  // Round7: search/status in SQL BEFORE the limit (pending-first
  // order hid newer active services past the slice from admin
  // search, CSV export and detail/action lookups).
  const where: string[] = [];
  const params: Array<string | number> = [];
  const status = (filter.status ?? 'all').trim();
  const now = Date.now();
  if (status && status !== 'all') {
    where.push(`(o.product_id <> '${demoProductId}' AND o.product_name NOT LIKE 'DEMO %')`);
    if (status === 'expired') {
      where.push("s.status = 'active' AND s.expires_at <= ?");
      params.push(now);
    } else if (status === 'active') {
      where.push("s.status = 'active' AND s.expires_at > ?");
      params.push(now);
    } else if (status === 'expiring') {
      where.push("s.status = 'active' AND s.expires_at > ? AND s.expires_at <= ?");
      params.push(now, now + 7 * 86_400_000);
    } else if (status === 'provisioning') {
      where.push("s.status IN ('pending', 'provisioning')");
    } else {
      where.push('s.status = ?');
      params.push(status);
    }
  }
  if (filter.query?.trim()) {
    ensureSearchFoldFunction(db);
    const like = foldedLikeContains(filter.query);
    where.push(`(mica_fold(s.id) LIKE ? ESCAPE '\\' OR mica_fold(s.order_id) LIKE ? ESCAPE '\\'
      OR mica_fold(a.email) LIKE ? ESCAPE '\\' OR mica_fold(s.product_name) LIKE ? ESCAPE '\\'
      OR mica_fold(cp.product_code) LIKE ? ESCAPE '\\' OR mica_fold(s.display_name) LIKE ? ESCAPE '\\'
      OR mica_fold(s.location) LIKE ? ESCAPE '\\' OR mica_fold(s.ip_address) LIKE ? ESCAPE '\\'
      OR mica_fold(s.hostname) LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like, like, like, like, like, like);
  }
  return db.query<ShopService, Array<string | number>>(`${adminServiceSelect}
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY CASE s.status WHEN 'pending' THEN 0 WHEN 'provisioning' THEN 1 ELSE 2 END, s.created_at, s.rowid LIMIT ?`)
    .all(...params, safeLimit);
}

/** Round7: targeted lookup — admin actions/details must never scan
 *  the capped list and miss a service past the window. */
export function getAdminServiceById(serviceId: string): ShopService | null {
  if (!serviceId) return null;
  return database().query<ShopService, [string]>(
    `${adminServiceSelect} WHERE s.id = ? LIMIT 1`,
  ).get(serviceId) ?? null;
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
  const ipAddress = canonicalIpAddress(fields.ipAddress);
  const managementUrl = fields.managementUrl.trim();
  const sshUsername = (fields.sshUsername ?? '').trim().toLowerCase();
  const sshPortText = String(fields.sshPort ?? '').trim();
  const sshPort = sshPortText ? Number(sshPortText) : null;
  const proxmoxNode = (fields.proxmoxNode ?? '').trim().toLowerCase();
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
  if (proxmoxNode && !proxmoxVmidText) throw new Error('incomplete Proxmox mapping');
  if (proxmoxNode && !/^[a-z0-9_.-]{1,64}$/i.test(proxmoxNode)) throw new Error('invalid Proxmox node');
  if (proxmoxVmidText && (!Number.isInteger(proxmoxVmid) || proxmoxVmid! < 100 || proxmoxVmid! > 999999999)) throw new Error('invalid Proxmox VMID');
  if (dockerContainerId && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(dockerContainerId)) throw new Error('invalid Docker container ID');
  if (dockerImage.length > 180 || /[\u0000-\u001f]/.test(dockerImage)) throw new Error('invalid Docker image');
  if (infraNodeId && !/^[0-9a-f-]{36}$/i.test(infraNodeId)) throw new Error('invalid infra node');

  const infraDriver = rawDriver === 'mica-agent'
    ? 'mica-agent'
    : rawDriver === 'docker' || (rawDriver !== 'proxmox' && rawDriver !== 'manual' && dockerContainerId)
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


/* ------------------------------------------------------------------ */
/* Lifecycle đợt 23: resource cleanup queue (quarantine)               */
/*                                                                     */
/* Termination and failed provisioning used to free the VM/container/ */
/* IP/NAT identity immediately while the machine still existed with   */
/* the old customer's data — the identity could be re-attached to a   */
/* new customer and the old sweep could then delete the new           */
/* customer's container. Now every destroy goes through               */
/* resource_cleanup_jobs: while a job is pending the identity/IP/NAT  */
/* stays quarantined (assert + allocators below treat it as busy)     */
/* and only the billing sweep releases it after a confirmed destroy   */
/* (or 404). Web/DirectAdmin services have no VM/container identity   */
/* to destroy and no delete API: they enqueue nothing and keep the     */
/* legacy immediate-release behaviour (residual, by design).          */
/* ------------------------------------------------------------------ */

export interface ResourceCleanupJobInput {
  serviceId?: string | null;
  kind: 'vm' | 'container';
  infraNodeId?: string | null;
  proxmoxNode?: string | null;
  vmid?: number | null;
  containerId?: string | null;
  containerName?: string | null;
  ipAddress?: string | null;
  /** Delay before the sweep may destroy (terminate grace window). */
  delayMs?: number;
}

/** MICAHOST_TERMINATE_CLEANUP_DELAY_HOURS (default 0): grace window
 *  between termination and the actual destroy, e.g. for a customer
 *  who terminated by mistake. Identity stays quarantined meanwhile. */
export function terminateCleanupDelayMs(): number {
  const raw = Number(process.env.MICAHOST_TERMINATE_CLEANUP_DELAY_HOURS ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(raw, 24 * 90) * 3_600_000;
}

/** Insert a pending cleanup job (deduped against an identical pending
 *  identity). Must run inside the caller's transaction when the
 *  enqueue has to commit atomically with a status transition.
 *  Returns the job id, or null when there is no destroyable identity. */
export function enqueueResourceCleanup(
  db: ReturnType<typeof database>,
  input: ResourceCleanupJobInput,
  now = Date.now(),
): string | null {
  const proxmoxNode = (input.proxmoxNode ?? '').trim().toLowerCase() || null;
  const vmid = input.vmid && Number.isInteger(input.vmid) ? input.vmid : null;
  const containerId = (input.containerId ?? '').trim() || null;
  const containerName = (input.containerName ?? '').trim() || null;
  const infraNodeId = (input.infraNodeId ?? '').trim() || null;
  const ipAddress = input.ipAddress ? canonicalIpAddress(input.ipAddress) || null : null;
  if (input.kind === 'vm' && (!proxmoxNode || !vmid)) return null;
  if (input.kind === 'container' && !containerId && !containerName) return null;
  const existing = input.kind === 'vm'
    ? db.query<{ id: string }, [string, number]>(
        `SELECT id FROM resource_cleanup_jobs
          WHERE status = 'pending' AND kind = 'vm'
            AND LOWER(proxmox_node) = ? AND vmid = ? LIMIT 1`,
      ).get(proxmoxNode!, vmid!)
    : db.query<{ id: string }, [string | null, string | null, string | null, string | null, string | null, string | null]>(
        `SELECT id FROM resource_cleanup_jobs
          WHERE status = 'pending' AND kind = 'container'
            AND ((? IS NOT NULL AND container_id = ?) OR (? IS NOT NULL AND container_name = ?))
            AND (infra_node_id IS NULL OR ? IS NULL OR infra_node_id = ?)
          LIMIT 1`,
      ).get(containerId, containerId, containerName, containerName, infraNodeId, infraNodeId);
  if (existing) {
    // Fill in anything the first enqueue did not know (IP/service).
    db.query(`UPDATE resource_cleanup_jobs
      SET service_id = COALESCE(service_id, ?), ip_address = COALESCE(ip_address, ?),
          infra_node_id = COALESCE(infra_node_id, ?), container_id = COALESCE(container_id, ?),
          container_name = COALESCE(container_name, ?), updated_at = ?
      WHERE id = ? AND status = 'pending'`)
      .run(input.serviceId ?? null, ipAddress, infraNodeId, containerId, containerName, now, existing.id);
    return existing.id;
  }
  const id = randomUUID();
  const retryAfter = now + Math.max(0, Math.trunc(input.delayMs ?? 0));
  db.query(`INSERT INTO resource_cleanup_jobs
    (id, service_id, kind, infra_node_id, proxmox_node, vmid, container_id,
     container_name, ip_address, status, attempts, retry_after, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`)
    .run(id, input.serviceId ?? null, input.kind, infraNodeId, proxmoxNode, vmid,
      containerId, containerName, ipAddress, retryAfter, now, now);
  return id;
}

/** Enqueue destroy jobs for every identity a terminating service
 *  holds (VM and/or container), quarantining its IP with them.
 *  Returns how many jobs were enqueued; 0 = nothing destroyable
 *  (e.g. web/DirectAdmin — legacy immediate IP release applies). */
export function enqueueTerminationCleanup(
  db: ReturnType<typeof database>,
  serviceId: string,
  now = Date.now(),
): number {
  const svc = db.query<{
    proxmox_node: string | null; proxmox_vmid: number | null;
    docker_container_id: string | null; infra_node_id: string | null;
    ip_address: string | null;
  }, [string]>(
    `SELECT proxmox_node, proxmox_vmid, docker_container_id, infra_node_id, ip_address
       FROM services WHERE id = ?`,
  ).get(serviceId);
  if (!svc) return 0;
  // A pool IP allocated for an in-flight provision may not be on the
  // service row yet; quarantine that address too.
  const ipAddress = svc.ip_address ?? db.query<{ ip_address: string }, [string]>(
    "SELECT ip_address FROM ip_pool WHERE service_id = ? AND status = 'assigned' LIMIT 1",
  ).get(serviceId)?.ip_address ?? null;
  const delayMs = terminateCleanupDelayMs();
  let enqueued = 0;
  if (svc.proxmox_node && svc.proxmox_vmid) {
    if (enqueueResourceCleanup(db, {
      serviceId, kind: 'vm', proxmoxNode: svc.proxmox_node, vmid: svc.proxmox_vmid,
      infraNodeId: svc.infra_node_id, ipAddress, delayMs,
    }, now)) enqueued += 1;
  }
  // A Proxmox job still in flight may be cloning a VM the service
  // row does not point at yet (rebuild target / crash before attach):
  // quarantine that VMID too, it must not survive termination.
  const runningJobs = db.query<{ node: string; vmid: number }, [string]>(
    `SELECT node, vmid FROM proxmox_provision_jobs
      WHERE service_id = ? AND status IN ('starting', 'running')`,
  ).all(serviceId);
  for (const job of runningJobs) {
    if (enqueueResourceCleanup(db, {
      serviceId, kind: 'vm', proxmoxNode: job.node, vmid: job.vmid,
      ipAddress, delayMs,
    }, now)) enqueued += 1;
  }
  if (svc.docker_container_id) {
    if (enqueueResourceCleanup(db, {
      serviceId, kind: 'container', infraNodeId: svc.infra_node_id,
      containerId: svc.docker_container_id, ipAddress, delayMs,
    }, now)) enqueued += 1;
  }
  return enqueued;
}

/** Bughunt provision: one physical VM/container/IP must never be the
 *  identity of two live services (both could power/reinstall/delete
 *  the same machine and read each other's data). Checked inside the
 *  caller's immediate transaction at every mapping write.
 *  Lifecycle đợt 23: identities with a pending cleanup job (and
 *  legacy terminated containers not yet deleted) are busy too —
 *  re-attaching them would hand the old customer's machine/data to a
 *  new customer and let the sweep delete it under them. */
function assertServiceMappingFree(
  db: ReturnType<typeof database>,
  serviceId: string,
  mapping: { proxmoxNode?: string | null; proxmoxVmid?: number | null; infraNodeId?: string | null; dockerContainerId?: string | null; ipAddress?: string | null },
) {
  const proxmoxNode = (mapping.proxmoxNode ?? '').trim().toLowerCase() || null;
  if (proxmoxNode && mapping.proxmoxVmid) {
    const clash = db.query<{ id: string }, [string, number, string]>(
      "SELECT id FROM services WHERE LOWER(proxmox_node) = ? AND proxmox_vmid = ? AND id <> ? AND status <> 'terminated' LIMIT 1",
    ).get(proxmoxNode, mapping.proxmoxVmid, serviceId);
    if (clash) throw new Error(`VM Proxmox ${proxmoxNode} · VMID ${mapping.proxmoxVmid} đang gắn với dịch vụ khác.`);
    const job = db.query<{ id: string }, [string, number, string]>(
      "SELECT id FROM proxmox_provision_jobs WHERE LOWER(node) = ? AND vmid = ? AND service_id <> ? AND status IN ('starting', 'running') LIMIT 1",
    ).get(proxmoxNode, mapping.proxmoxVmid, serviceId);
    if (job) throw new Error(`VMID ${mapping.proxmoxVmid} trên node ${proxmoxNode} đang được cấp phát cho dịch vụ khác.`);
    const cleanup = db.query<{ id: string }, [string, number]>(
      `SELECT id FROM resource_cleanup_jobs WHERE status = 'pending' AND kind = 'vm'
         AND LOWER(proxmox_node) = ? AND vmid = ? LIMIT 1`,
    ).get(proxmoxNode, mapping.proxmoxVmid);
    if (cleanup) throw new Error(`VMID ${mapping.proxmoxVmid} trên node ${proxmoxNode} đang chờ xóa của dịch vụ đã chấm dứt; chưa thể gắn lại.`);
  }
  if (mapping.dockerContainerId) {
    // A container recorded without a node could live on any node, so
    // it clashes with a same-id claim on every node (and vice versa).
    const clash = db.query<{ id: string }, [string, string, string | null, string | null]>(
      `SELECT id FROM services
        WHERE docker_container_id = ? AND id <> ? AND status <> 'terminated'
          AND (infra_node_id IS NULL OR ? IS NULL OR infra_node_id = ?)
        LIMIT 1`,
    ).get(mapping.dockerContainerId, serviceId, mapping.infraNodeId ?? null, mapping.infraNodeId ?? null);
    if (clash) throw new Error('Container đang gắn với dịch vụ khác.');
    const cleanup = db.query<{ id: string }, [string, string | null, string | null]>(
      `SELECT id FROM resource_cleanup_jobs WHERE status = 'pending' AND kind = 'container'
         AND container_id = ?
         AND (infra_node_id IS NULL OR ? IS NULL OR infra_node_id = ?)
       LIMIT 1`,
    ).get(mapping.dockerContainerId, mapping.infraNodeId ?? null, mapping.infraNodeId ?? null);
    if (cleanup) throw new Error('Container đang chờ xóa của dịch vụ đã chấm dứt; chưa thể gắn lại.');
    // Legacy terminated rows predating the cleanup queue: container
    // not yet deleted by the sweep is still quarantined.
    const legacy = db.query<{ id: string }, [string, string, string | null, string | null]>(
      `SELECT id FROM services
        WHERE docker_container_id = ? AND id <> ? AND status = 'terminated'
          AND container_deleted_at IS NULL
          AND (infra_node_id IS NULL OR ? IS NULL OR infra_node_id = ?)
        LIMIT 1`,
    ).get(mapping.dockerContainerId, serviceId, mapping.infraNodeId ?? null, mapping.infraNodeId ?? null);
    if (legacy) throw new Error('Container đang chờ xóa của dịch vụ đã chấm dứt; chưa thể gắn lại.');
  }
  if (mapping.ipAddress) {
    const ipAddress = canonicalIpAddress(mapping.ipAddress);
    // NAT-internal IPs legitimately repeat across nodes: they only
    // clash on the same infra node (or against a nodeless record).
    const clash = isPrivateIpv4(ipAddress) && mapping.infraNodeId
      ? db.query<{ id: string }, [string, string, string]>(
          `SELECT id FROM services WHERE LOWER(ip_address) = LOWER(?) AND id <> ?
             AND status <> 'terminated' AND (infra_node_id IS NULL OR infra_node_id = ?)
           LIMIT 1`,
        ).get(ipAddress, serviceId, mapping.infraNodeId)
      : db.query<{ id: string }, [string, string]>(
          "SELECT id FROM services WHERE LOWER(ip_address) = LOWER(?) AND id <> ? AND status <> 'terminated' LIMIT 1",
        ).get(ipAddress, serviceId);
    if (clash) throw new Error(`Địa chỉ IP ${ipAddress} đang được gán cho máy chủ khác.`);
    const cleanup = db.query<{ id: string }, [string, string]>(
      `SELECT id FROM resource_cleanup_jobs WHERE status = 'pending'
         AND ip_address IS NOT NULL AND LOWER(ip_address) = LOWER(?)
         AND (service_id IS NULL OR service_id <> ?)
       LIMIT 1`,
    ).get(ipAddress, serviceId);
    if (cleanup) throw new Error(`Địa chỉ IP ${ipAddress} đang chờ dọn tài nguyên của dịch vụ đã chấm dứt; chưa thể gán lại.`);
  }
}

export function activateService(serviceId: string, fields: ServiceConnectionInput, adminId: number | null, hostingUsername = '') {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
  const directAdminUsername = hostingUsername.trim().toLowerCase();
  if (directAdminUsername && !/^[a-z][a-z0-9]{3,7}$/.test(directAdminUsername)) throw new Error('invalid hosting username');

  const db = database();
  const run = db.transaction(() => {
    const service = db.query<{ status: string; kind: string; panel_type: string; order_id: string; product_name: string; product_id: string; activated_at: number | null; location: string }, [string]>(
      'SELECT s.status, s.kind, s.panel_type, s.order_id, s.product_name, o.product_id, s.activated_at, s.location FROM services s JOIN orders o ON o.id = s.order_id WHERE s.id = ?'
    ).get(serviceId);
    if (!service || !['pending', 'provisioning', 'failed'].includes(service.status)) throw new Error('service unavailable');
    if (isLegacyDemoProduct(service.product_id, service.product_name)) throw new Error('legacy demo service is read-only');
    /* Game server trên Docker core có thể chưa có địa chỉ public khi kích hoạt thủ công. */
    const connection = serviceConnection(fields, service.panel_type === 'game');
    if (service.kind !== 'vps' && connection.sshUsername) throw new Error('SSH is only available for VPS');
    if (service.panel_type === 'vps' && (!connection.proxmoxNode || !connection.proxmoxVmid) && !connection.ipAddress && !connection.hostname) {
      throw new Error('Cần nhập địa chỉ IP/Hostname hoặc gắn Proxmox Node và VMID trước khi kích hoạt.');
    }
    if (directAdminUsername && service.panel_type !== 'web') throw new Error('DirectAdmin is only available for hosting');
    assertServiceMappingFree(db, serviceId, connection);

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

    db.query("UPDATE services SET status = 'active', status_note = NULL, hosting_username = COALESCE(?, hosting_username), hostname = ?, ip_address = ?, management_url = ?, ssh_username = ?, ssh_port = ?, proxmox_node = ?, proxmox_vmid = ?, infra_driver = ?, infra_node_id = ?, docker_container_id = ?, docker_image = ?, workspace_root = ?, activated_at = COALESCE(activated_at, ?) WHERE id = ?")
      .run(directAdminUsername || null, connection.hostname || null, connection.ipAddress || null, connection.managementUrl || null, connection.sshUsername, connection.sshPort, connection.proxmoxNode, connection.proxmoxVmid, connection.infraDriver, connection.infraNodeId, connection.dockerContainerId, connection.dockerImage, connection.workspaceRoot, now, serviceId);
    if (service.kind === 'vps') {
      const targetNode = connection.infraNodeId ? getInfraNode(connection.infraNodeId) : selectBestNatNode(service.location);
      if (targetNode && targetNode.enabled === 1 && targetNode.nat_enabled === 1) {
        allocateNatBlockOnNode(db, targetNode, serviceId);
      }
    }
    syncServiceIpAssignment(db, serviceId, connection.ipAddress || null, { location: service.location, node: connection.proxmoxNode });
    db.query("UPDATE orders SET status = 'active' WHERE id = ?").run(service.order_id);
    const detail = connection.dockerContainerId ? ' và liên kết Docker core' : directAdminUsername ? ' và tạo tài khoản DirectAdmin' : '';
    recordServiceEvent(db, serviceId, adminId, 'status', service.status, 'active', `Đã cấp phát ${service.product_name}${detail}`, now);
  });
  run.immediate();
}

export function updateServiceConnection(serviceId: string, fields: ServiceConnectionInput, adminId: number) {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
  const connection = serviceConnection(fields);
  const db = database();
  const run = db.transaction(() => {
    const service = db.query<{ kind: string; status: string; location: string }, [string]>('SELECT kind, status, location FROM services WHERE id = ?').get(serviceId);
    if (!service || service.kind !== 'vps' || !['active', 'suspended'].includes(service.status)) throw new Error('service unavailable');
    if (service.status === 'active' && (!connection.proxmoxNode || !connection.proxmoxVmid) && !(connection.dockerContainerId && connection.infraNodeId)) {
      throw new Error('VPS đang hoạt động phải được liên kết với một VM Proxmox.');
    }
    assertServiceMappingFree(db, serviceId, connection);
    db.query('UPDATE services SET hostname = ?, ip_address = ?, management_url = ?, ssh_username = ?, ssh_port = ?, proxmox_node = ?, proxmox_vmid = ?, infra_driver = ?, infra_node_id = ?, docker_container_id = ?, docker_image = ?, workspace_root = ? WHERE id = ?')
      .run(connection.hostname || null, connection.ipAddress || null, connection.managementUrl || null, connection.sshUsername, connection.sshPort, connection.proxmoxNode, connection.proxmoxVmid, connection.infraDriver, connection.infraNodeId, connection.dockerContainerId, connection.dockerImage, connection.workspaceRoot, serviceId);
    syncServiceIpAssignment(db, serviceId, connection.ipAddress || null, { location: service.location, node: connection.proxmoxNode });
    recordServiceEvent(db, serviceId, adminId, 'status', service.status, service.status, 'Đã cập nhật thông tin kết nối', Date.now());
  });
  run.immediate();
}

export function setServiceStatus(serviceId: string, status: 'active' | 'suspended' | 'terminated' | 'failed' | 'provisioning', adminId: number, customerNote = '') {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
  const db = database();
  const run = db.transaction(() => {
    const before = db.query<{ status: string; product_name: string; panel_type: string; proxmox_node: string | null; proxmox_vmid: number | null; expires_at: number }, [string]>(
      'SELECT status, product_name, panel_type, proxmox_node, proxmox_vmid, expires_at FROM services WHERE id = ?'
    ).get(serviceId);
    if (!before) throw new Error('service unavailable');
    customerNote = customerNote.trim();
    if (customerNote.length > 240 || (customerNote && (customerNote.length < 4 || /[<>\r\n]/.test(customerNote)))) throw new Error('invalid status note');
    // Bughunt40: suspending an already-suspended service with a note
    // converts the hold (e.g. expiry suspension -> abuse hold) instead
    // of silently keeping the old reason a renewal would restore.
    const noteOnlyHold = before.status === status && status === 'suspended' && customerNote.length > 0;
    if (before.status === status && !noteOnlyHold) return false;
    if (status === 'active' && before.expires_at <= Date.now()) {
      throw new Error('Dịch vụ đã hết hạn; hãy gia hạn hoặc điều chỉnh hạn trước khi mở lại.');
    }
    if (status === 'active' && before.panel_type === 'vps' && (!before.proxmox_node || !before.proxmox_vmid)) {
      throw new Error('Cần gắn VPS với Proxmox Node và VMID trước khi kích hoạt.');
    }
    const statusNotes = { active: 'Dịch vụ đã được khôi phục', suspended: 'Dịch vụ đang tạm ngưng', terminated: 'Dịch vụ đã chấm dứt', failed: 'Chưa thể cấp phát máy chủ', provisioning: 'Tiếp tục xử lý cấp phát' };
    // Bughunt40: stamp the reason on the row. Renewal/termination
    // decisions read status_note; leaving a stale expiry note (or
    // null) made an admin suspension indistinguishable from the
    // expiry sweep's. Active clears it.
    const stampedNote = status === 'active' ? null : (customerNote || statusNotes[status]);
    const service = db.query<{ order_id: string }, [string, string | null, string, string, string, string, string, string]>(`
      UPDATE services SET status = ?, status_note = ? WHERE id = ? AND (
        (? = 'active' AND status = 'suspended') OR
        (? = 'suspended' AND status IN ('active', 'suspended')) OR
        (? = 'terminated' AND status IN ('active', 'suspended', 'pending', 'provisioning', 'failed')) OR
        (? = 'failed' AND status IN ('pending', 'provisioning')) OR
        (? = 'provisioning' AND status IN ('pending', 'failed'))
      ) RETURNING order_id
    `).get(status, stampedNote, serviceId, status, status, status, status, status);
    if (!service) throw new Error('service unavailable');
    if (status !== 'suspended' && !noteOnlyHold) {
      db.query('UPDATE orders SET status = ? WHERE id = ?').run(status === 'terminated' ? 'cancelled' : status, service.order_id);
    }
    const eventNote = customerNote ? `${before.product_name}: ${customerNote}` : `${before.product_name}: ${statusNotes[status]}`;
    recordServiceEvent(db, serviceId, adminId, 'status', before.status, status, eventNote, Date.now());
    if (status === 'terminated') {
      const now = Date.now();
      // Lifecycle đợt 23: enqueue VM/container destroy in this same
      // transaction BEFORE failing in-flight Proxmox jobs (their
      // VMIDs are read for quarantine). IP/NAT/identity stay reserved
      // until the sweep confirms the destroy; only services with
      // nothing destroyable (web/DirectAdmin — no delete API,
      // residual) release the IP immediately as before.
      const cleanupJobs = enqueueTerminationCleanup(db, serviceId, now);
      db.query("UPDATE proxmox_provision_jobs SET status = 'failed', error = 'Dịch vụ đã bị chấm dứt', updated_at = ?, claim_token = NULL, claimed_until = NULL WHERE service_id = ? AND status IN ('starting', 'running')")
        .run(now, serviceId);
      if (!cleanupJobs) syncServiceIpAssignment(db, serviceId, null);
      db.query(`UPDATE payments SET status = 'rejected', reviewed_at = ?, reviewed_by = ?
        WHERE status = 'pending' AND invoice_id IN (SELECT id FROM invoices WHERE order_id = ? AND status = 'unpaid')`)
        .run(now, adminId, service.order_id);
      db.query("UPDATE invoices SET status = 'cancelled' WHERE order_id = ? AND status = 'unpaid'").run(service.order_id);
    }
    return true;
  });
  const beforeMeta = db.query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',
  ).get(serviceId);
  const changed = run.immediate();
  /* Đồng bộ core thật (Docker/Proxmox) sau khi trạng thái DB đã commit;
     helper tự kiểm tra lại trạng thái nên gọi thừa là an toàn. */
  if (changed && (status === 'suspended' || status === 'terminated')) {
    scheduleCorePowerSync(serviceId, 'suspend');
  } else if (changed && status === 'active' && beforeMeta?.status === 'suspended') {
    scheduleCorePowerSync(serviceId, 'restore');
  }
  // Slot tháng vừa trống: báo waitlist (email/mock theo cấu hình quota).
  if (changed && status === 'terminated') {
    void notifyWaitlistIfSlotFree().catch(() => {});
    /* Free game subdomain: release + grace hold; DNS records are deleted
       by the subdomain reconcile loop. Never block termination on it. */
    try {
      releaseSubdomainForTerminatedService(serviceId);
    } catch (error) {
      log.warn('subdomain.release_on_terminate_failed', { serviceId, err: error });
    }
  }
  return changed;
}

export function updateServiceDisplayName(serviceId: string, accountId: number, displayName: string, actorId: number = accountId) {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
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
      actorId,
      'status',
      existing.status,
      existing.status,
      clean ? `Đổi tên hiển thị máy chủ thành "${clean}"` : `Đặt lại tên mặc định (${existing.product_name})`,
      Date.now(),
    );
  });
  run.immediate();
}

export function updateServiceSshPublicKey(serviceId: string, accountId: number, sshPublicKeyInput: string, actorId: number = accountId) {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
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
      actorId,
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
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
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
  if (!isValidServiceId(serviceId)) return;
  const cleanNote = note.trim().slice(0, 240);
  if (!cleanNote) return;
  const db = database();
  // H10 audit: actor may be staff acting on a customer service; the event
  // must still record who did it (previously dropped unless actor=owner).
  const existing = db.query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?'
  ).get(serviceId);
  if (!existing) return;
  recordServiceEvent(db, serviceId, accountId, 'status', existing.status, existing.status, cleanNote, Date.now());
}


/**
 * Transactional rebuild context, stored in the provision job's input_json.
 * A rebuild clones a NEW VMID while the old VM keeps running with the
 * service IP/hostname. The old VM is stopped only just before the new VM
 * starts (no IP conflict window), deleted only after the new VM is up,
 * and restored (status + VM + power) if anything fails — previously the
 * old VM was orphaned running and a failed clone marked a working
 * service 'failed'.
 */
interface ProxmoxRebuildContext {
  prevStatus: string;
  prevOrderStatus: string;
  prevNode: string;
  prevVmid: number;
  prevHostname: string | null;
  prevIp: string | null;
  prevExpiresAt?: number;
  prevStatusNote?: string | null;
  oldStopped?: boolean;
  createdNewVm?: boolean;
}

function parseRebuildContext(inputJson: string): ProxmoxRebuildContext | null {
  try {
    const parsed = JSON.parse(inputJson) as { __rebuild?: ProxmoxRebuildContext };
    const ctx = parsed.__rebuild;
    if (!ctx || typeof ctx.prevVmid !== 'number' || typeof ctx.prevNode !== 'string') return null;
    return ctx;
  } catch {
    return null;
  }
}

function patchRebuildContext(jobId: string, patch: Partial<ProxmoxRebuildContext>, claimToken?: string) {
  const db = database();
  const row = db.query<{ input_json: string }, [string]>(
    'SELECT input_json FROM proxmox_provision_jobs WHERE id = ?',
  ).get(jobId);
  if (!row) return;
  try {
    const parsed = JSON.parse(row.input_json) as Record<string, unknown>;
    parsed.__rebuild = { ...(parsed.__rebuild as object ?? {}), ...patch };
    if (claimToken) {
      db.query('UPDATE proxmox_provision_jobs SET input_json = ?, updated_at = ? WHERE id = ? AND claim_token = ?')
        .run(JSON.stringify(parsed), Date.now(), jobId, claimToken);
    } else {
      db.query('UPDATE proxmox_provision_jobs SET input_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(parsed), Date.now(), jobId);
    }
  } catch { /* context patch is best-effort */ }
}

async function waitForProxmoxTask(node: string, taskId: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const task = await getProxmoxTaskStatus(node, taskId);
    if (task.status === 'stopped') {
      if (task.exitstatus !== 'OK') {
        throw new Error(`Task Proxmox kết thúc với trạng thái ${task.exitstatus || 'không rõ'}.`);
      }
      return;
    }
    if (Date.now() > deadline) throw new Error('Task Proxmox quá thời gian chờ.');
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

/** Stop (if running) and destroy a VM we own, waiting for each task. */
async function destroyProxmoxVm(node: string, vmid: number): Promise<void> {
  const status = await getProxmoxVmStatus(node, vmid).catch((error) => {
    // Only a genuine 404 means "already gone"; auth/network failures
    // must not be reported as a successful destroy (old VM may still
    // be running with the service IP).
    if (/không tìm thấy tài nguyên/i.test(error instanceof Error ? error.message : '')) return null;
    throw error;
  });
  if (!status) return; // already gone
  if (status.status === 'running') {
    const stop = await runProxmoxPowerAction(node, vmid, 'stop');
    await waitForProxmoxTask(node, stop.taskId);
  }
  const destroy = await deleteProxmoxVm(node, vmid);
  await waitForProxmoxTask(node, destroy.taskId);
}

export async function queueProxmoxProvision(
  serviceId: string,
  adminId: number,
  input: ProvisionProxmoxVmInput,
  allowRebuild = false,
  claimedProvision = false,
): Promise<ProxmoxPowerTask> {
  const validatedInput = validateProxmoxProvisionInput(input);
  const safeInput = { ...validatedInput, node: validatedInput.node.trim().toLowerCase() };
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ cần cấp phát không hợp lệ.');
  const db = database();
  const jobId = randomUUID();
  const now = Date.now();
  const allowedStatuses = allowRebuild
    ? ['pending', 'failed', 'active', 'suspended']
    : claimedProvision ? ['provisioning'] : ['pending', 'failed'];
  const reserve = db.transaction(() => {
    const service = db.query<{
      status: ShopService['status']; kind: string; order_id: string; account_id: number;
      hostname: string | null; ip_address: string | null; expires_at: number; status_note: string | null;
      proxmox_node: string | null; proxmox_vmid: number | null; order_status: string;
    }, [string]>(`
      SELECT s.status, s.kind, s.order_id, s.account_id, s.hostname, s.ip_address, s.expires_at, s.status_note,
             s.proxmox_node, s.proxmox_vmid, o.status AS order_status
      FROM services s JOIN orders o ON o.id = s.order_id WHERE s.id = ?
    `).get(serviceId);
    if (!service || service.kind !== 'vps' || !allowedStatuses.includes(service.status)) {
      throw new Error('Dịch vụ không còn chờ cấp phát.');
    }
    const current = db.query<{ id: string }, [string]>(
      "SELECT id FROM proxmox_provision_jobs WHERE service_id = ? AND status IN ('starting', 'running') LIMIT 1"
    ).get(serviceId);
    if (current) throw new Error('Dịch vụ này đã có task Proxmox đang xử lý.');
    if (allowRebuild && service.proxmox_node?.toLowerCase() === safeInput.node
      && service.proxmox_vmid === Number(safeInput.newVmid)) {
      throw new Error('VMID mới trùng với VM hiện tại; không thể rebuild lên chính máy đang chạy.');
    }
    // Reserve the target identity atomically: no other live service or
    // in-flight job may claim the same node+VMID (nextid races).
    assertServiceMappingFree(db, serviceId, {
      proxmoxNode: safeInput.node, proxmoxVmid: Number(safeInput.newVmid),
    });

    /* Rebuild of a service that already has a VM: keep the old VM as the
       service identity until the new one is up (see ProxmoxRebuildContext). */
    const rebuild: ProxmoxRebuildContext | null = allowRebuild
      && service.proxmox_node && service.proxmox_vmid
      && service.proxmox_vmid !== Number(safeInput.newVmid)
      ? {
          prevStatus: service.status,
          prevOrderStatus: service.order_status,
          prevNode: service.proxmox_node.toLowerCase(),
          prevVmid: service.proxmox_vmid,
          prevHostname: service.hostname,
          prevIp: service.ip_address,
          prevExpiresAt: service.expires_at,
          prevStatusNote: service.status_note,
        }
      : null;

    db.query(`INSERT INTO proxmox_provision_jobs
      (id, service_id, actor_account_id, node, vmid, phase, task_id, input_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'clone', NULL, ?, 'starting', ?, ?)`)
      .run(jobId, serviceId, adminId, safeInput.node, safeInput.newVmid,
        // ciPassword is a root credential: never persist it plaintext.
        JSON.stringify(encryptSettingSecrets(
          'proxmox_provision_job',
          rebuild ? { ...safeInput, __rebuild: rebuild } : { ...safeInput },
          ['ciPassword'],
        )), now, now);
    if (rebuild) {
      db.query("UPDATE services SET status = 'provisioning' WHERE id = ?").run(serviceId);
    } else {
      db.query(`UPDATE services SET status = 'provisioning', hostname = ?, ip_address = CASE WHEN ? = 1 THEN ip_address ELSE NULL END,
        ssh_username = ?, ssh_port = COALESCE(ssh_port, 22), proxmox_node = ?, proxmox_vmid = ? WHERE id = ?`)
        .run(safeInput.hostname, allowRebuild ? 1 : 0, safeInput.sshUsername ?? null, safeInput.node, safeInput.newVmid, serviceId);
    }
    db.query("UPDATE orders SET status = 'provisioning' WHERE id = ?").run(service.order_id);
    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'status',
      service.status,
      'provisioning',
      rebuild
        ? `Đã gửi yêu cầu rebuild VM Proxmox ${safeInput.node} · VMID mới ${safeInput.newVmid} (VM cũ ${rebuild.prevNode} · VMID ${rebuild.prevVmid} giữ nguyên tới khi VM mới sẵn sàng)`
        : `Đã gửi yêu cầu clone VM Proxmox ${safeInput.node} · VMID ${safeInput.newVmid}`,
      now,
    );
  });
  reserve.immediate();

  /* Đợt 24: creator owns the claim while the clone task is started,
     so another process's scheduler cannot fail/drive the job in the
     window before task_id is saved. */
  const creatorToken = claimProxmoxProvisionJob(db, jobId);
  const creatorHeartbeat = creatorToken ? setInterval(() => {
    try { renewProxmoxProvisionJobClaim(db, jobId, creatorToken); } catch { /* lease backstop */ }
  }, 30_000) : undefined;
  creatorHeartbeat?.unref?.();
  try {
    const task = await startProxmoxVmClone(safeInput);
    db.query("UPDATE proxmox_provision_jobs SET task_id = ?, status = 'running', updated_at = ? WHERE id = ? AND status = 'starting'")
      .run(task.taskId, Date.now(), jobId);
    return task;
  } catch (error) {
    failProxmoxProvisionJob(jobId, error instanceof Error ? error.message : 'Không thể tạo task clone Proxmox.', creatorToken ?? undefined);
    throw error;
  } finally {
    if (creatorHeartbeat) clearInterval(creatorHeartbeat);
    if (creatorToken) releaseProxmoxProvisionJobClaim(db, jobId, creatorToken);
  }
}

/** Remove the (encrypted) cloud-init password once a job is terminal,
 *  so credentials do not accumulate in the DB/backups forever. */
function scrubProvisionJobSecret(db: ReturnType<typeof database>, jobId: string): void {
  try {
    const row = db.query<{ input_json: string }, [string]>(
      'SELECT input_json FROM proxmox_provision_jobs WHERE id = ?',).get(jobId);
    if (!row) return;
    const parsed = JSON.parse(row.input_json) as Record<string, unknown>;
    if (!parsed.ciPassword) return;
    delete parsed.ciPassword;
    db.query('UPDATE proxmox_provision_jobs SET input_json = ? WHERE id = ?')
      .run(JSON.stringify(parsed), jobId);
  } catch { /* scrubbing must never block job completion */ }
}

function failProxmoxProvisionJob(jobId: string, reason: string, claimToken?: string) {
  const db = database();
  const note = reason.trim().slice(0, 240) || 'Task cấp phát Proxmox thất bại.';
  const run = db.transaction(() => {
    const job = db.query<ProxmoxProvisionJob, [string]>(
      "SELECT * FROM proxmox_provision_jobs WHERE id = ? AND status IN ('starting', 'running')"
    ).get(jobId);
    if (!job) return;
    /* Đợt 24: when called by a claim owner, only fail the job if we
       still own it — a takeover owner is driving it now. */
    if (claimToken && job.claim_token !== claimToken) return;
    scrubProvisionJobSecret(db, jobId);
    const failed = claimToken
      ? db.query("UPDATE proxmox_provision_jobs SET status = 'failed', error = ?, updated_at = ?, claim_token = NULL, claimed_until = NULL WHERE id = ? AND claim_token = ? AND status IN ('starting', 'running')")
        .run(note, Date.now(), jobId, claimToken)
      : db.query("UPDATE proxmox_provision_jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
        .run(note, Date.now(), jobId);
    if (!failed.changes) return;
    const service = db.query<{ status: ShopService['status']; order_id: string; ip_address: string | null }, [string]>(
      'SELECT status, order_id, ip_address FROM services WHERE id = ?'
    ).get(job.service_id);
    const rebuild = parseRebuildContext(job.input_json);
    // Lifecycle đợt 23 (H2): every failed job with a VMID enqueues a
    // destroy — clone may have completed on the node even when the
    // task_id was never saved, the clone task failed halfway, or
    // configure/start/attach died after creation. Previously these
    // orphaned a VM holding the IP, or swallowed the destroy error.
    // A rebuild restored to a live old VM keeps its IP, so only the
    // new VM identity is quarantined, not the address.
    const restoredLive = Boolean(rebuild
      && ['active', 'suspended'].includes(rebuild.prevStatus)
      && service?.status === 'provisioning');
    enqueueResourceCleanup(db, {
      serviceId: job.service_id, kind: 'vm',
      proxmoxNode: job.node, vmid: job.vmid,
      ipAddress: restoredLive ? null : service?.ip_address ?? db.query<{ ip_address: string }, [string]>(
        "SELECT ip_address FROM ip_pool WHERE service_id = ? AND status = 'assigned' LIMIT 1",
      ).get(job.service_id)?.ip_address ?? null,
    });
    if (!service || service.status !== 'provisioning') return;
    if (rebuild && ['active', 'suspended', 'pending', 'failed'].includes(rebuild.prevStatus)) {
      const expiredDuringRebuild = rebuild.prevStatus === 'active'
        && typeof rebuild.prevExpiresAt === 'number' && rebuild.prevExpiresAt <= Date.now();
      const restoredStatus = expiredDuringRebuild ? 'suspended' : rebuild.prevStatus;
      /* Failed rebuild of a working service: restore the previous state
         and VM identity instead of marking the service failed. */
      db.query(`UPDATE services SET status = ?, status_note = ?, hostname = ?, ip_address = ?,
          proxmox_node = ?, proxmox_vmid = ? WHERE id = ?`)
        .run(restoredStatus, expiredDuringRebuild ? 'Dịch vụ đã hết hạn' : (rebuild.prevStatusNote ?? null),
          rebuild.prevHostname, rebuild.prevIp ? canonicalIpAddress(rebuild.prevIp) : rebuild.prevIp,
          rebuild.prevNode.toLowerCase(), rebuild.prevVmid, job.service_id);
      db.query('UPDATE orders SET status = ? WHERE id = ?')
        .run(rebuild.prevOrderStatus, service.order_id);
      recordServiceEvent(
        db,
        job.service_id,
        job.actor_account_id,
        'status',
        'provisioning',
        restoredStatus,
        `Rebuild Proxmox thất bại · ${note} · đã khôi phục VM cũ ${rebuild.prevNode} · VMID ${rebuild.prevVmid}`,
        Date.now(),
      );
      return;
    }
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

/** Fail a Proxmox job: the half-built new VM is destroyed by the
 *  cleanup queue (failProxmoxProvisionJob enqueues it — lifecycle
 *  đợt 23; the old inline destroy swallowed errors and orphaned the
 *  VM). A stopped old VM of a failed rebuild is restarted here. */
async function failProxmoxJobWithCleanup(job: ProxmoxProvisionJob, reason: string, claimToken?: string) {
  /* Re-read input_json: oldStopped flag is patched into the DB row
     during processing, the in-memory job may be stale. */
  const fresh = database().query<{ input_json: string }, [string]>(
    'SELECT input_json FROM proxmox_provision_jobs WHERE id = ?',
  ).get(job.id);
  const rebuild = parseRebuildContext(fresh?.input_json ?? job.input_json);
  if (rebuild?.oldStopped && rebuild.prevStatus === 'active'
    && !(typeof rebuild.prevExpiresAt === 'number' && rebuild.prevExpiresAt <= Date.now())) {
    await runProxmoxPowerAction(rebuild.prevNode, rebuild.prevVmid, 'start').catch(() => {});
  }
  failProxmoxProvisionJob(job.id, reason, claimToken);
}

/** MICAHOST_PROXMOX_JOB_MAX_HOURS (default 6): a provision job older
 *  than this is failed (with VM cleanup) instead of occupying the
 *  queue and the service forever. */
export function proxmoxJobMaxAgeMs(): number {
  const raw = Number(process.env.MICAHOST_PROXMOX_JOB_MAX_HOURS ?? 6);
  const hours = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 24 * 30) : 6;
  return hours * 3_600_000;
}

/* Đợt 24: cross-process claim lease for provision jobs. Claim is a
   CAS UPDATE: exactly one process wins while the lease is live; an
   expired lease (crashed owner) can be taken over. The owner
   heartbeats claimed_until and stamps every phase transition with
   its token, checking changes — a loser stops instead of driving
   the VM a second time. */
export const PROXMOX_JOB_LEASE_MS = 120_000;

export function claimProxmoxProvisionJob(
  db: ReturnType<typeof database>,
  jobId: string,
  token: string = randomUUID(),
  now: number = Date.now(),
  leaseMs: number = PROXMOX_JOB_LEASE_MS,
): string | null {
  const result = db.query(
    `UPDATE proxmox_provision_jobs
     SET claim_token = ?, claimed_until = ?
     WHERE id = ? AND status IN ('starting', 'running')
       AND (claimed_until IS NULL OR claimed_until < ? OR claim_token = ?)`,
  ).run(token, now + leaseMs, jobId, now, token);
  return result.changes ? token : null;
}

export function renewProxmoxProvisionJobClaim(
  db: ReturnType<typeof database>, jobId: string, token: string,
  now: number = Date.now(), leaseMs: number = PROXMOX_JOB_LEASE_MS,
): boolean {
  return db.query(
    `UPDATE proxmox_provision_jobs SET claimed_until = ?
     WHERE id = ? AND claim_token = ? AND status IN ('starting', 'running')`,
  ).run(now + leaseMs, jobId, token).changes > 0;
}

export function releaseProxmoxProvisionJobClaim(
  db: ReturnType<typeof database>, jobId: string, token: string,
): void {
  try {
    db.query(
      `UPDATE proxmox_provision_jobs SET claim_token = NULL, claimed_until = NULL
       WHERE id = ? AND claim_token = ?`,
    ).run(jobId, token);
  } catch { /* lease expiry is the backstop */ }
}

async function processProxmoxProvisionJob(job: ProxmoxProvisionJob, claimToken: string) {
  if (Date.now() - job.created_at > proxmoxJobMaxAgeMs()) {
    await failProxmoxJobWithCleanup(job,
      'Task cấp phát Proxmox quá thời gian tối đa; đã hủy và xếp hàng xóa VM để cấp phát lại.', claimToken);
    return;
  }
  if (!job.task_id) {
    if (Date.now() - job.updated_at > 5 * 60 * 1000) {
      failProxmoxProvisionJob(job.id, 'Không lưu được mã task Proxmox. Kiểm tra task trên node trước khi cấp phát lại.', claimToken);
    }
    return;
  }

  let task: Awaited<ReturnType<typeof getProxmoxTaskStatus>>;
  try {
    task = await getProxmoxTaskStatus(job.node, job.task_id);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Không đọc được trạng thái task Proxmox.';
    if (/từ chối xác thực|chưa có đủ quyền|không tìm thấy tài nguyên|từ chối yêu cầu \(HTTP 4\d\d\)/i.test(message)) {
      failProxmoxProvisionJob(job.id, message, claimToken);
    } else {
      // Count consecutive read failures: a node that never answers
      // must eventually fail the job (with cleanup) instead of
      // pinning the service in 'provisioning' forever.
      const failures = (job.task_read_failures ?? 0) + 1;
      if (failures > 20) {
        await failProxmoxJobWithCleanup(job,
          `Không đọc được trạng thái task Proxmox sau ${failures} lần thử: ${message.slice(0, 160)}`, claimToken);
      } else {
        database().query("UPDATE proxmox_provision_jobs SET error = ?, task_read_failures = ?, updated_at = ? WHERE id = ? AND status = 'running' AND claim_token = ?")
          .run(message.slice(0, 240), failures, Date.now(), job.id, claimToken);
        log.error('proxmox.task_read_failed', { taskId: job.task_id, failures, err: error });
      }
    }
    return;
  }
  if (job.error || job.task_read_failures) {
    database().query("UPDATE proxmox_provision_jobs SET error = NULL, task_read_failures = 0, updated_at = ? WHERE id = ? AND status = 'running' AND claim_token = ?")
      .run(Date.now(), job.id, claimToken);
  }
  if (task.status === 'running') {
    // Touch updated_at so the ORDER BY updated_at rotation reaches
    // jobs beyond the first 20 instead of starving them.
    database().query("UPDATE proxmox_provision_jobs SET updated_at = ? WHERE id = ? AND status = 'running' AND claim_token = ?")
      .run(Date.now(), job.id, claimToken);
    return;
  }
  if (task.exitstatus !== 'OK') {
    await failProxmoxJobWithCleanup(job, `Task Proxmox kết thúc với trạng thái ${task.exitstatus || 'không rõ'}.`, claimToken);
    return;
  }

  try {
    const input = validateProxmoxProvisionInput(decryptSettingSecrets(
      'proxmox_provision_job',
      JSON.parse(job.input_json) as Record<string, unknown>,
      ['ciPassword'],
    ).value as unknown as ProvisionProxmoxVmInput);
    const rebuild = parseRebuildContext(job.input_json);
    if (job.phase === 'clone') {
      patchRebuildContext(job.id, { createdNewVm: true }, claimToken);
      await configureProxmoxVmFromTemplate(input);
      if (rebuild && !input.startAfterCreate) {
        // Rebuild kept stopped: still quarantine the old VM, otherwise
        // it keeps running with the service IP while DB points at the
        // new stopped VM.
        const oldStatus = await getProxmoxVmStatus(rebuild.prevNode, rebuild.prevVmid).catch(() => null);
        if (oldStatus?.status === 'running') {
          const stop = await runProxmoxPowerAction(rebuild.prevNode, rebuild.prevVmid, 'stop');
          patchRebuildContext(job.id, { oldStopped: true }, claimToken);
          await waitForProxmoxTask(rebuild.prevNode, stop.taskId);
        }
      }
      if (input.startAfterCreate) {
        if (rebuild) {
          /* Quarantine the old VM only now: stop it before the new VM
             starts with the same IP/hostname, delete it after success. */
          const oldStatus = await getProxmoxVmStatus(rebuild.prevNode, rebuild.prevVmid).catch(() => null);
          if (oldStatus?.status === 'running') {
            const stop = await runProxmoxPowerAction(rebuild.prevNode, rebuild.prevVmid, 'stop');
            patchRebuildContext(job.id, { oldStopped: true }, claimToken);
            await waitForProxmoxTask(rebuild.prevNode, stop.taskId);
          }
        }
        const phaseMoved = database().query("UPDATE proxmox_provision_jobs SET phase = 'start', task_id = NULL, status = 'starting', updated_at = ? WHERE id = ? AND status = 'running' AND claim_token = ?")
          .run(Date.now(), job.id, claimToken);
        if (!phaseMoved.changes) return; // claim lost: takeover owner drives the start
        const startTask = await runProxmoxPowerAction(job.node, job.vmid, 'start');
        const taskSaved = database().query("UPDATE proxmox_provision_jobs SET task_id = ?, status = 'running', updated_at = ? WHERE id = ? AND status = 'starting' AND claim_token = ?")
          .run(startTask.taskId, Date.now(), job.id, claimToken);
        if (!taskSaved.changes) {
          log.error('proxmox.start_task_claim_lost', { jobId: job.id, taskId: startTask.taskId });
        }
        return;
      }
    }

    let ipAddress = input.ipCidr && input.ipCidr.toLowerCase() !== 'dhcp' ? input.ipCidr.split('/')[0] : undefined;
    if (!ipAddress && input.startAfterCreate) {
      ipAddress = await getProxmoxVmAgentIp(job.node, job.vmid);
    }
    if (input.startAfterCreate && !ipAddress) {
      // Attach would complete the job yet leave the service stuck in
      // 'provisioning' with no address and no job left to retry.
      // Fail instead: cleanup destroys this VM and provisioning can
      // be retried (a rebuild restores the old VM).
      throw new Error('VM đã khởi động nhưng không lấy được địa chỉ IP (guest agent/DHCP); hủy để cấp phát lại.');
    }
    attachProxmoxProvisionedVm(job.service_id, job.actor_account_id, {
      proxmoxNode: job.node,
      proxmoxVmid: job.vmid,
      hostname: input.hostname,
      ipAddress,
      sshUsername: input.sshUsername,
      started: input.startAfterCreate,
    }, job.id, claimToken);
    if (rebuild && input.startAfterCreate
      && (rebuild.prevStatus === 'suspended'
        || (typeof rebuild.prevExpiresAt === 'number' && rebuild.prevExpiresAt <= Date.now()))) {
      // Rebuild must not unlock a suspended/expired service: the new
      // VM was started to verify it, now stop it again.
      await runProxmoxPowerAction(job.node, job.vmid, 'stop').catch(() => {});
    }
    if (rebuild) {
      /* New VM is attached (running or kept stopped): only now destroy the old VM so it
         cannot keep running with the same IP/hostname. */
      try {
        await destroyProxmoxVm(rebuild.prevNode, rebuild.prevVmid);
        recordServiceEvent(
          database(), job.service_id, job.actor_account_id, 'status', 'active', 'active',
          `Rebuild hoàn tất: đã xóa VM cũ ${rebuild.prevNode} · VMID ${rebuild.prevVmid}`,
          Date.now(),
        );
      } catch (error) {
        // Queue the old VM for the cleanup sweep instead of leaving
        // it for manual deletion (it still holds the service IP
        // config); the sweep retries with backoff. IP itself is not
        // quarantined — the new VM legitimately uses it now.
        enqueueResourceCleanup(database(), {
          serviceId: job.service_id, kind: 'vm',
          proxmoxNode: rebuild.prevNode, vmid: rebuild.prevVmid,
        });
        recordServiceEvent(
          database(), job.service_id, job.actor_account_id, 'status', 'active', 'active',
          `Rebuild hoàn tất nhưng chưa xóa được VM cũ ${rebuild.prevNode} · VMID ${rebuild.prevVmid} (đang tắt, đã xếp hàng xóa tự động): ${error instanceof Error ? error.message.slice(0, 160) : 'lỗi không rõ'}`,
          Date.now(),
        );
      }
    }
  } catch (error) {
    await failProxmoxJobWithCleanup(
      job,
      error instanceof Error ? error.message : 'Không hoàn tất được cấu hình Proxmox.',
      claimToken,
    );
  }
}

let proxmoxProvisionTimer: ReturnType<typeof setInterval> | undefined;
let processingProxmoxJobs = false;

/** Process pending Proxmox provision jobs once (scheduler + tests). */
export async function processProxmoxProvisionJobsOnce(): Promise<void> {
  if (processingProxmoxJobs || !proxmoxConfigured()) return;
  processingProxmoxJobs = true;
  try {
    const jobs = database().query<ProxmoxProvisionJob, []>(
      "SELECT * FROM proxmox_provision_jobs WHERE status IN ('starting', 'running') ORDER BY updated_at ASC, created_at ASC LIMIT 20"
    ).all();
    for (const job of jobs) {
      const token = claimProxmoxProvisionJob(database(), job.id);
      if (!token) continue; // another process owns this job
      const heartbeat = setInterval(() => {
        try { renewProxmoxProvisionJobClaim(database(), job.id, token); } catch { /* lease backstop */ }
      }, 30_000);
      heartbeat.unref?.();
      try {
        await processProxmoxProvisionJob(job, token);
      } finally {
        clearInterval(heartbeat);
        releaseProxmoxProvisionJobClaim(database(), job.id, token);
      }
    }
  } finally {
    processingProxmoxJobs = false;
  }
}

export function startProxmoxProvisionScheduler() {
  if (proxmoxProvisionTimer) return;
  const run = async () => {
    recordHeartbeat('proxmox-provision', 5000);
    const provisionStarted = performance.now();
    try {
      await processProxmoxProvisionJobsOnce();
      recordSchedulerRun('proxmox-provision', 'ok', (performance.now() - provisionStarted) / 1000);
    } catch (error) {
      recordHeartbeatError('proxmox-provision', 5000);
      recordSchedulerRun('proxmox-provision', 'error', (performance.now() - provisionStarted) / 1000);
      log.error('proxmox.provision_queue_failed', { err: error });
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
  claimToken?: string,
) {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
  const db = database();
  const run = db.transaction(() => {
    const service = db.query<{ status: string; kind: string; order_id: string; product_name: string; activated_at: number | null; expires_at: number; status_note: string | null }, [string]>(
      'SELECT status, kind, order_id, product_name, activated_at, expires_at, status_note FROM services WHERE id = ?'
    ).get(serviceId);
    if (!service || service.kind !== 'vps' || !['pending', 'provisioning', 'failed'].includes(service.status)) {
      throw new Error('service unavailable');
    }
    const cleanNode = fields.proxmoxNode.trim().toLowerCase();
    assertServiceMappingFree(db, serviceId, {
      proxmoxNode: cleanNode, proxmoxVmid: fields.proxmoxVmid,
      ipAddress: canonicalIpAddress((fields.ipAddress ?? '').trim().split('/')[0]) || null,
    });
    const cleanHost = fields.hostname.trim().toLowerCase();
    const cleanIp = canonicalIpAddress((fields.ipAddress ?? '').trim().split('/')[0]);
    if (cleanIp && isIP(cleanIp) === 0) throw new Error('invalid IP');
    const cleanUser = (fields.sshUsername ?? '').trim().toLowerCase() || null;
    const now = Date.now();
    const started = fields.started !== false;
    // Rebuild of a suspended/expired service must restore that state,
    // not unlock it; attach from failed past expiry likewise.
    let rebuildPrev: ProxmoxRebuildContext | null = null;
    if (provisionJobId) {
      const jobRow = db.query<{ input_json: string }, [string]>(
        'SELECT input_json FROM proxmox_provision_jobs WHERE id = ?',).get(provisionJobId);
      if (jobRow) rebuildPrev = parseRebuildContext(jobRow.input_json);
    }
    const heldBySuspension = rebuildPrev?.prevStatus === 'suspended';
    const expired = service.activated_at !== null && service.expires_at <= now;
    const nextStatus = heldBySuspension || expired
      ? 'suspended'
      : cleanIp && started ? 'active' : 'provisioning';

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

    db.query(`UPDATE services SET status = ?, status_note = CASE WHEN ? = 'active' THEN NULL WHEN ? = 'suspended' THEN ? ELSE status_note END, hostname = ?, ip_address = ?, ssh_username = COALESCE(?, ssh_username),
      ssh_port = COALESCE(ssh_port, 22), proxmox_node = ?, proxmox_vmid = ?,
      activated_at = CASE WHEN ? = 'active' THEN COALESCE(activated_at, ?) ELSE activated_at END
      WHERE id = ?`)
      .run(nextStatus, nextStatus, nextStatus, rebuildPrev?.prevStatusNote || service.status_note || 'Dịch vụ đang tạm ngưng', nextStatus !== 'provisioning' ? cleanHost || null : null, cleanIp || null, cleanUser, cleanNode, fields.proxmoxVmid, nextStatus, now, serviceId);
    if (cleanIp) {
      const loc = db.query<{ location: string }, [string]>('SELECT location FROM services WHERE id = ?').get(serviceId)?.location ?? '';
      syncServiceIpAssignment(db, serviceId, cleanIp, { location: loc, node: cleanNode });
    }
    db.query('UPDATE orders SET status = ? WHERE id = ?').run(nextStatus === 'suspended' ? 'active' : nextStatus, service.order_id);
    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'status',
      service.status,
      nextStatus,
      nextStatus === 'active'
        ? `Đã cấp phát VPS Proxmox ${cleanNode} · VMID ${fields.proxmoxVmid}`
        : started
          ? `Đã tạo VM Proxmox ${cleanNode} · VMID ${fields.proxmoxVmid}; chờ nhập địa chỉ kết nối`
          : `Đã tạo VM Proxmox ${cleanNode} · VMID ${fields.proxmoxVmid} và giữ máy tắt theo lựa chọn`,
      now,
    );
    if (provisionJobId) {
      scrubProvisionJobSecret(db, provisionJobId);
      const result = claimToken
        ? db.query(`UPDATE proxmox_provision_jobs
            SET status = 'complete', phase = CASE WHEN ? = 1 THEN phase ELSE 'stopped' END, error = NULL, updated_at = ?, claim_token = NULL, claimed_until = NULL
            WHERE id = ? AND status = 'running' AND claim_token = ?`)
          .run(started ? 1 : 0, now, provisionJobId, claimToken)
        : db.query(`UPDATE proxmox_provision_jobs
            SET status = 'complete', phase = CASE WHEN ? = 1 THEN phase ELSE 'stopped' END, error = NULL, updated_at = ?
            WHERE id = ? AND status = 'running'`)
          .run(started ? 1 : 0, now, provisionJobId);
      if (!result.changes) throw new Error('provision job unavailable');
    }
  });
  run.immediate();
}

export function listServerSchedules(serviceId: string, accountId: number): ServerSchedule[] {
  if (!isValidServiceId(serviceId)) return [];
  return database().query<ServerSchedule, [string, number]>(
    'SELECT * FROM server_schedules WHERE service_id = ? AND account_id = ? ORDER BY run_hour, run_minute, created_at DESC'
  ).all(serviceId, accountId);
}

export function createServerSchedule(
  serviceId: string,
  accountId: number,
  input: { name: string; action: string; frequency: string; weekday?: number | null; runHour: number; runMinute: number },
  actorId: number = accountId,
) {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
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
    const existing = db.query<{ status: string; kind: string; proxmox_node: string | null; proxmox_vmid: number | null; expires_at: number }, [string, number]>(
      'SELECT status, kind, proxmox_node, proxmox_vmid, expires_at FROM services WHERE id = ? AND account_id = ?'
    ).get(serviceId, accountId);
    if (!existing || existing.kind !== 'vps' || existing.status !== 'active'
      || !existing.proxmox_node || !existing.proxmox_vmid || existing.expires_at <= Date.now()) {
      throw new Error('Lịch chỉ tạo được cho VPS Proxmox đang hoạt động và còn hạn.');
    }
    const count = db.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM server_schedules WHERE service_id = ?').get(serviceId)?.n ?? 0;
    if (count >= 12) throw new Error('schedule limit reached');
    const now = Date.now();
    db.query(`INSERT INTO server_schedules
      (id, service_id, account_id, name, action, frequency, weekday, run_hour, run_minute, enabled, enabled_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(randomUUID(), serviceId, accountId, name, input.action, input.frequency, weekday, input.runHour, input.runMinute, now, now);
    recordServiceEvent(db, serviceId, actorId, 'status', existing.status, existing.status, `Tạo lịch tác vụ "${name}" (${input.action})`, now);
  });
  run.immediate();
}

export function toggleServerSchedule(scheduleId: string, serviceId: string, accountId: number, enabled: boolean, actorId: number = accountId) {
  if (!/^[0-9a-f-]{36}$/i.test(scheduleId) || !isValidServiceId(serviceId)) throw new Error('invalid schedule');
  const db = database();
  const run = db.transaction(() => {
    const svc = db.query<{ status: string; proxmox_node: string | null; proxmox_vmid: number | null; expires_at: number }, [string, number]>(
      'SELECT status, proxmox_node, proxmox_vmid, expires_at FROM services WHERE id = ? AND account_id = ?',
    ).get(serviceId, accountId);
    if (enabled && (!svc || svc.status !== 'active' || !svc.proxmox_node || !svc.proxmox_vmid || svc.expires_at <= Date.now())) {
      throw new Error('Lịch chỉ bật được cho VPS Proxmox đang hoạt động và còn hạn.');
    }
    const now = Date.now();
    const result = db.query(
      'UPDATE server_schedules SET enabled = ?, enabled_at = CASE WHEN ? = 1 THEN ? ELSE enabled_at END WHERE id = ? AND service_id = ? AND account_id = ?'
    ).run(enabled ? 1 : 0, enabled ? 1 : 0, now, scheduleId, serviceId, accountId);
    if (!result.changes) throw new Error('schedule not found');
    // Audit attribution is the real actor (staff included), not the owner.
    if (svc) recordServiceEvent(db, serviceId, actorId, 'status', svc.status, svc.status, `${enabled ? 'Bật' : 'Tắt'} lịch tác vụ VPS`, now);
  });
  run.immediate();
}

export function deleteServerSchedule(scheduleId: string, serviceId: string, accountId: number, actorId: number = accountId) {
  if (!/^[0-9a-f-]{36}$/i.test(scheduleId) || !isValidServiceId(serviceId)) throw new Error('invalid schedule');
  const db = database();
  const run = db.transaction(() => {
    const svc = db.query<{ status: string }, [string, number]>(
      'SELECT status FROM services WHERE id = ? AND account_id = ?',
    ).get(serviceId, accountId);
    const result = db.query(
      'DELETE FROM server_schedules WHERE id = ? AND service_id = ? AND account_id = ?'
    ).run(scheduleId, serviceId, accountId);
    if (!result.changes) throw new Error('schedule not found');
    if (svc) recordServiceEvent(db, serviceId, actorId, 'status', svc.status, svc.status, 'Xóa lịch tác vụ VPS', Date.now());
  });
  run.immediate();
}

export async function runDueServerSchedules(now = Date.now()) {
  if (!proxmoxConfigured()) return 0;
  const db = database();
  /* Lịch dùng giờ Việt Nam; tính lần chạy gần nhất để vẫn bắt được lịch sát nửa đêm. */
  const offset = 7 * 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;
  const runWindow = 30 * 60 * 1000;
  const maxScheduleAttempts = 3;
  const vnNow = new Date(now + offset);
  const currentDay = vnNow.getUTCDay();
  const vnTodayStart = Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate()) - offset;

  /* Bounded tick: this runs inside the 15-minute billing scheduler,
     and each due schedule awaits Proxmox (15s request timeout;
     snapshot/backup also list+prune). Loading EVERY enabled schedule
     and firing sequentially meant a few hundred aligned schedules
     (12 per VPS, users pick round hours) stalled the billing tick
     for tens of minutes, delaying suspensions/waitlist/domain
     reverify behind it. Prefilter to the catch-up window in SQL,
     cap the tick (oldest slots first; the remainder is still inside
     the 30-minute window on the next tick), and run a small pool —
     grouped by service so one VPS's own actions keep their order. */
  /* The LIMIT must apply to schedules that are actually still due:
     filtering already-run / attempt-exhausted / not-yet-existing
     rows only in JS would let the first 200 (already submitted)
     rows permanently shadow the remainder on every later tick
     inside the window. Mirror the JS guards in SQL via slot_at;
     JS re-checks them anyway before claiming. */
  const due = db.query<ServerSchedule & { proxmox_node: string; proxmox_vmid: number }, number[]>(`
    WITH candidates AS (
      SELECT sc.*, s.proxmox_node, s.proxmox_vmid,
        CASE WHEN ? + (sc.run_hour * 60 + sc.run_minute) * 60000 <= ?
          THEN ? + (sc.run_hour * 60 + sc.run_minute) * 60000
          ELSE ? + (sc.run_hour * 60 + sc.run_minute) * 60000 - 86400000
        END AS slot_at
      FROM server_schedules sc
      JOIN services s ON s.id = sc.service_id
      WHERE sc.enabled = 1
        AND s.status = 'active'
        AND s.expires_at > ?
        AND s.proxmox_node IS NOT NULL
        AND s.proxmox_vmid IS NOT NULL
    )
    SELECT * FROM candidates
    WHERE ? - slot_at <= ?
      AND slot_at >= created_at
      AND slot_at >= COALESCE(enabled_at, 0)
      AND (frequency <> 'weekly'
        OR weekday = CASE WHEN slot_at < ? THEN (? + 6) % 7 ELSE ? END)
      AND (last_run_at IS NULL OR last_run_at < slot_at)
      AND (last_attempt_at IS NULL OR last_attempt_at < slot_at
        OR attempt_count < ?)
    ORDER BY slot_at ASC, created_at ASC
    LIMIT 200
  `).all(
    vnTodayStart, now, vnTodayStart, vnTodayStart, now,
    now, runWindow, vnTodayStart, currentDay, currentDay,
    maxScheduleAttempts,
  );

  let submitted = 0;
  const processSchedule = async (
    item: ServerSchedule & { proxmox_node: string; proxmox_vmid: number },
  ): Promise<void> => {
    const scheduledMinutes = item.run_hour * 60 + item.run_minute;
    const todayRunAt = vnTodayStart + scheduledMinutes * 60 * 1000;
    const scheduledAt = todayRunAt <= now ? todayRunAt : todayRunAt - dayMs;
    const scheduledDay = scheduledAt < vnTodayStart ? (currentDay + 6) % 7 : currentDay;

    if (now - scheduledAt > runWindow) return;
    /* Hunt60: a schedule created (or re-enabled) minutes after its slot
       must not retro-fire inside the catch-up window — a 05:00 shutdown
       created at 05:10 first runs tomorrow, not immediately. Catch-up
       still applies to schedules that already existed at the slot. */
    if (scheduledAt < Math.max(item.created_at, item.enabled_at ?? 0)) return;
    /* Hunt60: skip without burning attempts when no Proxmox link is
       configured at all (config removed after the runner started). */
    if (!proxmoxConfigured(item.proxmox_node)) return;
    if (item.frequency === 'weekly' && item.weekday !== scheduledDay) return;
    if (item.last_run_at !== null && item.last_run_at >= scheduledAt) return;
    /* Cho phép thử lại trong cửa sổ 30 phút nhưng giới hạn số lần để lỗi kéo dài không gọi Proxmox liên tục. */
    const attempts = item.last_attempt_at !== null && item.last_attempt_at >= scheduledAt ? item.attempt_count : 0;
    if (attempts >= maxScheduleAttempts) return;
    /* M6: atomic claim before awaiting Proxmox. The UPDATE only lands
       when the row still matches what we read and no other runner holds
       a fresh claim (last_status marker + 5-minute lease), so scheduler
       + admin maintenance (or two API processes) cannot double-fire.
       The claim itself counts as the attempt; failures keep it. */
    const claim = db.query(`
      UPDATE server_schedules
      SET last_attempt_at = ?, attempt_count = ?, last_status = 'Đang gửi task…'
      WHERE id = ? AND enabled = 1
        AND (last_run_at IS NULL OR last_run_at < ?)
        AND attempt_count = ?
        AND last_attempt_at IS ?
        AND (COALESCE(last_status, '') <> 'Đang gửi task…' OR COALESCE(last_attempt_at, 0) <= ?)
    `).run(now, attempts + 1, item.id, scheduledAt, item.attempt_count, item.last_attempt_at, now - 5 * 60_000);
    if (!claim.changes) return;

    // Re-check the service right before firing: it may have been
    // suspended/terminated/rebuilt while earlier schedules ran.
    const freshSvc = db.query<{ status: string; expires_at: number; proxmox_node: string | null; proxmox_vmid: number | null }, [string]>(
      'SELECT status, expires_at, proxmox_node, proxmox_vmid FROM services WHERE id = ?',
    ).get(item.service_id);
    if (!freshSvc || freshSvc.status !== 'active' || freshSvc.expires_at <= now
      || freshSvc.proxmox_node !== item.proxmox_node || freshSvc.proxmox_vmid !== item.proxmox_vmid) {
      db.query('UPDATE server_schedules SET last_status = ? WHERE id = ?')
        .run('Bỏ qua: dịch vụ không còn hoạt động hoặc đã đổi VM', item.id);
      return;
    }
    let sent = false;
    let statusText = 'Đã gửi task; chưa xác nhận kết quả';
    try {
      let task: ProxmoxPowerTask;
      if (item.action === 'snapshot') {
        const localRunDate = new Date(scheduledAt + offset).toISOString().slice(0, 10).replaceAll('-', '');
        const snapName = `auto_${localRunDate}_${String(item.run_hour).padStart(2, '0')}${String(item.run_minute).padStart(2, '0')}_${item.id.slice(0, 8)}`;
        task = await createProxmoxSnapshot(item.proxmox_node, item.proxmox_vmid, snapName, `Lịch: ${item.name}`, { pruneOldest: true });
      } else if (item.action === 'backup') {
        task = await createProxmoxBackup(item.proxmox_node, item.proxmox_vmid, undefined, `micahost-auto-${item.service_id.slice(0, 12)}`, { pruneOldest: true });
      } else {
        task = await runProxmoxPowerAction(item.proxmox_node, item.proxmox_vmid, item.action);
      }
      statusText = `Đã gửi task ${task.taskId}`;
      /* Round11: the external task exists from here. Mark sent BEFORE
         recording the event — an event-insert failure used to land in
         the catch below, leave sent=false, and the retry window
         re-fired the power/snapshot/backup action a second time. */
      sent = true;
      try {
        recordServiceEvent(db, item.service_id, null, 'status', 'active', 'active', `Đã gửi lịch "${item.name}" (${item.action}) tới Proxmox · ${task.taskId}`, now);
      } catch (error) {
        log.error('schedule.event_record_failed', { scheduleId: item.id, err: error });
      }
    } catch (error) {
      statusText = error instanceof Error ? `Lỗi: ${error.message.slice(0, 120)}` : 'Lỗi gửi tác vụ';
    }
    if (sent) {
      submitted++;
      db.query('UPDATE server_schedules SET last_run_at = ?, last_attempt_at = ?, attempt_count = 0, last_status = ? WHERE id = ?')
        .run(now, now, statusText, item.id);
    } else {
      // Attempt already counted by the claim; only record the outcome.
      db.query('UPDATE server_schedules SET last_status = ? WHERE id = ?')
        .run(statusText, item.id);
    }
  };
  const byService = new Map<string, typeof due>();
  for (const item of due) {
    const group = byService.get(item.service_id) ?? [];
    group.push(item);
    byService.set(item.service_id, group);
  }
  const groups = [...byService.values()];
  await Promise.all(Array.from(
    { length: Math.min(4, groups.length) },
    async () => {
      for (;;) {
        const group = groups.shift();
        if (!group) return;
        for (const item of group) {
          try {
            await processSchedule(item);
          } catch (error) {
            /* Round11: a DB failure recording one schedule's outcome
               must not abort the remaining groups this tick. */
            log.error('schedule.process_failed', { scheduleId: item.id, err: error });
          }
        }
      }
    },
  ));
  return submitted;
}

export type InfraDriver = 'proxmox' | 'docker' | 'mica-agent';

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
  /* Live agent health (server/agent-health.ts); absent on old rows. */
  agent_status?: string | null;
  agent_last_seen_at?: number | null;
  agent_last_probe_at?: number | null;
  agent_latency_ms?: number | null;
  agent_consecutive_failures?: number | null;
  agent_last_error?: string | null;
  agent_version?: string | null;
  agent_next_probe_at?: number | null;
  agent_features?: string | null;
  agent_protocol?: number | null;
}

/** Default node view: metadata only, never the decrypted auth_token.
 *  Callers that genuinely need the token (placement/provisioning,
 *  agent/docker fetch, wake push, health, rotation, clash check)
 *  must use listInfraNodesWithToken()/getInfraNodeWithToken(). */
export type InfraNodePublic = Omit<InfraNode, 'auth_token'>;

/**
 * M7 (bughunt11): auth_token is encrypted at rest (secret-box, AAD =
 * node id). WithToken reads decrypt transparently; legacy plaintext
 * rows are encrypted in place on first read. The default
 * list/get/save views strip auth_token entirely, so page props and
 * other metadata consumers never hold the plaintext token.
 */
function hydrateInfraNode(row: InfraNode): InfraNode {
  if (!row.auth_token) return row;
  if (!isEncryptedSecret(row.auth_token)) {
    try {
      database().query('UPDATE infra_nodes SET auth_token = ? WHERE id = ?')
        .run(encryptInfraNodeToken(row.id, row.auth_token), row.id);
    } catch { /* read still succeeds with plaintext token */ }
    return row;
  }
  return { ...row, auth_token: decryptInfraNodeToken(row.id, row.auth_token) };
}

function stripInfraNodeToken(node: InfraNode): InfraNodePublic {
  const { auth_token: _stripped, ...rest } = node;
  return rest;
}

/** Explicit token-bearing list for placement/agent/docker/wake paths. */
export function listInfraNodesWithToken(): InfraNode[] {
  return database()
    .query<InfraNode, []>('SELECT * FROM infra_nodes ORDER BY enabled DESC, driver, name')
    .all()
    .map(hydrateInfraNode);
}

export function listInfraNodes(): InfraNodePublic[] {
  // Strip the stored value without decrypting: metadata readers
  // never materialize plaintext tokens at all.
  return database()
    .query<InfraNode, []>('SELECT * FROM infra_nodes ORDER BY enabled DESC, driver, name')
    .all()
    .map(stripInfraNodeToken);
}

/** Hunt64: public status page node view — driver/location/enabled only.
 *  The full row carries the node name, endpoint and decrypted agent
 *  token; none of that belongs in a public page's scope, even unrendered. */
export interface PublicInfraNode {
  driver: string;
  location: string;
  enabled: number;
}

export function listPublicInfraNodes(): PublicInfraNode[] {
  return database()
    .query<PublicInfraNode, []>('SELECT driver, location, enabled FROM infra_nodes')
    .all();
}

/** Explicit token-bearing read for agent/docker/wake/rotation paths. */
export function getInfraNodeWithToken(id: string): InfraNode | null {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const row = database().query<InfraNode, [string]>('SELECT * FROM infra_nodes WHERE id = ?').get(id) ?? null;
  return row ? hydrateInfraNode(row) : null;
}

export function getInfraNode(id: string): InfraNodePublic | null {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const row = database().query<InfraNode, [string]>('SELECT * FROM infra_nodes WHERE id = ?').get(id) ?? null;
  return row ? stripInfraNodeToken(row) : null;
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
  /** Acting admin account (M7), REQUIRED fail-closed: a numeric
   *  account id (endpoint/driver/token changes and enabling then
   *  require full admin), or the explicit 'system' marker for
   *  trusted internal callers (OVH provisioning, token rotation).
   *  Missing/invalid actor throws instead of silently bypassing. */
  actorId: number | 'system';
}): InfraNodePublic {
  if (input.actorId !== 'system'
    && !(typeof input.actorId === 'number' && Number.isInteger(input.actorId) && input.actorId > 0)) {
    throw new Error('saveInfraNode requires an explicit actorId (admin account id or \'system\')');
  }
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
  if (driver !== 'proxmox' && driver !== 'docker' && driver !== 'mica-agent') throw new Error('invalid infra driver');
  if (endpoint.length < 4 || endpoint.length > 512 || /[\r\n\0]/.test(endpoint)) throw new Error('invalid infra endpoint');
  validateInfraEndpoint(driver, endpoint);
  if (defaultNode.length > 160 || /[\r\n\0]/.test(defaultNode)) throw new Error('invalid default node');
  if (location.length > 64 || /[<>\r\n]/.test(location)) throw new Error('invalid location');
  if (!Number.isInteger(cpuCores) || cpuCores < 1 || cpuCores > 1024) throw new Error('invalid cpu cores');
  if (!Number.isInteger(ramGb) || ramGb < 1 || ramGb > 4096) throw new Error('invalid ram gb');
  if (!Number.isInteger(diskGb) || diskGb < 10 || diskGb > 500_000) throw new Error('invalid disk gb');

  const db = database();
  const now = Date.now();
  const existing = input.id ? getInfraNodeWithToken(input.id) : null;
  const id = existing?.id ?? randomUUID();
  const rawToken = (input.authToken ?? '').trim();
  if (/[\r\n\0]/.test(rawToken) || rawToken.length > 1024) throw new Error('invalid auth token');
  // M7: repointing an existing node (endpoint/driver) or rotating its
  // token is full-admin only — staff bit 2 must not be able to aim the
  // stored agent token (sent by the health probe within a minute) at
  // an attacker server. A changed endpoint additionally requires the
  // token to be re-entered explicitly: the stored token is never
  // silently carried to a new endpoint.
  const endpointChanged = Boolean(existing && existing.endpoint !== endpoint);
  const sensitiveChange = Boolean(existing && (endpointChanged
    || existing.driver !== driver
    || (rawToken !== '' && rawToken !== existing.auth_token)));
  if (sensitiveChange && input.actorId !== 'system' && !isFullAdmin(input.actorId)) {
    throw new Error('Chỉ quản trị tối cao mới được đổi endpoint/driver/token của node hạ tầng.');
  }
  if (endpointChanged && !rawToken) {
    throw new Error('Endpoint node đã thay đổi: hãy nhập lại auth token cho endpoint mới (token cũ không tự chuyển sang endpoint mới).');
  }
  const tokenToSave = rawToken || existing?.auth_token || '';
  if (driver === 'mica-agent' && tokenToSave.length < 32) {
    throw new Error('Mica Agent token must be at least 32 characters');
  }
  // Creating an already-enabled node (or enabling one) puts it into
  // placement, which receives customer secrets on provision. Limited
  // staff must not be able to aim that traffic at their own server:
  // enabling is full-admin only, staff-created nodes stay disabled.
  const enabling = enabled === 1 && (!existing || existing.enabled !== 1);
  if (enabling && input.actorId !== 'system' && !isFullAdmin(input.actorId)) {
    throw new Error('Chỉ quản trị tối cao mới được tạo/bật node hạ tầng đang hoạt động. Node do nhân viên tạo phải ở trạng thái tắt chờ duyệt.');
  }
  if (rawToken && driver === 'mica-agent') {
    if (new Set(rawToken).size < 8) {
      throw new Error('Mica Agent token quá yếu (ít ký tự phân biệt). Hãy dùng token ngẫu nhiên.');
    }
    const clash = listInfraNodesWithToken().some((node) => node.id !== id && node.auth_token && node.auth_token === rawToken);
    if (clash) throw new Error('Mica Agent token đang trùng với node khác. Mỗi node phải có token riêng.');
  }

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
  {
    const cidrMatch = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(natInternalCidr);
    const octets = cidrMatch ? cidrMatch.slice(1, 5).map(Number) : [];
    const prefix = cidrMatch ? Number(cidrMatch[5]) : -1;
    if (!cidrMatch || octets.some((n) => n > 255) || prefix < 8 || prefix > 30) {
      throw new Error('invalid NAT internal CIDR');
    }
    // Base must be the network address so slot IPs stay inside.
    const base = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
    const hostBits = 32 - prefix;
    if (hostBits >= 32 || (base & ((1 << hostBits) - 1)) !== 0) {
      throw new Error('NAT internal CIDR must be a network address');
    }
  }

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
    id, name, driver, endpoint, encryptInfraNodeToken(id, tokenToSave), defaultNode, location, cpuCores, ramGb, diskGb,
    natEnabled, natPublicHost, natPortStart, natPortEnd, natPortsPerVps, natInternalCidr,
    enabled, existing?.created_at ?? now, now,
  );

  if (sensitiveChange || !existing) {
    // L11: an endpoint/token fix must be probed immediately, not after
    // up to 15 minutes of accumulated backoff.
    try {
      db.query(`UPDATE infra_nodes SET agent_status = 'unknown',
          agent_consecutive_failures = 0, agent_last_error = NULL,
          agent_next_probe_at = NULL WHERE id = ?`).run(id);
    } catch { /* pre-health-columns DB */ }
  }
  const saved = getInfraNode(id)!;
  // Prod5: node vừa chuyển sang bật (tạo mới đã bật, hoặc tắt -> bật qua
  // admin toggle / OVH enableProvisionedNode — mọi đường bật đều qua đây)
  // là lúc mở bán thật: báo interest + kiểm slot waitlist cho gói đã xuất
  // bản. Cả hai claim-first idempotent nên bật lại không báo trùng. Chạy
  // nền, lỗi chỉ log + audit, không bao giờ chặn việc bật node.
  if (enabled === 1 && (!existing || existing.enabled !== 1)) {
    void notifySalesOpenAfterNodeEnable(saved, input.actorId === 'system' ? null : input.actorId).catch(() => {});
  }
  return saved;
}

/**
 * Báo mở bán sau khi bật node: interest (notifyInterestIfSalesOpen tự
 * kiểm node bật + gói đã xuất bản) và waitlist (notifyWaitlistIfSlotFree
 * tự kiểm quota + gói đã xuất bản). Mỗi nhánh lỗi riêng vẫn chạy nhánh
 * còn lại; kết quả/lỗi ghi log + admin audit. Không throw.
 * `deps` chỉ để test注入 lỗi — production dùng hàm thật.
 */
export async function notifySalesOpenAfterNodeEnable(
  node: Pick<InfraNode, 'id' | 'name'>,
  actorId: number | null = null,
  deps: {
    notifyInterest?: () => Promise<unknown[]>;
    notifyWaitlist?: () => Promise<unknown[]>;
  } = {},
): Promise<{ interestNotified: number; waitlistNotified: number; errors: string[] }> {
  const errors: string[] = [];
  let interestNotified = 0;
  let waitlistNotified = 0;
  try {
    interestNotified = (await (deps.notifyInterest ?? (() => notifyInterestIfSalesOpen()))()).length;
  } catch (error) {
    errors.push(`interest: ${error instanceof Error ? error.message : 'unknown error'}`);
    log.error('node_enable.interest_notify_failed', { nodeId: node.id, err: error });
  }
  try {
    waitlistNotified = (await (deps.notifyWaitlist ?? (() => notifyWaitlistIfSlotFree()))()).length;
  } catch (error) {
    errors.push(`waitlist: ${error instanceof Error ? error.message : 'unknown error'}`);
    log.error('node_enable.waitlist_notify_failed', { nodeId: node.id, err: error });
  }
  try {
    recordAdminAudit(actorId, errors.length ? 'Báo mở bán sau bật node (có lỗi)' : 'Báo mở bán sau bật node',
      'infra_node', node.id,
      `${node.name} · interest đã báo ${interestNotified} · waitlist đã báo ${waitlistNotified}`
      + (errors.length ? ` · lỗi: ${errors.join('; ')}` : ''));
  } catch (error) {
    log.error('node_enable.notify_audit_failed', { nodeId: node.id, err: error });
  }
  if (interestNotified || waitlistNotified) {
    log.info('node_enable.sales_open_notified', { nodeId: node.id, interestNotified, waitlistNotified });
  }
  return { interestNotified, waitlistNotified, errors };
}

export function getInfraNodeNatStats(node: Pick<InfraNode, 'id' | 'nat_enabled' | 'nat_port_start' | 'nat_port_end' | 'nat_ports_per_vps'>) {
  const step = Math.max(2, node.nat_ports_per_vps || 20);
  const totalSlots = node.nat_enabled === 1 && node.nat_port_end > node.nat_port_start
    ? Math.floor((node.nat_port_end - node.nat_port_start + 1) / step)
    : 0;
  const usedRows = database()
    .query<{ id: string; ssh_port: number | null; nat_port_start: number | null }, [string]>(
      `SELECT id, ssh_port, nat_port_start FROM services
        WHERE infra_node_id = ? AND nat_port_start IS NOT NULL
          AND (status <> 'terminated' OR EXISTS (
            SELECT 1 FROM resource_cleanup_jobs c
            WHERE c.service_id = services.id AND c.status = 'pending'))`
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

export function selectBestNatNode(location?: string): InfraNodePublic | null {
  const nodes = listInfraNodes().filter((n) => n.enabled === 1 && n.nat_enabled === 1);
  if (!nodes.length) return null;
  const loc = (location ?? '').trim().toLowerCase();
  // Bughunt44: location is a hard filter, not a preference (same rule
  // as the IP pool). A service sold in one location must never land
  // on a NAT node in another while its row keeps claiming the sold
  // location; no matching node fails loudly for the admin instead.
  const candidates = nodes
    .filter((node) => !loc || node.location.trim().toLowerCase() === loc)
    .map((node) => ({ node, stats: getInfraNodeNatStats(node) }))
    .filter((entry) => entry.stats.freeSlots > 0);
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const aRatio = a.stats.totalSlots > 0 ? a.stats.usedSlots / a.stats.totalSlots : 1;
    const bRatio = b.stats.totalSlots > 0 ? b.stats.usedSlots / b.stats.totalSlots : 1;
    return aRatio - bRatio;
  });
  return candidates[0].node;
}

function natSlotInternalIp(cidr: string, slotIndex: number): string {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec((cidr || '').trim());
  if (!match) throw new Error('invalid NAT internal CIDR');
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  if (octets.some((n) => n > 255) || prefix < 8 || prefix > 30) {
    throw new Error('invalid NAT internal CIDR');
  }
  const base = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const hostCount = 2 ** (32 - prefix);
  const offset = 2 + slotIndex;
  if (offset >= hostCount - 1) throw new Error('NAT internal CIDR exhausted for slot');
  const ip = (base + offset) >>> 0;
  return `${(ip >>> 24) & 255}.${(ip >>> 16) & 255}.${(ip >>> 8) & 255}.${ip & 255}`;
}

export function allocateNatBlockOnNode(db: ReturnType<typeof database>, node: InfraNodePublic, serviceId: string) {
  const step = Math.max(2, node.nat_ports_per_vps || 20);
  const totalSlots = Math.floor((node.nat_port_end - node.nat_port_start + 1) / step);
  if (totalSlots <= 0) throw new Error('Node NAT port pool exhausted');
  const takenRows = db
    .query<{ ssh_port: number | null; nat_port_start: number | null; nat_port_end: number | null }, [string, string]>(
      `SELECT ssh_port, nat_port_start, nat_port_end FROM services
        WHERE infra_node_id = ? AND id <> ?
          AND (status <> 'terminated' OR EXISTS (
            SELECT 1 FROM resource_cleanup_jobs c
            WHERE c.service_id = services.id AND c.status = 'pending'))
          AND (ssh_port IS NOT NULL OR nat_port_start IS NOT NULL)`
    )
    .all(node.id, serviceId);
  const intervals = takenRows.map((r) => {
    const lo = Math.min(r.ssh_port ?? Infinity, r.nat_port_start ?? Infinity);
    const hi = Math.max(r.ssh_port ?? -Infinity, r.nat_port_end ?? r.nat_port_start ?? -Infinity);
    return { lo, hi };
  }).filter((iv) => Number.isFinite(iv.lo) && Number.isFinite(iv.hi));
  let chosenSlot = -1;
  for (let i = 0; i < totalSlots; i += 1) {
    const lo = node.nat_port_start + i * step;
    const hi = lo + step - 1;
    if (!intervals.some((iv) => lo <= iv.hi && iv.lo <= hi)) {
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
         ip_address = CASE WHEN ip_address IS NULL OR ip_address = ''
           OR ip_address LIKE '10.%' OR ip_address LIKE '192.168.%'
           OR ip_address LIKE '172.16.%' OR ip_address LIKE '172.17.%' OR ip_address LIKE '172.18.%'
           OR ip_address LIKE '172.19.%' OR ip_address LIKE '172.2_.%' OR ip_address LIKE '172.30.%' OR ip_address LIKE '172.31.%'
           THEN ? ELSE ip_address END,
         ssh_port = ?,
         nat_public_host = ?,
         nat_port_start = ?,
         nat_port_end = ?
     WHERE id = ?`
  ).run(node.id, internalIp, sshPort, host || null, natPortStart, natPortEnd, serviceId);
  // Node view here is already token-free (InfraNodePublic).
  return { node, sshPort, natPortStart, natPortEnd, internalIp, publicHost: host };
}

export function adminAssignServiceNatNode(serviceId: string, nodeId?: string, adminId = 0) {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
  const db = database();
  const run = db.transaction(() => {
    const srv = db.query<{ id: string; location: string; status: string; kind: string; panel_type: string; docker_container_id: string | null }, [string]>(
      'SELECT id, location, status, kind, panel_type, docker_container_id FROM services WHERE id = ?'
    ).get(serviceId);
    if (!srv || srv.kind !== 'vps' || srv.panel_type !== 'vps'
      || !['active', 'suspended', 'pending', 'provisioning'].includes(srv.status)) {
      throw new Error('Chỉ gán NAT cho VPS đang hoạt động/tạm ngưng/chờ cấp phát.');
    }
    if (srv.docker_container_id) {
      throw new Error('VPS container không gán NAT qua node khác (sẽ ghi đè infra_node_id của container).');
    }
    const node = nodeId ? getInfraNode(nodeId) : selectBestNatNode(srv.location);
    if (!node || node.enabled !== 1 || node.nat_enabled !== 1) throw new Error('No active NAT node available');
    if (node.location && srv.location
      && node.location.trim().toLowerCase() !== srv.location.trim().toLowerCase()) {
      throw new Error('Node NAT không cùng vị trí với dịch vụ.');
    }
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
  // Bughunt59: nulling infra_node_id under a live (or terminated but
  // not yet container-deleted) service strands its container/files
  // on the node with no record left to delete them by — a silent
  // privacy/capacity leak. Refuse until every attached container is
  // gone; terminated game/code rows clear via the deletion sweep.
  const run = db.transaction(() => {
    const attached = db.query<{ n: number }, [string]>(`
      SELECT COUNT(*) AS n FROM services
      WHERE infra_node_id = ? AND docker_container_id IS NOT NULL
        AND container_deleted_at IS NULL`).get(id)?.n ?? 0;
    if (attached > 0) {
      throw new Error(`Node còn ${attached} container dịch vụ chưa xóa; chấm dứt dịch vụ và chờ lượt dọn xóa container trước khi xóa node.`);
    }
    const pendingCleanup = db.query<{ n: number }, [string]>(`
      SELECT COUNT(*) AS n FROM resource_cleanup_jobs
      WHERE infra_node_id = ? AND status = 'pending'`).get(id)?.n ?? 0;
    if (pendingCleanup > 0) {
      throw new Error(`Node còn ${pendingCleanup} tác vụ dọn tài nguyên đang chờ; chờ lượt dọn hoàn tất trước khi xóa node.`);
    }
    db.query(`UPDATE services SET infra_node_id = NULL, nat_public_host = NULL,
      nat_port_start = NULL, nat_port_end = NULL WHERE infra_node_id = ?`).run(id);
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
    natPublicHost?: string;
    workspaceRoot?: string;
    driver?: 'docker' | 'mica-agent';
  },
) {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
  const cleanContainer = fields.containerId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(cleanContainer)) throw new Error('invalid container ID');
  const cleanHost = fields.hostname.trim().toLowerCase();
  const cleanIp = canonicalIpAddress((fields.ipAddress ?? '').trim().split('/')[0]);
  if (cleanIp && isIP(cleanIp) === 0) throw new Error('invalid IP');
  // External review: nat_public_host may be a hostname; it belongs in
  // services.nat_public_host, never in ip_address (which demands an IP).
  const cleanNatHost = (fields.natPublicHost ?? '').trim().toLowerCase();
  if (cleanNatHost && (cleanNatHost.length > 253 || !/^[a-z0-9.:-]+$/.test(cleanNatHost))) {
    throw new Error('invalid NAT public host');
  }
  const cleanRoot = cleanWorkspaceRoot(fields.workspaceRoot);

  const db = database();
  const run = db.transaction(() => {
    const service = db.query<{ status: string; kind: string; panel_type: string; order_id: string; product_name: string; activated_at: number | null }, [string]>(
      'SELECT status, kind, panel_type, order_id, product_name, activated_at FROM services WHERE id = ?'
    ).get(serviceId);
    if (!service || (service.kind !== 'vps' && service.panel_type !== 'web' && service.panel_type !== 'game' && service.panel_type !== 'code') || !['pending', 'provisioning', 'failed'].includes(service.status)) {
      throw new Error('service unavailable');
    }
    if (fields.infraNodeId) {
      const node = getInfraNode(fields.infraNodeId);
      if (!node) throw new Error('infra node không tồn tại');
      if (fields.driver && node.driver !== fields.driver) throw new Error('driver không khớp infra node');
    }
    assertServiceMappingFree(db, serviceId, {
      infraNodeId: fields.infraNodeId ?? null, dockerContainerId: cleanContainer,
      ipAddress: cleanIp && cleanIp !== cleanNatHost ? cleanIp : null,
    });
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
      nat_public_host = COALESCE(?, nat_public_host),
      infra_driver = ?, infra_node_id = ?, docker_container_id = ?, docker_image = ?, workspace_root = ?,
      activated_at = COALESCE(activated_at, ?) WHERE id = ?`)
      .run(cleanHost || null, cleanIp || null, cleanNatHost || null, fields.driver ?? 'docker', fields.infraNodeId ?? null, cleanContainer, fields.image.trim(), cleanRoot, now, serviceId);
    if (cleanIp && cleanIp !== cleanNatHost) {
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
      `Đã tạo và gắn container ${cleanContainer.slice(0, 16)} (${fields.image.trim()}) qua ${fields.driver === 'mica-agent' ? 'Mica Agent' : 'Docker'}`,
      now,
    );
  });
  run.immediate();
}

export interface NodeAllocation {
  cores: number;
  memoryMb: number;
  diskMb: number;
}

/** Location/capacity-aware container node choice. Nodes whose location
 *  matches the service location are preferred (wrong-location placement
 *  only when no node declares that location); nodes without room for the
 *  plan (against current non-terminated allocations) are skipped; among
 *  the rest, Mica Agent nodes win, then the least-loaded by RAM. A node
 *  capacity of 0 means "unknown" and never blocks placement. */
export function selectContainerNode<T extends InfraNodePublic>(
  nodes: T[],
  location: string,
  need: NodeAllocation,
  allocations: Map<string, NodeAllocation>,
): T | null {
  const fits = (node: T) => {
    const used = allocations.get(node.id) ?? { cores: 0, memoryMb: 0, diskMb: 0 };
    if (node.cpu_cores > 0 && used.cores + need.cores > node.cpu_cores) return false;
    if (node.ram_gb > 0 && used.memoryMb + need.memoryMb > node.ram_gb * 1024) return false;
    if (node.disk_gb > 0 && used.diskMb + need.diskMb > node.disk_gb * 1024) return false;
    return true;
  };
  // Bughunt44: the sold location is a hard filter. Previously, when
  // no node declared the location (plan published ahead of its node,
  // node disabled/blank-location/legacy label), placement silently
  // fell back to any node — a "Hà Nội, VN" order provisioned in
  // Singapore while the service row kept claiming Hà Nội. Now it
  // returns null and provisioning fails loudly with the location in
  // the message. 'Buổi chơi' is the legacy session placeholder, not
  // a place, so it (and blank) may use any node.
  const wanted = location.trim().toLowerCase();
  const pool = wanted && wanted !== 'buổi chơi'
    ? nodes.filter((node) => node.location.trim().toLowerCase() === wanted)
    : nodes;
  // Bughunt16: never place new work on a node the health prober has
  // marked down/degraded — a dead node is usually the least loaded, so
  // load sorting picked it first and every retry re-picked it. Nodes
  // without health data (docker driver / pre-probe) stay eligible; a
  // pinned node bypasses this selection entirely.
  const candidates = pool.filter(fits)
    .filter((node) => node.agent_status !== 'down' && node.agent_status !== 'degraded');
  if (!candidates.length) return null;
  const loadRatio = (node: T) => {
    const used = allocations.get(node.id) ?? { cores: 0, memoryMb: 0, diskMb: 0 };
    return node.ram_gb > 0 ? used.memoryMb / (node.ram_gb * 1024) : 0;
  };
  return candidates.sort((a, b) =>
    Number(b.driver === 'mica-agent') - Number(a.driver === 'mica-agent')
    || loadRatio(a) - loadRatio(b)
    || a.name.localeCompare(b.name),
  )[0];
}

function currentNodeAllocations(
  db: ReturnType<typeof database>,
  excludeServiceId?: string,
): Map<string, NodeAllocation> {
  /* Round9: this scan runs inside the reserve transaction (write
     lock held) on every provision, and materialized + spec-parsed
     one row per allocated service. Distinct (node, cpu, ram, disk)
     combos are a handful — GROUP BY them and multiply. */
  const rows = db.query<{ infra_node_id: string; cpu: string; ram: string; disk: string; cnt: number }, [string | null, string | null]>(
    `SELECT infra_node_id, cpu, ram, disk, COUNT(*) AS cnt FROM services
     WHERE infra_node_id IS NOT NULL AND status IN ('active', 'suspended', 'provisioning', 'pending')
       AND (? IS NULL OR id <> ?)
     GROUP BY infra_node_id, cpu, ram, disk`,
  ).all(excludeServiceId ?? null, excludeServiceId ?? null);
  const allocations = new Map<string, NodeAllocation>();
  for (const row of rows) {
    const current = allocations.get(row.infra_node_id) ?? { cores: 0, memoryMb: 0, diskMb: 0 };
    current.cores += parseSpecCores(row.cpu) * row.cnt;
    current.memoryMb += parseSpecMb(row.ram, 1024) * row.cnt;
    current.diskMb += parseSpecMb(row.disk, 10240) * row.cnt;
    allocations.set(row.infra_node_id, current);
  }
  return allocations;
}

/**
 * M1 (bughunt15): claim the target node on the service row BEFORE the
 * async container create, rechecking capacity inside the same immediate
 * transaction. Previously infra_node_id was only set after creation, so
 * two concurrent provisions both read empty allocations, both passed
 * the capacity check, and oversold the physical node. Returns false
 * when capacity no longer fits (caller fails the provision loudly).
 * Admin-pinned nodes pass checkCapacity=false (respected as-is) but
 * still reserve so automatic placement accounts for them.
 */
export function reserveContainerNodeForProvision(
  serviceId: string,
  node: Pick<InfraNode, 'id' | 'cpu_cores' | 'ram_gb' | 'disk_gb'>,
  need: NodeAllocation,
  checkCapacity: boolean,
): boolean {
  const db = database();
  const run = db.transaction((): boolean => {
    if (checkCapacity) {
      const used = currentNodeAllocations(db, serviceId).get(node.id)
        ?? { cores: 0, memoryMb: 0, diskMb: 0 };
      if (node.cpu_cores > 0 && used.cores + need.cores > node.cpu_cores) return false;
      if (node.ram_gb > 0 && used.memoryMb + need.memoryMb > node.ram_gb * 1024) return false;
      if (node.disk_gb > 0 && used.diskMb + need.diskMb > node.disk_gb * 1024) return false;
    }
    const updated = db.query(
      "UPDATE services SET infra_node_id = ? WHERE id = ? AND status = 'provisioning'",
    ).run(node.id, serviceId);
    return updated.changes === 1;
  });
  return run.immediate();
}

export function markServiceProvisionFailed(serviceId: string, actorId: number | null, reason: string) {
  const db = database();
  /* status_note is customer-visible: never leak node endpoint/IP. */
  const note = redactOriginText(reason.trim()).slice(0, 240) || 'Không thể tự động cấp phát dịch vụ.';
  const run = db.transaction(() => {
    const svc = db.query<{ status: string; order_id: string }, [string]>(
      'SELECT status, order_id FROM services WHERE id = ?'
    ).get(serviceId);
    if (!svc || svc.status !== 'provisioning') return;
    const changed = db.query(
      `UPDATE services SET status = 'failed', status_note = ?,
         provision_claim_token = NULL,
         infra_node_id = CASE WHEN docker_container_id IS NULL THEN NULL ELSE infra_node_id END
       WHERE id = ? AND status = 'provisioning'`
    ).run(note, serviceId);
    if (changed.changes !== 1) return;
    db.query("UPDATE orders SET status = 'failed' WHERE id = ?").run(svc.order_id);
    recordServiceEvent(db, serviceId, actorId, 'status', 'provisioning', 'failed', `Cấp phát tự động lỗi · ${note}`, Date.now());
  });
  run.immediate();
}

export const PROVISION_LEASE_MS = 5 * 60_000;

/** Claim a service for provisioning with a lease (lifecycle đợt 23,
 *  H3): claimed_at + a random token. The claimer heartbeats
 *  claimed_at; if it crashes/hangs, the billing sweep fails the
 *  service after PROVISION_LEASE_MS so it can be retried instead of
 *  sitting in 'provisioning' until expires_at. */
export function claimServiceProvision(serviceId: string) {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
  const result = database().query(
    `UPDATE services SET status = 'provisioning', status_note = NULL,
       provision_claimed_at = ?, provision_claim_token = ?
     WHERE id = ? AND status IN ('pending', 'failed')`
  ).run(Date.now(), randomUUID(), serviceId);
  return result.changes === 1;
}

/** Heartbeat the provisioning lease every 60s while this process
 *  works on the service. Self-terminates when the claim ends (status
 *  left 'provisioning' or the token was cleared/replaced), so early
 *  returns in autoProvisionService cannot leak a live interval. */
function startProvisionLeaseHeartbeat(serviceId: string) {
  const token = database().query<{ provision_claim_token: string | null }, [string]>(
    'SELECT provision_claim_token FROM services WHERE id = ?',).get(serviceId)?.provision_claim_token;
  if (!token) return;
  const timer = setInterval(() => {
    try {
      const updated = database().query(
        `UPDATE services SET provision_claimed_at = ?
          WHERE id = ? AND status = 'provisioning' AND provision_claim_token = ?`,
      ).run(Date.now(), serviceId, token);
      if (!updated.changes) clearInterval(timer);
    } catch { clearInterval(timer); }
  }, 60_000);
  timer.unref?.();
}

/** Billing-tick lease sweep: provisioning services whose lease is
 *  older than PROVISION_LEASE_MS and which have no Proxmox job in
 *  flight are failed (retryable). A reserved container node gets a
 *  deterministic-name cleanup job — the crashed claimer may have
 *  created the container without recording its id. Live leases and
 *  Proxmox-job services are never touched. */
export function failExpiredProvisionLeases(now = Date.now(), limit = 100): number {
  const db = database();
  const rows = db.query<{
    id: string; order_id: string; product_name: string;
    infra_node_id: string | null; docker_container_id: string | null;
    node_driver: string | null;
  }, [number, string, number]>(`
    SELECT s.id, s.order_id, s.product_name, s.infra_node_id,
           s.docker_container_id, n.driver AS node_driver
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN infra_nodes n ON n.id = s.infra_node_id
    WHERE s.status = 'provisioning'
      AND s.provision_claimed_at IS NOT NULL
      AND s.provision_claimed_at < ?
      AND NOT EXISTS (
        SELECT 1 FROM proxmox_provision_jobs j
        WHERE j.service_id = s.id AND j.status IN ('starting', 'running'))
      AND o.product_id <> ?
      AND o.product_name NOT LIKE 'DEMO %'
    ORDER BY s.provision_claimed_at, s.id
    LIMIT ?
  `).all(now - PROVISION_LEASE_MS, demoProductId, Math.max(1, Math.min(500, limit)));
  if (!rows.length) return 0;
  let failed = 0;
  const run = db.transaction(() => {
    for (const svc of rows) {
      const changed = db.query(
        `UPDATE services SET status = 'failed',
           status_note = 'Cấp phát bị gián đoạn; hãy thử lại',
           provision_claim_token = NULL
         WHERE id = ? AND status = 'provisioning'
           AND provision_claimed_at IS NOT NULL AND provision_claimed_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM proxmox_provision_jobs j
             WHERE j.service_id = services.id AND j.status IN ('starting', 'running'))`,
      ).run(svc.id, now - PROVISION_LEASE_MS);
      if (!changed.changes) continue;
      failed += 1;
      if (svc.infra_node_id && !svc.docker_container_id
        && (svc.node_driver === 'mica-agent' || svc.node_driver === 'docker')) {
        enqueueResourceCleanup(db, {
          serviceId: svc.id, kind: 'container', infraNodeId: svc.infra_node_id,
          containerName: `${svc.node_driver === 'mica-agent' ? 'srv' : 'mica'}-${svc.id.slice(0, 12)}`,
        }, now);
      } else if (svc.infra_node_id && svc.docker_container_id) {
        enqueueResourceCleanup(db, {
          serviceId: svc.id, kind: 'container', infraNodeId: svc.infra_node_id,
          containerId: svc.docker_container_id,
        }, now);
      }
      db.query("UPDATE orders SET status = 'failed' WHERE id = ?").run(svc.order_id);
      recordServiceEvent(db, svc.id, null, 'status', 'provisioning', 'failed',
        `${svc.product_name}: cấp phát quá thời gian chờ (lease hết hạn), đã chuyển sang thất bại để thử lại`, now);
    }
  });
  run.immediate();
  return failed;
}


/* ------------------------------------------------------------------ */
/* Per-service generated egg secrets (admin/RCON/telnet passwords)     */
/* ------------------------------------------------------------------ */

/**
 * Egg password variables must never ship a shared default
 * (doi-mat-khau-*, changeme, ...): at provision time each service
 * gets its own randomBytes secret, stored encrypted (secret-box,
 * AAD-bound to service+key) and reused on recreate/reprovision so
 * the password the owner sees in the panel stays the live one.
 * A customer/admin-supplied non-default value wins and is stored
 * the same way, so removing the override later does not rotate it.
 */
export function ensureServiceSecretSchema(db = database()) {
  db.run(`CREATE TABLE IF NOT EXISTS service_generated_secrets (
    service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value_enc TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (service_id, key)
  )`);
}

const serviceSecretAad = (serviceId: string, key: string) =>
  `service-secret:${serviceId}:${key}`;

function readStoredServiceSecret(serviceId: string, key: string): string | null {
  ensureServiceSecretSchema();
  const row = database().query<{ value_enc: string }, [string, string]>(
    'SELECT value_enc FROM service_generated_secrets WHERE service_id = ? AND key = ?',
  ).get(serviceId, key);
  if (!row) return null;
  try {
    return decryptSecret(row.value_enc, serviceSecretAad(serviceId, key));
  } catch {
    return null;
  }
}

function storeServiceSecret(serviceId: string, key: string, value: string): void {
  ensureServiceSecretSchema();
  const now = Date.now();
  database().query(`INSERT INTO service_generated_secrets
      (service_id, key, value_enc, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(service_id, key) DO UPDATE SET
      value_enc = excluded.value_enc, updated_at = excluded.updated_at`)
    .run(serviceId, key, encryptSecret(value, serviceSecretAad(serviceId, key)), now, now);
}

/**
 * Resolve password-like egg variables for one service against the
 * env about to be provisioned. Mutates and returns `env`.
 * Exported for tests; provisioning calls it for both drivers.
 */
export function resolveServiceEggSecrets(
  serviceId: string,
  egg: MicaEgg | null,
  env: Record<string, string>,
): Record<string, string> {
  if (!egg) return env;
  for (const variable of egg.variables) {
    if (!isPasswordLikeVariable(variable)) continue;
    const key = variable.envVariable;
    const current = env[key] ?? variable.defaultValue ?? '';
    if (current && !isKnownDefaultSecret(current)) {
      // Supplied value wins; persist it so recreate keeps it even if
      // the product/override that carried it later disappears.
      if (readStoredServiceSecret(serviceId, key) !== current) {
        storeServiceSecret(serviceId, key, current);
      }
      env[key] = current;
      continue;
    }
    if (!variableNeedsGeneratedSecret(variable, current)) continue;
    let secret = readStoredServiceSecret(serviceId, key);
    if (!secret || isKnownDefaultSecret(secret)) {
      secret = randomBytes(18).toString('base64url');
      // INSERT OR IGNORE semantics via re-read: a concurrent
      // provision of the same service must not rotate the secret
      // the first one already handed to the container.
      ensureServiceSecretSchema();
      const now = Date.now();
      database().query(`INSERT OR IGNORE INTO service_generated_secrets
          (service_id, key, value_enc, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)`)
        .run(serviceId, key, encryptSecret(secret, serviceSecretAad(serviceId, key)), now, now);
      secret = readStoredServiceSecret(serviceId, key) ?? secret;
      if (isKnownDefaultSecret(secret)) {
        secret = randomBytes(18).toString('base64url');
        storeServiceSecret(serviceId, key, secret);
      }
    }
    env[key] = secret;
  }
  return env;
}

export interface ServiceSecretEntry {
  key: string;
  value: string;
  updatedAt: number;
}

function assertServiceSecretAccess(serviceId: string, accountId: number, isAdmin: boolean) {
  const svc = database().query<{ account_id: number; status: string }, [string]>(
    'SELECT account_id, status FROM services WHERE id = ?',
  ).get(serviceId);
  if (!svc) throw new Error('Không tìm thấy dịch vụ.');
  if (!isAdmin && svc.account_id !== accountId) {
    throw new Error('Bạn không có quyền với dịch vụ này.');
  }
  return svc;
}

/** Owner (or full admin) view of generated egg passwords. */
export function listServiceSecrets(
  serviceId: string, accountId: number, isAdmin = false,
): ServiceSecretEntry[] {
  ensureServiceSecretSchema();
  assertServiceSecretAccess(serviceId, accountId, isAdmin);
  const rows = database().query<{ key: string; value_enc: string; updated_at: number }, [string]>(
    'SELECT key, value_enc, updated_at FROM service_generated_secrets WHERE service_id = ? ORDER BY key',
  ).all(serviceId);
  return rows.flatMap((row) => {
    try {
      return [{
        key: row.key,
        value: decryptSecret(row.value_enc, serviceSecretAad(serviceId, row.key)),
        updatedAt: row.updated_at,
      }];
    } catch {
      return [];
    }
  });
}

/** Owner changes a generated password. Applies at next
 *  recreate/reprovision (container env is immutable), like code env. */
export function setServiceSecret(input: {
  serviceId: string; accountId: number; isAdmin?: boolean;
  key: string; value: string;
}): ServiceSecretEntry[] {
  ensureServiceSecretSchema();
  const svc = assertServiceSecretAccess(input.serviceId, input.accountId, input.isAdmin ?? false);
  if (svc.status === 'terminated') {
    throw new Error('Dịch vụ đã chấm dứt, không sửa mật khẩu được nữa.');
  }
  const key = input.key.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key)
    || !isPasswordLikeVariable({ envVariable: key, rules: '' })) {
    throw new Error('Tên biến mật khẩu không hợp lệ.');
  }
  const value = input.value.trim();
  if (value.length < 8 || value.length > 64 || /[\0\r\n]/.test(value)
    || isKnownDefaultSecret(value)) {
    throw new Error('Mật khẩu phải dài 8–64 ký tự và không phải mật khẩu mặc định dễ đoán.');
  }
  // Only keys already generated for this service (i.e. declared by
  // its egg at provision time) can be rotated here.
  if (!readStoredServiceSecret(input.serviceId, key)) {
    throw new Error('Biến mật khẩu không thuộc dịch vụ này.');
  }
  storeServiceSecret(input.serviceId, key, value);
  return listServiceSecrets(input.serviceId, input.accountId, input.isAdmin ?? false);
}

export async function autoProvisionService(
  serviceId: string,
  actorId: number | null = null,
  force = false,
): Promise<{ triggered: boolean; status: string; message?: string }> {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
  const db = database();
  const row = db.query<{
    id: string;
    order_id: string;
    account_id: number;
    product_name: string;
    kind: string;
    panel_type: 'web' | 'game' | 'vps' | 'code';
    location: string;
    cpu: string;
    ram: string;
    disk: string;
    status: string;
    email: string;
    ssh_public_key: string | null;
    provision_config: string | null;
    is_demo: number;
    created_at: number;
    activated_at: number | null;
  }, [string]>(`
    SELECT s.id, s.order_id, s.account_id, s.product_name, s.kind, s.panel_type, s.location, s.cpu, s.ram, s.disk, s.status, s.created_at, s.activated_at,
           a.email, o.ssh_public_key, cp.provision_config,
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
  startProvisionLeaseHeartbeat(serviceId);
  if (!cfg) {
    const msg = 'Gói chưa thiết lập thông số tự động cấp phát trong Admin (Tab Cấp phát).';
    markServiceProvisionFailed(serviceId, actorId, msg);
    return { triggered: true, status: 'failed', message: msg };
  }

  let orphanContainer: { node: InfraNode; containerId: string } | null = null;
  let reservedContainerNode: InfraNode | null = null;
  let containerCreateAttempted = false;
  let cores = parseSpecCores(row.cpu);
  let memoryMb = parseSpecMb(row.ram, 1024);
  let diskMb = parseSpecMb(row.disk, 10240);
  // Round5: code/tool resources are authoritative from the tier, not
  // catalog cpu/ram/disk text — an edited/slider product snapshot
  // must not provision a Mini-priced bot with game-scale CPU/RAM/disk
  // while only pids/egress came from the tier. Node selection and
  // capacity reservation below use the same tier numbers.
  if (row.panel_type === 'code') {
    const tier = codeTierStrict(cfg.codeTier);
    if (!tier) {
      const msg = 'Gói code/tool chưa gắn tier hợp lệ (codeTier) trong cấu hình cấp phát.';
      markServiceProvisionFailed(serviceId, actorId, msg);
      return { triggered: true, status: 'failed', message: msg };
    }
    cores = tier.cpuPercent / 100;
    memoryMb = tier.ramMb;
    diskMb = tier.diskMb;
  }

  try {
    /* Game/web chạy trên Docker core (panel custom + Mica Agent);
       VPS ưu tiên Proxmox, chỉ rơi xuống Docker khi chưa cấu hình Proxmox
       mà gói có Docker image. */
    let dockerImage = cfg.dockerImage || cfg.image;
    const useDockerFallback =
      row.panel_type === 'web' ||
      row.panel_type === 'game' ||
      row.panel_type === 'code' ||
      (row.panel_type === 'vps' && !proxmoxConfigured(cfg.pveNode) && Boolean(dockerImage));

    if (row.panel_type === 'vps' && !useDockerFallback) {
      if (!proxmoxConfigured(cfg.pveNode)) {
        throw new Error('Chưa cấu hình biến môi trường PROXMOX_* hoặc Node Proxmox đang bật.');
      }
      const assignedNode = cfg.infraNodeId ? getInfraNode(cfg.infraNodeId) : null;
      if (assignedNode && row.location.trim() && assignedNode.location.trim()
        && assignedNode.location.trim().toLowerCase() !== row.location.trim().toLowerCase()) {
        throw new Error(`Node được ghim (${assignedNode.name}) ở ${assignedNode.location} khác khu vực đã bán (${row.location}); sửa khu vực của node hoặc bỏ ghim node trong cấu hình gói.`);
      }
      const targetPveNode = cfg.pveNode || assignedNode?.default_node || assignedNode?.name || '';
      if (!targetPveNode || !cfg.templateVmid) {
        throw new Error('Thiếu Proxmox Node hoặc Template VMID trong cấu hình gói VPS.');
      }
      const newVmid = await getNextProxmoxVmid(targetPveNode);
      if (!newVmid) throw new Error('Không lấy được VMID kế tiếp từ Proxmox cluster.');
      const hostname = serviceHostname('vps', row.id);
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

    /* Container provisioning (Web / Python / VPS Linux / Game) on a
       Docker node directly or, preferably, a Mica Agent node (Docker
       stays on the node's unix socket; panel ops route via the agent). */
    const nodes = listInfraNodesWithToken().filter(
      (n) => (n.driver === 'docker' || n.driver === 'mica-agent') && n.enabled === 1,
    );
    const configuredNode = (cfg.infraNodeId
      ? nodes.find((n) => n.id === cfg.infraNodeId)
      : undefined)
      ?? (cfg.infraNode
        ? nodes.find((n) => n.id === cfg.infraNode || n.name === cfg.infraNode)
        : undefined);
    /* An admin-configured node is respected as-is; automatic placement is
       location/capacity-aware and fails loudly when nothing fits instead
       of overselling the first node. */
    if (configuredNode && row.location.trim() && row.location.trim().toLowerCase() !== 'buổi chơi'
      && configuredNode.location.trim()
      && configuredNode.location.trim().toLowerCase() !== row.location.trim().toLowerCase()) {
      throw new Error(`Node được ghim (${configuredNode.name}) ở ${configuredNode.location} khác khu vực đã bán (${row.location}); sửa khu vực của node hoặc bỏ ghim node trong cấu hình gói.`);
    }
    const targetNode = configuredNode
      ?? selectContainerNode(
        nodes,
        row.location,
        { cores, memoryMb, diskMb },
        currentNodeAllocations(db),
      );
    if (!dockerImage) {
      throw new Error('Thiếu Docker Image trong cấu hình cấp phát.');
    }
    // Supply-chain provision gate: game/code digest-pinned from an
    // allowlisted registry (version tag no longer enough); web/custom
    // floating images are resolved to a digest when the registry
    // answers, and only then provisioned pinned. Resolution failure
    // keeps the floating ref (operator-visible via log) rather than
    // stranding a paid web service on a registry outage.
    assertProvisionImageAllowed(dockerImage, {
      requireDigest: row.panel_type === 'game' || row.panel_type === 'code',
    });
    if ((row.panel_type === 'web' || row.panel_type === 'vps')
      && !hasDigestPin(dockerImage)
      && process.env.MICAHOST_IMAGE_PIN_RESOLVE !== 'off') {
      const resolved = await new RegistryClient({ maxRetries: 0, timeoutMs: 5_000 })
        .resolveDigest(dockerImage)
        .catch(() => null);
      if (resolved?.ok && resolved.pinnedRef) {
        dockerImage = resolved.pinnedRef;
      } else {
        console.warn(`[provision] web image ${dockerImage} could not be digest-pinned `
          + `(${resolved?.failure ?? 'network-error'}); provisioning floating ref`);
      }
    }
    if (!targetNode) {
      throw new Error(nodes.length
        ? `Không còn node Docker/Mica Agent đủ tài nguyên tại ${row.location} cho gói này.`
        : 'Thiếu node Docker/Mica Agent đang bật trong cấu hình cấp phát.');
    }
    // M1 (bughunt15): reserve capacity atomically before the async
    // create; a concurrent provision that filled the node in between
    // fails here instead of overselling it.
    if (!reserveContainerNodeForProvision(
      row.id, targetNode, { cores, memoryMb, diskMb }, !configuredNode,
    )) {
      throw new Error(`Không còn node Docker/Mica Agent đủ tài nguyên tại ${row.location} cho gói này.`);
    }
    reservedContainerNode = targetNode;
    const envList = cfg.env
      ? cfg.env.split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean)
      : [];
    /* Environment JSON trong config cũ -> biến môi trường KEY=VALUE của container. */
    if (cfg.environmentJson) {
      try {
        const parsedEnv = JSON.parse(cfg.environmentJson) as Record<string, unknown>;
        const existingKeys = new Set(envList.map((entry) => entry.split('=')[0]));
        for (const [key, value] of Object.entries(parsedEnv)) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !existingKeys.has(key)
            && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) {
            envList.push(`${key}=${String(value)}`);
          }
        }
      } catch { /* environmentJson đã được sanitize khi lưu; bỏ qua nếu hỏng */ }
    }
    /* Startup command của gói game: truyền qua env STARTUP để entrypoint
       của image tự thay biến {{...}} như trước. */
    if (cfg.startup && !envList.some((entry) => entry.startsWith('STARTUP='))) {
      envList.push(`STARTUP=${cfg.startup}`);
    }
    /* Recipe variables (H7): per-service env overrides written by
       egg-recipes before provisioning; blocked/loader keys never pass. */
    try {
      const hasOverrides = db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'service_env_overrides'",
      ).get();
      if (hasOverrides) {
        const overrides = db.query<{ key: string; value: string }, [string]>(
          'SELECT key, value FROM service_env_overrides WHERE service_id = ?',
        ).all(row.id);
        for (const { key, value } of overrides) {
          // H1 defense in depth: a legacy/malicious override carrying
          // shell metacharacters never reaches the container env.
          if (!/^[A-Z][A-Z0-9_]*$/.test(key) || key === 'STARTUP' || isBlockedCodeEnvKey(key)
            || hasShellMetacharacters(value)) continue;
          const idx = envList.findIndex((entry) => entry.startsWith(`${key}=`));
          if (idx >= 0) envList[idx] = `${key}=${value}`;
          else envList.push(`${key}=${value}`);
        }
      }
    } catch { /* overrides are best-effort if table absent */ }
    /* Code/tool line: hard limits from egg+tier, customer env/token from the
       masked env store, and no published port for outbound-only eggs even if
       an admin left a port in the product config. */
    let codeHardening;
    let codeAgentLimits: AgentContainerLimits | undefined;
    let codeEgg = null as ReturnType<typeof codeEggById>;
    let exposedPort = cfg.port || (row.panel_type === 'web' ? 80 : undefined);
    if (row.panel_type === 'code') {
      const egg = codeEggById(cfg.codeEggId);
      if (!egg) throw new Error('Gói code/tool chưa gắn egg hợp lệ trong cấu hình cấp phát.');
      codeEgg = egg;
      /* Bughunt8: fail closed on an unresolvable tier — the Standard
         fallback silently upgraded Free/Mini limits (quota, egress,
         pids) whenever the product config lost its codeTier. */
      const tier = codeTierStrict(cfg.codeTier);
      if (!tier) throw new Error('Gói code/tool chưa gắn tier hợp lệ (codeTier) trong cấu hình cấp phát.');
      const limits = buildCodeContainerLimits(egg, tier, cfg.port);
      codeHardening = limits;
      /* Anchor on created_at: activated_at does not exist yet at first
         provision, and panel/agent period keys must agree (bughunt8). */
      codeAgentLimits = toAgentContainerLimits(limits, tier, egressCycleAnchorDayFor(row.created_at));
      exposedPort = limits.publishPort ?? undefined;
      /* Blocked-key stripping for product env happens for every
         panel type below (security round5); code services keep no
         separate copy. */
      const storedEnv = codeEnvForProvision(row.id);
      for (const [key, value] of Object.entries(storedEnv)) {
        const idx = envList.findIndex((entry) => entry.startsWith(`${key}=`));
        if (idx >= 0) envList[idx] = `${key}=${value}`;
        else envList.push(`${key}=${value}`);
      }
      if (!eggAllowsInbound(egg) && !envList.some((e) => e.startsWith('MICA_OUTBOUND_ONLY='))) {
        envList.push('MICA_OUTBOUND_ONLY=1');
      }
    }
    /* H3: full egg for agent provisioning (install/variables/ports/
       denylist/stop); Docker-direct seeds the same variable defaults. */
    const fullEgg = row.panel_type === 'code' ? codeEgg : gameEggById(cfg.eggId);
    if (fullEgg) {
      const existingKeys = new Set(envList.map((entry) => entry.split('=')[0]));
      for (const variable of fullEgg.variables) {
        if (/^[A-Z][A-Z0-9_]*$/.test(variable.envVariable)
          && !isDangerousEnvKey(variable.envVariable)
          && !existingKeys.has(variable.envVariable)) {
          envList.push(`${variable.envVariable}=${variable.defaultValue}`);
        }
      }
    }
    // Dangerous-env strip for EVERY panel type (cfg.env,
    // environmentJson, overrides, egg defaults): loader hooks never
    // reach the container. STARTUP is provisioning-set, keep it.
    for (let i = envList.length - 1; i >= 0; i--) {
      const eq = envList[i].indexOf('=');
      const key = eq > 0 ? envList[i].slice(0, eq) : '';
      if (key && key !== 'STARTUP' && isDangerousEnvKey(key)) envList.splice(i, 1);
    }
    let created: { containerId: string; ipAddress: string; hostPort?: number; diskQuotaEnforced?: boolean; limitsEnforced?: boolean };
    /* Bughunt46: build the egg provision (ports included) once for both
       drivers — Docker-direct used to publish only cfg.port/tcp, so UDP
       primaries and egg extra ports were unreachable on docker nodes. */
    const envRecord: Record<string, string> = {};
    for (const entry of envList) {
      const eq = entry.indexOf('=');
      if (eq <= 0) continue;
      const key = entry.slice(0, eq);
      if (key === 'STARTUP' || !/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
      envRecord[key] = entry.slice(eq + 1);
    }
    // Per-service generated admin/RCON passwords (both drivers):
    // placeholder/known defaults and required-but-empty passwords
    // become a stored random secret, reused on recreate.
    resolveServiceEggSecrets(row.id, fullEgg, envRecord);
    for (const [key, value] of Object.entries(envRecord)) {
      if (!isPasswordLikeVariable({ envVariable: key, rules: '' })) continue;
      const idx = envList.findIndex((entry) => entry.startsWith(`${key}=`));
      if (idx >= 0) envList[idx] = `${key}=${value}`;
      else envList.push(`${key}=${value}`);
    }
    const provision = buildAgentEggProvision({
      fullEgg,
      fallback: {
        id: `micahost-${row.panel_type}`,
        name: row.product_name,
        image: dockerImage,
        startup: cfg.startup ?? '',
      },
      image: dockerImage,
      startupOverride: cfg.startup,
      env: envRecord,
      exposedPort,
      allowInbound: row.panel_type !== 'code' || (fullEgg ? eggAllowsInbound(fullEgg) : false),
    });
    const dockerPorts = provision.ports;
    if (targetNode.driver === 'mica-agent') {
      /* Full Mica Egg from the product's eggId/codeEggId (H3): the agent
         runs the install script, substitutes {{VAR}} in the startup
         command from env (shell-quoted, H1), applies the file denylist
         and stop command, and bind-mounts the server directory at
         /home/container. Products without an egg keep the synthesized
         minimal egg; without a startup command the image default
         entrypoint runs (web/VPS-style images). */
      // The agent only accepts UPPER_SNAKE env names (filtered above);
      // STARTUP is set by the agent itself from the egg startup command.
      containerCreateAttempted = true;
      const agentCreated = await provisionAgentServer(targetNode, {
        name: `srv-${row.id.slice(0, 12)}`,
        egg: provision.egg,
        image: dockerImage,
        env: provision.env,
        resources: { cpu: Math.round(cores * 100), ramMb: memoryMb, diskMb },
        ports: provision.ports,
        // H1: without limits the agent uses game defaults (root + caps +
        // writable rootfs). Code services must never provision that way;
        // agent rejects invalid limits and provisioning fails closed.
        ...(row.panel_type === 'code' ? { limits: codeAgentLimits } : {}),
      });
      created = { containerId: agentCreated.containerId, ipAddress: '', hostPort: agentCreated.hostPort, limitsEnforced: agentCreated.limitsEnforced, diskQuotaEnforced: agentCreated.diskQuotaEnforced };
    } else {
      /* H1 Docker-direct: pre-substitute STARTUP with shell-quoted values
         so the image entrypoint's eval can never turn a recipe/env value
         into shell syntax. Unknown placeholders stay for the entrypoint. */
      const startupIndex = envList.findIndex((entry) => entry.startsWith('STARTUP='));
      if (startupIndex >= 0) {
        const envMap: Record<string, string> = {};
        for (const entry of envList) {
          const eq = entry.indexOf('=');
          if (eq > 0) envMap[entry.slice(0, eq)] = entry.slice(eq + 1);
        }
        envList[startupIndex] = `STARTUP=${substituteStartupCommand(
          envList[startupIndex].slice('STARTUP='.length), envMap,
          { primaryPort: dockerPorts[0]?.containerPort ?? exposedPort },
        )}`;
      }
      containerCreateAttempted = true;
      created = await provisionDockerContainer(targetNode, {
        name: `mica-${row.id.slice(0, 12)}`,
        image: dockerImage,
        memoryMb,
        diskMb,
        nanoCpus: Math.round(cores * 1_000_000_000),
        port: exposedPort,
        ports: dockerPorts,
        env: envList,
        hardening: codeHardening,
        requireDigestPin: row.panel_type === 'game' || row.panel_type === 'code',
        stopCommand: fullEgg?.stopCommand,
      });
    }
    orphanContainer = { node: targetNode, containerId: created.containerId };
    if ('limitsEnforced' in created && created.limitsEnforced === false) {
      /* Bughunt50: youki degraded node — CPU/RAM quota promised on the
         plan page is not actually enforced. Admin must see it on the
         service, like unenforced disk quota below. */
      try {
        recordServiceEvent(
          db, row.id, actorId, 'status', 'provisioning', 'provisioning',
          `Cảnh báo: giới hạn CPU/RAM chưa được áp dụng trên node ${targetNode.name} (backend không enforce được cgroup); server đang chạy không trần quota/RAM như gói đã bán — cần chuyển node hoặc bật cgroup required`,
          Date.now(),
        );
      } catch { /* event log is best-effort */ }
    }
    if ('diskQuotaEnforced' in created && created.diskQuotaEnforced === false && diskMb > 0) {
      /* Surface unenforced disk quota to admin via the service event log
         instead of only a console warning on the panel host. */
      try {
        recordServiceEvent(
          db, row.id, actorId, 'status', 'provisioning', 'provisioning',
          `Cảnh báo: quota đĩa ${Math.round(diskMb / 1024)}GB chưa được áp dụng trên node ${targetNode.name} (sampler/StorageOpt không khả dụng); cần kiểm tra dung lượng node thủ công`,
          Date.now(),
        );
      } catch { /* event log is best-effort */ }
    }
    /* Bughunt58: the connectable host is the node's shared public
       host. created.ipAddress on the Docker-direct path is the
       container's private bridge IP — storing it as the service IP
       showed players an unreachable 172.x address (and a matching
       http://172.x:port management URL) whenever the node had no
       NAT public host configured. Unknown stays unknown. */
    const publicHost = (targetNode.nat_public_host || '').trim()
      || getInfraNetworkConfig().natPublicHost.trim()
      || '';
    attachDockerProvisionedContainer(row.id, actorId, {
      infraNodeId: targetNode.id,
      containerId: created.containerId,
      image: dockerImage,
      hostname: serviceHostname('srv', row.id),
      // Shared NAT host is not this service's own IP: storing/syncing
      // it made the first service claim the host IP in the pool and
      // every later service on the node fail attach.
      ipAddress: undefined,
      natPublicHost: publicHost || undefined,
      workspaceRoot: targetNode.driver === 'mica-agent' ? '/home/container' : '/app',
      driver: targetNode.driver === 'mica-agent' ? 'mica-agent' : 'docker',
    });
    orphanContainer = null; // attached: no longer an orphan
    if (created.hostPort) {
      // M13: persist published host port so the wake proxy never guesses.
      try {
        db.query('UPDATE services SET published_host_port = ? WHERE id = ?')
          .run(created.hostPort, row.id);
      } catch { /* column added by migration; best-effort */ }
    }
    if (row.panel_type === 'vps') {
      db.query('UPDATE services SET ssh_username = ?, ssh_port = ? WHERE id = ?')
        .run('root', created.hostPort ?? 22, row.id);
    }
    /* Origin-IP rule: never persist http://<node-host/IP>:<port> as
       management_url — customer URL must stay on the Micahost side
       (subdomain/custom domain via reverse proxy), not expose the
       provider origin. Legacy rows are filtered at display/API. */
    void emailCustomerBilingual(
      row.account_id,
      `${row.product_name} đã sẵn sàng`, `${row.product_name} is ready`,
      `Hệ thống đã khởi tạo xong ${row.product_name} và đang chạy. Mở bảng điều khiển tại Micahost để thao tác ngay.`,
      `Your ${row.product_name} has been set up and is running. Open the Micahost panel to start using it.`,
      `/panel/${row.id}/`,
    );
    return { triggered: true, status: 'active', message: `Đã tạo container ${created.containerId.slice(0, 12)}` };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Lỗi không xác định khi cấp phát tự động.';
    // Lifecycle đợt 23 (M3): a container created before a later step
    // failed must not leak on the node. The agent reports the id on
    // the error itself (create succeeded, start failed) — enqueue it
    // for the cleanup sweep. A known orphan is deleted inline first
    // and queued only if that delete fails. A create that timed out
    // without an id is queued by its deterministic name on the
    // reserved node. Enqueue happens before markServiceProvisionFailed
    // clears infra_node_id, so the node trace survives in the job.
    const errorContainerId = (error as { containerId?: unknown })?.containerId;
    if (typeof errorContainerId === 'string' && errorContainerId && reservedContainerNode) {
      enqueueResourceCleanup(db, {
        serviceId: row.id, kind: 'container',
        infraNodeId: reservedContainerNode.id, containerId: errorContainerId,
        containerName: `${reservedContainerNode.driver === 'mica-agent' ? 'srv' : 'mica'}-${row.id.slice(0, 12)}`,
      });
    } else if (orphanContainer) {
      try { await deleteContainerCore(orphanContainer.node, orphanContainer.containerId); }
      catch {
        enqueueResourceCleanup(db, {
          serviceId: row.id, kind: 'container',
          infraNodeId: orphanContainer.node.id, containerId: orphanContainer.containerId,
        });
      }
    } else if (containerCreateAttempted && reservedContainerNode) {
      enqueueResourceCleanup(db, {
        serviceId: row.id, kind: 'container',
        infraNodeId: reservedContainerNode.id,
        containerName: `${reservedContainerNode.driver === 'mica-agent' ? 'srv' : 'mica'}-${row.id.slice(0, 12)}`,
      });
    }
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

import type { WalletTransaction } from './shop/wallet';
export * from './shop/wallet';
export * from './shop/sleep';
export * from './shop/wake-link';
export * from './shop/wake-proxy';
export * from './shop/wake-node';


export function createManualRenewalInvoice(serviceId: string, accountId: number, requestedMonthsInput: number) {
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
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
    if (!service || !['active', 'suspended'].includes(service.status)) throw new Error('service unavailable');
    // M1 (bughunt13): both session and pay-by-play are excluded.
    const manualProductId = db.query<{ product_id: string }, [string]>(
      'SELECT product_id FROM orders WHERE id = ?').get(service.order_id)?.product_id ?? '';
    const nonMonthly = nonMonthlyBillingReason(db, serviceId, manualProductId);
    if (nonMonthly === 'session') throw new Error('Dịch vụ buổi chơi gia hạn qua trang buổi chơi, không qua hóa đơn tháng.');
    if (nonMonthly === 'pay_by_play') throw new Error('Gói trả theo giờ chơi không có phí tháng nên không cần gia hạn; nạp ví để chơi tiếp.');
    // Bughunt24: no new renewal money for a licensing-held game.
    if (service.panel_type === 'game') {
      const cfgRow = db.query<{ provision_config: string | null }, [string]>(
        'SELECT provision_config FROM catalog_products WHERE id = ?',
      ).get(manualProductId);
      if (!gspPolicyForEggId(eggIdFromProvisionConfig(cfgRow?.provision_config)).sellable) {
        throw new Error('Game này chưa mở bán vì đang chờ xác nhận quyền bán từ nhà phát hành nên chưa gia hạn được. Dịch vụ giữ nguyên hạn đã trả.');
      }
    }
    if (service.monthly_price === 0) throw new Error('Gói Free không gia hạn được; nâng lên gói trả tiền trong trang dịch vụ để giữ dữ liệu.');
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
      WHERE i.order_id = ? AND i.status = 'unpaid' AND COALESCE(i.invoice_type, 'service') NOT IN ('upgrade', 'topup', 'session', 'session_share')
      ORDER BY i.period_start DESC LIMIT 1
    `).get(service.order_id);

    if (open) {
      if (open.payment_pending) throw new Error('payment pending');
      if (open.term_months === requestedMonths) {
        return { id: open.id, number: open.number, amount: open.amount, created: false };
      }
      /* L8: never silently cancel a different-term open invoice — its
         QR may already be shared. The user pays/cancels it first. */
      throw new Error('renewal invoice exists different term');
    }

    const latest = db.query<{ period_start: number }, [string]>(
      'SELECT period_start FROM invoices WHERE order_id = ? ORDER BY period_start DESC LIMIT 1'
    ).get(service.order_id);
    const start = Math.max(now, service.expires_at, (latest?.period_start ?? 0) + 1);
    const end = addBillingMonths(start, requestedMonths, start);
    const amount = calculateTermCharge(service.monthly_price, requestedMonths).finalSubtotal;
    if (!Number.isSafeInteger(amount) || amount < 1) throw new Error('invalid amount');

    const id = randomUUID();
    const number = `MICA-${new Date(start).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
    // Bughunt40: an early renewal invoice is due at expiry like the
    // auto-issued one; due=now+24h stale-cancelled it weeks before
    // expiry, killing the QR the customer was told to pay.
    const dueAt = service.expires_at > now
      ? service.expires_at
      : now + 24 * 60 * 60 * 1000;
    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'unpaid', 'service', ?, ?, ?, ?)`)
      .run(id, service.order_id, accountId, number, amount, requestedMonths, dueAt, start, end);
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
  if (!isValidServiceId(serviceId)) throw new Error('invalid service');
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
  /* Preferred-OS profile update only; this does not reinstall the VM. */
  return { targetOs, appliedToProxmox, reinstalled: false };
}

export * from './shop/analytics';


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
  /** Expired free code tier: full first paid term, expiry restarts. */
  freeExpired: boolean;
  pteroDatabases: number;
  pteroAllocations: number;
  pteroBackups: number;
  /** Term of the paid segment the proration is based on. */
  termMonths: number;
  /** Bughunt49: version/type identity the upgrade preserves — the
   *  service's running identity including recipe/snap env
   *  overrides, which can differ from the target plan's label.
   *  Null for non-game services / unreadable identity. */
  versionLabel: string | null;
  /** Ux19: target code-tier egress cap (null for non-code plans). */
  egressMbps: number | null;
  egressQuotaGb: number | null;
}

export function listEligibleUpgradePlans(serviceId: string, accountId: number): UpgradePlanOption[] {
  if (!isValidServiceId(serviceId)) return [];
  const db = database();
  const now = Date.now();
  const service = db.query<ShopService & { product_id: string; monthly_price: number; term_months: number; order_setup_fee: number | null; order_ptero_databases: number; order_ptero_allocations: number; order_ptero_backups: number }, [string, number, string]>(`
    SELECT s.*, o.product_id, o.monthly_price, o.term_months,
      o.setup_fee AS order_setup_fee,
      o.ptero_databases AS order_ptero_databases,
      o.ptero_allocations AS order_ptero_allocations,
      o.ptero_backups AS order_ptero_backups
    FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.id = ? AND s.account_id = ? AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
  `).get(serviceId, accountId, demoProductId);

  if (!service) return [];
  // L5 (bughunt13): pay-by-play / session services do not buy a monthly
  // prorated upgrade on top of hourly/session billing.
  if (nonMonthlyBillingReason(db, serviceId, service.product_id)) return [];
  // M7 (bughunt13) + bughunt38: expired FREE code tier can upgrade in
  // place at the full first paid month (workspace kept) only when
  // active or expiry-suspended; other expired services renew first.
  const freeCode = freeCodeUpgradeEligible(
    service.panel_type, service.monthly_price, service.status,
    service.expires_at, service.status_note, now,
  );
  if (!freeCode && (service.status !== 'active' || service.expires_at <= now)) return [];
  const freeExpired = freeCode && service.expires_at <= now;
  const remainingDays = freeExpired ? 0 : Math.max(1, Math.ceil((service.expires_at - now) / 86_400_000));
  // Bughunt38: prorate on the actual paid segment (calendar months
  // are 28-31 days) with no cap at one cycle — stacked prepaid
  // renewals leave more days than one term, and the published price
  // is the diff for ALL days left. L14: no floor either — 1 day left
  // of a 12-month term is ~1 day of diff.
  const { segmentDays, termMonths: segmentTermMonths } = upgradeProration(
    db, service.order_id, service.expires_at, service.term_months);
  const ratio = freeExpired ? 1 : Math.max(0, remainingDays / segmentDays);
  const currentCfgRow = db.query<{ provision_config: string | null }, [string]>(
    'SELECT provision_config FROM catalog_products WHERE id = ?',
  ).get(service.product_id);
  const currentCfg = parseProvisionConfig(currentCfgRow?.provision_config);
  const currentIdentity = upgradeIdentity(service.panel_type, currentCfg);
  let versionLabel: string | null = null;
  if (service.panel_type === 'game') {
    let overrideRows: Array<{ key: string; value: string }> = [];
    try {
      const hasOverrides = db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'service_env_overrides'",
      ).get();
      if (hasOverrides) {
        overrideRows = db.query<{ key: string; value: string }, [string]>(
          'SELECT key, value FROM service_env_overrides WHERE service_id = ?',
        ).all(serviceId);
      }
    } catch { /* overrides are best-effort */ }
    versionLabel = provisionedVersionLabel(
      currentCfg,
      overrideRows.map((row) => [row.key, row.value] as const),
    );
  }

  return listCatalogProducts(true)
    .filter((plan) =>
      isCatalogProductOrderable(plan)
      && plan.id !== service.product_id
      && plan.panel_type === service.panel_type
      && plan.monthly_price !== null
      && plan.monthly_price > service.monthly_price
      && plan.locations.includes(service.location)
      // Bughunt38: same game/runtime monthly plan only — an upgrade
      // never reinstalls, so another egg, a pay-by-play variant, a
      // preorder, a setup-fee or stock-full plan, or a disk/backup
      // shrink cannot be delivered as published.
      && plan.provision_config?.billingType !== 'pay_by_play'
      && upgradeIdentity(service.panel_type, plan.provision_config) === currentIdentity
      && plan.is_preorder !== 1
      && Math.max(0, plan.setup_fee ?? 0) <= Math.max(0, service.order_setup_fee ?? 0)
      && plan.location_remaining?.[service.location] !== 0
      && parseSpecMb(plan.disk, 0) >= parseSpecMb(service.disk, 0)
      // Round6: price alone does not make an upgrade — a pricier plan
      // with less CPU/RAM is a downgrade that would shrink the running
      // container's limits (OOM) while charging the prorated diff.
      && parseSpecMb(plan.ram, 0) >= parseSpecMb(service.ram, 0)
      && parseSpecCores(plan.cpu) >= parseSpecCores(service.cpu)
      && plan.ptero_databases >= service.order_ptero_databases
      && plan.ptero_allocations >= service.order_ptero_allocations
      && plan.ptero_backups >= service.order_ptero_backups,
    )
    .map((plan) => {
      const targetMonthly = plan.monthly_price ?? 0;
      const fullDiff = (targetMonthly - service.monthly_price) * segmentTermMonths;
      // L5 (bughunt13): prorate on the term-discounted diff so upgrading
      // early in a discounted term never costs more than the discounted
      // target term itself.
      const discountedDiff = calculateTermCharge(targetMonthly, segmentTermMonths).finalSubtotal
        - calculateTermCharge(service.monthly_price, segmentTermMonths).finalSubtotal;
      const proratedAmount = Math.max(1_000, Math.round((Math.min(fullDiff, Math.max(0, discountedDiff)) * ratio) / 1_000) * 1_000);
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
        freeExpired,
        pteroDatabases: plan.ptero_databases,
        pteroAllocations: plan.ptero_allocations,
        pteroBackups: plan.ptero_backups,
        termMonths: segmentTermMonths,
        versionLabel,
        egressMbps: codeEgressForTierId(plan.provision_config?.codeTier)?.mbps ?? null,
        egressQuotaGb: codeEgressForTierId(plan.provision_config?.codeTier)?.quotaGb ?? null,
      };
    })
    .sort((a, b) => a.monthlyPrice - b.monthlyPrice);
}

export function createPlanUpgradeInvoice(serviceId: string, accountId: number, targetProductId: string) {
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const options = listEligibleUpgradePlans(serviceId, accountId);
  const selected = options.find((opt) => opt.productId === targetProductId);
  if (!selected) throw new Error('Gói đích không khả dụng để nâng cấp.');
  if (!isCheckoutAvailable()) throw new Error('Cổng thanh toán chưa sẵn sàng.');

  const db = database();
  ensureGatewayLedger(db);
  const now = Date.now();
  const run = db.transaction(() => {
    const service = db.query<ShopService & { order_id: string; term_months: number; order_product_id: string; order_monthly_price: number; order_ptero_databases: number; order_ptero_allocations: number; order_ptero_backups: number }, [string, number]>(`
      SELECT s.*, o.term_months, o.product_id AS order_product_id, o.monthly_price AS order_monthly_price,
        o.ptero_databases AS order_ptero_databases, o.ptero_allocations AS order_ptero_allocations,
        o.ptero_backups AS order_ptero_backups
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ? AND s.account_id = ?
    `).get(serviceId, accountId);
    if (!service) throw new Error('Chỉ có thể nâng cấp dịch vụ đang chạy và còn hạn. Gói Free hết hạn vẫn nâng lên gói trả tiền được.');
    const freeCodeUpgrade = freeCodeUpgradeEligible(
      service.panel_type, service.order_monthly_price, service.status,
      service.expires_at, service.status_note, now,
    );
    if (!freeCodeUpgrade && (service.status !== 'active' || service.expires_at <= now)) {
      throw new Error('Chỉ có thể nâng cấp dịch vụ đang chạy và còn hạn. Gói Free hết hạn vẫn nâng lên gói trả tiền được.');
    }
    // H2: báo sớm khi quota không đủ cho phần RAM tăng (kiểm lại lúc trả tiền).
    const serviceOrder = db.query<{ product_id: string; panel_type: string }, [string]>(
      'SELECT product_id, panel_type FROM orders WHERE id = ?').get(service.order_id);
    if (serviceOrder && isMonthlyGameOrder(db, serviceOrder, serviceId)) {
      const targetRam = parseRamGb(selected.ram);
      const currentRam = parseRamGb(service.ram) ?? 0;
      if (targetRam === null || !monthlyQuotaFitsDelta({
        accountId, deltaRamGb: targetRam - currentRam, productId: selected.productId, now,
      })) {
        throw new Error('Quota gói tháng đang đầy, chưa nâng cấp lên gói lớn hơn được. Hãy vào danh sách chờ hoặc thử lại khi có slot trống.');
      }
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
        /* Reprice as remaining days shrink instead of leaving a stale
           (too high) prorated amount payable, and refresh both
           snapshots to the plan/specs the panel just showed. */
        db.query(`UPDATE invoices SET amount = ?, due_at = ?, term_months = ?,
            upgrade_target_monthly_price = ?, upgrade_target_product_name = ?,
            upgrade_target_cpu = ?, upgrade_target_ram = ?, upgrade_target_disk = ?,
            upgrade_target_ptero_databases = ?, upgrade_target_ptero_allocations = ?,
            upgrade_target_ptero_backups = ?,
            upgrade_from_product_id = ?, upgrade_from_product_name = ?,
            upgrade_from_cpu = ?, upgrade_from_ram = ?, upgrade_from_disk = ?,
            upgrade_from_monthly_price = ?, upgrade_from_ptero_databases = ?,
            upgrade_from_ptero_allocations = ?, upgrade_from_ptero_backups = ?
          WHERE id = ? AND status = 'unpaid'`)
          .run(selected.proratedAmount,
            (freeCodeUpgrade && service.expires_at <= now ? now + 24 * 60 * 60 * 1000 : Math.min(now + 24 * 60 * 60 * 1000, service.expires_at)),
            selected.termMonths,
            selected.monthlyPrice, selected.name, selected.cpu, selected.ram, selected.disk,
            selected.pteroDatabases, selected.pteroAllocations, selected.pteroBackups,
            service.order_product_id, service.product_name, service.cpu, service.ram, service.disk,
            service.order_monthly_price, service.order_ptero_databases,
            service.order_ptero_allocations, service.order_ptero_backups,
            openUpgrade.id);
        // hunt57: repricing below a partial already received left an
        // unpaid invoice with nothing left to pay (remaining 0, upgrade
        // never applied, partial stranded until expiry). The money in
        // hand covers the new amount: settle now, overpay to wallet.
        // A2: shared settle-in-place helper.
        settleInvoiceCoveredByPartials(db, {
          invoiceId: openUpgrade.id, actorId: accountId, now,
          sourceLabel: 'Đã nhận đủ tiền nâng cấp (khoản trả một phần trước đó); cấu hình mới đang áp dụng',
          paymentChannel: 'vietqr',
        });
        return { id: openUpgrade.id, number: openUpgrade.number, amount: selected.proratedAmount, created: false };
      }
      db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'").run(openUpgrade.id);
    }

    const latest = db.query<{ period_start: number }, [string]>(
      'SELECT period_start FROM invoices WHERE order_id = ? ORDER BY period_start DESC LIMIT 1'
    ).get(service.order_id);
    const periodStart = Math.max(now, (latest?.period_start ?? 0) + 1);
    const periodEnd = freeCodeUpgrade && service.expires_at <= now
      ? addBillingMonths(now, 1, now)
      : Math.max(service.expires_at, periodStart + 86_400_000);
    const id = randomUUID();
    const number = `UPG-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;

    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, invoice_type, term_months, upgrade_target_product_id, upgrade_target_monthly_price,
       upgrade_target_product_name, upgrade_target_cpu, upgrade_target_ram, upgrade_target_disk,
       upgrade_target_ptero_databases, upgrade_target_ptero_allocations, upgrade_target_ptero_backups,
       upgrade_from_product_id, upgrade_from_product_name, upgrade_from_cpu, upgrade_from_ram, upgrade_from_disk,
       upgrade_from_monthly_price, upgrade_from_ptero_databases, upgrade_from_ptero_allocations, upgrade_from_ptero_backups,
       due_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'unpaid', 'upgrade', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, service.order_id, accountId, number, selected.proratedAmount, selected.termMonths, selected.productId, selected.monthlyPrice,
        selected.name, selected.cpu, selected.ram, selected.disk,
        selected.pteroDatabases, selected.pteroAllocations, selected.pteroBackups,
        service.order_product_id, service.product_name, service.cpu, service.ram, service.disk,
        service.order_monthly_price, service.order_ptero_databases, service.order_ptero_allocations, service.order_ptero_backups,
        (freeCodeUpgrade && service.expires_at <= now ? now + 24 * 60 * 60 * 1000 : Math.min(now + 24 * 60 * 60 * 1000, service.expires_at)), periodStart, periodEnd);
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

  const outcome = run.immediate();
  // Round6: replacing a different-target open upgrade cancels it; any
  // gateway partial already received for it goes to the wallet now.
  sweepStrandedPartialPayments();
  return outcome;
}

export function adminRefundInvoiceToWallet(
  invoiceId: string,
  adminId: number,
  noteInput: string,
  suspendService = true,
) {
  return adminRefundInvoice(invoiceId, adminId, noteInput, suspendService, 'wallet');
}

/** Bughunt30: system-fault refunds may go to the customer's bank
 * (refund policy §1/§3), but the only admin path credited the wallet.
 * A manual bank transfer left the invoice unrefunded — claimable a
 * second time, service period never revoked, revenue never reversed.
 * This records a bank refund already sent outside Micahost: same
 * stamp/revoke/suspend/audit as the wallet path, no wallet credit. */
export function adminRefundInvoiceToBank(
  invoiceId: string,
  adminId: number,
  noteInput: string,
  suspendService = true,
) {
  return adminRefundInvoice(invoiceId, adminId, noteInput, suspendService, 'bank');
}

function adminRefundInvoice(
  invoiceId: string,
  adminId: number,
  noteInput: string,
  suspendService: boolean,
  destination: 'wallet' | 'bank',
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
      period_start: number;
      period_end: number;
      product_id: string;
      product_name: string;
      upgrade_from_product_id: string | null;
      upgrade_from_product_name: string | null;
      upgrade_from_cpu: string | null;
      upgrade_from_ram: string | null;
      upgrade_from_disk: string | null;
      upgrade_from_monthly_price: number | null;
      upgrade_target_product_id: string | null;
      upgrade_from_ptero_databases: number | null;
      upgrade_from_ptero_allocations: number | null;
      upgrade_from_ptero_backups: number | null;
      upgrade_target_monthly_price: number | null;
      paid_at: number | null;
      diff_credited_amount: number | null;
      order_term_months: number;
      coupon_code: string | null;
    }, [string]>(`
      SELECT i.id, i.order_id, i.account_id, i.number, i.amount, i.status, i.invoice_type, i.refunded_at, i.period_start, i.period_end, o.product_id, o.product_name, o.coupon_code,
        i.upgrade_from_product_id, i.upgrade_from_product_name, i.upgrade_from_cpu, i.upgrade_from_ram, i.upgrade_from_disk,
        i.upgrade_from_monthly_price, i.upgrade_from_ptero_databases, i.upgrade_from_ptero_allocations, i.upgrade_from_ptero_backups, i.upgrade_target_monthly_price, i.upgrade_target_product_id, i.paid_at, i.diff_credited_amount, o.term_months AS order_term_months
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
    if (invoice.invoice_type === 'session' || invoice.invoice_type === 'session_share') {
      throw new Error('Hóa đơn buổi chơi hoàn qua luồng buổi chơi (hoàn từng phần chia), không hoàn trực tiếp về ví chủ buổi.');
    }
    // Money bughunt: a paid_free comp invoice carries the full list
    // charge with an admin_direct payment — refunding it paid out
    // real wallet/bank money the customer never paid.
    const compPayment = db.query<{ id: string }, [string]>(
      "SELECT id FROM payments WHERE invoice_id = ? AND method = 'admin_direct' AND status = 'confirmed' LIMIT 1",
    ).get(invoice.id);
    if (compPayment) {
      throw new Error('Hóa đơn cấp miễn phí (admin cấp trực tiếp) không hoàn tiền được vì khách chưa từng thanh toán. Hãy thu hồi dịch vụ/kỳ hạn thay vì hoàn tiền.');
    }
    // Money bughunt: refunding an older upgrade after a newer one
    // downgraded straight past the newer paid upgrade (A->B refund
    // after B->C landed the service on A and ate the B->C money).
    if (invoice.invoice_type === 'upgrade' && invoice.upgrade_target_product_id
      && invoice.product_id !== invoice.upgrade_target_product_id) {
      throw new Error('Dịch vụ đã nâng cấp tiếp lên gói khác sau hóa đơn này. Hãy hoàn lần nâng cấp mới nhất trước (theo thứ tự ngược), không hoàn trực tiếp hóa đơn nâng cấp cũ.');
    }

    /* Hunt75 double-dip guard: a pending PayPal dispute/refund/reversal
       hold for this invoice means money may already have left (or be
       leaving) through PayPal. Refunding again to wallet/bank would
       pay the customer twice. The admin must reconcile/resolve that
       hold first (manual decision, note required there) — this is a
       workflow guard, not a chargeback policy. */
    ensurePaymentReconciliationSchema(db);
    const disputeHolds = db.query<{ reason: string; invoice_numbers: string }, [string]>(
      `SELECT reason, invoice_numbers FROM payment_reconciliation_holds
       WHERE status = 'pending'
         AND ((provider = 'paypal'
           AND reason IN ('paypal_dispute_created', 'paypal_dispute_updated',
             'paypal_dispute_resolved', 'paypal_capture_refunded', 'paypal_capture_reversed'))
           OR (provider = 'crypto' AND reason = 'crypto_refunded_after_settle'))
         AND invoice_numbers LIKE ?`,
    ).all(`%${invoice.number}%`);
    const hasPendingDispute = disputeHolds.some((hold) => {
      try {
        const numbers = JSON.parse(hold.invoice_numbers) as unknown;
        return Array.isArray(numbers) && numbers.includes(invoice.number);
      } catch { return false; }
    });
    if (hasPendingDispute) {
      throw new Error('Hóa đơn này đang có tranh chấp/hoàn tiền/đảo tiền từ cổng thanh toán chờ đối soát trong Hàng cần xử lý. Hãy đối soát và đánh dấu đã xử lý khoản đó trước, tránh hoàn tiền hai lần.');
    }

    const currentBal = db.query<{ balance: number }, [number]>(
      'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?'
    ).get(invoice.account_id)?.balance ?? 0;
    // A1: part of this invoice may already have been returned as
    // upgrade diff-credit — refunding it returns only the remainder,
    // so diff + refund can never exceed what was paid.
    const refundAmount = Math.max(0,
      invoice.amount - Math.max(0, invoice.diff_credited_amount ?? 0));
    let balanceAfter = destination === 'wallet' ? currentBal + refundAmount : currentBal;

    if (destination === 'wallet') {
      db.query('UPDATE accounts SET balance = ? WHERE id = ?').run(balanceAfter, invoice.account_id);
    }
    db.query('UPDATE invoices SET refunded_at = ?, refund_note = ?, refund_destination = ? WHERE id = ?').run(now, note, destination, invoice.id);
    // Hunt62: refunding the coupon order's last paid service invoice
    // (no paid-unrefunded or open service invoice left) returns the
    // coupon max_uses slot; promo eligibility follows the same truth
    // in evaluateCoupon. The refunded_at guard above makes this once.
    if (invoice.coupon_code) {
      const remaining = db.query<{ n: number }, [string]>(`
        SELECT COUNT(*) AS n FROM invoices
        WHERE order_id = ?
          AND COALESCE(invoice_type, 'service') IN ('service', 'upgrade')
          AND (status = 'unpaid' OR (status = 'paid' AND refunded_at IS NULL))
      `).get(invoice.order_id)?.n ?? 0;
      if (remaining === 0) claimCouponSlotReturn(db, invoice.order_id, invoice.coupon_code);
    }
    if (destination === 'wallet' && refundAmount > 0) {
      db.query(`INSERT INTO wallet_transactions
        (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
        VALUES (?, ?, 'refund', ?, ?, 'invoice', ?, ?, ?)`)
        .run(randomUUID(), invoice.account_id, refundAmount, balanceAfter, invoice.id, `Hoàn tiền hóa đơn ${invoice.number}: ${note}`, now);
    }

    /* Thu hồi thời gian dịch vụ tương ứng kỳ của hóa đơn đã hoàn:
       lùi expires_at đúng độ dài kỳ; hết hạn sau thu hồi thì tạm ngưng
       và dừng core, kể cả admin không tick tạm ngưng. */
    let revokedDays = 0;
    let serviceSuspended = false;
    let suspendedServiceId: string | null = null;
    let downgradedServiceId: string | null = null;
    let diffCredit = 0;
    const svc = db.query<{ id: string; status: string; expires_at: number }, [string]>(
      'SELECT id, status, expires_at FROM services WHERE order_id = ?'
    ).get(invoice.order_id);
    if (svc && svc.status !== 'terminated') {
      if (invoice.invoice_type === 'upgrade') {
        // M8 (bughunt11): refunding an upgrade downgrades specs/price back
        // to the pre-upgrade snapshot in the same transaction; core limits
        // are re-applied after commit. Legacy invoices without a snapshot
        // force-suspend so upgraded specs are not kept usable for free.
        if (invoice.upgrade_from_product_id && invoice.upgrade_from_cpu && invoice.upgrade_from_ram
          && invoice.upgrade_from_disk && invoice.upgrade_from_monthly_price !== null) {
          db.query(`UPDATE orders SET product_id = ?, product_name = ?, cpu = ?, ram = ?, disk = ?,
              monthly_price = ?, ptero_databases = ?, ptero_allocations = ?, ptero_backups = ?
            WHERE id = ?`)
            .run(invoice.upgrade_from_product_id, invoice.upgrade_from_product_name ?? invoice.product_name,
              invoice.upgrade_from_cpu, invoice.upgrade_from_ram, invoice.upgrade_from_disk,
              invoice.upgrade_from_monthly_price, invoice.upgrade_from_ptero_databases ?? 0,
              invoice.upgrade_from_ptero_allocations ?? 0, invoice.upgrade_from_ptero_backups ?? 0, invoice.order_id);
          db.query('UPDATE services SET product_name = ?, cpu = ?, ram = ?, disk = ? WHERE id = ?')
            .run(invoice.upgrade_from_product_name ?? invoice.product_name, invoice.upgrade_from_cpu,
              invoice.upgrade_from_ram, invoice.upgrade_from_disk, svc.id);
          downgradedServiceId = svc.id;
          // Bughunt38: open renewal invoices were repriced to the
          // upgraded plan when the upgrade landed; downgrading by
          // refund must price them back to the restored plan.
          const openRenewals = db.query<{ id: string; term_months: number | null }, [string]>(`
            SELECT id, term_months FROM invoices
            WHERE order_id = ? AND status = 'unpaid'
              AND COALESCE(invoice_type, 'service') NOT IN ('upgrade', 'topup', 'session_share', 'session')
          `).all(invoice.order_id);
          const settledDuringDowngrade = new Set<string>();
          for (const renewal of openRenewals) {
            db.query("UPDATE invoices SET amount = ? WHERE id = ? AND status = 'unpaid'")
              .run(calculateTermCharge(invoice.upgrade_from_monthly_price,
                Math.max(1, renewal.term_months ?? invoice.order_term_months)).finalSubtotal, renewal.id);
            // A2: partials already received may cover the lowered
            // amount — settle now (overpay to wallet, term extended)
            // instead of leaving it unpaid with nothing left to pay.
            if (settleInvoiceCoveredByPartials(db, {
              invoiceId: renewal.id, actorId: adminId, now,
              sourceLabel: 'Đã nhận đủ tiền gia hạn (khoản trả một phần trước đó, giá đã hạ sau hoàn nâng cấp)',
            })) settledDuringDowngrade.add(renewal.id);
          }
          // L5 (bughunt13): renewals already paid at the upgraded price
          // keep their period after downgrade — credit the price-diff
          // share of the still-future part instead of keeping it silently.
          const upgradedMonthly = db.query<{ monthly_price: number }, [string]>(
            'SELECT monthly_price FROM orders WHERE id = ?').get(invoice.order_id)?.monthly_price ?? 0;
          // (order row was just downgraded; upgraded price is the target
          // snapshot on the invoice when present)
          const targetMonthly = invoice.upgrade_target_monthly_price ?? upgradedMonthly;
          if (targetMonthly > invoice.upgrade_from_monthly_price) {
            // External review: only renewals paid AFTER this upgrade
            // were priced at the upgraded plan. The original term was
            // paid at the old price; including it credited a price
            // difference the customer never paid.
            const later = db.query<{ id: string; amount: number; diff_credited_amount: number | null; period_start: number; period_end: number }, [string, string, number, number]>(`
              SELECT id, amount, diff_credited_amount, period_start, period_end FROM invoices
              WHERE order_id = ? AND id <> ? AND status = 'paid' AND refunded_at IS NULL
                AND COALESCE(invoice_type, 'service') = 'service' AND period_end > ?
                AND COALESCE(paid_at, 0) > ?`,
            ).all(invoice.order_id, invoice.id, now, invoice.paid_at ?? 0);
            for (const row of later) {
              // A renewal just settled at the downgraded price above
              // was never paid at the upgraded price — no diff on it.
              if (settledDuringDowngrade.has(row.id)) continue;
              if (row.period_end <= row.period_start) continue;
              const futureMs = row.period_end - Math.max(now, row.period_start);
              if (futureMs <= 0) continue;
              // A1: diff is computed on what has not already been
              // diff-credited against this renewal, and accumulated
              // onto it — a second (earlier) upgrade refund and a
              // later refund of the renewal itself cannot re-pay it.
              const base = Math.max(0,
                row.amount - Math.max(0, row.diff_credited_amount ?? 0));
              const rowDiff = Math.min(base, Math.floor(base
                * (1 - invoice.upgrade_from_monthly_price / targetMonthly)
                * (futureMs / (row.period_end - row.period_start))));
              if (rowDiff > 0) {
                db.query('UPDATE invoices SET diff_credited_amount = COALESCE(diff_credited_amount, 0) + ? WHERE id = ?')
                  .run(rowDiff, row.id);
                diffCredit += rowDiff;
              }
            }
            if (diffCredit > 0) {
              // Re-read: the A2 settle above may have credited overpay.
              balanceAfter = (db.query<{ balance: number }, [number]>(
                'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
              ).get(invoice.account_id)?.balance ?? balanceAfter) + diffCredit;
              db.query('UPDATE accounts SET balance = ? WHERE id = ?').run(balanceAfter, invoice.account_id);
              db.query(`INSERT INTO wallet_transactions
                (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
                VALUES (?, ?, 'refund', ?, ?, 'invoice', ?, ?, ?)`)
                .run(randomUUID(), invoice.account_id, diffCredit, balanceAfter, invoice.id,
                  `Hoàn phần chênh giá gia hạn đã trả theo gói nâng cấp (hóa đơn ${invoice.number})`, now);
            }
          }
          recordServiceEvent(db, svc.id, adminId, 'status', svc.status, svc.status,
            `Hoàn tiền hóa đơn nâng cấp ${invoice.number}: đã hạ cấu hình về ${invoice.upgrade_from_product_name ?? ''} (${invoice.upgrade_from_cpu} · ${invoice.upgrade_from_ram} · ${invoice.upgrade_from_disk})`, now);
        } else {
          serviceSuspended = true;
          recordServiceEvent(db, svc.id, adminId, 'status', svc.status, svc.status,
            `Hoàn tiền hóa đơn nâng cấp ${invoice.number} (không có snapshot cấu hình cũ): tạm ngưng dịch vụ, admin hạ cấu hình thủ công trước khi mở lại`, now);
        }
      } else if (nonMonthlyBillingReason(db, svc.id, invoice.product_id)) {
        // Round6: a converted pay-by-play (or session) service has no
        // monthly clock — revoking the old invoice period from its
        // stale expires_at suspended it even when the admin did not
        // tick suspend. The refund amount already excludes the
        // conversion credit via diff_credited_amount.
        recordServiceEvent(db, svc.id, adminId, 'status', svc.status, svc.status,
          `Hoàn tiền ${invoice.number}: dịch vụ không tính theo tháng nên không thu hồi kỳ hạn/tạm ngưng`, now);
      } else {
        const periodMs = Math.max(0, invoice.period_end - invoice.period_start);
        if (periodMs > 0) {
          const nextExpiresAt = svc.expires_at - periodMs;
          revokedDays = Math.round(periodMs / 86_400_000);
          db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(nextExpiresAt, svc.id);
          if (nextExpiresAt <= now && svc.status === 'active') serviceSuspended = true;
        }
      }
      // L5 (bughunt13): refunding an early invoice must not suspend a
      // service that still has later paid time remaining.
      const remainingPaidMs = invoice.invoice_type === 'upgrade'
        ? svc.expires_at - now
        : (db.query<{ expires_at: number }, [string]>(
            'SELECT expires_at FROM services WHERE id = ?').get(svc.id)?.expires_at ?? 0) - now;
      const suspendWanted = serviceSuspended
        || (suspendService && remainingPaidMs <= 0);
      if (suspendWanted && svc.status === 'active') {
        db.query("UPDATE services SET status = 'suspended', status_note = ? WHERE id = ?")
          .run(`Tạm ngưng do hoàn tiền hóa đơn ${invoice.number}`, svc.id);
        serviceSuspended = true;
        suspendedServiceId = svc.id;
        recordServiceEvent(db, svc.id, adminId, 'status', svc.status, 'suspended',
          `Hoàn tiền ${invoice.number}: ${note}${revokedDays ? ` · thu hồi ${revokedDays} ngày dịch vụ` : ''}`, now);
      } else if (revokedDays > 0) {
        recordServiceEvent(db, svc.id, adminId, 'status', svc.status, svc.status,
          `Hoàn tiền ${invoice.number}: thu hồi ${revokedDays} ngày dịch vụ`, now);
      }
    }

    balanceAfter = db.query<{ balance: number }, [number]>(
      'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?'
    ).get(invoice.account_id)?.balance ?? balanceAfter;
    const adminEmail = db.query<{ email: string }, [number]>('SELECT email FROM accounts WHERE id = ?').get(adminId)?.email ?? 'admin';
    const customerEmail = db.query<{ email: string }, [number]>('SELECT email FROM accounts WHERE id = ?').get(invoice.account_id)?.email ?? `#${invoice.account_id}`;
    const auditDetail = `Hoàn ${new Intl.NumberFormat('vi-VN').format(refundAmount)} ₫ hóa đơn ${invoice.number} ${destination === 'bank' ? 'qua ngân hàng cho' : 'về Ví'} ${customerEmail} (${note}${diffCredit > 0 ? `; cộng ví chênh giá gia hạn sau nâng cấp ${new Intl.NumberFormat('vi-VN').format(diffCredit)} ₫` : ''}${revokedDays ? `; thu hồi ${revokedDays} ngày` : ''}${serviceSuspended ? '; tạm ngưng dịch vụ' : ''})`.slice(0, 500);
    db.query(`
      INSERT INTO admin_audit_logs (actor_id, actor_email, action, target_type, target_id, detail, created_at)
      VALUES (?, ?, 'invoice.refund', 'invoice', ?, ?, ?)
    `).run(adminId, adminEmail, invoice.id, auditDetail, now);

    return {
      invoiceNumber: invoice.number,
      accountId: invoice.account_id,
      amount: refundAmount,
      destination,
      balanceAfter,
      revokedDays,
      serviceSuspended,
      suspendedServiceId,
      downgradedServiceId,
      diffCredit,
    };
  });

  const outcome = run.immediate();
  if (outcome.suspendedServiceId) scheduleCorePowerSync(outcome.suspendedServiceId, 'suspend');
  else if (outcome.downgradedServiceId) setTimeout(() => { void applyServiceCoreResources(outcome.downgradedServiceId!); }, 0);
  void emailCustomerBilingual(
    outcome.accountId,
    `Hoàn tiền hóa đơn ${outcome.invoiceNumber} (+${new Intl.NumberFormat('vi-VN').format(outcome.amount)} ₫)`,
    `Refund for invoice ${outcome.invoiceNumber} (+${new Intl.NumberFormat('en-US').format(outcome.amount)} VND)`,
    outcome.destination === 'bank'
      ? `Khoản hoàn tiền ${new Intl.NumberFormat('vi-VN').format(outcome.amount)} ₫ cho hóa đơn ${outcome.invoiceNumber} đã được chuyển qua ngân hàng (${note}). Kỳ dịch vụ của hóa đơn này đã bị thu hồi.`
      : `Khoản hoàn tiền ${new Intl.NumberFormat('vi-VN').format(outcome.amount)} ₫ cho hóa đơn ${outcome.invoiceNumber} đã được cộng vào ví Micahost (${note}). Số dư mới: ${new Intl.NumberFormat('vi-VN').format(outcome.balanceAfter)} ₫.`,
    outcome.destination === 'bank'
      ? `The ${new Intl.NumberFormat('en-US').format(outcome.amount)} VND refund for invoice ${outcome.invoiceNumber} was sent by bank transfer (${note}). The invoice service period was revoked.`
      : `The ${new Intl.NumberFormat('en-US').format(outcome.amount)} VND refund for invoice ${outcome.invoiceNumber} was credited to your Micahost wallet (${note}). New balance: ${new Intl.NumberFormat('en-US').format(outcome.balanceAfter)} VND.`,
    outcome.destination === 'bank' ? '/customer/invoices/' : '/customer/wallet/',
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

import {
  syncServiceIpAssignment,
  pickAvailableIpFromPool,
  allocateIpFromPool,
  canonicalIpAddress,
  isPrivateIpv4,
  type IpPoolRow,
} from './shop/ipam';
export * from './shop/ipam';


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
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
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

  const cleanNode = ((options?.proxmoxNode ?? '').trim() || row.proxmox_node || '').toLowerCase();
  const requestedVmid = options?.proxmoxVmid ?? row.proxmox_vmid;
  const cleanVmid = typeof requestedVmid === 'number' && Number.isInteger(requestedVmid) && requestedVmid >= 100 && requestedVmid <= 999999999
    ? requestedVmid
    : null;
  if (cleanNode && !/^[a-z0-9_.-]{1,64}$/i.test(cleanNode)) throw new Error('Proxmox Node không hợp lệ.');
  // Quick provision attaches an EXISTING VM: an IP alone is not a
  // server. Without node+VMID the service would go active (term
  // running, ready email sent) with no machine behind it.
  if (!cleanNode || !cleanVmid) {
    throw new Error('Cấp phát nhanh cần Proxmox Node và VMID của VM có sẵn; chỉ IP thì chưa kích hoạt được.');
  }
  const runningJob = db.query<{ id: string }, [string]>(
    "SELECT id FROM proxmox_provision_jobs WHERE service_id = ? AND status IN ('starting', 'running') LIMIT 1",
  ).get(serviceId);
  if (runningJob) throw new Error('Dịch vụ đang có task cấp phát Proxmox chạy; không cấp phát nhanh chen vào được.');

  const allocated = allocateIpFromPool(db, {
    serviceId,
    node: cleanNode || undefined,
    location: row.location,
    preferredIpId: options?.ipPoolId,
  });
  if (!allocated) {
    throw new Error('Kho IP không còn địa chỉ trống phù hợp. Hãy thêm IP tại mục Hạ tầng -> Kho IP hoặc nhập IP thủ công.');
  }

  const cleanHost = (options?.hostname ?? '').trim().toLowerCase() || row.hostname || serviceHostname('vps', serviceId, 'micahost.vn');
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
      row.hosting_username ?? '',
    );
  } catch (error) {
    // Release only the IP allocated above, not every pool row the
    // service held before this attempt.
    db.query("UPDATE ip_pool SET status = 'available', service_id = NULL, updated_at = ? WHERE id = ? AND service_id = ?")
      .run(Date.now(), allocated.id, serviceId);
    throw error;
  }

  recordAdminAudit(
    adminId,
    'Gán IP cho VM Proxmox có sẵn',
    'service',
    serviceId,
    `${row.product_name} · ${allocated.ip_address} (${cleanHost}) · ${cleanNode} VM ${cleanVmid}`,
  );
  void emailCustomerBilingual(
    row.account_id,
    `Máy chủ ${row.product_name} đã sẵn sàng`, `Server ${row.product_name} is ready`,
    `Micahost đã cấp phát xong ${row.product_name} với địa chỉ IP ${allocated.ip_address}. Truy cập khu vực Dịch vụ để xem thông tin kết nối.`,
    `Micahost has provisioned ${row.product_name} with IP address ${allocated.ip_address}. Open the Services area to see connection details.`,
    `/customer/services/${serviceId}/`,
  );
  return { serviceId, ipAddress: allocated.ip_address, hostname: cleanHost, node: cleanNode, vmid: cleanVmid };
}

export function adminCreateDirectService(
  input: Parameters<typeof adminCreateDirectServiceOnce>[0] & { idempotencyKey?: string | null },
  adminId: number,
) {
  // Đợt 24: same form key submitted twice creates one service; the
  // duplicate replays the first outcome (no second order/invoice).
  const { idempotencyKey, ...rest } = input;
  return runIdempotentSync(
    {
      accountId: adminId,
      action: 'admin-create-direct-service',
      key: idempotencyKey,
      fingerprint: idempotencyFingerprint(rest),
    },
    () => adminCreateDirectServiceOnce(rest, adminId),
  );
}

function adminCreateDirectServiceOnce(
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
  const customIp = canonicalIpAddress(input.customIp ?? '');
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
  // Bughunt24: admin direct creation is not a licensing override — a
  // held game cannot be comped/invoiced into existence either.
  if (pkg.panel_type === 'game') {
    const gspBlock = gspBlockReasonVi(pkg.provision_config?.eggId, pkg.name);
    if (gspBlock) throw new Error(gspBlock);
  }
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
  const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
  const periodEnd = addBillingMonths(now, months, now);
  // hunt57: same total the customer order path charges — term
  // discount + one-time setup fee, not gross monthly x months.
  const setupFee = Math.max(0, Number(pkg.setup_fee ?? 0) || 0);
  const charge = calculateTermCharge(monthlyPrice, months).finalSubtotal + setupFee;

  const run = db.transaction(() => {
    // Bughunt45: admin direct creation is not a stock/location
    // override either (like licensing/quota) — raise the stock limit
    // or add the location to the plan first.
    if (!pkg.locations.includes(location)) {
      throw new Error(`Gói ${pkg.name} không mở bán tại ${location}. Thêm khu vực vào gói trước khi tạo trực tiếp.`);
    }
    if (locationStockFull(db, pkg.id, location, now)) {
      throw new Error(`Khu vực ${location} của gói ${pkg.name} đã hết chỗ. Nâng giới hạn chỗ của khu vực trước khi tạo trực tiếp.`);
    }
    // H2: tạo trực tiếp (đã thanh toán/miễn phí) cũng tính quota tháng game;
    // hoá đơn chưa trả sẽ được kiểm lại khi tiền về.
    if (billingMode === 'paid_free'
      && isMonthlyGameOrder(db, { panel_type: pkg.panel_type, product_id: pkg.id })) {
      const ramGb = parseRamGb(pkg.ram);
      if (ramGb === null || !monthlyQuotaFitsDelta({
        accountId: customer.id, deltaRamGb: ramGb, productId: pkg.id, now,
      })) {
        throw new Error('Quota gói tháng đang đầy: không tạo trực tiếp thêm service tháng game được. Hãy nâng quota node (quản trị tối cao) hoặc chờ slot trống.');
      }
    }
    if (billingMode === 'unpaid_invoice') {
      db.query(`INSERT INTO orders
        (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, selected_os, ptero_databases, ptero_allocations, ptero_backups, term_months, monthly_price, setup_fee, amount, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment', ?)`)
        .run(orderId, customer.id, pkg.id, pkg.name, pkg.kind, pkg.panel_type, location, pkg.cpu, pkg.ram, pkg.disk, finalOs, pkg.ptero_databases, pkg.ptero_allocations, pkg.ptero_backups, months, monthlyPrice, setupFee, charge, now);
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

    const finalHostname = customHost || (provisionMode === 'auto_pool' ? serviceHostname('vps', serviceId, 'micahost.vn') : '');
    /* Only a VPS with a real allocated IP can be active immediately (an
       existing VM behind that IP). Game/hosting/code services need a
       container provisioned first, and a hostname alone is not a server:
       those stay pending so the scheduler actually provisions them. */
    const activeImmediate = provisionMode === 'auto_pool' && pkg.kind === 'vps' && Boolean(finalIp);
    const orderStatus = activeImmediate ? 'active' : 'provisioning';
    const serviceStatus = activeImmediate ? 'active' : 'pending';

    db.query(`INSERT INTO orders
      (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, selected_os, ptero_databases, ptero_allocations, ptero_backups, term_months, monthly_price, setup_fee, amount, status, billing_anchor_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(orderId, customer.id, pkg.id, pkg.name, pkg.kind, pkg.panel_type, location, pkg.cpu, pkg.ram, pkg.disk, finalOs, pkg.ptero_databases, pkg.ptero_allocations, pkg.ptero_backups, months, monthlyPrice, setupFee, charge, orderStatus, now, now);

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

    if (finalIp && provisionMode === 'auto_pool') {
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
    void emailCustomerBilingual(
      customer.id,
      outcome.status === 'active' ? `Dịch vụ ${pkg.name} đã được kích hoạt` : `Đã khởi tạo dịch vụ ${pkg.name}`,
      outcome.status === 'active' ? `Service ${pkg.name} has been activated` : `Service ${pkg.name} has been created`,
      outcome.status === 'active'
        ? `Quản trị viên đã kích hoạt dịch vụ ${pkg.name} cho bạn${outcome.ipAddress ? ` với IP ${outcome.ipAddress}` : ''}.`
        : `Dịch vụ ${pkg.name} đã được khởi tạo và đang chờ cấp phát máy chủ.`,
      outcome.status === 'active'
        ? `An admin activated the ${pkg.name} service for you${outcome.ipAddress ? ` with IP ${outcome.ipAddress}` : ''}.`
        : `The ${pkg.name} service has been created and is waiting for server provisioning.`,
      `/customer/services/${outcome.serviceId}/`,
    );
  } else {
    void emailCustomerBilingual(
      customer.id,
      `Hóa đơn mới ${outcome.invoiceNumber} từ Micahost`,
      `New invoice ${outcome.invoiceNumber} from Micahost`,
      `Micahost đã tạo đơn dịch vụ ${pkg.name} (${months} tháng) cho bạn. Hoàn tất thanh toán hóa đơn ${outcome.invoiceNumber} để bắt đầu.`,
      `An admin created a ${pkg.name} service order (${months} months). Please complete payment for invoice ${outcome.invoiceNumber}.`,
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
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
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
      status_note: string | null;
      expires_at: number;
      product_id: string;
    }, [string]>(`
      SELECT s.id, s.account_id, s.order_id, s.product_name, s.status, s.status_note, s.expires_at, o.product_id
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ?
    `).get(serviceId);
    if (!svc || isLegacyDemoProduct(svc.product_id, svc.product_name) || svc.status === 'terminated') {
      throw new Error('Dịch vụ không thể điều chỉnh hạn dùng.');
    }
    // Round6: session expiry lives in rental_sessions.ends_at and
    // pay-by-play has no monthly clock — shifting services.expires_at
    // alone desyncs both lifecycles (free session time / phantom term).
    const nonMonthly = nonMonthlyBillingReason(db, serviceId, svc.product_id);
    if (nonMonthly === 'session') {
      throw new Error('Dịch vụ buổi chơi không điều chỉnh hạn theo tháng được; gia hạn buổi qua trang buổi chơi.');
    }
    if (nonMonthly === 'pay_by_play') {
      throw new Error('Gói trả theo giờ chơi không có hạn tháng để điều chỉnh.');
    }

    const nextExpiresAt = svc.expires_at + deltaDays * 86_400_000;
    if (nextExpiresAt < now - 3650 * 86_400_000) throw new Error('Ngày hết hạn sau điều chỉnh không hợp lệ.');

    // Auto-unsuspend only the expiry sweep's exact suspension; an
    // abuse/admin hold (including a null legacy note, or a note that
    // merely mentions expiry) needs its own explicit unlock, not a
    // side effect of +days. Round6: the old loose /hết hạn/ + null
    // match unsuspended abuse holds.
    const shouldUnsuspend = Boolean(unsuspendIfActive && svc.status === 'suspended'
      && nextExpiresAt > now && isExpirySuspensionNote(svc.status_note));
    // Round6: shortening an active service past now suspends it in the
    // same transaction — the core-stop sync refuses to stop an 'active'
    // row, so the old code left it running until the expiry sweep's
    // grace cutoff.
    const shouldSuspend = svc.status === 'active' && nextExpiresAt <= now;
    const nextStatus = shouldUnsuspend ? 'active' : shouldSuspend ? 'suspended' : svc.status;

    db.query(`UPDATE services SET expires_at = ?, status = ?,
        status_note = CASE WHEN ? = 1 THEN NULL WHEN ? = 1 THEN ? ELSE status_note END
      WHERE id = ?`)
      .run(nextExpiresAt, nextStatus, shouldUnsuspend ? 1 : 0,
        shouldSuspend ? 1 : 0, EXPIRY_SUSPENSION_NOTE, serviceId);
    if (shouldUnsuspend) {
      db.query("UPDATE orders SET status = 'active' WHERE id = ?").run(svc.order_id);
    }
    // Shift the open renewal invoice's whole period by the same delta;
    // rewriting only period_end (old code) shrank/stretched the billed
    // period against its amount. Paid/upgrade history stays untouched,
    // and a period_start collision with another invoice skips the shift
    // (payment recomputes the period from the service expiry anyway).
    const deltaMs = deltaDays * 86_400_000;
    db.query(`
      UPDATE invoices
      SET period_start = period_start + ?, period_end = period_end + ?, due_at = due_at + ?
      WHERE id = (SELECT id FROM invoices WHERE order_id = ? AND status = 'unpaid'
        AND COALESCE(invoice_type, 'service') IN ('service', 'renewal')
        ORDER BY period_start DESC LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM invoices other
          WHERE other.order_id = invoices.order_id AND other.id <> invoices.id
            AND other.period_start = invoices.period_start + ?)
    `).run(deltaMs, deltaMs, deltaMs, svc.order_id, deltaMs);

    const sign = deltaDays > 0 ? `+${deltaDays}` : String(deltaDays);
    recordServiceEvent(
      db,
      serviceId,
      adminId,
      'renewal',
      svc.status,
      nextStatus,
      `Admin điều chỉnh hạn dùng ${sign} ngày (${note})${shouldUnsuspend ? ' · tự động mở lại dịch vụ' : ''}${shouldSuspend ? ' · tạm ngưng do hạn đã qua' : ''}`,
      now,
    );
    return { accountId: svc.account_id, productName: svc.product_name, nextExpiresAt, nextStatus, deltaDays };
  });

  const outcome = run.immediate();
  if (outcome.nextStatus === 'active' && deltaDays > 0) enqueueCorePowerSync(serviceId, 'restore');
  if (outcome.nextExpiresAt <= now) enqueueCorePowerSync(serviceId, 'suspend');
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

export async function adminResizeServiceSpecs(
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
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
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
  let syncResult: Awaited<ReturnType<typeof applyServiceCoreResources>> | null = null;
  if (input.syncProxmox !== false) {
    /* Apply the new specs to whichever core the service runs on and
       await the result: DB-only changes that never reach the hypervisor
       must surface to the admin, not vanish into a fire-and-forget. */
    syncResult = await applyServiceCoreResources(serviceId);
    if (outcome.proxmoxNode && outcome.proxmoxVmid && proxmoxConfigured(outcome.proxmoxNode)
      && ((input.vlanTag && input.vlanTag > 0) || (input.rateLimitMb && input.rateLimitMb > 0))) {
      try {
        await updateProxmoxVmResources(outcome.proxmoxNode, outcome.proxmoxVmid, {
          vlanTag: input.vlanTag,
          rateLimitMb: input.rateLimitMb,
        });
      } catch (error) {
        syncResult.failures.push(`proxmox-network: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (syncResult.failures.length) {
      throw new Error(`Đã lưu cấu hình nhưng chưa đồng bộ được xuống máy chủ: ${syncResult.failures.join('; ')}`);
    }
  }
  return { ...outcome, sync: syncResult };
}

export async function adminReassignServiceIp(serviceId: string, newIpPoolIdOrAddress: string, adminId: number) {
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const raw = newIpPoolIdOrAddress.trim();
  if (!raw) throw new Error('Vui lòng chọn hoặc nhập địa chỉ IP mới.');

  const db = database();
  const now = Date.now();
  // Phase 1 (transaction): validate + reserve the new IP. The service
  // row and the old IP stay untouched until cloud-init succeeds, so a
  // failed sync never strands the VM on a released old IP.
  const plan = db.transaction(() => {
    const svc = db.query<{
      id: string; account_id: number; product_name: string; location: string;
      status: string; kind: string; panel_type: string;
      ip_address: string | null; proxmox_node: string | null;
      proxmox_vmid: number | null; product_id: string;
    }, [string]>(`
      SELECT s.id, s.account_id, s.product_name, s.location, s.status, s.kind, s.panel_type,
             s.ip_address, s.proxmox_node, s.proxmox_vmid, o.product_id
      FROM services s JOIN orders o ON o.id = s.order_id
      WHERE s.id = ?
    `).get(serviceId);
    if (!svc || isLegacyDemoProduct(svc.product_id, svc.product_name)
      || svc.kind !== 'vps' || svc.panel_type !== 'vps'
      || !['active', 'suspended'].includes(svc.status)) {
      throw new Error('Chỉ đổi được IP cho VPS đang hoạt động hoặc tạm ngưng.');
    }
    const checkEntryScope = (entry: { node: string; location: string }) => {
      // An IP from another node/location does not route here, and
      // reassign must never rewrite proxmox_node (that re-identifies
      // the service as a different customer's VM on the new node).
      if (entry.node && svc.proxmox_node && entry.node !== svc.proxmox_node) {
        throw new Error(`IP thuộc node ${entry.node}, khác node của máy chủ (${svc.proxmox_node}).`);
      }
      if (entry.location && svc.location
        && entry.location.trim().toLowerCase() !== svc.location.trim().toLowerCase()) {
        throw new Error('IP không cùng vị trí với dịch vụ.');
      }
    };
    let nextIp = '';
    let cidrPrefix: number | undefined;
    let gateway: string | undefined;
    let poolId: string | null = null;

    if (raw === '__auto__') {
      const picked = pickAvailableIpFromPool(db, { node: svc.proxmox_node, location: svc.location });
      if (!picked) throw new Error('Kho IP không còn địa chỉ trống phù hợp.');
      checkEntryScope(picked);
      nextIp = picked.ip_address; poolId = picked.id;
      cidrPrefix = picked.cidr_prefix; gateway = picked.gateway || undefined;
    } else if (/^[0-9a-f-]{36}$/i.test(raw)) {
      const entry = db.query<IpPoolRow, [string]>('SELECT * FROM ip_pool WHERE id = ?').get(raw);
      if (!entry) throw new Error('Không tìm thấy IP trong Kho IP.');
      if (entry.status !== 'available') throw new Error('IP đã chọn không ở trạng thái trống.');
      checkEntryScope(entry);
      nextIp = entry.ip_address; poolId = entry.id;
      cidrPrefix = entry.cidr_prefix; gateway = entry.gateway || undefined;
    } else if (isIP(raw) !== 0) {
      const entry = db.query<IpPoolRow, [string]>('SELECT * FROM ip_pool WHERE ip_address = ?').get(raw);
      if (entry) {
        if (entry.status === 'assigned' && entry.service_id !== serviceId) {
          throw new Error('Địa chỉ IP này đang được gán cho máy chủ khác.');
        }
        if (entry.status === 'reserved' && entry.service_id !== serviceId) {
          throw new Error('Địa chỉ IP này đang được giữ chỗ (reserved).');
        }
        checkEntryScope(entry);
        poolId = entry.id;
        cidrPrefix = entry.cidr_prefix; gateway = entry.gateway || undefined;
      }
      nextIp = raw;
    } else {
      throw new Error('Vui lòng chọn IP từ Kho IP hoặc nhập đúng địa chỉ IPv4/IPv6.');
    }
    if (svc.ip_address === nextIp) throw new Error('Máy chủ đang sử dụng địa chỉ IP này.');
    assertServiceMappingFree(db, serviceId, { ipAddress: nextIp });
    if (poolId) {
      const reserved = db.query(
        "UPDATE ip_pool SET status = 'reserved', service_id = ?, updated_at = ? WHERE id = ? AND status = 'available'",
      ).run(serviceId, now, poolId);
      if (!reserved.changes) throw new Error('IP đã chọn vừa được cấp cho dịch vụ khác.');
    }
    return {
      accountId: svc.account_id, productName: svc.product_name, status: svc.status,
      location: svc.location, oldIp: svc.ip_address, newIp: nextIp,
      proxmoxNode: svc.proxmox_node, proxmoxVmid: svc.proxmox_vmid,
      cidrPrefix, gateway, poolId,
    };
  });
  const outcome = plan.immediate();
  const releaseReservation = () => {
    if (outcome.poolId) {
      db.query("UPDATE ip_pool SET status = 'available', service_id = NULL, updated_at = ? WHERE id = ? AND status = 'reserved' AND service_id = ?")
        .run(Date.now(), outcome.poolId, serviceId);
    }
  };

  // Phase 2: push cloud-init to the VM's real node+VMID first.
  if (outcome.proxmoxNode && outcome.proxmoxVmid) {
    if (!proxmoxConfigured(outcome.proxmoxNode)) {
      releaseReservation();
      throw new Error(`Chưa cấu hình kết nối Proxmox cho node ${outcome.proxmoxNode}; chưa đổi IP.`);
    }
    const prefix = outcome.cidrPrefix ?? (isIP(outcome.newIp) === 6 ? 64 : 24);
    try {
      await updateProxmoxVmCloudInit(outcome.proxmoxNode, outcome.proxmoxVmid, {
        ipCidr: `${outcome.newIp}/${prefix}`,
        gateway: outcome.gateway,
      });
    } catch (error) {
      releaseReservation();
      throw new Error(`Chưa đồng bộ được cloud-init xuống VM nên IP cũ được giữ nguyên: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Phase 3 (transaction): commit with CAS on the identity we planned
  // against; a concurrent reassign/terminate wins instead of being
  // overwritten by this slower call.
  const commit = db.transaction(() => {
    const updated = db.query(
      `UPDATE services SET ip_address = ? WHERE id = ? AND status = ?
        AND ip_address IS ? AND proxmox_node IS ? AND proxmox_vmid IS ?`,
    ).run(outcome.newIp, serviceId, outcome.status, outcome.oldIp, outcome.proxmoxNode, outcome.proxmoxVmid);
    if (!updated.changes) throw new Error('Dịch vụ vừa thay đổi trong lúc đổi IP; hãy kiểm tra lại trước khi thử tiếp.');
    syncServiceIpAssignment(db, serviceId, outcome.newIp, { location: outcome.location, node: outcome.proxmoxNode });
    recordServiceEvent(
      db, serviceId, adminId, 'status', outcome.status, outcome.status,
      `Đổi địa chỉ IP từ ${outcome.oldIp || 'trống'} sang ${outcome.newIp}`, Date.now(),
    );
  });
  try {
    commit.immediate();
  } catch (error) {
    releaseReservation();
    throw error;
  }
  recordAdminAudit(
    adminId, 'Đổi IP dịch vụ', 'service', serviceId,
    `${outcome.productName}: ${outcome.oldIp || 'trống'} -> ${outcome.newIp}`,
  );
  void emailCustomerBilingual(
    outcome.accountId,
    `Cập nhật địa chỉ IP cho ${outcome.productName}`,
    `IP address updated for ${outcome.productName}`,
    `Địa chỉ IP của máy chủ ${outcome.productName} đã được đổi từ ${outcome.oldIp || 'trống'} sang ${outcome.newIp}.`,
    `The IP address of server ${outcome.productName} changed from ${outcome.oldIp || 'none'} to ${outcome.newIp}.`,
    `/customer/services/${serviceId}/`,
  );
  return {
    accountId: outcome.accountId, productName: outcome.productName,
    oldIp: outcome.oldIp || 'trống', newIp: outcome.newIp,
    proxmoxNode: outcome.proxmoxNode, proxmoxVmid: outcome.proxmoxVmid,
    cidrPrefix: outcome.cidrPrefix, gateway: outcome.gateway,
  };
}

type ExpiredServiceRow = { id: string; account_id: number; product_name: string; panel_type: string };

/** One bounded chunk of active->suspended expiry transitions.
 *  Emails go only to rows whose CAS actually landed (the unchunked
 *  version also mailed CAS losers, e.g. a service renewed between
 *  select and update). */
function suspendExpiredChunk(now: number, cutoff: number, limit: number): { selected: number; changed: number } {
  const db = database();
  const expiredRows = db.query<ExpiredServiceRow, [number, string, number]>(`
    SELECT s.id, s.account_id, s.product_name, s.panel_type
    FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE s.status = 'active'
      AND s.expires_at <= ?
      AND o.product_id <> ?
      AND o.product_name NOT LIKE 'DEMO %'
      ${payByPlayExclusion('s')}
      ${sessionServiceExclusion('s')}
    ORDER BY s.expires_at, s.id LIMIT ?
  `).all(cutoff, demoProductId, limit);
  if (!expiredRows.length) return { selected: 0, changed: 0 };
  const suspended: ExpiredServiceRow[] = [];
  const run = db.transaction(() => {
    for (const svc of expiredRows) {
      /* CAS on expiry too: a renewal landing between select and
         update must win, not be suspended with a future expires_at. */
      const changed = db.query("UPDATE services SET status = 'suspended', status_note = ? WHERE id = ? AND status = 'active' AND expires_at <= ?")
        .run(EXPIRY_SUSPENSION_NOTE, svc.id, cutoff);
      if (changed.changes) {
        recordServiceEvent(db, svc.id, null, 'status', 'active', 'suspended', `${svc.product_name}: ${EXPIRY_SUSPENSION_NOTE}`, now);
        suspended.push(svc);
      }
    }
  });
  run.immediate();
  for (const svc of suspended) {
    // Bughunt40: only game/code have the .micasnap window and the
    // termination deadline; web/VPS stay suspended with data kept
    // until renewed. The old mail promised both to every panel.
    const snapWindow = svc.panel_type === 'game' || svc.panel_type === 'code';
    enqueueCustomerEmailBilingual(
      svc.account_id,
      `Dịch vụ ${svc.product_name} đã bị tạm ngưng do quá hạn`,
      `Service ${svc.product_name} suspended for non-payment`,
      snapWindow
        ? `Dịch vụ ${svc.product_name} đã hết hạn thanh toán và vừa được chuyển sang trạng thái tạm ngưng, dữ liệu giữ nguyên. Gia hạn để khôi phục, hoặc xuất bản chụp .micasnap trong mục Sao lưu của panel (nếu panel hỗ trợ) trước hạn chấm dứt hiển thị trong panel — mặc định 7 ngày kể từ ngày hết hạn, sau đó dịch vụ sẽ bị chấm dứt.`
        : `Dịch vụ ${svc.product_name} đã hết hạn thanh toán và vừa được chuyển sang trạng thái tạm ngưng, dữ liệu giữ nguyên trong lúc tạm ngưng. Gia hạn để khôi phục dịch vụ.`,
      snapWindow
        ? `Service ${svc.product_name} passed its payment deadline and has been suspended with data kept intact. Renew to restore it, or export a .micasnap snapshot from the panel Backups tab (where the panel supports it) before the termination deadline shown in the panel — 7 days from expiry by default, after which the service is terminated.`
        : `Service ${svc.product_name} passed its payment deadline and has been suspended with data kept intact while suspended. Renew to restore the service.`,
      `/customer/services/${svc.id}/`,
    );
  }
  return { selected: expiredRows.length, changed: suspended.length };
}

/* Expiry for non-active statuses: pending/provisioning services whose
   paid term already elapsed must not keep provisioning or holding disk;
   failed services are terminated after a 30-day retention window so
   their IP/allocations are released. Suspended services keep their
   data for renewal (existing behavior) and are stopped below. */
function failStaleProvisioningChunk(now: number, cutoff: number, limit: number): { selected: number; changed: number } {
  const db = database();
  const staleProvisioning = db.query<{ id: string; status: string; product_name: string }, [number, string, number]>(`
    SELECT s.id, s.status, s.product_name
    FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.status IN ('pending', 'provisioning')
      AND s.expires_at <= ?
      AND o.product_id <> ?
      AND o.product_name NOT LIKE 'DEMO %'
      ${payByPlayExclusion('s')}
      ${sessionServiceExclusion('s')}
    ORDER BY s.expires_at, s.id LIMIT ?
  `).all(cutoff, demoProductId, limit);
  if (!staleProvisioning.length) return { selected: 0, changed: 0 };
  const failed: string[] = [];
  const run = db.transaction(() => {
    for (const svc of staleProvisioning) {
      const changed = db.query(
        "UPDATE services SET status = 'failed', status_note = 'Hết hạn trong lúc chờ cấp phát' WHERE id = ? AND status IN ('pending', 'provisioning') AND expires_at <= ?",
      ).run(svc.id, cutoff);
      if (changed.changes) {
        recordServiceEvent(db, svc.id, null, 'status', svc.status, 'failed', `${svc.product_name}: hết hạn trong lúc chờ cấp phát, dừng cấp phát`, now);
        failed.push(svc.id);
      }
    }
  });
  run.immediate();
  for (const id of failed) enqueueCorePowerSync(id, 'suspend');
  return { selected: staleProvisioning.length, changed: failed.length };
}

function terminateStaleFailedChunk(now: number, limit: number): { selected: number; changed: number } {
  const db = database();
  const retentionCutoff = now - 30 * 24 * 60 * 60 * 1000;
  const staleFailed = db.query<{ id: string; product_name: string }, [number, number, string, number]>(`
    SELECT s.id, s.product_name
    FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.status = 'failed'
      AND s.expires_at <= ?
      -- L13 (bughunt13): retention runs from the failure, not a stale
      -- expires_at that may long predate it.
      AND COALESCE((SELECT MAX(e.created_at) FROM service_events e
        WHERE e.service_id = s.id AND e.to_status = 'failed'), s.expires_at) <= ?
      AND o.product_id <> ?
      AND o.product_name NOT LIKE 'DEMO %'
      ${payByPlayExclusion('s')}
      ${sessionServiceExclusion('s')}
    ORDER BY s.expires_at, s.id LIMIT ?
  `).all(retentionCutoff, retentionCutoff, demoProductId, limit);
  if (!staleFailed.length) return { selected: 0, changed: 0 };
  let changedCount = 0;
  const run = db.transaction(() => {
    for (const svc of staleFailed) {
      const changed = db.query(
        "UPDATE services SET status = 'terminated', status_note = 'Chấm dứt sau 30 ngày cấp phát thất bại' WHERE id = ? AND status = 'failed' AND expires_at <= ?",
      ).run(svc.id, retentionCutoff);
      if (changed.changes) {
        changedCount++;
        // Lifecycle đợt 23: quarantine identity until destroy is
        // confirmed; only nothing-to-destroy rows release IP now.
        if (!enqueueTerminationCleanup(db, svc.id, now)) {
          syncServiceIpAssignment(db, svc.id, null);
        }
        recordServiceEvent(db, svc.id, null, 'status', 'failed', 'terminated', `${svc.product_name}: chấm dứt sau thời gian lưu giữ 30 ngày`, now);
      }
    }
  });
  run.immediate();
  return { selected: staleFailed.length, changed: changedCount };
}

/* Dừng máy ở mọi core (Docker/Proxmox). Quét cả dịch vụ đã suspended
   quá hạn để retry các lần dừng core thất bại trước đó, các dịch vụ bị
   suspend từ trước khi có đồng bộ core, và service game cũ chưa gắn
   Docker core (sync sẽ ghi sự kiện core cũ không còn được hỗ trợ).
   Rows stay 'suspended', so the async sweep bounds this retry set
   per run and rotates through it (offset); the sync wrapper queues
   the whole set. Dispatch is queued either way. */
function dispatchSuspendedCoreStops(cutoff: number, limit: number, offset: number): number {
  const db = database();
  const toStop = db.query<{ id: string }, [number, string, number, number]>(`
    SELECT s.id
    FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE s.status IN ('suspended', 'terminated', 'failed')
      AND s.container_deleted_at IS NULL
      AND (? >= 0)
      AND (s.panel_type = 'game'
        OR (s.docker_container_id IS NOT NULL AND s.infra_node_id IS NOT NULL)
        OR (s.proxmox_node IS NOT NULL AND s.proxmox_vmid IS NOT NULL))
      AND o.product_id <> ?
      AND o.product_name NOT LIKE 'DEMO %'
      ${sessionServiceExclusion('s')}
    ORDER BY s.expires_at, s.id LIMIT ? OFFSET ?
  `).all(cutoff, demoProductId, limit, offset);
  for (const svc of toStop) enqueueCorePowerSync(svc.id, 'suspend');
  return toStop.length;
}

export function suspendExpiredServices(now = Date.now(), graceHours = 24) {
  const cutoff = now - Math.max(0, Math.min(720, graceHours)) * 3_600_000;
  let suspended = 0;
  for (;;) {
    const chunk = suspendExpiredChunk(now, cutoff, BILLING_SWEEP_CHUNK);
    suspended += chunk.changed;
    if (chunk.selected < BILLING_SWEEP_CHUNK || chunk.changed === 0) break;
  }
  for (;;) {
    const chunk = failStaleProvisioningChunk(now, cutoff, BILLING_SWEEP_CHUNK);
    if (chunk.selected < BILLING_SWEEP_CHUNK || chunk.changed === 0) break;
  }
  for (;;) {
    const chunk = terminateStaleFailedChunk(now, BILLING_SWEEP_CHUNK);
    if (chunk.selected < BILLING_SWEEP_CHUNK || chunk.changed === 0) break;
  }
  dispatchSuspendedCoreStops(cutoff, -1, 0);
  return suspended;
}

/**
 * .micasnap download window (docs/micasnap.md): a monthly game/code
 * service suspended for non-payment keeps its data for `windowMs`
 * after expiry so the owner can export a portable snapshot; past the
 * deadline it is terminated through the same lifecycle as a manual
 * termination (order cancelled, unpaid invoices/payments cancelled,
 * IP + subdomain released, core stopped). Only expiry suspensions are
 * eligible — admin/abuse suspensions, pay-by-play, session-rental,
 * demo and still-paid/active services are never touched here.
 * Returns how many services were terminated.
 */
/** One bounded chunk; terminated rows leave the eligible set. */
function terminateExpiredDownloadWindowChunk(now: number, windowMs: number, limit: number): { selected: number; changed: number } {
  const db = database();
  const cutoff = now - Math.max(0, windowMs);
  // Bughunt40: exact expiry note only (an admin note mentioning
  // expiry is not the download window), and a suspension that only
  // landed after expiry+window (suspend grace longer than the
  // window) gets the window from that suspension instead of being
  // terminated in the same tick it was suspended.
  const rows = db.query<{ id: string; account_id: number; product_name: string; order_id: string }, [number, string, string, number, number, string, number]>(`
    SELECT s.id, s.account_id, s.product_name, s.order_id
    FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE s.status = 'suspended'
      AND s.panel_type IN ('game', 'code')
      AND s.expires_at <= ?
      AND COALESCE(s.status_note, '') = ?
      AND NOT EXISTS (
        SELECT 1 FROM service_events e
        WHERE e.service_id = s.id AND e.to_status = 'suspended'
          AND e.note LIKE '%' || ? 
          AND e.created_at > s.expires_at + ?
          AND e.created_at > ?)
      AND o.product_id <> ?
      AND o.product_name NOT LIKE 'DEMO %'
      ${payByPlayExclusion('s')}
      ${sessionServiceExclusion('s')}
    ORDER BY s.expires_at, s.id LIMIT ?
  `).all(cutoff, EXPIRY_SUSPENSION_NOTE, EXPIRY_SUSPENSION_NOTE,
    Math.max(0, windowMs), now - Math.max(0, windowMs), demoProductId, limit);
  if (!rows.length) return { selected: 0, changed: 0 };
  const windowDays = Math.max(1, Math.round(windowMs / 86_400_000));
  const terminated: typeof rows = [];
  const run = db.transaction(() => {
    for (const svc of rows) {
      /* CAS on status + expiry so a renewal landing mid-tick wins. */
      const changed = db.query(
        `UPDATE services SET status = 'terminated',
           status_note = 'Chấm dứt sau ${windowDays} ngày hết hạn (hết hạn tải bản chụp .micasnap)'
         WHERE id = ? AND status = 'suspended' AND expires_at <= ?`,
      ).run(svc.id, cutoff);
      if (!changed.changes) continue;
      db.query("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(svc.order_id);
      if (!enqueueTerminationCleanup(db, svc.id, now)) {
        syncServiceIpAssignment(db, svc.id, null);
      }
      db.query(`UPDATE payments SET status = 'rejected', reviewed_at = ?, reviewed_by = NULL
        WHERE status = 'pending' AND invoice_id IN (SELECT id FROM invoices WHERE order_id = ? AND status = 'unpaid')`)
        .run(now, svc.order_id);
      db.query("UPDATE invoices SET status = 'cancelled' WHERE order_id = ? AND status = 'unpaid'").run(svc.order_id);
      recordServiceEvent(db, svc.id, null, 'status', 'suspended', 'terminated',
        `${svc.product_name}: chấm dứt sau ${windowDays} ngày hết hạn, hết thời gian tải bản chụp .micasnap`, now);
      terminated.push(svc);
    }
  });
  run.immediate();
  for (const svc of terminated) {
    enqueueCorePowerSync(svc.id, 'suspend');
    try {
      releaseSubdomainForTerminatedService(svc.id);
    } catch (error) {
      log.warn('subdomain.release_on_window_terminate_failed', { serviceId: svc.id, err: error });
    }
    enqueueCustomerEmailBilingual(
      svc.account_id,
      `Dịch vụ ${svc.product_name} đã chấm dứt sau ${windowDays} ngày hết hạn`,
      `Service ${svc.product_name} terminated ${windowDays} days after expiry`,
      `Dịch vụ ${svc.product_name} đã hết hạn hơn ${windowDays} ngày và vừa được chấm dứt. Thời gian tải bản chụp .micasnap đã kết thúc; container và tệp trên node sẽ bị xóa ở lượt dọn định kỳ.`,
      `Service ${svc.product_name} expired more than ${windowDays} days ago and has now been terminated. The .micasnap download window has ended; the container and files on the node will be deleted on a scheduled cleanup run.`,
      `/customer/services/${svc.id}/`,
    );
  }
  return { selected: rows.length, changed: terminated.length };
}

export function terminateExpiredDownloadWindowServices(now = Date.now(), windowMs = 7 * 86_400_000): number {
  let terminated = 0;
  for (;;) {
    const chunk = terminateExpiredDownloadWindowChunk(now, windowMs, BILLING_SWEEP_CHUNK);
    terminated += chunk.changed;
    // Bughunt21: drain while full chunks keep making progress; a
    // few CAS losers in a chunk must not strand the rest of the
    // backlog until the next tick. changed===0 still breaks
    // reselection loops; the next tick retries the remainder.
    if (chunk.selected < BILLING_SWEEP_CHUNK || chunk.changed === 0) break;
  }
  if (terminated) void notifyWaitlistIfSlotFree().catch(() => {});
  return terminated;
}

/**
 * Resource cleanup sweep (bughunt59, generalized lifecycle đợt 23).
 * Two sources, one bounded pass on the billing tick:
 *  1. resource_cleanup_jobs (pending, due): every panel. VM jobs
 *     destroy via Proxmox, container jobs via agent/Docker. Success
 *     or 404 marks the job done and — in the same transaction —
 *     clears the terminated row's identity and releases IP/NAT.
 *     Failure backs off exponentially (15m doubling, capped 24h)
 *     with the identity still quarantined. If the identity now
 *     belongs to a different live service, the job is parked as
 *     'failed-manual' instead of deleting another customer's
 *     machine.
 *  2. Legacy terminated game/code rows predating the queue (no
 *     pending job): the original bughunt59 path, same backoff and
 *     container_delete_* bookkeeping on the service row.
 * Termination enqueues with MICAHOST_TERMINATE_CLEANUP_DELAY_HOURS
 * grace (default 0); web/DirectAdmin without VM/container identity
 * enqueues nothing (no delete API — residual).
 * Kill-switch: MICAHOST_TERMINATED_CONTAINER_DELETE=0 pauses the
 * whole sweep (investigation hold) without stopping termination.
 */
type TerminatedContainerDeleteFn = (node: InfraNode, containerId: string) => Promise<void>;
let terminatedContainerDeleteImpl: TerminatedContainerDeleteFn | null = null;
export function setTerminatedContainerDeleteForTests(fn: TerminatedContainerDeleteFn | null) {
  terminatedContainerDeleteImpl = fn;
}
type ResourceCleanupVmDeleteFn = (node: string, vmid: number) => Promise<void>;
let resourceCleanupVmDeleteImpl: ResourceCleanupVmDeleteFn | null = null;
export function setResourceCleanupVmDeleteForTests(fn: ResourceCleanupVmDeleteFn | null) {
  resourceCleanupVmDeleteImpl = fn;
}

export function terminatedContainerDeleteEnabled(): boolean {
  return process.env.MICAHOST_TERMINATED_CONTAINER_DELETE !== '0';
}

interface ResourceCleanupJobRow {
  id: string;
  service_id: string | null;
  kind: 'vm' | 'container';
  infra_node_id: string | null;
  proxmox_node: string | null;
  vmid: number | null;
  container_id: string | null;
  container_name: string | null;
  ip_address: string | null;
  attempts: number;
}

function cleanupBackoffMs(attempts: number): number {
  return Math.min(24 * 3_600_000, 15 * 60_000 * 2 ** Math.min(Math.max(attempts - 1, 0), 7));
}

function isAlreadyGoneError(error: unknown): boolean {
  const status = (error as { status?: unknown })?.status;
  if (status === 404) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /không tìm thấy tài nguyên|not found|no such container/i.test(message);
}

/** Identity re-owned by a live service must never be destroyed.
 *  The job's own service only blocks when it is live again
 *  (active/suspended/provisioning) with that identity — a failed or
 *  terminated own service is exactly the orphan being cleaned. */
function cleanupIdentityReowned(
  db: ReturnType<typeof database>, job: ResourceCleanupJobRow,
): string | null {
  if (job.kind === 'vm' && job.proxmox_node && job.vmid) {
    const owner = db.query<{ id: string; status: string }, [string, number]>(
      `SELECT id, status FROM services
        WHERE LOWER(proxmox_node) = LOWER(?) AND proxmox_vmid = ?
          AND status <> 'terminated' LIMIT 1`,
    ).get(job.proxmox_node, job.vmid);
    if (owner && (owner.id !== job.service_id
      || ['active', 'suspended', 'provisioning'].includes(owner.status))) {
      return `VM ${job.proxmox_node} · VMID ${job.vmid} đang thuộc dịch vụ ${owner.id} (${owner.status})`;
    }
    return null;
  }
  if (job.kind === 'container' && job.container_id) {
    const owner = db.query<{ id: string; status: string }, [string, string | null, string | null]>(
      `SELECT id, status FROM services
        WHERE docker_container_id = ? AND status <> 'terminated'
          AND (infra_node_id IS NULL OR ? IS NULL OR infra_node_id = ?)
        LIMIT 1`,
    ).get(job.container_id, job.infra_node_id, job.infra_node_id);
    if (owner && (owner.id !== job.service_id
      || ['active', 'suspended', 'provisioning'].includes(owner.status))) {
      return `Container ${job.container_id} đang thuộc dịch vụ ${owner.id} (${owner.status})`;
    }
    return null;
  }
  if (job.kind === 'container' && job.container_name && job.service_id) {
    // Deterministic-name jobs: a retry may have recreated the same
    // name for the now-live service; deleting by name would kill it.
    const own = db.query<{ status: string }, [string]>(
      'SELECT status FROM services WHERE id = ?',).get(job.service_id);
    if (own && ['active', 'suspended', 'provisioning'].includes(own.status)) {
      return `Container ${job.container_name} thuộc dịch vụ đang ${own.status}`;
    }
  }
  return null;
}

async function processResourceCleanupJobs(
  now: number, limit: number,
): Promise<{ attempted: number; deleted: number; failed: number }> {
  const db = database();
  const jobs = db.query<ResourceCleanupJobRow, [number, number]>(`
    SELECT id, service_id, kind, infra_node_id, proxmox_node, vmid,
           container_id, container_name, ip_address, attempts
    FROM resource_cleanup_jobs
    WHERE status = 'pending' AND (retry_after IS NULL OR retry_after <= ?)
    ORDER BY COALESCE(retry_after, 0), created_at, id
    LIMIT ?
  `).all(now, limit);
  let deleted = 0;
  let failed = 0;
  for (const job of jobs) {
    const reowned = cleanupIdentityReowned(db, job);
    if (reowned) {
      db.query(`UPDATE resource_cleanup_jobs
        SET status = 'failed-manual', last_error = ?, updated_at = ?
        WHERE id = ? AND status = 'pending'`)
        .run(`Không xóa: ${reowned}`.slice(0, 300), now, job.id);
      log.warn('resource_cleanup.failed_manual', { jobId: job.id, kind: job.kind, reason: reowned });
      if (job.service_id) {
        const svc = db.query<{ status: string; product_name: string }, [string]>(
          'SELECT status, product_name FROM services WHERE id = ?',).get(job.service_id);
        if (svc) recordServiceEvent(db, job.service_id, null, 'status', svc.status, svc.status,
          `${svc.product_name}: tác vụ dọn tài nguyên cần xử lý thủ công — ${reowned}`, now);
      }
      failed += 1;
      continue;
    }
    try {
      if (job.kind === 'vm') {
        if (!job.proxmox_node || !job.vmid) throw new Error('cleanup job thiếu node/VMID');
        const destroyFn = resourceCleanupVmDeleteImpl ?? destroyProxmoxVm;
        await destroyFn(job.proxmox_node, job.vmid);
      } else {
        const target = job.container_id ?? job.container_name;
        if (!target) throw new Error('cleanup job thiếu container id/name');
        if (!job.infra_node_id) throw new Error('cleanup job thiếu infra node');
        const node = getInfraNodeWithToken(job.infra_node_id);
        if (!node) throw new Error('infra node missing');
        const deleteFn = terminatedContainerDeleteImpl ?? deleteContainerCore;
        await deleteFn(node, target);
      }
    } catch (error) {
      if (!isAlreadyGoneError(error)) {
        failed += 1;
        const attempts = job.attempts + 1;
        const message = error instanceof Error ? error.message : String(error);
        db.query(`UPDATE resource_cleanup_jobs
          SET attempts = ?, retry_after = ?, last_error = ?, updated_at = ?
          WHERE id = ? AND status = 'pending'`)
          .run(attempts, now + cleanupBackoffMs(attempts), message.slice(0, 300), now, job.id);
        log.warn('resource_cleanup.failed', { jobId: job.id, kind: job.kind, attempts, err: error });
        continue;
      }
      // 404 / already gone: fall through to done.
    }
    // Destroy confirmed: mark done + clear identity + release
    // IP/NAT atomically. IP/NAT release waits until no other
    // pending job remains for the service.
    const run = db.transaction((): boolean => {
      const marked = db.query(`UPDATE resource_cleanup_jobs
        SET status = 'done', attempts = attempts + 1, last_error = NULL, updated_at = ?
        WHERE id = ? AND status = 'pending'`).run(now, job.id);
      if (!marked.changes) return false;
      if (!job.service_id) return true;
      const svc = db.query<{ status: string; product_name: string }, [string]>(
        'SELECT status, product_name FROM services WHERE id = ?',).get(job.service_id);
      if (!svc) return true;
      if (job.kind === 'vm') {
        db.query(`UPDATE services SET proxmox_node = NULL, proxmox_vmid = NULL
          WHERE id = ? AND LOWER(proxmox_node) = LOWER(?) AND proxmox_vmid = ?`)
          .run(job.service_id, job.proxmox_node ?? '', job.vmid ?? -1);
      } else if (job.container_id) {
        db.query(`UPDATE services SET docker_container_id = NULL,
            container_deleted_at = COALESCE(container_deleted_at, ?),
            container_delete_retry_after = NULL, container_delete_error = NULL
          WHERE id = ? AND docker_container_id = ?`)
          .run(now, job.service_id, job.container_id);
      } else {
        db.query(`UPDATE services SET
            container_deleted_at = COALESCE(container_deleted_at, ?),
            container_delete_retry_after = NULL, container_delete_error = NULL
          WHERE id = ? AND docker_container_id IS NULL`)
          .run(now, job.service_id);
      }
      const remaining = db.query<{ n: number }, [string]>(
        `SELECT COUNT(*) AS n FROM resource_cleanup_jobs
          WHERE service_id = ? AND status = 'pending'`).get(job.service_id)?.n ?? 0;
      if (!remaining && (svc.status === 'terminated' || svc.status === 'failed')) {
        db.query(`UPDATE services SET ip_address = NULL, infra_node_id = NULL,
            nat_public_host = NULL, nat_port_start = NULL, nat_port_end = NULL,
            published_host_port = NULL, ssh_port = NULL
          WHERE id = ?`).run(job.service_id);
        // Job is done, so the quarantine guard in ipam lets the
        // pool row back to 'available' now — and only now.
        syncServiceIpAssignment(db, job.service_id, null);
      }
      recordServiceEvent(db, job.service_id, null, 'status', svc.status, svc.status,
        job.kind === 'vm'
          ? `${svc.product_name}: đã xóa VM Proxmox ${job.proxmox_node} · VMID ${job.vmid} sau chấm dứt/thất bại`
          : `${svc.product_name}: đã xóa container và tệp trên node sau chấm dứt`,
        now);
      return true;
    });
    if (run.immediate()) deleted += 1;
  }
  return { attempted: jobs.length, deleted, failed };
}

export async function deleteTerminatedServiceContainers(
  now = Date.now(),
  limit = 10,
): Promise<{ attempted: number; deleted: number; failed: number; skipped: boolean }> {
  if (!terminatedContainerDeleteEnabled()) {
    return { attempted: 0, deleted: 0, failed: 0, skipped: true };
  }
  const db = database();
  const bounded = Math.max(1, Math.min(50, limit));
  const queue = await processResourceCleanupJobs(now, bounded);
  let attempted = queue.attempted;
  let deleted = queue.deleted;
  let failed = queue.failed;
  const remainingLimit = bounded - attempted;
  if (remainingLimit <= 0) {
    if (deleted || failed) log.info('terminated_container_delete.sweep', { attempted, deleted, failed });
    return { attempted, deleted, failed, skipped: false };
  }
  // Legacy bughunt59 rows: terminated game/code with a container
  // still recorded and no pending cleanup job covering it.
  const rows = db.query<{
    id: string; product_name: string; docker_container_id: string;
    infra_node_id: string; container_delete_attempts: number;
  }, [number, string, number]>(`
    SELECT s.id, s.product_name, s.docker_container_id, s.infra_node_id,
      s.container_delete_attempts
    FROM services s
    JOIN orders o ON o.id = s.order_id
    WHERE s.status = 'terminated'
      AND s.panel_type IN ('game', 'code')
      AND s.docker_container_id IS NOT NULL
      AND s.infra_node_id IS NOT NULL
      AND s.container_deleted_at IS NULL
      AND (s.container_delete_retry_after IS NULL OR s.container_delete_retry_after <= ?)
      AND NOT EXISTS (
        SELECT 1 FROM resource_cleanup_jobs c
        WHERE c.service_id = s.id AND c.status = 'pending' AND c.kind = 'container')
      AND o.product_id <> ?
      AND o.product_name NOT LIKE 'DEMO %'
    ORDER BY COALESCE(s.container_delete_retry_after, 0), s.expires_at, s.id
    LIMIT ?
  `).all(now, demoProductId, remainingLimit);
  attempted += rows.length;
  for (const svc of rows) {
    // Re-check right before the destructive call: a row that left
    // 'terminated' (or was re-pointed at another container) since
    // selection must not be deleted on stale data. Also never
    // delete a container a different live service now owns.
    const fresh = db.query<{ status: string; docker_container_id: string | null; container_deleted_at: number | null }, [string]>(
      'SELECT status, docker_container_id, container_deleted_at FROM services WHERE id = ?',
    ).get(svc.id);
    if (!fresh || fresh.status !== 'terminated'
      || fresh.docker_container_id !== svc.docker_container_id
      || fresh.container_deleted_at !== null) continue;
    // Round6: the container may have been re-attached to a live
    // service after this termination (mapping checks ignore
    // terminated rows) — deleting it would destroy that tenant.
    if (coreMappingOwnedByLiveService(db, svc.id, {
      docker_container_id: svc.docker_container_id,
      infra_node_id: svc.infra_node_id,
      proxmox_node: null, proxmox_vmid: null,
    })) {
      log.warn('terminated_container_delete.mapping_reused', { serviceId: svc.id });
      continue;
    }
    const node = getInfraNodeWithToken(svc.infra_node_id);
    try {
      if (!node) throw new Error('infra node missing');
      const deleteFn = terminatedContainerDeleteImpl ?? deleteContainerCore;
      await deleteFn(node, svc.docker_container_id);
    } catch (error) {
      if (!isAlreadyGoneError(error)) {
        failed += 1;
        const attempts = svc.container_delete_attempts + 1;
        const message = error instanceof Error ? error.message : String(error);
        db.query(`UPDATE services SET container_delete_attempts = ?,
            container_delete_retry_after = ?, container_delete_error = ?
          WHERE id = ? AND status = 'terminated' AND container_deleted_at IS NULL`)
          .run(attempts, now + cleanupBackoffMs(attempts), message.slice(0, 300), svc.id);
        recordServiceEvent(db, svc.id, null, 'status', 'terminated', 'terminated',
          `${svc.product_name}: xóa container/tệp trên node thất bại (lần ${attempts}), sẽ thử lại: ${message.slice(0, 160)}`, now);
        log.warn('terminated_container_delete.failed', { serviceId: svc.id, attempts, err: error });
        continue;
      }
    }
    const run = db.transaction((): boolean => {
      const stamped = db.query(`UPDATE services SET container_deleted_at = ?,
          container_delete_retry_after = NULL, container_delete_error = NULL,
          docker_container_id = NULL, infra_node_id = NULL, ip_address = NULL,
          nat_public_host = NULL, nat_port_start = NULL, nat_port_end = NULL,
          published_host_port = NULL
        WHERE id = ? AND status = 'terminated' AND docker_container_id = ?
          AND container_deleted_at IS NULL`)
        .run(now, svc.id, svc.docker_container_id);
      if (!stamped.changes) return false;
      syncServiceIpAssignment(db, svc.id, null);
      recordServiceEvent(db, svc.id, null, 'status', 'terminated', 'terminated',
        `${svc.product_name}: đã xóa container và tệp trên node sau chấm dứt`, now);
      return true;
    });
    if (run.immediate()) deleted += 1;
  }
  if (deleted || failed) log.info('terminated_container_delete.sweep', { attempted, deleted, failed });
  return { attempted, deleted, failed, skipped: false };
}

export function runAdminMaintenanceTasks(adminId: number) {
  const auto = getAutomationSettings();
  const issuedInvoices = issueRenewalInvoices(Date.now(), auto.renewalLeadDays);
  const cancelledInvoices = cancelStaleInvoices(Date.now(), auto.staleInvoiceCancelDays);
  /* Honor the configured suspend grace: the maintenance button must not
     surprise-suspend services still inside their grace window. */
  const suspendedServices = suspendExpiredServices(Date.now(), auto.suspendGraceHours);
  recordAdminAudit(
    adminId,
    'Chạy tác vụ vận hành định kỳ',
    'system',
    'billing-ops',
    `Tạo ${issuedInvoices} hóa đơn gia hạn, hủy ${cancelledInvoices} hóa đơn quá hạn, tạm ngưng ${suspendedServices} dịch vụ hết hạn`,
  );
  return { issuedInvoices, cancelledInvoices, suspendedServices };
}



export async function adminProxmoxPowerAction(
  serviceId: string,
  action: ProxmoxPowerAction,
  adminId: number,
) {
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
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
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');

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
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');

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
  // Guest-reported private/bridge addresses must not replace the
  // public service IP (and free it back to the pool).
  const isPrivateV4 = /^10\./.test(agentIp) || /^192\.168\./.test(agentIp)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(agentIp) || /^127\./.test(agentIp)
    || /^169\.254\./.test(agentIp);
  if (isPrivateV4 || agentIp === '::1' || /^fe80:/i.test(agentIp) || /^f[cd]/i.test(agentIp)) {
    throw new Error(`Guest Agent báo IP nội bộ ${agentIp}; không ghi đè IP public của dịch vụ.`);
  }

  const now = Date.now();
  const run = db.transaction(() => {
    const updated = db.query(
      "UPDATE services SET ip_address = ? WHERE id = ? AND status <> 'terminated' AND proxmox_node IS ? AND proxmox_vmid IS ?",
    ).run(agentIp, serviceId, svc.proxmox_node, svc.proxmox_vmid);
    if (!updated.changes) throw new Error('Dịch vụ vừa thay đổi trong lúc đồng bộ IP.');
    assertServiceMappingFree(db, serviceId, { ipAddress: agentIp });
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
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const selectedOs = input.selectedOs.trim();
  if (!VPS_OS_OPTIONS.includes(selectedOs as (typeof VPS_OS_OPTIONS)[number])) {
    throw new Error('Hệ điều hành không thuộc danh sách hỗ trợ.');
  }
  const normalizedSshKey = input.sshPublicKey?.trim() ? normalizeSshPublicKey(input.sshPublicKey) : undefined;
  if (input.sshPublicKey?.trim() && !normalizedSshKey) {
    throw new Error('SSH public key không hợp lệ.');
  }
  const tplVmid = input.templateVmid === undefined || input.templateVmid === null
    ? undefined
    : Math.trunc(Number(input.templateVmid));
  if (tplVmid !== undefined && (!Number.isSafeInteger(tplVmid) || tplVmid < 100)) {
    throw new Error('Template VMID không hợp lệ.');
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
    proxmox_vmid: number | null;
    ssh_public_key: string | null;
    product_id: string;
  }, [string]>(`
    SELECT s.id, s.order_id, s.account_id, s.product_name, s.kind, s.status, s.location,
           s.cpu, s.ram, s.disk, s.hostname, s.ip_address, s.ssh_username, s.proxmox_node,
           s.proxmox_vmid, o.ssh_public_key, o.product_id
    FROM services s JOIN orders o ON o.id = s.order_id
    WHERE s.id = ?
  `).get(serviceId);
  if (!svc || svc.kind !== 'vps' || svc.status === 'terminated' || isLegacyDemoProduct(svc.product_id, svc.product_name)) {
    throw new Error('Dịch vụ không thể cài lại hệ điều hành.');
  }

  /* Validate the rebuild target and queue the clone BEFORE recording the
     new OS, so a validation/queue failure changes nothing. The queue
     itself is transactional: the old VM is kept until the new VM is up
     and restored on failure (see ProxmoxRebuildContext). */
  let taskId: string | undefined;
  if (tplVmid !== undefined) {
    if (!svc.proxmox_node) throw new Error('Cần gắn Proxmox Node cho VPS trước khi clone lại từ Template.');
    if (!proxmoxConfigured(svc.proxmox_node)) {
      throw new Error(`Chưa cấu hình kết nối Proxmox API cho node ${svc.proxmox_node}.`);
    }
    const nextVmid = await getNextProxmoxVmid(svc.proxmox_node);
    if (!nextVmid) throw new Error('Không lấy được VMID trống tiếp theo từ Proxmox.');
    if (nextVmid === svc.proxmox_vmid || nextVmid === tplVmid) {
      throw new Error('VMID trống tiếp theo trùng với VM hiện tại hoặc template.');
    }

    const ipRow = svc.ip_address
      ? db.query<{ cidr_prefix: number; gateway: string; bridge: string }, [string]>(
          'SELECT cidr_prefix, gateway, bridge FROM ip_pool WHERE ip_address = ?'
        ).get(svc.ip_address)
      : null;

    const specs = parseServiceSpecNumbers(svc.cpu, svc.ram, svc.disk);
    const hostname = svc.hostname || serviceHostname('vps', serviceId, 'micahost.vn');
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
      taskId ? 'provisioning' : svc.status,
      taskId
        ? `Cài lại hệ điều hành: ${selectedOs} (đã gửi task rebuild ${taskId})`
        : `Đã lưu OS ưu tiên ${selectedOs} (chưa cài lại; cần Template VMID để rebuild)`,
      now,
    );
  });
  updateTx.immediate();

  recordAdminAudit(
    adminId,
    taskId ? 'Cài lại OS / Rebuild VPS' : 'Lưu OS ưu tiên VPS',
    'service',
    serviceId,
    `${svc.product_name} -> ${selectedOs}${tplVmid ? ` (Template ${tplVmid})` : ''}`,
  );

  return { selectedOs, taskId, reinstalled: Boolean(taskId) };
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
    // Never convert a price with another currency's exchange rate.
    if (ovhPlan.currency !== settings.sourceCurrency) continue;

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
      updated: changed && !dryRun && settings.enabled && catalogResult.source === 'live',
    });

    // Disabled source / cache / curated fallback must not rewrite
    // retail prices (stale or hardcoded prices can sell below
    // cost); dry-run still reports the would-be changes.
    const canApply = settings.enabled && catalogResult.source === 'live';
    if (!dryRun && changed && canApply) {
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
      AND COALESCE(i.invoice_type, 'service') <> 'topup' AND o.product_id <> '${walletTopupProductId}'
      AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id = i.id
        AND p.method = 'admin_direct' AND p.status = 'confirmed')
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
    try {
      const raw = JSON.parse(row.value) as unknown;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as Partial<AutomationSettings>;
      }
    } catch {}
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
  db.query('UPDATE server_schedules SET enabled = ?, enabled_at = CASE WHEN ? = 1 THEN ? ELSE enabled_at END WHERE id = ?').run(nextEnabled, nextEnabled, Date.now(), scheduleId);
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

export * from './shop/abuse';


export * from './shop/domains';
export * from './shop/domain-guide';
export * from './shop/subdomain';
export * from './shop/dns-provider';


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

// Feature freeze (bughunt13): custom sliders are flag-off by default in
// production; admin enables per kind in settings when ready.
const defaultCustomPlanPricing: CustomPlanPricingConfig = {
  hosting: {
    enabled: false,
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
    enabled: false,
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
    enabled: false,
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
  database().run(`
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
  // Round7: NaN input propagated to a NaN monthly price.
  const safeValue = Number.isFinite(value) ? value : min;
  const clamped = Math.min(max, Math.max(min, Math.trunc(safeValue)));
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

const CUSTOM_WEB_RUNTIME_IMAGES: Record<string, string> = {
  'Node.js 22 LTS': 'node:22-alpine',
  'Node.js 20 LTS': 'node:20-alpine',
  'Python 3.12': 'python:3.12-alpine',
  'Bun 1.x': 'oven/bun:1',
  'Go 1.23': 'golang:1.23-alpine',
};

/**
 * Provision config for a generated custom product. Custom checkout used
 * to create the catalog product with no provision config, so game orders
 * were always rejected by isCatalogProductOrderable and web/VPS orders
 * stuck pending. Resolution order: admin-configured config on the custom
 * product itself, then inherit from an existing enabled plan of the same
 * panel type (the image/template the admin already configured), then
 * env defaults, then a runtime image for web. Returns null when nothing
 * can provision this kind yet.
 */
/** External review: a custom monthly plan must not inherit the
 *  template plan's billing model (pay_by_play would never invoice or
 *  suspend), session pricing, code-tier fields, env secrets, node pin
 *  or OVH pricing. Image/egg/startup/port/template stay. */
function sanitizeCustomProvisionConfig(cfg: ProductProvisionConfig): ProductProvisionConfig {
  const {
    ovhPlanCode, ovhSourcePrice, ovhCurrency, ovhMarkupOverride, ovhAutoSync, ovhLastSyncAt,
    billingType, diskFeeMonthlyVnd, hourlyPriceVnd, meteringMinutes,
    session3hPriceVnd, sessionExtendHourlyVnd, codeEggId, codeTier,
    env, environmentJson, infraNodeId, infraNode, ...rest
  } = cfg;
  void ovhPlanCode; void ovhSourcePrice; void ovhCurrency; void ovhMarkupOverride;
  void ovhAutoSync; void ovhLastSyncAt; void billingType; void diskFeeMonthlyVnd;
  void hourlyPriceVnd; void meteringMinutes; void session3hPriceVnd;
  void sessionExtendHourlyVnd; void codeEggId; void codeTier; void env;
  void environmentJson; void infraNodeId; void infraNode;
  return rest;
}

function resolveCustomProvisionConfig(
  kind: CustomPlanKind,
  panelType: 'web' | 'game' | 'vps',
  productId: string,
  selectedOsInput: string,
): ProductProvisionConfig | null {
  const db = database();
  const own = db.query<{ provision_config: string | null }, [string]>(
    'SELECT provision_config FROM catalog_products WHERE id = ?',
  ).get(productId);
  if (own?.provision_config) {
    try {
      const parsed = sanitizeProvisionConfig(JSON.parse(own.provision_config));
      if (parsed && (panelType === 'vps'
        ? Boolean(parsed.templateVmid || parsed.dockerImage || parsed.image)
        : Boolean(parsed.dockerImage || parsed.image))) {
        return sanitizeCustomProvisionConfig(parsed);
      }
    } catch { /* fall through to template inheritance */ }
  }

  const templates = db.query<CatalogRow, [string]>(
    `SELECT * FROM catalog_products
     WHERE panel_type = ? AND is_template = 0 AND enabled = 1
       AND id NOT LIKE 'custom-%' AND provision_config IS NOT NULL
     ORDER BY monthly_price ASC, name ASC`,
  ).all(panelType);
  for (const row of templates) {
    const cfg = product(row).provision_config;
    if (!cfg) continue;
    if (panelType === 'vps') {
      if (cfg.templateVmid || cfg.dockerImage || cfg.image) {
        return sanitizeCustomProvisionConfig(cfg);
      }
    } else if (cfg.dockerImage || cfg.image) {
      // Bughunt24: never inherit a licensing-held game's egg/image into
      // a custom game plan (cheapest enabled template may be legacy).
      if (panelType === 'game' && !gspPolicyForEggId(cfg.eggId).sellable) continue;
      return sanitizeCustomProvisionConfig(cfg);
    }
  }

  const envImage = (kind === 'game'
    ? process.env.MICAHOST_CUSTOM_GAME_IMAGE
    : kind === 'hosting'
      ? process.env.MICAHOST_CUSTOM_WEB_IMAGE
      : process.env.MICAHOST_CUSTOM_VPS_IMAGE)?.trim();
  if (envImage) {
    return {
      dockerImage: envImage,
      ...(kind === 'game' && process.env.MICAHOST_CUSTOM_GAME_STARTUP?.trim()
        ? { startup: process.env.MICAHOST_CUSTOM_GAME_STARTUP.trim() }
        : {}),
      ...(kind === 'game' ? { port: 25565 } : kind === 'hosting' ? { port: 80 } : {}),
    };
  }
  if (kind === 'vps') {
    const templateVmid = Math.trunc(Number(process.env.MICAHOST_CUSTOM_VPS_TEMPLATE_VMID));
    if (Number.isSafeInteger(templateVmid) && templateVmid >= 100) {
      return {
        templateVmid,
        ...(process.env.MICAHOST_CUSTOM_VPS_PVE_NODE?.trim()
          ? { pveNode: process.env.MICAHOST_CUSTOM_VPS_PVE_NODE.trim() }
          : {}),
      };
    }
    return null;
  }
  if (kind === 'hosting') {
    const runtime = selectedOsInput.trim();
    return { dockerImage: CUSTOM_WEB_RUNTIME_IMAGES[runtime] ?? 'node:22-alpine', port: 80 };
  }
  return null;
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

  /* Validate everything createOrder would reject BEFORE mutating the
     catalog, so a failed custom checkout leaves no catalog artifact. */
  if (![1, 3, 6, 12].includes(months) || !listLocations().includes(location)) {
    throw new Error('invalid order');
  }
  if (!isCheckoutAvailable() && !allowWalletCheckout) throw new Error('checkout unavailable');
  const provisionConfig = resolveCustomProvisionConfig(kind, panelType, productId, selectedOsInput);
  if (kind === 'game' && !provisionConfig) {
    // No image/template configured anywhere: block the sale with a clear
    // error instead of taking payment for a server that cannot provision.
    throw new Error('game provisioning unavailable');
  }

  const db = database();
  const priorProduct = db.query<CatalogRow & { updated_at: number }, [string]>(
    'SELECT * FROM catalog_products WHERE id = ?',
  ).get(productId) ?? null;

  saveCatalogProduct({
    id: productId,
    kind: kind === 'vps' ? 'vps' : 'hosting',
    panelType,
    // Bughunt52: custom plans are auto-generated; no drive type is
    // verified for them, so the name/disk state capacity only.
    name: `Custom ${kindLabel} (${cpu} vCPU · ${ram} GB RAM · ${disk} GB)`,
    cpu: `${cpu} vCPU`,
    ram: `${ram} GB`,
    disk: `${disk} GB`,
    useCase: 'Cấu hình tự chọn',
    price: monthlyPrice,
    setupFee: 0, // hunt57: custom summary shows no setup fee; never inherit a stale one
    enabled: true,
    selectedLocations: listLocations(),
    // VPS without a template stays orderable for manual pool fulfilment;
    // undefined preserves any admin-set config on the custom product.
    provisionConfig: provisionConfig ?? undefined,
    systemGenerated: true,
  });

  try {
    return createOrder(accountId, productId, location, months, idempotencyKey, sshPublicKeyInput, couponCodeInput, selectedOsInput, allowWalletCheckout, true);
  } catch (error) {
    /* Roll the catalog back: a failed order must not create/overwrite a
       product (unless an order already references it). */
    try {
      const referenced = db.query<{ n: number }, [string]>(
        'SELECT COUNT(*) AS n FROM orders WHERE product_id = ?',
      ).get(productId)?.n ?? 0;
      if (referenced === 0) {
        if (!priorProduct) {
          db.query('DELETE FROM catalog_products WHERE id = ?').run(productId);
        } else {
          db.query(`UPDATE catalog_products SET kind = ?, panel_type = ?, name = ?, cpu = ?, ram = ?, disk = ?,
              use_case = ?, monthly_price = ?, locations = ?, ptero_databases = ?, ptero_allocations = ?,
              ptero_backups = ?, enabled = ?, is_template = ?, provision_config = ?, location_stock = ?,
              setup_fee = ?, is_preorder = ?, preorder_days = ?, updated_at = ?
            WHERE id = ?`)
            .run(
              priorProduct.kind, priorProduct.panel_type, priorProduct.name, priorProduct.cpu,
              priorProduct.ram, priorProduct.disk, priorProduct.use_case, priorProduct.monthly_price,
              priorProduct.locations, priorProduct.ptero_databases, priorProduct.ptero_allocations,
              priorProduct.ptero_backups, priorProduct.enabled, priorProduct.is_template,
              priorProduct.provision_config ?? null, priorProduct.location_stock ?? null,
              priorProduct.setup_fee ?? 0, priorProduct.is_preorder ?? 0,
              priorProduct.preorder_days ?? 7, priorProduct.updated_at, productId,
            );
        }
      }
    } catch { /* rollback is best-effort; surface the original error */ }
    throw error;
  }
}

