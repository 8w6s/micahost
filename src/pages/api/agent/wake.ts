import type { APIRoute } from 'astro';
import { handleAgentWakeRequest } from '../../../../server/shop';
import { readTextBody } from '../../../../server/http-body';

export const prerender = false;

/**
 * Signed agent -> panel wake callback (node-side wake-on-join,
 * MICAHOST_WAKE_MODE=node). No session auth: the HMAC signature keyed
 * from the per-node agent token IS the authentication (timestamp window
 * + nonce replay cache + service-belongs-to-node + rate limits in
 * server/shop/wake-node.ts). The panel stays the wake authority —
 * requestWakeOnJoin applies every billing/suspension guard, and the
 * agent fails closed when this endpoint is unreachable.
 */

const MAX_BODY_BYTES = 16 * 1024;

const json = (body: unknown, status = 200) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store' },
});

export const POST: APIRoute = async (context) => {
  /* Round5: stream with a hard cap — request.text() buffered a
     chunked body of any size before the length check (middleware's
     generic 2MiB cap was the only bound, not this route's 16KiB). */
  let rawBody = '';
  try {
    rawBody = await readTextBody(context.request, MAX_BODY_BYTES);
  } catch {
    return json({ accepted: false, reason: null, error: 'body too large' }, 413);
  }
  if (!rawBody) {
    return json({ accepted: false, reason: null, error: 'body too large' }, 413);
  }
  const headers = context.request.headers;
  const result = await handleAgentWakeRequest(rawBody, {
    nodeId: headers.get('x-mica-node-id'),
    timestamp: headers.get('x-mica-timestamp'),
    nonce: headers.get('x-mica-nonce'),
    signature: headers.get('x-mica-signature'),
  });
  return json(result.body, result.status);
};
