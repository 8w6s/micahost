import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import {
  MODRINTH_API_SPACING_MS,
  UpstreamThrottleBusy,
  noteUpstreamCooldown,
  resetUpstreamThrottleForTests,
  throttledUpstream,
  upstreamSpacingMs,
} from './upstream-throttle';
import {
  RecipeArtifactError,
  fetchWithRateLimitBackoff,
} from './egg-recipes';

afterEach(() => resetUpstreamThrottleForTests());

test('M5: spacing leaves margin under the 300/min Modrinth fleet limit', () => {
  expect(MODRINTH_API_SPACING_MS).toBe(240);
  expect(60_000 / MODRINTH_API_SPACING_MS).toBeLessThan(300);
  expect(upstreamSpacingMs('api.modrinth.com')).toBe(240);
  expect(upstreamSpacingMs('hangar.papermc.io')).toBe(260);
  expect(upstreamSpacingMs('cdn.modrinth.com')).toBe(50);
});

test('M5: 429 cooldown applies to already-queued waiters', async () => {
  const starts: number[] = [];
  const t0 = Date.now();
  const run = () => {
    starts.push(Date.now() - t0);
    return Promise.resolve('ok');
  };
  const first = throttledUpstream('api.modrinth.com',
    { spacingMs: 30, maxWaitMs: 5_000 }, run);
  const second = throttledUpstream('api.modrinth.com',
    { spacingMs: 30, maxWaitMs: 5_000 }, run);
  /* A 429 lands while the second caller is queued for its
     pre-cooldown slot (~30ms): it must not fire inside the
     cooldown window. */
  await new Promise((resolve) => setTimeout(resolve, 10));
  noteUpstreamCooldown('api.modrinth.com', 150);
  await Promise.all([first, second]);
  expect(starts).toHaveLength(2);
  expect(starts[0]).toBeLessThan(30);
  expect(starts[1]).toBeGreaterThanOrEqual(140);
});

test('M5: queue cap and max wait fail fast instead of piling up', async () => {
  noteUpstreamCooldown('api.modrinth.com', 60_000);
  const error = await throttledUpstream('api.modrinth.com',
    { spacingMs: 0, maxWaitMs: 100 }, async () => 'never')
    .then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(UpstreamThrottleBusy);
});

test('M5: recipe registry calls are spaced and share the cooldown', async () => {
  const starts: number[] = [];
  const fetchHttp = (async () => {
    starts.push(Date.now());
    return new TextEncoder().encode('ok');
  }) as never;
  const url = 'https://api.modrinth.com/v2/version/AbC123xY';
  await fetchWithRateLimitBackoff(fetchHttp, url, 1024, undefined,
    Date.now() + 30_000, async () => {}, { spacingMs: 80 });
  await fetchWithRateLimitBackoff(fetchHttp, url, 1024, undefined,
    Date.now() + 30_000, async () => {}, { spacingMs: 80 });
  expect(starts).toHaveLength(2);
  expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(70);

  /* A 429 from the recipe path cools the host for the next call:
     it waits out the reset instead of firing immediately. */
  resetUpstreamThrottleForTests();
  let calls = 0;
  const flaky = (async () => {
    calls += 1;
    if (calls === 1) {
      throw new RecipeArtifactError('HTTP 429',
        { status: 429, rateLimitResetSeconds: 1 });
    }
    return new TextEncoder().encode('ok');
  }) as never;
  const sleeps: number[] = [];
  const bytes = await fetchWithRateLimitBackoff(flaky, url, 1024, undefined,
    Date.now() + 30_000, async (ms) => { sleeps.push(ms); },
    { spacingMs: 0 });
  expect(new TextDecoder().decode(bytes)).toBe('ok');
  expect(calls).toBe(2);
  expect(sleeps).toEqual([1000]);
});
