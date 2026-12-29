/**
 * Round7: one safe LIMIT/OFFSET clamp for every list query.
 *
 * SQLite rejects NaN / fractional / infinite LIMIT bindings with
 * "datatype mismatch" (a 500 from a list endpoint) and treats a
 * negative LIMIT as UNLIMITED (a full-table dump). Callers used to
 * hand-roll `Math.max(1, Math.min(cap, Math.trunc(limit)))`, which
 * still passes NaN straight through. Non-finite input falls back to
 * the caller's default; finite input truncates and clamps to
 * [1, max].
 */
export function clampLimit(limit: number, fallback: number, max: number): number {
  if (!Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(limit)));
}

/** OFFSET twin: non-finite input restarts at the first page. */
export function clampOffset(offset: number, max = 1_000_000): number {
  if (!Number.isFinite(offset)) return 0;
  return Math.max(0, Math.min(max, Math.trunc(offset)));
}

/**
 * Round7: admin list search/status filters. These MUST be applied in
 * SQL before LIMIT — filtering the first page in JS made every row
 * past the slice unreachable by search, however narrow the query.
 */
export interface AdminListFilter {
  query?: string;
  status?: string;
}
