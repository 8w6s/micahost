import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Round8 full-regression guards. Root causes found 2026-12-29:
 *
 * 1. Main CI failed 47 tests for hours: a merge into main resolved
 *    server/accounts.ts by taking the older side, silently dropping
 *    the lifecycle đợt 23 schema (resource_cleanup_jobs table,
 *    provision lease columns, Proxmox task-read counter, service
 *    identity unique indexes) while shop.ts kept querying it —
 *    "no such table: resource_cleanup_jobs" cascaded through
 *    billing/provisioning/lifecycle. The DDL presence guard below
 *    makes that class of evil merge fail one obvious test instead
 *    of 47 downstream ones (behavioral coverage lives in
 *    bughunt-lifecycle-backlog.test.ts).
 * 2. 130 of 321 test files never called setDefaultTimeout(30_000),
 *    violating docs/testing.md — bare `bun test` (what CI runs)
 *    flakes at Bun's 5s default under CPU load while
 *    `bun run test --timeout 30000` stays green locally.
 * 3. Dependabot grouped breaking majors (animejs 5, typescript 7)
 *    with safe minor/patch bumps, so its group PR could never go
 *    green and blocked the safe updates. animejs is pinned exact
 *    at 4.5.0 by decision; majors must arrive individually.
 */

const root = join(import.meta.dir, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...testFiles(rel));
    else if (entry.name.endsWith('.test.ts')) out.push(rel);
  }
  return out;
}

describe('round8 regression: evil-merge schema guard', () => {
  test('accounts.ts still creates the lifecycle đợt 23 schema shop.ts queries', () => {
    const accounts = read('server/accounts.ts');
    for (const needle of [
      'CREATE TABLE IF NOT EXISTS resource_cleanup_jobs',
      'resource_cleanup_jobs_pending',
      "addColumn('services', 'provision_claimed_at'",
      "addColumn('services', 'provision_claim_token'",
      "addColumn('proxmox_provision_jobs', 'task_read_failures'",
      'services_proxmox_vmid_unique',
      'services_container_unique',
      'services_public_ip_unique',
      'services_private_ip_unique',
      'services_nat_port_unique',
    ]) {
      expect(accounts, needle).toContain(needle);
    }
    // schema.sql is generated from the live schema; if the DDL above
    // disappears the generated file and the runtime diverge (the
    // exact 47-failure signature on main).
    expect(read('schema.sql')).toContain('resource_cleanup_jobs');
  });

  test('every OTP challenge mint passes the proven-credential binding', () => {
    for (const file of [
      'src/pages/api/auth/[action].ts',
      'src/pages/api/auth/oauth/[provider]/callback.ts',
    ]) {
      const source = read(file);
      const calls = source.match(/createLoginOtpChallenge\([^)]*\)/g) ?? [];
      expect(calls.length, file).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call, `${file}: ${call}`).toContain('authBinding');
      }
    }
  });
});

describe('round8 regression: flaky-test timeouts', () => {
  test('every test file calls setDefaultTimeout (docs/testing.md)', () => {
    const files = [
      ...testFiles('server'),
      ...testFiles('src'),
      ...testFiles('agent'),
      ...testFiles('scripts'),
    ];
    expect(files.length).toBeGreaterThan(300);
    const missing = files.filter((f) => !/setDefaultTimeout\(\d/.test(read(f)));
    expect(missing).toEqual([]);
  });
});

describe('round8 regression: dependabot grouping', () => {
  test('bun group is minor/patch only and animejs major is ignored', () => {
    const dependabot = read('.github/dependabot.yml');
    expect(dependabot).toContain('update-types:');
    expect(dependabot).toContain('"minor"');
    expect(dependabot).toContain('"patch"');
    expect(dependabot).toContain('dependency-name: "animejs"');
    expect(dependabot).toContain('version-update:semver-major');
    // The pin the ignore protects.
    const pkg = JSON.parse(read('package.json')) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies.animejs).toBe('4.5.0');
  });
});
