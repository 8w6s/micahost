import { createSocket } from 'node:dgram';
import { randomUUID } from 'node:crypto';
import { database } from '../accounts';
import { recordHeartbeat, recordHeartbeatError } from '../heartbeat';
import { createLogger } from '../logger';
import { recordSchedulerRun, recordSleepTransition } from '../metrics';
import { RESTORE_IN_PROGRESS_MESSAGE, isRestoreInProgress } from '../service-locks';
import { eggIdFromProvisionConfig, gspPolicyForEggId } from '../gsp-licensing';
import { gameEggById } from '../games-catalog';

const log = createLogger({ component: 'sleep' });
import { bilingualEmail, emailCustomer } from '../notifications';
import type { DockerContainerStatus } from '../docker';
/* Bughunt58: auto-sleep spoke Docker Engine directly, but Mica Agent
   nodes (the preferred driver) do not expose it — inspect/power/
   logs/command all failed there, so sleep/wake never worked on agent
   nodes. Route through the driver facade like the panel does. */
import {
  getContainerCoreLogs,
  inspectContainerCore,
  runContainerCorePower,
  sendContainerCoreCommand,
  type PrimaryPortHints,
} from '../mica-agent';
import { publicDisplayHost } from '../../src/lib/public-address';
import { getInfraNodeWithToken, isLegacyDemoProduct, isValidServiceId, primaryContainerPortForService, type InfraNode } from '../shop';
import { discordWakeWebhookUrl, revokeWakeLinks, sendDiscordWakeWebhook, wakeLinkInfo, wakeLinkSecret, type DiscordWakeInfo } from './wake-link';
import {
  codeTierHourlyVnd,
  diskFeeMonthlyForRamVnd,
  getPricingConfig,
  monthlyCapVnd,
  parseRamGb,
  payByPlayHourlyVnd,
} from '../pricing';

/**
 * Auto-sleep + pay-by-play-hours (unique-roadmap #2).
 *
 * Model: orthogonal to services.status. A service stays 'active' while its
 * container sleeps; sleep state lives in service_sleep_settings so expiry /
 * suspension logic is untouched. Suspended, expired or terminated services
 * are forced to sleep and can never wake from here.
 *
 * State machine:
 *   awake -> idle_warning -> stopping -> sleeping -> waking -> awake
 *   (activity in idle_warning returns to awake; a failed stop returns to
 *    idle_warning and retries next tick; a failed wake returns to sleeping;
 *    stale waking/stopping claims are recovered by the tick after 5 min.)
 *
 * Billing unit: started 15-minute blocks of awake time, integer VND, debited
 * from the wallet. Completed blocks are charged by the scheduler tick; the
 * final partial block is charged when the server sleeps/stops (minimum one
 * block per wake, which also blunts wake/sleep toggle abuse). Hourly price
 * comes from the approved RAM ladder (server/pricing.ts hourlyLadderVnd,
 * 4GB = 360 VND/h) unless an admin override is stored.
 *
 * Monthly cap (approved 2026-12-26): play + disk charges in a rolling
 * 30-day window never exceed the cap for the plan's RAM (4GB = 95.000 VND,
 * equal to the monthly plan price). Reaching the DEFAULT cap stops
 * metering — the server keeps running/waking for free until the window
 * slides — it does not force sleep. A cap the owner set explicitly is a
 * budget guard instead: reaching it sleeps the server and blocks wake
 * until raised. Explicit 0 = unlimited (owner opted out of the cap).
 * Charging is idempotent: every block has a UNIQUE ledger key
 * sleep:<service>:<awakeSince>:<blockIndex> and the debit + ledger row +
 * charged_blocks cursor commit in one transaction, so a restart recomputes
 * due blocks from persisted timestamps without double-charging. Catch-up
 * after downtime is capped at MAX_CATCHUP_BLOCKS per tick (the rest is
 * forgiven) and the wallet never goes negative: unaffordable blocks are
 * forgiven, the server sleeps, and waking requires balance >= one block.
 *
 * Idle signals, in order of authority:
 *   1. Minecraft GameSpy4 UDP query (when host/port are known and the egg
 *      enables query) — authoritative player count.
 *   2. Console log join/leave events (Docker logs with timestamps).
 *   3. Container network-byte delta from inspect/stats, only when the
 *      player count is unknown (server-list pings also move bytes, so net
 *      traffic never overrides a known zero-player count).
 * CPU is deliberately not an idle signal: an empty Minecraft server still
 * burns CPU on chunk ticking.
 *
 * Round 2 — distinct pay-by-play plan type. A service is either:
 *   - 'monthly': classic monthly fee; enabling auto-sleep adds play-hour
 *     charges on top (double-billing warning in the panel, conversion offer).
 *   - 'pay_by_play': NO monthly fee and no renewal invoices. The owner pays
 *     play time while awake plus a disk-only fee for each day asleep
 *     (1.000 + 1.000/GB per month, 4GB = 5.000, unless the product/admin
 *     overrides it; waived for days charged while trailing-30-day awake
 *     time is >= 30h). Converting a
 *     monthly service credits the unused remainder of the paid period to
 *     the wallet pro-rata by day and cancels unpaid renewal invoices, so
 *     the same time is never billed twice. Pay-by-play services do not
 *     expire on the monthly clock (wallet + disk fee govern); suspension
 *     still blocks waking and stops disk accrual.
 * Products can be flagged pay-by-play in provision_config
 * (billingType/diskFeeMonthlyVnd/hourlyPriceVnd/meteringMinutes); enabling
 * auto-sleep on such a product converts automatically with the same credit.
 *
 * Metering unit is per-service: 15-minute blocks (default) or 1-minute
 * units where integer VND allows (unit price = ceil(hourly/60), disclosed
 * in the panel; minimum charge per wake stays 15 minutes' worth).
 */

export const SLEEP_DEFAULT_IDLE_MINUTES = 15;
export const SLEEP_MIN_IDLE_MINUTES = 5;
export const SLEEP_MAX_IDLE_MINUTES = 120;
export const SLEEP_WARNING_MINUTES = 5;
export const SLEEP_BLOCK_MINUTES = 15;
export const SLEEP_WAKE_COOLDOWN_MS = 30_000;
export const SLEEP_MAX_CATCHUP_BLOCKS = 96; // 24h of blocks per tick
export const SLEEP_NET_ACTIVITY_BYTES = 64 * 1024;
export const SLEEP_METERING_OPTIONS = [15, 1] as const;
export const SLEEP_MIN_SESSION_MINUTES = 15; // minimum charge per wake
export const SLEEP_DISK_GRACE_MS = 60 * 60_000; // partial sleep day <= 1h is free
const CLAIM_STALE_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

export type SleepBillingType = 'monthly' | 'pay_by_play';

export type SleepState = 'awake' | 'idle_warning' | 'stopping' | 'sleeping' | 'waking';

export interface SleepDeps {
  inspect: (node: InfraNode, containerId: string, hints?: PrimaryPortHints) => Promise<DockerContainerStatus>;
  power: (node: InfraNode, containerId: string, action: 'start' | 'stop') => Promise<void>;
  logs: (node: InfraNode, containerId: string) => Promise<string>;
  queryPlayers: (host: string, port: number) => Promise<number | null>;
  sendCommand: (node: InfraNode, containerId: string, command: string) => Promise<void>;
  notify: (accountId: number, subject: string, body: string, path: string) => void;
  /** Discord webhook hook fired on wake-on-join (env-configured, no-op unset). */
  discordWake?: (info: DiscordWakeInfo) => void;
}

const defaultDeps: SleepDeps = {
  inspect: inspectContainerCore,
  power: (node, containerId, action) => runContainerCorePower(node, containerId, action),
  logs: (node, containerId) => getContainerCoreLogs(node, containerId, 300),
  queryPlayers: probeMinecraftPlayers,
  sendCommand: sendContainerCoreCommand,
  notify: (accountId, subject, body, path) => { void emailCustomer(accountId, subject, body, path); },
  discordWake: (info) => { void sendDiscordWakeWebhook(info); },
};

/* ------------------------------------------------------------------ */
/* Pure helpers (unit-tested)                                          */
/* ------------------------------------------------------------------ */

/** Giá giờ thức mặc định theo thang RAM đã duyệt (4GB = 360 ₫/giờ).
 *  RAM không đọc được -> coi như 4GB (tier session chuẩn). */
export function deriveHourlyPriceVnd(ram: string | number): number {
  return payByPlayHourlyVnd(parseRamGb(ram) ?? 4, getPricingConfig());
}

export function blockPriceVnd(hourlyPriceVnd: number): number {
  return unitPriceVnd(hourlyPriceVnd, SLEEP_BLOCK_MINUTES);
}

/** Integer-VND price of one metering unit. Per-minute units round up
 *  (100 VND/hour -> 2 VND/minute = 120 VND/hour effective); the panel
 *  discloses the effective rate so there is no hidden markup. */
export function unitPriceVnd(hourlyPriceVnd: number, unitMinutes: number): number {
  if (!(hourlyPriceVnd > 0)) return 0; // free code tier: không tính tiền block
  const unit = unitMinutes === 1 ? 1 : SLEEP_BLOCK_MINUTES;
  return Math.max(1, Math.ceil((hourlyPriceVnd * unit) / 60));
}

/** Minimum units charged per wake (15 minutes' worth, anti toggle-abuse). */
export function minSessionUnits(unitMinutes: number): number {
  return Math.ceil(SLEEP_MIN_SESSION_MINUTES / (unitMinutes === 1 ? 1 : SLEEP_BLOCK_MINUTES));
}

/** Units fully elapsed while awake (charged by the tick). */
export function completedBlocks(awakeSince: number, now: number, unitMinutes: number = SLEEP_BLOCK_MINUTES): number {
  if (now <= awakeSince) return 0;
  return Math.floor((now - awakeSince) / ((unitMinutes === 1 ? 1 : SLEEP_BLOCK_MINUTES) * 60_000));
}

/** Units owed when a session ends: started units, minimum 15 minutes. */
export function finalBlocks(awakeSince: number, end: number, unitMinutes: number = SLEEP_BLOCK_MINUTES): number {
  const unit = unitMinutes === 1 ? 1 : SLEEP_BLOCK_MINUTES;
  if (end <= awakeSince) return minSessionUnits(unit);
  return Math.max(minSessionUnits(unit), Math.ceil((end - awakeSince) / (unit * 60_000)));
}

/** Phí đĩa khi ngủ/tháng theo RAM: 1k nền + 1k/GB (4GB = 5.000 ₫).
 *  RAM không đọc được -> coi như 4GB. */
export function deriveDiskFeeMonthlyVnd(ram: string | number): number {
  return diskFeeMonthlyForRamVnd(parseRamGb(ram) ?? 4, getPricingConfig());
}

/** Miễn phí đĩa khi đã thức đủ giờ trong 30 ngày lăn (mặc định 30h). */
export function diskFeeWaived(awakeSeconds30d: number): boolean {
  return awakeSeconds30d >= getPricingConfig().diskWaiverAwakeHoursMonthly * 3600;
}

export function diskDailyVnd(diskFeeMonthlyVnd: number): number {
  // Bughunt22: a zero monthly fee (code/bot, free tier) must stay zero
  // per day — Math.max(1, ...) turned "no disk fee" into a real
  // 1 VND/day charge, uncapped on the free tier (cap 0 = unlimited).
  if (!(diskFeeMonthlyVnd > 0)) return 0;
  return Math.max(1, Math.ceil(diskFeeMonthlyVnd / 30));
}

/** Disk days owed for a sleep stretch. Completed days accrue during the
 *  stretch; on wake (final) a partial day longer than the 1-hour grace
 *  counts as one more started day. Short naps are free. */
export function diskDaysDue(sleepSince: number, end: number, final: boolean): number {
  if (end <= sleepSince) return 0;
  const elapsed = end - sleepSince;
  const full = Math.floor(elapsed / DAY_MS);
  if (final && elapsed - full * DAY_MS > SLEEP_DISK_GRACE_MS) return full + 1;
  return full;
}

/** List-price pro-rata credit (pure helper, kept for display math tests).
 *  Actual conversion uses paidConversionCreditVnd below (M1). */
export function conversionCreditVnd(monthlyPriceVnd: number, expiresAt: number, now: number): number {
  if (!Number.isFinite(monthlyPriceVnd) || monthlyPriceVnd <= 0 || expiresAt <= now) return 0;
  const credit = Math.floor((monthlyPriceVnd * (expiresAt - now)) / (30 * DAY_MS));
  return Math.min(credit, monthlyPriceVnd * 12);
}

/**
 * M1: conversion credit from amounts ACTUALLY PAID for the unexpired
 * period — not list price. A discounted annual term or coupon purchase
 * credits only the paid share of the remaining overlap; session-rental
 * services (paid by the hour, monthly_price is just the plan reference)
 * get no conversion credit at all. Refunded and admin-comped
 * (paid_free) invoices never credit — that money was returned or
 * never paid. Capped at total paid and 12x monthly.
 */
function isSessionService(db: ReturnType<typeof database>, serviceId: string): boolean {
  const hasSessions = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rental_sessions'",
  ).get();
  if (!hasSessions) return false;
  return Boolean(db.query<{ id: string }, [string]>(
    'SELECT id FROM rental_sessions WHERE service_id = ?',
  ).get(serviceId));
}

/** Per-invoice conversion credit shares (round6). The base of each
 *  invoice excludes money already returned as upgrade diff-credit and
 *  the one-time setup fee carried by the first service invoice, so
 *  converting never re-credits either. Shares are stamped onto
 *  diff_credited_amount at conversion, which is exactly what a later
 *  admin refund subtracts — conversion + refund can never pay the
 *  same dong twice. */
function conversionCreditShares(
  db: ReturnType<typeof database>,
  ctx: { service_id: string; order_id: string; monthly_price: number; expires_at: number },
  now: number,
): { total: number; shares: Array<{ invoiceId: string; credit: number }> } {
  if (ctx.expires_at <= now || isSessionService(db, ctx.service_id)) {
    return { total: 0, shares: [] };
  }
  const setupFee = Math.max(0, db.query<{ setup_fee: number | null }, [string]>(
    'SELECT setup_fee FROM orders WHERE id = ?',
  ).get(ctx.order_id)?.setup_fee ?? 0);
  const invoices = db.query<{
    id: string; amount: number; period_start: number; period_end: number;
    invoice_type: string | null; diff_credited_amount: number | null;
  }, [string]>(`
    SELECT id, amount, period_start, period_end, invoice_type, diff_credited_amount
    FROM invoices
    WHERE order_id = ? AND status = 'paid' AND refunded_at IS NULL
      AND COALESCE(invoice_type, 'service') IN ('service', 'upgrade')
      AND period_end > period_start
      AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id = invoices.id
        AND p.method = 'admin_direct' AND p.status = 'confirmed')
    ORDER BY period_start ASC, rowid ASC`).all(ctx.order_id);
  let setupRemaining = setupFee;
  let paidTotal = 0;
  const shares: Array<{ invoiceId: string; credit: number }> = [];
  for (const inv of invoices) {
    let base = Math.max(0, inv.amount - Math.max(0, inv.diff_credited_amount ?? 0));
    if (setupRemaining > 0 && (inv.invoice_type ?? 'service') === 'service') {
      const setupShare = Math.min(base, setupRemaining);
      base -= setupShare;
      setupRemaining -= setupShare;
    }
    paidTotal += base;
    const overlapStart = Math.max(now, inv.period_start);
    const overlapEnd = Math.min(ctx.expires_at, inv.period_end);
    if (overlapEnd <= overlapStart || base <= 0) continue;
    const credit = Math.floor(
      (base * (overlapEnd - overlapStart)) / (inv.period_end - inv.period_start),
    );
    if (credit > 0) shares.push({ invoiceId: inv.id, credit });
  }
  let total = shares.reduce((sum, share) => sum + share.credit, 0);
  const cap = Math.min(paidTotal, Math.max(0, ctx.monthly_price) * 12);
  if (total > cap) {
    // Trim from the last share so stamped shares sum to the credit paid.
    let excess = total - cap;
    for (let i = shares.length - 1; i >= 0 && excess > 0; i--) {
      const cut = Math.min(shares[i].credit, excess);
      shares[i].credit -= cut;
      excess -= cut;
    }
    total = cap;
  }
  return { total, shares: shares.filter((share) => share.credit > 0) };
}

export function paidConversionCreditVnd(
  db: ReturnType<typeof database>,
  ctx: { service_id: string; order_id: string; monthly_price: number; expires_at: number },
  now: number,
): number {
  return conversionCreditShares(db, ctx, now).total;
}

export function warningWindowMs(idleMinutes: number): number {
  return Math.min(SLEEP_WARNING_MINUTES, Math.max(1, Math.floor(idleMinutes / 3))) * 60_000;
}

export interface PlayerLogScan {
  joins: number;
  leaves: number;
  /** Absolute count from a "There are N of a max..." line, if seen. */
  absolute: number | null;
  lastEventAt: number | null;
}

/* Anchor on "]: <name> joined" (or bare "<name> joined") so player chat
   containing the phrase ("<Alex> lol joined the game") is not counted. */
/* L8: anchor events to the log-line prefix (optional [..] groups + colon)
   so player chat like "<Alex> ]: Bob joined the game" cannot spoof a
   join/leave/list event and keep a server awake (or put it to sleep). */
const LOG_PREFIX_RE = /^(?:\[[^\]]*\]\s*)*(?::\s*)?/;
const JOIN_RE = /^[A-Za-z0-9_]{1,16} joined the game\b/;
const LEAVE_RE = /^[A-Za-z0-9_]{1,16} left the game\b/;
const LIST_RE = /^There are (\d+) of a max of \d+ players online/;

/**
 * Scan Docker log lines (each optionally prefixed with an RFC3339
 * timestamp, as getDockerContainerLogs requests timestamps=true) for
 * Minecraft join/leave/list events after `sinceMs`.
 */
export function scanPlayerLogEvents(logText: string, sinceMs = 0): PlayerLogScan {
  const scan: PlayerLogScan = { joins: 0, leaves: 0, absolute: null, lastEventAt: null };
  for (const line of logText.split(/\r?\n/)) {
    if (!line) continue;
    let at: number | null = null;
    const ts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s/.exec(line);
    if (ts) {
      const parsed = Date.parse(ts[1]);
      if (Number.isFinite(parsed)) at = parsed;
    }
    if (at !== null && at <= sinceMs) continue;
    const body = line.replace(/^\d{4}-\d{2}-\d{2}T\S+\s/, '').replace(LOG_PREFIX_RE, '');
    const list = LIST_RE.exec(body);
    if (list) {
      scan.absolute = Number(list[1]);
      scan.joins = 0;
      scan.leaves = 0;
    } else if (JOIN_RE.test(body)) scan.joins++;
    else if (LEAVE_RE.test(body)) scan.leaves++;
    else continue;
    if (at !== null) scan.lastEventAt = Math.max(scan.lastEventAt ?? 0, at);
  }
  return scan;
}

/** Parse a GameSpy4 basic-stat response; returns numplayers or null. */
export function parseMinecraftQueryBasic(buf: Uint8Array): number | null {
  // Response: 0x00, session id (4 bytes), then NUL-separated strings:
  // motd, gametype, map, numplayers, maxplayers, hostport(LE short), hostip.
  if (buf.length < 6 || buf[0] !== 0x00) return null;
  const parts = new TextDecoder().decode(buf.subarray(5)).split('\0');
  if (parts.length < 5) return null;
  const num = Number(parts[3]);
  return Number.isInteger(num) && num >= 0 && num <= 100_000 ? num : null;
}

/**
 * Minecraft GameSpy4 UDP query (handshake + basic stat). Best-effort:
 * resolves null on timeout/error (query disabled in server.properties,
 * wrong port, non-Minecraft egg, ...). Never throws.
 */
export function probeMinecraftPlayers(host: string, port: number, timeoutMs = 1500): Promise<number | null> {
  return new Promise((resolve) => {
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return resolve(null);
    const socket = createSocket('udp4');
    const sessionId = 0x01020304;
    let settled = false;
    const done = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    socket.on('error', () => done(null));
    socket.on('message', (msg) => {
      if (msg[0] === 0x09) {
        // Handshake reply: 0x09 + session id + challenge token (ASCII, NUL-term).
        const token = Number.parseInt(new TextDecoder().decode(msg.subarray(5)).split('\0')[0], 10);
        if (!Number.isInteger(token)) return done(null);
        const stat = Buffer.alloc(11);
        stat[0] = 0xfe; stat[1] = 0xfd; stat[2] = 0x00;
        stat.writeInt32BE(sessionId, 3);
        stat.writeInt32BE(token, 7);
        socket.send(stat, port, host, (err) => { if (err) done(null); });
      } else if (msg[0] === 0x00) {
        done(parseMinecraftQueryBasic(msg));
      }
    });
    const handshake = Buffer.alloc(7);
    handshake[0] = 0xfe; handshake[1] = 0xfd; handshake[2] = 0x09;
    handshake.writeInt32BE(sessionId, 3);
    socket.send(handshake, port, host, (err) => { if (err) done(null); });
  });
}

/* ------------------------------------------------------------------ */
/* Schema + row access                                                 */
/* ------------------------------------------------------------------ */

interface SleepRow {
  service_id: string;
  enabled: number;
  idle_minutes: number;
  hourly_price_vnd: number | null;
  spending_cap_vnd: number | null;
  billing_type: SleepBillingType;
  disk_fee_monthly_vnd: number | null;
  metering_minutes: number;
  disk_charged_days: number;
  converted_at: number | null;
  state: SleepState;
  last_activity_at: number | null;
  awake_since_at: number | null;
  charged_blocks: number;
  last_players: number | null;
  last_log_scan_at: number | null;
  last_net_bytes: number | null;
  warning_sent_at: number | null;
  low_balance_warned_at: number | null;
  last_sleep_at: number | null;
  last_wake_at: number | null;
  sleep_reason: string | null;
  awake_hourly_price_vnd: number | null;
  updated_at: number;
}

interface ServiceCtx extends SleepRow {
  account_id: number;
  status: string;
  expires_at: number;
  panel_type: string;
  product_name: string;
  product_id: string;
  monthly_price: number;
  ram: string;
  docker_container_id: string | null;
  infra_node_id: string | null;
  hostname: string | null;
  ip_address: string | null;
  nat_public_host: string | null;
  published_host_port: number | null;
  balance: number;
  order_id: string;
  provision_config: string | null;
}

let schemaReadyFor: ReturnType<typeof database> | null = null;
export function ensureSleepSchema(db: ReturnType<typeof database>) {
  if (schemaReadyFor === db) return;
  db.run(`
    CREATE TABLE IF NOT EXISTS service_sleep_settings (
      service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      idle_minutes INTEGER NOT NULL DEFAULT ${SLEEP_DEFAULT_IDLE_MINUTES},
      hourly_price_vnd INTEGER,
      spending_cap_vnd INTEGER,
      billing_type TEXT NOT NULL DEFAULT 'monthly' CHECK (billing_type IN ('monthly', 'pay_by_play')),
      disk_fee_monthly_vnd INTEGER,
      metering_minutes INTEGER NOT NULL DEFAULT ${SLEEP_BLOCK_MINUTES} CHECK (metering_minutes IN (1, 15)),
      disk_charged_days INTEGER NOT NULL DEFAULT 0,
      converted_at INTEGER,
      state TEXT NOT NULL DEFAULT 'awake' CHECK (state IN ('awake', 'idle_warning', 'stopping', 'sleeping', 'waking')),
      last_activity_at INTEGER,
      awake_since_at INTEGER,
      charged_blocks INTEGER NOT NULL DEFAULT 0,
      last_players INTEGER,
      last_log_scan_at INTEGER,
      last_net_bytes INTEGER,
      warning_sent_at INTEGER,
      low_balance_warned_at INTEGER,
      last_sleep_at INTEGER,
      last_wake_at INTEGER,
      sleep_reason TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS service_usage_ledger (
      id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      period_start INTEGER NOT NULL,
      period_end INTEGER NOT NULL,
      awake_seconds INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'play' CHECK (kind IN ('play', 'disk')),
      amount_vnd INTEGER NOT NULL CHECK (amount_vnd >= 0),
      idempotency_key TEXT NOT NULL UNIQUE,
      wallet_tx_id TEXT,
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS service_usage_ledger_service ON service_usage_ledger(service_id, created_at DESC);
  `);
  const cols = db.query<{ name: string }, []>('PRAGMA table_info(service_sleep_settings)').all();
  const addCol = (name: string, ddl: string) => {
    if (!cols.some((c) => c.name === name)) db.run(`ALTER TABLE service_sleep_settings ADD COLUMN ${ddl}`);
  };
  addCol('spending_cap_vnd', 'spending_cap_vnd INTEGER');
  addCol('billing_type', "billing_type TEXT NOT NULL DEFAULT 'monthly'");
  addCol('disk_fee_monthly_vnd', 'disk_fee_monthly_vnd INTEGER');
  addCol('metering_minutes', `metering_minutes INTEGER NOT NULL DEFAULT ${SLEEP_BLOCK_MINUTES}`);
  addCol('disk_charged_days', 'disk_charged_days INTEGER NOT NULL DEFAULT 0');
  addCol('converted_at', 'converted_at INTEGER');
  // L12: hourly price snapshot for the current awake session.
  addCol('awake_hourly_price_vnd', 'awake_hourly_price_vnd INTEGER');
  const ledgerCols = db.query<{ name: string }, []>('PRAGMA table_info(service_usage_ledger)').all();
  if (!ledgerCols.some((c) => c.name === 'kind')) {
    db.run("ALTER TABLE service_usage_ledger ADD COLUMN kind TEXT NOT NULL DEFAULT 'play'");
  }
  schemaReadyFor = db;
}

const CTX_SELECT = `
  SELECT ss.*, s.account_id, s.status, s.expires_at, s.panel_type, s.product_name,
    s.docker_container_id, s.infra_node_id, s.hostname, s.ip_address, s.nat_public_host,
    s.published_host_port,
    o.id AS order_id, o.product_id, o.monthly_price, o.ram, COALESCE(a.balance, 0) AS balance,
    cp.provision_config
  FROM service_sleep_settings ss
  JOIN services s ON s.id = ss.service_id
  JOIN orders o ON o.id = s.order_id
  JOIN accounts a ON a.id = s.account_id
  LEFT JOIN catalog_products cp ON cp.id = o.product_id`;

interface ProductBilling {
  codeTier: string | null;
  billingType: SleepBillingType;
  diskFeeMonthlyVnd: number | null;
  hourlyPriceVnd: number | null;
  meteringMinutes: number | null;
}

/** Pay-by-play flags an admin set on the product (provision_config JSON).
 *  Parsed defensively here; shop.ts sanitizes on save. */
/* Round9: same handful of product config strings parsed per service
   row in tick/quota scans. Bounded memo; callers get a copy so a
   mutation cannot poison the cache. */
const productBillingCache = new Map<string, ProductBilling>();
export function parseProductBilling(provisionConfig: string | null | undefined): ProductBilling {
  if (provisionConfig && provisionConfig.length <= 8192) {
    const cached = productBillingCache.get(provisionConfig);
    if (cached) return { ...cached };
    const parsed = parseProductBillingUncached(provisionConfig);
    if (productBillingCache.size >= 256) {
      const oldest = productBillingCache.keys().next().value;
      if (oldest !== undefined) productBillingCache.delete(oldest);
    }
    productBillingCache.set(provisionConfig, parsed);
    return { ...parsed };
  }
  return parseProductBillingUncached(provisionConfig);
}

function parseProductBillingUncached(provisionConfig: string | null | undefined): ProductBilling {
  const out: ProductBilling = { codeTier: null, billingType: 'monthly', diskFeeMonthlyVnd: null, hourlyPriceVnd: null, meteringMinutes: null };
  if (!provisionConfig) return out;
  try {
    const raw = JSON.parse(provisionConfig) as Record<string, unknown>;
    if (raw.billingType === 'pay_by_play') out.billingType = 'pay_by_play';
    if (typeof raw.codeTier === 'string') out.codeTier = raw.codeTier;
    const pos = (v: unknown) => {
      const n = Number(v);
      return Number.isSafeInteger(n) && n > 0 && n <= 100_000_000 ? n : null;
    };
    out.diskFeeMonthlyVnd = pos(raw.diskFeeMonthlyVnd);
    out.hourlyPriceVnd = pos(raw.hourlyPriceVnd);
    if (raw.meteringMinutes === 1 || raw.meteringMinutes === 15) out.meteringMinutes = raw.meteringMinutes;
  } catch { /* malformed config = monthly defaults */ }
  return out;
}

function productBilling(ctx: ServiceCtx): ProductBilling {
  return parseProductBilling(ctx.provision_config);
}

/** Effective billing: converted service OR product flagged pay-by-play. */
/**
 * Bughunt28: egg-tagged sleep:none games (Rust — raids/wipes keep
 * happening while offline) must never idle-auto-sleep. Pay-by-play
 * forces sleep-settings enabled=1 for metering, and the tick used to
 * idle-sleep every enabled service, contradicting the storefront's
 * "Không tự ngủ" + comp7's pay-per-running-hour / manual-stop copy.
 * Metering, low-balance/cap/suspended force-sleep and manual panel
 * stop still apply; only the idle detector is skipped.
 */
function eggAutoSleepDisabled(ctx: ServiceCtx): boolean {
  if (ctx.panel_type !== 'game') return false;
  const egg = gameEggById(eggIdFromProvisionConfig(ctx.provision_config));
  return egg?.mica.tags.includes('sleep:none') ?? false;
}

/**
 * Bughunt24: pay-by-play is selling hosting by the hour. Converting a
 * licensing-held game service to pay-by-play (or waking one already
 * converted) would charge indefinitely with no monthly expiry, so both
 * are blocked. Waking a monthly service inside its already-paid term
 * is not new money and stays allowed.
 */
function licensingHeld(ctx: ServiceCtx): boolean {
  return ctx.panel_type === 'game'
    && !gspPolicyForEggId(eggIdFromProvisionConfig(ctx.provision_config)).sellable;
}

const LICENSING_HELD_MESSAGE =
  'Game này đang chặn giấy phép bán hosting (chưa xác nhận được quyền bán từ nhà phát hành) nên chưa chuyển sang trả theo giờ chơi được. Dịch vụ giữ nguyên hạn đã trả.';

function billingType(ctx: ServiceCtx): SleepBillingType {
  return ctx.billing_type === 'pay_by_play' || productBilling(ctx).billingType === 'pay_by_play'
    ? 'pay_by_play' : 'monthly';
}

function diskFeeMonthly(ctx: ServiceCtx): number {
  const product = productBilling(ctx);
  // Code/bot: giá niêm yết chỉ gồm block giờ thức có trần = giá tháng,
  // không phí đĩa riêng (trang /code/ không hứa phí đĩa). Bughunt22:
  // only an explicit product fee counts — a stored disk_fee_monthly_vnd
  // on a code row is the derived game fee convertCore used to persist
  // before fd5bfcb, indistinguishable from an explicit snapshot, and
  // honouring it kept charging the undisclosed fee after the fix.
  if (ctx.panel_type === 'code') return product.diskFeeMonthlyVnd ?? 0;
  if (ctx.disk_fee_monthly_vnd && ctx.disk_fee_monthly_vnd > 0) return ctx.disk_fee_monthly_vnd;
  if (product.diskFeeMonthlyVnd) return product.diskFeeMonthlyVnd;
  return deriveDiskFeeMonthlyVnd(ctx.ram);
}

function meteringMinutes(ctx: ServiceCtx): number {
  return ctx.metering_minutes === 1 ? 1 : SLEEP_BLOCK_MINUTES;
}

function getCtx(db: ReturnType<typeof database>, serviceId: string): ServiceCtx | null {
  ensureSleepSchema(db);
  return db.query<ServiceCtx, [string]>(`${CTX_SELECT} WHERE ss.service_id = ?`).get(serviceId) ?? null;
}

function ensureRow(db: ReturnType<typeof database>, serviceId: string, now: number) {
  ensureSleepSchema(db);
  db.query('INSERT OR IGNORE INTO service_sleep_settings (service_id, updated_at) VALUES (?, ?)').run(serviceId, now);
}

function hourlyPrice(ctx: ServiceCtx): number {
  if (ctx.hourly_price_vnd && ctx.hourly_price_vnd > 0) return ctx.hourly_price_vnd;
  const product = productBilling(ctx);
  if (product.hourlyPriceVnd) return product.hourlyPriceVnd;
  // Code/bot trả theo giờ chạy của tier (25/50/100/175), KHÔNG theo
  // thang giờ game theo RAM (512MB game = 50₫/h = gấp đôi Mini).
  // Sản phẩm đã xuất bản trước khi seed mang hourlyPriceVnd vẫn đúng giá.
  if (ctx.panel_type === 'code') {
    const tierHourly = codeTierHourlyVnd(product.codeTier);
    if (tierHourly !== null) return tierHourly;
  }
  return deriveHourlyPriceVnd(ctx.ram);
}

/** Rolling-30-day cap. NULL setting = approved default cap for the RAM
 * (monthlyCapLadderVnd; falls back to the plan monthly price when RAM is
 * unreadable): metering stops at the cap, play continues free.
 * 0 = unlimited (owner opted out); >0 = owner-set budget guard that
 * sleeps/blocks wake when reached. */
export function effectiveSpendingCapVnd(ctx: {
  spending_cap_vnd: number | null; monthly_price: number; ram?: string;
  panel_type?: string; provision_config?: string | null;
}): number {
  if (ctx.spending_cap_vnd === null || ctx.spending_cap_vnd === undefined) {
    // Code/bot: trần 30 ngày = giá tháng của gói (copy /code/), không
    // phải trần game theo RAM (4GB game 95k > Pro 69k).
    if (ctx.panel_type === 'code') return Math.max(0, Math.trunc(ctx.monthly_price) || 0);
    const ramGb = parseRamGb(ctx.ram ?? null);
    if (ramGb !== null) return monthlyCapVnd(ramGb, getPricingConfig());
    return Math.max(0, Math.trunc(ctx.monthly_price) || 0);
  }
  return Math.max(0, Math.trunc(ctx.spending_cap_vnd));
}

/** True when the cap in force is the approved default (stop metering,
 * keep playing) rather than an owner-set budget guard (sleep/block). */
export function isDefaultCap(ctx: { spending_cap_vnd: number | null }): boolean {
  return ctx.spending_cap_vnd === null || ctx.spending_cap_vnd === undefined;
}

/** Play + disk charged in the rolling 30-day cap window. Disk counts
 * toward the cap so "never more than the cap" holds for the total bill. */
function usage30dCost(db: ReturnType<typeof database>, serviceId: string, now: number): number {
  return db.query<{ total: number }, [string, number]>(
    "SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM service_usage_ledger WHERE service_id = ? AND kind IN ('play', 'disk') AND period_start >= ?",
  ).get(serviceId, now - 30 * 86_400_000)?.total ?? 0;
}

function isOperable(ctx: ServiceCtx, now: number): boolean {
  if (ctx.status !== 'active' || isLegacyDemoProduct(ctx.product_id, ctx.product_name)) return false;
  // Pay-by-play has no monthly clock: wallet balance + disk fee govern.
  // Suspended/terminated still never operate (status check above).
  if (billingType(ctx) === 'pay_by_play') return true;
  return ctx.expires_at > now;
}

/** H4: pay-by-play services have no monthly expiry — panel gates must ask
 *  billing type, not expires_at, or owners get locked out after the
 *  original 30 days while the disk fee keeps accruing. */
export function isPayByPlayService(serviceId: string): boolean {
  if (!isValidServiceId(serviceId)) return false;
  const db = database();
  ensureSleepSchema(db);
  const row = db.query<{ billing_type: string | null; provision_config: string | null }, [string]>(`
    SELECT ss.billing_type, cp.provision_config
    FROM services s JOIN orders o ON o.id = s.order_id
    LEFT JOIN service_sleep_settings ss ON ss.service_id = s.id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE s.id = ?`).get(serviceId);
  if (!row) return false;
  return row.billing_type === 'pay_by_play'
    || parseProductBilling(row.provision_config).billingType === 'pay_by_play';
}

/** H3: panel Start/Restart on a sleeping sleep-enabled service is a wake
 *  and must pass the same wallet/cap/operable guards as wakeService —
 *  otherwise empty-wallet owners get a free forgiven block per cycle. */
export function panelPowerGuard(
  serviceId: string,
  signal: 'start' | 'stop' | 'restart' | 'kill' | 'shutdown' | 'reboot',
  now = Date.now(),
): { allowed: boolean; reason: string | null } {
  // M4 (bughunt5): no power signal at all while a backup restore is
  // extracting — start/restart would write into half-restored files.
  if (isRestoreInProgress(serviceId)) {
    return { allowed: false, reason: RESTORE_IN_PROGRESS_MESSAGE };
  }
  if (signal !== 'start' && signal !== 'restart' && signal !== 'reboot') {
    return { allowed: true, reason: null };
  }
  const status = getSleepStatus(serviceId, now);
  if (!status || !status.enabled) return { allowed: true, reason: null };
  if (status.state === 'sleeping') {
    return status.canWake
      ? { allowed: true, reason: null }
      : { allowed: false, reason: status.wakeBlockedReason ?? 'Không thể đánh thức server lúc này.' };
  }
  if (status.state === 'waking' || status.state === 'stopping') {
    return { allowed: false, reason: 'Server đang chuyển trạng thái ngủ/thức, vui lòng chờ vài giây.' };
  }
  return { allowed: true, reason: null };
}

function recordSleepEvent(db: ReturnType<typeof database>, ctx: ServiceCtx, note: string, now: number) {
  try {
    db.query(`INSERT INTO service_events (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
      VALUES (?, NULL, 'status', ?, ?, ?, ?)`).run(ctx.service_id, ctx.status, ctx.status, note.slice(0, 400), now);
  } catch {}
}

const fmtVnd = (n: number) => `${new Intl.NumberFormat('vi-VN').format(n)} ₫`;

/* ------------------------------------------------------------------ */
/* Metering / charging                                                 */
/* ------------------------------------------------------------------ */

interface ChargeResult { chargedBlocks: number; amountVnd: number; forgivenBlocks: number; capForgivenBlocks: number; balanceAfter: number }

/**
 * Charge blocks [charged_blocks, targetBlocks) of the current awake
 * session. Must be called inside a transaction. Affordable blocks are
 * debited; the rest are forgiven (cursor still advances) so the wallet
 * never goes negative and a block is never charged twice.
 */
function chargeUpTo(
  db: ReturnType<typeof database>, ctx: ServiceCtx, targetBlocks: number, sessionEnd: number, now: number, note: string,
): ChargeResult {
  const unit = meteringMinutes(ctx);
  const unitMs = unit * 60_000;
  // Bughunt22: code sessions snapshot before fd5bfcb carry the game
  // RAM-ladder rate; tier pricing is fixed/advertised, so code always
  // meters at the current tier rate instead of the stale snapshot.
  const price = unitPriceVnd(
    ctx.panel_type !== 'code' && ctx.awake_hourly_price_vnd && ctx.awake_hourly_price_vnd > 0
      ? ctx.awake_hourly_price_vnd : hourlyPrice(ctx), unit);
  const awakeSince = ctx.awake_since_at ?? now;
  let balance = db.query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
  ).get(ctx.account_id)?.balance ?? 0;
  let charged = 0;
  let amount = 0;
  let forgiven = 0;
  let capForgiven = 0;
  const cap = effectiveSpendingCapVnd(ctx);
  let capUsed = cap > 0 ? usage30dCost(db, ctx.service_id, now) : 0;
  // One aggregated wallet transaction per charge batch (per-minute metering
  // would otherwise spam the wallet history); the per-unit detail lives in
  // service_usage_ledger, each row pointing at this transaction.
  const walletTxId = randomUUID();
  for (let i = ctx.charged_blocks; i < targetBlocks; i++) {
    const periodStart = awakeSince + i * unitMs;
    const periodEnd = Math.min(periodStart + unitMs, Math.max(sessionEnd, periodStart + 1));
    // Chạm trần: block cuối chỉ thu phần còn lại tới trần (tổng đúng trần,
    // không vượt), các block sau miễn phí. Ví không đủ phần còn lại thì
    // miễn cả block (ví không bao giờ âm).
    const capRemaining = cap > 0 ? Math.max(0, cap - capUsed) : price;
    const dueAmount = Math.min(price, capRemaining);
    const capBlocked = cap > 0 && dueAmount === 0;
    const affordable = dueAmount > 0 && balance >= dueAmount;
    const blockAmount = affordable ? dueAmount : 0;
    const inserted = db.query(`INSERT OR IGNORE INTO service_usage_ledger
      (id, service_id, account_id, period_start, period_end, awake_seconds, kind, amount_vnd, idempotency_key, wallet_tx_id, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'play', ?, ?, ?, ?, ?)`)
      .run(randomUUID(), ctx.service_id, ctx.account_id, periodStart, periodEnd,
        Math.max(0, Math.round((periodEnd - periodStart) / 1000)), blockAmount,
        `sleep:${ctx.service_id}:${awakeSince}:${unit}:${i}`, affordable ? walletTxId : null,
        affordable ? note : capBlocked ? `${note} · miễn phí do chạm trần 30 ngày (chơi tiếp không tính tiền)` : `${note} · miễn phí do ví không đủ số dư`, now);
    if (inserted.changes === 1) {
      if (affordable) { charged++; amount += blockAmount; capUsed += blockAmount; balance -= blockAmount; }
      else { forgiven++; if (capBlocked) capForgiven++; }
    }
    // Ledger row already existed (should not happen: cursor commits with the
    // debit): skip charging it again to stay idempotent.
  }
  if (amount > 0) {
    const debited = db.query(
      'UPDATE accounts SET balance = COALESCE(balance, 0) - ? WHERE id = ? AND COALESCE(balance, 0) >= ?',
    ).run(amount, ctx.account_id, amount);
    if (debited.changes !== 1) throw new Error('sleep charge debit failed');
    db.query(`INSERT INTO wallet_transactions
      (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
      VALUES (?, ?, 'payment', ?, ?, 'sleep_usage', ?, ?, ?)`)
      .run(walletTxId, ctx.account_id, -amount, balance, ctx.service_id,
        `Giờ chơi ${ctx.product_name}: ${charged} × ${unit} phút, tổng ${fmtVnd(amount)} (giá ${fmtVnd(price)}/${unit} phút, block chạm trần chỉ thu phần còn lại)`, now);
  }
  if (targetBlocks > ctx.charged_blocks) {
    db.query('UPDATE service_sleep_settings SET charged_blocks = ?, updated_at = ? WHERE service_id = ?')
      .run(targetBlocks, now, ctx.service_id);
    ctx.charged_blocks = targetBlocks;
  }
  ctx.balance = balance;
  return { chargedBlocks: charged, amountVnd: amount, forgivenBlocks: forgiven, capForgivenBlocks: capForgiven, balanceAfter: balance };
}

/** Charge completed units while awake. Returns low-balance flag. */
function meterAwake(db: ReturnType<typeof database>, ctx: ServiceCtx, now: number): { lowBalance: boolean; result: ChargeResult | null } {
  if (!ctx.awake_since_at) return { lowBalance: false, result: null };
  const unit = meteringMinutes(ctx);
  const due = completedBlocks(ctx.awake_since_at, now, unit);
  const price = unitPriceVnd(hourlyPrice(ctx), unit);
  if (due <= ctx.charged_blocks) {
    return { lowBalance: ctx.balance < price, result: null };
  }
  const catchupUnits = SLEEP_MAX_CATCHUP_BLOCKS * (SLEEP_BLOCK_MINUTES / unit);
  const cappedTarget = Math.min(due, ctx.charged_blocks + catchupUnits);
  const run = db.transaction(() => chargeUpTo(db, ctx, cappedTarget, now, now, `Giờ chơi (${unit} phút hoàn thành)`));
  const result = run.immediate();
  if (cappedTarget < due) {
    // Forgive the backlog beyond the catch-up cap: advance the cursor so
    // downtime (API/scheduler outage) cannot produce a shock bill.
    db.query('UPDATE service_sleep_settings SET charged_blocks = ?, updated_at = ? WHERE service_id = ?')
      .run(due, now, ctx.service_id);
    ctx.charged_blocks = due;
    recordSleepEvent(db, ctx, `Giờ chơi: bỏ qua ${due - cappedTarget} đơn vị truy thu vượt giới hạn sau thời gian hệ thống gián đoạn`, now);
  }
  return { lowBalance: result.forgivenBlocks > 0 || result.balanceAfter < price, result };
}

/** Final charge for a session ending at `end` (sleep/stop/disable/expire). */
function finalizeSession(db: ReturnType<typeof database>, ctx: ServiceCtx, end: number, now: number, note: string): ChargeResult | null {
  if (!ctx.awake_since_at) return null;
  const unit = meteringMinutes(ctx);
  const target = finalBlocks(ctx.awake_since_at, end, unit);
  if (target <= ctx.charged_blocks) return null;
  // L12: same catch-up cap as meterAwake — a finalize after long
  // downtime must not shock-bill (or loop) the whole backlog.
  const catchupUnits = SLEEP_MAX_CATCHUP_BLOCKS * (SLEEP_BLOCK_MINUTES / unit);
  const cappedTarget = Math.min(target, ctx.charged_blocks + catchupUnits);
  const run = db.transaction(() => chargeUpTo(db, ctx, cappedTarget, end, now, note));
  const result = run.immediate();
  if (cappedTarget < target) {
    db.query('UPDATE service_sleep_settings SET charged_blocks = ?, updated_at = ? WHERE service_id = ?')
      .run(target, now, ctx.service_id);
    ctx.charged_blocks = target;
    recordSleepEvent(db, ctx, `Giờ chơi: bỏ qua ${target - cappedTarget} đơn vị truy thu vượt giới hạn khi chốt phiên sau thời gian hệ thống gián đoạn`, now);
  }
  return result;
}

/**
 * Disk-only fee while asleep (pay-by-play only). Completed days accrue from
 * the tick; the final partial day is settled on wake (1-hour grace). Each
 * day is an itemized ledger row (kind='disk'); unaffordable days are
 * forgiven like play blocks so the wallet never goes negative — the server
 * simply cannot wake until topped up, and data is never deleted here.
 * Suspended/terminated services do not accrue disk fees.
 */
function chargeDiskDays(
  db: ReturnType<typeof database>, ctx: ServiceCtx, end: number, now: number, final: boolean,
): { chargedDays: number; amountVnd: number; forgivenDays: number } {
  const none = { chargedDays: 0, amountVnd: 0, forgivenDays: 0 };
  if (billingType(ctx) !== 'pay_by_play' || ctx.status !== 'active' || !ctx.last_sleep_at) return none;
  const sleepSince = ctx.last_sleep_at;
  /* M14: settle ALL owed days, in 62-day transaction chunks. The old
     single-call cap silently forgave everything past ~2 months when the
     tick was down, inconsistent with tick behaviour. Sanity ceiling of
     ~10 years guards against corrupt timestamps looping forever. */
  const dueTotal = Math.min(diskDaysDue(sleepSince, end, final), 3660);
  if (dueTotal <= ctx.disk_charged_days) return none;
  let total = { chargedDays: 0, amountVnd: 0, forgivenDays: 0 };
  while (ctx.disk_charged_days < dueTotal) {
    const chunk = chargeDiskChunk(db, ctx, sleepSince, end, now,
      Math.min(dueTotal, ctx.disk_charged_days + 62));
    total = {
      chargedDays: total.chargedDays + chunk.chargedDays,
      amountVnd: total.amountVnd + chunk.amountVnd,
      forgivenDays: total.forgivenDays + chunk.forgivenDays,
    };
  }
  return total;
}

function chargeDiskChunk(
  db: ReturnType<typeof database>, ctx: ServiceCtx, sleepSince: number,
  end: number, now: number, due: number,
): { chargedDays: number; amountVnd: number; forgivenDays: number } {
  /* Miễn phí đĩa khi thức >= 30h trong 30 ngày lăn (pricing mục 4.4:
     chơi thật thì không thấy phí giữ world). Đánh giá tại thời điểm tính
     phí; ngày đã tính trước khi đạt mốc không hoàn lại. */
  const awake30d = db.query<{ sec: number }, [string, number]>(
    "SELECT COALESCE(SUM(awake_seconds), 0) AS sec FROM service_usage_ledger WHERE service_id = ? AND kind = 'play' AND period_start >= ?",
  ).get(ctx.service_id, end - 30 * DAY_MS)?.sec ?? 0;
  const waived = diskFeeWaived(awake30d);
  const daily = waived ? 0 : diskDailyVnd(diskFeeMonthly(ctx));
  // Phí đĩa tính vào trần 30 ngày như giờ chơi (tổng không vượt trần).
  const cap = effectiveSpendingCapVnd(ctx);
  let capUsed = cap > 0 ? usage30dCost(db, ctx.service_id, now) : 0;
  const run = db.transaction(() => {
    let balance = db.query<{ balance: number }, [number]>(
      'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
    ).get(ctx.account_id)?.balance ?? 0;
    let chargedDays = 0;
    let amountVnd = 0;
    let forgivenDays = 0;
    const walletTxId = randomUUID();
    for (let i = ctx.disk_charged_days; i < due; i++) {
      const periodStart = sleepSince + i * DAY_MS;
      const periodEnd = Math.min(periodStart + DAY_MS, Math.max(end, periodStart + 1));
      const dueAmount = waived ? 0 : Math.min(daily, cap > 0 ? Math.max(0, cap - capUsed) : daily);
      const capBlocked = !waived && cap > 0 && dueAmount === 0;
      const affordable = waived || (dueAmount > 0 && balance >= dueAmount);
      const inserted = db.query(`INSERT OR IGNORE INTO service_usage_ledger
        (id, service_id, account_id, period_start, period_end, awake_seconds, kind, amount_vnd, idempotency_key, wallet_tx_id, note, created_at)
        VALUES (?, ?, ?, ?, ?, 0, 'disk', ?, ?, ?, ?, ?)`)
        .run(randomUUID(), ctx.service_id, ctx.account_id, periodStart, periodEnd,
          affordable ? dueAmount : 0, `disk:${ctx.service_id}:${sleepSince}:${i}`,
          affordable ? walletTxId : null,
          waived
            ? `Phí đĩa khi ngủ ${ctx.product_name} · miễn phí (thức ≥${getPricingConfig().diskWaiverAwakeHoursMonthly}h/30 ngày)`
            : affordable
              ? `Phí đĩa khi ngủ ${ctx.product_name} (${fmtVnd(daily)}/ngày)`
              : capBlocked
                ? `Phí đĩa khi ngủ ${ctx.product_name} · miễn phí do chạm trần 30 ngày`
                : `Phí đĩa khi ngủ ${ctx.product_name} · miễn phí do ví không đủ số dư`,
          now);
      if (inserted.changes === 1) {
        if (affordable) { if (!waived) chargedDays++; amountVnd += dueAmount; capUsed += dueAmount; balance -= dueAmount; }
        else forgivenDays++;
      }
    }
    if (amountVnd > 0) {
      const debited = db.query(
        'UPDATE accounts SET balance = COALESCE(balance, 0) - ? WHERE id = ? AND COALESCE(balance, 0) >= ?',
      ).run(amountVnd, ctx.account_id, amountVnd);
      if (debited.changes !== 1) throw new Error('disk charge debit failed');
      db.query(`INSERT INTO wallet_transactions
        (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
        VALUES (?, ?, 'payment', ?, ?, 'sleep_disk', ?, ?, ?)`)
        .run(walletTxId, ctx.account_id, -amountVnd, balance, ctx.service_id,
          `Phí đĩa khi ngủ ${ctx.product_name}: ${chargedDays} ngày, tổng ${fmtVnd(amountVnd)} (giá ${fmtVnd(daily)}/ngày, ngày chạm trần chỉ thu phần còn lại)`, now);
    }
    db.query('UPDATE service_sleep_settings SET disk_charged_days = ?, updated_at = ? WHERE service_id = ?')
      .run(due, now, ctx.service_id);
    ctx.disk_charged_days = due;
    ctx.balance = balance;
    return { chargedDays, amountVnd, forgivenDays };
  });
  return run.immediate();
}

function markSleeping(db: ReturnType<typeof database>, ctx: ServiceCtx, now: number, reason: string) {
  db.query(`UPDATE service_sleep_settings SET state = 'sleeping', awake_since_at = NULL, charged_blocks = 0,
    disk_charged_days = 0,
    last_players = NULL, last_net_bytes = NULL, warning_sent_at = NULL, low_balance_warned_at = NULL,
    last_sleep_at = ?, sleep_reason = ?, updated_at = ? WHERE service_id = ?`)
    .run(now, reason, now, ctx.service_id);
  ctx.state = 'sleeping';
  ctx.awake_since_at = null;
  ctx.charged_blocks = 0;
  ctx.disk_charged_days = 0;
  ctx.last_sleep_at = now;
  ctx.sleep_reason = reason;
  recordSleepTransition('sleep', reason);
  log.info('sleep.transition', { serviceId: ctx.service_id, to: 'sleeping', reason });
}

function markAwake(db: ReturnType<typeof database>, ctx: ServiceCtx, awakeSince: number, now: number) {
  // Settle the disk fee for the sleep stretch that just ended (no-op for
  // monthly services / short naps inside the grace hour).
  if (ctx.state === 'sleeping' && ctx.last_sleep_at) chargeDiskDays(db, ctx, now, now, true);
  const snapshotPrice = hourlyPrice(ctx);
  db.query(`UPDATE service_sleep_settings SET state = 'awake', awake_since_at = ?, charged_blocks = 0,
    awake_hourly_price_vnd = ?,
    last_activity_at = ?, last_players = NULL, last_net_bytes = NULL, warning_sent_at = NULL,
    low_balance_warned_at = NULL, last_wake_at = ?, sleep_reason = NULL, updated_at = ? WHERE service_id = ?`)
    .run(awakeSince, snapshotPrice, now, now, now, ctx.service_id);
  ctx.awake_hourly_price_vnd = snapshotPrice;
  ctx.state = 'awake';
  ctx.awake_since_at = awakeSince;
  ctx.charged_blocks = 0;
  ctx.last_activity_at = now;
  ctx.last_wake_at = now;
  recordSleepTransition('wake');
  log.info('sleep.transition', { serviceId: ctx.service_id, to: 'awake' });
}

/* ------------------------------------------------------------------ */
/* Public status / settings                                            */
/* ------------------------------------------------------------------ */

export interface SleepStatusView {
  supported: boolean;
  enabled: boolean;
  /** Ux7: egg-tagged sleep:none (Rust) never idle-sleeps; the panel must
   *  say so instead of promising auto-sleep + an idle control. */
  autoSleepDisabled: boolean;
  state: SleepState;
  idleMinutes: number;
  hourlyPriceVnd: number;
  blockMinutes: number;
  blockPriceVnd: number;
  balanceVnd: number;
  players: number | null;
  awakeSinceAt: number | null;
  lastActivityAt: number | null;
  sleepAt: number | null;
  countdownSeconds: number | null;
  sessionSeconds: number;
  sessionCostVnd: number;
  usage30dSeconds: number;
  usage30dCostVnd: number;
  totalCostVnd: number;
  spendingCapVnd: number;
  spendingCapSetting: number | null;
  capRemainingVnd: number | null;
  /** Trần đang áp là trần mặc định đã duyệt (chạm trần = chơi tiếp miễn
   *  phí) hay trần ngân sách khách tự đặt (chạm trần = ngủ/chặn thức). */
  capIsDefault: boolean;
  capReached: boolean;
  canWake: boolean;
  wakeBlockedReason: string | null;
  sleepReason: string | null;
  serviceStatus: string;
  expiresAt: number;
  /* Round 2: pay-by-play plan type, disk fee, metering unit, wake link. */
  billingType: SleepBillingType;
  productBillingType: SleepBillingType;
  monthlyPriceVnd: number;
  /** Monthly service with auto-sleep on: play charges stack on the monthly fee. */
  doubleBillingWarning: boolean;
  /** Wallet credit if the owner converts to pay-by-play right now. */
  conversionCreditVnd: number;
  diskFeeMonthlyVnd: number;
  diskDailyVnd: number;
  /** Phí đĩa đang được miễn vì thức đủ giờ/30 ngày. */
  diskFeeWaived: boolean;
  diskWaiverAwakeHoursMonthly: number;
  disk30dCostVnd: number;
  sleepingSinceAt: number | null;
  meteringMinutes: number;
  unitPriceVnd: number;
  minSessionCostVnd: number;
  wakeLinkPath: string | null;
  /** Bughunt42: secret configured / link expiry, so the panel can show
   *  create-link after revoke/expiry and say when the feature is off. */
  wakeLinkConfigured: boolean;
  wakeLinkExpiresAt: number | null;
  discordWebhookConfigured: boolean;
}

function loadServiceBasics(db: ReturnType<typeof database>, serviceId: string) {
  return db.query<{
    account_id: number; status: string; expires_at: number; panel_type: string; product_name: string;
    docker_container_id: string | null; infra_node_id: string | null; product_id: string; monthly_price: number; balance: number;
  }, [string]>(`
    SELECT s.account_id, s.status, s.expires_at, s.panel_type, s.product_name,
      s.docker_container_id, s.infra_node_id, o.product_id, o.monthly_price, COALESCE(a.balance, 0) AS balance
    FROM services s JOIN orders o ON o.id = s.order_id JOIN accounts a ON a.id = s.account_id
    WHERE s.id = ?`).get(serviceId) ?? null;
}

export function getSleepStatus(
  serviceId: string,
  now = Date.now(),
  options: { includeWakeLink?: boolean } = {},
): SleepStatusView | null {
  if (!isValidServiceId(serviceId)) return null;
  const db = database();
  const basics = loadServiceBasics(db, serviceId);
  if (!basics) return null;
  // L16 (bughunt13): a plain status read must not write rows for service
  // types that never sleep (VPS/web) — no settings row, no wake link.
  if (basics.panel_type !== 'game' && basics.panel_type !== 'code') return null;
  ensureRow(db, serviceId, now);
  const ctx = getCtx(db, serviceId)!;
  const hourly = hourlyPrice(ctx);
  const unit = meteringMinutes(ctx);
  const price = unitPriceVnd(hourly, unit);
  const minSessionCost = minSessionUnits(unit) * price;
  const billing = billingType(ctx);
  const supported = Boolean(ctx.docker_container_id && ctx.infra_node_id)
    && !isLegacyDemoProduct(ctx.product_id, ctx.product_name);
  // M4 (bughunt13): one 30-day window definition everywhere —
  // period_start (when usage occurred), matching the charging path.
  const usageRow = db.query<{ sec30: number; cost30: number; disk30: number; total: number }, [number, number, number, string]>(`
    SELECT COALESCE(SUM(CASE WHEN period_start >= ? AND kind = 'play' THEN awake_seconds ELSE 0 END), 0) AS sec30,
      COALESCE(SUM(CASE WHEN period_start >= ? AND kind = 'play' THEN amount_vnd ELSE 0 END), 0) AS cost30,
      COALESCE(SUM(CASE WHEN period_start >= ? AND kind = 'disk' THEN amount_vnd ELSE 0 END), 0) AS disk30,
      COALESCE(SUM(amount_vnd), 0) AS total
    FROM service_usage_ledger WHERE service_id = ?`).get(now - 30 * 86_400_000, now - 30 * 86_400_000, now - 30 * 86_400_000, serviceId);
  const awake = (ctx.state === 'awake' || ctx.state === 'idle_warning') && ctx.awake_since_at;
  const sessionSeconds = awake ? Math.max(0, Math.floor((now - ctx.awake_since_at!) / 1000)) : 0;
  const sessionBlocks = awake ? finalBlocks(ctx.awake_since_at!, now, unit) : 0;
  // L2 (bughunt13): session cost is what was actually charged for this
  // awake session (ledger), plus the not-yet-charged tail capped by
  // wallet/cap — never blocks × price past the cap.
  let sessionCostVnd = 0;
  if (awake) {
    const chargedRow = db.query<{ total: number }, [string, number]>(
      `SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM service_usage_ledger
       WHERE service_id = ? AND kind = 'play' AND period_start >= ?`,
    ).get(serviceId, ctx.awake_since_at!);
    const unchargedBlocks = Math.max(0, sessionBlocks - ctx.charged_blocks);
    const capLeft = effectiveSpendingCapVnd(ctx) > 0
      ? Math.max(0, effectiveSpendingCapVnd(ctx) - (usageRow?.cost30 ?? 0) - (usageRow?.disk30 ?? 0))
      : Number.POSITIVE_INFINITY;
    sessionCostVnd = (chargedRow?.total ?? 0)
      + Math.min(unchargedBlocks * price, capLeft, Math.max(0, ctx.balance));
  }
  const sleepAt = ctx.enabled && awake && ctx.last_activity_at && !eggAutoSleepDisabled(ctx)
    ? ctx.last_activity_at + ctx.idle_minutes * 60_000 : null;
  let wakeBlockedReason: string | null = null;
  if (!supported) wakeBlockedReason = 'Server chưa gắn Docker core nên chưa dùng được tự ngủ.';
  else if (!ctx.enabled) wakeBlockedReason = 'Chưa bật chế độ tự ngủ / trả theo giờ chơi.';
  else if (ctx.status !== 'active') wakeBlockedReason = 'Dịch vụ đang tạm ngưng hoặc đã chấm dứt nên không thể đánh thức.';
  else if (billing === 'pay_by_play' && licensingHeld(ctx)) wakeBlockedReason = LICENSING_HELD_MESSAGE;
  else if (billing === 'monthly' && ctx.expires_at <= now) wakeBlockedReason = 'Dịch vụ đã hết hạn, cần gia hạn (hoặc chuyển sang trả theo giờ chơi) trước khi đánh thức.';
  else if (ctx.balance < minSessionCost
    && !(isDefaultCap(ctx) && effectiveSpendingCapVnd(ctx) > 0
      && (usageRow?.cost30 ?? 0) + (usageRow?.disk30 ?? 0) >= effectiveSpendingCapVnd(ctx))) {
    // Đã chạm trần mặc định thì giờ chơi miễn phí: ví rỗng vẫn thức được.
    wakeBlockedReason = `Ví cần tối thiểu ${fmtVnd(minSessionCost)} (15 phút chơi) để đánh thức.`;
  }
  else if (!isDefaultCap(ctx) && effectiveSpendingCapVnd(ctx) > 0
    && (usageRow?.cost30 ?? 0) + (usageRow?.disk30 ?? 0) + minSessionCost > effectiveSpendingCapVnd(ctx)) {
    wakeBlockedReason = `Đã chạm trần ngân sách 30 ngày bạn tự đặt (${fmtVnd(effectiveSpendingCapVnd(ctx))}). Nâng trần trong cài đặt tự ngủ để chơi tiếp.`;
  }
  else if (ctx.state !== 'sleeping') wakeBlockedReason = 'Server đang thức.';
  const wakeInfo = ctx.enabled === 1 && options.includeWakeLink
    ? wakeLinkInfo(serviceId, process.env, now, db)
    : { configured: wakeLinkSecret() !== null, path: null, expiresAt: null };
  return {
    supported,
    enabled: ctx.enabled === 1,
    autoSleepDisabled: eggAutoSleepDisabled(ctx),
    state: ctx.state,
    idleMinutes: ctx.idle_minutes,
    hourlyPriceVnd: hourly,
    blockMinutes: unit,
    blockPriceVnd: price,
    balanceVnd: ctx.balance,
    players: ctx.last_players,
    awakeSinceAt: ctx.awake_since_at,
    lastActivityAt: ctx.last_activity_at,
    sleepAt,
    countdownSeconds: sleepAt ? Math.max(0, Math.ceil((sleepAt - now) / 1000)) : null,
    sessionSeconds,
    sessionCostVnd,
    usage30dSeconds: usageRow?.sec30 ?? 0,
    usage30dCostVnd: usageRow?.cost30 ?? 0,
    totalCostVnd: usageRow?.total ?? 0,
    spendingCapVnd: effectiveSpendingCapVnd(ctx),
    spendingCapSetting: ctx.spending_cap_vnd,
    capRemainingVnd: effectiveSpendingCapVnd(ctx) > 0
      ? Math.max(0, effectiveSpendingCapVnd(ctx) - (usageRow?.cost30 ?? 0) - (usageRow?.disk30 ?? 0)) : null,
    capIsDefault: isDefaultCap(ctx),
    capReached: effectiveSpendingCapVnd(ctx) > 0
      && (usageRow?.cost30 ?? 0) + (usageRow?.disk30 ?? 0) >= effectiveSpendingCapVnd(ctx),
    canWake: wakeBlockedReason === null,
    wakeBlockedReason,
    sleepReason: ctx.sleep_reason,
    serviceStatus: ctx.status,
    expiresAt: ctx.expires_at,
    billingType: billing,
    productBillingType: productBilling(ctx).billingType,
    monthlyPriceVnd: ctx.monthly_price,
    doubleBillingWarning: billing === 'monthly' && ctx.enabled === 1,
    conversionCreditVnd: billing === 'monthly'
      ? paidConversionCreditVnd(db, ctx, now) : 0,
    diskFeeMonthlyVnd: diskFeeMonthly(ctx),
    diskDailyVnd: diskDailyVnd(diskFeeMonthly(ctx)),
    diskFeeWaived: diskFeeWaived(usageRow?.sec30 ?? 0),
    diskWaiverAwakeHoursMonthly: getPricingConfig().diskWaiverAwakeHoursMonthly,
    disk30dCostVnd: usageRow?.disk30 ?? 0,
    sleepingSinceAt: ctx.state === 'sleeping' ? ctx.last_sleep_at : null,
    meteringMinutes: unit,
    unitPriceVnd: price,
    minSessionCostVnd: minSessionCost,
    wakeLinkPath: wakeInfo.path,
    wakeLinkConfigured: wakeInfo.configured,
    wakeLinkExpiresAt: wakeInfo.expiresAt,
    discordWebhookConfigured: discordWakeWebhookUrl() !== null,
  };
}

/**
 * Convert a monthly service to the pay-by-play plan type (round 2).
 * Credits the unused prepaid remainder to the wallet, cancels unpaid
 * renewal invoices, and flips billing_type so the renewal/suspend
 * schedulers skip the service from now on — no monthly fee ever again,
 * only play time + disk fee while asleep. Idempotent against double
 * credit: converting an already pay-by-play service throws.
 * Runs inside the caller's flow; enable/state sync happens after.
 */
function convertCore(db: ReturnType<typeof database>, ctx: ServiceCtx, now: number): number {
  if (ctx.billing_type === 'pay_by_play') {
    throw new Error('Dịch vụ đã ở gói trả theo giờ chơi rồi.');
  }
  // Round6: a session service already bills by the session — converting
  // it would stack play-hour charges on the split-bill shares and
  // desync the session sweep's expiry/retention lifecycle.
  if (isSessionService(db, ctx.service_id)) {
    throw new Error('Dịch vụ buổi chơi không chuyển sang trả theo giờ chơi được; buổi chơi đã tính tiền theo buổi.');
  }
  // Round6: a free tier (monthly 0, hourly 0, no disk fee) converted to
  // pay-by-play would never expire and never charge — infinite free
  // containers, one more free-tier order after each original expiry.
  if (ctx.monthly_price <= 0 || (hourlyPrice(ctx) <= 0 && diskFeeMonthly(ctx) <= 0)) {
    throw new Error('Gói Free không chuyển sang trả theo giờ chơi được; nâng lên gói trả tiền để giữ dữ liệu lâu dài.');
  }
  // L12: an overdue unpaid renewal or one with a pending payment must
  // settle first — converting now would double-bill (monthly invoice
  // later paid on top of play charges) or forgive a consumed period.
  const blocking = db.query<{ n: number }, [string, number]>(`
    SELECT COUNT(*) AS n FROM invoices
    WHERE order_id = ? AND status = 'unpaid'
      AND (period_start <= ? OR EXISTS (
        SELECT 1 FROM payments WHERE payments.invoice_id = invoices.id AND payments.status = 'pending'))`,
  ).get(ctx.order_id, now)?.n ?? 0;
  if (blocking > 0) {
    throw new Error('Đang có hóa đơn gia hạn chưa thanh toán (quá hạn hoặc đang chờ xác nhận thanh toán). Hãy thanh toán/hủy hóa đơn đó trước khi chuyển sang trả theo giờ chơi.');
  }
  const { total: credit, shares: creditShares } = conversionCreditShares(db, ctx, now);
  const product = productBilling(ctx);
  const run = db.transaction(() => {
    // Claim the conversion first so a concurrent double-submit cannot
    // credit twice.
    /* Round11: enabled=1 in the same claim — conversion and
       auto-sleep enable are one state change. Previously the caller
       enabled sleep in a second step; if that threw (expiry race, DB
       error) the service was pay-by-play with metering disabled:
       no monthly fee, no play charges, no expiry. */
    const claimed = db.query(
      "UPDATE service_sleep_settings SET billing_type = 'pay_by_play', enabled = 1, converted_at = ?, disk_fee_monthly_vnd = COALESCE(disk_fee_monthly_vnd, ?), metering_minutes = ?, updated_at = ? WHERE service_id = ? AND billing_type = 'monthly'",
    ).run(now, ctx.panel_type === 'code'
        ? (product.diskFeeMonthlyVnd ?? 0)
        : (product.diskFeeMonthlyVnd ?? deriveDiskFeeMonthlyVnd(ctx.ram)),
      product.meteringMinutes ?? meteringMinutes(ctx), now, ctx.service_id);
    if (claimed.changes !== 1) throw new Error('Dịch vụ đã ở gói trả theo giờ chơi rồi.');
    // Round6: stamp the credited share per invoice so a later admin
    // refund subtracts it (diff_credited_amount is the refund base).
    for (const share of creditShares) {
      db.query('UPDATE invoices SET diff_credited_amount = COALESCE(diff_credited_amount, 0) + ? WHERE id = ?')
        .run(share.credit, share.invoiceId);
    }
    if (credit > 0) {
      db.query('UPDATE accounts SET balance = COALESCE(balance, 0) + ? WHERE id = ?').run(credit, ctx.account_id);
      const balanceAfter = db.query<{ balance: number }, [number]>(
        'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
      ).get(ctx.account_id)?.balance ?? credit;
      db.query(`INSERT INTO wallet_transactions
        (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
        VALUES (?, ?, 'refund', ?, ?, 'sleep_conversion', ?, ?, ?)`)
        .run(randomUUID(), ctx.account_id, credit, balanceAfter, ctx.service_id,
          `Hoàn phần phí tháng còn lại khi chuyển ${ctx.product_name} sang trả theo giờ chơi`, now);
      ctx.balance = balanceAfter;
    }
    // Cancel unpaid future renewal invoices so the monthly fee cannot be
    // billed again after conversion (no double-billing).
    db.query(`UPDATE invoices SET status = 'cancelled'
      WHERE order_id = ? AND status = 'unpaid' AND period_start > ?
        AND NOT EXISTS (SELECT 1 FROM payments WHERE payments.invoice_id = invoices.id AND payments.status = 'pending')`)
      .run(ctx.order_id, now);
  });
  run.immediate();
  ctx.billing_type = 'pay_by_play';
  ctx.converted_at = now;
  if (!ctx.disk_fee_monthly_vnd) {
    ctx.disk_fee_monthly_vnd = ctx.panel_type === 'code'
      ? (product.diskFeeMonthlyVnd ?? 0)
      : (product.diskFeeMonthlyVnd ?? deriveDiskFeeMonthlyVnd(ctx.ram));
  }
  if (product.meteringMinutes) ctx.metering_minutes = product.meteringMinutes;
  recordSleepEvent(db, ctx,
    `Đã chuyển sang gói trả theo giờ chơi: hoàn ${fmtVnd(credit)} phí tháng còn lại vào ví, từ nay chỉ tính giờ chơi + phí đĩa khi ngủ (${fmtVnd(diskDailyVnd(diskFeeMonthly(ctx)))}/ngày)`,
    now);
  return credit;
}

export interface ConvertResult { status: SleepStatusView; creditVnd: number }

export async function convertToPayByPlay(
  serviceId: string,
  accountId: number,
  now = Date.now(),
  deps: SleepDeps = defaultDeps,
): Promise<ConvertResult> {
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const db = database();
  const basics = loadServiceBasics(db, serviceId);
  if (!basics || basics.account_id !== accountId) throw new Error('Không tìm thấy máy chủ.');
  ensureRow(db, serviceId, now);
  const ctx = getCtx(db, serviceId)!;
  if (!ctx.docker_container_id || !ctx.infra_node_id) throw new Error('Server chưa gắn Docker core nên chưa chuyển được sang trả theo giờ chơi.');
  if (ctx.status !== 'active' || isLegacyDemoProduct(ctx.product_id, ctx.product_name)) {
    throw new Error('Dịch vụ đang tạm ngưng hoặc đã chấm dứt nên chưa chuyển được gói.');
  }
  if (licensingHeld(ctx)) throw new Error(LICENSING_HELD_MESSAGE);
  const creditVnd = convertCore(db, ctx, now);
  // Pay-by-play always runs with auto-sleep on.
  const status = await setSleepSettings(serviceId, accountId, { enabled: true }, now, deps);
  return { status, creditVnd };
}

export async function setSleepSettings(
  serviceId: string,
  accountId: number,
  input: { enabled: boolean; idleMinutes?: number; spendingCapVnd?: number | null; meteringMinutes?: number },
  now = Date.now(),
  deps: SleepDeps = defaultDeps,
): Promise<SleepStatusView> {
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  const db = database();
  const basics = loadServiceBasics(db, serviceId);
  if (!basics || basics.account_id !== accountId) throw new Error('Không tìm thấy máy chủ.');
  ensureRow(db, serviceId, now);
  const ctx = getCtx(db, serviceId)!;
  const idleMinutes = input.idleMinutes === undefined
    ? ctx.idle_minutes
    : Math.trunc(Number(input.idleMinutes));
  if (!Number.isInteger(idleMinutes) || idleMinutes < SLEEP_MIN_IDLE_MINUTES || idleMinutes > SLEEP_MAX_IDLE_MINUTES) {
    throw new Error(`Thời gian chờ ngủ cần từ ${SLEEP_MIN_IDLE_MINUTES} đến ${SLEEP_MAX_IDLE_MINUTES} phút.`);
  }
  // L1 (bughunt13): validate every guard BEFORE mutating — a rejected
  // toggle must not persist cap/metering changes or finalize (and
  // re-minimum-charge) the current session.
  if (input.spendingCapVnd !== undefined) {
    const cap = input.spendingCapVnd;
    if (cap !== null && (!Number.isSafeInteger(cap) || cap < 0 || cap > 100_000_000)) {
      throw new Error('Trần chi tiêu không hợp lệ.');
    }
  }
  if (input.meteringMinutes !== undefined
    && input.meteringMinutes !== 1 && input.meteringMinutes !== 15) {
    throw new Error('Đơn vị tính tiền chỉ hỗ trợ 1 phút hoặc 15 phút.');
  }
  if (input.enabled) {
    if (!ctx.docker_container_id || !ctx.infra_node_id) throw new Error('Server chưa gắn Docker core nên chưa bật được tự ngủ.');
    const willConvert = ctx.billing_type !== 'pay_by_play'
      && productBilling(ctx).billingType === 'pay_by_play' && ctx.status === 'active';
    if (willConvert && licensingHeld(ctx)) throw new Error(LICENSING_HELD_MESSAGE);
    if (!willConvert && !isOperable(ctx, now)) {
      throw new Error('Dịch vụ chưa hoạt động hoặc đã hết hạn nên chưa bật được tự ngủ.');
    }
  } else if (billingType(ctx) === 'pay_by_play') {
    throw new Error('Gói trả theo giờ chơi luôn bật tự ngủ (không có phí tháng). Liên hệ hỗ trợ nếu muốn chuyển về gói tháng.');
  }
  if (input.spendingCapVnd !== undefined) {
    db.query('UPDATE service_sleep_settings SET spending_cap_vnd = ?, updated_at = ? WHERE service_id = ?')
      .run(input.spendingCapVnd, now, serviceId);
    ctx.spending_cap_vnd = input.spendingCapVnd;
  }
  if (input.meteringMinutes !== undefined) {
    if (input.meteringMinutes !== meteringMinutes(ctx)) {
      // Settle the current session at the old unit, then restart metering
      // at the new unit so a session never mixes two unit sizes.
      if (ctx.enabled && ctx.awake_since_at) {
        finalizeSession(db, ctx, now, now, 'Giờ chơi (đổi đơn vị tính tiền)');
        db.query('UPDATE service_sleep_settings SET metering_minutes = ?, awake_since_at = ?, charged_blocks = 0, awake_hourly_price_vnd = ?, updated_at = ? WHERE service_id = ?')
          .run(input.meteringMinutes, now, hourlyPrice(ctx), now, serviceId);
        ctx.awake_since_at = now;
        ctx.charged_blocks = 0;
      } else {
        db.query('UPDATE service_sleep_settings SET metering_minutes = ?, updated_at = ? WHERE service_id = ?')
          .run(input.meteringMinutes, now, serviceId);
      }
      ctx.metering_minutes = input.meteringMinutes;
    }
  }
  if (input.enabled) {
    // Product flagged pay-by-play: enabling auto-sleep converts billing
    // (credit for the prepaid remainder, no monthly fee afterwards).
    if (ctx.billing_type !== 'pay_by_play' && productBilling(ctx).billingType === 'pay_by_play'
      && ctx.status === 'active') {
      convertCore(db, ctx, now);
    }
    if (!isOperable(ctx, now)) throw new Error('Dịch vụ chưa hoạt động hoặc đã hết hạn nên chưa bật được tự ngủ.');
    // Metering starts at enable time (never retroactive). If the container
    // is already running the session is awake from now; if stopped it is
    // sleeping and the owner wakes it from the panel.
    let running = false;
    try {
      const node = ctx.infra_node_id ? getInfraNodeWithToken(ctx.infra_node_id) : null;
      if (node && ctx.docker_container_id) running = (await deps.inspect(node, ctx.docker_container_id, { publishedHostPort: ctx.published_host_port, primaryContainerPort: primaryContainerPortForService(ctx.service_id) })).state === 'running';
    } catch { running = ctx.state === 'awake' || ctx.state === 'idle_warning'; }
    db.query('UPDATE service_sleep_settings SET enabled = 1, idle_minutes = ?, updated_at = ? WHERE service_id = ?')
      .run(idleMinutes, now, serviceId);
    ctx.enabled = 1;
    ctx.idle_minutes = idleMinutes;
    if (running) {
      if (!ctx.awake_since_at) markAwake(db, ctx, now, now);
      else db.query("UPDATE service_sleep_settings SET state = 'awake', last_activity_at = ?, updated_at = ? WHERE service_id = ?").run(now, now, serviceId);
    } else {
      markSleeping(db, ctx, now, 'enabled_while_stopped');
    }
    recordSleepEvent(db, ctx, eggAutoSleepDisabled(ctx)
      ? `Đã bật trả theo giờ máy chạy (game này không tự ngủ khi vắng người; tắt máy trong panel để ngừng tính giờ, ${fmtVnd(hourlyPrice(ctx))}/giờ)`
      : `Đã bật tự ngủ / trả theo giờ chơi (ngủ sau ${idleMinutes} phút không người, ${fmtVnd(hourlyPrice(ctx))}/giờ)`, now);
  } else {
    if (ctx.awake_since_at) finalizeSession(db, ctx, now, now, 'Giờ chơi (tắt chế độ tự ngủ)');
    // M3: disabling auto-sleep permanently revokes shared wake links.
    revokeWakeLinks(serviceId, now, db);
    db.query(`UPDATE service_sleep_settings SET enabled = 0, idle_minutes = ?, state = 'awake',
      awake_since_at = NULL, charged_blocks = 0, warning_sent_at = NULL, updated_at = ? WHERE service_id = ?`)
      .run(idleMinutes, now, serviceId);
    recordSleepEvent(db, ctx, 'Đã tắt tự ngủ / trả theo giờ chơi', now);
  }
  return getSleepStatus(serviceId, now)!;
}

/* ------------------------------------------------------------------ */
/* Wake / sleep actions                                                */
/* ------------------------------------------------------------------ */

function claimState(db: ReturnType<typeof database>, serviceId: string, from: SleepState[], to: SleepState, now: number): boolean {
  const placeholders = from.map(() => '?').join(', ');
  const result = db.query(
    `UPDATE service_sleep_settings SET state = ?, updated_at = ? WHERE service_id = ? AND state IN (${placeholders})`,
  ).run(to, now, serviceId, ...from);
  return result.changes === 1;
}

async function wakeInternal(
  db: ReturnType<typeof database>, ctx: ServiceCtx, now: number, deps: SleepDeps,
): Promise<void> {
  const status = getSleepStatus(ctx.service_id, now)!;
  if (!status.canWake) throw new Error(status.wakeBlockedReason ?? 'Không thể đánh thức server lúc này.');
  if (ctx.last_sleep_at && ctx.sleep_reason !== 'enabled_while_stopped' && now - ctx.last_sleep_at < SLEEP_WAKE_COOLDOWN_MS) {
    throw new Error('Server vừa ngủ, vui lòng chờ vài giây rồi đánh thức lại.');
  }
  const node = getInfraNodeWithToken(ctx.infra_node_id!);
  if (!node) throw new Error('Node hạ tầng không còn tồn tại.');
  if (!claimState(db, ctx.service_id, ['sleeping'], 'waking', now)) {
    throw new Error('Server đang thức hoặc đang được đánh thức.');
  }
  try {
    const before = await deps.inspect(node, ctx.docker_container_id!, { publishedHostPort: ctx.published_host_port, primaryContainerPort: primaryContainerPortForService(ctx.service_id) });
    if (before.state !== 'running') await deps.power(node, ctx.docker_container_id!, 'start');
  } catch (error) {
    db.query("UPDATE service_sleep_settings SET state = 'sleeping', updated_at = ? WHERE service_id = ? AND state = 'waking'")
      .run(Date.now(), ctx.service_id);
    recordSleepTransition('wake_failed');
    log.warn('sleep.wake_failed', { serviceId: ctx.service_id, err: error });
    throw error instanceof Error ? error : new Error('Không đánh thức được server.');
  }
  // Idle clock starts at wake: the owner gets the full idle window to join.
  markAwake(db, ctx, now, now);
  recordSleepEvent(db, ctx, 'Đã đánh thức server (tính tiền theo giờ chơi)', now);
}

export async function wakeService(
  serviceId: string,
  accountId: number,
  now = Date.now(),
  deps: SleepDeps = defaultDeps,
): Promise<SleepStatusView> {
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  if (isRestoreInProgress(serviceId)) throw new Error(RESTORE_IN_PROGRESS_MESSAGE);
  const db = database();
  const basics = loadServiceBasics(db, serviceId);
  if (!basics || basics.account_id !== accountId) throw new Error('Không tìm thấy máy chủ.');
  ensureRow(db, serviceId, now);
  const ctx = getCtx(db, serviceId)!;
  await wakeInternal(db, ctx, now, deps);
  return getSleepStatus(serviceId, now)!;
}

/* ------------------------------------------------------------------ */
/* Wake-on-join hook (lazymc pattern; proxy itself is out of scope)    */
/* ------------------------------------------------------------------ */

/** Two-line MOTD a wake proxy shows in the server list while sleeping. */
export function sleepingMotd(productName: string, lang: 'vi' | 'en' = 'vi'): string {
  return lang === 'en'
    ? `\u00a7e${productName} is sleeping\n\u00a77Join to wake it up (takes a few seconds)`
    : `\u00a7e${productName} \u0111ang ng\u1ee7\n\u00a77V\u00e0o game \u0111\u1ec3 \u0111\u00e1nh th\u1ee9c (ch\u1edd v\u00e0i gi\u00e2y)`;
}

export interface WakeOnJoinResult {
  accepted: boolean;
  state: SleepState | 'unavailable';
  /** Seconds the proxy should hold the login before retrying upstream. */
  etaSeconds: number;
  motd: string;
  reason: string | null;
}

/**
 * Internal hook for the wake proxy (server/shop/wake-proxy.ts) and the
 * signed public start page (/wake/<token>). The proxy holds the Minecraft
 * login (lazymc pattern, <=25s), calls this, then splices to the container
 * once awake. Callers MUST authenticate first (signed per-service link for
 * the public page; the proxy routes by server hostname on the node) — this
 * hook deliberately has no account check but reuses every wake guard:
 * suspended/expired (monthly), empty wallet and spending-cap services are
 * never woken. A successful wake fires the Discord webhook hook when
 * MICAHOST_DISCORD_WAKE_WEBHOOK_URL is configured.
 */
export async function requestWakeOnJoin(
  serviceId: string,
  source: 'proxy' | 'agent_proxy' | 'public_page' | 'api',
  now = Date.now(),
  deps: SleepDeps = defaultDeps,
): Promise<WakeOnJoinResult> {
  const db = database();
  const basics = isValidServiceId(serviceId) ? loadServiceBasics(db, serviceId) : null;
  if (!basics) return { accepted: false, state: 'unavailable', etaSeconds: 0, motd: '', reason: 'Không tìm thấy máy chủ.' };
  const motd = sleepingMotd(basics.product_name);
  ensureRow(db, serviceId, now);
  const ctx = getCtx(db, serviceId)!;
  if (!ctx.enabled) return { accepted: false, state: ctx.state, etaSeconds: 0, motd, reason: 'Chưa bật chế độ tự ngủ.' };
  // Never start the container while a restore is extracting over its
  // files (wake-on-join bypassed the guard panelPowerGuard/wakeService
  // already had).
  if (isRestoreInProgress(serviceId)) {
    return { accepted: false, state: ctx.state, etaSeconds: 0, motd, reason: RESTORE_IN_PROGRESS_MESSAGE };
  }
  if (ctx.state === 'awake' || ctx.state === 'idle_warning') {
    return { accepted: true, state: ctx.state, etaSeconds: 0, motd, reason: null };
  }
  if (ctx.state === 'waking') {
    return { accepted: true, state: 'waking', etaSeconds: 25, motd, reason: null };
  }
  try {
    await wakeInternal(db, ctx, now, deps);
    recordSleepEvent(db, ctx, `Đánh thức qua wake-on-join (${source})`, now);
    try {
      deps.discordWake?.({ serviceId, productName: basics.product_name, source, state: 'awake' });
    } catch { /* notification must never break waking */ }
    return { accepted: true, state: 'awake', etaSeconds: 25, motd, reason: null };
  } catch (error) {
    return {
      accepted: false, state: 'sleeping', etaSeconds: 0, motd,
      reason: error instanceof Error ? error.message : 'Không đánh thức được server.',
    };
  }
}

async function performSleep(
  db: ReturnType<typeof database>, ctx: ServiceCtx, now: number, reason: string, deps: SleepDeps,
): Promise<boolean> {
  // Đợt 17: scheduler ticks reach performSleep without the manual
  // wake/sleep lock checks; never stop a container mid-restore.
  if (isRestoreInProgress(ctx.service_id)) return false;
  if (!claimState(db, ctx.service_id, ['awake', 'idle_warning'], 'stopping', now)) return false;
  ctx.state = 'stopping';
  const node = ctx.infra_node_id ? getInfraNodeWithToken(ctx.infra_node_id) : null;
  try {
    if (node && ctx.docker_container_id) {
      const before = await deps.inspect(node, ctx.docker_container_id, { publishedHostPort: ctx.published_host_port, primaryContainerPort: primaryContainerPortForService(ctx.service_id) });
      if (before.state === 'running') await deps.power(node, ctx.docker_container_id, 'stop');
    }
  } catch (error) {
    db.query("UPDATE service_sleep_settings SET state = 'idle_warning', updated_at = ? WHERE service_id = ? AND state = 'stopping'")
      .run(Date.now(), ctx.service_id);
    ctx.state = 'idle_warning';
    recordSleepEvent(db, ctx, `Chưa ngủ được server: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300), now);
    recordSleepTransition('sleep_failed', reason);
    log.warn('sleep.sleep_failed', { serviceId: ctx.service_id, reason, err: error });
    return false;
  }
  finalizeSession(db, ctx, now, now, `Giờ chơi (server ngủ: ${reason})`);
  markSleeping(db, ctx, now, reason);
  const labels: Record<string, string> = {
    idle: 'không còn người chơi',
    manual: 'chủ server bấm ngủ ngay',
    low_balance: 'ví không đủ số dư cho giờ chơi tiếp theo',
    expired: 'dịch vụ hết hạn',
    suspended: 'dịch vụ bị tạm ngưng',
    external_stop: 'server được tắt từ panel',
    spending_cap: 'chạm trần ngân sách tự đặt',
  };
  recordSleepEvent(db, ctx, `Server đã ngủ (${labels[reason] ?? reason}); dữ liệu được giữ nguyên`, now);
  return true;
}

export async function sleepServiceNow(
  serviceId: string,
  accountId: number,
  now = Date.now(),
  deps: SleepDeps = defaultDeps,
): Promise<SleepStatusView> {
  if (!isValidServiceId(serviceId)) throw new Error('Dịch vụ không hợp lệ.');
  if (isRestoreInProgress(serviceId)) throw new Error(RESTORE_IN_PROGRESS_MESSAGE);
  const db = database();
  const basics = loadServiceBasics(db, serviceId);
  if (!basics || basics.account_id !== accountId) throw new Error('Không tìm thấy máy chủ.');
  ensureRow(db, serviceId, now);
  const ctx = getCtx(db, serviceId)!;
  if (!ctx.enabled) throw new Error('Chưa bật chế độ tự ngủ / trả theo giờ chơi.');
  if (ctx.state === 'sleeping') return getSleepStatus(serviceId, now)!;
  const slept = await performSleep(db, ctx, now, 'manual', deps);
  if (!slept) throw new Error('Chưa ngủ được server, vui lòng thử lại.');
  return getSleepStatus(serviceId, now)!;
}

/**
 * Keep sleep state in sync when the owner uses the normal panel power
 * buttons instead of wake/sleep. Best-effort; the tick also reconciles.
 */
export function noteExternalPower(serviceId: string, signal: 'start' | 'stop' | 'restart' | 'kill', now = Date.now()) {
  try {
    const db = database();
    ensureRow(db, serviceId, now);
    const ctx = getCtx(db, serviceId);
    if (!ctx || !ctx.enabled) return;
    if ((signal === 'start' || signal === 'restart') && ctx.state === 'sleeping'
      && panelPowerGuard(serviceId, signal, now).allowed) {
      markAwake(db, ctx, now, now);
    } else if (signal === 'restart' && (ctx.state === 'awake' || ctx.state === 'idle_warning')) {
      // M5 (bughunt13): restart drops every player; stale presence must
      // not keep the server awake forever. Reset evidence, restart the
      // idle clock from the restart.
      db.query(`UPDATE service_sleep_settings SET last_players = NULL,
        last_log_scan_at = ?, last_net_bytes = NULL, last_activity_at = ?,
        warning_sent_at = NULL, updated_at = ? WHERE service_id = ?`)
        .run(now, now, now, serviceId);
    } else if ((signal === 'stop' || signal === 'kill') && (ctx.state === 'awake' || ctx.state === 'idle_warning')) {
      finalizeSession(db, ctx, now, now, 'Giờ chơi (tắt từ panel)');
      markSleeping(db, ctx, now, 'external_stop');
    }
  } catch {}
}

/* ------------------------------------------------------------------ */
/* Scheduler tick                                                      */
/* ------------------------------------------------------------------ */

export interface SleepTickSummary {
  checked: number;
  slept: number;
  warned: number;
  chargedVnd: number;
  forcedSleep: number;
  errors: number;
}

async function tickOne(db: ReturnType<typeof database>, ctx: ServiceCtx, now: number, deps: SleepDeps, summary: SleepTickSummary) {
  summary.checked++;
  // Recover stale claims from a crashed process.
  if ((ctx.state === 'waking' || ctx.state === 'stopping') && now - ctx.updated_at > CLAIM_STALE_MS) {
    const recovered: SleepState = ctx.state === 'waking' ? 'sleeping' : 'idle_warning';
    db.query('UPDATE service_sleep_settings SET state = ?, updated_at = ? WHERE service_id = ? AND state = ?')
      .run(recovered, now, ctx.service_id, ctx.state);
    ctx.state = recovered;
  }
  if (ctx.state === 'waking' || ctx.state === 'stopping') return;

  // Disk-only fee accrues while a pay-by-play server sleeps, independent of
  // node/container reachability (the data occupies disk either way).
  if (ctx.state === 'sleeping' && billingType(ctx) === 'pay_by_play') {
    const disk = chargeDiskDays(db, ctx, now, now, false);
    if (disk.amountVnd) summary.chargedVnd += disk.amountVnd;
    if (disk.forgivenDays > 0 && !ctx.low_balance_warned_at) {
      db.query('UPDATE service_sleep_settings SET low_balance_warned_at = ?, updated_at = ? WHERE service_id = ?')
        .run(now, now, ctx.service_id);
      ctx.low_balance_warned_at = now;
      const mail = bilingualEmail(
        `Ví không đủ phí đĩa cho ${ctx.product_name}`,
        `Wallet cannot cover the disk fee for ${ctx.product_name}`,
        `Server đang ngủ và ví không đủ phí đĩa ${fmtVnd(diskDailyVnd(diskFeeMonthly(ctx)))}/ngày nên phí được miễn tạm thời. Nạp ví để đánh thức và giữ dữ liệu lâu dài.`,
        `Your server is sleeping and your wallet cannot cover the ${fmtVnd(diskDailyVnd(diskFeeMonthly(ctx)))}/day disk fee, so it is temporarily waived. Top up your wallet to wake the server and keep your data long-term.`);
      deps.notify(ctx.account_id, mail.subject, mail.body, '/customer/wallet/');
    }
  }

  const node = ctx.infra_node_id ? getInfraNodeWithToken(ctx.infra_node_id) : null;
  if (!node || !ctx.docker_container_id) return;

  // Suspended / expired / terminated: force sleep, never wake. Expiry stops
  // the container here even inside the renewal grace window: pay-by-play
  // services only run while paid up. Metering ends at expiry, not later.
  if (!isOperable(ctx, now)) {
    if (ctx.state !== 'sleeping' || ctx.awake_since_at) {
      const end = ctx.expires_at <= now ? Math.min(now, ctx.expires_at) : now;
      const reason = ctx.status !== 'active' ? 'suspended' : 'expired';
      try {
        const before = await deps.inspect(node, ctx.docker_container_id, { publishedHostPort: ctx.published_host_port, primaryContainerPort: primaryContainerPortForService(ctx.service_id) });
        if (before.state === 'running') await deps.power(node, ctx.docker_container_id, 'stop');
      } catch { /* existing suspend sync also retries the core stop */ }
      finalizeSession(db, ctx, Math.max(end, ctx.awake_since_at ?? end), now, `Giờ chơi (kết thúc do ${reason})`);
      markSleeping(db, ctx, now, reason);
      summary.forcedSleep++;
    }
    return;
  }

  const inspect = await deps.inspect(node, ctx.docker_container_id, { publishedHostPort: ctx.published_host_port, primaryContainerPort: primaryContainerPortForService(ctx.service_id) });
  const running = inspect.state === 'running';

  if (!running) {
    if (ctx.state !== 'sleeping') {
      finalizeSession(db, ctx, now, now, 'Giờ chơi (server đã tắt)');
      markSleeping(db, ctx, now, 'external_stop');
      summary.slept++;
    }
    return;
  }

  if (ctx.state === 'sleeping') {
    // Started outside the wake flow (panel Start, schedule, admin). H3:
    // adoption must pass the wake guards — an empty-wallet / cap-exhausted
    // container started externally is stopped again, not adopted into a
    // free forgiven block.
    const guard = panelPowerGuard(ctx.service_id, 'start', now);
    if (!guard.allowed) {
      try { await deps.power(node, ctx.docker_container_id, 'stop'); } catch { /* retry next tick */ }
      recordSleepEvent(db, ctx, `Server bị dừng lại vì chưa đủ điều kiện đánh thức: ${guard.reason}`, now);
      summary.forcedSleep++;
      return;
    }
    const startedAt = Date.parse(inspect.startedAt);
    const awakeSince = Number.isFinite(startedAt) && startedAt > 0 && startedAt <= now ? startedAt : now;
    markAwake(db, ctx, awakeSince, now);
  }

  // Meter completed blocks; sleep if the wallet cannot cover the next one.
  const metered = meterAwake(db, ctx, now);
  if (metered.result) summary.chargedVnd += metered.result.amountVnd;
  const unit = meteringMinutes(ctx);
  const price = unitPriceVnd(hourlyPrice(ctx), unit);
  const capRemaining = effectiveSpendingCapVnd(ctx) > 0
    ? effectiveSpendingCapVnd(ctx) - usage30dCost(db, ctx.service_id, now) : null;
  // Trần mặc định: chạm trần chỉ ngừng tính tiền, server chơi tiếp — chỉ
  // ví rỗng TRƯỚC khi chạm trần mới làm server ngủ. Trần khách tự đặt là
  // ngân sách cứng: chạm trần thì ngủ như cũ.
  const defaultCapReached = isDefaultCap(ctx) && capRemaining !== null && capRemaining <= 0;
  const cannotAffordNext = !defaultCapReached
    && (ctx.balance < Math.min(price, capRemaining ?? price)
      || (!isDefaultCap(ctx) && capRemaining !== null && capRemaining < price));
  if (cannotAffordNext || (!isDefaultCap(ctx) && metered.lowBalance && (metered.result?.capForgivenBlocks ?? 0) > 0)) {
    // H3: sleep as soon as the next unit is unaffordable (short grace for
    // the wake/start transition), instead of running a full forgiven
    // block first. Finalize still charges the partial session minimum.
    const sessionAgeMs = ctx.awake_since_at ? now - ctx.awake_since_at : 0;
    if (sessionAgeMs >= 60_000) {
      const capHit = !isDefaultCap(ctx)
        && ((metered.result?.capForgivenBlocks ?? 0) > 0 || (ctx.balance >= price && capRemaining !== null && capRemaining < price));
      if (await performSleep(db, ctx, now, capHit ? 'spending_cap' : 'low_balance', deps)) {
        summary.slept++;
        if (capHit) {
          const mail = bilingualEmail(
            `Server ${ctx.product_name} đã ngủ do chạm trần chi tiêu`,
            `Server ${ctx.product_name} slept after hitting the spending cap`,
            `Chi tiêu 30 ngày qua đã chạm trần ngân sách ${fmtVnd(effectiveSpendingCapVnd(ctx))} bạn tự đặt nên server đã ngủ (dữ liệu giữ nguyên). Nâng trần trong panel nếu muốn chơi tiếp.`,
            `Spending over the last 30 days hit the ${fmtVnd(effectiveSpendingCapVnd(ctx))} budget cap you set, so the server went to sleep (data preserved). Raise the cap in the panel to keep playing.`);
          deps.notify(ctx.account_id, mail.subject, mail.body, `/panel/${ctx.service_id}/`);
        } else {
          const mail = bilingualEmail(
            `Server ${ctx.product_name} đã ngủ do ví hết số dư`,
            `Server ${ctx.product_name} slept because the wallet ran out`,
            `Ví Micahost không đủ ${fmtVnd(price)} cho ${unit} phút chơi tiếp theo nên server đã ngủ (dữ liệu giữ nguyên). Nạp ví rồi bấm Đánh thức trong panel để chơi tiếp.`,
            `Your Micahost wallet does not have ${fmtVnd(price)} for the next ${unit} minutes of play, so the server went to sleep (data preserved). Top up and press Wake in the panel to keep playing.`);
          deps.notify(ctx.account_id, mail.subject, mail.body, `/panel/${ctx.service_id}/`);
        }
      }
      return;
    }
    if (!ctx.low_balance_warned_at) {
      db.query('UPDATE service_sleep_settings SET low_balance_warned_at = ?, updated_at = ? WHERE service_id = ?')
        .run(now, now, ctx.service_id);
      ctx.low_balance_warned_at = now;
      const mail = bilingualEmail(
        `Ví sắp hết tiền giờ chơi cho ${ctx.product_name}`,
        `Wallet running low on play time for ${ctx.product_name}`,
        `Số dư ví (${fmtVnd(ctx.balance)}) không đủ cho ${unit} phút chơi tiếp theo (${fmtVnd(price)}). Nạp thêm để server không bị ngủ giữa buổi chơi.`,
        `Your wallet balance (${fmtVnd(ctx.balance)}) does not cover the next ${unit} minutes of play (${fmtVnd(price)}). Top up so the server does not sleep mid-session.`);
      deps.notify(ctx.account_id, mail.subject, mail.body, '/customer/wallet/');
    }
  }

  /* Bughunt28: sleep:none eggs (Rust) meter per running hour and stop
     only manually (or on billing/suspension guards above) — no idle
     detection, warning, or auto-sleep. Clear any legacy idle_warning. */
  if (eggAutoSleepDisabled(ctx)) {
    if (ctx.state === 'idle_warning') {
      db.query("UPDATE service_sleep_settings SET state = 'awake', warning_sent_at = NULL, updated_at = ? WHERE service_id = ?")
        .run(now, ctx.service_id);
      ctx.state = 'awake';
    }
    return;
  }

  /* Idle detection */
  let players: number | null = null;
  let source: 'query' | 'logs' | 'unknown' = 'unknown';
  /* L8: UDP query target must be a plain IP/hostname from node/service
     allocation fields — never a scheme/path-bearing DB string.
     Bughunt58: private container IPs are not reachable from the panel
     host, and the GameSpy query answers on the UDP mapping of the
     primary container port — a different assigned host port than the
     TCP join port inspect.hostPort reports. */
  const host = publicDisplayHost(node.nat_public_host, ctx.nat_public_host, ctx.ip_address) ?? '';
  const primaryContainerPort = primaryContainerPortForService(ctx.service_id);
  const queryPort = inspect.ports?.find(
    (port) => port.protocol === 'udp'
      && (primaryContainerPort ? port.containerPort === primaryContainerPort : true),
  )?.hostPort ?? inspect.hostPort;
  if (host && queryPort && /^[A-Za-z0-9.-]+$/.test(host) && !host.includes('..')) {
    players = await deps.queryPlayers(host, queryPort).catch(() => null);
    if (players !== null) source = 'query';
  }
  if (players === null) {
    try {
      const logs = await deps.logs(node, ctx.docker_container_id);
      // M5 (bughunt13): a container (re)start after our last log scan
      // invalidates persisted presence — everyone was dropped, and with
      // query disabled there may never be leave lines. Rescan from the
      // container start with a zero baseline. Presence evidence also
      // expires: no confirming join/leave/list event for 2× idle window
      // (min 30m) means unknown, not "still online".
      const startedAtMs = Date.parse(inspect.startedAt);
      const restarted = Number.isFinite(startedAtMs) && startedAtMs > 0
        && ctx.last_log_scan_at !== null && startedAtMs > ctx.last_log_scan_at
        && startedAtMs > (ctx.awake_since_at ?? 0);
      const presenceStale = ctx.last_players !== null && ctx.last_players > 0
        && ctx.last_log_scan_at !== null
        && now - ctx.last_log_scan_at > Math.max(30 * 60_000, ctx.idle_minutes * 2 * 60_000);
      const scan = scanPlayerLogEvents(logs, restarted ? startedAtMs : (ctx.last_log_scan_at ?? 0));
      if (scan.absolute !== null) players = scan.absolute;
      else if (scan.joins || scan.leaves) {
        players = Math.max(0, (restarted ? 0 : (ctx.last_players ?? 0)) + scan.joins - scan.leaves);
      } else if (restarted) players = 0;
      else if (presenceStale) players = null;
      else if (ctx.last_players !== null) players = ctx.last_players;
      if (players !== null) source = 'logs';
      db.query('UPDATE service_sleep_settings SET last_players = ?, last_log_scan_at = ?, updated_at = ? WHERE service_id = ?')
        .run(players, scan.lastEventAt ?? (restarted ? startedAtMs : ctx.last_log_scan_at), now, ctx.service_id);
      ctx.last_players = players;
      if (scan.lastEventAt) ctx.last_log_scan_at = scan.lastEventAt;
    } catch { /* logs unavailable: fall through to net-delta / unknown */ }
  } else {
    db.query('UPDATE service_sleep_settings SET last_players = ?, updated_at = ? WHERE service_id = ?')
      .run(players, now, ctx.service_id);
    ctx.last_players = players;
  }

  const netBytes = inspect.netRxBytes + inspect.netTxBytes;
  const netDelta = ctx.last_net_bytes === null ? 0 : Math.max(0, netBytes - ctx.last_net_bytes);
  db.query('UPDATE service_sleep_settings SET last_net_bytes = ?, updated_at = ? WHERE service_id = ?')
    .run(netBytes, now, ctx.service_id);
  ctx.last_net_bytes = netBytes;

  const activeSignal = (players !== null && players > 0)
    || (players === null && netDelta > SLEEP_NET_ACTIVITY_BYTES);
  void source;

  if (activeSignal) {
    if (ctx.state !== 'awake' || !ctx.last_activity_at || now - ctx.last_activity_at > 60_000) {
      db.query(`UPDATE service_sleep_settings SET state = 'awake', last_activity_at = ?,
        warning_sent_at = NULL, updated_at = ? WHERE service_id = ?`).run(now, now, ctx.service_id);
      ctx.state = 'awake';
      ctx.last_activity_at = now;
      ctx.warning_sent_at = null;
    }
    return;
  }

  const lastActivity = ctx.last_activity_at ?? ctx.awake_since_at ?? now;
  if (!ctx.last_activity_at) {
    db.query('UPDATE service_sleep_settings SET last_activity_at = ?, updated_at = ? WHERE service_id = ?')
      .run(lastActivity, now, ctx.service_id);
    ctx.last_activity_at = lastActivity;
  }
  const sleepAt = lastActivity + ctx.idle_minutes * 60_000;
  if (now >= sleepAt) {
    if (await performSleep(db, ctx, now, 'idle', deps)) summary.slept++;
    return;
  }
  if (now >= sleepAt - warningWindowMs(ctx.idle_minutes)) {
    if (ctx.state !== 'idle_warning') {
      db.query("UPDATE service_sleep_settings SET state = 'idle_warning', updated_at = ? WHERE service_id = ?")
        .run(now, ctx.service_id);
      ctx.state = 'idle_warning';
      summary.warned++;
    }
    if (!ctx.warning_sent_at || ctx.warning_sent_at < lastActivity) {
      const minutesLeft = Math.max(1, Math.ceil((sleepAt - now) / 60_000));
      try {
        await deps.sendCommand(node, ctx.docker_container_id,
          `say [Micahost] Server se ngu sau ${minutesLeft} phut vi khong co nguoi choi. Vao game de giu server thuc.`);
      } catch {}
      db.query('UPDATE service_sleep_settings SET warning_sent_at = ?, updated_at = ? WHERE service_id = ?')
        .run(now, now, ctx.service_id);
      ctx.warning_sent_at = now;
    }
  } else if (ctx.state !== 'awake') {
    db.query("UPDATE service_sleep_settings SET state = 'awake', updated_at = ? WHERE service_id = ?")
      .run(now, ctx.service_id);
    ctx.state = 'awake';
  }
}

export async function runSleepTick(now = Date.now(), deps: SleepDeps = defaultDeps): Promise<SleepTickSummary> {
  const db = database();
  ensureSleepSchema(db);
  const summary: SleepTickSummary = { checked: 0, slept: 0, warned: 0, chargedVnd: 0, forcedSleep: 0, errors: 0 };
  // M9 (bughunt13): snapshot ALL enabled service ids in updated_at
  // order (least-recently-touched first) and process in chunks of 500
  // instead of a fixed first-500 — the tail gets metered/slept too,
  // and each service is ticked exactly once per run.
  const liveClock = Math.abs(Date.now() - now) < 5 * 60_000;
  const ids = db.query<{ service_id: string }, []>(
    'SELECT service_id FROM service_sleep_settings WHERE enabled = 1 ORDER BY updated_at ASC, service_id ASC',
  ).all().map((r) => r.service_id);
  for (let offset = 0; offset < ids.length; offset += 500) {
    const chunk = ids.slice(offset, offset + 500);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db.query<ServiceCtx, string[]>(
      `${CTX_SELECT} WHERE ss.enabled = 1 AND ss.service_id IN (${placeholders})`,
    ).all(...chunk);
    const byId = new Map(rows.map((r) => [r.service_id, r]));
    /* Bounded concurrency: tickOne awaits node inspect/logs/power
       (30s agent timeouts), so a purely sequential tick lets one
       slow/dead node head-of-line block metering and idle-sleep for
       every service behind it — with enough services the 60s tick
       never finishes and auto-sleep silently stops. Services are
       independent (per-service rows/state), so a small pool is
       semantics-preserving; 4 matches the agent-health probe pool. */
    const queue = chunk.filter((id) => byId.has(id));
    const workers = Array.from(
      { length: Math.min(4, queue.length) },
      async () => {
        for (;;) {
          const id = queue.shift();
          if (!id) return;
          const ctx = byId.get(id)!;
          try {
            await tickOne(db, ctx, liveClock ? Date.now() : now, deps, summary);
          } catch (error) {
            summary.errors++;
            log.warn('sleep.tick_failed', { serviceId: ctx.service_id, err: error });
          }
        }
      },
    );
    await Promise.all(workers);
  }
  return summary;
}

let sleepScheduler: ReturnType<typeof setInterval> | undefined;
let sleepTickPromise: Promise<void> | null = null;
let sleepSchedulerStopped = false;

export function startSleepScheduler(intervalMs = 60_000, tickOverride?: () => Promise<void>) {
  if (sleepScheduler) return;
  sleepSchedulerStopped = false;
  let running = false;
  const run = async () => {
    if (running || sleepSchedulerStopped) return;
    running = true;
    recordHeartbeat('auto-sleep', intervalMs);
    const sleepStarted = performance.now();
    try {
      const summary = await runSleepTick();
      recordSchedulerRun('auto-sleep', summary.errors > 0 ? 'error' : 'ok', (performance.now() - sleepStarted) / 1000);
      if (summary.slept || summary.warned || summary.chargedVnd || summary.forcedSleep) {
        log.info('sleep.tick', { checked: summary.checked, slept: summary.slept, warned: summary.warned, chargedVnd: summary.chargedVnd, forcedSleep: summary.forcedSleep, errors: summary.errors });
      }
    } catch (error) {
      recordHeartbeatError('auto-sleep', intervalMs);
      recordSchedulerRun('auto-sleep', 'error', (performance.now() - sleepStarted) / 1000);
      log.error('sleep.scheduler_failed', { err: error });
    } finally {
      running = false;
    }
  };
  const tick = () => {
    if (sleepSchedulerStopped || sleepTickPromise) return;
    sleepTickPromise = (tickOverride ?? run)().finally(() => { sleepTickPromise = null; });
  };
  tick();
  sleepScheduler = setInterval(tick, intervalMs);
  sleepScheduler.unref?.();
  log.info('sleep.scheduler_started');
}

/** Đợt 24 shutdown: stop ticking, resolve once the in-flight sleep
 *  tick settles (same pattern as stopBackupScheduler). */
export async function stopSleepScheduler(): Promise<void> {
  sleepSchedulerStopped = true;
  if (sleepScheduler) clearInterval(sleepScheduler);
  sleepScheduler = undefined;
  await sleepTickPromise?.catch(() => {});
}
