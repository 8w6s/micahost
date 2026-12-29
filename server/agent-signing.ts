import { createHash, createHmac, randomBytes } from 'node:crypto';

/**
 * Panel -> Mica Agent request signing (anti-replay).
 *
 * Mirrors the wake-callback scheme (server/shop/wake-node.ts /
 * agent/wake-proxy.ts): HMAC-SHA256 keyed by a domain-separated hash
 * of the per-node agent token, over a canonical string binding
 * method, path+query, timestamp, nonce and the body hash. The agent
 * (agent/agent.ts, standalone — algorithm duplicated there, keep in
 * sync; server/agent-signing.test.ts pins both to one vector)
 * verifies ±120s skew and claims each nonce once.
 *
 * The bearer token is still sent alongside (this round does not drop
 * it): signing only stops replay/tampering of a captured request
 * once the agent also requires it (MICA_AGENT_REQUIRE_SIGNING=1 on
 * the node, after every node runs a signing-aware agent). Until
 * then an unsigned request with a valid bearer still passes, so a
 * leaked bearer remains full access — dropping bearer is the
 * follow-up once require-signing is on everywhere.
 */

export const AGENT_SIGNING_MAX_SKEW_MS = 120_000;

export function agentRequestBodyHash(body: string | Uint8Array | ArrayBuffer | null | undefined): string {
  const hash = createHash('sha256');
  if (typeof body === 'string') hash.update(body);
  else if (body) hash.update(body instanceof ArrayBuffer ? new Uint8Array(body) : body);
  return hash.digest('hex');
}

/** Backup restore streams a potentially multi-GB archive: hashing
 *  it on the panel would mean spooling it first, and the agent
 *  streams it to a temp file. For that one route the signed body
 *  hash binds only the restore headers (paths / byte cap / clear
 *  paths) — method, path, timestamp and nonce are still signed, so
 *  replay is still refused. Đợt 24: the panel also sends the archive
 *  sha256 (x-mica-backup-sha256, feature-gated) bound into the
 *  signed hash; the agent hashes the received bytes and refuses
 *  before extract on mismatch. Agents without the feature keep the
 *  legacy behaviour (TLS/private network + archive validation). */
export function isAgentStreamBodyPath(path: string): boolean {
  return path.split('?')[0].endsWith('/backup/restore');
}

export function agentStreamBodyHash(headers: Headers): string {
  const sha256 = headers.get('x-mica-backup-sha256');
  /* Đợt 24: when the panel sends the archive sha256 (only to agents
     advertising 'restore-sha256'), it is bound into the signed hash
     (v2), so the header cannot be swapped in transit. Without the
     header the v1 formula is unchanged, so an old panel still signs
     validly to a new agent and vice versa. */
  if (sha256) {
    return createHash('sha256')
      .update([
        'mica-agent-stream-body-v2',
        headers.get('x-mica-backup-paths') ?? '',
        headers.get('x-mica-backup-max-bytes') ?? '',
        headers.get('x-mica-backup-clear-paths') ?? '',
        sha256.toLowerCase(),
      ].join('\n'))
      .digest('hex');
  }
  return createHash('sha256')
    .update([
      'mica-agent-stream-body-v1',
      headers.get('x-mica-backup-paths') ?? '',
      headers.get('x-mica-backup-max-bytes') ?? '',
      headers.get('x-mica-backup-clear-paths') ?? '',
    ].join('\n'))
    .digest('hex');
}

export function signAgentRequest(
  token: string,
  method: string,
  path: string,
  bodyHash: string,
  opts: { timestampMs?: number; nonce?: string } = {},
): Record<string, string> {
  const timestampMs = opts.timestampMs ?? Date.now();
  const nonce = opts.nonce ?? randomBytes(16).toString('hex');
  const key = createHash('sha256').update(`mica-agent-request-v1\0${token}`).digest();
  const canonical = `${method.toUpperCase()}\n${path}\n${timestampMs}\n${nonce}\n${bodyHash}`;
  const signature = createHmac('sha256', key).update(canonical).digest('hex');
  return {
    'x-mica-timestamp': String(timestampMs),
    'x-mica-nonce': nonce,
    'x-mica-signature': signature,
  };
}

/** Sign one panel->agent request. `headers` is the request's header
 *  set so far (needed for the stream-body restore binding above). */
export function signedAgentHeaders(
  token: string,
  method: string,
  path: string,
  body: BodyInit | null | undefined,
  headers: Headers,
): Record<string, string> {
  let bodyHash: string;
  if (isAgentStreamBodyPath(path)) {
    bodyHash = agentStreamBodyHash(headers);
  } else if (body === null || body === undefined || typeof body === 'string'
    || body instanceof Uint8Array || body instanceof ArrayBuffer) {
    bodyHash = agentRequestBodyHash(body as string | Uint8Array | ArrayBuffer | null | undefined);
  } else {
    // No caller sends Blob/FormData/stream bodies outside the restore
    // route; refusing beats signing a hash the agent cannot match
    // (it buffers + hashes the real bytes for every other route).
    throw new Error('unsupported agent request body type for signing');
  }
  return signAgentRequest(token, method, path, bodyHash);
}
