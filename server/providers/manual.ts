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
 * Admin-owned / manually registered node behind the same interface.
 * There is no upstream order: the admin supplies the machine, installs
 * Docker + Mica Agent (bootstrap script) and registers the node —
 * the flow that already exists in Admin → Infrastructure. This
 * adapter makes that path a first-class provider so lifecycle UI and
 * health checks treat it uniformly, while power/OS operations stay
 * honestly unsupported (no API to drive them).
 */
export interface ManualMachine {
  machineId: string;
  ip: string;
  datacenter?: string;
}

export class ManualProvider implements InfraProvider {
  readonly id = 'manual';
  readonly label = 'Manual node';
  readonly kind = 'manual' as const;
  readonly capabilities = {
    order: false, reinstall: false, reboot: false,
    start: false, stop: false, terminate: false, listIps: true,
  };

  constructor(
    private machine: ManualMachine | null = null,
    private agentHealth?: () => Promise<MachineHealth>,
  ) {}

  listPlans(): ProviderPlan[] {
    return [{
      id: 'manual-node', name: 'Manual node',
      cpuCores: 0, ramGb: 0, diskGb: 0,
      monthlyUsd: 0, setupUsd: 0, regions: [], verified: true,
    }];
  }

  async quote(planId: string, region: string): Promise<ProviderQuote> {
    if (planId !== 'manual-node') {
      throw new ProviderError('plan_not_found', `Không có gói manual ${planId}.`);
    }
    return {
      providerId: this.id, planId, region,
      monthlyUsd: 0, setupUsd: 0, firstMonthUsd: 0,
      currency: 'USD', verified: true,
    };
  }

  async createCart(request: OrderRequest): Promise<CartRef> {
    // No purchase: the "cart" is just the admin's intent record.
    return { cartId: `manual:${request.idempotencyKey}` };
  }

  async checkout(_cartId: string, idempotencyKey: string): Promise<OrderRef> {
    return { orderId: `manual:${idempotencyKey}` };
  }

  async reconcileOrder(idempotencyKey: string): Promise<OrderRef | null> {
    return { orderId: `manual:${idempotencyKey}` };
  }

  async pollDelivery(_orderId: string): Promise<DeliveryStatus> {
    return this.machine
      ? { state: 'delivered', machineId: this.machine.machineId, rawStatus: 'manual' }
      : { state: 'pending', rawStatus: 'awaiting-admin-machine' };
  }

  async listMachines(): Promise<string[]> {
    return this.machine ? [this.machine.machineId] : [];
  }

  async getMachine(machineId: string): Promise<MachineInfo> {
    if (!this.machine || this.machine.machineId !== machineId) {
      throw new ProviderError('machine_not_found', `Không có máy manual ${machineId}.`, false, 404);
    }
    return {
      machineId, ip: this.machine.ip, state: 'manual',
      datacenter: this.machine.datacenter ?? 'manual', powerState: 'unknown',
    };
  }

  private unsupported(capability: 'reinstall' | 'reboot' | 'start' | 'stop'): never {
    throw new ProviderUnsupportedError(capability,
      'Node manual không có API điều khiển máy: thao tác trực tiếp trên máy '
      + '(SSH/console của nhà cung cấp), panel chỉ quản lý Mica Agent trên đó.');
  }

  async installOs(): Promise<ProviderTask> { return this.unsupported('reinstall'); }
  async listTasks(): Promise<ProviderTask[]> { return []; }
  async getTask(_machineId: string, taskId: string): Promise<ProviderTask> {
    return { taskId, status: 'done', fn: 'manual' };
  }
  async reboot(): Promise<ProviderTask> { return this.unsupported('reboot'); }
  async start(): Promise<ProviderTask> { return this.unsupported('start'); }
  async stop(): Promise<ProviderTask> { return this.unsupported('stop'); }

  async listIps(machineId: string): Promise<string[]> {
    const machine = await this.getMachine(machineId);
    return machine.ip ? [machine.ip] : [];
  }

  async health(machineId: string): Promise<MachineHealth> {
    if (this.agentHealth) return this.agentHealth();
    const machine = await this.getMachine(machineId);
    return {
      ok: false, state: machine.state,
      detail: 'Node manual: sức khỏe đo qua Mica Agent health probe, không qua provider.',
    };
  }

  async terminate(_machineId: string, options: { confirm: boolean }): Promise<TerminateResult> {
    assertTerminateConfirmed(options.confirm);
    throw new ProviderUnsupportedError('terminate',
      'Node manual do admin sở hữu: tắt/xóa node trong panel và tự hủy máy '
      + 'ở nhà cung cấp của máy đó. Panel không dừng được hóa đơn bên ngoài.');
  }
}
