/**
 * SQLite `PRAGMA user_version` stamp for the micahost database
 * (bughunt4 L8). Bump when a schema change makes older code unable to
 * read a newer backup; restore refuses backups stamped higher than
 * this build understands. Older (0 = pre-stamp) backups still restore —
 * migrations run on open.
 */
export const DB_SCHEMA_VERSION = 1;
