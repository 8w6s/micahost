import { database } from '../accounts';

/**
 * Singapore stock watch for the first-node decision (launch blocker 2).
 *
 * Read-only, unauthenticated OVH public API — verified live 2026-12-28:
 * - Availability: GET https://ca.api.ovh.com/v1/dedicated/server/datacenter/availabilities?planCode=<code>
 *   (no auth; returns per-variant `datacenters[].availability`, e.g.
 *   "unavailable" for both watched plans at sgp on 2026-12-28).
 * - Prices: GET https://ca.api.ovh.com/v1/order/catalog/public/eco?ovhSubsidiary=SG
 *   (no auth; the EU host rejects subsidiary SG, the CA host serves APAC
 *   subsidiaries). The catalog payload is ~12 MB, so only the extracted
 *   monthly/setup prices are cached (24 h) in shop_settings.
 *
 * Plan codes verified from that catalog on 2026-12-28:
 * KS-GAME = 24skgame012-sgp (S$42.99/mo + S$42.99 setup, ex-tax),
 * RISE-GAME-1 = 24risegame012-sgp (S$96.24/mo + S$96.24 setup, ex-tax).
 * Override via MICAHOST_OVH_PLAN_CODES ({"ks-game":"…","rise-game-1":"…"}).
 *
 * Fail-closed: any fetch/parse failure yields status "unknown" (with the
 * last known status kept separately) — never a fabricated "orderable".
 * This module never orders anything; ordering stays behind the existing
 * MICAHOST_OVH_ALLOW_ORDER gate in client.ts.
 */


/** Capped JSON read: res.json() buffered the whole body unbounded.
 *  The eco catalog is ~12MB legitimately, so its cap is generous;
 *  availability answers are small. A misdirected/compromised
 *  endpoint streaming gigabytes inside the fetch timeout must not
 *  OOM the panel. Throws on overflow (callers fail closed). */
async function readJsonCapped(res: Response, capBytes: number): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error('empty response body');
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > capBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`response exceeds ${capBytes} bytes`);
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export type StockStatus = 'orderable' | 'coming-soon' | 'out-of-stock' | 'unknown';

export interface StockVariant {
  fqn: string;
  memory: string;
  availability: string;
}

export interface StockTarget {
  id: string;
  label: string;
  planCode: string;
  datacenter: string;
  status: StockStatus;
  /** Raw availability values seen for the datacenter (empty = not reported). */
  availabilities: string[];
  variants: StockVariant[];
  monthlyPrice: number | null;
  setupPrice: number | null;
  currency: string | null;
  priceCheckedAt: number | null;
  checkedAt: number | null;
  /** True when the shown status is a stale last-known value, not a fresh check. */
  stale: boolean;
  error: string | null;
}

export interface StockWatchState {
  targets: StockTarget[];
  /** Any target freshly confirmed orderable at the datacenter. */
  anyOrderable: boolean;
  checkedAt: number | null;
  source: string;
}

export const STOCK_WATCH_SETTINGS_KEY = 'ovh_stock_watch_v1';
export const AVAILABILITY_TTL_MS = 10 * 60_000;
export const CATALOG_TTL_MS = 24 * 3_600_000;

const DEFAULT_TARGETS = [
  { id: 'ks-game', label: 'KS-GAME', planCode: '24skgame012-sgp' },
  { id: 'rise-game-1', label: 'RISE-GAME-1', planCode: '24risegame012-sgp' },
] as const;

/** Prices verified from the public SG eco catalog on 2026-12-28 (ex-tax).
 *  Only applied while the default plan codes are in use; refreshed from
 *  the catalog whenever it can be fetched. */
const PRICE_SNAPSHOT: Record<string, { monthly: number; setup: number; currency: string; at: number }> = {
  '24skgame012-sgp': { monthly: 42.99, setup: 42.99, currency: 'SGD', at: Date.parse('2026-12-28T11:25:00Z') },
  '24risegame012-sgp': { monthly: 96.24, setup: 96.24, currency: 'SGD', at: Date.parse('2026-12-28T11:25:00Z') },
};

const ORDERABLE_VALUES = new Set(['available', '1h-low', '1h-high', '24h', '72h']);

export function classifyAvailability(values: string[]): StockStatus {
  const norm = values.map((v) => v.trim().toLowerCase()).filter(Boolean);
  if (!norm.length) return 'unknown';
  if (norm.some((v) => ORDERABLE_VALUES.has(v))) return 'orderable';
  if (norm.some((v) => v.includes('coming'))) return 'coming-soon';
  if (norm.every((v) => v === 'unavailable')) return 'out-of-stock';
  return 'unknown';
}

/** Parse the availabilities payload for one datacenter. Pure; never throws. */
export function parseAvailabilities(payload: unknown, datacenter: string): { variants: StockVariant[]; values: string[] } {
  const variants: StockVariant[] = [];
  const values: string[] = [];
  if (!Array.isArray(payload)) return { variants, values };
  for (const row of payload) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const dcs = Array.isArray(r.datacenters) ? r.datacenters : [];
    for (const dc of dcs) {
      if (!dc || typeof dc !== 'object') continue;
      const d = dc as Record<string, unknown>;
      if (String(d.datacenter ?? '').toLowerCase() !== datacenter.toLowerCase()) continue;
      const availability = String(d.availability ?? '');
      values.push(availability);
      variants.push({
        fqn: String(r.fqn ?? ''),
        memory: String(r.memory ?? ''),
        availability,
      });
    }
  }
  return { variants, values };
}

/** Extract monthly + setup price for a planCode from the eco catalog. Pure. */
export function parseCatalogPrice(
  payload: unknown,
  planCode: string,
): { monthly: number; setup: number; currency: string } | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const currency = String(
    (root.locale as Record<string, unknown> | undefined)?.currencyCode ?? '',
  ).toUpperCase();
  const plans = Array.isArray(root.plans) ? root.plans : [];
  const plan = plans.find(
    (p) => p && typeof p === 'object' && (p as Record<string, unknown>).planCode === planCode,
  ) as Record<string, unknown> | undefined;
  if (!plan || !Array.isArray(plan.pricings)) return null;
  // Catalog prices are micro-units (value × 10^8).
  const pick = (interval: number, capacity: string): number | null => {
    for (const raw of plan.pricings as unknown[]) {
      if (!raw || typeof raw !== 'object') continue;
      const pr = raw as Record<string, unknown>;
      const mode = String(pr.pricingMode ?? pr.mode ?? 'default');
      const caps = Array.isArray(pr.capacities) ? pr.capacities.map(String) : [];
      if (mode === 'default' && pr.interval === interval && caps.includes(capacity)
        && typeof pr.price === 'number') {
        return Math.round((pr.price / 100_000_000) * 100) / 100;
      }
    }
    return null;
  };
  const monthly = pick(1, 'renew');
  const setup = pick(0, 'installation');
  if (monthly === null || setup === null || !currency) return null;
  return { monthly, setup, currency };
}

export interface StockWatchOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  now?: number;
  force?: boolean;
}

function resolveTargets(env: Record<string, string | undefined>) {
  let overrides: Record<string, string> = {};
  try {
    const parsed = JSON.parse(env.MICAHOST_OVH_PLAN_CODES ?? '{}') as unknown;
    if (parsed && typeof parsed === 'object') overrides = parsed as Record<string, string>;
  } catch { /* invalid JSON: env validation reports it; fall back to defaults */ }
  const datacenter = (env.MICAHOST_OVH_STOCK_DATACENTER?.trim() || 'sgp').toLowerCase();
  return DEFAULT_TARGETS.map((t) => ({
    id: t.id,
    label: t.label,
    planCode: typeof overrides[t.id] === 'string' && overrides[t.id].trim()
      ? overrides[t.id].trim()
      : t.planCode,
    datacenter,
  }));
}

interface PersistedWatch {
  checkedAt: number;
  catalogCheckedAt: number | null;
  targets: StockTarget[];
}

function readPersisted(): PersistedWatch | null {
  try {
    const row = database().query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(STOCK_WATCH_SETTINGS_KEY);
    if (!row) return null;
    const parsed = JSON.parse(row.value) as PersistedWatch;
    if (!parsed || !Array.isArray(parsed.targets)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writePersisted(state: PersistedWatch) {
  try {
    database().query(
      `INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(STOCK_WATCH_SETTINGS_KEY, JSON.stringify(state), Date.now());
  } catch { /* cache persistence is best-effort */ }
}

let memoryCache: { key: string; state: StockWatchState } | null = null;

/** Test hook: drop the in-memory cache. */
export function resetStockWatchCache() {
  memoryCache = null;
}

function unknownTarget(
  base: { id: string; label: string; planCode: string; datacenter: string },
  error: string,
  last?: StockTarget,
): StockTarget {
  const snap = PRICE_SNAPSHOT[base.planCode];
  return {
    ...base,
    // Fail-closed: a failed check is "unknown", never the last status
    // dressed up as current. The last values stay visible as stale data.
    status: 'unknown',
    availabilities: last?.availabilities ?? [],
    variants: last?.variants ?? [],
    monthlyPrice: last?.monthlyPrice ?? snap?.monthly ?? null,
    setupPrice: last?.setupPrice ?? snap?.setup ?? null,
    currency: last?.currency ?? snap?.currency ?? null,
    priceCheckedAt: last?.priceCheckedAt ?? snap?.at ?? null,
    checkedAt: last?.checkedAt ?? null,
    stale: Boolean(last),
    error,
  };
}

/**
 * Current Singapore stock for the watched plans. Cached (10 min
 * availability / 24 h catalog prices, persisted across restarts);
 * never throws and never orders.
 */
/* Round9 cache stampede: after the availability TTL expires, every
   concurrent launch-page render ran the full check itself — the
   eco catalog alone is parsed from up to 32MB — because the TTL
   cache only helps once a check COMPLETES. Join one in-flight
   default-options check (the admin path); injected env/fetch/now
   (tests, one-off probes) always run their own. A `force` caller
   joining an in-flight check still gets a check that started after
   the cached value it wanted to bypass. */
let stockWatchInFlight: Promise<StockWatchState> | null = null;
export async function getStockWatch(options: StockWatchOptions = {}): Promise<StockWatchState> {
  const joinable = !options.env && !options.fetchImpl && options.now === undefined;
  if (!joinable) return getStockWatchUncached(options);
  if (stockWatchInFlight) return stockWatchInFlight;
  const run = getStockWatchUncached(options);
  stockWatchInFlight = run;
  const settle = () => {
    if (stockWatchInFlight === run) stockWatchInFlight = null;
  };
  run.then(settle, settle);
  return run;
}

async function getStockWatchUncached(options: StockWatchOptions = {}): Promise<StockWatchState> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now();
  const bases = resolveTargets(env);
  // Round4: the public base was fetched verbatim — a typo or a
  // panel-planted env value turned the stock watch into an SSRF
  // client (cloud metadata included). Only real OVH hosts, ever;
  // anything else reports unknown without fetching.
  const baseUrl = (env.MICAHOST_OVH_PUBLIC_API_BASE?.trim() || 'https://ca.api.ovh.com/v1').replace(/\/+$/, '');
  if (!['https://eu.api.ovh.com/v1', 'https://ca.api.ovh.com/v1',
    'https://api.us.ovhcloud.com/v1'].includes(baseUrl)) {
    return {
      targets: bases.map((b) => unknownTarget(b, 'MICAHOST_OVH_PUBLIC_API_BASE is not an OVH public API base; refusing to fetch it')),
      anyOrderable: false,
      checkedAt: null,
      source: 'invalid MICAHOST_OVH_PUBLIC_API_BASE (not fetched)',
    };
  }
  const subsidiary = env.MICAHOST_OVH_SUBSIDIARY?.trim() || 'SG';
  const source = `${baseUrl}/dedicated/server/datacenter/availabilities + /order/catalog/public/eco?ovhSubsidiary=${subsidiary} (public, no auth)`;
  const cacheKey = bases.map((b) => `${b.planCode}@${b.datacenter}`).join(',');

  if (env.MICAHOST_OVH_STOCK_WATCH === '0') {
    return {
      targets: bases.map((b) => unknownTarget(b, 'stock watch disabled (MICAHOST_OVH_STOCK_WATCH=0)')),
      anyOrderable: false,
      checkedAt: null,
      source,
    };
  }

  if (!options.force && memoryCache?.key === cacheKey
    && memoryCache.state.checkedAt !== null
    && now - memoryCache.state.checkedAt < AVAILABILITY_TTL_MS) {
    return memoryCache.state;
  }

  const persisted = readPersisted();
  const persistedFresh = persisted
    && persisted.targets.length === bases.length
    && persisted.targets.every((t, i) => t.planCode === bases[i].planCode && t.datacenter === bases[i].datacenter);
  if (!options.force && persistedFresh && now - persisted.checkedAt < AVAILABILITY_TTL_MS) {
    const state: StockWatchState = {
      targets: persisted.targets,
      anyOrderable: persisted.targets.some((t) => t.status === 'orderable' && !t.stale),
      checkedAt: persisted.checkedAt,
      source,
    };
    memoryCache = { key: cacheKey, state };
    return state;
  }
  const lastByPlan = new Map((persistedFresh ? persisted.targets : []).map((t) => [t.planCode, t]));

  // Catalog prices: refresh at most daily; failure keeps snapshot/last.
  let catalogPrices = new Map<string, { monthly: number; setup: number; currency: string }>();
  let catalogCheckedAt = persistedFresh ? persisted.catalogCheckedAt : null;
  const catalogStale = catalogCheckedAt === null || now - catalogCheckedAt >= CATALOG_TTL_MS;
  if (catalogStale) {
    try {
      const res = await fetchImpl(
        `${baseUrl}/order/catalog/public/eco?ovhSubsidiary=${encodeURIComponent(subsidiary)}`,
        { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000) },
      );
      if (res.ok) {
        const payload = await readJsonCapped(res, 32 * 1024 * 1024);
        for (const b of bases) {
          const price = parseCatalogPrice(payload, b.planCode);
          if (price) catalogPrices.set(b.planCode, price);
        }
        if (catalogPrices.size) catalogCheckedAt = now;
      }
    } catch { /* price stays snapshot/last-known, labelled by priceCheckedAt */ }
  }

  const targets: StockTarget[] = [];
  for (const base of bases) {
    const last = lastByPlan.get(base.planCode);
    try {
      const res = await fetchImpl(
        `${baseUrl}/dedicated/server/datacenter/availabilities?planCode=${encodeURIComponent(base.planCode)}`,
        { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(8_000) },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { variants, values } = parseAvailabilities(await readJsonCapped(res, 4 * 1024 * 1024), base.datacenter);
      const freshPrice = catalogPrices.get(base.planCode);
      const snap = PRICE_SNAPSHOT[base.planCode];
      targets.push({
        ...base,
        status: classifyAvailability(values),
        availabilities: values,
        variants,
        monthlyPrice: freshPrice?.monthly ?? last?.monthlyPrice ?? snap?.monthly ?? null,
        setupPrice: freshPrice?.setup ?? last?.setupPrice ?? snap?.setup ?? null,
        currency: freshPrice?.currency ?? last?.currency ?? snap?.currency ?? null,
        priceCheckedAt: freshPrice ? now : last?.priceCheckedAt ?? snap?.at ?? null,
        checkedAt: now,
        stale: false,
        error: values.length ? null : `API did not report datacenter ${base.datacenter} for this plan`,
      });
    } catch (err) {
      targets.push(unknownTarget(base, err instanceof Error ? err.message : 'fetch failed', last));
    }
  }

  const anyFresh = targets.some((t) => t.checkedAt === now);
  const state: StockWatchState = {
    targets,
    anyOrderable: targets.some((t) => t.status === 'orderable' && !t.stale),
    checkedAt: anyFresh ? now : persistedFresh ? persisted.checkedAt : null,
    source,
  };
  if (anyFresh) {
    writePersisted({ checkedAt: now, catalogCheckedAt, targets });
  }
  memoryCache = { key: cacheKey, state };
  return state;
}
