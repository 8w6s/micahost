import { randomBytes } from 'node:crypto';
import { database } from './accounts';
import { probeAgentHealth } from './mica-agent';
import { decryptSecret, encryptSecret } from './secret-box';
import { getInfraNode, saveInfraNode, type InfraNode } from './shop';
import { recordAdminAudit } from './shop/coupons-audit';

/**
 * Mica Agent token rotation without downtime.
 *
 * 1. begin:    panel generates a new token (shown once to full admin,
 *              stored encrypted as pending). Admin installs it on the
 *              node as MICA_AGENT_TOKEN_NEXT and restarts the agent;
 *              the agent accepts both tokens (agent/agent.ts).
 * 2. confirm:  panel probes /v1/health with the pending token. Only
 *              on success does the panel swap its stored token; the
 *              old token moves to an encrypted grace slot so wake
 *              callbacks (still signed with the node's primary = old
 *              token) keep verifying for 24h.
 * 3. complete: admin promotes NEXT to MICA_AGENT_TOKEN on the node,
 *              removes the old token, restarts, and completes here;
 *              the grace slot is wiped and the old token is dead
 *              everywhere.
 *
 * A failed confirm changes nothing: the old token keeps working on
 * both sides. Pending/grace secrets are encrypted at rest with the
 * same secret-box as provisioning tokens and never leave the server
 * except the one-time begin response to a full admin.
 */

export const ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;

export type RotationState = 'pending' | 'grace';

export interface TokenRotationStatus {
  nodeId: string;
  state: RotationState;
  createdAt: number;
  updatedAt: number;
  graceExpiresAt: number | null;
}

interface RotationRow {
  node_id: string;
  pending_token: string;
  previous_token: string;
  state: string;
  created_at: number;
  updated_at: number;
  grace_expires_at: number | null;
}

function ensureTable(): void {
  database().run(`CREATE TABLE IF NOT EXISTS node_token_rotations (
    node_id TEXT PRIMARY KEY,
    pending_token TEXT NOT NULL DEFAULT '',
    previous_token TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    grace_expires_at INTEGER
  )`);
}

function getRow(nodeId: string): RotationRow | null {
  ensureTable();
  return database().query<RotationRow, [string]>(
    'SELECT * FROM node_token_rotations WHERE node_id = ?',
  ).get(nodeId) ?? null;
}

export function getTokenRotation(nodeId: string): TokenRotationStatus | null {
  const row = getRow(nodeId);
  if (!row) return null;
  return {
    nodeId: row.node_id,
    state: row.state as RotationState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    graceExpiresAt: row.grace_expires_at,
  };
}

export interface RotationActor { id: number; email?: string }

function audit(actor: RotationActor | undefined, action: string, node: InfraNode, detail = ''): void {
  if (!actor) return;
  recordAdminAudit(actor.id, action, 'infra_node', node.id,
    `${node.name} ${detail}`.trim(), actor.email ?? '');
}

function requireAgentNode(nodeId: string): InfraNode {
  const node = getInfraNode(nodeId);
  if (!node) throw new Error('Không tìm thấy node hạ tầng.');
  if (node.driver !== 'mica-agent') {
    throw new Error('Chỉ node Mica Agent mới xoay token theo đường này.');
  }
  return node;
}

export interface BeginRotationResult {
  status: TokenRotationStatus;
  /** Shown once to the full admin; never stored in plaintext. */
  newToken: string;
  envSnippet: string;
}

export function beginTokenRotation(
  nodeId: string,
  options: { actor?: RotationActor } = {},
): BeginRotationResult {
  const node = requireAgentNode(nodeId);
  const existing = getRow(nodeId);
  if (existing?.state === 'grace') {
    throw new Error('Đang trong thời gian ân hạn của lần xoay trước: hoàn tất lần đó trước.');
  }
  const newToken = randomBytes(32).toString('hex');
  const now = Date.now();
  ensureTable();
  database().query(`INSERT INTO node_token_rotations
      (node_id, pending_token, previous_token, state, created_at, updated_at, grace_expires_at)
    VALUES (?, ?, '', 'pending', ?, ?, NULL)
    ON CONFLICT(node_id) DO UPDATE SET
      pending_token = excluded.pending_token, previous_token = '',
      state = 'pending', updated_at = excluded.updated_at, grace_expires_at = NULL`)
    .run(nodeId, encryptSecret(newToken, `node-rotation:${nodeId}`), now, now);
  audit(options.actor, 'Bắt đầu xoay token Mica Agent', node);
  return {
    status: getTokenRotation(nodeId)!,
    newToken,
    envSnippet: [
      '# Thêm vào /etc/mica-agent.env trên node, rồi: systemctl restart mica-agent',
      `MICA_AGENT_TOKEN_NEXT=${newToken}`,
    ].join('\n'),
  };
}

export async function confirmTokenRotation(
  nodeId: string,
  options: {
    actor?: RotationActor;
    /** Injectable probe for tests; defaults to live /v1/health. */
    probe?: (node: InfraNode) => Promise<boolean>;
    now?: number;
  } = {},
): Promise<TokenRotationStatus> {
  const node = requireAgentNode(nodeId);
  const row = getRow(nodeId);
  if (!row || row.state !== 'pending' || !row.pending_token) {
    throw new Error('Chưa có lần xoay token nào đang chờ xác nhận cho node này.');
  }
  const pendingToken = decryptSecret(row.pending_token, `node-rotation:${nodeId}`);
  const probe = options.probe ?? (async (candidate: InfraNode) => {
    const result = await probeAgentHealth(candidate, 5_000);
    return result.ok;
  });
  const ok = await probe({ ...node, auth_token: pendingToken }).catch(() => false);
  if (!ok) {
    throw new Error(
      'Agent chưa chấp nhận token mới (health check thất bại). '
      + 'Kiểm tra MICA_AGENT_TOKEN_NEXT trên node và restart agent; token cũ vẫn dùng bình thường.',
    );
  }
  const now = options.now ?? Date.now();
  // Swap panel-side first, keep the old token in the grace slot for
  // wake-callback verification until the admin promotes on the node.
  saveInfraNode({
    id: node.id, name: node.name, driver: node.driver, endpoint: node.endpoint,
    authToken: pendingToken, defaultNode: node.default_node, location: node.location,
    cpuCores: node.cpu_cores, ramGb: node.ram_gb, diskGb: node.disk_gb,
    enabled: node.enabled === 1, actorId: options.actor?.id,
  });
  database().query(`UPDATE node_token_rotations
    SET pending_token = '', previous_token = ?, state = 'grace',
        updated_at = ?, grace_expires_at = ?
    WHERE node_id = ?`)
    .run(
      encryptSecret(node.auth_token, `node-rotation:${nodeId}`),
      now, now + ROTATION_GRACE_MS, nodeId,
    );
  audit(options.actor, 'Xác nhận xoay token Mica Agent', node, '(ân hạn token cũ 24h cho wake callback)');
  return getTokenRotation(nodeId)!;
}

/** Admin promoted NEXT to primary on the node and removed the old
 *  token: wipe the grace slot so the old token dies everywhere. */
export function completeTokenRotation(
  nodeId: string,
  options: { actor?: RotationActor } = {},
): void {
  const node = requireAgentNode(nodeId);
  const row = getRow(nodeId);
  if (!row) return;
  if (row.state !== 'grace') {
    throw new Error('Lần xoay chưa qua bước xác nhận; hủy bằng cancel thay vì complete.');
  }
  database().query('DELETE FROM node_token_rotations WHERE node_id = ?').run(nodeId);
  audit(options.actor, 'Hoàn tất xoay token Mica Agent', node, '(token cũ đã bị loại bỏ)');
}

/** Abort before the swap. After the swap there is no cancel: the new
 *  token is live and the old one must be removed on the node. */
export function cancelTokenRotation(
  nodeId: string,
  options: { actor?: RotationActor } = {},
): void {
  const node = requireAgentNode(nodeId);
  const row = getRow(nodeId);
  if (!row) return;
  if (row.state === 'grace') {
    throw new Error('Đã đổi token phía panel; không hủy được nữa, hãy hoàn tất trên node.');
  }
  database().query('DELETE FROM node_token_rotations WHERE node_id = ?').run(nodeId);
  audit(options.actor, 'Hủy xoay token Mica Agent', node);
}

/** Previous token still accepted for wake-callback signatures during
 *  the grace window (node signs with its primary = old token until
 *  promotion). Null outside grace / after expiry. */
export function wakeGraceToken(nodeId: string, now = Date.now()): string | null {
  const row = getRow(nodeId);
  if (!row || row.state !== 'grace' || !row.previous_token) return null;
  if (row.grace_expires_at !== null && row.grace_expires_at <= now) return null;
  try {
    return decryptSecret(row.previous_token, `node-rotation:${nodeId}`);
  } catch {
    return null;
  }
}
