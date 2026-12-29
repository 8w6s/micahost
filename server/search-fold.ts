import type { Database } from 'bun:sqlite';
import { escapeLikePattern } from './like';

/**
 * Round7: Vietnamese-aware search folding, shared by SQL and JS
 * filters. SQLite `lower()`/`LIKE` case-folding is ASCII-only, so
 * `lower('ĐƠN')` keeps its diacritics and a query for "đơn" (or the
 * diacritic-free "don" admins actually type) never matches "Đơn
 * Hàng". NFC/NFD encoding differences evade plain `includes()` the
 * same way. Folding both sides — NFD, strip combining marks,
 * đ/Đ → d (it does not decompose), lowercase — makes search match
 * the way the FAQ filter already does.
 */
export function foldSearchText(value: string): string {
  /* Round9 hot path: mica_fold runs per row × per column in admin
     search, and most stored values (emails, ids, hostnames, product
     codes) are pure ASCII, where folding is exactly lowercase —
     NFD + three regex passes per value was pure overhead. Any
     non-ASCII code unit (diacritics, combining marks, đ) takes the
     full path, so results are identical. */
  if (!/[^\x00-\x7f]/.test(value)) return value.toLowerCase();
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

/** LIKE pattern for an already-folded contains-match. */
export function foldedLikeContains(query: string): string {
  return `%${escapeLikePattern(foldSearchText(query.trim()))}%`;
}

const foldReadyFor = new WeakSet<object>();

/**
 * Register `mica_fold(text)` on this connection so SQL filters can
 * fold stored text the same way. Idempotent per Database instance;
 * re-registering after a reopen is required because the singleton
 * in accounts.ts swaps connections when MICAHOST_DB changes.
 */
export function ensureSearchFoldFunction(db: Database): void {
  if (foldReadyFor.has(db)) return;
  db.function('mica_fold', (value: unknown) =>
    foldSearchText(value === null || value === undefined ? '' : String(value)));
  foldReadyFor.add(db);
}
