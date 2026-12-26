import { OVH_DEDICATED_PLANS, findOvhPlan } from '../ovh/catalog';
import { OvhApiError, createOvhClient, type OvhClient } from '../ovh/client';
import {
  ProviderError,
  ProviderUnsupportedError,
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
 * OVHcloud dedicated servers behind the generic provider interface.
 * All money guards live in the wrapped client (allowOrder flag,
 * mapped plan codes, cart/order reconcile) — this adapter adds no
 * new path around them.
 *
 * Bare metal has no VM-style start/stop and no verified API cancel
 * path in this codebase, so those capabilities are honestly false:
 * terminate explains the console steps and that billing continues
 * until the service is cancelled there. Never fake a termination.
 */
export class OvhProvider implements InfraProvider {
  readonly id = 'ovh';
  readonly label = 'OVHcloud';
  readonly kind: 'mock' | 'http';
  readonly capabilities = {
    order: true, reinstall: true, reboot: true,
    start: false, stop: false, terminate: false, listIps: true,
  };

  constructor(private client: OvhClient) {
    this.kind = client.kind;
  }

  get mock(): boolean {
    return this.client.kind === 'mock';
  }

  listPlans(): ProviderPlan[] {
    return OVH_DEDICATED_PLANS.map((plan) => ({
      id: plan.id, name: plan.name,
      cpuCores: plan.cores, ramGb: plan.ramGb, diskGb: plan.diskGb,
      monthlyUsd: plan.monthlyUsd, setupUsd: plan.setupUsd,
      regions: [...plan.apacRegions], verified: plan.verified,
    }));
  }

  async quote(planId: string, region: string): Promise<ProviderQuote> {
    const plan = findOvhPlan(planId);
    if (!plan) throw new ProviderError('plan_not_found', `Không có gói OVH ${planId}.`);
    return {
      providerId: this.id, planId, region,
      monthlyUsd: plan.monthlyUsd, setupUsd: plan.setupUsd,
      firstMonthUsd: plan.monthlyUsd + plan.setupUsd,
      currency: 'USD', verified: plan.verified,
    };
  }

  private wrap<T>(promise: Promise<T>): Promise<T> {
    return promise.catch((err: unknown) => {
      if (err instanceof OvhApiError) {
        throw new ProviderError(err.code, err.message, err.retryable, err.status);
      }
      throw err;
    });
  }

  async createCart(request: OrderRequest): Promise<CartRef> {
    return this.wrap(this.client.createCart(request.planId, request.region, request.idempotencyKey));
  }

  async checkout(cartId: string, idempotencyKey: string): Promise<OrderRef> {
    const order = await this.wrap(this.client.checkoutCart(cartId, idempotencyKey));
    return { orderId: String(order.orderId), url: order.url };
  }

  async reconcileOrder(idempotencyKey: string): Promise<OrderRef | null> {
    if (!this.client.findOrderByIdempotencyKey) return null;
    const found = await this.wrap(this.client.findOrderByIdempotencyKey(idempotencyKey));
    return found ? { orderId: String(found.orderId), url: found.url } : null;
  }

  async pollDelivery(orderId: string): Promise<DeliveryStatus> {
    const order = await this.wrap(this.client.getOrder(Number(orderId)));
    const delivered = Boolean(order.serviceName)
      || /delivered|complete/i.test(order.status);
    return {
      state: order.serviceName ? 'delivered' : delivered ? 'unknown' : 'pending',
      machineId: order.serviceName,
      rawStatus: order.status,
    };
  }

  async listMachines(): Promise<string[]> {
    return this.wrap(this.client.listServers());
  }

  async getMachine(machineId: string): Promise<MachineInfo> {
    const server = await this.wrap(this.client.getServer(machineId));
    return {
      machineId: server.serviceName, ip: server.ip, state: server.state,
      datacenter: server.datacenter,
      powerState: server.state === 'ok' ? 'on' : 'unknown',
    };
  }

  async installOs(machineId: string, template: string, hostname: string): Promise<ProviderTask> {
    const task = await this.wrap(this.client.installOs(machineId, template, hostname));
    return { taskId: String(task.id), status: task.status, fn: task.function };
  }

  async listTasks(machineId: string): Promise<ProviderTask[]> {
    if (!this.client.listTasks) return [];
    const tasks = await this.wrap(this.client.listTasks(machineId));
    return tasks.map((t) => ({ taskId: String(t.id), status: t.status, fn: t.function }));
  }

  async getTask(machineId: string, taskId: string): Promise<ProviderTask> {
    const task = await this.wrap(this.client.getTask(machineId, Number(taskId)));
    return { taskId: String(task.id), status: task.status, fn: task.function };
  }

  async reboot(machineId: string): Promise<ProviderTask> {
    const task = await this.wrap(this.client.reboot(machineId));
    return { taskId: String(task.id), status: task.status, fn: task.function };
  }

  async start(_machineId: string): Promise<ProviderTask> {
    throw new ProviderUnsupportedError('start',
      'Máy vật lý OVH không có start kiểu VM: máy luôn bật, chỉ reboot/reinstall/rescue được. '
      + 'Nếu máy không phản hồi, dùng reboot hoặc rescue mode trên OVH console.');
  }

  async stop(_machineId: string): Promise<ProviderTask> {
    throw new ProviderUnsupportedError('stop',
      'Máy vật lý OVH không có stop kiểu VM và tắt máy cũng không dừng tính phí. '
      + 'Muốn ngừng trả tiền phải hủy dịch vụ trên OVH console.');
  }

  async listIps(machineId: string): Promise<string[]> {
    return this.wrap(this.client.listIps(machineId));
  }

  async health(machineId: string): Promise<MachineHealth> {
    const machine = await this.getMachine(machineId);
    return {
      ok: machine.state === 'ok',
      state: machine.state,
      detail: machine.state === 'ok'
        ? `OVH báo máy ${machine.machineId} trạng thái ok tại ${machine.datacenter}.`
        : `OVH báo máy ${machine.machineId} trạng thái ${machine.state} tại ${machine.datacenter}.`,
    };
  }

  async terminate(machineId: string, options: { confirm: boolean }): Promise<TerminateResult> {
    assertTerminateConfirmed(options.confirm);
    throw new ProviderUnsupportedError('terminate',
      `Chưa có đường hủy qua API đã kiểm chứng cho máy OVH ${machineId}. `
      + 'Hủy thủ công trên OVH console (Billing → Services → máy này → Cancel/Terminate, '
      + 'tắt auto-renew), rồi tắt node trong panel. '
      + 'QUAN TRỌNG: OVH vẫn tính phí cho tới khi hủy xong trên console — '
      + 'xóa node trong panel không dừng hóa đơn.');
  }
}

/** Real OVH provider when env keys exist, else null (UI runs mock). */
export function createOvhProvider(
  env: Record<string, string | undefined> = process.env,
): OvhProvider | null {
  const client = createOvhClient(env);
  return client ? new OvhProvider(client) : null;
}
