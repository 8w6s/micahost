import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(60_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** SQLi audit 2026-12-29: classic payloads against every user-input
 *  search/filter/login surface must behave as literal strings. */
const dir = mkdtempSync(join(tmpdir(), 'micahost-sqli-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const recipes = await import('./egg-recipes');
const audit = await import('./shop/coupons-audit');
const shop = await import('./shop');
const abuse = await import('./shop/abuse');
const cardTopup = await import('./card-topup');
const db = accounts.database();
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

const PAYLOADS = [
  `' OR '1'='1`,
  `' OR 1=1 --`,
  `%' OR '%'='`,
  `'; DROP TABLE accounts; --`,
  `' UNION SELECT id, email, password_hash FROM accounts --`,
  `%' UNION SELECT * FROM accounts --`,
];

test('login lookup treats injection payloads as literal identifiers', async () => {
  const victim = await accounts.createAccount('victim@test.local', 'password-12345', 'customer');
  expect(victim).not.toBeNull();
  for (const payload of PAYLOADS) {
    expect(await accounts.authenticate(payload, 'password-12345')).toBeNull();
    expect(await accounts.authenticate('victim@test.local', payload)).toBeNull();
  }
  // Table intact, real login still works.
  expect((await accounts.authenticate('victim@test.local', 'password-12345'))?.id).toBe(victim!.id);
});

test('LIKE searches escape wildcards and quotes (ticket + audit)', async () => {
  const acct = await accounts.createAccount('searcher@test.local', 'password-12345', 'customer');
  accounts.createSupportTicket(acct!.id, '100%_real subject', 'Khác', 'body text here');
  accounts.createSupportTicket(acct!.id, 'ordinary subject', 'Khác', 'body text here');
  // % and _ are literal: only the ticket literally containing 100%_ matches.
  const literal = accounts.listAllSupportTickets('all', '100%_');
  expect(literal.map((t) => t.subject)).toEqual(['100%_real subject']);
  for (const payload of PAYLOADS) {
    expect(accounts.listAllSupportTickets('all', payload)).toEqual([]);
    expect(audit.listAdminAuditLogs(50, payload)).toEqual([]);
  }
  expect(accounts.listAllSupportTickets('all', 'subject').length).toBe(2);
});

test('gallery q/tag/sort, abuse status, card status, invoice numbers are literal', () => {
  for (const payload of PAYLOADS) {
    expect(recipes.listGallery({ q: payload })).toEqual([]);
    expect(recipes.listGallery({ tag: payload })).toEqual([]);
    // sort is allowlisted at the route and in listGallery; a hostile
    // value cast through must fall back, never reach ORDER BY raw.
    expect(Array.isArray(recipes.listGallery({ sort: payload as never }))).toBe(true);
    expect(abuse.listAbuseReports(payload)).toEqual([]);
    expect(shop.findAdminInvoicesByNumbers([payload])).toEqual([]);
  }
  // Card-topup status is a bound parameter outside open/all.
  expect(cardTopup.listAdminCardTopups(`pending' OR '1'='1` as never)).toEqual([]);
  // Accounts table survived every payload above.
  const count = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM accounts').get();
  expect(count!.n).toBeGreaterThanOrEqual(2);
});
