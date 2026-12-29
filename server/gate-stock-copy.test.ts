import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Launch blocker 2 (2026-12-28): no Singapore node/stock is secured yet
// (stock watch: KS-GAME-sgp + RISE-GAME-1-sgp both unavailable at sgp),
// so public copy must not state Singapore hosting/ping unconditionally.
// Every Singapore claim is conditional on the plan listing Singapore,
// and buying surfaces say sales wait for a real node/stock.
test('public copy: Singapore ping is conditional, never promised as available', () => {
  const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
  const surfacesEn = read('src/lib/locales/surfaces-en.ts');
  expect(surfacesVi).toContain('chỉ bán khi đã có node/stock Singapore thật');
  expect(surfacesEn).toContain('sold only once a real Singapore node/stock exists');
  expect(surfacesVi).not.toContain("pingShort: 'Máy đặt ở Singapore");
  expect(surfacesVi).not.toContain("pingTitle: 'Ping: máy đặt ở Singapore'");
  expect(surfacesEn).not.toContain("pingShort: 'Servers run in Singapore");
  expect(surfacesEn).not.toContain("pingTitle: 'Ping: servers run in Singapore'");

  const vi = read('src/lib/locales/vi.ts');
  const en = read('src/lib/locales/en.ts');
  expect(vi).toContain('Gói game ghi khu vực Singapore thì máy đặt ở Singapore (chỉ bán khi đã có node/stock Singapore thật)');
  expect(en).toContain('sold only once a real Singapore node/stock exists');
  expect(vi).not.toContain('Máy game đặt ở Singapore (ping xem');
  expect(en).not.toContain('Game servers sit in Singapore');

  // Admin launch readout carries the fail-closed stock warning.
  const launch = read('src/components/AdminLaunch.astro');
  expect(launch).toContain('không quảng cáo ping Singapore như đã có sẵn tới khi giữ được stock');
  expect(launch).toContain('Waitlist/quan tâm chưa trả không bao giờ tính vào cổng cứng');
});
