import {
  ProviderError,
  assertTerminateConfirmed,
  type CartRef,
  type DeliveryStatus,
  type InfraProvider,
  type MachineHealth,
  type MachineInfo,
  type OrderRef,
  type OrderRequest,
  type ProviderPlan,
  type ProviderQuote,
  type ProviderTask,
  type TerminateResult,
} from './types';

/**
 * Deterministic in-memory provider for tests and admin demos.
 * Never touches the network, never spends money. Mirrors the OVH
 * plan shape so the provisioning state machine exercises identical
 * paths; unlike bare metal it supports start/stop/terminate so the
 * generic node-ops UI can be exercised end to end.
 */
export class MockProvider implements InfraProvider {
  readonly id = 'mock';
  readonly label = 'Mock provider';
  readonly kind = 'mock' as const;
  readonly capabilities = {
    order: true, reinstall: true, reboot: true,
    start: true, stop: true, terminate: true, listIps: true,
  };

  carts = new Map<string, CartRef>();
  orders = new Map<string, OrderRef>();
  calls: string[] = [];
  /** Inject a failure for the next call of a method (tests). */
  failNext = new Map<string, Error>();
  delivered = true;
  powerState: 'on' | 'off' = 'on';
  terminated = false;
  readonly machineId = 'mock-node-1.example';
  readonly ip = '203.0.113.10';

  private maybeFail(method: string): void {
    this.calls.push(method);
    const err = this.failNext.get(method);
    if (err) {
      this.failNext.delete(method);
      throw err;
    }
  }

  listPlans(): ProviderPlan[] {
    return [{
      id: 'rise-game-1', name: 'Rise-Game-1 (mock)',
      cpuCores: 6, ramGb: 32, diskGb: 512,
      monthlyUsd: 72, setupUsd: 72,
      regions: ['sgp', 'syd', 'ynm'], verified: true,
    }];
  }

  async quote(planId: string, region: string): Promise<ProviderQuote> {
    this.maybeFail('quote');
    const plan = this.listPlans().find((p) => p.id === planId);
    if (!plan) throw new ProviderError('plan_not_found', `Không có gói ${planId}.`);
    return {
      providerId: this.id, planId, region,
      monthlyUsd: plan.monthlyUsd, setupUsd: plan.setupUsd,
      firstMonthUsd: plan.monthlyUsd + plan.setupUsd,
      currency: 'USD', verified: plan.verified,
    };
  }

  async createCart(request: OrderRequest): Promise<CartRef> {
    this.maybeFail('createCart');
    const existing = this.carts.get(request.idempotencyKey);
    if (existing) return existing;
    const cart = { cartId: `mock-cart-${this.carts.size + 1}`, itemId: this.carts.size + 1 };
    this.carts.set(request.idempotencyKey, cart);
    return cart;
  }

  async checkout(_cartId: string, idempotencyKey: string): Promise<OrderRef> {
    this.maybeFail('checkout');
    const existing = this.orders.get(idempotencyKey);
    if (existing) return existing;
    const order = { orderId: String(900_001 + this.orders.size) };
    this.orders.set(idempotencyKey, order);
    return order;
  }

  async reconcileOrder(idempotencyKey: string): Promise<OrderRef | null> {
    this.maybeFail('reconcileOrder');
    return this.orders.get(idempotencyKey) ?? null;
  }

  async pollDelivery(_orderId: string): Promise<DeliveryStatus> {
    this.maybeFail('pollDelivery');
    return this.delivered
      ? { state: 'delivered', machineId: this.machineId, rawStatus: 'delivered' }
      : { state: 'pending', rawStatus: 'delivering' };
  }

  async listMachines(): Promise<string[]> {
    this.maybeFail('listMachines');
    return this.terminated ? [] : [this.machineId];
  }

  async getMachine(machineId: string): Promise<MachineInfo> {
    this.maybeFail('getMachine');
    if (this.terminated) {
      throw new ProviderError('machine_gone', `Máy ${machineId} đã bị hủy.`, false, 404);
    }
    return {
      machineId, ip: this.ip,
      state: this.powerState === 'on' ? 'ok' : 'stopped',
      datacenter: 'sgp', powerState: this.powerState,
    };
  }

  async installOs(_machineId: string, _template: string, _hostname: string): Promise<ProviderTask> {
    this.maybeFail('installOs');
    return { taskId: '1', status: 'done', fn: 'installOs' };
  }

  async listTasks(_machineId: string): Promise<ProviderTask[]> {
    this.maybeFail('listTasks');
    return [];
  }

  async getTask(_machineId: string, taskId: string): Promise<ProviderTask> {
    this.maybeFail('getTask');
    return { taskId, status: 'done', fn: 'installOs' };
  }

  async reboot(_machineId: string): Promise<ProviderTask> {
    this.maybeFail('reboot');
    this.powerState = 'on';
    return { taskId: '2', status: 'done', fn: 'hardReboot' };
  }

  async start(_machineId: string): Promise<ProviderTask> {
    this.maybeFail('start');
    this.powerState = 'on';
    return { taskId: '3', status: 'done', fn: 'start' };
  }

  async stop(_machineId: string): Promise<ProviderTask> {
    this.maybeFail('stop');
    this.powerState = 'off';
    return { taskId: '4', status: 'done', fn: 'stop' };
  }

  async listIps(_machineId: string): Promise<string[]> {
    this.maybeFail('listIps');
    return [this.ip];
  }

  async health(machineId: string): Promise<MachineHealth> {
    this.maybeFail('health');
    const machine = await this.getMachine(machineId);
    return {
      ok: machine.powerState === 'on',
      state: machine.state,
      detail: machine.powerState === 'on' ? 'Máy đang bật (mock).' : 'Máy đang tắt (mock).',
    };
  }

  async terminate(_machineId: string, options: { confirm: boolean }): Promise<TerminateResult> {
    this.maybeFail('terminate');
    assertTerminateConfirmed(options.confirm);
    this.terminated = true;
    this.powerState = 'off';
    return { terminated: true, guidance: 'Máy mock đã hủy; không còn tính phí.' };
  }
}
