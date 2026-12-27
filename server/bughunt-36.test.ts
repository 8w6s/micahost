import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { crc32, scanWorldZip, DEFAULT_WORLD_ZIP_CAPS } from './world-import-format';

// Bughunt36 (2026-12-27): adversarial check of comp11's published
// world-import / free-subdomain switch-in claims vs the logic.
//  H1 "the panel says so if it is not enabled yet" was false: the
//     subdomain card rendered only when enabled, so with no game
//     domain the panel said nothing at all.
//  H2 "Minecraft Java joins without a port, including waking a
//     sleeping server" was unconditional, but wake-on-join only
//     exists in wake mode node/panel; with wake off the SRV points
//     at the container port and a sleeping server stays asleep.
//     The unclaimed view also always reported minecraft:false, and
//     the card told every game "no IP and port" although non-
//     Minecraft addresses are fqdn:port.
//  H3 "plugins/mods/jars/scripts in the file are left out and never
//     run" was false both ways: a jar/script INSIDE the world
//     folder rejects the whole file (not left out), host scripts
//     (.py/.js/...) inside the world were imported, and datapack
//     functions kept as world data DO run when the world loads.
//  H4 "each active game server with over 7 days left claims one"
//     omitted that hourly-session services can never claim and
//     short-term services are refused at submit time with no
//     up-front panel state; the view must carry eligibility.

const dbPath = join(tmpdir(), `micahost-bughunt36-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 27, 12, 0, 0);
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let sub: typeof import('./shop/subdomain');
let accountId: number;
let seq = 0;

function insertService(opts: {
  productName?: string; expiresAt?: number; status?: string;
} = {}): string {
  seq += 1;
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const productName = opts.productName ?? 'Minecraft Paper';
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'hunt36-product', ?, 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?)`)
    .run(orderId, accountId, productName, T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', ?, ?, ?)`)
    .run(serviceId, orderId, accountId, productName, opts.status ?? 'active',
      T0, opts.expiresAt ?? T0 + 30 * DAY);
  return serviceId;
}

/** Stored-method zip, enough for scanWorldZip. */
function buildZip(entries: Array<{ name: string; data: Buffer | string }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  sub = await import('./shop/subdomain');
  const db = database();
  accountId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('hunt36@example.test', 'test', 'customer', 0)",
  ).run().lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('hunt36-product', 'hosting', 'game', 'Minecraft Paper', '-', '-', '-', '-', 72000, '[]', 0, 0, 0)`).run();
});

afterAll(() => {
  closeDatabase();
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
});

describe('bughunt36: comp11 world-import/subdomain claims vs logic', () => {
  test('H1+H2+H4 subdomain view tells the truth before claim', () => {
    const mc = insertService();
    const off = sub.getGameSubdomain(mc, {}, T0);
    expect(off.enabled).toBe(false);
    // Pre-claim view must still know this is Minecraft Java and that
    // wake-on-join is off, so the card cannot promise either.
    expect(off.minecraft).toBe(true);
    expect(off.wakeMode).toBe('off');
    expect(off.eligible).toBe(true);
    expect(off.ineligibleReason).toBeNull();

    const terraria = insertService({ productName: 'Terraria' });
    const tView = sub.getGameSubdomain(terraria,
      { MICAHOST_GAME_DOMAIN: 'play.example.gg', MICAHOST_WAKE_MODE: 'node' }, T0);
    expect(tView.minecraft).toBe(false);
    expect(tView.wakeMode).toBe('node');

    const shortTerm = insertService({ expiresAt: T0 + 3 * DAY });
    const sView = sub.getGameSubdomain(shortTerm,
      { MICAHOST_GAME_DOMAIN: 'play.example.gg' }, T0);
    expect(sView.eligible).toBe(false);
    expect(sView.ineligibleReason).toBe('term');

    const db = database();
    db.run('CREATE TABLE IF NOT EXISTS rental_sessions (id TEXT PRIMARY KEY, service_id TEXT)');
    const sessionSvc = insertService();
    db.query('INSERT INTO rental_sessions (id, service_id) VALUES (?, ?)')
      .run(crypto.randomUUID(), sessionSvc);
    const sessView = sub.getGameSubdomain(sessionSvc,
      { MICAHOST_GAME_DOMAIN: 'play.example.gg' }, T0);
    expect(sessView.eligible).toBe(false);
    expect(sessView.ineligibleReason).toBe('session');

    // Card renders the off state instead of hiding, branches the
    // no-port/wake copy, and surfaces ineligibility up front.
    const card = read('src/components/GameSubdomainCard.astro');
    expect(card).not.toContain('{v && v.enabled && (');
    expect(card).toContain('subOffDesc');
    expect(card).toContain('subDescPort');
    expect(card).toContain('subSrvNoteNoWake');
    expect(card).toContain('data-sub-ineligible');
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).not.toContain('card.hidden = !v.enabled;');
    expect(panel).toContain('subSrvNoteNoWake');
  });

  test('H3 host scripts inside the world reject the file', async () => {
    const level = gzipSync(Buffer.from('level'));
    for (const evil of ['world/evil.py', 'world/tool.js', 'world/run.php']) {
      const path = join(tmpdir(), `hunt36-${crypto.randomUUID()}.zip`);
      writeFileSync(path, buildZip([
        { name: 'world/level.dat', data: level },
        { name: evil, data: 'script' },
      ]));
      const error = await scanWorldZip(path, { ...DEFAULT_WORLD_ZIP_CAPS }, 'world')
        .then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/jar\/script/);
      rmSync(path, { force: true });
    }
    // Datapacks stay world data (disclosed in copy, next test).
    const okPath = join(tmpdir(), `hunt36-${crypto.randomUUID()}.zip`);
    writeFileSync(okPath, buildZip([
      { name: 'world/level.dat', data: level },
      { name: 'world/datapacks/cool.zip', data: 'datapack' },
    ]));
    const plan = await scanWorldZip(okPath, { ...DEFAULT_WORLD_ZIP_CAPS }, 'world');
    expect(plan.summary.datapacks).toBe(1);
    rmSync(okPath, { force: true });
  });

  test('H2+H3+H4 public/panel copy matches the logic', () => {
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
    const surfacesEn = read('src/lib/locales/surfaces-en.ts');
    const panelVi = read('src/lib/locales/panel-vi.ts');
    const panelEn = read('src/lib/locales/panel-en.ts');
    // No unconditional wake / never-run promises anywhere.
    for (const src of [legalVi, surfacesVi, panelVi]) {
      expect(src).not.toContain('bị bỏ qua và không chạy');
      expect(src).not.toContain('kể cả đánh thức server đang ngủ');
    }
    for (const src of [legalEn, surfacesEn, panelEn]) {
      expect(src).not.toContain('left out and never run');
      expect(src).not.toContain('including waking a sleeping server');
    }
    // Truthful replacements: datapack functions run, jar/script
    // inside the world rejects the file, wake is conditional,
    // hourly sessions excluded.
    expect(legalVi).toContain('function của datapack sẽ chạy');
    expect(legalVi).toContain('toàn bộ file bị từ chối');
    expect(legalVi).toContain('chỉ khi hệ thống bật đánh thức');
    expect(legalVi).toContain('không gồm buổi chơi theo giờ');
    expect(legalEn).toContain('datapack functions will run');
    expect(legalEn).toContain('whole file is rejected');
    expect(legalEn).toContain('only when wake-on-join is enabled');
    expect(legalEn).toContain('hourly sessions excluded');
    expect(panelVi).toContain('function của datapack sẽ chạy');
    expect(panelEn).toContain('datapack functions will run');
    expect(surfacesVi).toContain('chỉ khi hệ thống bật đánh thức');
    expect(surfacesEn).toContain('only when wake-on-join is enabled');
  });
});
