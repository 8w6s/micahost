import { database } from './accounts';
import { createLogger } from './logger';

const log = createLogger({ component: 'location-stock' });

/**
 * Bughunt45: one location-stock truth for every buying path.
 *
 * A place is held by a live reservation only: a non-cancelled order
 * with no service yet (pending payment), or with a service that is
 * neither terminated nor past expiry. Expired/suspended-past-expiry
 * services (lapsed monthly, ended session in its retention window)
 * freed their place at expiry — the UI count and the server gate
 * must agree on that, and one order holds one place however many
 * service rows it accumulated.
 *
 * Collecting sessions and unused bundle credits are NOT reservations
 * (a free collecting session must not block monthly sales for its
 * 2h collect window); they are gated at activation/redeem instead.
 */
/**
 * Money backlog đợt 21 (A5): a corrupt entry used to be dropped
 * silently, turning a capped location unlimited (fail-open oversell).
 * Now a present-but-invalid entry fails closed at limit 0 for that
 * location, and unparseable JSON / a non-object payload fails closed
 * at 0 for every location the caller asks about. Only a genuinely
 * absent entry (or empty payload) means "no numeric limit".
 */
export function parseLocationStock(
  raw: unknown,
  locations: string[] = [],
): Record<string, number> {
  if (raw === null || raw === undefined || raw === '') return {};
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { obj = undefined; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    log.warn('location_stock.corrupt_payload', { locations });
    const out: Record<string, number> = {};
    for (const loc of locations) out[loc] = 0;
    return out;
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) {
      log.warn('location_stock.corrupt_entry', { location: k });
      continue;
    }
    const num = typeof v === 'number' ? v
      : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim())
      : NaN;
    if (Number.isInteger(num) && num >= 0 && num <= 100_000) {
      out[key] = num;
    } else {
      log.warn('location_stock.corrupt_entry', { location: key });
      out[key] = 0;
    }
  }
  return out;
}

/** Strict write-side validation (saveCatalogProduct): an out-of-range
 *  or non-integer entry is an admin error to surface, not to drop. */
export function validateLocationStockInput(
  input: Record<string, number>,
): Record<string, number> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid location stock');
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(input)) {
    const key = k.trim();
    if (!key || typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100_000) {
      throw new Error(`invalid location stock: ${key || '(empty location)'} must be an integer 0-100000`);
    }
    out[key] = v;
  }
  return out;
}

type Db = ReturnType<typeof database>;

/** Live places held for one product at one location. */
export function usedLocationPlaces(
  db: Db,
  productId: string,
  location: string,
  now = Date.now(),
  excludeOrderId = '',
): number {
  return db.query<{ cnt: number }, [string, string, string, number]>(`
    SELECT COUNT(DISTINCT o.id) AS cnt FROM orders o
    LEFT JOIN services s ON s.order_id = o.id
    WHERE o.product_id = ? AND o.location = ? AND o.id <> ?
      AND o.status != 'cancelled'
      AND (s.id IS NULL OR (s.status != 'terminated' AND s.expires_at > ?))
  `).get(productId, location, excludeOrderId, now)?.cnt ?? 0;
}

/** Remaining places per location (null = no numeric limit set). */
export function locationRemaining(
  db: Db,
  productId: string,
  locations: string[],
  stockRaw: unknown,
  now = Date.now(),
): Record<string, number | null> {
  const stock = parseLocationStock(stockRaw, locations);
  const remaining: Record<string, number | null> = {};
  for (const loc of locations) {
    const limit = stock[loc];
    remaining[loc] = typeof limit === 'number'
      ? Math.max(0, limit - usedLocationPlaces(db, productId, loc, now))
      : null;
  }
  return remaining;
}

/** Used-places map for a catalog page (only stocked products query). */
export function usedLocationPlacesMap(
  productIds: string[],
  now = Date.now(),
): Map<string, number> {
  const rows = database().query<{ product_id: string; location: string; cnt: number }, [number, ...string[]]>(`
    SELECT o.product_id, o.location, COUNT(DISTINCT o.id) AS cnt
    FROM orders o
    LEFT JOIN services s ON s.order_id = o.id
    WHERE o.status != 'cancelled'
      AND (s.id IS NULL OR (s.status != 'terminated' AND s.expires_at > ?))
      AND o.product_id IN (${productIds.map(() => '?').join(', ')})
    GROUP BY o.product_id, o.location
  `).all(now, ...productIds);
  const map = new Map<string, number>();
  for (const r of rows) map.set(`${r.product_id}::${r.location}`, r.cnt);
  return map;
}

/**
 * Gate one place at product/location. Reads the product's current
 * stock limit inside the caller's transaction so check + insert are
 * atomic under SQLite's immediate write lock.
 */
export function assertLocationStock(
  db: Db,
  productId: string,
  location: string,
  now = Date.now(),
  excludeOrderId = '',
): void {
  if (!location) return; // legacy placeholder rows carry no region
  const row = db.query<{ location_stock: string | null }, [string]>(
    'SELECT location_stock FROM catalog_products WHERE id = ?',
  ).get(productId);
  const limit = parseLocationStock(row?.location_stock, [location])[location];
  if (typeof limit !== 'number') return;
  if (usedLocationPlaces(db, productId, location, now, excludeOrderId) >= limit) {
    throw new Error(`location out of stock: ${location}`);
  }
}

/** True when the place is gone (payment-time paths credit instead). */
export function locationStockFull(
  db: Db,
  productId: string,
  location: string,
  now = Date.now(),
  excludeOrderId = '',
): boolean {
  try {
    assertLocationStock(db, productId, location, now, excludeOrderId);
    return false;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('location out of stock')) return true;
    throw error;
  }
}

/**
 * Resolve a buyer-chosen location: a non-empty choice the product
 * does not sell is an error (never a silent locations[0]
 * substitution), an empty choice takes the first location with
 * places left, and a sold-out choice is refused.
 */
export function resolveStockedLocation(
  db: Db,
  productId: string,
  locations: string[],
  requested: string | undefined,
  now = Date.now(),
): string {
  const wanted = (requested ?? '').trim();
  if (wanted) {
    if (!locations.includes(wanted)) throw new Error('invalid location');
    assertLocationStock(db, productId, wanted, now);
    return wanted;
  }
  for (const loc of locations) {
    if (!locationStockFull(db, productId, loc, now)) return loc;
  }
  throw new Error(`location out of stock: ${locations[0] ?? ''}`);
}
