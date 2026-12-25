import { randomBytes } from 'node:crypto';
import { database } from '../accounts';
import { saveInfraNode } from '../shop';
import { findOvhPlan, type OvhRegion } from './catalog';
import type { OvhClient } from './client';
import { normalizeOvhPricing, type OvhPricingConfig } from './pricing';

export type ProvisionState =
  | 'selected' | 'cart_created' | 'ordered' | 'awaiting_delivery'
  | 'installing_os' | 'bootstrapping_agent' | 'registering_node'
  | 'health_check' | 'ready' | 'failed';

export const PROVISION_STEPS: ProvisionState[] = [
  'selected', 'cart_created', 'ordered', 'awaiting_delivery',
  'installing_os', 'bootstrapping_agent', 'registering_node', 'health_check', 'ready',
];

export interface OvhProvisioning {
  id: string;
  planId: string;
  region: OvhRegion;
  nodeName: string;
  state: ProvisionState;
  failedFrom: ProvisionState | null;
  error: string;
  attempts: number;
  idempotencyKey: string;
  cartId: string;
  orderId: number | null;
  serviceName: string;
  ip: string;
  infraNodeId: string;
  /** Token agent chỉ hiện một lần qua bootstrap script; DB lưu để resume. */
  agentToken: string;
  mock: boolean;
  createdAt: number;
  updatedAt: number;
}

function ensureTable(): void {
  database().run(`CREATE TABLE IF NOT EXISTS ovh_provisioning (
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL,
    region TEXT NOT NULL,
    node_name TEXT NOT NULL,
    state TEXT NOT NULL,
    failed_from TEXT,
    error TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    idempotency_key TEXT NOT NULL UNIQUE,
    cart_id TEXT NOT NULL DEFAULT '',
    order_id INTEGER,
    service_name TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    infra_node_id TEXT NOT NULL DEFAULT '',
    agent_token TEXT NOT NULL DEFAULT '',
    mock INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
}

interface Row {
  id: string; plan_id: string; region: string; node_name: string; state: string;
  failed_from: string | null; error: string; attempts: number; idempotency_key: string;
  cart_id: string; order_id: number | null; service_name: string; ip: string;
  infra_node_id: string; agent_token: string; mock: number; created_at: number; updated_at: number;
}

const toProvisioning = (r: Row): OvhProvisioning => ({
  id: r.id, planId: r.plan_id, region: r.region as OvhRegion, nodeName: r.node_name,
  state: r.state as ProvisionState, failedFrom: r.failed_from as ProvisionState | null,
  error: r.error, attempts: r.attempts, idempotencyKey: r.idempotency_key,
  cartId: r.cart_id, orderId: r.order_id, serviceName: r.service_name, ip: r.ip,
  infraNodeId: r.infra_node_id, agentToken: r.agent_token, mock: r.mock === 1,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

export function createProvisioning(input: {
  planId: string; region: OvhRegion; nodeName: string; mock: boolean;
}): OvhProvisioning {
  ensureTable();
  const plan = findOvhPlan(input.planId);
  if (!plan) throw new Error(`Không có gói OVH ${input.planId}.`);
  const nodeName = input.nodeName.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48);
  if (!nodeName) throw new Error('Tên node không hợp lệ.');
  const now = Date.now();
  const row: Row = {
    id: crypto.randomUUID(), plan_id: plan.id, region: input.region, node_name: nodeName,
    state: 'selected', failed_from: null, error: '', attempts: 0,
    idempotency_key: `mica-ovh-${crypto.randomUUID()}`,
    cart_id: '', order_id: null, service_name: '', ip: '', infra_node_id: '',
    agent_token: randomBytes(32).toString('hex'), mock: input.mock ? 1 : 0,
    created_at: now, updated_at: now,
  };
  database().query(`INSERT INTO ovh_provisioning
    (id, plan_id, region, node_name, state, failed_from, error, attempts, idempotency_key,
     cart_id, order_id, service_name, ip, infra_node_id, agent_token, mock, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.plan_id, row.region, row.node_name, row.state, row.failed_from, row.error,
      row.attempts, row.idempotency_key, row.cart_id, row.order_id, row.service_name, row.ip,
      row.infra_node_id, row.agent_token, row.mock, row.created_at, row.updated_at);
  return toProvisioning(row);
}

export function getProvisioning(id: string): OvhProvisioning | null {
  ensureTable();
  const row = database().query<Row, [string]>('SELECT * FROM ovh_provisioning WHERE id = ?').get(id);
  return row ? toProvisioning(row) : null;
}

export function listProvisionings(limit = 50): OvhProvisioning[] {
  ensureTable();
  return database().query<Row, [number]>('SELECT * FROM ovh_provisioning ORDER BY created_at DESC LIMIT ?')
    .all(limit).map(toProvisioning);
}

function patch(id: string, fields: Partial<Row>): void {
  const entries = Object.entries(fields);
  if (!entries.length) return;
  const sql = `UPDATE ovh_provisioning SET ${entries.map(([k]) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`;
  database().query(sql).run(...entries.map(([, v]) => v as string | number | null), Date.now(), id);
}

/** Script bootstrap chạy trên node sau khi cài OS: Docker + Mica Agent + systemd. */
export function buildBootstrapScript(p: OvhProvisioning, agentSourceUrl = ''): string {
  return [
    '#!/usr/bin/env bash',
    `# Bootstrap Mica Agent cho node ${p.nodeName} (OVH ${p.planId} @ ${p.region})`,
    'set -euo pipefail',
    'export DEBIAN_FRONTEND=noninteractive',
    'apt-get update && apt-get install -y docker.io curl unzip ca-certificates',
    'systemctl enable --now docker',
    '# Bun runtime cho agent (một file agent.ts)',
    'curl -fsSL https://bun.sh/install | bash',
    'install -d -m 750 /opt/mica-agent /var/lib/mica-agent/servers',
    agentSourceUrl
      ? `curl -fsSL ${JSON.stringify(agentSourceUrl)} -o /opt/mica-agent/agent.ts`
      : '# TODO: copy agent/agent.ts từ repo micahost vào /opt/mica-agent/agent.ts',
    'cat > /etc/mica-agent.env <<ENV',
    `MICA_AGENT_TOKEN=${p.agentToken}`,
    'MICA_AGENT_PORT=9710',
    'MICA_AGENT_DATA_DIR=/var/lib/mica-agent/servers',
    'ENV',
    'chmod 600 /etc/mica-agent.env',
    'cat > /etc/systemd/system/mica-agent.service <<UNIT',
    '[Unit]',
    'Description=Mica Agent',
    'After=docker.service network-online.target',
    'Requires=docker.service',
    '[Service]',
    'EnvironmentFile=/etc/mica-agent.env',
    'ExecStart=/root/.bun/bin/bun /opt/mica-agent/agent.ts',
    'Restart=always',
    '[Install]',
    'WantedBy=multi-user.target',
    'UNIT',
    'systemctl daemon-reload && systemctl enable --now mica-agent',
    '# TODO production: đặt HTTPS reverse proxy (Caddy) trước cổng 9710, không mở HTTP trần.',
    'curl -fsS -H "Authorization: Bearer $MICA_AGENT_TOKEN" http://127.0.0.1:9710/v1/health || true',
  ].join('\n');
}

export interface AdvanceDeps {
  client: OvhClient;
  /** Kiểm tra sức khỏe agent; mock trả true. */
  healthCheck?: (p: OvhProvisioning) => Promise<boolean>;
  osTemplate?: string;
}

/**
 * Tiến một bước trong state machine; gọi lặp để chạy hết.
 * Idempotent: cart/order dùng idempotencyKey cố định của bản ghi nên
 * resume sau lỗi không tạo đơn trùng. Lỗi → state=failed + failedFrom,
 * retryProvisioning() đưa về đúng bước lỗi.
 */
export async function advanceProvisioning(id: string, deps: AdvanceDeps): Promise<OvhProvisioning> {
  const p = getProvisioning(id);
  if (!p) throw new Error('Không tìm thấy provisioning.');
  if (p.state === 'ready' || p.state === 'failed') return p;
  const plan = findOvhPlan(p.planId)!;
  try {
    switch (p.state) {
      case 'selected': {
        const cart = await deps.client.createCart(p.planId, p.region, p.idempotencyKey);
        patch(id, { cart_id: cart.cartId, state: 'cart_created', attempts: p.attempts + 1 });
        break;
      }
      case 'cart_created': {
        const order = await deps.client.checkoutCart(p.cartId, p.idempotencyKey);
        patch(id, { order_id: order.orderId, state: 'ordered', attempts: p.attempts + 1 });
        break;
      }
      case 'ordered':
        patch(id, { state: 'awaiting_delivery' });
        break;
      case 'awaiting_delivery': {
        const order = await deps.client.getOrder(p.orderId!);
        if (!order.serviceName) return p; // chưa giao, chờ lần advance sau
        const server = await deps.client.getServer(order.serviceName);
        patch(id, { service_name: server.serviceName, ip: server.ip, state: 'installing_os' });
        break;
      }
      case 'installing_os': {
        const task = await deps.client.installOs(p.serviceName, deps.osTemplate ?? 'debian12_64', p.nodeName);
        const done = await deps.client.getTask(p.serviceName, task.id);
        if (done.status !== 'done') return p;
        patch(id, { state: 'bootstrapping_agent' });
        break;
      }
      case 'bootstrapping_agent':
        // Bootstrap thật chạy qua SSH/cloud-init bằng buildBootstrapScript();
        // ở mock coi như xong. Không tự SSH khi chưa có khóa/ phê duyệt.
        patch(id, { state: 'registering_node' });
        break;
      case 'registering_node': {
        const node = saveInfraNode({
          name: p.nodeName, driver: 'mica-agent',
          endpoint: `https://${p.ip || p.nodeName}:9710`,
          authToken: p.agentToken,
          location: `OVH ${p.region.toUpperCase()}`,
          cpuCores: plan.cores, ramGb: plan.ramGb, diskGb: plan.diskGb,
        });
        patch(id, { infra_node_id: node.id, state: 'health_check' });
        break;
      }
      case 'health_check': {
        const ok = deps.healthCheck ? await deps.healthCheck(p) : deps.client.kind === 'mock';
        if (!ok) throw new Error('Mica Agent chưa phản hồi health check.');
        patch(id, { state: 'ready', error: '' });
        break;
      }
    }
  } catch (err) {
    patch(id, {
      state: 'failed', failed_from: p.state,
      error: err instanceof Error ? err.message : 'Lỗi không rõ',
      attempts: p.attempts + 1,
    });
  }
  return getProvisioning(id)!;
}

export async function runProvisioning(id: string, deps: AdvanceDeps, maxSteps = 20): Promise<OvhProvisioning> {
  let current = getProvisioning(id);
  if (!current) throw new Error('Không tìm thấy provisioning.');
  for (let i = 0; i < maxSteps && current.state !== 'ready' && current.state !== 'failed'; i++) {
    const next = await advanceProvisioning(id, deps);
    if (next.state === current.state && next.updatedAt === current.updatedAt) break; // đang chờ giao/cài
    current = next;
  }
  return current;
}

export function retryProvisioning(id: string): OvhProvisioning {
  const p = getProvisioning(id);
  if (!p) throw new Error('Không tìm thấy provisioning.');
  if (p.state !== 'failed' || !p.failedFrom) return p;
  patch(id, { state: p.failedFrom, failed_from: null, error: '' });
  return getProvisioning(id)!;
}

/* Cấu hình giá nguồn OVH (admin chỉnh, lưu shop_settings) */
const PRICING_KEY = 'ovh_source_pricing';

export function getOvhPricingConfig(): OvhPricingConfig {
  const row = database().query<{ value: string }, [string]>('SELECT value FROM shop_settings WHERE key = ?').get(PRICING_KEY);
  if (!row?.value) return normalizeOvhPricing(null);
  try { return normalizeOvhPricing(JSON.parse(row.value) as Partial<OvhPricingConfig>); }
  catch { return normalizeOvhPricing(null); }
}

export function saveOvhPricingConfig(partial: Partial<OvhPricingConfig>): OvhPricingConfig {
  const current = getOvhPricingConfig();
  const next = normalizeOvhPricing({ ...current, ...partial }, current);
  database().query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(PRICING_KEY, JSON.stringify(next), Date.now());
  return next;
}
