/**
 * Production smoke test: `bun run smoke -- https://micahost.space`
 * (or SMOKE_BASE_URL=https://... bun run smoke). Exit 0 = all checks pass,
 * 1 = a check failed, 2 = usage error. Read-only GETs, no credentials.
 *
 * Checks, through the public reverse proxy exactly as a visitor hits them:
 *   GET /health       API deep health (status ok|degraded, db ok, not demo mode)
 *   GET /api/health   web process health (db ok)
 *   GET /api/catalog  public catalog JSON (products array, no DEMO products)
 *   GET /login/       login page renders a password field
 *   GET /register/    register page renders a password field
 *   GET /             storefront renders
 *   GET /api/metrics  gated: 401/403 without token/admin session
 *   GET /wake/<bad>   invalid wake token is 404 (never wakes anything)
 *   POST /api/agent/wake  unsigned agent callback reaches the handler
 *                     (401 missing signature, or 409 wake mode off) —
 *                     never the middleware Origin 403 (bughunt6 M1)
 *   GET /panel/demo/ + /ui-kit/  demo previews locked (404) in production;
 *                     set SMOKE_ALLOW_DEMO=1 only when smoking a demo host
 */

const baseArg = process.argv.slice(2).find((arg) => arg !== '--') ?? process.env.SMOKE_BASE_URL;
if (!baseArg) {
  console.error('Usage: bun run smoke -- <base-url>   e.g. bun run smoke -- https://micahost.space');
  process.exit(2);
}
let base: URL;
try {
  base = new URL(baseArg);
} catch {
  console.error(`Invalid base URL: ${baseArg}`);
  process.exit(2);
}
// Đợt 17: never echo credentials from the base URL into smoke logs,
// and fail usage (exit 2) instead of a wall of misleading FAILs.
if (base.username || base.password) {
  console.error('Base URL must not contain credentials (user:pass@host); smoke runs unauthenticated.');
  process.exit(2);
}
if (base.protocol !== 'https:' && base.protocol !== 'http:') {
  console.error(`Base URL must be http(s), got ${base.protocol}`);
  process.exit(2);
}
if (base.protocol === 'http:') {
  console.warn('smoke warning: base URL is http:// — production smoke should use https:// (redirects may mask proxy/TLS problems).');
}
const timeoutMs = Number(process.env.SMOKE_TIMEOUT_MS ?? 10_000);
if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
  console.error(`SMOKE_TIMEOUT_MS must be a positive integer (got "${process.env.SMOKE_TIMEOUT_MS}").`);
  process.exit(2);
}

interface CheckResult { name: string; ok: boolean; detail: string }

// Round7: cap response bodies — smoke runs against a possibly
// compromised host and must not OOM on an unbounded reply.
async function readBodyCapped(response: Response, cap = 1024 * 1024): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > cap) { await reader.cancel().catch(() => {}); break; }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function fetchCheck(
  name: string,
  path: string,
  validate: (response: Response, body: string) => string | null,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<CheckResult> {
  const url = new URL(path, base).toString();
  try {
    const response = await fetch(url, {
      method: init.method,
      body: init.body,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'micahost-smoke/1.0', ...init.headers },
    });
    const body = await readBodyCapped(response);
    const problem = validate(response, body);
    return problem
      ? { name, ok: false, detail: `${url} -> ${problem}` }
      : { name, ok: true, detail: `${url} -> HTTP ${response.status}` };
  } catch (error) {
    return { name, ok: false, detail: `${url} -> ${error instanceof Error ? error.message : String(error)}` };
  }
}

function jsonField(body: string, field: string): unknown {
  try {
    return (JSON.parse(body) as Record<string, unknown>)[field];
  } catch {
    return undefined;
  }
}

const checks: Array<Promise<CheckResult>> = [
  fetchCheck('api-health', '/health', (response, body) => {
    if (response.status !== 200) return `HTTP ${response.status} (body: ${body.slice(0, 200)})`;
    const status = jsonField(body, 'status');
    if (status !== 'ok' && status !== 'degraded') return `status=${String(status)}`;
    const db = (jsonField(body, 'checks') as { db?: { ok?: boolean } } | undefined)?.db;
    if (db && db.ok !== true) return 'db check not ok';
    if (jsonField(body, 'mode') === 'demo') return 'health mode=demo: demo flags are on in production';
    return null;
  }),
  fetchCheck('web-health', '/api/health', (response, body) => {
    if (response.status !== 200) return `HTTP ${response.status} (body: ${body.slice(0, 200)})`;
    const status = jsonField(body, 'status');
    const ok = jsonField(body, 'ok');
    if (status !== 'ok' && status !== 'degraded' && ok !== true) return `status=${String(status)} ok=${String(ok)}`;
    return null;
  }),
  fetchCheck('catalog', '/api/catalog', (response, body) => {
    if (response.status !== 200) return `HTTP ${response.status}`;
    const products = jsonField(body, 'products');
    if (!Array.isArray(products)) return 'products is not an array';
    const demo = products.find((item) => {
      const row = item as { id?: unknown; name?: unknown };
      return row.id === 'micahost-demo-vps'
        || (typeof row.name === 'string' && row.name.startsWith('DEMO '));
    });
    if (demo) return 'catalog exposes a DEMO product';
    return null;
  }),
  fetchCheck('login-page', '/login/', (response, body) => {
    if (response.status !== 200) return `HTTP ${response.status}`;
    if (!/type=["']password["']/.test(body)) return 'no password field in HTML';
    return null;
  }),
  fetchCheck('register-page', '/register/', (response, body) => {
    if (response.status !== 200) return `HTTP ${response.status}`;
    if (!/type=["']password["']/.test(body)) return 'no password field in HTML';
    return null;
  }),
  fetchCheck('metrics-gated', '/api/metrics', (response) => {
    if (response.status !== 401 && response.status !== 403) {
      return `HTTP ${response.status}, expected 401/403 unauthenticated`;
    }
    return null;
  }),
  fetchCheck('agent-wake-callback-reaches-handler', '/api/agent/wake', (response) => {
    // No Origin header (like the agent's fetch): middleware must exempt
    // this signed-callback path. 401 = handler rejected the missing
    // signature; 409 = wake mode is not node. 403 = Origin check ate it.
    if (response.status !== 401 && response.status !== 409) {
      return `HTTP ${response.status}, expected 401/409 from the wake handler (403 means middleware Origin check blocked the agent callback)`;
    }
    return null;
  }, {
    method: 'POST',
    body: JSON.stringify({ v: 1, nodeId: 'smoke', serviceId: 'smoke' }),
    headers: { 'content-type': 'application/json' },
  }),
  fetchCheck('wake-invalid-token', '/wake/smoke-invalid-token', (response) => {
    // 429 = wake rate limiter already tripped; either way nothing woke.
    if (response.status !== 404 && response.status !== 429) {
      return `HTTP ${response.status}, expected 404 for an invalid wake token`;
    }
    return null;
  }),
  ...(process.env.SMOKE_ALLOW_DEMO === '1' ? [] : [
    fetchCheck('demo-panel-locked', '/panel/demo/', (response) => {
      if (response.status !== 404) {
        return `HTTP ${response.status}, expected 404 (demo preview must be locked in production)`;
      }
      return null;
    }),
    fetchCheck('ui-kit-locked', '/ui-kit/', (response) => {
      if (response.status !== 404) {
        return `HTTP ${response.status}, expected 404 (UI kit must be locked in production)`;
      }
      return null;
    }),
  ]),
  fetchCheck('storefront', '/', (response, body) => {
    if (response.status !== 200) return `HTTP ${response.status}`;
    if (body.length < 500) return `suspiciously small HTML (${body.length} bytes)`;
    return null;
  }),
];

const results = await Promise.all(checks);
let failed = 0;
for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.name}: ${result.detail}`);
  if (!result.ok) failed += 1;
}
console.log(failed ? `smoke FAILED: ${failed}/${results.length} check(s) failed` : `smoke ok: ${results.length}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);

export {};
