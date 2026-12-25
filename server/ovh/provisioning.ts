import { randomBytes } from 'node:crypto';
import { database } from '../accounts';
import { saveInfraNode } from '../shop';
import { findOvhPlan, type OvhRegion } from './catalog';
import { OvhApiError, type OvhClient } from './client';
import { normalizeOvhPricing, type OvhPricingConfig } from './pricing';
import { decryptSecret, encryptSecret, isEncryptedSecret } from '../secret-box';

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
  installTaskId: number | null;
  checkoutAttemptedAt: number | null;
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
  const columns = new Set(
    database().query<{ name: string }, []>('PRAGMA table_info(ovh_provisioning)').all().map((r) => r.name),
  );
  const addColumn = (name: string, ddl: string) => {
    if (!columns.has(name)) database().run(`ALTER TABLE ovh_provisioning ADD COLUMN ${ddl}`);
  };
  addColumn('claim_token', "claim_token TEXT NOT NULL DEFAULT ''");
  addColumn('claim_expires_at', 'claim_expires_at INTEGER NOT NULL DEFAULT 0');
  addColumn('install_task_id', 'install_task_id INTEGER');
  addColumn('checkout_attempted_at', 'checkout_attempted_at INTEGER');
  addColumn('known_servers', "known_servers TEXT NOT NULL DEFAULT '[]'");
  // L4: encrypt legacy plaintext agent tokens in place (once per DB).
  const db = database();
  if (!tokenSweepDoneFor.has(db)) {
    tokenSweepDoneFor.add(db);
    const rows = db.query<{ id: string; agent_token: string }, []>(
      "SELECT id, agent_token FROM ovh_provisioning WHERE agent_token <> ''",
    ).all();
    for (const row of rows) {
      if (!isEncryptedSecret(row.agent_token)) {
        db.query('UPDATE ovh_provisioning SET agent_token = ? WHERE id = ?')
          .run(encryptSecret(row.agent_token, `ovh-provisioning:${row.id}`), row.id);
      }
    }
  }
}

const tokenSweepDoneFor = new WeakSet<object>();

interface Row {
  id: string; plan_id: string; region: string; node_name: string; state: string;
  failed_from: string | null; error: string; attempts: number; idempotency_key: string;
  cart_id: string; order_id: number | null; service_name: string; ip: string;
  infra_node_id: string; agent_token: string; mock: number; created_at: number; updated_at: number;
  claim_token?: string; claim_expires_at?: number; install_task_id?: number | null;
  checkout_attempted_at?: number | null; known_servers?: string;
}

const toProvisioning = (r: Row): OvhProvisioning => ({
  id: r.id, planId: r.plan_id, region: r.region as OvhRegion, nodeName: r.node_name,
  state: r.state as ProvisionState, failedFrom: r.failed_from as ProvisionState | null,
  error: r.error, attempts: r.attempts, idempotencyKey: r.idempotency_key,
  cartId: r.cart_id, orderId: r.order_id, serviceName: r.service_name, ip: r.ip,
  infraNodeId: r.infra_node_id,
  agentToken: r.agent_token ? decryptSecret(r.agent_token, `ovh-provisioning:${r.id}`) : '',
  mock: r.mock === 1,
  installTaskId: r.install_task_id ?? null,
  checkoutAttemptedAt: r.checkout_attempted_at ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

export function createProvisioning(input: {
  planId: string; region: OvhRegion; nodeName: string; mock: boolean;
}): OvhProvisioning {
  ensureTable();
  const plan = findOvhPlan(input.planId);
  if (!plan) throw new Error(`Không có gói OVH ${input.planId}.`);
  // L4: form tampering must not order unverified SYS or VPS plans through
  // the dedicated-node provisioning path, nor a region the plan isn't
  // verified to sell in.
  if (plan.family === 'vps') {
    throw new Error(`Gói ${plan.name} là VPS, không dùng cho provisioning node game dedicated.`);
  }
  if (!plan.verified) {
    throw new Error(`Gói ${plan.name} chưa kiểm chứng, không đặt qua provisioning tự động.`);
  }
  if (!plan.apacRegions.includes(input.region)) {
    throw new Error(`Gói ${plan.name} chưa xác nhận bán ở region ${input.region}.`);
  }
  const nodeName = input.nodeName.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48);
  if (!nodeName) throw new Error('Tên node không hợp lệ.');
  const now = Date.now();
  const provisioningId = crypto.randomUUID();
  const row: Row = {
    id: provisioningId, plan_id: plan.id, region: input.region, node_name: nodeName,
    state: 'selected', failed_from: null, error: '', attempts: 0,
    idempotency_key: `mica-ovh-${crypto.randomUUID()}`,
    cart_id: '', order_id: null, service_name: '', ip: '', infra_node_id: '',
    // L4: encrypted at rest; toProvisioning decrypts for bootstrap/register.
    agent_token: encryptSecret(randomBytes(32).toString('hex'), `ovh-provisioning:${provisioningId}`),
    mock: input.mock ? 1 : 0,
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
export const BOOTSTRAP_BUN_VERSION = '1.4.5';

export function buildBootstrapScript(
  p: OvhProvisioning,
  agentSourceUrl = '',
  bunVersion: string = BOOTSTRAP_BUN_VERSION,
): string {
  if (!/^\d+\.\d+\.\d+$/.test(bunVersion)) throw new Error('invalid Bun version pin');
  return [
    '#!/usr/bin/env bash',
    `# Bootstrap Mica Agent cho node ${p.nodeName} (OVH ${p.planId} @ ${p.region})`,
    'set -euo pipefail',
    'export DEBIAN_FRONTEND=noninteractive',
    'apt-get update && apt-get install -y docker.io curl unzip ca-certificates',
    'systemctl enable --now docker',
    '# Bun runtime cho agent: installer tải về file rồi chạy bản pin, không pipe-to-bash latest.',
    'curl -fsSL https://bun.sh/install -o /tmp/bun-install.sh',
    `bash /tmp/bun-install.sh "bun-v${bunVersion}"`,
    'rm -f /tmp/bun-install.sh',
    'install -d -m 750 /opt/mica-agent /var/lib/mica-agent/servers',
    agentSourceUrl
      ? `curl -fsSL ${JSON.stringify(agentSourceUrl)} -o /opt/mica-agent/agent.ts`
      : '# TODO: copy agent/agent.ts từ repo micahost vào /opt/mica-agent/agent.ts',
    "cat > /etc/mica-agent.env <<'ENV'",
    `MICA_AGENT_TOKEN=${p.agentToken}`,
    '# L4: agent chỉ nghe loopback; Caddy HTTPS (443) là cửa duy nhất từ panel.',
    'MICA_AGENT_HOST=127.0.0.1',
    'MICA_AGENT_PORT=9710',
    'MICA_AGENT_DATA_DIR=/var/lib/mica-agent/servers',
    'ENV',
    'chmod 600 /etc/mica-agent.env',
    "cat > /etc/systemd/system/mica-agent.service <<'UNIT'",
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
    '# Bắt buộc trước khi bật node: Caddy HTTPS trên 443 reverse_proxy 127.0.0.1:9710',
    '# (hostname thật + chứng chỉ), rồi sửa endpoint node trong panel thành https://<hostname>.',
    '# Không mở 9710 ra ngoài; node đăng ký ở trạng thái tắt cho tới khi admin bật.',
    'set -a; . /etc/mica-agent.env; set +a',
    'curl -fsS -H "Authorization: Bearer $MICA_AGENT_TOKEN" http://127.0.0.1:9710/v1/health',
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
const inFlight = new Set<string>();

export async function advanceProvisioning(id: string, deps: AdvanceDeps): Promise<OvhProvisioning> {
  const initial = getProvisioning(id);
  if (!initial) throw new Error('Không tìm thấy provisioning.');
  if (initial.state === 'ready' || initial.state === 'failed') return initial;
  // H8 single-flight: in-process set + DB claim CAS so two staff/processes
  // cannot advance (and double-order) the same provisioning concurrently.
  if (inFlight.has(id)) return initial;
  const claimToken = crypto.randomUUID();
  const now = Date.now();
  const claimed = database().query(
    `UPDATE ovh_provisioning SET claim_token = ?, claim_expires_at = ?
     WHERE id = ? AND claim_expires_at <= ?`,
  ).run(claimToken, now + 5 * 60_000, id, now);
  if (claimed.changes !== 1) return getProvisioning(id)!;
  inFlight.add(id);
  try {
    return await advanceClaimed(id, deps);
  } finally {
    inFlight.delete(id);
    database().query(
      "UPDATE ovh_provisioning SET claim_token = '', claim_expires_at = 0 WHERE id = ? AND claim_token = ?",
    ).run(id, claimToken);
  }
}

async function advanceClaimed(id: string, deps: AdvanceDeps): Promise<OvhProvisioning> {
  const p = getProvisioning(id);
  if (!p) throw new Error('Không tìm thấy provisioning.');
  if (p.state === 'ready' || p.state === 'failed') return p;
  const plan = findOvhPlan(p.planId)!;
  try {
    switch (p.state) {
      case 'selected': {
        // Snapshot existing servers so delivery can be resolved by diff (H9).
        const known = await deps.client.listServers().catch(() => [] as string[]);
        patch(id, { known_servers: JSON.stringify(known) });
        const cart = p.cartId
          ? { cartId: p.cartId, itemId: 0 }
          : await deps.client.createCart(p.planId, p.region, p.idempotencyKey);
        patch(id, { cart_id: cart.cartId, state: 'cart_created', attempts: p.attempts + 1 });
        break;
      }
      case 'cart_created': {
        if (p.checkoutAttemptedAt && !p.orderId) {
          // A previous checkout may have succeeded with a lost response.
          // Reconcile; never blindly checkout again (duplicate paid order).
          const found = deps.client.findOrderByIdempotencyKey
            ? await deps.client.findOrderByIdempotencyKey(p.idempotencyKey).catch(() => null)
            : null;
          if (!found) {
            throw new Error(
              'Checkout OVH trước đó có thể đã thành công nhưng mất phản hồi; '
              + 'không tự checkout lại để tránh đơn trùng. Kiểm tra đơn trên OVH rồi đối soát thủ công.',
            );
          }
          patch(id, { order_id: found.orderId, state: 'ordered', attempts: p.attempts + 1 });
          break;
        }
        // Persist intent BEFORE the money-moving call.
        patch(id, { checkout_attempted_at: Date.now() });
        let order;
        try {
          order = await deps.client.checkoutCart(p.cartId, p.idempotencyKey);
        } catch (err) {
          // A definite HTTP rejection means no order was created: safe retry.
          // Network/ambiguous errors keep the attempted flag (fail closed).
          if (err instanceof OvhApiError && err.status >= 400) {
            patch(id, { checkout_attempted_at: null });
          }
          throw err;
        }
        patch(id, { order_id: order.orderId, state: 'ordered', attempts: p.attempts + 1 });
        break;
      }
      case 'ordered':
        patch(id, { state: 'awaiting_delivery' });
        break;
      case 'awaiting_delivery': {
        const order = await deps.client.getOrder(p.orderId!);
        let serviceName = order.serviceName;
        if (!serviceName) {
          // Fallback: diff against the pre-order server snapshot.
          const row = database().query<{ known_servers: string }, [string]>(
            'SELECT known_servers FROM ovh_provisioning WHERE id = ?',
          ).get(id);
          let known: string[] = [];
          try { known = JSON.parse(row?.known_servers ?? '[]') as string[]; } catch { known = []; }
          const current = await deps.client.listServers().catch(() => [] as string[]);
          const fresh = current.filter((name) => !known.includes(name));
          if (fresh.length === 1) serviceName = fresh[0];
        }
        if (!serviceName) return p; // chưa giao, chờ lần advance sau
        const server = await deps.client.getServer(serviceName);
        patch(id, { service_name: server.serviceName, ip: server.ip, state: 'installing_os' });
        break;
      }
      case 'installing_os': {
        // H9: persist the install task and poll it; never re-issue reinstall.
        let taskId = p.installTaskId;
        if (!taskId) {
          const existing = deps.client.listTasks
            ? await deps.client.listTasks(p.serviceName).catch(() => [])
            : [];
          const inProgress = existing.find((t) =>
            /install|reinstall/i.test(t.function) && !['done', 'error', 'cancelled'].includes(t.status));
          if (inProgress) {
            taskId = inProgress.id;
          } else {
            const task = await deps.client.installOs(p.serviceName, deps.osTemplate ?? 'debian12_64', p.nodeName);
            taskId = task.id;
          }
          patch(id, { install_task_id: taskId });
        }
        const done = await deps.client.getTask(p.serviceName, taskId);
        if (done.status === 'error' || done.status === 'cancelled') {
          patch(id, { install_task_id: null });
          throw new Error(`Cài OS trên OVH thất bại (task ${taskId}: ${done.status}).`);
        }
        if (done.status !== 'done') return getProvisioning(id)!;
        patch(id, { state: 'bootstrapping_agent' });
        break;
      }
      case 'bootstrapping_agent':
        patch(id, { state: 'registering_node' });
        break;
      case 'registering_node': {
        // L4: always register DISABLED. Mock nodes (TEST-NET IP) must never
        // be picked by placement; real nodes stay off until admin puts
        // Caddy HTTPS on 443 with a real hostname and enables the node.
        const node = saveInfraNode({
          name: p.mock ? `${p.nodeName} (mock)` : p.nodeName,
          driver: 'mica-agent',
          endpoint: `https://${p.nodeName}`,
          authToken: p.agentToken,
          location: `OVH ${p.region.toUpperCase()}`,
          cpuCores: plan.cores, ramGb: plan.ramGb, diskGb: plan.diskGb,
          enabled: false,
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
