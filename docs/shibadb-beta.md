# Shibadb beta backend

## Research (verified 2026-12-29)

- `8w6s/shibadb`: embedded ACID key-value database in C11, ~19.5k LOC,
  B+Tree + WAL, optional XChaCha20-Poly1305 envelope encryption
  (PBKDF2-HMAC-SHA256, 600k-iteration floor), CRC32 page integrity,
  documents with secondary/unique indexes, `verify`, atomic snapshot
  `backup`, `compact`, `migrate`, stable C ABI, CLI.
- Maturity: pre-1.0 release candidate. Its own README: crash-injection
  and dm-flakey power-loss evidence exists, but no independent crypto /
  crash-consistency audit yet and signed macOS/Windows evidence is
  pending. "Do not use for production data yet."
- Related family: `hvpdb` (Python NoSQL, AES + WAL) plus modules for
  concurrency, sync, perms, migrate, backup, admin, query. Python is
  the wrong runtime for micahost's Bun stack; shibadb's C ABI is the
  integrable one (Bun FFI, verified locally: create/put/get/close and
  backup/reopen round-trip).
- Micahost today: SQLite via `bun:sqlite`, SQL in thousands of call
  sites. A switch cannot rewire that onto KV by itself.

## Design

- Default: SQLite, source of truth. Admin switch in
  Settings → Database (full admin only, audited):
  `sqlite` | `shibadb-beta`.
- Beta = shadow mirror + backup, not a silent swap:
  every table → shibadb namespace, primary key/rowid → key,
  row → JSON document; per-table count verification, canonical
  SHA-256 checksum, snapshot backup file, last-mirror metadata in
  `shop_settings`.
- Native library discovery: `MICAHOST_SHIBADB_LIB`, else
  `vendor/shibadb/libshibadb.so|dylib`, else `/usr/local/lib`.
  Enabling beta without the library fails closed; SQLite keeps serving.
- Optional encryption: `MICAHOST_SHIBADB_PASSWORD` enables shibadb's
  authenticated envelope. Mirror path: `MICAHOST_SHIBADB_PATH`
  (default `data/micahost.shiba`).
- Restore into live SQLite is deliberately not wired in beta.

## Attack resistance, honestly

- A KV/document API has no SQL syntax, so code using it has no
  SQL-injection surface. That only covers code that actually uses it;
  the live app still runs parameterized SQL, which remains the
  primary defense there.
- It does not fix missing authorization, IDOR, stored XSS, or
  unvalidated business input. Injection-shaped strings become inert
  data in the mirror (covered by test), but they were already inert
  as bound parameters in SQLite.
- New surface: a native C library (memory safety), FFI struct layout,
  and a pre-1.0 format. That is why beta is shadow-only until
  shibadb passes its release gates and an independent audit.

## Promotion path

1. Shadow mirror + verify + backup (this change).
2. Dual-read for a bounded read model (e.g. catalog) behind the switch.
3. Repository layer per aggregate (accounts, orders, invoices),
   dual-write with reconciliation, then cut over one aggregate at a time.
4. Only after shibadb 1.0 gates + restore drills: consider primary.
