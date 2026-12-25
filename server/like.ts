/** Escape a user search string for SQL LIKE … ESCAPE '\' (bughunt4 L1):
 *  `%` and `_` in the query must match literally, not as wildcards. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export function likeContains(value: string): string {
  return `%${escapeLikePattern(value)}%`;
}
