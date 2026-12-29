import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp28 (2026-12-28): API & developer access / automation.
// Competitors publish it: Pterodactyl docs (crawl 1 day) describe a
// Client API with per-user API keys (Bearer, optional allowed IPs);
// GameServerKings docs (crawl 3 hours) publish the same panel API for
// power/console/files/backups/schedules; Square Cloud help (crawl
// 1 day) publishes GitHub auto-deploy on push, webhook deploy and a
// CLI; Discloud blog (crawl <1 hour) publishes GitHub integration,
// CLI and VS Code token deploy; PlayNHost (crawl 4 days) publishes
// deploy-on-push webhooks plus scoped CI tokens. Micahost truth: no
// customer API keys/REST API/CLI/outbound webhooks/git deploy — the
// panel API is session-cookie + origin-checked internal plumbing;
// shareable tokens that exist are the revocable wake link, the guest
// split-bill link and recipe share codes; code arrives via the panel
// file manager (64 MB/file) and the code env store has no panel UI
// caller yet. Mismatch fixed: code-page copy claimed customers paste
// tokens in a panel form that does not exist.
describe('comp28 api/developer-access truth anchored to code', () => {
  test('panel API is session + origin internal plumbing, not a customer API', () => {
    const api = read('src/pages/api/panel/[id]/[action].ts');
    expect(api).toContain('const account = context.locals.account;');
    expect(api).toContain("return errJson(m, 'invalidOrigin', 403);");
    // No customer API-key table/route exists in server code.
    const accounts = read('server/accounts.ts');
    expect(accounts).not.toContain('customer_api_keys');
    expect(accounts).not.toContain('api_keys');
    // Metrics stay admin/token-only, health stays coarse-public.
    expect(read('src/pages/api/metrics.ts')).toContain('never public');
    expect(read('src/pages/api/health.ts')).toContain('public health is a coarse status only');
    // Agent bearer token is node plumbing, never customer-facing copy.
    expect(read('server/mica-agent.ts')).toContain('node.auth_token');
  });

  test('shareable tokens that exist: wake link, guest link, recipe share code', () => {
    const wake = read('src/pages/api/wake/[token].ts');
    expect(wake).toContain('Token is revocable (wake_links jti');
    expect(wake).toContain('rate-limited per IP');
    const panelApi = read('src/pages/api/panel/[id]/[action].ts');
    expect(panelApi).toContain('rotateWakeLink(service.id');
    expect(panelApi).toContain('revokeWakeLinks(service.id');
    expect(read('src/pages/api/sessions/guest/[token]/index.ts')).toContain('getGuestSessionView(token)');
    expect(read('src/pages/api/recipes/_shared.ts')).toContain('share_code: view.share_code');
    // Inbound webhooks are payment providers only.
    const metrics = read('server/metrics.ts');
    expect(metrics).toContain("'/api/payments/sepay/webhook'");
    expect(metrics).not.toContain('/api/webhooks');
  });

  test('code deploy is file-manager only; env store has no panel UI caller', () => {
    expect(read('server/docker.ts')).toContain('DOCKER_UPLOAD_CAP_BYTES = 64 * 1024 * 1024');
    // No git deploy plumbing in code hosting.
    const codeHosting = read('server/code-hosting.ts');
    expect(codeHosting).not.toContain('git clone');
    expect(codeHosting).not.toContain('git pull');
    // Env endpoint exists (session auth, masked) but no component calls it.
    const env = read('src/pages/api/code/[id]/env.ts');
    expect(env).toContain('Secrets are write-only here');
    expect(env).toContain('const account = locals.account;');
    expect(read('src/components/GameServerPanel.astro')).not.toContain('/api/code/');
    expect(read('src/components/CustomerWorkspace.astro')).not.toContain('/api/code/');
    // Copy no longer promises a panel token form.
    expect(read('src/lib/locales/surfaces-vi.ts')).not.toContain('Dán token trong panel');
    expect(read('src/lib/locales/surfaces-en.ts')).not.toContain('Paste tokens in the panel');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('Panel chưa có form để bạn tự nhập');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('no form yet for entering or editing');
  });

  test('copy surfaces: FAQ q19, order notes, panel card, tab aliases', () => {
    expect(read('src/lib/locales/vi.ts')).toContain("q19: 'Micahost có API key, REST API, CLI, webhook hay deploy từ Git không?'");
    expect(read('src/lib/locales/en.ts')).toContain("q19: 'Does Micahost have API keys, a REST API, a CLI, webhooks or Git deploy?'");
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[m.landing.faq.q19, m.landing.faq.a19]');
    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(vi).toContain('apiShort:');
    expect(vi).toContain('codeApiShort:');
    expect(en).toContain('apiShort:');
    expect(en).toContain('codeApiShort:');
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('data-order-api-note');
    expect(ws).toContain('data-mobile-api-tag');
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('data-panel-api');
    expect(panel).toContain("const legacyApiTabAliases = ['api', 'api-keys', 'apikeys', 'cli', 'webhooks', 'webhook', 'deploy', 'git', 'tokens', 'automation'];");
    expect(read('src/pages/panel/[id].astro')).toContain("'api', 'api-keys', 'apikeys', 'cli', 'webhooks', 'webhook', 'deploy', 'git', 'tokens', 'automation'");
  });
});
