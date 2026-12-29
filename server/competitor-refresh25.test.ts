import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp25 (2026-12-28): IP address & port allocation / dedicated IP.
// Competitors publish the allocation model: Sparked Host (crawl 1 day)
// sells a Dedicated IP/Port add-on (+$4/mo) for the default 25565 Java
// or 19132 Bedrock port; LumineCloud VN (crawl 17 days) explains shared
// hosting gets a random port (IP:Port) vs dedicated IP keeping the
// default port; PikaMC VN (crawl 1 day) offers a free subdomain instead
// of the raw IP:port; FortNet (crawl <1 hour) documents SRV hiding the
// port for Java while Bedrock still needs the port.
// Micahost truth: game containers publish egg ports with an empty
// HostPort, so Docker/the agent assigns an ephemeral host port on the
// shared node public host — no dedicated-IP/default-port product, no
// port choice. Address is stable across restart/sleep-wake/in-place
// upgrade (same container / DB-only upgrade), can change on container
// recreate or node move. Free subdomain (feature-gated) hides the port
// for Minecraft Java via SRV; other games use fqdn:port. No dedicated
// IPv6 promise. Mismatch fixed: panel preview showed a 25565 allocation.
describe('comp25 IP/port allocation truth anchored to code', () => {
  test('host ports are system-assigned on the shared node host, never chosen', () => {
    // Docker-direct and agent both publish with empty HostPort unless a
    // hostPort is supplied — and the shop provision path never supplies one.
    expect(read('server/docker.ts')).toContain("[{ HostPort: '' }]");
    expect(read('agent/agent.ts')).toContain("p.hostPort ? String(p.hostPort) : ''");
    const shop = read('server/shop.ts');
    expect(shop).toContain('ports: provision.ports');
    // Egg port specs carry containerPort/protocol only — no hostPort choice.
    expect(read('server/mica-agent.ts')).toContain('.map(({ containerPort, protocol }) => ({ containerPort, protocol }))');
    // Public address = node NAT public host (shared), persisted port.
    expect(shop).toContain('const publicHost = (targetNode.nat_public_host');
    expect(shop).toContain("UPDATE services SET published_host_port = ? WHERE id = ?");
    // No dedicated-IP product surface in customer copy/order paths.
    for (const rel of ['src/components/CustomerWorkspace.astro', 'src/pages/order/index.astro']) {
      expect(read(rel)).not.toMatch(/dedicated.?ip.*(addon|add-on|\+\$|mua thêm)/i);
    }
  });

  test('subdomain hides port only for Minecraft Java; others keep fqdn:port', () => {
    const sub = read('server/shop/subdomain.ts');
    // Bughunt58: non-Minecraft with no synced port shows no address
    // (a bare fqdn reads as the default port), never fqdn alone.
    expect(sub).toContain('const address = minecraft');
    expect(sub).toContain('`${row.fqdn}:${row.target_port}`');
    expect(sub).toContain('Bedrock is UDP and must NOT get a _minecraft._tcp SRV record');
    // Feature is off unless the game domain is configured.
    expect(sub).toContain('MICAHOST_GAME_DOMAIN');
  });

  test('published copy states shared IP, no dedicated IP, stability limits', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('q16:');
    expect(vi).toContain('không phải IP riêng và không phải cổng mặc định');
    expect(vi).toContain('không bán addon IP riêng');
    expect(vi).toContain('tạo lại container hoặc chuyển node');
    expect(en).toContain('q16:');
    expect(en).toContain('not a dedicated IP and not the game default port');
    expect(en).toContain('does not currently sell a dedicated-IP');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('m.landing.faq.q16');
    for (const rel of ['src/lib/locales/surfaces-vi.ts', 'src/lib/locales/surfaces-en.ts']) {
      expect(read(rel)).toContain('addressShort:');
      expect(read(rel)).toContain('addressStickyTag:');
    }
    expect(read('src/lib/locales/legal-vi.ts')).toContain('Địa chỉ IP và cổng (server game)');
    expect(read('src/lib/locales/legal-en.ts')).toContain('IP address and port (game servers)');
    expect(read('src/components/CustomerWorkspace.astro')).toContain('data-order-address-note');
    expect(read('src/components/CustomerWorkspace.astro')).toContain('data-mobile-address-tag');
    expect(read('src/pages/order/index.astro')).toContain('data-order-address-note');
    expect(read('src/components/GameServerPanel.astro')).toContain('data-shared-address-note');
  });

  test('panel preview no longer implies a default 25565 allocation', () => {
    const panel = read('src/pages/panel/[id].astro');
    expect(panel).toContain('port: 41027, container_port: 25565');
    expect(panel).not.toContain("ip_alias: 'play.example.test', port: 25565");
  });
});
