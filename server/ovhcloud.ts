import { createHash } from 'node:crypto';
import { database } from './accounts';
import { decryptSettingSecrets, encryptSettingSecrets } from './secret-box';

export const OVH_ENDPOINTS = {
  'ovh-eu': 'https://eu.api.ovh.com/1.0',
  'ovh-ca': 'https://ca.api.ovh.com/1.0',
  'ovh-us': 'https://api.us.ovhcloud.com/1.0',
} as const;

export type OvhEndpointKey = keyof typeof OVH_ENDPOINTS;

export const OVH_SUBSIDIARIES = ['SG', 'ASIA', 'US', 'WE', 'FR', 'DE', 'GB', 'CA', 'AU'] as const;
export type OvhSubsidiary = (typeof OVH_SUBSIDIARIES)[number];

export type OvhSourceCurrency = 'USD' | 'EUR' | 'SGD';

export interface OvhCatalogPlan {
  planCode: string;
  modelName: string;
  family: 'vps-2025' | 'vps-starter' | 'vps-elite';
  cpu: string;
  ram: string;
  disk: string;
  bandwidth: string;
  useCase: string;
  sourcePrice: number;
  currency: OvhSourceCurrency;
  datacenters: string[];
}

export interface OvhCloudSettings {
  enabled: boolean;
  endpoint: OvhEndpointKey;
  subsidiary: OvhSubsidiary;
  appKey: string;
  appSecret: string;
  consumerKey: string;
  sourceCurrency: OvhSourceCurrency;
  exchangeRateVnd: number;
  markupPercent: number;
  fixedFeeVnd: number;
  roundStepVnd: number;
  autoPublishImported: boolean;
  lastSyncAt: number | null;
  lastSyncSummary: string;
}

export interface OvhConnectionResult {
  ok: boolean;
  publicCatalogOk: boolean;
  authenticatedOk: boolean;
  message: string;
  subsidiary: OvhSubsidiary;
  endpoint: OvhEndpointKey;
  planCount: number;
  accountNichandle?: string;
  checkedAt: string;
}

interface CuratedOvhPlanSpec {
  planCode: string;
  modelName: string;
  family: 'vps-2025' | 'vps-starter' | 'vps-elite';
  cpu: string;
  ram: string;
  disk: string;
  bandwidth: string;
  useCase: string;
  prices: Record<OvhSourceCurrency, number>;
  datacenters: string[];
}

/* Giá chuẩn tham chiếu OVHcloud VPS 2025/2026 theo từng tiền tệ gốc khi API public offline hoặc bị giới hạn mạng */
const CURATED_OVH_SPECS: CuratedOvhPlanSpec[] = [
  {
    planCode: 'vps-starter-1-2-20',
    modelName: 'OVH Starter',
    family: 'vps-starter',
    cpu: '1 vCPU',
    ram: '2 GB',
    disk: '20 GB NVMe',
    bandwidth: '100 Mbps',
    useCase: 'VPS tiết kiệm chạy bot, web nhỏ hoặc proxy cá nhân',
    prices: { USD: 4.2, EUR: 3.8, SGD: 5.8 },
    datacenters: ['SBG', 'GRA', 'BHS', 'SGP', 'SYD'],
  },
  {
    planCode: 'vps-2025-model1',
    modelName: 'OVH VPS-1',
    family: 'vps-2025',
    cpu: '4 vCPU',
    ram: '8 GB',
    disk: '75 GB NVMe',
    bandwidth: '400 Mbps',
    useCase: 'VPS thế hệ mới tối ưu web, Docker và API production',
    prices: { USD: 5.5, EUR: 4.99, SGD: 7.5 },
    datacenters: ['SGP', 'SBG', 'GRA', 'DE', 'BHS'],
  },
  {
    planCode: 'vps-2025-model2',
    modelName: 'OVH VPS-2',
    family: 'vps-2025',
    cpu: '6 vCPU',
    ram: '12 GB',
    disk: '100 GB NVMe',
    bandwidth: '1 Gbps',
    useCase: 'Phù hợp cụm microservice, WooCommerce và Node/Bun app',
    prices: { USD: 9.9, EUR: 8.99, SGD: 13.5 },
    datacenters: ['SGP', 'SBG', 'GRA', 'DE', 'BHS'],
  },
  {
    planCode: 'vps-2025-model3',
    modelName: 'OVH VPS-3',
    family: 'vps-2025',
    cpu: '8 vCPU',
    ram: '24 GB',
    disk: '200 GB NVMe',
    bandwidth: '1.5 Gbps',
    useCase: 'Chịu tải database, SaaS vừa và cụm container đa dịch vụ',
    prices: { USD: 18.9, EUR: 17.49, SGD: 25.5 },
    datacenters: ['SGP', 'SBG', 'GRA', 'DE', 'BHS'],
  },
  {
    planCode: 'vps-2025-model4',
    modelName: 'OVH VPS-4',
    family: 'vps-2025',
    cpu: '12 vCPU',
    ram: '48 GB',
    disk: '300 GB NVMe',
    bandwidth: '2 Gbps',
    useCase: 'Tác vụ phân tích, game backend và hệ thống ERP nội bộ',
    prices: { USD: 34.9, EUR: 32.49, SGD: 47.0 },
    datacenters: ['SGP', 'SBG', 'GRA', 'DE', 'BHS'],
  },
  {
    planCode: 'vps-2025-model5',
    modelName: 'OVH VPS-5',
    family: 'vps-2025',
    cpu: '16 vCPU',
    ram: '64 GB',
    disk: '350 GB NVMe',
    bandwidth: '2.5 Gbps',
    useCase: 'Cluster hiệu năng cao, CI/CD runner và tải AI nhẹ',
    prices: { USD: 49.9, EUR: 45.99, SGD: 67.0 },
    datacenters: ['SGP', 'SBG', 'GRA', 'DE', 'BHS'],
  },
  {
    planCode: 'vps-2025-model6',
    modelName: 'OVH VPS-6',
    family: 'vps-2025',
    cpu: '24 vCPU',
    ram: '96 GB',
    disk: '400 GB NVMe',
    bandwidth: '3 Gbps',
    useCase: 'Cụm hạ tầng doanh nghiệp lớn đòi hỏi RAM và băng thông cao',
    prices: { USD: 74.9, EUR: 69.99, SGD: 101.0 },
    datacenters: ['SGP', 'SBG', 'GRA', 'DE', 'BHS'],
  },
  {
    planCode: 'vps-elite-8-32-640',
    modelName: 'OVH VPS Elite',
    family: 'vps-elite',
    cpu: '8 vCPU',
    ram: '32 GB',
    disk: '640 GB NVMe',
    bandwidth: '2 Gbps',
    useCase: 'Dung lượng NVMe siêu lớn cho database, lưu trữ & backup node',
    prices: { USD: 39.9, EUR: 36.99, SGD: 54.0 },
    datacenters: ['SBG', 'GRA', 'BHS', 'SGP', 'UK'],
  },
];

const DEFAULT_CURRENCY_RATES: Record<OvhSourceCurrency, number> = {
  USD: 25500,
  EUR: 27800,
  SGD: 19000,
};

const OVH_SETTINGS_KEY = 'ovhcloud_settings';
const OVH_CACHE_KEY = 'ovhcloud_catalog_cache';

export const DEFAULT_OVH_SETTINGS: OvhCloudSettings = {
  enabled: false,
  endpoint: 'ovh-eu',
  subsidiary: 'SG',
  appKey: '',
  appSecret: '',
  consumerKey: '',
  sourceCurrency: 'USD',
  exchangeRateVnd: DEFAULT_CURRENCY_RATES.USD,
  markupPercent: 25,
  fixedFeeVnd: 15000,
  roundStepVnd: 5000,
  autoPublishImported: false,
  lastSyncAt: null,
  lastSyncSummary: '',
};

export function maskOvhSecret(value: string): string {
  // Web-surface bughunt: fixed mask like every other secret in the
  // admin — head/tail reveal shrinks brute-force space and lets
  // staff match the secret against leaks elsewhere.
  return value.trim() ? '••••••••' : '';
}

// M11: OVH app/consumer secrets mã hoá at-rest trong shop_settings.
const OVH_SECRET_FIELDS = ['appSecret', 'consumerKey'];

function readJsonSetting<T>(key: string): T | null {
  const row = database().query<{ value: string }, [string]>('SELECT value FROM shop_settings WHERE key = ?').get(key);
  if (!row?.value) return null;
  try {
    const parsed = JSON.parse(row.value) as T;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('settings row is not a JSON object');
    }
    if (key === OVH_SETTINGS_KEY) {
      return decryptSettingSecrets(key, parsed as Record<string, unknown>, OVH_SECRET_FIELDS).value as T;
    }
    return parsed;
  } catch {
    /* Round11: present-but-corrupt != not configured. Null here made
       getOvhCloudSettings resurrect env credentials (and a later
       keep-secret save would persist them into the DB). The sentinel
       disables OVH and clears credentials until an admin re-saves. */
    return {
      enabled: false, appKey: null, appSecret: null, consumerKey: null,
      __micahostCorruptSetting: true,
    } as T;
  }
}

function writeJsonSetting(key: string, value: unknown): void {
  const stored = key === OVH_SETTINGS_KEY && value && typeof value === 'object'
    ? encryptSettingSecrets(key, value as Record<string, unknown>, OVH_SECRET_FIELDS)
    : value;
  database()
    .query('INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(key, JSON.stringify(stored), Date.now());
}

export function getOvhCloudSettings(): OvhCloudSettings {
  const stored = readJsonSetting<Partial<OvhCloudSettings>>(OVH_SETTINGS_KEY);
  const endpoint: OvhEndpointKey = stored?.endpoint && Object.hasOwn(OVH_ENDPOINTS, stored.endpoint) ? stored.endpoint : DEFAULT_OVH_SETTINGS.endpoint;
  const subsidiary: OvhSubsidiary = stored?.subsidiary && OVH_SUBSIDIARIES.includes(stored.subsidiary) ? stored.subsidiary : DEFAULT_OVH_SETTINGS.subsidiary;
  const sourceCurrency: OvhSourceCurrency = stored?.sourceCurrency && Object.hasOwn(DEFAULT_CURRENCY_RATES, stored.sourceCurrency) ? stored.sourceCurrency : DEFAULT_OVH_SETTINGS.sourceCurrency;
  const exchangeRate = Number(stored?.exchangeRateVnd);
  const markup = Number(stored?.markupPercent);
  const fixedFee = Number(stored?.fixedFeeVnd);
  const roundStep = Number(stored?.roundStepVnd);

  return {
    enabled: stored?.enabled !== undefined ? Boolean(stored.enabled) : DEFAULT_OVH_SETTINGS.enabled,
    endpoint,
    subsidiary,
    appKey: stored?.appKey === null ? '' : (stored?.appKey ?? process.env.OVH_APP_KEY ?? '').trim(),
    appSecret: stored?.appSecret === null ? '' : (stored?.appSecret ?? process.env.OVH_APP_SECRET ?? '').trim(),
    consumerKey: stored?.consumerKey === null ? '' : (stored?.consumerKey ?? process.env.OVH_CONSUMER_KEY ?? '').trim(),
    sourceCurrency,
    exchangeRateVnd: Number.isFinite(exchangeRate) && exchangeRate >= 100 ? exchangeRate : DEFAULT_CURRENCY_RATES[sourceCurrency],
    markupPercent: Number.isFinite(markup) && markup >= -50 && markup <= 500 ? markup : DEFAULT_OVH_SETTINGS.markupPercent,
    fixedFeeVnd: Number.isFinite(fixedFee) && fixedFee >= 0 && fixedFee <= 50_000_000 ? Math.trunc(fixedFee) : DEFAULT_OVH_SETTINGS.fixedFeeVnd,
    roundStepVnd: [1000, 5000, 10000].includes(roundStep) ? roundStep : DEFAULT_OVH_SETTINGS.roundStepVnd,
    autoPublishImported: Boolean(stored?.autoPublishImported),
    lastSyncAt: typeof stored?.lastSyncAt === 'number' && Number.isFinite(stored.lastSyncAt) ? stored.lastSyncAt : null,
    lastSyncSummary: typeof stored?.lastSyncSummary === 'string' ? stored.lastSyncSummary : '',
  };
}

export function saveOvhCloudSettings(partial: Partial<OvhCloudSettings>): OvhCloudSettings {
  const current = getOvhCloudSettings();
  const pickSecret = (nextVal: string | undefined, prevVal: string) => {
    if (nextVal === undefined) return prevVal;
    const clean = nextVal.trim();
    if (!clean) return '';
    return clean.includes('••••') ? prevVal : clean;
  };

  const nextEndpoint: OvhEndpointKey = partial.endpoint && Object.hasOwn(OVH_ENDPOINTS, partial.endpoint) ? partial.endpoint : current.endpoint;
  const nextSub: OvhSubsidiary = partial.subsidiary && OVH_SUBSIDIARIES.includes(partial.subsidiary) ? partial.subsidiary : current.subsidiary;
  const nextCurrency: OvhSourceCurrency = partial.sourceCurrency && Object.hasOwn(DEFAULT_CURRENCY_RATES, partial.sourceCurrency) ? partial.sourceCurrency : current.sourceCurrency;
  const rateInput = partial.exchangeRateVnd !== undefined ? Number(partial.exchangeRateVnd) : current.exchangeRateVnd;
  if (!Number.isFinite(rateInput) || rateInput < 1000 || rateInput > 1_000_000) {
    throw new Error('Tỷ giá VND phải trong khoảng 1.000 đến 1.000.000.');
  }

  const markupInput = partial.markupPercent !== undefined ? Number(partial.markupPercent) : current.markupPercent;
  if (!Number.isFinite(markupInput) || markupInput < -20 || markupInput > 500) {
    throw new Error('Biên lợi nhuận (Markup %) phải từ -20% đến 500%.');
  }

  const feeInput = partial.fixedFeeVnd !== undefined ? Math.trunc(Number(partial.fixedFeeVnd)) : current.fixedFeeVnd;
  if (!Number.isFinite(feeInput) || feeInput < 0 || feeInput > 10_000_000) {
    throw new Error('Phụ phí cố định phải từ 0 đến 10.000.000 ₫.');
  }

  const stepInput = partial.roundStepVnd !== undefined ? Number(partial.roundStepVnd) : current.roundStepVnd;
  const nextStep = [1000, 5000, 10000].includes(stepInput) ? stepInput : current.roundStepVnd;

  const next: OvhCloudSettings = {
    enabled: partial.enabled !== undefined ? Boolean(partial.enabled) : current.enabled,
    endpoint: nextEndpoint,
    subsidiary: nextSub,
    appKey: pickSecret(partial.appKey, current.appKey).slice(0, 128),
    appSecret: pickSecret(partial.appSecret, current.appSecret),
    consumerKey: pickSecret(partial.consumerKey, current.consumerKey),
    sourceCurrency: nextCurrency,
    exchangeRateVnd: Math.round(rateInput * 100) / 100,
    markupPercent: Math.round(markupInput * 10) / 10,
    fixedFeeVnd: feeInput,
    roundStepVnd: nextStep,
    autoPublishImported: partial.autoPublishImported !== undefined ? Boolean(partial.autoPublishImported) : current.autoPublishImported,
    lastSyncAt: partial.lastSyncAt !== undefined ? partial.lastSyncAt : current.lastSyncAt,
    lastSyncSummary: partial.lastSyncSummary !== undefined ? partial.lastSyncSummary.slice(0, 240) : current.lastSyncSummary,
  };

  writeJsonSetting(OVH_SETTINGS_KEY, next);
  return next;
}

export function buildCuratedOvhCatalog(currency: OvhSourceCurrency): OvhCatalogPlan[] {
  return CURATED_OVH_VPS_CATALOG_MAP(currency);
}

function CURATED_OVH_VPS_CATALOG_MAP(currency: OvhSourceCurrency): OvhCatalogPlan[] {
  return CURATED_OVH_SPECS.map((spec) => ({
    planCode: spec.planCode,
    modelName: spec.modelName,
    family: spec.family,
    cpu: spec.cpu,
    ram: spec.ram,
    disk: spec.disk,
    bandwidth: spec.bandwidth,
    useCase: spec.useCase,
    sourcePrice: spec.prices[currency],
    currency,
    datacenters: spec.datacenters,
  }));
}

export const CURATED_OVH_VPS_CATALOG: OvhCatalogPlan[] = CURATED_OVH_VPS_CATALOG_MAP('USD');

export function findCuratedOvhPlan(planCode: string, currency: OvhSourceCurrency = 'USD'): OvhCatalogPlan | null {
  const normalized = planCode.trim();
  return CURATED_OVH_VPS_CATALOG_MAP(currency).find((item) => item.planCode === normalized) ?? null;
}

export function calculateOvhRetailPriceVnd(
  sourcePrice: number,
  settings: OvhCloudSettings,
  overrideMarkupPercent?: number | null,
): {
  baseCostVnd: number;
  retailVnd: number;
  profitVnd: number;
  marginPercent: number;
} {
  const safeSource = Number.isFinite(sourcePrice) && sourcePrice > 0 ? sourcePrice : 0;
  const baseCostVnd = Math.round(safeSource * settings.exchangeRateVnd);
  const effectiveMarkup =
    overrideMarkupPercent !== undefined && overrideMarkupPercent !== null && Number.isFinite(overrideMarkupPercent)
      ? overrideMarkupPercent
      : settings.markupPercent;
  const rawRetail = baseCostVnd * (1 + effectiveMarkup / 100) + settings.fixedFeeVnd;
  const step = [1000, 5000, 10000].includes(settings.roundStepVnd) ? settings.roundStepVnd : 1000;
  const retailVnd = Math.min(100_000_000, Math.max(step, Math.ceil(rawRetail / step) * step));
  const profitVnd = retailVnd - baseCostVnd;
  const marginPercent = retailVnd > 0 ? Math.round((profitVnd / retailVnd) * 1000) / 10 : 0;
  return { baseCostVnd, retailVnd, profitVnd, marginPercent };
}

/* Ký request theo chuẩn OVHcloud API v1: "$1$" + SHA1(AS + "+" + CK + "+" + METHOD + "+" + URL + "+" + BODY + "+" + TIMESTAMP) */
export function signOvhRequest(
  appSecret: string,
  consumerKey: string,
  method: string,
  fullUrl: string,
  body: string,
  timestamp: number,
): string {
  const raw = [appSecret, consumerKey, method.toUpperCase(), fullUrl, body, String(timestamp)].join('+');
  return '$1$' + createHash('sha1').update(raw).digest('hex');
}

/* Round-3: signed OVH requests must never follow redirects — fetch
   strips Authorization cross-origin but NOT the custom X-Ovh-*
   credential headers, so a 30x would hand the consumer key +
   signature to the redirect target. Bodies are capped too: res.json()
   on a hostile/broken upstream buffered unbounded bytes. */
export async function readOvhBodyCapped(response: Response, capBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > capBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('OVHcloud response too large');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export async function ovhAuthenticatedRequest<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  bodyObj?: unknown,
  overrideSettings?: OvhCloudSettings,
): Promise<T> {
  const settings = overrideSettings ?? getOvhCloudSettings();
  if (!settings.appKey || !settings.appSecret || !settings.consumerKey) {
    throw new Error('Thiếu OVH Application Key, Application Secret hoặc Consumer Key.');
  }
  const baseUrl = OVH_ENDPOINTS[settings.endpoint];
  const fullUrl = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  const body = bodyObj !== undefined && method !== 'GET' ? JSON.stringify(bodyObj) : '';

  /* Lấy đồng hồ từ /auth/time của OVHcloud để tránh lệch timestamp quá 30s trên máy chủ local */
  let timestamp = Math.floor(Date.now() / 1000);
  try {
    const timeRes = await fetch(`${baseUrl}/auth/time`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (timeRes.ok) {
      const serverTs = Number(await readOvhBodyCapped(timeRes, 1024));
      if (Number.isFinite(serverTs) && serverTs > 1_000_000_000) timestamp = Math.trunc(serverTs);
    }
  } catch {}

  const signature = signOvhRequest(settings.appSecret, settings.consumerKey, method, fullUrl, body, timestamp);
  const res = await fetch(fullUrl, {
    method,
    headers: {
      'X-Ovh-Application': settings.appKey,
      'X-Ovh-Consumer': settings.consumerKey,
      'X-Ovh-Timestamp': String(timestamp),
      'X-Ovh-Signature': signature,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body || undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const errText = await readOvhBodyCapped(res, 64 * 1024).catch(() => '');
    throw new Error(`OVHcloud API ${res.status}: ${errText.slice(0, 160) || res.statusText}`);
  }
  return JSON.parse(await readOvhBodyCapped(res, 4 * 1024 * 1024)) as T;
}

interface OvhCatalogCachePayload {
  subsidiary: OvhSubsidiary;
  currency: OvhSourceCurrency;
  plans: OvhCatalogPlan[];
  fetchedAt: number;
  source: 'live' | 'curated';
}

function currencyFromSubsidiary(sub: OvhSubsidiary): OvhSourceCurrency {
  if (sub === 'SG') return 'SGD';
  if (['FR', 'DE', 'WE'].includes(sub)) return 'EUR';
  return 'USD';
}

export type OvhPublicCatalogResult = {
  plans: OvhCatalogPlan[];
  source: 'live' | 'cache' | 'curated';
  fetchedAt: number;
  warning?: string;
};

/* Round9 cache stampede: a live catalog read downloads and parses up
   to 16MB of OVH JSON; concurrent admin renders / price syncs each
   paid that in full. Join one in-flight live fetch per
   endpoint+subsidiary+currency; non-live (DB cache) reads are cheap
   and stay unjoined so they never wait on the network. */
const ovhCatalogInFlight = new Map<string, Promise<OvhPublicCatalogResult>>();
export async function fetchOvhPublicVpsCatalog(
  options?: { live?: boolean },
): Promise<OvhPublicCatalogResult> {
  if (!options?.live) return fetchOvhPublicVpsCatalogUncached(options);
  const settings = getOvhCloudSettings();
  const key = `${settings.endpoint}|${settings.subsidiary}|${settings.sourceCurrency}`;
  const joined = ovhCatalogInFlight.get(key);
  if (joined) return joined;
  const run = fetchOvhPublicVpsCatalogUncached(options);
  ovhCatalogInFlight.set(key, run);
  const settle = () => {
    if (ovhCatalogInFlight.get(key) === run) ovhCatalogInFlight.delete(key);
  };
  run.then(settle, settle);
  return run;
}

async function fetchOvhPublicVpsCatalogUncached(options?: { live?: boolean }): Promise<OvhPublicCatalogResult> {
  const settings = getOvhCloudSettings();
  const fallbackCatalog = CURATED_OVH_VPS_CATALOG_MAP(settings.sourceCurrency);

  if (options?.live) {
    const baseUrl = OVH_ENDPOINTS[settings.endpoint];
    const url = `${baseUrl}/order/catalog/public/vps?ovhSubsidiary=${encodeURIComponent(settings.subsidiary)}`;
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const payload = JSON.parse(await readOvhBodyCapped(res, 16 * 1024 * 1024)) as {
        locale?: { currencyCode?: string };
        plans?: Array<{
          planCode?: string;
          invoiceName?: string;
          pricings?: Array<{ interval?: number; mode?: string; price?: number; capacities?: string[] }>;
        }>;
      };
      const apiPlans = Array.isArray(payload?.plans) ? payload.plans : [];
      const detectedCurrencyRaw = payload?.locale?.currencyCode?.toUpperCase();
      const apiCurrency: OvhSourceCurrency =
        detectedCurrencyRaw === 'EUR' || detectedCurrencyRaw === 'SGD' || detectedCurrencyRaw === 'USD'
          ? detectedCurrencyRaw
          : currencyFromSubsidiary(settings.subsidiary);

      const priceMap = new Map<string, number>();
      for (const p of apiPlans) {
        if (!p?.planCode || !Array.isArray(p.pricings)) continue;
        // Only the default pricing mode: prepaid/discount modes
        // underprice the retail sync (stock-watch already filters).
        const monthly =
          p.pricings.find((pr) => pr.interval === 1 && pr.mode === 'default' && pr.capacities?.includes('renew') && typeof pr.price === 'number') ??
          p.pricings.find((pr) => pr.interval === 1 && pr.mode === 'default' && typeof pr.price === 'number');
        if (monthly && typeof monthly.price === 'number' && monthly.price > 0) {
          /* Giá micro-unit trên OVH Catalog Public API được nhân 10^8 */
          priceMap.set(p.planCode, Math.round((monthly.price / 100_000_000) * 100) / 100);
        }
      }

      if (priceMap.size > 0) {
        // Plans absent from the live catalog are dropped, not kept
        // at curated prices relabeled with the API currency.
        const merged = CURATED_OVH_VPS_CATALOG_MAP(apiCurrency)
          .filter((item) => priceMap.has(item.planCode))
          .map((item) => ({
            ...item,
            sourcePrice: priceMap.get(item.planCode)!,
            currency: apiCurrency,
          }));
        const now = Date.now();
        writeJsonSetting(OVH_CACHE_KEY, {
          subsidiary: settings.subsidiary,
          currency: apiCurrency,
          plans: merged,
          fetchedAt: now,
          source: 'live',
        } satisfies OvhCatalogCachePayload);
        return { plans: merged, source: 'live', fetchedAt: now };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể kết nối public catalog OVHcloud.';
      const cached = readJsonSetting<OvhCatalogCachePayload>(OVH_CACHE_KEY);
      if (cached && cached.plans?.length && cached.currency === settings.sourceCurrency) {
        return {
          plans: cached.plans,
          source: 'cache',
          fetchedAt: cached.fetchedAt,
          warning: `Không gọi được OVH Public API (${msg}); đang dùng cache gần nhất.`,
        };
      }
      return {
        plans: fallbackCatalog,
        source: 'curated',
        fetchedAt: Date.now(),
        warning: `Không gọi được OVH Public API (${msg}); đang dùng bảng giá chuẩn OVHcloud 2025/2026.`,
      };
    }
  }

  const cached = readJsonSetting<OvhCatalogCachePayload>(OVH_CACHE_KEY);
  if (cached && cached.plans?.length && cached.subsidiary === settings.subsidiary && cached.currency === settings.sourceCurrency) {
    return { plans: cached.plans, source: 'cache', fetchedAt: cached.fetchedAt };
  }

  return { plans: fallbackCatalog, source: 'curated', fetchedAt: Date.now() };
}

export async function checkOvhCloudConnection(): Promise<OvhConnectionResult> {
  const settings = getOvhCloudSettings();
  const checkedAt = new Date().toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'Asia/Ho_Chi_Minh',
  });

  const catalogRes = await fetchOvhPublicVpsCatalog({ live: true });
  const publicCatalogOk = catalogRes.source === 'live';

  let authenticatedOk = false;
  let accountNichandle: string | undefined;
  let authNote = '';
  if (settings.appKey && settings.appSecret && settings.consumerKey) {
    try {
      const me = await ovhAuthenticatedRequest<{ nichandle?: string }>('GET', '/me', undefined, settings);
      authenticatedOk = true;
      accountNichandle = me?.nichandle;
    } catch (err) {
      authNote = err instanceof Error ? err.message : 'Lỗi xác thực OVH /me';
    }
  }

  const parts: string[] = [];
  if (publicCatalogOk) {
    parts.push(`Public Catalog (${settings.subsidiary}) phản hồi ${catalogRes.plans.length} model`);
  } else {
    parts.push(catalogRes.warning || 'Dùng bảng giá chuẩn nội bộ');
  }
  if (settings.appKey && settings.appSecret && settings.consumerKey) {
    parts.push(authenticatedOk ? `API Xác thực OK (${accountNichandle || 'nichandle'})` : `Lỗi xác thực key: ${authNote}`);
  } else {
    parts.push('Chưa nhập API Key xác thực /me (chỉ dùng Public Catalog & Bảng giá chuẩn)');
  }

  return {
    ok: publicCatalogOk || authenticatedOk,
    publicCatalogOk,
    authenticatedOk,
    message: parts.join(' · '),
    subsidiary: settings.subsidiary,
    endpoint: settings.endpoint,
    planCount: catalogRes.plans.length,
    accountNichandle,
    checkedAt,
  };
}
