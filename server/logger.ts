import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * Structured logging for the panel (API + web processes).
 *
 * One JSON object per line on stdout/stderr so journald / a log shipper can
 * parse it without regexes:
 *   {"ts":"2026-12-26T04:00:00.000Z","level":"info","msg":"http.request",
 *    "component":"web","requestId":"…","route":"/api/health","status":200}
 *
 * - Level from MICAHOST_LOG_LEVEL (debug|info|warn|error, default info).
 * - MICAHOST_LOG_FORMAT=text switches to a human line for local dev.
 * - Secret-looking keys and values are redacted before anything is
 *   written: a log line must never become a credential leak. Redaction is
 *   deliberately over-broad (any key mentioning token/password/secret/
 *   authorization/cookie/pin/api-key/credential/session).
 * - Request-id correlation via AsyncLocalStorage: middleware / the API
 *   entrypoint wraps each request in runWithRequestId(), and every log
 *   line emitted while handling it carries the same requestId.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function parseLogLevel(raw: string | undefined): LogLevel {
  const value = (raw ?? '').trim().toLowerCase();
  return value === 'debug' || value === 'warn' || value === 'error' ? value : 'info';
}

export function parseLogFormat(raw: string | undefined): 'json' | 'text' {
  return (raw ?? '').trim().toLowerCase() === 'text' ? 'text' : 'json';
}

/* webhook/dsn values are credentials in URL form (Discord/Slack
   webhook token in the path, Sentry DSN key in userinfo). */
const SECRET_KEY = /token|password|passwd|secret|authorization|cookie|pin|api[_-]?key|credential|session|private[_-]?key|signature|serial|otp|webhook|dsn/i;
/* Short ambiguous names (code/auth/key) only as whole key segments, so
   e.g. `statusCode` stays visible but `code`, `card_code`, `auth`,
   `api_key` (also caught above) are redacted (bughunt5 L3: card PINs
   travel as `code` in the provider protocol). */
const SECRET_KEY_SEGMENT = /(^|[_-])(code|auth|key)([_-]|$)/i;
export const REDACTED = '[REDACTED]';

/** Scrub secret-looking substrings out of a free-form string (error
 *  messages, URLs). Key-based redaction handles structured fields; this
 *  catches `Bearer …`, `Apikey …`, `password=…`, `token: …` in prose. */
export function scrubSecrets(text: string): string {
  return text
    // PEM blocks and bare JWTs carry no key= shape to anchor on.
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED)
    // JSON-shaped provider errors: {"password":"...","client_secret": "..."}
    .replace(
      /("(?:[^"]*(?:token|password|passwd|secret|authorization|cookie|api[_-]?key|credential|session|signature|private[_-]?key|otp|pin|webhook|dsn)[^"]*)"\s*:\s*)"[^"]*"/gi,
      `$1"${REDACTED}"`,
    )
    .replace(/\b(Bearer|Apikey|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    // Cookie header value: `cookie: a=b; c=d` — eat the whole ;-chain.
    .replace(/\b(cookie)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+(?:;[^\s,;]+)*)/gi, `$1$2${REDACTED}`)
    .replace(
      /\b(authorization|access[_-]?token|refresh[_-]?token|client[_-]?secret|password[_-]?hash|private[_-]?key|token|password|passwd|secret|pin|api[_-]?key|credential|session|signature|sig|serial|otp|webhook[_-]?url|webhook|dsn)\b(\s*[:=]\s*|\s+)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
      `$1$2${REDACTED}`,
    )
    // Ambiguous short names need an explicit `key=value`/`key: value`
    // shape so ordinary prose ("status code 200") is not mangled.
    .replace(
      /\b(code|auth|key)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
      `$1$2${REDACTED}`,
    )
    .replace(/\b(passwordHash|privateKey|clientSecret|accessToken|refreshToken)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/g, `$1$2${REDACTED}`)
    // Webhook URLs carry the credential in the path, under any key:
    // Discord /api/webhooks/<id>/<token>, Slack /services/T../B../<token>,
    // Telegram /bot<id>:<token>/.
    .replace(/(discord(?:app)?\.com\/api\/webhooks\/\d+\/)[^\s"'/?#]+/gi, `$1${REDACTED}`)
    .replace(/(hooks\.slack\.com\/services\/[^\s"'/?#]+\/[^\s"'/?#]+\/)[^\s"'/?#]+/gi, `$1${REDACTED}`)
    .replace(/(api\.telegram\.org\/bot)\d+:[^\s"'/?#]+/gi, `$1${REDACTED}`)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, `$1${REDACTED}@`);
}

const MAX_DEPTH = 4;
const MAX_STRING = 2_000;

function redactValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubSecrets(value.message).slice(0, MAX_STRING),
      ...(value.stack ? { stack: scrubSecrets(value.stack).slice(0, MAX_STRING) } : {}),
    };
  }
  if (typeof value === 'string') return scrubSecrets(value).slice(0, MAX_STRING);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map((entry) => redactValue(entry, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) || SECRET_KEY_SEGMENT.test(key) ? REDACTED : redactValue(entry, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** Deep-redact a fields object (exported for tests / reuse). */
export function redactFields(fields: LogFields): LogFields {
  return redactValue(fields, 0) as LogFields;
}

/* ------------------------------------------------------------------ */
/* Request-id correlation                                              */
/* ------------------------------------------------------------------ */

const requestContext = new AsyncLocalStorage<{ requestId: string }>();

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** Accept a client/proxy-supplied id only if it is safe to echo into logs
 *  and response headers; otherwise mint a fresh one. */
export function resolveRequestId(presented: string | null | undefined): string {
  const value = (presented ?? '').trim();
  // Client-supplied ids are namespaced (bughunt5 L3) so a caller cannot
  // spoof an internal-looking correlation id in logs/responses; the
  // value still correlates end-to-end for whoever sent it.
  return REQUEST_ID_RE.test(value) ? `ext-${value}` : randomUUID();
}

export function runWithRequestId<T>(requestId: string, fn: () => T): T {
  return requestContext.run({ requestId }, fn);
}

/** For hook-style frameworks (Elysia onRequest) where there is no single
 *  callback to wrap: binds the id to the current async context. */
export function enterRequestId(requestId: string): void {
  requestContext.enterWith({ requestId });
}

export function currentRequestId(): string | undefined {
  return requestContext.getStore()?.requestId;
}

/* ------------------------------------------------------------------ */
/* Logger                                                              */
/* ------------------------------------------------------------------ */

export interface LoggerOptions {
  component?: string;
  level?: LogLevel;
  format?: 'json' | 'text';
  /** Line sink; defaults to stdout (stderr for warn/error). */
  sink?: (line: string, level: LogLevel) => void;
  now?: () => number;
  baseFields?: LogFields;
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

function defaultSink(line: string, level: LogLevel): void {
  if (level === 'warn' || level === 'error') console.error(line);
  else console.log(line);
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const minLevel = options.level ?? parseLogLevel(process.env.MICAHOST_LOG_LEVEL);
  const format = options.format ?? parseLogFormat(process.env.MICAHOST_LOG_FORMAT);
  const sink = options.sink ?? defaultSink;
  const now = options.now ?? Date.now;
  const base: LogFields = {
    ...(options.component ? { component: options.component } : {}),
    ...(options.baseFields ?? {}),
  };

  const emit = (level: LogLevel, msg: string, fields?: LogFields) => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) return;
    try {
      const requestId = currentRequestId();
      const merged: LogFields = {
        ...base,
        ...(requestId && fields?.requestId === undefined ? { requestId } : {}),
        ...(fields ?? {}),
      };
      const safe = redactFields(merged);
      const ts = new Date(now()).toISOString();
      const safeMsg = scrubSecrets(msg).slice(0, MAX_STRING);
      if (format === 'text') {
        // Escape CR/LF so a field value cannot forge extra log lines.
        const flat = (value: string) => value.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
        const extras = Object.entries(safe)
          .map(([key, value]) => `${flat(key)}=${flat(typeof value === 'string' ? value : JSON.stringify(value))}`)
          .join(' ');
        sink(`${ts} ${level.toUpperCase()} ${flat(safeMsg)}${extras ? ` ${extras}` : ''}`, level);
      } else {
        // Reserved keys last: caller fields must not forge ts/level/msg.
        sink(JSON.stringify({ ...safe, ts, level, msg: safeMsg }), level);
      }
    } catch {
      /* Logging must never break the request/scheduler it describes. */
    }
  };

  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    child: (fields) => createLogger({ ...options, level: minLevel, format, baseFields: { ...base, ...fields } }),
  };
}

/** Process-wide root logger; prefer a component child at each call site:
 *  `const log = logger.child({ component: 'billing' })` — or simply
 *  createLogger({ component }) once per module. */
export const logger = createLogger();
