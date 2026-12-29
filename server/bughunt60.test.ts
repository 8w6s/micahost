import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Bug hunt 60 (2026-12-28): adversarial pass over comp27 console/panel/
 * scheduled-tasks truth across service kinds. Real bugs fixed:
 * - VPS schedule created/re-enabled inside the 30-minute catch-up window
 *   retro-fired immediately (a 05:00 shutdown created at 05:10 ran at
 *   once); snapshot names collided for two schedules in the same minute;
 *   toggle/delete were blocked once the Proxmox link was detached and
 *   left no actor event.
 * - Cron-runner template ran a fast job up to 3x in its due minute
 *   (20s tick, no dedupe), crashed/never ran on invalid expressions,
 *   ignored weekday 7, used AND for day-of-month/day-of-week, did not
 *   enforce the published 5-minute minimum, and had no editable config
 *   path (no startup-variable editor) while copy claimed the container
 *   sleeps between runs.
 * - Copy drift: crash-restart cap claimed for game (unless-stopped has
 *   no cap; only code is capped), managed backup promised without the
 *   mica-agent/egg support qualifier, auto-sleep promised for Rust
 *   (sleep:none), Minecraft quick-command chips shown for code/other
 *   games, power confirms said "players" for code and never mentioned
 *   the missing warning countdown, console refresh yanked scroll to
 *   the bottom every 2.5s, web-shell form was dead on Mica Agent nodes.
 */

const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt60-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const db = accounts.database();
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

function insertVpsService() {
  const accountId = Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, 0)',
  ).run(`h60-${randomUUID()}@test`, 'test', 'customer').lastInsertRowid);
  const orderId = randomUUID();
  const serviceId = randomUUID();
  const now = Date.now();
  db.query(`INSERT OR IGNORE INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('h60-vps', 'hosting', 'vps', 'VPS', '2', '4 GB', '40 GB', 'test', 100000, '[]', 1, 0, ?)`)
    .run(now);
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'h60-vps', 'VPS', 'vps', 'vps', 'HN', '2', '4 GB', '40 GB', 1, 100000, 100000, 'active', ?)`)
    .run(orderId, accountId, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, proxmox_node, proxmox_vmid)
    VALUES (?, ?, ?, 'VPS', 'vps', 'vps', 'HN', '2', '4 GB', '40 GB', 'active', ?, ?, 'pve', 100)`)
    .run(serviceId, orderId, accountId, now, now + 86_400_000);
  return { accountId, serviceId };
}

describe('hunt60 VPS schedule retro-fire', () => {
  test('created/re-enabled inside catch-up window does not fire; pre-existing does', async () => {
    const savedEnv = { ...process.env };
    const originalFetch = globalThis.fetch;
    let powerCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/status/start')) {
        powerCalls++;
        return Response.json({ data: 'UPID:pve:0001:start:100:root@pam:' });
      }
      return Response.json({ data: null });
    }) as typeof fetch;
    try {
      process.env.MICAHOST_PROXMOX_URL = 'https://pve.example.test:8006';
      process.env.MICAHOST_PROXMOX_TOKEN_ID = 'micahost@pve!panel';
      process.env.MICAHOST_PROXMOX_TOKEN_SECRET = 'test-secret';
      const { accountId, serviceId } = insertVpsService();
      const now = Date.now();
      // Slot 5 minutes ago in VN time: inside the 30-minute catch-up.
      const vn = new Date(now - 5 * 60_000 + 7 * 3_600_000);
      shop.createServerSchedule(serviceId, accountId, {
        name: 'wake', action: 'start', frequency: 'daily', weekday: null,
        runHour: vn.getUTCHours(), runMinute: vn.getUTCMinutes(),
      });
      const [schedule] = shop.listServerSchedules(serviceId, accountId);
      expect(schedule.enabled_at).toBeGreaterThan(0);
      expect(await shop.runDueServerSchedules(now)).toBe(0);
      expect(powerCalls).toBe(0);

      // Same schedule, but it existed before the slot: catch-up fires.
      db.query('UPDATE server_schedules SET created_at = ?, enabled_at = ? WHERE id = ?')
        .run(now - 86_400_000, now - 86_400_000, schedule.id);
      expect(await shop.runDueServerSchedules(now)).toBe(1);
      expect(powerCalls).toBe(1);

      // Re-enabling inside the window must not retro-fire either.
      db.query('UPDATE server_schedules SET last_run_at = NULL, last_attempt_at = NULL, attempt_count = 0 WHERE id = ?')
        .run(schedule.id);
      shop.toggleServerSchedule(schedule.id, serviceId, accountId, false);
      shop.toggleServerSchedule(schedule.id, serviceId, accountId, true);
      expect(await shop.runDueServerSchedules(now)).toBe(0);
      expect(powerCalls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
      for (const key of ['MICAHOST_PROXMOX_URL', 'MICAHOST_PROXMOX_TOKEN_ID', 'MICAHOST_PROXMOX_TOKEN_SECRET']) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    }
  });

  test('snapshot name is unique per schedule; toggle/delete survive detached Proxmox', () => {
    const shopSrc = read('server/shop.ts');
    expect(shopSrc).toContain('item.id.slice(0, 8)');
    expect(shopSrc).toContain('scheduledAt < Math.max(item.created_at, item.enabled_at ?? 0)');
    const page = read('src/pages/panel/[id].astro');
    const toggleAt = page.indexOf("intent === 'schedule-toggle'");
    const gateAt = page.indexOf('if (!hasProxmox) throw');
    expect(toggleAt).toBeGreaterThan(-1);
    expect(toggleAt).toBeLessThan(gateAt);
    // Actor event recorded inside shop toggle/delete with the real
    // actor passed from the panel (not the service owner).
    expect(page).toContain("toggleServerSchedule(String(form.get('schedule_id') ?? ''), service.id, service.account_id, form.get('enabled') === '1', account.id)");
    expect(page).toContain("deleteServerSchedule(String(form.get('schedule_id') ?? ''), service.id, service.account_id, account.id)");
    const panel = read('src/components/ServerControlPanel.astro');
    expect(panel).toContain('catchUp');
    expect(panel).toContain("service.status === 'active' && !isExpired");
  });
});

describe('hunt60 cron-runner template', () => {
  const egg = JSON.parse(read('eggs/cron-runner.mica.json'));
  const runner: string = egg.mica.files.templates['mica-cron.mjs'];

  test('template dedupes, validates, enforces 5-minute minimum, reads cron.json', () => {
    expect(runner).toContain('lastFiredKey');
    expect(runner).toContain('5 * 60_000');
    expect(runner).toContain('cron.json');
    expect(runner).toContain('lịch không hợp lệ');
    expect(egg.mica.files.templates['cron.json']).toContain('*/15 * * * *');
    expect(egg.description).not.toContain('container ngủ');
  });

  test('a fast job runs once in its due minute, not once per 20s tick', () => {
    const work = mkdtempSync(join(tmpdir(), 'micahost-hunt60-cron-'));
    try {
      const vn = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
      writeFileSync(join(work, 'cron.json'), JSON.stringify({
        expression: `${vn.getMinutes()} ${vn.getHours()} * * *`,
        command: 'echo run >> count.txt',
      }));
      writeFileSync(join(work, 'mica-cron.mjs'),
        runner.replace('setInterval(tick, 20_000);', 'globalThis.__tick = tick;'));
      writeFileSync(join(work, 'harness.mjs'), `
        await import('./mica-cron.mjs');
        globalThis.__tick(); globalThis.__tick(); globalThis.__tick();
        await new Promise((r) => setTimeout(r, 600));
      `);
      execFileSync('bun', ['harness.mjs'], { cwd: work, timeout: 15_000 });
      const count = existsSync(join(work, 'count.txt'))
        ? readFileSync(join(work, 'count.txt'), 'utf8').trim().split('\n').filter(Boolean).length
        : 0;
      expect(count).toBe(1);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('invalid expression logs and stays alive instead of crashing', () => {
    const work = mkdtempSync(join(tmpdir(), 'micahost-hunt60-cron-bad-'));
    try {
      writeFileSync(join(work, 'cron.json'), JSON.stringify({
        expression: 'not a cron', command: 'echo run >> count.txt',
      }));
      writeFileSync(join(work, 'mica-cron.mjs'),
        runner.replace('setInterval(tick, 20_000);', 'globalThis.__tick = tick;'));
      writeFileSync(join(work, 'harness.mjs'), `
        await import('./mica-cron.mjs');
        globalThis.__tick(); globalThis.__tick();
        console.log('alive');
      `);
      const out = execFileSync('bun', ['harness.mjs'], { cwd: work, timeout: 15_000, encoding: 'utf8' });
      expect(out).toContain('alive');
      expect(existsSync(join(work, 'count.txt'))).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('hunt60 copy truth anchored to code', () => {
  test('crash cap, backup support, Rust sleep, cron config stated plainly VI+EN', () => {
    // Code reality: game unless-stopped (no cap), code on-failure capped;
    // backup only on mica-agent nodes with egg paths; Rust sleep:none.
    expect(read('agent/agent.ts')).toContain("{ Name: 'unless-stopped' }");
    expect(read('server/service-backups.ts')).toContain("node.driver !== 'mica-agent'");
    expect(JSON.parse(read('eggs/rust.mica.json')).mica.tags).toContain('sleep:none');
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('Server game đang chạy crash thì tự bật lại (đang ngủ/dừng/hết buổi không tự thức; crash lặp liên tục có thể bị giữ dừng); gói code tự bật lại có trần chống vòng lặp');
    expect(vi).toContain('khi node và egg hỗ trợ; tab Sao lưu báo rõ nếu chưa hỗ trợ');
    expect(vi).toContain('trừ game gắn không tự ngủ như Rust');
    expect(vi).toContain('sửa tệp cron.json trong trình quản lý tệp');
    expect(vi).toContain('chỉ bù trong 30 phút sau giờ hẹn');
    expect(en).toContain('A running game server that crashes starts again by itself (sleeping/stopped/session-ended servers do not wake; repeated crash loops may be kept stopped); code plans restart with a crash-loop cap');
    expect(en).toContain('except games tagged no-auto-sleep such as Rust');
    expect(en).toContain('edit cron.json in the file manager');
    expect(en).toContain('caught up only within 30 minutes');
    const svi = read('src/lib/locales/surfaces-vi.ts');
    const sen = read('src/lib/locales/surfaces-en.ts');
    expect(svi).not.toContain('cron ngủ giữa các lần chạy');
    expect(sen).not.toContain('sleeps between runs');
    expect(svi).toContain('sửa tệp cron.json để đổi');
    expect(sen).toContain('edit cron.json to change it');
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('trừ game không tự ngủ như Rust');
    expect(panel).toContain('sửa tệp cron.json trong trình quản lý tệp');
  });

  test('quick chips Minecraft-only, confirm copy, log scroll, shell gate', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('if (preview || installerProfile) quickCommands.push');
    expect(panel).toContain('stickToBottom');
    expect(panel).toContain("lines.slice(-300)");
    expect(read('src/lib/locales/panel-vi.ts')).toContain('không có đếm ngược cảnh báo; kết nối hiện tại (người chơi/bot)'); // ux26: neutral for code too
    expect(read('src/lib/locales/panel-en.ts')).toContain('no warning countdown; current connections (players/bots)');
    const vps = read('src/components/ServerControlPanel.astro');
    expect(vps).toContain('data-docker-shell-unavailable');
    expect(read('src/pages/panel/[id].astro')).toContain("dockerShellReady = node.driver === 'docker'");
  });
});
