import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import {
  agentRequestBodyHash,
  agentStreamBodyHash,
  signAgentRequest,
  signedAgentHeaders,
} from './agent-signing';
import {
  AGENT_FEATURES,
  agentRequestBodyHash as agentBodyHash,
  agentStreamBodyHash as agentStreamHash,
  expectedAgentRequestSignature,
  resetAgentSigningReplayCache,
  verifyAgentRequestSignature,
} from '../agent/agent';
import { probeAgentHealth } from './mica-agent';
import type { InfraNode } from './shop';

/* Panel -> agent request signing: panel signer (server/agent-signing.ts)
   and agent verifier (agent/agent.ts, standalone duplicate) must agree
   byte-for-byte, and replay/tamper/stale/unsigned cases must fail
   closed exactly where require-signing says so. */

const TOKEN = 'agent-token-for-signing-tests-0123456789';
const NEXT = 'agent-token-next-for-signing-tests-01234';
const NOW = 1_800_000_000_000;

beforeEach(() => resetAgentSigningReplayCache());
afterEach(() => resetAgentSigningReplayCache());

function verify(
  headers: Record<string, string>,
  opts: {
    method?: string; path?: string; body?: string;
    tokens?: string[]; requireSigning?: boolean; now?: number;
  } = {},
) {
  return verifyAgentRequestSignature({
    method: opts.method ?? 'POST',
    pathWithQuery: opts.path ?? '/v1/servers/abc/power',
    headers: new Headers(headers),
    bodyHash: agentBodyHash(new TextEncoder().encode(opts.body ?? '{"action":"start"}')),
    tokens: opts.tokens ?? [TOKEN],
    requireSigning: opts.requireSigning ?? false,
    now: opts.now ?? NOW,
  });
}

function signed(opts: { method?: string; path?: string; body?: string; token?: string; nonce?: string; timestampMs?: number } = {}) {
  return signAgentRequest(
    opts.token ?? TOKEN,
    opts.method ?? 'POST',
    opts.path ?? '/v1/servers/abc/power',
    agentRequestBodyHash(opts.body ?? '{"action":"start"}'),
    { timestampMs: opts.timestampMs ?? NOW, nonce: opts.nonce ?? 'nonce-0123456789abcdef' },
  );
}

test('panel signature verifies on the agent (shared vector)', () => {
  const headers = signed();
  // Pin the exact wire value so a drift on either side breaks here.
  expect(headers['x-mica-signature']).toBe(expectedAgentRequestSignature(
    TOKEN, 'POST', '/v1/servers/abc/power', NOW, 'nonce-0123456789abcdef',
    agentRequestBodyHash('{"action":"start"}')));
  expect(verify(headers)).toEqual({ ok: true, signed: true });
  expect(AGENT_FEATURES).toContain('request-signing');
});

test('tampered body, path, or method fails verification', () => {
  expect(verify(signed(), { body: '{"action":"stop"}' }).ok).toBe(false);
  resetAgentSigningReplayCache();
  expect(verify(signed(), { path: '/v1/servers/abc/command' }).ok).toBe(false);
  resetAgentSigningReplayCache();
  expect(verify(signed(), { method: 'DELETE' }).ok).toBe(false);
  resetAgentSigningReplayCache();
  expect(verify(signed({ token: 'wrong-token-wrong-token-wrong-token-00' })).ok).toBe(false);
});

test('stale timestamp and replayed nonce fail; failed verify does not burn the nonce', () => {
  expect(verify(signed({ timestampMs: NOW - 121_000 })).ok).toBe(false);
  expect(verify(signed({ timestampMs: NOW + 121_000, nonce: 'nonce-future-0123456789' })).ok).toBe(false);
  // Within ±120s passes.
  expect(verify(signed({ timestampMs: NOW - 119_000, nonce: 'nonce-skew-0123456789ab' })).ok).toBe(true);

  const headers = signed({ nonce: 'nonce-replay-0123456789' });
  expect(verify(headers).ok).toBe(true);
  expect(verify(headers)).toEqual({ ok: false, error: 'replayed nonce' });

  // A bad-signature attempt must not claim the nonce for the real one.
  const good = signed({ nonce: 'nonce-unburned-012345678' });
  expect(verify({ ...good, 'x-mica-signature': '0'.repeat(64) }).ok).toBe(false);
  expect(verify(good).ok).toBe(true);
});

test('unsigned passes only when require-signing is off; partial headers always fail', () => {
  expect(verify({})).toEqual({ ok: true, signed: false });
  expect(verify({}, { requireSigning: true })).toEqual({ ok: false, error: 'request signature required' });
  expect(verify({ 'x-mica-timestamp': String(NOW) }).ok).toBe(false);
  expect(verify({ 'x-mica-nonce': 'nonce-partial-0123456789' }, { requireSigning: true }).ok).toBe(false);
});

test('rotation NEXT token verifies alongside the current token', () => {
  const headers = signed({ token: NEXT, nonce: 'nonce-next-0123456789abcd' });
  expect(verify(headers, { tokens: [TOKEN, NEXT] }).ok).toBe(true);
  resetAgentSigningReplayCache();
  expect(verify(headers, { tokens: [TOKEN] }).ok).toBe(false);
});

test('stream-body (backup restore) binding matches panel and agent', () => {
  const headers = new Headers({
    'x-mica-backup-paths': Buffer.from(JSON.stringify(['world']), 'utf8').toString('base64url'),
    'x-mica-backup-max-bytes': '1073741824',
  });
  expect(agentStreamBodyHash(headers)).toBe(agentStreamHash(headers));
  const path = '/v1/servers/abc/backup/restore';
  const sig = signedAgentHeaders(TOKEN, 'POST', path, new ReadableStream(), headers);
  const verdict = verifyAgentRequestSignature({
    method: 'POST', pathWithQuery: path,
    headers: new Headers({ ...Object.fromEntries(headers), ...sig }),
    bodyHash: agentStreamHash(headers),
    tokens: [TOKEN], requireSigning: true, now: Date.now(),
  });
  expect(verdict.ok).toBe(true);
  // Tampering with the signed restore headers breaks it.
  resetAgentSigningReplayCache();
  const tampered = new Headers({ ...Object.fromEntries(headers), ...sig });
  tampered.set('x-mica-backup-paths', Buffer.from(JSON.stringify(['plugins']), 'utf8').toString('base64url'));
  expect(verifyAgentRequestSignature({
    method: 'POST', pathWithQuery: path, headers: tampered,
    bodyHash: agentStreamHash(tampered),
    tokens: [TOKEN], requireSigning: true, now: Date.now(),
  }).ok).toBe(false);
});

test('agentFetch signs panel requests (health probe carries valid headers)', async () => {
  const originalFetch = globalThis.fetch;
  let seen: { url: string; headers: Headers } | null = null;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen = { url: String(url), headers: new Headers(init?.headers) };
    return new Response(JSON.stringify({
      ok: true, agent: 'mica-agent/0.5', protocol: 1,
      features: [...AGENT_FEATURES], requestSigningRequired: true,
    }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const node = {
      id: 'node-1', name: 'node-1', driver: 'mica-agent',
      endpoint: 'http://127.0.0.1:9710', auth_token: TOKEN,
    } as unknown as InfraNode;
    const probe = await probeAgentHealth(node);
    expect(probe.ok).toBe(true);
    expect(probe.features).toContain('request-signing');
  } finally {
    globalThis.fetch = originalFetch;
  }
  expect(seen).not.toBeNull();
  const headers = seen!.headers;
  expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  const verdict = verifyAgentRequestSignature({
    method: 'GET', pathWithQuery: '/v1/health', headers,
    bodyHash: agentBodyHash(new Uint8Array()),
    tokens: [TOKEN], requireSigning: true,
  });
  expect(verdict).toEqual({ ok: true, signed: true });
});
