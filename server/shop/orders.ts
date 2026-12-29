import { randomUUID } from 'node:crypto';
import { database } from '../accounts';
import { clampLimit, type AdminListFilter } from '../pagination';
import { ensureSearchFoldFunction, foldedLikeContains } from '../search-fold';
import {
  addBillingMonths,
  applyInvoicePaidTransition,
  assertOrderCreationCaps,
  autoProvisionService,
  calculateTermCharge,
  demoProductId,
  isCatalogProductOrderable,
  isCheckoutAvailable,
  listLocations,
  normalizeSshPublicKey,
  notifyReleasedCouponHolds,
  product,
  releaseExpiredCouponHolds,
  seedCatalog,
  snapshotInvoicePaymentDetails,
  VPS_OS_OPTIONS,
  walletTopupProductId,
  WEB_RUNTIME_OPTIONS,
  type CatalogRow,
  type ShopOrder,
} from '../shop';
import { evaluateCoupon, normalizeCouponCode } from './coupons-audit';
import { createLogger } from '../logger';

const log = createLogger({ component: 'shop.orders' });
import { assertFreeTierForOrder, assertMonthlyQuotaForOrder } from '../publish';
import { gspPolicyForEggId } from '../gsp-licensing';
import { assertLocationStock } from '../location-stock';

function findExistingOrderByIdempotencyKey(
  db: ReturnType<typeof database>,
  accountId: number,
  idempotencyKey: string,
  expected: { productId: string; location: string; months: number; sshPublicKey: string; normalizedCoupon: string; selectedOsClean: string }
) {
  if (!idempotencyKey) return null;
  const prior = db.query<{ order_id: string; invoice_id: string; number: string; amount: number; product_id: string; location: string; term_months: number; ssh_public_key: string | null; coupon_code: string | null; selected_os: string | null }, [number, string]>(`
    SELECT c.order_id, c.invoice_id, i.number, i.amount, o.product_id, o.location, o.term_months, o.ssh_public_key, o.coupon_code, o.selected_os FROM checkout_submissions c
    JOIN invoices i ON i.id = c.invoice_id JOIN orders o ON o.id = c.order_id WHERE c.account_id = ? AND c.idempotency_key = ?
  `).get(accountId, idempotencyKey);
  if (!prior) return null;
  if (
    prior.product_id !== expected.productId ||
    prior.location !== expected.location ||
    prior.term_months !== expected.months ||
    (prior.ssh_public_key ?? '') !== expected.sshPublicKey ||
    (prior.coupon_code ?? '') !== expected.normalizedCoupon ||
    (expected.selectedOsClean !== '' && (prior.selected_os ?? '') !== expected.selectedOsClean)
  ) {
    throw new Error('idempotency conflict');
  }
  return { orderId: prior.order_id, invoiceId: prior.invoice_id, number: prior.number, amount: prior.amount, created: false };
}

/** 10 hex chars (40 bits): the old 6-char suffix had ~3% birthday
 * collision odds at 1,000 orders/day against invoices.number UNIQUE.
 * Memo form MH + MICA + date + suffix is exactly 25 chars. */
function invoiceNumber(now: number) {
  return `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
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
  allowWalletCheckout = false,
  /** M2: only createCustomOrder may order a generated custom-* artifact,
   * at the price it just recomputed from current slider config. */
  internalCustomCheckout = false
) {
  seedCatalog();
  if (!internalCustomCheckout && productId.startsWith('custom-')) {
    throw new Error('product unavailable');
  }
  if (![1, 3, 6, 12].includes(months) || !listLocations().includes(location) || (idempotencyKey && !/^[0-9a-f-]{36}$/i.test(idempotencyKey))) throw new Error('invalid order');
  const db = database();
  const sshPublicKey = normalizeSshPublicKey(sshPublicKeyInput);
  const normalizedCoupon = couponCodeInput.trim() ? normalizeCouponCode(couponCodeInput) : '';
  const selectedOsClean = selectedOsInput.trim().slice(0, 80);
  const expected = { productId, location, months, sshPublicKey, normalizedCoupon, selectedOsClean };
  const existing = findExistingOrderByIdempotencyKey(db, accountId, idempotencyKey, expected);
  if (existing) return existing;
  const record = db.query<CatalogRow, [string, string, string]>(
    "SELECT * FROM catalog_products WHERE id = ? AND id NOT IN (?, ?) AND name NOT LIKE 'DEMO %' AND is_template = 0 AND enabled = 1 AND monthly_price >= 0"
  ).get(productId, demoProductId, walletTopupProductId);
  const config = record && product(record);
  // Giá 0 chỉ hợp lệ cho free tier code (pool 5% node, một gói/tài khoản).
  const isFreeTierProduct = config?.panel_type === 'code'
    && config.provision_config?.codeTier === 'free' && config.monthly_price === 0;
  if (!config || !config.locations.includes(location)
    || (!config.monthly_price && !isFreeTierProduct)) throw new Error('product unavailable');
  if (isFreeTierProduct && (months !== 1 || normalizedCoupon)) {
    throw new Error('free tier is one month, no coupon');
  }
  // M2 (bughunt13): pay-by-play checkout is a one-month wallet deposit
  // (credited back at payment, drawn down by play hours) — never a
  // multi-month upfront term charge.
  const isPayByPlayProduct = config?.provision_config?.billingType === 'pay_by_play';
  if (isPayByPlayProduct && months !== 1) {
    throw new Error('pay-by-play deposit is one month');
  }
  // Hunt62: no coupon on a pay-by-play deposit — the discount would
  // only shrink the wallet deposit credited back 1:1, and a first-month
  // promo would burn on a non-monthly plan (published scope: monthly
  // game/code first order, not play-hours/session/bundle).
  if (isPayByPlayProduct && normalizedCoupon) {
    throw new Error('invalid coupon: Mã giảm giá không áp dụng cho gói trả theo giờ chơi.');
  }
  // GSP licensing hold first (bughunt24: isCatalogProductOrderable is
  // also false for held games, but the licensing error is the one the
  // UI maps to plain copy): even a legacy/manually-enabled plan for a
  // non-sellable game cannot be ordered.
  if (config.panel_type === 'game'
    && !gspPolicyForEggId(config.provision_config?.eggId).sellable) {
    throw new Error('game licensing hold');
  }
  if (!isCatalogProductOrderable(config)) throw new Error('game provisioning unavailable');
  if (sshPublicKey && config.kind !== 'vps') throw new Error('invalid SSH public key');
  if (!isCheckoutAvailable() && !allowWalletCheckout) throw new Error('checkout unavailable');

  const now = Date.now();
  const orderId = randomUUID();
  const invoiceId = randomUUID();
  let number = invoiceNumber(now);
  const subtotal = (config.monthly_price ?? 0) * months;
  if (!Number.isSafeInteger(subtotal)) throw new Error('invalid amount');
  const periodEnd = addBillingMonths(now, months);
  let releasedHolds: ReturnType<typeof releaseExpiredCouponHolds> = [];
  const run = db.transaction(() => {
    const existingInTx = findExistingOrderByIdempotencyKey(db, accountId, idempotencyKey, expected);
    if (existingInTx) return existingInTx;
    assertOrderCreationCaps(db, accountId, now);
    const current = db.query<CatalogRow, [string, string, string]>(
      "SELECT * FROM catalog_products WHERE id = ? AND id NOT IN (?, ?) AND name NOT LIKE 'DEMO %' AND is_template = 0 AND enabled = 1 AND monthly_price >= 0"
    ).get(productId, demoProductId, walletTopupProductId);
    const latest = current && product(current);
    if (!latest || !latest.locations.includes(location)) throw new Error('product unavailable');
    const latestIsFreeTier = latest.panel_type === 'code'
      && latest.provision_config?.codeTier === 'free' && latest.monthly_price === 0;
    if (!latest.monthly_price && !latestIsFreeTier) throw new Error('product unavailable');
    if (latestIsFreeTier) {
      if (months !== 1 || normalizedCoupon) throw new Error('free tier is one month, no coupon');
      assertFreeTierForOrder({ accountId, ram: latest.ram, now });
    }
    if (latest.provision_config?.billingType === 'pay_by_play' && months !== 1) {
      throw new Error('pay-by-play deposit is one month');
    }
    if (latest.provision_config?.billingType === 'pay_by_play' && normalizedCoupon) {
      throw new Error('invalid coupon: Mã giảm giá không áp dụng cho gói trả theo giờ chơi.');
    }
    if (latest.panel_type === 'game'
      && !gspPolicyForEggId(latest.provision_config?.eggId).sellable) {
      throw new Error('game licensing hold');
    }
    if (!isCatalogProductOrderable(latest)) throw new Error('game provisioning unavailable');
    // Quota tháng game (docs/pricing.md): hết slot -> waitlist/buổi/pay-by-play.
    assertMonthlyQuotaForOrder({
      accountId, panelType: latest.panel_type, ram: latest.ram,
      productId: latest.id,
      provisionConfig: latest.provision_config,
    });
    // L15 (bughunt13) + bughunt45: stock counts live reservations
    // only, once per order — same truth as the picker labels.
    assertLocationStock(db, latest.id, location, now);
    if (!isCheckoutAvailable() && !allowWalletCheckout) throw new Error('checkout unavailable');
    if (sshPublicKey && latest.kind !== 'vps') throw new Error('invalid SSH public key');
    const termCalc = calculateTermCharge(latest.monthly_price ?? 0, months);
    const baseCharge = termCalc.finalSubtotal;
    const setupFee = Math.max(0, Number(latest.setup_fee ?? 0) || 0);
    if (!Number.isSafeInteger(baseCharge + setupFee)) throw new Error('invalid amount');

    let appliedCoupon: string | null = null;
    let discountAmount = 0;
    let charge = baseCharge + setupFee;
    if (normalizedCoupon) {
      // Hunt62: expired 2h coupon holds release lazily here, not only
      // when the billing sweep next runs.
      releasedHolds = releaseExpiredCouponHolds(normalizedCoupon, now);
      const evaluated = evaluateCoupon(normalizedCoupon, baseCharge, latest.panel_type, { accountId, termMonths: months, productId: latest.id, monthlyPriceVnd: latest.monthly_price ?? undefined });
      if (!evaluated.valid) throw new Error('invalid coupon: ' + evaluated.error);
      // Defensive: a coupon module bug must never mint a negative
      // invoice or a discount larger than the subtotal it applies to.
      if (!Number.isSafeInteger(evaluated.discountAmount) || evaluated.discountAmount < 0
        || evaluated.discountAmount > baseCharge
        || !Number.isSafeInteger(evaluated.finalAmount) || evaluated.finalAmount < 0) {
        throw new Error('invalid coupon: discount exceeds subtotal');
      }
      const bumped = db.query('UPDATE coupons SET used_count = used_count + 1 WHERE code = ? AND enabled = 1 AND (max_uses = 0 OR used_count < max_uses)').run(evaluated.code);
      if (bumped.changes !== 1) throw new Error('invalid coupon');
      appliedCoupon = evaluated.code;
      discountAmount = evaluated.discountAmount;
      charge = evaluated.finalAmount + setupFee;
    }

    if (!Number.isSafeInteger(charge) || charge < 0) throw new Error('invalid amount');
    // Wallet checkout is a two-step flow: the caller (customer route)
    // calls payInvoiceWithBalance right after createOrder, which
    // deducts atomically (UPDATE ... WHERE balance >= amount). This
    // check only fail-fasts when external checkout is unavailable, so
    // an order the wallet cannot pay is not created at all.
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

    const isFreeOrder = charge <= 0;
    db.query(`INSERT INTO orders
      (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, ssh_public_key, selected_os, coupon_code, discount_amount, ptero_databases, ptero_allocations, ptero_backups, term_months, monthly_price, setup_fee, amount, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment', ?)`)
      .run(orderId, accountId, latest.id, latest.name, latest.kind, latest.panel_type, location, latest.cpu, latest.ram, latest.disk, sshPublicKey || null, finalOs, appliedCoupon, discountAmount, latest.ptero_databases, latest.ptero_allocations, latest.ptero_backups, months, latest.monthly_price!, setupFee, charge, now);
    // L3: đơn dùng coupon chỉ giữ lượt coupon 2 giờ (due_at ngắn + sweep
    // hủy đúng hạn), tránh đơn chưa trả khóa coupon/promo nhiều ngày.
    const dueAt = now + (appliedCoupon ? 2 : 24) * 60 * 60 * 1000;
    db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, due_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'unpaid', ?, ?, ?)`)
      .run(invoiceId, orderId, accountId, number, charge, dueAt, now, periodEnd);
    snapshotInvoicePaymentDetails(db, invoiceId);
    if (idempotencyKey) db.query(`INSERT INTO checkout_submissions (account_id, idempotency_key, order_id, invoice_id, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(accountId, idempotencyKey, orderId, invoiceId, now);
    // M5: entry waitlist chỉ đóng khi thanh toán (applyInvoicePaidTransition).
    let serviceId: string | undefined;
    if (isFreeOrder) {
      db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, status, created_at, reviewed_at)
        VALUES (?, ?, ?, ?, 'coupon_free', 'confirmed', ?, ?)`)
        .run(randomUUID(), invoiceId, accountId, `FREE-${number}`, now, now);
      const transition = applyInvoicePaidTransition(db, {
        invoiceId,
        orderId,
        actorId: accountId,
        now,
        sourceLabel: appliedCoupon
          ? `Miễn phí 100% bằng mã ${appliedCoupon}; dịch vụ chờ cấp phát`
          : 'Đơn hàng 0 ₫ đã xác nhận; dịch vụ chờ cấp phát',
      });
      serviceId = transition.serviceId;
    }
    return { orderId, invoiceId, number, amount: charge, created: true, serviceId };
  });
  // invoices.number is UNIQUE; on the rare suffix collision the whole
  // transaction rolled back, so regenerate the number and retry.
  let result: ReturnType<typeof run.immediate>;
  for (let attempt = 0; ; attempt++) {
    try {
      result = run.immediate();
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= 2 || !/UNIQUE constraint failed: invoices\.number/.test(message)) throw error;
      number = invoiceNumber(now);
      releasedHolds = [];
    }
  }
  // The order already committed; a notification failure must not make
  // the caller believe creation failed (an idempotent retry would
  // return early and the released holds would never be notified).
  try {
    notifyReleasedCouponHolds(releasedHolds);
  } catch (error) {
    log.error('coupon-holds.notify-failed', {
      err: error instanceof Error ? error.message : String(error),
      releasedCount: releasedHolds.length,
    });
  }
  if (!result) throw new Error('order not created');
  if (result.created && result.amount <= 0 && 'serviceId' in result && result.serviceId) {
    void autoProvisionService(result.serviceId, accountId, false);
  }
  return {
    orderId: result.orderId,
    invoiceId: result.invoiceId,
    number: result.number,
    amount: result.amount,
    created: result.created,
  };
}

export function listCustomerOrders(accountId: number, limit = 500) {
  const safeLimit = clampLimit(limit, 500, 2000);
  return database().query<ShopOrder, [string, number, number]>(
    `SELECT orders.*, (orders.product_id = ? OR orders.product_name LIKE 'DEMO %') AS is_demo, services.status AS service_status FROM orders LEFT JOIN services ON services.order_id = orders.id WHERE orders.account_id = ? ORDER BY orders.created_at DESC, orders.rowid DESC LIMIT ?`,
  ).all(demoProductId, accountId, safeLimit);
}

export function listAdminOrders(limit = 1000, filter: AdminListFilter = {}) {
  const db = database();
  const safeLimit = clampLimit(limit, 1000, 5000);
  // Round7: search/status in SQL BEFORE the limit — newest-first
  // order hid older orders from admin search and CSV export.
  const where: string[] = [];
  const params: Array<string | number> = [demoProductId];
  const status = (filter.status ?? 'all').trim();
  if (status && status !== 'all') {
    where.push('o.status = ?');
    params.push(status);
  }
  if (filter.query?.trim()) {
    ensureSearchFoldFunction(db);
    const like = foldedLikeContains(filter.query);
    where.push(`(mica_fold(o.id) LIKE ? ESCAPE '\\' OR mica_fold(a.email) LIKE ? ESCAPE '\\'
      OR mica_fold(o.product_name) LIKE ? ESCAPE '\\' OR mica_fold(o.location) LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like);
  }
  return db.query<ShopOrder, Array<string | number>>(
    `SELECT o.*, (o.product_id = ? OR o.product_name LIKE 'DEMO %') AS is_demo, a.email FROM orders o JOIN accounts a ON a.id = o.account_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY o.created_at DESC, o.rowid DESC LIMIT ?`,
  ).all(...params, safeLimit);
}
