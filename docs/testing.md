# Testing

Run the suite either way; both are green at default invocation:

```sh
bun test          # bare invocation works — see timeouts below
bun run test      # same, plus an explicit --timeout 30000
```

## Timeouts: why every test file calls `setDefaultTimeout(30_000)`

Bun's default per-test/hook timeout is 5s. That is too tight for this suite
on a small/shared-CPU machine: several `beforeAll` hooks seed the full
game+code catalogs, password hashing is deliberately expensive, and
`server/auth.test.ts` boots a real Astro dev server whose routes compile on
first hit. Under CPU load those legitimately exceed 5s and the suite flakes
with hook/test timeouts that say nothing about correctness. 30s still catches
a genuine hang quickly; it does not hide failures.

The obvious central knobs do not work (verified on Bun 1.4.4):

- `bunfig.toml` `[test] timeout = 30000` is documented but **ignored** by the
  runner — a 6s sleep test still times out at 5000ms. Do not add it; it would
  look like configuration while doing nothing.
- A `bunfig.toml` `[test] preload` file calling `setDefaultTimeout()` only
  applies to the **first** test file; the default resets per file and the
  preload module is not re-executed.
- A shared helper module imported by each test file has the same problem:
  the module registry caches it, so it runs once.

What does work is each test file calling `setDefaultTimeout(30_000)` itself,
right after its `bun:test` import. It covers both tests and hooks in that
file. **New test files must include those two lines.** Explicit per-test /
per-hook timeouts still override the default and are used where the work is
known-heavy (catalog seeding: 60s; the Astro boot hook in
`server/auth.test.ts`: 120s).

`bun run test` additionally passes `--timeout 30000` as a belt-and-braces
default for any future file that forgets the call — but bare `bun test` must
stay green, so the per-file call is the load-bearing piece.

## The Astro-spawn E2E (`server/auth.test.ts`)

The only test that spawns a server. Its boot is hardened against the flakes
that used to bite:

- The port is probed free, then released for Astro to bind — a race. Astro is
  started with `--strictPort` so losing the race fails fast instead of
  silently serving on another port while the poll hits a stranger's server;
  a dead-on-arrival process is retried on a fresh port (up to 3 attempts). A
  live-but-unready server is **not** retried — that is a real failure.
- Readiness polling is deadline-based (60s per attempt) and each probe has a
  3s `AbortSignal.timeout`, so a half-open socket cannot stall the hook.
- Astro's stdout/stderr are drained into an 8KB tail buffer (also stops the
  child blocking on a full pipe and keeps per-request JSON logs out of the
  test output); the tail is included in the error if boot fails.
- Cleanup (`afterAll`, and between attempts) sends SIGTERM, waits up to 10s,
  then SIGKILLs — the server never outlives the suite.

## Timing expectations

On the 1.5-CPU dev VM the full suite (561 tests, 58 files) takes roughly
2.5–3 minutes wall-clock, most of it module loading and deliberate sleeps /
polling rather than CPU. That is expected; do not "fix" it by lowering
timeouts.
