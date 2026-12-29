import { readOvhBodyCapped, signOvhRequest } from '../ovhcloud';
import { envFlagOn } from '../env-validation';

/**
 * Adapter OVHcloud API v1 cho dedicated server.
 * Mặc định TẮT: chỉ hoạt động khi MICAHOST_ENABLE_INFRA=1 và có đủ
 * MICAHOST_OVH_APP_KEY / MICAHOST_OVH_APP_SECRET / MICAHOST_OVH_CONSUMER_KEY.
 * Checkout (tiêu tiền thật) còn cần thêm MICAHOST_OVH_ALLOW_ORDER=1 —
 * không có cờ này thì mọi đường đặt hàng đều bị chặn cứng.
 */
export interface OvhApiConfig {
  endpoint: string;
  appKey: string;
  appSecret: string;
  consumerKey: string;
  subsidiary: string;
  allowOrder: boolean;
}

export function ovhInfraEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.MICAHOST_ENABLE_INFRA?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function readOvhApiConfig(env: Record<string, string | undefined> = process.env): OvhApiConfig | null {
  if (!ovhInfraEnabled(env)) return null;
  const appKey = env.MICAHOST_OVH_APP_KEY?.trim() ?? '';
  const appSecret = env.MICAHOST_OVH_APP_SECRET?.trim() ?? '';
  const consumerKey = env.MICAHOST_OVH_CONSUMER_KEY?.trim() ?? '';
  if (!appKey || !appSecret || !consumerKey) return null;
  // Credential-bearing requests must only ever go to a real OVH host;
  // a mistyped/stale env endpoint would leak the consumer key and
  // turn the server into an SSRF client. Unknown endpoint = disabled.
  const endpoint = (env.MICAHOST_OVH_ENDPOINT?.trim() || 'https://eu.api.ovh.com/1.0').replace(/\/+$/, '');
  const allowedEndpoints = [
    'https://eu.api.ovh.com/1.0',
    'https://ca.api.ovh.com/1.0',
    'https://api.us.ovhcloud.com/1.0',
  ];
  if (!allowedEndpoints.includes(endpoint)) return null;
  return {
    endpoint,
    appKey, appSecret, consumerKey,
    subsidiary: env.MICAHOST_OVH_SUBSIDIARY?.trim() || 'SG',
    allowOrder: envFlagOn(env, 'MICAHOST_OVH_ALLOW_ORDER'),
  };
}

export class OvhApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
    this.name = 'OvhApiError';
  }
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500 || this.status === 0;
  }
}

export interface OvhCartResult { cartId: string; itemId: number }
export interface OvhOrderResult { orderId: number; url?: string }
export interface OvhServerInfo { serviceName: string; ip: string; state: string; datacenter: string }
export interface OvhTask { id: number; status: string; function: string }

export interface OvhClient {
  readonly kind: 'mock' | 'http';
  createCart(planId: string, region: string, idempotencyKey: string): Promise<OvhCartResult>;
  checkoutCart(cartId: string, idempotencyKey: string): Promise<OvhOrderResult>;
  getOrder(orderId: number): Promise<{ orderId: number; status: string; serviceName?: string }>;
  listServers(): Promise<string[]>;
  getServer(serviceName: string): Promise<OvhServerInfo>;
  installOs(serviceName: string, template: string, hostname: string): Promise<OvhTask>;
  reboot(serviceName: string): Promise<OvhTask>;
  getTask(serviceName: string, taskId: number): Promise<OvhTask>;
  listIps(serviceName: string): Promise<string[]>;
  /** Reconcile a possibly-created order after a lost checkout response. */
  findOrderByIdempotencyKey?(idempotencyKey: string): Promise<OvhOrderResult | null>;
  /** Existing reinstall tasks, to adopt instead of re-issuing install. */
  listTasks?(serviceName: string): Promise<OvhTask[]>;
}

/** Mock deterministic cho test/dev — không gọi mạng, không tiêu tiền. */
export class MockOvhClient implements OvhClient {
  readonly kind = 'mock' as const;
  carts = new Map<string, OvhCartResult>();
  orders = new Map<string, OvhOrderResult>();
  calls: string[] = [];
  /** Bơm lỗi theo tên method cho test failure/retry. */
  failNext = new Map<string, Error>();
  delivered = true;

  private maybeFail(method: string) {
    this.calls.push(method);
    const err = this.failNext.get(method);
    if (err) { this.failNext.delete(method); throw err; }
  }
  async createCart(planId: string, region: string, idempotencyKey: string): Promise<OvhCartResult> {
    this.maybeFail('createCart');
    const existing = this.carts.get(idempotencyKey);
    if (existing) return existing;
    const cart = { cartId: `mock-cart-${this.carts.size + 1}`, itemId: this.carts.size + 1 };
    this.carts.set(idempotencyKey, cart);
    return cart;
  }
  async checkoutCart(cartId: string, idempotencyKey: string): Promise<OvhOrderResult> {
    this.maybeFail('checkoutCart');
    const existing = this.orders.get(idempotencyKey);
    if (existing) return existing;
    const order = { orderId: 900_000 + this.orders.size + 1 };
    this.orders.set(idempotencyKey, order);
    return order;
  }
  async getOrder(orderId: number) {
    this.maybeFail('getOrder');
    return this.delivered
      ? { orderId, status: 'delivered', serviceName: 'ns0000000.ip-203-0-113.example' }
      : { orderId, status: 'delivering' };
  }
  async listServers() { this.maybeFail('listServers'); return ['ns0000000.ip-203-0-113.example']; }
  async getServer(serviceName: string): Promise<OvhServerInfo> {
    this.maybeFail('getServer');
    return { serviceName, ip: '203.0.113.10', state: 'ok', datacenter: 'sgp' };
  }
  async installOs(): Promise<OvhTask> { this.maybeFail('installOs'); return { id: 1, status: 'done', function: 'installOs' }; }
  async reboot(): Promise<OvhTask> { this.maybeFail('reboot'); return { id: 2, status: 'done', function: 'hardReboot' }; }
  async getTask(_s: string, taskId: number): Promise<OvhTask> {
    this.maybeFail('getTask');
    return { id: taskId, status: 'done', function: 'installOs' };
  }
  async listIps() { this.maybeFail('listIps'); return ['203.0.113.10']; }
  async findOrderByIdempotencyKey(idempotencyKey: string) {
    this.maybeFail('findOrderByIdempotencyKey');
    return this.orders.get(idempotencyKey) ?? null;
  }
  async listTasks() { this.maybeFail('listTasks'); return []; }
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * HTTP client thật. Endpoint theo OVH API v1:
 * POST /order/cart, /order/cart/{id}/eco (thêm dedicated), /assign,
 * GET+POST /order/cart/{id}/checkout, GET /me/order/{id},
 * GET /dedicated/server[/{serviceName}], POST .../reinstall, .../reboot,
 * GET .../task/{id}, GET /ip?routedTo.serviceName=...
 * planCode thật phải tra từ GET /order/catalog/public/eco khi đặt —
 * mapping planId nội bộ → planCode chưa kiểm chứng nên để admin cấu hình
 * qua MICAHOST_OVH_PLAN_CODES (JSON), thiếu thì chặn đặt hàng.
 */
export class HttpOvhClient implements OvhClient {
  readonly kind = 'http' as const;
  constructor(
    private config: OvhApiConfig,
    private fetchFn: FetchFn = fetch,
    private planCodes: Record<string, string> = {},
    private nowSec: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  private async request<T>(method: string, path: string, bodyObj?: unknown): Promise<T> {
    const url = `${this.config.endpoint}${path}`;
    const body = bodyObj !== undefined && method !== 'GET' ? JSON.stringify(bodyObj) : '';
    const timestamp = this.nowSec();
    const signature = signOvhRequest(this.config.appSecret, this.config.consumerKey, method, url, body, timestamp);
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method,
        headers: {
          'X-Ovh-Application': this.config.appKey,
          'X-Ovh-Consumer': this.config.consumerKey,
          'X-Ovh-Timestamp': String(timestamp),
          'X-Ovh-Signature': signature,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body || undefined,
        // Never follow a redirect with X-Ovh-* credential headers
        // (fetch only strips Authorization cross-origin).
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new OvhApiError(0, 'network', `Không gọi được OVH API: ${err instanceof Error ? err.message : 'lỗi mạng'}`);
    }
    if (!res.ok) {
      const text = await readOvhBodyCapped(res, 64 * 1024).catch(() => '');
      let code = 'http_error';
      try { code = String((JSON.parse(text) as { errorCode?: string }).errorCode ?? code); } catch { /* giữ mặc định */ }
      throw new OvhApiError(res.status, code, `OVH API ${res.status} (${code}): ${text.slice(0, 200) || res.statusText}`);
    }
    if (res.status === 204) return undefined as T;
    return JSON.parse(await readOvhBodyCapped(res, 4 * 1024 * 1024)) as T;
  }

  async createCart(planId: string, region: string, idempotencyKey: string): Promise<OvhCartResult> {
    const planCode = this.planCodes[planId];
    if (!planCode) {
      throw new OvhApiError(400, 'plan_code_unmapped',
        `Chưa map planCode OVH cho ${planId} (MICAHOST_OVH_PLAN_CODES) — tra catalog eco trước khi đặt.`);
    }
    // H8 reconcile first: a previous attempt may have created the cart and
    // lost the response. The description carries our idempotency key.
    const existingCartId = await this.findCartByIdempotencyKey(idempotencyKey);
    const cart = existingCartId
      ? { cartId: existingCartId }
      : await this.request<{ cartId: string }>('POST', '/order/cart', {
        ovhSubsidiary: this.config.subsidiary,
        description: `micahost:${idempotencyKey}`,
      });
    await this.request('POST', `/order/cart/${cart.cartId}/assign`).catch((err) => {
      // Already-assigned carts error on re-assign; only that is ignorable.
      if (!(err instanceof OvhApiError) || err.status >= 500 || err.status === 0) throw err;
    });
    // Fail closed: a transient GET error must not look like an empty
    // cart — that added a SECOND dedicated server, and checkout then
    // paid for both.
    const existingItems = await this.request<number[]>('GET', `/order/cart/${cart.cartId}/item`);
    if ((existingItems?.length ?? 0) > 1) {
      throw new OvhApiError(409, 'cart_multi_item',
        `Giỏ OVH ${cart.cartId} có ${existingItems.length} item — dừng để tránh checkout mua trùng máy.`);
    }
    const reusedItem = existingItems?.length === 1;
    const item = reusedItem
      ? { itemId: existingItems[0] }
      : await this.request<{ itemId: number }>('POST', `/order/cart/${cart.cartId}/eco`, {
        planCode, duration: 'P1M', pricingMode: 'default', quantity: 1,
      });
    // Datacenter rejection (region sold out / wrong code) must abort:
    // swallowing it checked out a machine in the default datacenter.
    // On a reused item the configuration may already exist, so only
    // that retry path tolerates the duplicate-label error.
    await this.request('POST', `/order/cart/${cart.cartId}/item/${item.itemId}/configuration`, {
      label: 'dedicated_datacenter', value: region,
    }).catch((err) => { if (!reusedItem) throw err; });
    await this.request('POST', `/order/cart/${cart.cartId}/item/${item.itemId}/configuration`, {
      label: 'mica_idempotency_key', value: idempotencyKey,
    }).catch(() => undefined);
    return { cartId: cart.cartId, itemId: item.itemId };
  }

  async checkoutCart(cartId: string, _idempotencyKey: string): Promise<OvhOrderResult> {
    if (!this.config.allowOrder) {
      throw new OvhApiError(403, 'order_disabled',
        'Đặt hàng OVH đang bị khóa: cần MICAHOST_OVH_ALLOW_ORDER=1 và phê duyệt của chủ shop.');
    }
    // Never pay for a cart that does not contain exactly one machine.
    const items = await this.request<number[]>('GET', `/order/cart/${cartId}/item`);
    if ((items?.length ?? 0) !== 1) {
      throw new OvhApiError(409, 'cart_item_count',
        `Giỏ OVH ${cartId} có ${items?.length ?? 0} item, cần đúng 1 — không checkout.`);
    }
    await this.request('GET', `/order/cart/${cartId}/checkout`);
    const order = await this.request<{ orderId: number; url?: string }>(
      'POST', `/order/cart/${cartId}/checkout`, { autoPayWithPreferredPaymentMethod: false, waiveRetractationPeriod: false });
    return { orderId: order.orderId, url: order.url };
  }

  private async findCartByIdempotencyKey(idempotencyKey: string): Promise<string | null> {
    const cartIds = await this.request<string[]>('GET', '/order/cart');
    for (const cartId of (cartIds ?? []).slice(-50)) {
      const cart = await this.request<{ description?: string }>('GET', `/order/cart/${cartId}`)
        .catch(() => null);
      if (cart?.description === `micahost:${idempotencyKey}`) return cartId;
    }
    return null;
  }

  async findOrderByIdempotencyKey(idempotencyKey: string): Promise<OvhOrderResult | null> {
    const orderIds = await this.request<number[]>('GET', '/me/order');
    for (const orderId of (orderIds ?? []).slice(-20).reverse()) {
      const details = await this.request<Array<{ description?: string; domain?: string }>>(
        'GET', `/me/order/${orderId}/details`,
      ).catch(() => []);
      if ((details ?? []).some((d) => (d.description ?? '').includes(idempotencyKey))) {
        return { orderId };
      }
    }
    return null;
  }

  async getOrder(orderId: number) {
    const order = await this.request<{ orderId: number; status?: string }>('GET', `/me/order/${orderId}`);
    // H9: the delivered serviceName lives on the order details (domain),
    // not on the order itself.
    let serviceName: string | undefined;
    const details = await this.request<Array<{
      domain?: string; orderDetailType?: string; description?: string;
    }>>('GET', `/me/order/${orderId}/details`).catch(() => []);
    for (const detail of details ?? []) {
      const domain = (detail.domain ?? '').trim();
      if (domain && /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(domain)) {
        serviceName = domain;
        break;
      }
    }
    return { orderId, status: order.status ?? 'unknown', serviceName };
  }

  async listTasks(serviceName: string): Promise<OvhTask[]> {
    const ids = await this.request<number[]>(
      'GET', `/dedicated/server/${encodeURIComponent(serviceName)}/task`,
    ).catch(() => [] as number[]);
    const tasks: OvhTask[] = [];
    for (const id of (ids ?? []).slice(-10)) {
      const task = await this.getTask(serviceName, id).catch(() => null);
      if (task) tasks.push(task);
    }
    return tasks;
  }
  async listServers() { return this.request<string[]>('GET', '/dedicated/server'); }
  async getServer(serviceName: string): Promise<OvhServerInfo> {
    const s = await this.request<{ name: string; ip: string; state: string; datacenter: string }>(
      'GET', `/dedicated/server/${encodeURIComponent(serviceName)}`);
    return { serviceName: s.name, ip: s.ip, state: s.state, datacenter: s.datacenter };
  }
  async installOs(serviceName: string, template: string, hostname: string): Promise<OvhTask> {
    return this.request<OvhTask>('POST', `/dedicated/server/${encodeURIComponent(serviceName)}/reinstall`,
      { templateName: template, details: { hostname } });
  }
  async reboot(serviceName: string): Promise<OvhTask> {
    return this.request<OvhTask>('POST', `/dedicated/server/${encodeURIComponent(serviceName)}/reboot`);
  }
  async getTask(serviceName: string, taskId: number): Promise<OvhTask> {
    return this.request<OvhTask>('GET', `/dedicated/server/${encodeURIComponent(serviceName)}/task/${taskId}`);
  }
  async listIps(serviceName: string): Promise<string[]> {
    return this.request<string[]>('GET', `/ip?routedTo.serviceName=${encodeURIComponent(serviceName)}`);
  }
}

/** Chọn client: có config thật → HTTP; không → null (UI dùng mock ở dev). */
export function createOvhClient(env: Record<string, string | undefined> = process.env): OvhClient | null {
  const config = readOvhApiConfig(env);
  if (!config) return null;
  let planCodes: Record<string, string> = {};
  try { planCodes = JSON.parse(env.MICAHOST_OVH_PLAN_CODES ?? '{}') as Record<string, string>; } catch { planCodes = {}; }
  return new HttpOvhClient(config, fetch, planCodes);
}
