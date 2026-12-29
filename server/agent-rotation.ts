import { randomBytes } from 'node:crypto';
import { database } from './accounts';
import { probeAgentHealth } from './mica-agent';
import { decryptSecret, encryptSecret } from './secret-box';
import { getInfraNodeWithToken, saveInfraNode, type InfraNode } from './shop';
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
/** L3: a pending rotation expires — an abandoned NEXT token must not
 *  stay confirmable (or, via the env snippet expiry, agent-accepted)
 *  forever. */
export const ROTATION_PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type RotationState = 'pending' | 'grace';

export interface TokenRotationStatus {
  nodeId: string;
  state: RotationState;
  createdAt: number;
  updatedAt: number;
  graceExpiresAt: number | null;
  pendingExpiresAt: number | null;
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

export function ensureNodeTokenRotationSchema(): void {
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
  ensureNodeTokenRotationSchema();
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
    pendingExpiresAt: row.state === 'pending'
      ? row.created_at + ROTATION_PENDING_TTL_MS
      : null,
  };
}

export interface RotationActor { id: number; email?: string }

function audit(actor: RotationActor | undefined, action: string, node: InfraNode, detail = ''): void {
  if (!actor) return;
  recordAdminAudit(actor.id, action, 'infra_node', node.id,
    `${node.name} ${detail}`.trim(), actor.email ?? '');
}

function requireAgentNode(nodeId: string): InfraNode {
  const node = getInfraNodeWithToken(nodeId);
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
  options: { actor?: RotationActor; now?: number } = {},
): BeginRotationResult {
  const node = requireAgentNode(nodeId);
  const now = options.now ?? Date.now();
  const existing = getRow(nodeId);
  if (existing?.state === 'grace') {
    /* L7 (bughunt8): an expired grace row must not block rotation
       forever — the old token is already dead panel-side
       (wakeGraceToken honours the expiry). Clear it and proceed;
       a grace row with no expiry (legacy) is treated as expired
       once it is older than the grace window. */
    const graceEndsAt = existing.grace_expires_at
      ?? existing.updated_at + ROTATION_GRACE_MS;
    if (now < graceEndsAt) {
      throw new Error('Đang trong thời gian ân hạn của lần xoay trước: hoàn tất lần đó trước.');
    }
    database().query(
      "DELETE FROM node_token_rotations WHERE node_id = ? AND state = 'grace' AND updated_at = ?",
    ).run(nodeId, existing.updated_at);
    audit(options.actor, 'Xóa ân hạn xoay token đã hết hạn', node,
      '(token cũ đã hết ân hạn; bắt đầu lần xoay mới)');
  }
  if (existing?.state === 'pending') {
    if (now - existing.created_at <= ROTATION_PENDING_TTL_MS) {
      // M4: never silently overwrite a pending rotation — the token
      // already shown/installed would be orphaned as a live NEXT
      // credential the panel no longer knows.
      throw new Error(
        'Đã có lần xoay token đang chờ xác nhận. Xác nhận lần đó, hoặc hủy nó trước '
        + '(và xóa MICA_AGENT_TOKEN_NEXT trên node) rồi mới bắt đầu lần mới.');
    }
    // Expired pending: clear it (agent-side NEXT expiry in the env
    // snippet makes the installed token dead too).
    database().query(
      "DELETE FROM node_token_rotations WHERE node_id = ? AND state = 'pending' AND created_at = ?",
    ).run(nodeId, existing.created_at);
  }
  const newToken = randomBytes(32).toString('hex');
  ensureNodeTokenRotationSchema();
  const inserted = database().query(`INSERT INTO node_token_rotations
      (node_id, pending_token, previous_token, state, created_at, updated_at, grace_expires_at)
    VALUES (?, ?, '', 'pending', ?, ?, NULL)
    ON CONFLICT(node_id) DO NOTHING`)
    .run(nodeId, encryptSecret(newToken, `node-rotation:${nodeId}`), now, now).changes;
  if (inserted !== 1) {
    throw new Error('Lần xoay token vừa được bắt đầu bởi quản trị khác; tải lại để xem trạng thái.');
  }
  audit(options.actor, 'Bắt đầu xoay token Mica Agent', node);
  return {
    status: getTokenRotation(nodeId)!,
    newToken,
    envSnippet: [
      '# Thêm vào /etc/mica-agent.env trên node, rồi: systemctl restart mica-agent',
      `MICA_AGENT_TOKEN_NEXT=${newToken}`,
      `MICA_AGENT_TOKEN_NEXT_EXPIRES_AT=${new Date(now + ROTATION_PENDING_TTL_MS).toISOString()}`,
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
  const now = options.now ?? Date.now();
  if (now - row.created_at > ROTATION_PENDING_TTL_MS) {
    database().query(
      "DELETE FROM node_token_rotations WHERE node_id = ? AND state = 'pending' AND pending_token = ?",
    ).run(nodeId, row.pending_token);
    throw new Error(
      'Lần xoay token đã hết hạn chờ (7 ngày) nên bị hủy. Xóa MICA_AGENT_TOKEN_NEXT trên node, '
      + 'restart agent, rồi bắt đầu lần xoay mới.');
  }
  const pendingCipher = row.pending_token;
  const pendingToken = decryptSecret(pendingCipher, `node-rotation:${nodeId}`);
  const oldToken = node.auth_token;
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
  /* M4: node swap + rotation transition are ONE transaction, CASed on
     the exact pending row probed above. A concurrent begin/cancel or
     a crash can no longer leave the panel on the new token with the
     rotation still pending (which made a retry store the NEW token
     as the grace previous_token). */
  const db = database();
  const run = db.transaction((): { recovered: boolean } => {
    const currentRow = getRow(nodeId);
    if (!currentRow || currentRow.state !== 'pending'
      || currentRow.pending_token !== pendingCipher) {
      throw new Error('Lần xoay token vừa thay đổi bởi quản trị khác; tải lại và thử lại.');
    }
    const currentNode = requireAgentNode(nodeId);
    /* Legacy partial swap (pre-atomic crash): panel already on the new
       token. The old token is unrecoverable for the grace slot — store
       an empty previous instead of the new token, and say so. */
    const recovered = currentNode.auth_token === pendingToken;
    if (!recovered && currentNode.auth_token !== oldToken) {
      throw new Error('Token node vừa thay đổi bởi quản trị khác; tải lại và thử lại.');
    }
    if (!recovered) {
      saveInfraNode({
        id: currentNode.id, name: currentNode.name, driver: currentNode.driver,
        endpoint: currentNode.endpoint,
        authToken: pendingToken, defaultNode: currentNode.default_node,
        location: currentNode.location,
        cpuCores: currentNode.cpu_cores, ramGb: currentNode.ram_gb,
        diskGb: currentNode.disk_gb,
        enabled: currentNode.enabled === 1, actorId: options.actor?.id ?? 'system',
      });
    }
    const changed = db.query(`UPDATE node_token_rotations
      SET pending_token = '', previous_token = ?, state = 'grace',
          updated_at = ?, grace_expires_at = ?
      WHERE node_id = ? AND state = 'pending' AND pending_token = ?`)
      .run(
        recovered ? '' : encryptSecret(oldToken, `node-rotation:${nodeId}`),
        now, now + ROTATION_GRACE_MS, nodeId, pendingCipher,
      ).changes;
    if (changed !== 1) {
      throw new Error('Lần xoay token vừa thay đổi bởi quản trị khác; tải lại và thử lại.');
    }
    return { recovered };
  });
  const { recovered } = run.immediate();
  audit(options.actor, 'Xác nhận xoay token Mica Agent', node,
    recovered
      ? '(khôi phục sau swap dở dang: không còn token cũ cho ân hạn wake)'
      : '(ân hạn token cũ 24h cho wake callback)');
  return getTokenRotation(nodeId)!;
}

/** Probe whether the agent accepts a token. 'rejected' only on a
 *  definite 401/403; network/other failures are 'unknown' so callers
 *  never mistake a down node for a removed token (L3). */
async function probeTokenAccepted(
  node: InfraNode,
  token: string,
  probe?: (node: InfraNode) => Promise<boolean>,
): Promise<'accepted' | 'rejected' | 'unknown'> {
  if (probe) {
    try { return await probe({ ...node, auth_token: token }) ? 'accepted' : 'rejected'; }
    catch { return 'unknown'; }
  }
  try {
    await probeAgentHealth({ ...node, auth_token: token }, 5_000);
    return 'accepted'; // answered (Docker ping state is irrelevant here)
  } catch (error) {
    const status = (error as { status?: unknown })?.status;
    return status === 401 || status === 403 ? 'rejected' : 'unknown';
  }
}

/** Admin promoted NEXT to primary on the node and removed the old
 *  token: wipe the grace slot so the old token dies everywhere.
 *  L3: verified by probing — the current token must be accepted and
 *  the old (grace) token must be rejected — unless `force` is set
 *  (node unreachable; admin accepts the risk explicitly). */
export async function completeTokenRotation(
  nodeId: string,
  options: {
    actor?: RotationActor;
    probe?: (node: InfraNode) => Promise<boolean>;
    force?: boolean;
  } = {},
): Promise<void> {
  const node = requireAgentNode(nodeId);
  const row = getRow(nodeId);
  if (!row) return;
  if (row.state !== 'grace') {
    throw new Error('Lần xoay chưa qua bước xác nhận; hủy bằng cancel thay vì complete.');
  }
  if (!options.force) {
    const current = await probeTokenAccepted(node, node.auth_token, options.probe);
    if (current !== 'accepted') {
      throw new Error(
        'Chưa xác minh được agent chấp nhận token hiện tại của panel nên chưa hoàn tất xoay token. '
        + 'Kiểm tra node/agent rồi thử lại (hoặc hoàn tất cưỡng bức nếu node đang tắt hẳn).');
    }
    if (row.previous_token) {
      let previous = '';
      try { previous = decryptSecret(row.previous_token, `node-rotation:${nodeId}`); } catch { /* treated as gone */ }
      if (previous) {
        const old = await probeTokenAccepted(node, previous, options.probe);
        if (old === 'accepted') {
          throw new Error(
            'Agent vẫn chấp nhận token cũ: hãy đưa MICA_AGENT_TOKEN_NEXT thành MICA_AGENT_TOKEN, '
            + 'xóa token cũ + dòng NEXT/EXPIRES, restart agent, rồi hoàn tất lại. '
            + 'Hoàn tất lúc này sẽ làm wake callback ký bằng token cũ bị từ chối.');
        }
        if (old === 'unknown') {
          throw new Error(
            'Chưa xác minh được token cũ đã bị loại khỏi agent nên chưa hoàn tất xoay token. '
            + 'Kiểm tra node/agent rồi thử lại (hoặc hoàn tất cưỡng bức nếu node đang tắt hẳn).');
        }
      }
    }
  }
  // Round7 CAS: probes above awaited the node; another admin may
  // have force-completed and confirmed a NEW rotation meanwhile.
  // Delete only the exact grace row that was probed, never the new
  // rotation's grace slot.
  const changed = database().query(
    `DELETE FROM node_token_rotations
     WHERE node_id = ? AND state = 'grace' AND previous_token = ? AND updated_at = ?`,
  ).run(nodeId, row.previous_token, row.updated_at).changes;
  if (changed !== 1) {
    throw new Error('Lần xoay token vừa thay đổi bởi quản trị khác; tải lại và thử lại.');
  }
  audit(options.actor, 'Hoàn tất xoay token Mica Agent', node,
    options.force
      ? '(cưỡng bức, không probe được node; token cũ coi như đã bị loại bỏ)'
      : '(đã probe: token cũ bị agent từ chối)');
}

/** Abort before the swap. After the swap there is no cancel: the new
 *  token is live and the old one must be removed on the node. The
 *  installed NEXT stays agent-accepted until its env expiry or until
 *  the admin removes it — the audit/UI say so explicitly (L3). */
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
  const changed = database().query(
    "DELETE FROM node_token_rotations WHERE node_id = ? AND state = 'pending' AND pending_token = ?",
  ).run(nodeId, row.pending_token).changes;
  if (changed !== 1) {
    throw new Error('Lần xoay token vừa thay đổi bởi quản trị khác; tải lại và thử lại.');
  }
  audit(options.actor, 'Hủy xoay token Mica Agent', node,
    '(nhắc admin xóa MICA_AGENT_TOKEN_NEXT trên node + restart agent)');
}

/** Previous token still accepted for wake-callback signatures during
 *  the grace window (node signs with its primary = old token until
 *  promotion). Null outside grace / after expiry. */
export function wakeGraceToken(nodeId: string, now = Date.now()): string | null {
  const row = getRow(nodeId);
  if (!row || row.state !== 'grace' || !row.previous_token) return null;
  const graceEndsAt = row.grace_expires_at ?? row.updated_at + ROTATION_GRACE_MS;
  if (graceEndsAt <= now) return null;
  try {
    return decryptSecret(row.previous_token, `node-rotation:${nodeId}`);
  } catch {
    return null;
  }
}
