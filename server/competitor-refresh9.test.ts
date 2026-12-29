import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { backupConfig } from './service-backups';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp9 (2026-12-27): support/SLA/backup-retention check. VinaHost
// (crawl 5h before) publishes backup 3x/week, data kept 30 days after
// service end, 99.9% uptime, 24/7 support answering within 15 minutes;
// Pixalab's backup guide (updated 9 days before, crawl 5h) publishes
// 2-5 backup slots by plan, daily automatic backups, download and
// restore; global SLA pages state daily backups kept 7 days, files
// kept 30 days after cancellation, best-effort with own copies advised.
// Micahost already runs scheduled backups every 24h keeping 3, manual
// slots per plan and a pre-restore safety copy, but no public copy
// said any number: the game page was vague and Terms section 4 never
// mentioned scheduled/manual backups at all. Copy-only fix, numbers
// anchored to backupConfig() defaults below.
describe('competitor-refresh9 backup numbers are public and true', () => {
  test('backup defaults behind the published figures', () => {
    const cfg = backupConfig();
    expect(cfg.intervalMs).toBe(24 * 3_600_000);
    expect(cfg.keepScheduled).toBe(3);
    expect(cfg.manualSlotsFallback).toBe(3);
  });

  test('VI copy: 24h/keep-3/manual slots on game page, panel, terms', () => {
    const surfaces = read('src/lib/locales/surfaces-vi.ts');
    expect(surfaces).toContain('Sao lưu tự động mỗi 24 giờ');
    expect(surfaces).toContain('giữ 3 bản gần nhất');
    expect(surfaces).toContain('bản thủ công theo số slot của gói');
    const panel = read('src/lib/locales/panel-vi.ts');
    expect(panel).toContain("bkScheduleValue: 'Mỗi {hours} giờ · giữ {keep} bản'");
    const legal = read('src/lib/locales/legal-vi.ts');
    expect(legal).toContain('sao lưu tự động mỗi 24 giờ');
    expect(legal).toContain('không phải cam kết không mất dữ liệu');
    expect(legal).toContain('tạm ngưng/hết hạn không tạo bản tự động mới');
    expect(legal).toContain('7 ngày kể từ ngày hết hạn để xuất file .micasnap');
  });

  test('EN copy mirrors VI', () => {
    const surfaces = read('src/lib/locales/surfaces-en.ts');
    expect(surfaces).toContain('Automatic backups every 24 hours');
    expect(surfaces).toContain('keeping the 3 most recent');
    expect(surfaces).toContain('manual backups within your plan slots');
    const panel = read('src/lib/locales/panel-en.ts');
    expect(panel).toContain("bkScheduleValue: 'Every {hours} hours · keep {keep}'");
    const legal = read('src/lib/locales/legal-en.ts');
    expect(legal).toContain('backed up automatically every 24 hours');
    expect(legal).toContain('not a no-data-loss guarantee');
    expect(legal).toContain('suspended/expired services get no new automatic backups');
  });
});
