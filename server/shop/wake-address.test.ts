import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { selectPublicWakeAddress } from './wake-link';

/* UX M5: wake page must show the synced pretty subdomain, never an
   internal *.local hostname. */
test('wake address prefers synced subdomain over internal hostname', () => {
  expect(selectPublicWakeAddress({
    syncedAddress: 'survival-smp.play.micahost.demo',
    hostname: 'survival.micahost.local',
    ipAddress: '203.0.113.9',
    port: 25577,
  })).toBe('survival-smp.play.micahost.demo');
});

test('wake address falls back to public host with published port', () => {
  expect(selectPublicWakeAddress({
    syncedAddress: null,
    hostname: 'node1.example.net',
    ipAddress: null,
    port: 25577,
  })).toBe('node1.example.net:25577');
  // Origin-IP rule: raw node IP is never the public wake address.
  expect(selectPublicWakeAddress({
    hostname: 'survival.micahost.local',
    ipAddress: '203.0.113.9',
    port: 25577,
  })).toBeNull();
  expect(selectPublicWakeAddress({
    hostname: 'https://node1.example.net:25565/path',
    port: 25577,
  })).toBe('node1.example.net:25565');
});

test('wake address never renders internal names or private IPs', () => {
  for (const hostname of [
    'a.micahost.local', 'a.internal', 'a.lan', 'a.home', 'localhost',
    '10.0.0.5', '172.16.1.2', '192.168.1.9', '127.0.0.1', '[::1]',
  ]) {
    expect(selectPublicWakeAddress({ hostname, ipAddress: null, port: 25565 }))
      .toBeNull();
  }
  expect(selectPublicWakeAddress({})).toBeNull();
});
