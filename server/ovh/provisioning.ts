import { randomBytes } from 'node:crypto';
import { database } from '../accounts';
import { clampLimit } from '../pagination';
import { getInfraNode, getInfraNodeWithToken, saveInfraNode, type InfraNode, type InfraNodePublic } from '../shop';
import { recordAdminAudit } from '../shop/coupons-audit';
import { OvhProvider } from '../providers/ovh';
import {
  ProviderError,
  type InfraProvider,
} from '../providers/types';
import { findOvhPlan, type OvhRegion } from './catalog';
import { OvhApiError, type OvhClient } from './client';
import { normalizeOvhPricing, type OvhPricingConfig } from './pricing';
import { decryptSecret, encryptSecret, isEncryptedSecret } from '../secret-box';

export type ProvisionState =
  | 'selected' | 'cart_created' | 'ordered' | 'awaiting_delivery'
  | 'installing_os' | 'bootstrapping_agent' | 'registering_node'
  | 'health_check' | 'ready' | 'failed' | 'cancelled';

export const PROVISION_STEPS: ProvisionState[] = [
  'selected', 'cart_created', 'ordered', 'awaiting_delivery',
  'installing_os', 'bootstrapping_agent', 'registering_node', 'health_check', 'ready',
];

export interface OvhProvisioning {
  id: string;
  /** Infra provider id ('ovh' | 'mock' | 'manual' | future). */
  providerId: string;
  planId: string;
  region: string;
  nodeName: string;
  state: ProvisionState;
  failedFrom: ProvisionState | null;
  error: string;
  attempts: number;
  idempotencyKey: string;
  cartId: string;
  orderId: number | null;
  /** Provider order reference (OVH numeric id as string, or generic). */
  orderRef: string;
  /** Quote snapshot at creation, ex. tax; null on legacy rows. */
  quoteMonthlyUsd: number | null;
  quoteSetupUsd: number | null;
  serviceName: string;
  ip: string;
  infraNodeId: string;
  /** Token agent chỉ hiện một lần qua bootstrap script; DB lưu để resume. */
  agentToken: string;
  mock: boolean;
  installTaskId: number | null;
  installTaskRef: string;
  checkoutAttemptedAt: number | null;
  /** M7 (bughunt8): side-effect refs (order/cart/task/node/machine)
   *  whose CAS write-back lost to a cancel/claim expiry, kept for
   *  reconciliation instead of being silently dropped. */
  orphanRefs: Record<string, string>;
  lastOp: string;
  lastOpAt: number | null;
  lastOpDetail: string;
  createdAt: number;
  updatedAt: number;
}

/* Round9: full DDL + PRAGMA + column checks ran on every
   provisioning read (get/list/assert). Per-DB ready guard, same
   pattern as ensurePublishSchema; the token sweep below already
   had its own once-per-DB guard. */
const ovhProvisioningSchemaReadyFor = new WeakSet<object>();
export function ensureOvhProvisioningSchema(): void {
  if (ovhProvisioningSchemaReadyFor.has(database())) return;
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
  addColumn('provider_id', "provider_id TEXT NOT NULL DEFAULT 'ovh'");
  addColumn('order_ref', "order_ref TEXT NOT NULL DEFAULT ''");
  addColumn('quote_monthly_usd', 'quote_monthly_usd REAL');
  addColumn('quote_setup_usd', 'quote_setup_usd REAL');
  addColumn('install_task_ref', "install_task_ref TEXT NOT NULL DEFAULT ''");
  addColumn('last_op', "last_op TEXT NOT NULL DEFAULT ''");
  addColumn('last_op_at', 'last_op_at INTEGER');
  addColumn('last_op_detail', "last_op_detail TEXT NOT NULL DEFAULT ''");
  addColumn('orphan_refs', "orphan_refs TEXT NOT NULL DEFAULT '{}'");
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
  ovhProvisioningSchemaReadyFor.add(db);
}

const tokenSweepDoneFor = new WeakSet<object>();

interface Row {
  id: string; plan_id: string; region: string; node_name: string; state: string;
  failed_from: string | null; error: string; attempts: number; idempotency_key: string;
  cart_id: string; order_id: number | null; service_name: string; ip: string;
  infra_node_id: string; agent_token: string; mock: number; created_at: number; updated_at: number;
  claim_token?: string; claim_expires_at?: number; install_task_id?: number | null;
  checkout_attempted_at?: number | null; known_servers?: string;
  provider_id?: string; order_ref?: string;
  quote_monthly_usd?: number | null; quote_setup_usd?: number | null;
  install_task_ref?: string; last_op?: string; last_op_at?: number | null;
  last_op_detail?: string; orphan_refs?: string;
}

function parseOrphanRefs(raw: string | undefined): Record<string, string> {
  try {
    const parsed = JSON.parse(raw ?? '{}') as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>)
      .filter(([, v]) => typeof v === 'string' && v)
      .map(([k, v]) => [k, v as string]));
  } catch {
    return {};
  }
}

const toProvisioning = (r: Row): OvhProvisioning => ({
  id: r.id, providerId: r.provider_id ?? 'ovh',
  planId: r.plan_id, region: r.region, nodeName: r.node_name,
  state: r.state as ProvisionState, failedFrom: r.failed_from as ProvisionState | null,
  error: r.error, attempts: r.attempts, idempotencyKey: r.idempotency_key,
  cartId: r.cart_id, orderId: r.order_id,
  orderRef: r.order_ref || (r.order_id ? String(r.order_id) : ''),
  quoteMonthlyUsd: r.quote_monthly_usd ?? null,
  quoteSetupUsd: r.quote_setup_usd ?? null,
  serviceName: r.service_name, ip: r.ip,
  infraNodeId: r.infra_node_id,
  agentToken: r.agent_token ? decryptSecret(r.agent_token, `ovh-provisioning:${r.id}`) : '',
  mock: r.mock === 1,
  installTaskId: r.install_task_id ?? null,
  installTaskRef: r.install_task_ref || (r.install_task_id ? String(r.install_task_id) : ''),
  checkoutAttemptedAt: r.checkout_attempted_at ?? null,
  orphanRefs: parseOrphanRefs(r.orphan_refs),
  lastOp: r.last_op ?? '', lastOpAt: r.last_op_at ?? null,
  lastOpDetail: r.last_op_detail ?? '',
  createdAt: r.created_at, updatedAt: r.updated_at,
});

export function createProvisioning(input: {
  planId: string; region: OvhRegion | string; nodeName: string; mock: boolean;
  providerId?: string;
}): OvhProvisioning {
  ensureOvhProvisioningSchema();
  const providerId = input.providerId ?? 'ovh';
  if (!['ovh', 'mock', 'manual'].includes(providerId)) {
    throw new Error(`Provider không hợp lệ: ${providerId}. Chỉ chấp nhận ovh, mock hoặc manual.`);
  }
  if (providerId === 'manual') {
    return createManualProvisioning(input);
  }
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
  if (!plan.apacRegions.includes(input.region as OvhRegion)) {
    throw new Error(`Gói ${plan.name} chưa xác nhận bán ở region ${input.region}.`);
  }
  const nodeName = input.nodeName.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48);
  if (!nodeName) throw new Error('Tên node không hợp lệ.');
  // Double-submit (double click / resubmit on lag) created two
  // records that both checked out = two paid machines. One live
  // provisioning per node name; a failed record keeps the name so
  // retry goes through retryProvisioning, cancel frees it.
  const duplicate = database().query<{ id: string; state: string }, [string]>(
    "SELECT id, state FROM ovh_provisioning WHERE node_name = ? AND state <> 'cancelled' LIMIT 1",
  ).get(nodeName);
  if (duplicate) {
    throw new Error(
      `Đã có provisioning cho node "${nodeName}" (trạng thái ${duplicate.state}). `
      + 'Không tạo thêm để tránh đặt trùng máy tính phí; hủy bản ghi cũ trước nếu muốn tạo lại.');
  }
  const now = Date.now();
  const provisioningId = crypto.randomUUID();
  const row: Row = {
    id: provisioningId, provider_id: providerId,
    plan_id: plan.id, region: input.region, node_name: nodeName,
    quote_monthly_usd: plan.monthlyUsd, quote_setup_usd: plan.setupUsd,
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
     cart_id, order_id, service_name, ip, infra_node_id, agent_token, mock, created_at, updated_at,
     provider_id, quote_monthly_usd, quote_setup_usd)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.plan_id, row.region, row.node_name, row.state, row.failed_from, row.error,
      row.attempts, row.idempotency_key, row.cart_id, row.order_id, row.service_name, row.ip,
      row.infra_node_id, row.agent_token, row.mock, row.created_at, row.updated_at,
      row.provider_id ?? 'ovh', row.quote_monthly_usd ?? null, row.quote_setup_usd ?? null);
  return toProvisioning(row);
}

/** Manual node: no upstream order, quote is zero, machine supplied by
 *  admin. Same state machine + bootstrap/register/health steps. */
function createManualProvisioning(input: {
  nodeName: string; region?: string;
}): OvhProvisioning {
  const nodeName = input.nodeName.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48);
  if (!nodeName) throw new Error('Tên node không hợp lệ.');
  const duplicate = database().query<{ id: string; state: string }, [string]>(
    "SELECT id, state FROM ovh_provisioning WHERE node_name = ? AND state <> 'cancelled' LIMIT 1",
  ).get(nodeName);
  if (duplicate) {
    throw new Error(`Đã có provisioning cho node "${nodeName}" (trạng thái ${duplicate.state}). Hủy bản ghi cũ trước nếu muốn tạo lại.`);
  }
  const now = Date.now();
  const provisioningId = crypto.randomUUID();
  const row: Row = {
    id: provisioningId, provider_id: 'manual',
    plan_id: 'manual-node', region: input.region?.trim() || 'manual', node_name: nodeName,
    quote_monthly_usd: 0, quote_setup_usd: 0,
    state: 'selected', failed_from: null, error: '', attempts: 0,
    idempotency_key: `mica-manual-${crypto.randomUUID()}`,
    cart_id: '', order_id: null, service_name: '', ip: '', infra_node_id: '',
    agent_token: encryptSecret(randomBytes(32).toString('hex'), `ovh-provisioning:${provisioningId}`),
    mock: 0, created_at: now, updated_at: now,
  };
  database().query(`INSERT INTO ovh_provisioning
    (id, plan_id, region, node_name, state, failed_from, error, attempts, idempotency_key,
     cart_id, order_id, service_name, ip, infra_node_id, agent_token, mock, created_at, updated_at,
     provider_id, quote_monthly_usd, quote_setup_usd)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.plan_id, row.region, row.node_name, row.state, row.failed_from, row.error,
      row.attempts, row.idempotency_key, row.cart_id, row.order_id, row.service_name, row.ip,
      row.infra_node_id, row.agent_token, row.mock, row.created_at, row.updated_at,
      row.provider_id ?? 'ovh', row.quote_monthly_usd ?? null, row.quote_setup_usd ?? null);
  return toProvisioning(row);
}

export function getProvisioningByNodeId(infraNodeId: string): OvhProvisioning | null {
  ensureOvhProvisioningSchema();
  const row = database().query<Row, [string]>(
    'SELECT * FROM ovh_provisioning WHERE infra_node_id = ? ORDER BY created_at DESC LIMIT 1',
  ).get(infraNodeId);
  return row ? toProvisioning(row) : null;
}

export function getProvisioning(id: string): OvhProvisioning | null {
  ensureOvhProvisioningSchema();
  const row = database().query<Row, [string]>('SELECT * FROM ovh_provisioning WHERE id = ?').get(id);
  return row ? toProvisioning(row) : null;
}

export function listProvisionings(limit = 50): OvhProvisioning[] {
  ensureOvhProvisioningSchema();
  // Round7: raw limit reached SQL — negative meant unlimited,
  // NaN/fractional threw datatype mismatch.
  return database().query<Row, [number]>('SELECT * FROM ovh_provisioning ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(clampLimit(limit, 50, 500)).map(toProvisioning);
}

/* SQLi audit 2026-12-29: column names cannot be bound parameters, so
 * the dynamic SET clause only ever interpolates allowlisted columns.
 * Callers are typed Partial<Row> literals today; the allowlist keeps a
 * future untyped caller from turning a key into SQL. */
const PATCHABLE_COLUMNS = new Set([
  'plan_id', 'region', 'node_name', 'state', 'failed_from', 'error',
  'attempts', 'idempotency_key', 'cart_id', 'order_id', 'service_name',
  'ip', 'infra_node_id', 'agent_token', 'mock', 'claim_token',
  'claim_expires_at', 'install_task_id', 'checkout_attempted_at',
  'known_servers', 'provider_id', 'order_ref', 'quote_monthly_usd',
  'quote_setup_usd', 'install_task_ref', 'last_op', 'last_op_at',
  'last_op_detail', 'orphan_refs',
]);
function patchEntries(fields: Partial<Row>): Array<[string, unknown]> {
  const entries = Object.entries(fields);
  for (const [key] of entries) {
    if (!PATCHABLE_COLUMNS.has(key)) throw new Error(`Cột provisioning không hợp lệ: ${key}`);
  }
  return entries;
}

function patch(id: string, fields: Partial<Row>): void {
  const entries = patchEntries(fields);
  if (!entries.length) return;
  const sql = `UPDATE ovh_provisioning SET ${entries.map(([k]) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`;
  database().query(sql).run(...entries.map(([, v]) => v as string | number | null), Date.now(), id);
}

/**
 * M3: state transitions CAS on the state the step started from. A
 * cancel (or any other transition) landing while a provider call was
 * in flight wins — the stale advance must not resurrect the record.
 * Returns false when the row moved on; callers abort quietly.
 */
function patchFromState(id: string, fromState: ProvisionState, fields: Partial<Row>): boolean {
  const entries = patchEntries(fields);
  if (!entries.length) return true;
  const sql = `UPDATE ovh_provisioning SET ${entries.map(([k]) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND state = ?`;
  return database().query(sql)
    .run(...entries.map(([, v]) => v as string | number | null), Date.now(), id, fromState)
    .changes === 1;
}

/** M3: cancel/retry/mutating node-ops refuse while an advance claim is
 *  live, instead of racing the in-flight provider call. */
export function assertNoActiveAdvanceClaim(id: string, now = Date.now()): void {
  ensureOvhProvisioningSchema();
  const row = database().query<{ claim_expires_at: number }, [string]>(
    'SELECT claim_expires_at FROM ovh_provisioning WHERE id = ?',
  ).get(id);
  if (row && row.claim_expires_at > now) {
    throw new Error(
      'Provisioning đang được chạy một bước (advance) bởi quản trị khác. '
      + 'Chờ bước đó xong rồi thử lại, tránh hủy/thao tác chồng lên checkout đang bay.');
  }
}

/** Script bootstrap chạy trên node sau khi cài OS: Docker + Mica Agent + systemd. */
export const BOOTSTRAP_BUN_VERSION = '1.4.5';

export function buildBootstrapScript(
  p: OvhProvisioning,
  agentSourceUrl = '',
  bunVersion: string = BOOTSTRAP_BUN_VERSION,
): string {
  if (!/^\d+\.\d+\.\d+$/.test(bunVersion)) throw new Error('invalid Bun version pin');
  // Token lands verbatim in a sourced env file: refuse anything that
  // could break out of the heredoc / inject shell (generated tokens
  // are 64 hex chars; this guards tampered/legacy rows).
  if (!/^[A-Za-z0-9._-]{32,}$/.test(p.agentToken)) {
    throw new Error('agent token không hợp lệ để ghi vào bootstrap script');
  }
  // Comment fields are operator-influenced (manual region): strip
  // anything that could start a new script line.
  const commentField = (value: string) => value.replace(/[^A-Za-z0-9@._/-]/g, '-').slice(0, 64);
  // agent.ts imports ./wake-proxy — fetching only agent.ts leaves a
  // node that crash-loops on boot. Derive the sibling URL when the
  // source URL names agent.ts; otherwise both files are a TODO.
  // L1 (bughunt15): the source URL lands in a root shell script.
  // JSON.stringify double-quoting does NOT stop $(...) substitution,
  // so only accept a plain https URL with shell-safe characters and
  // emit it single-quoted below.
  if (agentSourceUrl) {
    let parsed: URL | null = null;
    try { parsed = new URL(agentSourceUrl); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password
      || !/^[A-Za-z0-9._~:/?#@!$&()*+,;=%-]+$/.test(agentSourceUrl)
      || /[$`\\'"]/.test(agentSourceUrl)) {
      throw new Error('agent source URL không hợp lệ để ghi vào bootstrap script');
    }
  }
  const wakeSourceUrl = /\/agent\.ts($|\?)/.test(agentSourceUrl)
    ? agentSourceUrl.replace(/\/agent\.ts($|\?)/, '/wake-proxy.ts$1')
    : '';
  return [
    '#!/usr/bin/env bash',
    `# Bootstrap Mica Agent cho node ${commentField(p.nodeName)} (${commentField(p.planId)} @ ${commentField(p.region)})`,
    '# Chạy lại được (idempotent): ghi đè env/unit + restart agent để nhận token/code mới.',
    'set -euo pipefail',
    '[ "$(id -u)" = "0" ] || { echo "Chạy script này bằng root (sudo -i) trên node." >&2; exit 1; }',
    'export DEBIAN_FRONTEND=noninteractive',
    '# iproute2/nftables: egress shaping của agent (MICA_AGENT_EGRESS_SHAPING=1) cần tc/nft.',
    'apt-get update && apt-get install -y docker.io curl unzip ca-certificates iproute2 nftables iptables',
    'systemctl enable --now docker',
    // F4: customer containers must never reach host/LAN/cloud metadata.
    // DOCKER-USER sees forwarded container traffic (NEW only, so replies
    // to published game ports still pass); INPUT from docker bridges is
    // host access. Installed as a script + systemd oneshot so the rules
    // survive reboot (iptables state alone does not), and run now.
    "cat > /usr/local/sbin/mica-firewall.sh <<'FW'",
    '#!/bin/sh',
    'set -eu',
    'for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 127.0.0.0/8; do',
    '  if ! iptables -C DOCKER-USER -m conntrack --ctstate NEW -d "$net" -j DROP 2>/dev/null; then',
    '    iptables -I DOCKER-USER -m conntrack --ctstate NEW -d "$net" -j DROP',
    '  fi',
    'done',
    "for iface in 'br-+' docker0; do",
    '  if ! iptables -C INPUT -i "$iface" -j DROP 2>/dev/null; then',
    '    iptables -I INPUT -i "$iface" -j DROP',
    '  fi',
    'done',
    'if command -v ip6tables >/dev/null 2>&1 && ip6tables -L DOCKER-USER -n >/dev/null 2>&1; then',
    '  for net in fc00::/7 fe80::/10 ::1/128; do',
    '    if ! ip6tables -C DOCKER-USER -m conntrack --ctstate NEW -d "$net" -j DROP 2>/dev/null; then',
    '      ip6tables -I DOCKER-USER -m conntrack --ctstate NEW -d "$net" -j DROP',
    '    fi',
    '  done',
    'fi',
    'FW',
    'chmod 750 /usr/local/sbin/mica-firewall.sh',
    "cat > /etc/systemd/system/mica-firewall.service <<'FWUNIT'",
    '[Unit]',
    'Description=Mica container egress firewall (DOCKER-USER private/metadata drop)',
    'After=docker.service mica-firewall.service network-online.target',
    'Requires=docker.service',
    '[Service]',
    'Type=oneshot',
    'ExecStart=/usr/local/sbin/mica-firewall.sh',
    'RemainAfterExit=yes',
    '[Install]',
    'WantedBy=multi-user.target',
    'FWUNIT',
    'systemctl daemon-reload && systemctl enable mica-firewall.service && systemctl restart mica-firewall.service',
    '# Bun runtime cho agent: installer tải về file rồi chạy bản pin, không pipe-to-bash latest.',
    // Round7: mktemp, not a predictable /tmp path — a pre-planted
    // symlink there would redirect the root curl write and then be
    // executed by bash.
    'BUN_TMP="$(mktemp -d)"',
    'curl -fsSL https://bun.sh/install -o "$BUN_TMP/bun-install.sh"',
    `bash "$BUN_TMP/bun-install.sh" "bun-v${bunVersion}"`,
    'rm -rf "$BUN_TMP"',
    '/root/.bun/bin/bun --version',
    'install -d -m 750 /opt/mica-agent /var/lib/mica-agent/servers',
    ...(agentSourceUrl && wakeSourceUrl
      ? [
        `curl -fsSL '${agentSourceUrl}' -o /opt/mica-agent/agent.ts`,
        `curl -fsSL '${wakeSourceUrl}' -o /opt/mica-agent/wake-proxy.ts`,
      ]
      : [
        '# TODO: copy CẢ HAI file agent/agent.ts + agent/wake-proxy.ts từ repo micahost',
        '# vào /opt/mica-agent/ (agent.ts import ./wake-proxy, thiếu là crash-loop).',
        'test -f /opt/mica-agent/agent.ts && test -f /opt/mica-agent/wake-proxy.ts',
      ]),
    '# umask 077 TRƯỚC khi ghi: token không bao giờ nằm trong file world-readable,',
    '# kể cả khoảnh khắc giữa cat và chmod.',
    'umask 077',
    "cat > /etc/mica-agent.env <<'ENV'",
    `MICA_AGENT_TOKEN=${p.agentToken}`,
    '# L4: agent chỉ nghe loopback; Caddy HTTPS (443) là cửa duy nhất từ panel.',
    'MICA_AGENT_HOST=127.0.0.1',
    'MICA_AGENT_PORT=9710',
    'MICA_AGENT_DATA_DIR=/var/lib/mica-agent/servers',
    '# F3: selling node — youki host-network mode is refused if ever enabled.',
    'MICA_AGENT_SOLD_SERVICES=1',
    '# Wake-on-join mode node (tùy chọn, docs/deploy.md mục 4): bỏ comment 2 dòng dưới,',
    '# mở 25565/tcp, SRV hostname Minecraft trỏ về node này.',
    '#MICA_AGENT_WAKE_PROXY=1',
    '#MICA_AGENT_WAKE_HOST=0.0.0.0',
    'ENV',
    'chmod 600 /etc/mica-agent.env',
    'umask 022',
    "cat > /etc/systemd/system/mica-agent.service <<'UNIT'",
    '[Unit]',
    'Description=Mica Agent',
    'After=docker.service network-online.target',
    'Requires=docker.service',
    '[Service]',
    'EnvironmentFile=/etc/mica-agent.env',
    'ExecStart=/root/.bun/bin/bun /opt/mica-agent/agent.ts',
    'Restart=always',
    'RestartSec=3',
    '[Install]',
    'WantedBy=multi-user.target',
    'UNIT',
    '# restart (không chỉ enable --now): chạy lại script phải nạp token/code mới,',
    '# enable --now là no-op khi service đã chạy với cấu hình cũ.',
    'systemctl daemon-reload && systemctl enable mica-agent && systemctl restart mica-agent',
    '# Bắt buộc trước khi bật node: Caddy HTTPS trên 443 reverse_proxy 127.0.0.1:9710',
    '# (hostname thật + chứng chỉ), rồi sửa endpoint node trong panel thành https://<hostname>.',
    '# Không mở 9710 ra ngoài; node đăng ký ở trạng thái tắt cho tới khi admin bật.',
    '# Firewall (docs/deploy.md mục 4) — tự rà IP quản trị/panel trước khi bật ufw:',
    '#   ufw allow from <IP-quan-tri> to any port 22 proto tcp',
    '#   ufw allow from <IP-panel> to any port 443 proto tcp',
    '#   ufw allow 32768:60999/tcp && ufw allow 32768:60999/udp   # cổng game ephemeral',
    '#   ufw allow 25565/tcp   # chỉ khi bật wake proxy ở trên',
    '# Lưu ý: cổng Docker publish đi qua iptables của Docker, ufw không chặn được chúng;',
    '# dải game ở trên là dải ephemeral của host mà Docker cấp HostPort rỗng. Cấm 2375/2376.',
    'set -a; . /etc/mica-agent.env; set +a',
    '# Agent cần vài giây để bind: thử lại tối đa 30s thay vì curl một phát rồi báo lỗi giả.',
    'for i in $(seq 1 30); do',
    '  if curl -fsS -H "Authorization: Bearer $MICA_AGENT_TOKEN" http://127.0.0.1:9710/v1/health; then',
    '    echo',
    '    echo "Mica Agent OK. Còn phải làm: Caddy 443 + firewall ở comment trên, rồi bật node trong Admin."',
    '    exit 0',
    '  fi',
    '  sleep 1',
    'done',
    'echo "Mica Agent không trả health sau 30s:" >&2',
    'systemctl status mica-agent --no-pager >&2',
    'exit 1',
  ].join('\n');
}

export interface AdvanceDeps {
  /** Generic provider (preferred). */
  provider?: InfraProvider;
  /** Legacy OVH client; wrapped into OvhProvider automatically. */
  client?: OvhClient;
  /** Kiểm tra sức khỏe agent; mock trả true. */
  healthCheck?: (p: OvhProvisioning) => Promise<boolean>;
  osTemplate?: string;
}

export function resolveAdvanceProvider(deps: AdvanceDeps): InfraProvider {
  if (deps.provider) return deps.provider;
  if (deps.client) return new OvhProvider(deps.client);
  throw new Error('Thiếu provider cho provisioning.');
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
  if (initial.state === 'ready' || initial.state === 'failed' || initial.state === 'cancelled') return initial;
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
  if (p.state === 'ready' || p.state === 'failed' || p.state === 'cancelled') return p;
  const provider = resolveAdvanceProvider(deps);
  const plan = findOvhPlan(p.planId);
  // M3: every write in this step CASes on the starting state.
  // M7 (bughunt8): when the CAS loses (claim expired + cancel landed
  // during a long provider call), side-effect refs from the completed
  // provider call are persisted to orphan_refs + audited instead of
  // being silently dropped (orphan paid order / registered node).
  const ORPHAN_FIELDS = [
    'cart_id', 'order_ref', 'order_id', 'service_name', 'ip',
    'install_task_ref', 'install_task_id', 'infra_node_id',
  ] as const;
  const step = (fields: Partial<Row>): boolean => {
    if (patchFromState(id, p.state, fields)) return true;
    const orphans: Record<string, string> = {};
    for (const key of ORPHAN_FIELDS) {
      const value = fields[key];
      if (value !== undefined && value !== null && value !== '') {
        orphans[key] = String(value);
      }
    }
    if (Object.keys(orphans).length) {
      const current = getProvisioning(id);
      const merged = { ...(current?.orphanRefs ?? {}), ...orphans };
      const detail = `Bước ${p.state} hoàn tất phía nhà cung cấp nhưng bản ghi đã đổi trạng thái `
        + `(hủy/hết claim); ref cần đối soát: ${Object.entries(orphans)
          .map(([k, v]) => `${k}=${v}`).join(', ')}`;
      patch(id, {
        orphan_refs: JSON.stringify(merged),
        last_op: 'orphan-refs', last_op_at: Date.now(),
        last_op_detail: detail.slice(0, 500),
      });
      try {
        recordAdminAudit(null, 'Provisioning orphan refs cần đối soát', 'infra', id,
          `${p.nodeName} (${p.providerId}/${p.planId}@${p.region}) ${detail}`, 'system');
      } catch { /* audit best-effort; orphan_refs persisted */ }
      // A just-registered node must not stay enabled behind a cancel
      // whose infraNodeId snapshot was still empty.
      if (orphans.infra_node_id) {
        try {
          disableRegisteredNode(
            { ...p, infraNodeId: orphans.infra_node_id }, undefined);
        } catch { /* cancel retry also disables (see cancelProvisioning) */ }
      }
    }
    return false;
  };
  try {
    switch (p.state) {
      case 'selected': {
        // Snapshot is informational only now (delivery is resolved
        // solely from the order, see awaiting_delivery). A failed
        // snapshot must never overwrite a good one with [].
        const known = await provider.listMachines().catch(() => null);
        if (known && !step({ known_servers: JSON.stringify(known) })) return getProvisioning(id)!;
        const cart = p.cartId
          ? { cartId: p.cartId }
          : await provider.createCart({
            planId: p.planId, region: p.region,
            nodeName: p.nodeName, idempotencyKey: p.idempotencyKey,
          });
        step({ cart_id: cart.cartId, state: 'cart_created', attempts: p.attempts + 1 });
        break;
      }
      case 'cart_created': {
        if (p.checkoutAttemptedAt && !p.orderRef) {
          // A previous checkout may have succeeded with a lost response.
          // Reconcile; never blindly checkout again (duplicate paid order).
          const found = await provider.reconcileOrder(p.idempotencyKey).catch(() => null);
          if (!found) {
            throw new Error(
              'Checkout trước đó có thể đã thành công nhưng mất phản hồi; '
              + 'không tự checkout lại để tránh đơn trùng. Kiểm tra đơn trên nhà cung cấp rồi đối soát thủ công.',
            );
          }
          step({
            order_ref: found.orderId,
            order_id: /^\d+$/.test(found.orderId) ? Number(found.orderId) : null,
            state: 'ordered', attempts: p.attempts + 1,
          });
          break;
        }
        // Persist intent BEFORE the money-moving call. CAS first: if a
        // cancel landed, never reach checkout at all (M3).
        if (!step({ checkout_attempted_at: Date.now() })) return getProvisioning(id)!;
        let order;
        try {
          order = await provider.checkout(p.cartId, p.idempotencyKey);
        } catch (err) {
          // A definite HTTP rejection means no order was created: safe retry.
          // Network/ambiguous errors keep the attempted flag (fail closed).
          const status = err instanceof OvhApiError ? err.status
            : err instanceof ProviderError ? err.status : undefined;
          if (status !== undefined && status >= 400) {
            step({ checkout_attempted_at: null });
          }
          throw err;
        }
        step({
          order_ref: order.orderId,
          order_id: /^\d+$/.test(order.orderId) ? Number(order.orderId) : null,
          state: 'ordered', attempts: p.attempts + 1,
        });
        break;
      }
      case 'ordered':
        step({ state: 'awaiting_delivery' });
        break;
      case 'awaiting_delivery': {
        const delivery = await provider.pollDelivery(p.orderRef);
        // CRITICAL: only the order itself may name the delivered
        // machine. The old diff-against-snapshot fallback adopted
        // any single "new" machine — with an empty/failed snapshot
        // that was a pre-existing machine, or another order's
        // machine delivered first — and the next step reinstalls
        // the OS on it, wiping someone else's data.
        const serviceName = delivery.machineId;
        if (!serviceName) return p; // chưa giao, chờ lần advance sau
        const machine = await provider.getMachine(serviceName);
        step({
          service_name: machine.machineId, ip: machine.ip,
          // Providers without OS install (manual) skip straight to bootstrap.
          state: provider.capabilities.reinstall ? 'installing_os' : 'bootstrapping_agent',
        });
        break;
      }
      case 'installing_os': {
        // H9: persist the install task and poll it; never re-issue reinstall.
        let taskRef = p.installTaskRef;
        if (!taskRef) {
          const existing = await provider.listTasks(p.serviceName).catch(() => []);
          const inProgress = existing.find((t) =>
            /install|reinstall/i.test(t.fn) && !['done', 'error', 'cancelled'].includes(t.status));
          if (inProgress) {
            taskRef = inProgress.taskId;
          } else {
            const task = await provider.installOs(p.serviceName, deps.osTemplate ?? 'debian12_64', p.nodeName);
            taskRef = task.taskId;
          }
          step({
            install_task_ref: taskRef,
            install_task_id: /^\d+$/.test(taskRef) ? Number(taskRef) : null,
          });
        }
        const done = await provider.getTask(p.serviceName, taskRef);
        if (done.status === 'error' || done.status === 'cancelled') {
          step({ install_task_ref: '', install_task_id: null });
          throw new Error(`Cài OS thất bại (task ${taskRef}: ${done.status}).`);
        }
        if (done.status !== 'done') return getProvisioning(id)!;
        step({ state: 'bootstrapping_agent' });
        break;
      }
      case 'bootstrapping_agent':
        step({ state: 'registering_node' });
        break;
      case 'registering_node': {
        // L4: always register DISABLED. Mock nodes (TEST-NET IP) must never
        // be picked by placement; real nodes stay off until admin puts
        // Caddy HTTPS on 443 with a real hostname and enables the node.
        // Idempotent: a resume after a lost patch reuses the same node.
        const existingNode = p.infraNodeId ? getInfraNode(p.infraNodeId) : null;
        const specs = plan
          ? { cpuCores: plan.cores, ramGb: plan.ramGb, diskGb: plan.diskGb }
          : { cpuCores: 4, ramGb: 16, diskGb: 200 };
        const node = existingNode ?? saveInfraNode({
          name: p.mock ? `${p.nodeName} (mock)` : p.nodeName,
          driver: 'mica-agent',
          endpoint: `https://${p.nodeName}`,
          authToken: p.agentToken,
          location: p.providerId === 'ovh'
            ? `OVH ${p.region.toUpperCase()}`
            : `${p.providerId} ${p.region}`,
          ...specs,
          enabled: false,
          actorId: 'system',
        });
        step({ infra_node_id: node.id, state: 'health_check' });
        break;
      }
      case 'health_check': {
        const ok = deps.healthCheck ? await deps.healthCheck(p) : provider.kind === 'mock';
        if (!ok) throw new Error('Mica Agent chưa phản hồi health check.');
        step({ state: 'ready', error: '' });
        break;
      }
    }
  } catch (err) {
    // A cancelled/moved-on row keeps its state; failure must not
    // resurrect it as 'failed' either (M3).
    step({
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
  for (let i = 0; i < maxSteps && current.state !== 'ready' && current.state !== 'failed' && current.state !== 'cancelled'; i++) {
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
  assertNoActiveAdvanceClaim(id);
  patchFromState(id, 'failed', { state: p.failedFrom, failed_from: null, error: '' });
  return getProvisioning(id)!;
}

/* ------------------------------------------------------------------ */
/* Billing guidance, cancel/rollback, enable, node operations          */
/* ------------------------------------------------------------------ */

export type BillingRisk = 'mock' | 'none' | 'possible' | 'active';

export interface ProvisioningGuidance {
  billing: BillingRisk;
  /** i18n key suffix under surfaces.ovh (guidance<code>). */
  code: 'Mock' | 'Manual' | 'BeforeOrder' | 'CheckoutAmbiguous' | 'BillingActive' | 'ReadyDisabled' | 'ReadyEnabled' | 'Cancelled';
  canRetry: boolean;
  canCancel: boolean;
  /** Cancel needs the admin to acknowledge billing may continue. */
  cancelNeedsBillingAck: boolean;
}

/** Where the money stands for a provisioning record, so the admin UI
 *  can warn before anyone abandons a record that is already billing.
 *  Fail-closed: an attempted checkout with no reconciled order counts
 *  as possibly billing, never as free. */
export function provisioningGuidance(
  pIn: OvhProvisioning,
  opts: { nodeEnabled?: boolean } = {},
): ProvisioningGuidance {
  /* M7: an orphan order ref is still a (possibly paid) order. */
  const p = pIn.orderRef || !pIn.orphanRefs?.order_ref
    ? pIn
    : { ...pIn, orderRef: pIn.orphanRefs.order_ref };
  if (p.mock) {
    return { billing: 'mock', code: 'Mock', canRetry: p.state === 'failed', canCancel: p.state !== 'cancelled', cancelNeedsBillingAck: false };
  }
  if (p.providerId === 'manual') {
    // Admin-owned machine: panel never bills for it; cancelling the
    // record needs no provider-billing acknowledgement.
    return {
      billing: 'none', code: p.state === 'cancelled' ? 'Cancelled' : 'Manual',
      canRetry: p.state === 'failed', canCancel: p.state !== 'cancelled',
      cancelNeedsBillingAck: false,
    };
  }
  if (p.state === 'cancelled') {
    // L2: cancelling after an ambiguous checkout does not make the
    // possible paid order disappear — keep warning.
    if (!p.orderRef && p.checkoutAttemptedAt) {
      return { billing: 'possible', code: 'CheckoutAmbiguous', canRetry: false, canCancel: false, cancelNeedsBillingAck: false };
    }
    return { billing: p.orderRef ? 'active' : 'none', code: 'Cancelled', canRetry: false, canCancel: false, cancelNeedsBillingAck: false };
  }
  if (p.state === 'ready') {
    return {
      billing: 'active',
      code: opts.nodeEnabled ? 'ReadyEnabled' : 'ReadyDisabled',
      canRetry: false, canCancel: true, cancelNeedsBillingAck: true,
    };
  }
  if (p.orderRef) {
    return { billing: 'active', code: 'BillingActive', canRetry: p.state === 'failed', canCancel: true, cancelNeedsBillingAck: true };
  }
  if (p.checkoutAttemptedAt) {
    return { billing: 'possible', code: 'CheckoutAmbiguous', canRetry: p.state === 'failed', canCancel: true, cancelNeedsBillingAck: true };
  }
  return { billing: 'none', code: 'BeforeOrder', canRetry: p.state === 'failed', canCancel: true, cancelNeedsBillingAck: false };
}

export interface ProvisioningActor {
  id: number;
  email?: string;
}

function audit(actor: ProvisioningActor | undefined, action: string, p: OvhProvisioning, detail: string): void {
  if (!actor) return;
  recordAdminAudit(actor.id, action, 'infra', p.id,
    `${p.nodeName} (${p.providerId}/${p.planId}@${p.region}) ${detail}`.trim(), actor.email ?? '');
}

function disableRegisteredNode(p: OvhProvisioning, actor?: ProvisioningActor): void {
  /* M7: also disable an orphan-registered node the cancel snapshot
     never saw. */
  const nodeIds = [...new Set(
    [p.infraNodeId, p.orphanRefs?.infra_node_id].filter(Boolean))];
  for (const nodeId of nodeIds) {
    const node = getInfraNode(nodeId);
    if (!node || node.enabled !== 1) continue;
    saveInfraNode({
      id: node.id, name: node.name, driver: node.driver, endpoint: node.endpoint,
      defaultNode: node.default_node, location: node.location,
      cpuCores: node.cpu_cores, ramGb: node.ram_gb, diskGb: node.disk_gb,
      enabled: false, actorId: actor?.id ?? 'system',
    });
  }
}

/** Roll back a provisioning record. Before checkout this is free.
 *  After an order exists (or a checkout may have landed) the admin
 *  must acknowledge that provider billing continues until the
 *  service is cancelled at the provider — cancelling here only
 *  stops Micahost tracking and disables the node. */
export function cancelProvisioning(
  id: string,
  options: { acknowledgeBilling?: boolean; actor?: ProvisioningActor } = {},
): OvhProvisioning {
  const p = getProvisioning(id);
  if (!p) throw new Error('Không tìm thấy provisioning.');
  if (p.state === 'cancelled') {
    /* M7: re-cancel retries the node disable — if disabling threw
       after the state CAS on the first cancel, the node must not
       stay enabled forever behind an early return. */
    disableRegisteredNode(p, options.actor);
    return getProvisioning(id)!;
  }
  assertNoActiveAdvanceClaim(id);
  const guidance = provisioningGuidance(p);
  if (guidance.cancelNeedsBillingAck && !options.acknowledgeBilling) {
    throw new Error(
      'Máy/đơn này có thể đã tính phí ở nhà cung cấp. Hủy trong panel không dừng hóa đơn: '
      + 'hãy hủy dịch vụ trên console nhà cung cấp trước, rồi xác nhận đã hiểu để hủy bản ghi.',
    );
  }
  if (!patchFromState(id, p.state, { state: 'cancelled', failed_from: null, error: '' })) {
    throw new Error('Trạng thái provisioning vừa thay đổi, hãy tải lại rồi thử lại.');
  }
  disableRegisteredNode(p, options.actor);
  const done = getProvisioning(id)!;
  audit(options.actor, 'Hủy provisioning node', done,
    guidance.billing === 'none' || guidance.billing === 'mock'
      ? '(chưa tính phí)'
      : '(admin xác nhận hóa đơn nhà cung cấp xử lý riêng)');
  return done;
}

/** Enable a ready provisioned node for placement. Gates, in order:
 *  not mock, real HTTPS hostname endpoint (Caddy in front of the
 *  loopback agent), live agent health. Anything else stays disabled. */
export async function enableProvisionedNode(
  id: string,
  options: {
    actor?: ProvisioningActor;
    healthCheck: (node: InfraNode) => Promise<boolean>;
  },
): Promise<InfraNodePublic> {
  const p = getProvisioning(id);
  if (!p) throw new Error('Không tìm thấy provisioning.');
  if (p.state !== 'ready') throw new Error(`Node chưa sẵn sàng (trạng thái ${p.state}).`);
  if (p.mock) throw new Error('Node mock không bao giờ được bật cho khách thật.');
  const node = p.infraNodeId ? getInfraNodeWithToken(p.infraNodeId) : null;
  if (!node) throw new Error('Chưa có node hạ tầng đã đăng ký cho provisioning này.');
  let url: URL | null = null;
  try { url = new URL(node.endpoint); } catch { /* reported below */ }
  if (!url || url.protocol !== 'https:' || !url.hostname.includes('.')) {
    throw new Error(
      'Endpoint node chưa phải HTTPS hostname thật (Caddy 443 → agent loopback 9710). '
      + 'Sửa endpoint trong Admin → Hạ tầng rồi bật lại.',
    );
  }
  if (!(await options.healthCheck(node))) {
    throw new Error('Mica Agent chưa phản hồi health check; node vẫn tắt.');
  }
  const enabled = saveInfraNode({
    id: node.id, name: node.name, driver: node.driver, endpoint: node.endpoint,
    defaultNode: node.default_node, location: node.location,
    cpuCores: node.cpu_cores, ramGb: node.ram_gb, diskGb: node.disk_gb,
    enabled: true, actorId: options.actor?.id ?? 'system',
  });
  audit(options.actor, 'Bật node đã cấp phát', p, enabled.endpoint);
  return enabled;
}

export type NodeOperation = 'health' | 'ips' | 'reboot' | 'start' | 'stop' | 'reinstall' | 'terminate';

export interface NodeOperationResult {
  op: NodeOperation;
  detail: string;
  ips?: string[];
  taskId?: string;
  provisioning: OvhProvisioning;
}

/** Confirmation proportional to danger: health/IPs are read-only,
 *  reboot/start/stop need an explicit confirm flag, reinstall and
 *  terminate need the admin to type the node name (data loss /
 *  billing stop). Every operation is audited when an actor is given. */
export async function runNodeOperation(
  id: string,
  op: NodeOperation,
  options: {
    provider: InfraProvider;
    confirm?: boolean;
    confirmText?: string;
    actor?: ProvisioningActor;
    osTemplate?: string;
  },
): Promise<NodeOperationResult> {
  const p = getProvisioning(id);
  if (!p) throw new Error('Không tìm thấy provisioning.');
  if (p.state === 'cancelled') throw new Error('Provisioning đã hủy.');
  if (!p.serviceName) throw new Error('Chưa có máy được giao cho provisioning này.');
  // M3: mutating ops (reinstall/terminate/power) must not race an
  // in-flight advance; read-only health/ips may run anytime.
  if (op !== 'health' && op !== 'ips') assertNoActiveAdvanceClaim(id);
  // L14 (bughunt11): no reboot/stop/reinstall/terminate while customer
  // services are active on the registered node.
  if ((op === 'reboot' || op === 'stop' || op === 'reinstall' || op === 'terminate')
    && p.infraNodeId) {
    const active = database().query<{ n: number }, [string]>(
      // Suspended/pending services still have customer data on the
      // node; counting only 'active' let reinstall wipe them.
      "SELECT COUNT(*) AS n FROM services WHERE infra_node_id = ? AND status NOT IN ('terminated', 'failed')",
    ).get(p.infraNodeId)?.n ?? 0;
    if (active > 0) {
      throw new Error(
        `Node đang có ${active} dịch vụ khách đang hoạt động — di chuyển/dừng các dịch vụ đó trước khi ${op}.`);
    }
  }
  const provider = options.provider;
  const destructive = op === 'reinstall' || op === 'terminate';
  if (destructive && (options.confirmText ?? '').trim() !== p.nodeName) {
    throw new Error(`Thao tác phá hủy dữ liệu: gõ đúng tên node "${p.nodeName}" để xác nhận.`);
  }
  if ((op === 'reboot' || op === 'start' || op === 'stop') && !options.confirm) {
    throw new Error('Cần xác nhận trước khi thao tác nguồn máy.');
  }

  let detail = '';
  let ips: string[] | undefined;
  let taskId: string | undefined;
  // L14: op-vs-op lock via the same DB claim advance uses.
  let opClaimToken: string | null = null;
  if (op !== 'health' && op !== 'ips') {
    opClaimToken = crypto.randomUUID();
    const claimed = database().query(
      `UPDATE ovh_provisioning SET claim_token = ?, claim_expires_at = ?
       WHERE id = ? AND claim_expires_at <= ?`,
    ).run(opClaimToken, Date.now() + 5 * 60_000, id, Date.now());
    if (claimed.changes !== 1) {
      throw new Error('Đang có thao tác node khác chạy trên provisioning này. Chờ xong rồi thử lại.');
    }
  }
  try {
    switch (op) {
      case 'health': {
        const health = await provider.health(p.serviceName);
        detail = health.detail;
        break;
      }
      case 'ips': {
        ips = await provider.listIps(p.serviceName);
        detail = ips.join(', ') || 'Nhà cung cấp chưa báo IP nào.';
        break;
      }
      case 'reboot':
      case 'start':
      case 'stop': {
        const task = await provider[op](p.serviceName);
        taskId = task.taskId;
        detail = `Đã gửi ${op} tới ${provider.label} (task ${task.taskId}: ${task.status}).`;
        break;
      }
      case 'reinstall': {
        // L14: leave placement BEFORE the provider call — if disabling
        // after threw, the OS reinstall was already sent while the
        // node stayed enabled. On provider failure the node stays
        // disabled (safe side; admin re-enables after checking).
        disableRegisteredNode(p, options.actor);
        const task = await provider.installOs(
          p.serviceName, options.osTemplate ?? 'debian12_64', p.nodeName);
        taskId = task.taskId;
        detail = `Đã gửi reinstall OS (task ${task.taskId}). Node đã tắt: chạy lại bootstrap `
          + 'Mica Agent sau khi cài xong rồi bật node lại.';
        break;
      }
      case 'terminate': {
        const result = await provider.terminate(p.serviceName, { confirm: true });
        detail = result.guidance;
        if (result.terminated) {
          patchFromState(id, p.state, { state: 'cancelled', failed_from: null, error: '' });
          disableRegisteredNode(p, options.actor);
        }
        break;
      }
    }
  } catch (err) {
    audit(options.actor, `Thao tác node thất bại: ${op}`, p,
      err instanceof Error ? err.message.slice(0, 200) : 'lỗi không rõ');
    throw err;
  } finally {
    if (opClaimToken) {
      database().query(
        "UPDATE ovh_provisioning SET claim_token = '', claim_expires_at = 0 WHERE id = ? AND claim_token = ?",
      ).run(id, opClaimToken);
    }
  }
  patch(id, { last_op: op, last_op_at: Date.now(), last_op_detail: detail.slice(0, 500) });
  const done = getProvisioning(id)!;
  audit(options.actor, `Thao tác node: ${op}`, done, detail.slice(0, 200));
  return { op, detail, ips, taskId, provisioning: done };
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
