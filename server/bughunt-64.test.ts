import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { cleanLoginBannerText } from './accounts';
import {
  isAgentHealthStale, summarizeAgentHealth, summarizeAgentHealthByLocation,
} from './agent-health';
import { collectHealth, collectHealthCached, publicHealthReport } from './health';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Bughunt64 (2026-12-28): adversarial status/health/banner after comp31.
// Comp31 made /status/ config-only copy truthful, but the page still
// showed green with every agent dead, leaked internal node names for
// paused nodes, had no code/bot row, and loaded decrypted agent tokens
// into public scope. Health hid a dead probe scheduler behind fresh
// `unknown` forever, its cache let alternating web/API pollers force a
// sweep per request, API /metrics rate-limited only after auth, the
// login banner kept bidi spoofing chars with no audit trail of its
// content, and the launch gate verdict OK with unknown agents.
function agentDb(rows: Array<Record<string, unknown>>): Database {
  const db = new Database(':memory:', { create: true, strict: true });
  db.run(`CREATE TABLE infra_nodes (
    id TEXT PRIMARY KEY, name TEXT, driver TEXT, endpoint TEXT, auth_token TEXT,
    location TEXT DEFAULT '', enabled INTEGER DEFAULT 1,
    created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0,
    agent_status TEXT DEFAULT 'unknown', agent_last_seen_at INTEGER,
    agent_last_probe_at INTEGER, agent_latency_ms INTEGER,
    agent_consecutive_failures INTEGER DEFAULT 0, agent_last_error TEXT,
    agent_version TEXT, agent_next_probe_at INTEGER,
    agent_features TEXT, agent_protocol INTEGER
  )`);
  for (const row of rows) {
    const cols = Object.keys(row);
    db.query(`INSERT INTO infra_nodes (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
      .run(...cols.map((c) => row[c] as never));
  }
  return db;
}

describe('bughunt64 status/health/banner', () => {
  test('never-probed old node counts stale; fresh unknown does not', () => {
    const t0 = 1_700_000_000_000;
    expect(isAgentHealthStale(null, t0, 60_000, t0)).toBe(false);
    expect(isAgentHealthStale(null, t0 + 10 * 60_000, 60_000, t0)).toBe(true);
    const db = agentDb([
      { id: 'old', name: 'sg-old', driver: 'mica-agent', endpoint: 'https://a.example', auth_token: 'tok', location: 'Singapore', created_at: t0 },
      { id: 'fresh', name: 'sg-new', driver: 'mica-agent', endpoint: 'https://b.example', auth_token: 'tok', location: 'Singapore', created_at: t0 + 10 * 60_000 },
    ]);
    const summary = summarizeAgentHealth(db, t0 + 10 * 60_000, 60_000)!;
    expect(summary).toMatchObject({ total: 2, unknown: 2, stale: 1 });
    // Health degrades instead of hiding behind unknown forever.
    const report = collectHealth({
      db: () => db, dbPath: ':memory:', now: t0 + 10 * 60_000,
      startedAt: t0, heartbeats: [], env: {},
      statfs: () => ({ bavail: 50_000_000, blocks: 100_000_000, bsize: 4096 }),
    });
    expect(report.status).toBe('degraded');
    const pub = JSON.stringify(publicHealthReport(report));
    expect(pub).not.toContain('sg-old');
    expect(pub).not.toContain('a.example');
    db.close();
  });

  test('agent summary by location is counts only, enabled mica-agent only', () => {
    const t0 = 1_700_000_000_000;
    const db = agentDb([
      { id: 'a', name: 'sg-1', driver: 'mica-agent', endpoint: 'https://a.example', auth_token: 'tok', location: 'Singapore', created_at: t0, agent_status: 'down', agent_last_probe_at: t0 },
      { id: 'b', name: 'sg-2', driver: 'mica-agent', endpoint: 'https://b.example', auth_token: 'tok', location: 'Singapore', created_at: t0, agent_status: 'up', agent_last_probe_at: t0 },
      { id: 'c', name: 'off', driver: 'mica-agent', endpoint: 'https://c.example', auth_token: 'tok', location: 'Singapore', enabled: 0, created_at: t0, agent_status: 'down', agent_last_probe_at: t0 },
      { id: 'd', name: 'dk', driver: 'docker', endpoint: 'unix:///sock', auth_token: '', location: 'Singapore', created_at: t0 },
    ]);
    const byLoc = summarizeAgentHealthByLocation(db, t0, 60_000);
    expect(byLoc.get('Singapore')).toEqual({
      total: 2, up: 1, degraded: 0, down: 1, unknown: 0, stale: 0,
    });
    expect(JSON.stringify([...byLoc.values()])).not.toContain('sg-1');
    db.close();
  });

  test('health cache keeps web and api slots apart', () => {
    const db = agentDb([]);
    let sweeps = 0;
    const deps = {
      db: () => { sweeps += 1; return db; },
      dbPath: ':memory:', env: {},
      statfs: () => ({ bavail: 50_000_000, blocks: 100_000_000, bsize: 4096 }),
    };
    collectHealthCached({ ...deps, heartbeats: null });
    collectHealthCached({ ...deps, heartbeats: [] });
    const afterFirstRound = sweeps;
    // Alternating pollers must hit their own slot, not evict each other.
    collectHealthCached({ ...deps, heartbeats: null });
    collectHealthCached({ ...deps, heartbeats: [] });
    collectHealthCached({ ...deps, heartbeats: null });
    expect(sweeps).toBe(afterFirstRound);
    db.close();
  });

  test('banner text strips bidi/control and caps at 280 graphemes', () => {
    expect(cleanLoginBannerText('Bảo trì \u202Etxt\u2066 tối nay\u200B')).toBe('Bảo trì txt tối nay');
    expect(cleanLoginBannerText('<script>alert(1)</script>')).toBe('<script>alert(1)</script>');
    const long = cleanLoginBannerText('🇻🇳'.repeat(400));
    expect([...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(long)]).toHaveLength(280);
    expect(cleanLoginBannerText('a\r\nb\0c')).toBe('a b c');
  });

  test('status page: no node identity, code row, agent-aware rows', () => {
    const page = read('src/pages/status/index.astro');
    expect(page).toContain('listPublicInfraNodes()');
    expect(page).not.toContain('listInfraNodes()');
    expect(page).not.toContain('node.name');
    expect(page).toContain("containerRow('Code / Bot'");
    expect(page).toContain('summarizeAgentHealthByLocation');
    expect(page).toContain('agentDownDetail');
    expect(page).toContain('publishedNotOrderable');
    const shop = read('server/shop.ts');
    expect(shop).toContain("'SELECT driver, location, enabled FROM infra_nodes'");
  });

  test('api metrics rate-limits before auth; launch gate warns on unknown', () => {
    const index = read('server/index.ts');
    const metricsRoute = index.slice(index.indexOf(".get('/metrics'"), index.indexOf(".get('/health'"));
    expect(metricsRoute.indexOf('apiLimiter.allow')).toBeLessThan(metricsRoute.indexOf('metricsTokenMatches'));
    expect(read('server/launch-readiness.ts')).toContain('agents.unknown > 0');
  });

  test('banner audit records content; admin copy states audience/no expiry', () => {
    expect(read('src/pages/admin/[...section].astro')).toContain('bannerText=');
    const admin = read('src/components/AdminSecuritySettings.astro');
    expect(admin).toContain('no expiry');
    expect(admin).toContain('không tự hết hạn');
    // Rendered escaped, never set:html.
    expect(read('src/components/AuthForm.astro')).toContain('{securitySettings.login_banner_text}');
    expect(read('src/components/ui/Notice.astro')).not.toContain('set:html');
  });

  test('copy no longer claims status is config-only (VI+EN surfaces)', () => {
    for (const rel of [
      'src/lib/locales/vi.ts', 'src/lib/locales/en.ts',
      'src/lib/locales/legal-vi.ts', 'src/lib/locales/legal-en.ts',
      'src/lib/locales/surfaces-vi.ts', 'src/lib/locales/surfaces-en.ts',
      'src/components/GameServerPanel.astro',
    ]) {
      const copy = read(rel);
      expect(copy).not.toContain('chỉ hiện cấu hình');
      expect(copy).not.toContain('configuration only');
    }
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    for (const needle of ['stateAgentDown', 'codeReady', 'agentDownDetail', 'publishedNotOrderable']) {
      expect(vi).toContain(needle);
      expect(en).toContain(needle);
    }
    expect(vi).toContain('Agent không phản hồi');
    expect(en).toContain('Agent not responding');
  });
});
