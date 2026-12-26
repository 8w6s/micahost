/**
 * Generic infrastructure provider interface.
 *
 * Micahost rents bare-metal / VM capacity from an upstream source and
 * turns each machine into a Mica Agent node. OVHcloud is the first
 * implementation; a manual node (admin-owned hardware) and future
 * providers plug into the same contract so provisioning, node
 * operations and admin UI never special-case one vendor.
 *
 * Money-moving calls (checkout) stay behind each provider's own
 * fail-closed guards (for OVH: MICAHOST_OVH_ALLOW_ORDER + mapped
 * plan codes). The interface only standardises the lifecycle:
 * quote -> cart -> checkout -> delivery poll -> OS install ->
 * machine ops (reboot/start/stop) -> IPs -> health -> terminate.
 */

export type ProviderKind = 'mock' | 'http' | 'manual';

export interface ProviderCapabilities {
  /** Can place a (paid) order through the API. */
  order: boolean;
  /** Can (re)install an OS image on the machine. */
  reinstall: boolean;
  reboot: boolean;
  /** VM-style power on. Bare metal usually cannot. */
  start: boolean;
  /** VM-style power off. Bare metal usually cannot. */
  stop: boolean;
  /** Can terminate/cancel the machine (stops billing) via API. */
  terminate: boolean;
  listIps: boolean;
}

export interface ProviderPlan {
  id: string;
  name: string;
  cpuCores: number;
  ramGb: number;
  diskGb: number;
  monthlyUsd: number;
  setupUsd: number;
  regions: string[];
  /** False = numbers not verified; never promise them to customers. */
  verified: boolean;
}

export interface ProviderQuote {
  providerId: string;
  planId: string;
  region: string;
  monthlyUsd: number;
  setupUsd: number;
  /** First invoice expectation: setup + first month, ex. tax. */
  firstMonthUsd: number;
  currency: 'USD';
  verified: boolean;
}

export interface OrderRequest {
  planId: string;
  region: string;
  nodeName: string;
  /** Stable per provisioning record; retries must reuse it. */
  idempotencyKey: string;
}

export interface CartRef {
  cartId: string;
  itemId?: number;
}

export interface OrderRef {
  orderId: string;
  url?: string;
}

export type DeliveryState = 'pending' | 'delivered' | 'failed' | 'unknown';

export interface DeliveryStatus {
  state: DeliveryState;
  /** Provider machine id (OVH serviceName) once known. */
  machineId?: string;
  rawStatus: string;
}

export interface MachineInfo {
  machineId: string;
  ip: string;
  /** Provider-reported state, normalised loosely (ok/installing/...). */
  state: string;
  datacenter: string;
  powerState: 'on' | 'off' | 'unknown';
}

export interface ProviderTask {
  taskId: string;
  status: string;
  fn: string;
}

export interface MachineHealth {
  ok: boolean;
  state: string;
  detail: string;
}

export interface TerminateResult {
  terminated: boolean;
  /** What the admin must still do by hand, if anything. */
  guidance: string;
}

export class ProviderError extends Error {
  constructor(
    public code: string,
    message: string,
    public retryable = false,
    public status?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** Capability the provider does not have (e.g. stop on bare metal).
 *  `guidance` tells the admin the manual alternative; billing-relevant
 *  guidance must say explicitly whether billing continues. */
export class ProviderUnsupportedError extends ProviderError {
  constructor(
    public capability: keyof ProviderCapabilities,
    public guidance: string,
  ) {
    super('unsupported', guidance, false);
    this.name = 'ProviderUnsupportedError';
  }
}

export interface InfraProvider {
  readonly id: string;
  readonly label: string;
  readonly kind: ProviderKind;
  readonly capabilities: ProviderCapabilities;

  listPlans(): ProviderPlan[];
  quote(planId: string, region: string): Promise<ProviderQuote>;

  createCart(request: OrderRequest): Promise<CartRef>;
  /** Spends real money on a real provider — provider guards apply. */
  checkout(cartId: string, idempotencyKey: string): Promise<OrderRef>;
  /** Find an order a previous checkout may have created (lost
   *  response). Null = none found; callers must fail closed rather
   *  than checkout again when a checkout was already attempted. */
  reconcileOrder(idempotencyKey: string): Promise<OrderRef | null>;

  pollDelivery(orderId: string): Promise<DeliveryStatus>;
  listMachines(): Promise<string[]>;
  getMachine(machineId: string): Promise<MachineInfo>;

  installOs(machineId: string, template: string, hostname: string): Promise<ProviderTask>;
  listTasks(machineId: string): Promise<ProviderTask[]>;
  getTask(machineId: string, taskId: string): Promise<ProviderTask>;

  reboot(machineId: string): Promise<ProviderTask>;
  start(machineId: string): Promise<ProviderTask>;
  stop(machineId: string): Promise<ProviderTask>;

  listIps(machineId: string): Promise<string[]>;
  health(machineId: string): Promise<MachineHealth>;

  /** Stop billing. Requires explicit confirmation; providers without
   *  an API path throw ProviderUnsupportedError with console guidance
   *  instead of pretending the machine is gone. */
  terminate(machineId: string, options: { confirm: boolean }): Promise<TerminateResult>;
}

export function assertTerminateConfirmed(confirm: boolean): void {
  if (!confirm) {
    throw new ProviderError(
      'terminate_unconfirmed',
      'Chưa xác nhận hủy máy: thao tác này dừng thanh toán và xóa dữ liệu trên máy.',
    );
  }
}
