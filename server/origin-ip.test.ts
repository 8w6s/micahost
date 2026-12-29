import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import {
  customerDisplayHost, customerPanelUrl, formatCustomerHostPort, isIpLiteralHost, redactOriginText,
} from '../src/lib/public-address';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('customer host: hostname only, provider IP literal skipped', () => {
  expect(customerDisplayHost('203.0.113.10', 'survival.play.micahost.space'))
    .toBe('survival.play.micahost.space');
  expect(customerDisplayHost('203.0.113.10')).toBeNull();
  expect(customerDisplayHost('[2001:db8::1]')).toBeNull();
  expect(formatCustomerHostPort('203.0.113.10', 25571)).toBeNull();
  expect(formatCustomerHostPort('survival.play.micahost.space', 25571))
    .toBe('survival.play.micahost.space:25571');
  expect(isIpLiteralHost('203.0.113.10:25571')).toBe(true);
  expect(isIpLiteralHost('play.micahost.space')).toBe(false);
});

test('customer panel URL: https hostname only, legacy node URL dropped', () => {
  expect(customerPanelUrl('http://203.0.113.10:3000/')).toBe('');
  expect(customerPanelUrl('https://203.0.113.10/')).toBe('');
  expect(customerPanelUrl('https://srv-abc.micahost.local/')).toBe('');
  expect(customerPanelUrl('https://app.micahost.space/')).toBe('https://app.micahost.space/');
});

test('customer surfaces do not render raw service IP', () => {
  for (const f of [
    'src/components/PanelDashboard.astro',
    'src/components/Workspace.astro',
    'src/components/CustomerWorkspace.astro',
    'src/components/GameServerPanel.astro',
    'src/components/HostingPanel.astro',
  ]) {
    const src = read(f);
    expect(src).not.toContain('publicDisplayHost(srv.ip_address');
    expect(src).not.toContain('item.ip_address, item.hostname');
    expect(src).not.toContain('service.ip_address?.trim()');
  }
  // Provisioning never persists node host:port as customer URL.
  expect(read('server/shop.ts')).not.toContain('http://${publicHost}:${created.hostPort}/');
  // Middleware strips origin server headers.
  expect(read('src/middleware.ts')).toContain("headers.delete('server')");
});

test('provision error text redacts origin endpoint', () => {
  expect(redactOriginText('dial tcp 203.0.113.10:2375 refused https://node.example.gg:2376/x'))
    .toBe('dial tcp [micahost] refused [micahost]');
});
