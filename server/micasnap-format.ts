import { createHash } from 'node:crypto';
import {
  createReadStream, createWriteStream, statSync,
} from 'node:fs';
import { createGunzip, createGzip } from 'node:zlib';
import { validateStartupVariableValue } from './startup-quote';
import { decodeJavaPropertyEscapes, parseJavaProperties } from './java-properties';
import { secretConfigSegmentIndex } from './secret-detect';

/**
 * .micasnap portable server snapshot format v1 (docs/micasnap.md).
 *
 * Layout: magic "MICASNAP" + u16 version + u32 manifest length +
 * manifest JSON + payload tar.gz + 32-byte sha256 of everything before
 * it. This module is pure file/format work (no DB, no node calls) so
 * the round-trip and tamper cases are unit-testable; service wiring
 * (agent archive/restore, Modrinth re-download, lifecycle) lives in
 * server/micasnap.ts.
 *
 * Trust model: a .micasnap is untrusted input on import. Everything is
 * validated here before the service layer touches the target server:
 * magic/version, whole-file + payload + per-entry checksums, manifest
 * schema, path traversal, entry types (regular file/dir only), caps,
 * secret-file denylist, and no payload jars/executables (addon
 * binaries only ever come back through the Modrinth installer).
 */

export const SNAP_MAGIC = 'MICASNAP';
export const SNAP_FORMAT_VERSION = 1;
export const SNAP_HEADER_BYTES = 14; // magic(8) + version u16 + manifest len u32
export const SNAP_TRAILER_BYTES = 32;

export interface SnapCaps {
  /** Whole .micasnap file (compressed) cap. */
  maxFileBytes: number;
  maxManifestBytes: number;
  maxEntries: number;
  /** Sum of uncompressed payload file sizes. */
  maxTotalBytes: number;
  maxDepth: number;
}

export const DEFAULT_SNAP_CAPS: SnapCaps = {
  maxFileBytes: 4 * 1024 ** 3,
  maxManifestBytes: 8 * 1024 * 1024,
  maxEntries: 200_000,
  maxTotalBytes: 16 * 1024 ** 3,
  maxDepth: 64,
};

export type SnapErrorCode =
  | 'not-found' | 'unsupported' | 'inactive' | 'forbidden' | 'conflict'
  | 'invalid' | 'too-large' | 'checksum' | 'egg-mismatch' | 'failed'
  | 'pending-exists' | 'pending-quota';

export class SnapError extends Error {
  constructor(
    public code: SnapErrorCode,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

const invalid = (message: string) => new SnapError('invalid', message, 400);

/* ------------------------------------------------------------------ */
/* Path + denylist rules (shared by export filtering and import)       */
/* ------------------------------------------------------------------ */

const RESERVED_SEGMENT_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Canonical relative path or null: no absolute/drive, `..`, backslash,
 *  control chars, empty/dot segments, Windows reserved names, or
 *  trailing dot/space segments (case-insensitive filesystems would
 *  mangle those). Dirs lose their trailing slash. */
export function canonicalSnapPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 1024) return null;
  if (raw.includes('\\') || /[\0-\x1f\x7f]/.test(raw)
    || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null;
  const trimmed = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  if (!trimmed) return null;
  const segments = trimmed.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..'
    || s.endsWith('.') || s.endsWith(' ')
    || RESERVED_SEGMENT_RE.test(s))) return null;
  return segments.join('/');
}

/** Case/unicode fold for collision checks: two paths that differ only
 *  by case or NFC/NFD form collide on case-insensitive filesystems. */
export function snapPathFold(path: string): string {
  return path.normalize('NFC').toLowerCase();
}

const SECRET_BASENAME_RE = /^(\.env($|\.(?!example$|sample$|template$))|\.envrc$|forwarding\.secret|velocity\.toml|paper-global\.yml|user_jvm_args\.txt|id_(rsa|dsa|ecdsa|ed25519|ecdsa_sk|ed25519_sk)(?!\.pub$).*|\.npmrc|\.pypirc|\.netrc|\.git-credentials|auth\.json|.*\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx))$/i;
/** Editor/backup copies of a config (config.yml.bak, server.properties.old)
 *  carry the same secrets as the original. */
const BACKUP_SUFFIX_RE = /\.(bak|old|orig|save|backup)(\.\d+)?$/i;
const SECRET_WORD_RE = /(secret|token|password|passwd|credential)/i;
const SECRET_SEGMENTS = new Set([
  '.git', '.ssh', '.gnupg', '.aws', '.azure', 'secrets',
]);

/** Files that must never ride in a snapshot, on export or import.
 *  Extends the agent backup rules (.env* skipped, egg denylist) with
 *  the proxy/velocity secrets a portable file must not carry. */
export function isSecretSnapPath(path: string): boolean {
  const segments = path.split('/');
  const base = segments[segments.length - 1];
  if (SECRET_BASENAME_RE.test(base)) return true;
  // velocity.toml.bak / forwarding.secret.old are the secret file too.
  if (SECRET_BASENAME_RE.test(base.replace(BACKUP_SUFFIX_RE, ''))) return true;
  if (SECRET_WORD_RE.test(base)) return true;
  if (segments.some((s) => SECRET_SEGMENTS.has(s.toLowerCase()))) return true;
  if (segments.some((s) => s.startsWith('.mica-modpack-staging-')
    || s.startsWith('.mica-modpack-prev-'))) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* Config-content redaction (export side)                              */
/* ------------------------------------------------------------------ */

/**
 * Config files that legitimately ride in a snapshot can still carry
 * secrets in their content (rcon.password, plugin DB/Discord tokens).
 * At export, small text configs are rewritten with known secret-key
 * values blanked. This is best-effort by key name — a secret stored
 * under an unrecognized key, or inside a binary/large file, can still
 * ride along (documented residual in docs/micasnap.md).
 */
/* Hunt73: xml/txt ride in real egg backup paths too (7DTD
   myserver.xml ServerPassword/TelnetPassword, Terraria
   serverconfig.txt password=) and used to export unredacted. */
/* php/lua/js/ts/env configs carry the same bot/DB credentials
   ($password =, 'token' =>, const apiKey =) and used to ride
   unredacted; .env.example-style files are allowed to ride but may
   hold real values pasted into the template. */
/* Python/Ruby bot configs, .NET web.config, JSONC/JSON5 and plist
   carry the same credentials in the same key=value shapes. */
const REDACTABLE_CONFIG_RE = /\.(properties|ya?ml|toml|json|jsonc|json5|cfg|conf|config|ini|xml|plist|txt|php|lua|py|rb|js|mjs|cjs|ts|mts|cts|env)(\.(bak|old|orig|save|backup)(\.\d+)?)?$/i;
const REDACTABLE_ENV_TEMPLATE_RE = /(^|\/)\.env\.(example|sample|template)(\.(bak|old|orig|save|backup)(\.\d+)?)?$/i;
function isRedactableSnapPath(path: string): boolean {
  return REDACTABLE_CONFIG_RE.test(path) || REDACTABLE_ENV_TEMPLATE_RE.test(path);
}
const REDACT_MAX_BYTES = 1024 * 1024;
/* Hunt73 + round8: secret segments live in secret-detect.ts, shared
   with the recipe config guard — signing-key / db-pwd / session-cookie
   used to export unredacted here while recipes blocked some of them. */
/** Suffix segments that make a secret-ish key a policy knob, not a value. */
const NON_SECRET_SUFFIXES = new Set([
  'expiry', 'expiration', 'length', 'required', 'enabled', 'timeout',
  'format', 'algorithm', 'min', 'max', 'policy', 'strength',
]);

function isSecretConfigKey(rawKey: string): boolean {
  /* Split on separators and camelCase boundaries:
     rcon.password / BotToken / mySQLPassword all expose the secret word. */
  const parts = rawKey
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase().split(/[-_.]+/).filter(Boolean);
  const idx = secretConfigSegmentIndex(parts);
  if (idx < 0) return false;
  const after = parts.slice(idx + 1)
    .filter((p) => !(p === 'key' || p === 'url' || p === 'uri' || p === 'string'));
  return !after.some((p) => NON_SECRET_SUFFIXES.has(p));
}

const CONFIG_LINE_RE = /^(\s*(?:<\?php\s+)?(?:-\s+)?(?:(?:export|const|let|var|local|public|private|protected|static|final|readonly)\s+)*\$?["']?)([A-Za-z0-9_.-]+)(["']?\s*(?:[:=]|=>)\s*)(.*)$/;
/** FiveM server.cfg: `set sv_licenseKey "..."`, `setr mysql_connection_string ...` */
const FIVEM_SET_RE = /^(\s*set[ars]?\s+)([A-Za-z0-9_.-]+)(\s+)(.*)$/;
/** Minified/flow JSON pairs anywhere in the line: {"token":"...","x":1} */
const JSON_PAIR_RE = /([{[,]\s*["'])([A-Za-z0-9_.-]+)(["']\s*(?:[:=]|=>)\s*)("[^"]*"|'[^']*'|[^\s,}\]\[{]+)/g;
/** Flow YAML / JS object pairs with bare keys: {token: ..., x: 1} */
const FLOW_PAIR_RE = /([{,]\s*)([A-Za-z0-9_.-]+)(\s*:\s*)("[^"]*"|'[^']*'|[^,\s}\]]+)/g;
/** PHP define('DB_PASSWORD', '...') and $cfg['password'] = '...' */
const PHP_DEFINE_RE = /(\bdefine\s*\(\s*["'])([A-Za-z0-9_.-]+)(["']\s*,\s*)("[^"]*"|'[^']*'|[^)\s,]+)/gi;
const ARRAY_ASSIGN_RE = /(\[\s*["'])([A-Za-z0-9_.-]+)(["']\s*\]\s*=\s*)("[^"]*"|'[^']*'|[^\s;,]+)/g;
/** Code-file assignments anywhere on the line (multi-statement PHP/JS):
 *  $password = '...'; config.token = "..."; const apiKey = `...`; */
const CODE_ASSIGN_RE = /(\$?[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*)("[^"]*"|'[^']*'|`[^`]*`)/g;
const CODE_CONFIG_RE = /\.(php|lua|py|rb|js|mjs|cjs|ts|mts|cts)(\.(bak|old|orig|save|backup)(\.\d+)?)?$/i;
/** TOML inline table / Lua-style pairs with bare keys and `=`:
 *  db = { password = "...", host = "..." } — the anchored line test
 *  only ever sees the outer key. */
const INLINE_ASSIGN_RE = /([{,]\s*)([A-Za-z0-9_.-]+)(\s*=\s*)("[^"]*"|'[^']*'|[^,\s}\]]+)/g;
/** XML attribute secret: <server password="..."/> — the key is the
 *  attribute name, so neither element-text nor name/value forms see it. */
const XML_ATTR_RE = /(\s)([A-Za-z0-9_.-]+)(\s*=\s*)(["'])([^"']*)\4/g;
/** Secret assignment opening a multiline string (TOML/Python triple
 *  quote, JS template literal) that does not close on the same line.
 *  Optional Python type annotation: token: str = """... */
const MULTILINE_OPEN_RE = /([A-Za-z0-9_.-]+)(?:\s*:\s*[A-Za-z0-9_.\[\]]+)?\s*(?:[:=]|=>)\s*("""|'''|`)/g;
/** XML element text: <ServerPassword>...</ServerPassword> (attrs ok). */
const XML_ELEMENT_RE = /<([A-Za-z0-9_.-]+)((?:\s+[^>]*)?)>([^<]*)<\/\1\s*>/g;
const XML_OPEN_RE = /<([A-Za-z0-9_.-]+)((?:\s+[^>]*)?)>([^<]*)$/;
/* Round8: empty-user userinfo (redis://:pass@host) is a credential
   too — the old pattern required a username before the colon. */
const URL_CREDENTIAL_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*:[^/@\s]+@/gi;
const EXEMPT_VALUE_RE = /^(true|false|null|none|changeme|example)$/i;

function bareValue(value: string): string {
  const trimmed = value.trim();
  // Triple-quoted opener (TOML/Python multiline) is a real value, not
  // an already-blanked "" — only the empty """""" / '''''' is exempt.
  if (/^("""|''')/.test(trimmed)) {
    return /^("""|''')\1/.test(trimmed) ? '' : 'x';
  }
  // Already-blanked value with trailing statements: $password = ""; ...
  if (/^""|^''/.test(trimmed)) return '';
  return trimmed.replace(/,$/, '').replace(/^["']|["']$/g, '');
}

/** Java-properties key decoding: \uXXXX and \x escapes name the same
 *  key (rcon\.password, server\-port), so key tests must decode. */
function decodePropertiesKey(raw: string): string {
  /* Shared decoder: also handles \uuXXXX (multiple u), which the old
     single-u regex left encoded. */
  return decodeJavaPropertyEscapes(raw);
}

/** Odd trailing backslashes = line continuation (properties). */
function endsWithContinuation(value: string): boolean {
  let count = 0;
  for (let i = value.length - 1; i >= 0 && value[i] === '\\'; i--) count++;
  return count % 2 === 1;
}
function isExemptValue(value: string): boolean {
  const bare = bareValue(value);
  return !bare || EXEMPT_VALUE_RE.test(bare);
}

/** Secret string values in a parsed JSON document (any depth), so a
 *  value on the next line / unicode-escaped key cannot dodge the
 *  line-based pass. Formatting is preserved by scrubbing the exact
 *  values out of the text instead of re-stringifying. */
function collectJsonSecretValues(node: unknown, out: string[]): void {
  if (Array.isArray(node)) {
    for (const entry of node) collectJsonSecretValues(entry, out);
    return;
  }
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (isSecretConfigKey(key) && (typeof value === 'string' || typeof value === 'number')) {
      const text = String(value);
      if (text.length >= 4 && !EXEMPT_VALUE_RE.test(text)) out.push(text);
    } else {
      collectJsonSecretValues(value, out);
    }
  }
}

/** Blank secret-key values in a config text. Returns null when the
 *  path is not a redactable config; otherwise the rewritten text and
 *  how many values were blanked. */
export function redactSnapConfigText(
  path: string, text: string,
): { text: string; redactions: number } | null {
  if (!isRedactableSnapPath(path)) return null;
  let redactions = 0;
  const rawLines = text.split('\n');
  const lines: string[] = [];
  /* Continuation state: a secret value that spans lines (YAML block
     scalar, XML element text, unterminated quoted string, plain
     scalar / JSON value on following lines) must consume its
     indented/continuation lines, not just blank the key line. */
  let blockIndent: number | null = null; // YAML block scalar / plain scalar
  let xmlCloseTag: string | null = null;
  let quoteClose: string | null = null;
  let pendingScalarIndent: number | null = null; // empty value, value may follow
  let continuation = false; // properties backslash-continued secret value
  let plistPending = false; // <key>secret</key> seen, <string> follows
  let yamlExplicitKeyPending = false; // `? token` seen, `: value` follows

  const scrubUrls = (line: string): string => line
    .replace(URL_CREDENTIAL_RE, (_m, scheme: string) => {
      redactions += 1;
      return `${scheme}REDACTED@`;
    })
    /* Hunt73: a Discord webhook URL is a credential even under a
       generic key (url:/endpoint:) — blank the token tail. */
    .replace(/(discord(?:app)?\.com\/api\/webhooks\/\d+\/)[^\s"']+/gi,
      (_m, head: string) => {
        redactions += 1;
        return `${head}REDACTED`;
      })
    /* Round8: same for Slack webhooks and bare token shapes
       (Telegram bot token, GitHub/AWS keys, JWT) under generic keys. */
    .replace(/(hooks\.slack\.com\/services\/)[^\s"']+/gi,
      (_m, head: string) => {
        redactions += 1;
        return `${head}REDACTED`;
      })
    .replace(/\b(?:\d{6,}:[A-Za-z0-9_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})\b/g,
      () => {
        redactions += 1;
        return 'REDACTED';
      });

  for (const rawLine of rawLines) {
    const indent = rawLine.length - rawLine.trimStart().length;
    if (xmlCloseTag !== null) {
      const close = new RegExp(`</${xmlCloseTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*>`, 'i');
      const match = close.exec(rawLine);
      if (!match) { lines.push(''); continue; }
      xmlCloseTag = null;
      lines.push(rawLine.slice(match.index));
      continue;
    }
    if (quoteClose !== null) {
      const at = rawLine.indexOf(quoteClose);
      if (at === -1) { lines.push(''); continue; }
      const suffix = rawLine.slice(at + quoteClose.length).trim();
      quoteClose = null;
      lines.push(/^[,}\];]*$/.test(suffix) ? suffix : '');
      continue;
    }
    if (continuation) {
      // Properties value continued with a trailing backslash: this
      // whole line is still the secret value.
      continuation = endsWithContinuation(rawLine);
      lines.push('');
      continue;
    }
    if (plistPending) {
      plistPending = false;
      if (/<string>/.test(rawLine)) {
        redactions += 1;
        lines.push(rawLine.replace(/<string>[^<]*<\/string>/, '<string></string>'));
        continue;
      }
      // Not a string value: fall through and process this line.
    }
    if (yamlExplicitKeyPending) {
      yamlExplicitKeyPending = false;
      const valueLine = /^(\s*:\s*).*$/.exec(rawLine);
      if (valueLine) {
        redactions += 1;
        lines.push(valueLine[1]);
        continue;
      }
      // Not the value line: fall through and process this line.
    }
    if (blockIndent !== null) {
      if (!rawLine.trim() || indent > blockIndent) { lines.push(''); continue; }
      blockIndent = null;
    }
    if (pendingScalarIndent !== null) {
      const pending = pendingScalarIndent;
      pendingScalarIndent = null;
      /* Value on the next line(s): a more-indented plain/quoted scalar
         that is not itself a mapping entry (`key:` / `- item`).
         Nested maps under a secret-ish parent (auth:\n  token: x)
         stay intact — the inner key redacts itself. */
      if (rawLine.trim() && indent > pending
        && !/^\s*(?:-\s+)?["']?[A-Za-z0-9_.-]+["']?\s*[:=]/.test(rawLine)
        && !/^\s*-\s/.test(rawLine)) {
        redactions += 1;
        lines.push('');
        blockIndent = pending;
        continue;
      }
      // Not a continuation: fall through and process this line.
    }

    let line = rawLine;
    /* Multiline string opener under a secret key (TOML/Python triple
       quote, JS template literal): the value runs until the closing
       delimiter on a later line. Blank from the opener and consume
       continuation lines via quoteClose. A closer on the same line
       is left to the ordinary passes below. */
    let multilineHandled = false;
    for (const open of line.matchAll(MULTILINE_OPEN_RE)) {
      if (!isSecretConfigKey(open[1])) continue;
      const opener = open[2];
      // Only dialects that actually have these strings: template
      // literals in code configs, triple quotes in TOML/Python.
      if (opener === '`' ? !CODE_CONFIG_RE.test(path)
        : !/\.(toml|py)(\.(bak|old|orig|save|backup)(\.\d+)?)?$/i.test(path)) continue;
      const rest = line.slice(open.index + open[0].length);
      if (rest.includes(opener)) continue;
      redactions += 1;
      quoteClose = opener;
      lines.push(scrubUrls(`${line.slice(0, open.index + open[0].length - opener.length)}""`));
      multilineHandled = true;
      break;
    }
    if (multilineHandled) continue;
    /* plist: <key>password</key> then <string>value</string>, same
       line or the next. The element-text pass sees tag `string`,
       never the key. */
    if (line.includes('<key>')) {
      let plistSameLine = false;
      line = line.replace(
        /(<key>\s*)([^<]+?)(\s*<\/key>\s*<string>)([^<]*)(<\/string>)/gi,
        (whole, pre: string, key: string, mid: string, value: string, post: string) => {
          if (!value || !isSecretConfigKey(key.trim())) return whole;
          redactions += 1;
          plistSameLine = true;
          return `${pre}${key}${mid}${post}`;
        });
      if (!plistSameLine) {
        const keyMatch = /<key>\s*([^<]+?)\s*<\/key>/i.exec(line);
        if (keyMatch && isSecretConfigKey(keyMatch[1].trim())
          && !line.includes('<string>')) plistPending = true;
      }
    }
    /* YAML explicit key: `? token` on one line, `: value` on the
       next — neither line alone looks like a key=value entry. */
    if (/\.ya?ml(\.(bak|old|orig|save|backup)(\.\d+)?)?$/i.test(path)) {
      const explicit = /^\s*\?\s+["']?([A-Za-z0-9_.-]+)["']?\s*$/.exec(line);
      if (explicit && isSecretConfigKey(explicit[1])) {
        yamlExplicitKeyPending = true;
        lines.push(scrubUrls(line));
        continue;
      }
    }
    /* Java properties dialect: `key value` / `key:value` / `key=value`
       are all the same entry, keys carry \. and \uXXXX escapes, and
       a trailing backslash continues the value onto the next line.
       The anchored CONFIG_LINE test sees none of those forms. */
    if (/\.properties(\.(bak|old|orig|save|backup)(\.\d+)?)?$/i.test(path)
      && !/^\s*[#!]/.test(line)) {
      const prop = /^(\s*)([^\s=:]+)(\s*(?:[:=]\s*|\s+))(.*)$/.exec(line);
      if (prop && isSecretConfigKey(decodePropertiesKey(prop[2]))) {
        const value = prop[4].trim();
        if (!isExemptValue(value)) {
          redactions += 1;
          continuation = endsWithContinuation(prop[4]);
          lines.push(`${prop[1]}${prop[2]}=`);
          continue;
        }
      }
    }
    /* Hunt73: XML property form (7DTD myserver.xml):
       <property name="ServerPassword" value="..."/> — the key lives in
       the name attribute, so the key=value line test never sees it.
       .NET appSettings uses key= instead of name=. */
    line = line.replace(
      /(<[^>]*\b(?:name|key)\s*=\s*)(["'])([^"']+)\2(\s+value\s*=\s*)(["'])([^"']*)\5/gi,
      (whole, pre: string, q1: string, key: string, mid: string, q2: string, value: string) => {
        if (!value || !isSecretConfigKey(key)) return whole;
        redactions += 1;
        return `${pre}${q1}${key}${q1}${mid}${q2}${q2}`;
      });
    // XML attribute secret: <server password="..."/>
    if (line.includes('<')) {
      line = line.replace(XML_ATTR_RE,
        (whole, space: string, attr: string, mid: string, quote: string, value: string) => {
          if (!value || isExemptValue(value) || !isSecretConfigKey(attr)) return whole;
          redactions += 1;
          return `${space}${attr}${mid}${quote}${quote}`;
        });
    }
    // XML element text, same line: <password>...</password>
    line = line.replace(XML_ELEMENT_RE,
      (whole, tag: string, attrs: string, value: string) => {
        if (!value.trim() || !isSecretConfigKey(tag)) return whole;
        redactions += 1;
        return `<${tag}${attrs}></${tag}>`;
      });
    // XML element text opening on this line, closing on a later one.
    const xmlOpen = XML_OPEN_RE.exec(line);
    if (xmlOpen && isSecretConfigKey(xmlOpen[1]) && !line.includes(`</${xmlOpen[1]}`)) {
      redactions += 1;
      xmlCloseTag = xmlOpen[1];
      line = `${line.slice(0, xmlOpen.index)}<${xmlOpen[1]}${xmlOpen[2]}>`;
      lines.push(scrubUrls(line));
      continue;
    }
    // FiveM `set <key> <value>` (value usually quoted).
    const fivem = FIVEM_SET_RE.exec(line);
    if (fivem && isSecretConfigKey(fivem[2])) {
      const value = fivem[4].trim();
      if (!isExemptValue(value)) {
        redactions += 1;
        const quoted = /^["']/.test(value);
        line = `${fivem[1]}${fivem[2]}${fivem[3]}${quoted ? '""' : ''}`;
      }
    }
    // PHP define() / $cfg['key'] = forms.
    for (const re of [PHP_DEFINE_RE, ARRAY_ASSIGN_RE]) {
      line = line.replace(re,
        (whole, pre: string, key: string, mid: string, value: string) => {
          if (!isSecretConfigKey(key) || isExemptValue(value)) return whole;
          redactions += 1;
          return `${pre}${key}${mid}""`;
        });
    }
    if (CODE_CONFIG_RE.test(path)) {
      line = line.replace(CODE_ASSIGN_RE,
        (whole, lhs: string, value: string) => {
          const key = lhs.replace(/\s*=\s*$/, '').replace(/^\$/, '');
          if (!isSecretConfigKey(key) || isExemptValue(value)) return whole;
          redactions += 1;
          return `${lhs}""`;
        });
    }
    // Minified JSON on one line: the anchored key=value test only
    // ever sees the first key, and only when the line starts with it.
    line = line.replace(JSON_PAIR_RE,
      (whole, pre: string, key: string, mid: string, value: string) => {
        if (!isSecretConfigKey(key) || isExemptValue(value)) return whole;
        redactions += 1;
        return `${pre}${key}${mid}""`;
      });
    if (line.includes('{')) {
      // TOML inline table: { password = "...", host = "..." }
      line = line.replace(INLINE_ASSIGN_RE,
        (whole, pre: string, key: string, mid: string, value: string) => {
          if (!isSecretConfigKey(key) || isExemptValue(value)) return whole;
          redactions += 1;
          return `${pre}${key}${mid}""`;
        });
      line = line.replace(FLOW_PAIR_RE,
        (whole, pre: string, key: string, mid: string, value: string) => {
          if (!isSecretConfigKey(key) || isExemptValue(value)) return whole;
          redactions += 1;
          return `${pre}${key}${mid}""`;
        });
    }
    const match = CONFIG_LINE_RE.exec(line);
    if (match && isSecretConfigKey(match[2])) {
      const value = match[4].trim();
      const keyIndent = indent;
      // YAML block scalar: token: | / >- / |2 … value is the
      // following indented lines.
      if (/^[|>][+-]?\d*\s*(#.*)?$/.test(value)) {
        redactions += 1;
        blockIndent = keyIndent;
        lines.push(`${match[1]}${match[2]}${match[3]}`);
        continue;
      }
      if (!value || value === ',') {
        // Empty value: JSON/YAML may put the scalar on the next line.
        pendingScalarIndent = keyIndent;
        lines.push(scrubUrls(line));
        continue;
      }
      if (!isExemptValue(value)) {
        redactions += 1;
        const comma = value.endsWith(',') ? ',' : '';
        const quoted = /^["']/.test(value);
        // Unterminated quote: the value continues on following lines.
        const quote = value[0];
        if ((quote === '"' || quote === "'") && !value.slice(1).includes(quote)) {
          quoteClose = quote;
        }
        /* YAML plain scalar: token: abcdef followed by more-indented
           lines is ONE scalar (abcdef ghijsecret) — the continuation
           lines are part of the secret. Quoted/flow values cannot
           continue that way. */
        if (/\.ya?ml(\.(bak|old|orig|save|backup)(\.\d+)?)?$/i.test(path)
          && !quoted && !/^[[{]/.test(value)) {
          blockIndent = keyIndent;
        }
        lines.push(`${match[1]}${match[2]}${match[3]}${quoted ? '""' : ''}${comma}`);
        continue;
      }
    }
    lines.push(scrubUrls(line));
  }
  let out = lines.join('\n');
  /* JSON parse attempt: catches values the line pass cannot see
     (next-line values at same indent, escaped keys). Scrub the exact
     secret values (raw + JSON-escaped spelling) from the output. */
  if (/\.jsonc?(\.(bak|old|orig|save|backup)(\.\d+)?)?$/i.test(path)) {
    try {
      const secrets: string[] = [];
      collectJsonSecretValues(JSON.parse(text) as unknown, secrets);
      for (const secret of new Set(secrets)) {
        const escaped = JSON.stringify(secret).slice(1, -1);
        for (const needle of new Set([secret, escaped])) {
          if (needle && out.includes(needle)) {
            out = out.split(needle).join('');
            redactions += 1;
          }
        }
      }
    } catch { /* JSONC / invalid: line pass already ran */ }
  }
  return { text: out, redactions };
}

export function isRedactableSnapConfig(path: string, size: number): boolean {
  return size <= REDACT_MAX_BYTES && isRedactableSnapPath(path);
}

const EXECUTABLE_RE = /\.(sh|bash|zsh|exe|dll|so|dylib|bat|cmd|ps1|com|msi|appimage)$/i;

/** Payload binaries are never trusted: jars come back only via the
 *  Modrinth manifest, executables/scripts are refused outright.
 *  session.lock is a live-process lock, not world data: a real
 *  Paper 26.3 export carried world/session.lock into the snapshot
 *  (world-import already drops it); never let it ride or return. */
export function isSessionLockPath(path: string): boolean {
  return path.split('/').some((segment) => segment.toLowerCase() === 'session.lock');
}

export function isForbiddenPayloadPath(path: string): boolean {
  const base = path.split('/').pop() ?? '';
  /* Segment, not just basename: a crafted session.lock/ directory
     (world-import drops the whole subtree, bughunt20) would otherwise
     restore as a directory where Paper expects its lock file. */
  return /\.jar$/i.test(base) || EXECUTABLE_RE.test(base)
    || isSessionLockPath(path);
}

/** Allocation ports belong to the target service, not the snapshot:
 *  SERVER_PORT/QUERY_PORT/PORT from the old allocation would move the
 *  listen port away from the new service's published container port
 *  on reprovision. Export never emits them; import drops them from
 *  older snaps instead of refusing the whole file. */
export function isSnapAllocationVariable(key: string): boolean {
  return key === 'PORT' || key.endsWith('_PORT');
}

/** F8: trust-bearing files in a snapshot. ops/whitelist/banned/
 *  permissions decide who has power on the target server, and plugin/
 *  mod configs can point at external databases/webhooks or grant
 *  roles — importing someone else's snapshot imports their trust
 *  decisions. Preview must name them so the importer confirms with
 *  eyes open (they are not blocked: restoring your own server needs
 *  them). Returns sorted warning codes with example paths. */
export interface SnapTrustWarning {
  code: 'ops' | 'whitelist' | 'banned' | 'permissions' | 'plugin-config' | 'mod-config';
  paths: string[];
}

const TRUST_BASENAMES: Record<string, SnapTrustWarning['code']> = {
  'ops.json': 'ops',
  'whitelist.json': 'whitelist',
  'banned-players.json': 'banned',
  'banned-ips.json': 'banned',
  'permissions.json': 'permissions',
  'permissions.yml': 'permissions',
};
const PLUGIN_CONFIG_PATH_RE = /^plugins\/[^/]+\/.+\.(ya?ml|json|toml|cfg|conf|properties)$/i;
const MOD_CONFIG_PATH_RE = /^config\/.+\.(ya?ml|json|toml|cfg|conf)$/i;

export function snapTrustWarnings(
  files: Array<{ path: string; type: 'file' | 'dir' }>,
): SnapTrustWarning[] {
  const byCode = new Map<SnapTrustWarning['code'], string[]>();
  const add = (code: SnapTrustWarning['code'], path: string) => {
    const list = byCode.get(code) ?? [];
    if (list.length < 8) list.push(path);
    byCode.set(code, list);
  };
  for (const file of files) {
    if (file.type !== 'file') continue;
    const base = (file.path.split('/').pop() ?? '').toLowerCase();
    const trustCode = TRUST_BASENAMES[base];
    if (trustCode) { add(trustCode, file.path); continue; }
    if (PLUGIN_CONFIG_PATH_RE.test(file.path)) add('plugin-config', file.path);
    else if (MOD_CONFIG_PATH_RE.test(file.path)) add('mod-config', file.path);
  }
  return [...byCode.entries()]
    .map(([code, paths]) => ({ code, paths }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

export function isAddonJarPath(path: string): boolean {
  return /^(plugins|mods)\/[^/]+\.jar$/i.test(path);
}

/** Spark profiler scratch data (plugins/spark/tmp/…, config/spark/tmp/…,
 *  spark/*.tmp): live-process temp files, not server data. A real Paper
 *  export carried them along (Sato review caveat); they must neither
 *  ride in a new snapshot nor come back from an older one. Dropping is
 *  silent-safe, so import filters them instead of refusing the file. */
export function isSparkTmpPath(path: string): boolean {
  const segments = path.toLowerCase().split('/');
  for (let i = 0; i + 1 < segments.length; i++) {
    if (segments[i] === 'spark' && segments[i + 1] === 'tmp') return true;
  }
  const base = segments[segments.length - 1] ?? '';
  return base.endsWith('.tmp') && segments.includes('spark');
}

/* Allocation keys in server.properties belong to the service that
   wrote the file, not to the snapshot: server-port from the old
   allocation would move the listen port away from the target
   service's published container port after import (the agent only
   re-applies egg configFiles at container create, not at start, so
   nothing would correct it). Same class as the *_PORT variables
   hunt37 stopped travelling. query/rcon ports and the bind IP are
   stripped for the same reason; egg configFiles re-derive them on
   the next recreate. */
const SNAP_ALLOCATION_PROPERTY_KEYS = new Set([
  'server-ip', 'query.port', 'rcon.port',
]);

/**
 * Normalize server.properties allocation keys for portability.
 * Export passes targetPort=null: every allocation key is stripped so
 * the file carries no allocation at all. Import passes the target
 * service's primary container port: server-port is set to it
 * (replaced or appended), the rest are stripped. Other lines —
 * motd, level-name, gameplay settings — pass through untouched.
 * Non-server.properties paths return the text unchanged.
 */
export function normalizeSnapServerProperties(
  path: string, text: string, targetPort: number | null,
): string {
  const base = (path.split('/').pop() ?? '').toLowerCase();
  if (base !== 'server.properties') return text;
  const validPort = targetPort !== null && Number.isInteger(targetPort)
    && targetPort >= 1 && targetPort <= 65535 ? targetPort : null;
  let sawServerPort = false;
  const kept: string[] = [];
  /* Security round5: logical-line parsing. A continuation-split key
     (`server-\` + `port=9999`) survived the old per-line scan and,
     as Java's last duplicate, overrode the target allocation. */
  for (const line of parseJavaProperties(text)) {
    const key = line.key?.toLowerCase();
    if (key === 'server-port') {
      if (validPort !== null && !sawServerPort) {
        kept.push(`server-port=${validPort}`);
        sawServerPort = true;
      }
      continue;
    }
    if (key && SNAP_ALLOCATION_PROPERTY_KEYS.has(key)) continue;
    kept.push(line.raw);
  }
  if (validPort !== null && !sawServerPort) {
    if (kept.length && kept[kept.length - 1] !== '') kept.push('');
    kept.push(`server-port=${validPort}`, '');
  }
  return kept.join('\n');
}

/* ------------------------------------------------------------------ */
/* Manifest                                                            */
/* ------------------------------------------------------------------ */

export interface SnapFileEntry {
  path: string;
  type: 'file' | 'dir';
  size: number;
  sha256: string | null;
  mode: number;
}

export interface SnapArtifact {
  source: 'modrinth';
  kind: 'plugin' | 'mod' | 'datapack' | 'resourcepack';
  projectId: string;
  projectSlug: string;
  projectName: string;
  versionId: string;
  versionName: string;
  fileName: string;
  targetDir: string;
  sha256: string;
  sha512: string | null;
  sizeBytes: number;
}

export interface SnapModpack {
  source: 'modrinth';
  projectId: string;
  projectSlug: string;
  projectName: string;
  versionId: string;
  versionName: string;
}

export interface SnapManifest {
  format: 'micasnap';
  version: 1;
  createdAt: string;
  egg: { id: string; category: string | null };
  game: { version: string; loader: string } | null;
  variables: Record<string, string>;
  paths: string[];
  includedPaths: string[];
  worldIncluded: boolean;
  files: SnapFileEntry[];
  artifacts: SnapArtifact[];
  modpack: SnapModpack | null;
  excluded: { secretFiles: number; redactedFiles: number; unmanagedJars: string[] };
  payload: {
    codec: 'tar+gzip';
    sizeBytes: number;
    sha256: string;
    entries: number;
    totalBytes: number;
  };
  service: { panelType: string; productName: string };
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const SHA512_RE = /^[0-9a-f]{128}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function str(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

function nonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value : null;
}

/** Strict manifest schema validation; unknown fields are dropped. */
export function validateSnapManifest(raw: unknown, caps: SnapCaps): SnapManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('Manifest trong file .micasnap không hợp lệ.');
  }
  const m = raw as Record<string, unknown>;
  if (m.format !== 'micasnap' || m.version !== SNAP_FORMAT_VERSION) {
    throw invalid('File .micasnap có phiên bản định dạng chưa được hỗ trợ.');
  }
  const createdAt = str(m.createdAt, 40);
  if (!createdAt || Number.isNaN(Date.parse(createdAt))) {
    throw invalid('Manifest thiếu thời gian tạo hợp lệ.');
  }
  const eggRaw = (m.egg ?? {}) as Record<string, unknown>;
  const eggId = str(eggRaw.id, 80);
  if (!eggId || !/^[a-z0-9][a-z0-9-]*$/i.test(eggId)) {
    throw invalid('Manifest thiếu egg hợp lệ.');
  }
  const category = eggRaw.category === null ? null : str(eggRaw.category, 40);
  let game: SnapManifest['game'] = null;
  if (m.game !== null && m.game !== undefined) {
    const g = m.game as Record<string, unknown>;
    const version = str(g.version, 20);
    const loader = str(g.loader, 20);
    if (!version || !loader || !/^[0-9][0-9A-Za-z._-]{0,19}$/.test(version)
      || !/^[a-z]+$/.test(loader)) {
      throw invalid('Manifest có thông tin phiên bản game không hợp lệ.');
    }
    game = { version, loader };
  }
  const variables: Record<string, string> = {};
  if (m.variables !== undefined) {
    if (!m.variables || typeof m.variables !== 'object' || Array.isArray(m.variables)) {
      throw invalid('Manifest có biến cấu hình không hợp lệ.');
    }
    const entries = Object.entries(m.variables as Record<string, unknown>);
    if (entries.length > 64) throw invalid('Manifest có quá nhiều biến cấu hình.');
    for (const [key, value] of entries) {
      /* Shell metacharacters and a leading dash (argument injection
         into JVM/game flags when the variable is substituted into the
         startup command) are refused outright, not silently dropped
         at apply time. Export never emits either. */
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || typeof value !== 'string'
        || value.length > 512 || /[\0-\x1f\x7f]/.test(value)
        || /[;&|`$<>\n\r\\'"]/.test(value) || /^\s*--?[A-Za-z]/.test(value)
        // F5: ?Key=Value / +command / leading-dash injection via
        // MAP/SERVER_NAME-class variables (charset allowlist).
        || validateStartupVariableValue(key, value) !== null) {
        throw invalid('Manifest có biến cấu hình không hợp lệ.');
      }
      if (!isSnapAllocationVariable(key)) variables[key] = value;
    }
  }
  const pathList = (value: unknown, label: string): string[] => {
    if (!Array.isArray(value) || value.length > 64) {
      throw invalid(`Manifest có danh sách ${label} không hợp lệ.`);
    }
    const out: string[] = [];
    for (const entry of value) {
      const canonical = canonicalSnapPath(entry);
      if (!canonical) throw invalid(`Manifest có đường dẫn ${label} không hợp lệ.`);
      if (!out.includes(canonical)) out.push(canonical);
    }
    return out;
  };
  const paths = pathList(m.paths, 'đường dẫn');
  if (!paths.length) throw invalid('Manifest không khai báo đường dẫn nào.');
  const includedPaths = pathList(m.includedPaths ?? [], 'đường dẫn đã gồm');

  if (!Array.isArray(m.files) || m.files.length > caps.maxEntries) {
    throw new SnapError('too-large', 'File .micasnap có quá nhiều tệp.', 413);
  }
  const files: SnapFileEntry[] = [];
  const seen = new Map<string, 'file' | 'dir'>();
  const seenFold = new Map<string, string>();
  /* Folded proper ancestors of every entry seen so far: a file entry
     arriving AFTER entries under it (world/a/b, then world/a as a
     file) is the same file/dir conflict as the forward order, but the
     ancestor-is-file check below only sees entries already declared.
     Order in a hand-built manifest must not matter. */
  const ancestorsFold = new Set<string>();
  let totalBytes = 0;
  for (const entry of m.files as unknown[]) {
    const e = (entry ?? {}) as Record<string, unknown>;
    const path = canonicalSnapPath(e.path);
    const type = e.type === 'dir' ? 'dir' : e.type === 'file' ? 'file' : null;
    const size = nonNegInt(e.size);
    const mode = nonNegInt(e.mode);
    if (!path || !type || size === null || mode === null || mode > 0o777) {
      throw invalid('Manifest có mục tệp không hợp lệ.');
    }
    if (path.split('/').length > caps.maxDepth) {
      throw new SnapError('too-large', 'File .micasnap có đường dẫn quá sâu.', 413);
    }
    if (seen.has(path)) throw invalid('Manifest có đường dẫn trùng lặp.');
    const fold = snapPathFold(path);
    if (seenFold.has(fold)) {
      throw invalid('Manifest có đường dẫn xung đột hoa/thường hoặc chuẩn hóa Unicode.');
    }
    seenFold.set(fold, path);
    const segments = path.split('/');
    for (let i = 1; i < segments.length; i++) {
      const ancestor = segments.slice(0, i).join('/');
      const foldAncestor = seenFold.get(snapPathFold(ancestor));
      if (seen.get(ancestor) === 'file'
        || (foldAncestor !== undefined && seen.get(foldAncestor) === 'file')) {
        throw invalid('Manifest có đường dẫn nằm dưới một tệp.');
      }
    }
    if (type === 'file' && ancestorsFold.has(fold)) {
      throw invalid('Manifest có tệp chứa đường dẫn khác nằm dưới nó.');
    }
    seen.set(path, type);
    for (let i = 1; i < segments.length; i++) {
      ancestorsFold.add(snapPathFold(segments.slice(0, i).join('/')));
    }
    /* Payload files are never executable (export strips the bits);
       an exec bit in a hand-built manifest is refused. */
    if (type === 'file' && (mode & 0o111) !== 0) {
      throw invalid('Manifest có tệp mang quyền thực thi, đã từ chối.');
    }
    if (type === 'dir' && size !== 0) throw invalid('Manifest có thư mục khai báo kích thước.');
    const sha256 = type === 'file' ? str(e.sha256, 64) : null;
    if (type === 'file' && (!sha256 || !SHA256_RE.test(sha256))) {
      throw invalid('Manifest thiếu checksum của một tệp.');
    }
    if (isSecretSnapPath(path)) {
      throw invalid('File .micasnap chứa tệp bí mật, đã từ chối để bảo vệ server.');
    }
    if ((type === 'file' || isSessionLockPath(path))
      && isForbiddenPayloadPath(path)) {
      throw invalid('File .micasnap chứa jar/chương trình chạy được; plugin/mod chỉ được cài lại từ Modrinth.');
    }
    totalBytes += size;
    if (totalBytes > caps.maxTotalBytes) {
      throw new SnapError('too-large', 'File .micasnap vượt quá dung lượng cho phép.', 413);
    }
    files.push({ path, type, size, sha256, mode });
  }

  if (!Array.isArray(m.artifacts) || m.artifacts.length > 200) {
    throw invalid('Manifest có danh sách plugin/mod không hợp lệ.');
  }
  const artifacts: SnapArtifact[] = [];
  const seenArtifacts = new Set<string>();
  const seenArtifactPaths = new Set<string>();
  let artifactBytes = 0;
  for (const entry of m.artifacts as unknown[]) {
    const a = (entry ?? {}) as Record<string, unknown>;
    const kind = ['plugin', 'mod', 'datapack', 'resourcepack'].includes(String(a.kind))
      ? a.kind as SnapArtifact['kind'] : null;
    const projectId = str(a.projectId, 64);
    const versionId = str(a.versionId, 64);
    const fileName = str(a.fileName, 255);
    const targetDir = canonicalSnapPath(a.targetDir);
    const sha256 = str(a.sha256, 64);
    const sha512 = a.sha512 === null || a.sha512 === undefined ? null : str(a.sha512, 128);
    const sizeBytes = nonNegInt(a.sizeBytes);
    /* The installer re-resolves target dir + file name from Modrinth,
       but a self-contradictory manifest (duplicate project, target
       outside the kind's folder, non-jar plugin name, size outside
       the installer's per-artifact cap) is refused here so import
       never installs a set different from the one declared. */
    const targetOk = kind !== null && targetDir !== null && (
      kind === 'plugin' ? targetDir === 'plugins'
        : kind === 'mod' ? targetDir === 'mods'
          : kind === 'resourcepack' ? targetDir === 'resourcepacks'
            : /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/datapacks$/.test(targetDir));
    const fileOk = kind !== null && fileName !== null
      && canonicalSnapPath(fileName) === fileName
      && !isSecretSnapPath(fileName)
      && (kind === 'plugin' || kind === 'mod'
        ? /\.jar$/i.test(fileName) : /\.zip$/i.test(fileName));
    if (a.source !== 'modrinth' || !kind || !projectId || !ID_RE.test(projectId)
      || !versionId || !ID_RE.test(versionId) || !fileName || !fileOk
      || !targetDir || !targetOk || !sha256 || !SHA256_RE.test(sha256)
      || (sha512 !== null && !SHA512_RE.test(sha512)) || sizeBytes === null
      || sizeBytes === 0 || sizeBytes > 64 * 1024 * 1024) {
      throw invalid('Manifest có plugin/mod không hợp lệ.');
    }
    const artifactKey = `${kind}:${projectId.toLowerCase()}`;
    const artifactPath = snapPathFold(`${targetDir}/${fileName}`);
    if (seenArtifacts.has(artifactKey) || seenArtifactPaths.has(artifactPath)) {
      throw invalid('Manifest có plugin/mod trùng lặp hoặc xung đột đường dẫn.');
    }
    seenArtifacts.add(artifactKey);
    seenArtifactPaths.add(artifactPath);
    artifactBytes += sizeBytes;
    if (artifactBytes > caps.maxTotalBytes) {
      throw new SnapError('too-large',
        'Tổng dung lượng plugin/mod trong bản chụp vượt quá giới hạn.', 413);
    }
    artifacts.push({
      source: 'modrinth', kind, projectId, versionId, fileName, targetDir,
      sha256, sha512, sizeBytes,
      projectSlug: str(a.projectSlug, 120) ?? '',
      projectName: str(a.projectName, 160) ?? '',
      versionName: str(a.versionName, 160) ?? '',
    });
  }

  let modpack: SnapModpack | null = null;
  if (m.modpack !== null && m.modpack !== undefined) {
    const p = m.modpack as Record<string, unknown>;
    const projectId = str(p.projectId, 64);
    const versionId = str(p.versionId, 64);
    if (p.source !== 'modrinth' || !projectId || !ID_RE.test(projectId)
      || !versionId || !ID_RE.test(versionId)) {
      throw invalid('Manifest có modpack không hợp lệ.');
    }
    modpack = {
      source: 'modrinth', projectId, versionId,
      projectSlug: str(p.projectSlug, 120) ?? '',
      projectName: str(p.projectName, 160) ?? '',
      versionName: str(p.versionName, 160) ?? '',
    };
  }

  const excludedRaw = (m.excluded ?? {}) as Record<string, unknown>;
  const secretFiles = nonNegInt(excludedRaw.secretFiles) ?? 0;
  const redactedFiles = nonNegInt(excludedRaw.redactedFiles) ?? 0;
  const unmanagedJars = Array.isArray(excludedRaw.unmanagedJars)
    ? excludedRaw.unmanagedJars
      .filter((v): v is string => typeof v === 'string' && v.length <= 255
        && !v.includes('/') && !v.includes('\\'))
      .slice(0, 200)
    : [];

  const payloadRaw = (m.payload ?? {}) as Record<string, unknown>;
  const payloadSize = nonNegInt(payloadRaw.sizeBytes);
  const payloadSha = str(payloadRaw.sha256, 64);
  const payloadEntries = nonNegInt(payloadRaw.entries);
  const payloadTotal = nonNegInt(payloadRaw.totalBytes);
  if (payloadRaw.codec !== 'tar+gzip' || payloadSize === null
    || !payloadSha || !SHA256_RE.test(payloadSha)
    || payloadEntries === null || payloadTotal === null) {
    throw invalid('Manifest thiếu thông tin payload hợp lệ.');
  }
  if (payloadEntries !== files.length || payloadTotal !== totalBytes) {
    throw new SnapError('checksum',
      'Manifest không khớp với danh sách tệp, file có thể đã bị sửa.', 400);
  }

  const serviceRaw = (m.service ?? {}) as Record<string, unknown>;
  return {
    format: 'micasnap',
    version: 1,
    createdAt,
    egg: { id: eggId, category },
    game,
    variables,
    paths,
    includedPaths,
    worldIncluded: m.worldIncluded === true,
    files,
    artifacts,
    modpack,
    excluded: { secretFiles, redactedFiles, unmanagedJars },
    payload: {
      codec: 'tar+gzip', sizeBytes: payloadSize, sha256: payloadSha,
      entries: payloadEntries, totalBytes: payloadTotal,
    },
    service: {
      panelType: str(serviceRaw.panelType, 20) ?? '',
      productName: str(serviceRaw.productName, 120) ?? '',
    },
  };
}

/* ------------------------------------------------------------------ */
/* Streaming tar.gz scan / filter                                      */
/* ------------------------------------------------------------------ */

interface TarHead {
  name: string;
  size: number;
  mode: number;
  mtimeMs: number;
  typeflag: string;
}

/** Pull-based byte reader over an async chunk source (gunzip stream).
 *  Every decompressed byte pulled counts against `maxDecompressed`:
 *  headers, padding, dropped entries and extended headers included,
 *  so a gzip bomb is bounded no matter which entry type carries it. */
class ChunkReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private done = false;
  private decompressed = 0;
  constructor(
    private iterator: AsyncIterator<Buffer>,
    private maxDecompressed: number,
  ) {}

  async readExact(length: number): Promise<Buffer | null> {
    while (this.buffered < length && !this.done) {
      const { done, value } = await this.iterator.next();
      if (done) { this.done = true; break; }
      this.decompressed += value.length;
      if (this.decompressed > this.maxDecompressed) {
        throw new SnapError('too-large',
          'Payload .micasnap giải nén vượt quá dung lượng cho phép.', 413);
      }
      this.chunks.push(value);
      this.buffered += value.length;
    }
    if (this.buffered < length) return null;
    const out = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const head = this.chunks[0];
      const take = Math.min(head.length, length - offset);
      head.copy(out, offset, 0, take);
      offset += take;
      this.buffered -= take;
      if (take === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    return out;
  }

  /** Stream `length` bytes to sink (or discard), hashing when asked. */
  async copy(
    length: number,
    sink: ((chunk: Buffer) => Promise<void>) | null,
    hash: ReturnType<typeof createHash> | null,
  ): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      const chunk = await this.readExact(Math.min(256 * 1024, remaining));
      if (!chunk) throw invalid('Payload trong file .micasnap bị cắt ngắn.');
      hash?.update(chunk);
      if (sink) await sink(chunk);
      remaining -= chunk.length;
    }
    const pad = (512 - (length % 512)) % 512;
    if (pad && !(await this.readExact(pad))) {
      throw invalid('Payload trong file .micasnap bị cắt ngắn.');
    }
  }
}

function parseTarNumber(buf: Buffer, offset: number, length: number): number {
  if (buf[offset] & 0x80) {
    let value = 0n;
    for (let i = offset; i < offset + length; i++) {
      value = (value << 8n) | BigInt(i === offset ? buf[i] & 0x7f : buf[i]);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new SnapError('too-large', 'Một tệp trong .micasnap quá lớn.', 413);
    }
    return Number(value);
  }
  const text = buf.toString('ascii', offset, offset + length)
    .replace(/\0.*$/, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw invalid('Payload tar trong .micasnap bị hỏng.');
  return Number.parseInt(text, 8);
}

/** Header/padding allowance on top of file-data bytes: two 512-byte
 *  blocks per entry (header + padding, pax header included). */
function headerAllowance(caps: SnapCaps): number {
  return (caps.maxEntries * 2 + 64) * 1024 + 1024 * 1024;
}

/* Round8 pax differential: only metadata records that cannot change
   entry semantics are honored. size/linkpath/GNU.sparse/hdrcharset/
   xattr records would make another extractor (GNU tar, the agent)
   see a different archive than this scanner validated, so the whole
   archive is refused rather than partially interpreted. */
const PAX_ALLOWED_KEYS = new Set(['path', 'mtime', 'atime', 'ctime', 'comment']);

function parsePaxRecords(data: Buffer, global: boolean): string | null {
  let offset = 0;
  let path: string | null = null;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1 || space === offset) throw invalid('Payload tar có pax header hỏng.');
    const lengthText = data.toString('ascii', offset, space);
    if (!/^[0-9]+$/.test(lengthText)) throw invalid('Payload tar có pax header hỏng.');
    const length = Number(lengthText);
    if (length < space - offset + 2 || offset + length > data.length
      || data[offset + length - 1] !== 0x0a) {
      throw invalid('Payload tar có pax header hỏng.');
    }
    const record = data.toString('utf8', space + 1, offset + length - 1);
    const eq = record.indexOf('=');
    if (eq <= 0) throw invalid('Payload tar có pax header hỏng.');
    const key = record.slice(0, eq);
    if (!PAX_ALLOWED_KEYS.has(key)) {
      throw invalid('Payload tar chứa pax record không được hỗ trợ.');
    }
    if (key === 'path') {
      if (global) throw invalid('Payload tar chứa pax record không được hỗ trợ.');
      path = record.slice(eq + 1);
    }
    offset += length;
  }
  return path;
}

/* ------------------------------------------------------------------ */
/* Nested datapack/resourcepack zip validation (round8)                */
/*                                                                     */
/* A datapack/resourcepack .zip is itself an archive the game        */
/* inflates at load. The outer archive checks only see the small     */
/* compressed pack file, so a 300 MiB-of-zeros inner entry sails     */
/* through world import / snap scan / modpack install and detonates  */
/* as memory/CPU pressure on the game server. Validate the inner     */
/* central directory (declared sizes, ratio, traversal, symlinks)    */
/* before the pack is accepted anywhere.                             */
/* ------------------------------------------------------------------ */

export function isNestedPackPath(path: string): boolean {
  return /(^|\/)(datapacks|resourcepacks)\/[^/]+\.zip$/i.test(path);
}

const NESTED_ZIP_MAX_ENTRIES = 100_000;
const NESTED_ZIP_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

/**
 * Validate a nested pack zip from its bytes. `bytes` may be only the
 * tail of the file (streaming scanners retain a bounded tail) when
 * `totalSize` gives the full length; the central directory must lie
 * inside the retained tail. Returns an error description, or null.
 */
export function validateNestedZipBytes(
  bytes: Uint8Array,
  totalSize = bytes.length,
): string | null {
  const tailOffset = totalSize - bytes.length;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  // End of central directory: last record, optional comment.
  let eocd = -1;
  const scanFloor = Math.max(0, bytes.length - 22 - 0xffff);
  for (let at = bytes.length - 22; at >= scanFloor; at--) {
    if (u32(at) === 0x06054b50 && at + 22 + u16(at + 20) === bytes.length) {
      eocd = at;
      break;
    }
  }
  if (eocd === -1) {
    /* No well-formed EOCD. A file with no EOCD signature at all is
       not a zip the game can inflate (corrupt/placeholder pack) and
       passes through untouched; but an EOCD with trailing junk is
       still opened by Java's lenient reader, so validate from the
       last signature instead of waving it through. */
    for (let at = bytes.length - 22; at >= scanFloor; at--) {
      if (u32(at) === 0x06054b50) { eocd = at; break; }
    }
    if (eocd === -1) return null;
  }
  let entries = u16(eocd + 10) as number;
  let cdSize = u32(eocd + 12) as number;
  let cdOffset = u32(eocd + 16) as number;
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    // Zip64: locator sits right before the EOCD.
    const locator = eocd - 20;
    if (locator < 0 || u32(locator) !== 0x07064b50) return 'zip64 hỏng';
    const recordAt = Number(view.getBigUint64(locator + 8, true)) - tailOffset;
    if (recordAt < 0 || recordAt + 56 > bytes.length
      || u32(recordAt) !== 0x06064b50) {
      return 'zip64 quá lớn để kiểm chứng';
    }
    entries = Number(view.getBigUint64(recordAt + 32, true));
    cdSize = Number(view.getBigUint64(recordAt + 40, true));
    cdOffset = Number(view.getBigUint64(recordAt + 48, true));
  }
  if (!Number.isSafeInteger(entries) || entries > NESTED_ZIP_MAX_ENTRIES) {
    return 'quá nhiều mục bên trong';
  }
  if (cdOffset < tailOffset || cdOffset + cdSize > tailOffset + eocd) {
    return 'mục lục zip quá lớn để kiểm chứng';
  }
  let cursor = cdOffset - tailOffset;
  const cdEnd = cursor + cdSize;
  const seen = new Set<string>();
  let totalUncompressed = 0;
  let totalCompressed = 0;
  for (let index = 0; index < entries; index++) {
    if (cursor + 46 > cdEnd || u32(cursor) !== 0x02014b50) {
      return 'mục lục zip hỏng';
    }
    const flags = u16(cursor + 8);
    const method = u16(cursor + 10);
    let compressed = u32(cursor + 20) as number;
    let uncompressed = u32(cursor + 24) as number;
    const nameLength = u16(cursor + 28);
    const extraLength = u16(cursor + 30);
    const commentLength = u16(cursor + 32);
    const externalAttrs = u32(cursor + 38);
    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLength;
    const recordEnd = extraStart + extraLength + commentLength;
    if (recordEnd > cdEnd) return 'mục lục zip hỏng';
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) {
      // Zip64 extra field: uncompressed then compressed, in that order.
      let extraAt = extraStart;
      let found = false;
      while (extraAt + 4 <= extraStart + extraLength) {
        const tag = u16(extraAt);
        const size = u16(extraAt + 2);
        if (tag === 0x0001) {
          let valueAt = extraAt + 4;
          if (uncompressed === 0xffffffff) {
            uncompressed = Number(view.getBigUint64(valueAt, true));
            valueAt += 8;
          }
          if (compressed === 0xffffffff) {
            compressed = Number(view.getBigUint64(valueAt, true));
          }
          found = true;
          break;
        }
        extraAt += 4 + size;
      }
      if (!found) return 'zip64 hỏng';
    }
    const nameBytes = bytes.subarray(nameStart, nameStart + nameLength);
    const name = (flags & 0x800)
      ? new TextDecoder('utf-8').decode(nameBytes)
      : new TextDecoder('latin1').decode(nameBytes);
    if (!name || /[\u0000-\u001f\u007f\\]/.test(name)
      || name.startsWith('/') || /^[a-zA-Z]:/.test(name)
      || name.split('/').some((segment) => segment === '..')) {
      return `đường dẫn không an toàn bên trong: ${name.slice(0, 80)}`;
    }
    const unixType = (externalAttrs >>> 16) & 0o170000;
    if (unixType !== 0 && unixType !== 0o100000 && unixType !== 0o040000) {
      return `mục đặc biệt/liên kết bên trong: ${name.slice(0, 80)}`;
    }
    if (flags & 0x1) return 'mục bên trong bị mã hoá';
    if (method !== 0 && method !== 8) return 'cách nén bên trong không được hỗ trợ';
    const fold = name.normalize('NFC').toLowerCase();
    if (seen.has(fold)) return `mục trùng tên bên trong: ${name.slice(0, 80)}`;
    seen.add(fold);
    totalUncompressed += uncompressed;
    totalCompressed += compressed;
    if (uncompressed > 16 * 1024 * 1024 && compressed > 0
      && uncompressed / compressed > 1000) {
      return 'dấu hiệu zip bomb bên trong (một mục nén bất thường)';
    }
    cursor = recordEnd;
  }
  if (cursor !== cdEnd) return 'mục lục zip hỏng';
  if (totalUncompressed > NESTED_ZIP_MAX_TOTAL_BYTES) {
    return 'dữ liệu bên trong giải nén quá lớn';
  }
  if (totalUncompressed > 64 * 1024 * 1024 && totalCompressed > 0
    && totalUncompressed / totalCompressed > 100) {
    return 'dấu hiệu zip bomb bên trong (tỉ lệ nén bất thường)';
  }
  return null;
}

/** Bounded tail retention for streaming nested-pack validation: the
 *  central directory lives at the end of the zip, so 20 MiB of tail
 *  covers any pack whose directory is itself sane. */
class TailBuffer {
  private chunks: Buffer[] = [];
  private length = 0;
  constructor(private cap = 20 * 1024 * 1024) {}
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.length += chunk.length;
    while (this.length > this.cap && this.chunks.length > 1) {
      this.length -= this.chunks[0].length;
      this.chunks.shift();
    }
    if (this.length > this.cap) {
      this.chunks[0] = this.chunks[0].subarray(this.length - this.cap);
      this.length = this.cap;
    }
  }
  bytes(): Buffer {
    return this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
  }
}

function assertNestedPackSafe(path: string, tail: TailBuffer, size: number): void {
  const problem = validateNestedZipBytes(tail.bytes(), size);
  if (problem) {
    throw invalid(
      `Datapack/resourcepack ${path.slice(0, 80)} không an toàn: ${problem}.`);
  }
}

async function* tarEntries(
  reader: ChunkReader,
  caps: SnapCaps,
): AsyncGenerator<{ head: TarHead; copyData: ChunkReader['copy'] }> {
  let pendingName: string | null = null;
  let headers = 0;
  for (;;) {
    const header = await reader.readExact(512);
    if (!header) return;
    if (header.every((byte) => byte === 0)) return;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i];
    if (sum !== parseTarNumber(header, 148, 8)) {
      throw invalid('Payload tar trong .micasnap bị hỏng (checksum header).');
    }
    const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
    const size = parseTarNumber(header, 124, 12);
    const mode = parseTarNumber(header, 100, 8) & 0o777;
    const mtimeMs = parseTarNumber(header, 136, 12) * 1000;
    const typeflag = String.fromCharCode(header[156] || 0x30);
    if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L') {
      /* Extended headers count toward the entry cap: an archive of
         nothing but pax/global headers is still bounded. Their bytes
         also count toward the reader's decompressed cap. */
      headers += 1;
      if (headers > caps.maxEntries) {
        throw new SnapError('too-large', 'File .micasnap có quá nhiều mục tar.', 413);
      }
      if (size > 1024 * 1024) throw invalid('Payload tar có header mở rộng quá lớn.');
      const parts: Buffer[] = [];
      await reader.copy(size, async (chunk) => { parts.push(chunk); }, null);
      const data = Buffer.concat(parts);
      if (typeflag === 'L') {
        pendingName = data.toString('utf8').replace(/\0.*$/, '');
      } else {
        const paxPath = parsePaxRecords(data, typeflag === 'g');
        if (paxPath !== null) pendingName = paxPath;
      }
      continue;
    }
    const fullName = pendingName ?? (prefix ? `${prefix}/${name}` : name);
    pendingName = null;
    yield {
      head: { name: fullName, size, mode, mtimeMs, typeflag },
      copyData: reader.copy.bind(reader),
    };
  }
}

function gunzipReader(
  filePath: string, maxDecompressed: number, start = 0, end?: number,
): ChunkReader {
  const input = createReadStream(filePath, { start, ...(end !== undefined ? { end } : {}) });
  const gunzip = createGunzip();
  input.on('error', (error) => gunzip.destroy(error));
  input.pipe(gunzip);
  const iterator = (async function* () {
    try {
      for await (const chunk of gunzip) yield chunk as Buffer;
    } catch (error) {
      if (error instanceof SnapError) throw error;
      throw invalid('Payload trong file .micasnap không giải nén được.');
    }
  })();
  return new ChunkReader(iterator, maxDecompressed);
}

/* --- minimal ustar writer (pax path for long names), same shape as
       the agent backup writer so the agent restore accepts it. --- */

function tarOctal(buf: Buffer, offset: number, length: number, value: number) {
  const text = Math.max(0, Math.trunc(value)).toString(8).padStart(length - 1, '0');
  buf.write(text.slice(-(length - 1)), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

export function tarEntryHeader(name: string, size: number, mode: number, mtimeMs: number, typeflag: string): Buffer {
  const buf = Buffer.alloc(512);
  buf.write(name.slice(0, 100), 0, 100, 'utf8');
  tarOctal(buf, 100, 8, mode || 0o644);
  tarOctal(buf, 108, 8, 0);
  tarOctal(buf, 116, 8, 0);
  if (size < 0o77777777777) {
    tarOctal(buf, 124, 12, size);
  } else {
    buf.fill(0, 124, 136);
    buf[124] = 0x80;
    let remaining = BigInt(size);
    for (let i = 135; i > 124 && remaining > 0n; i--) {
      buf[i] = Number(remaining & 0xffn);
      remaining >>= 8n;
    }
  }
  tarOctal(buf, 136, 12, Math.floor(mtimeMs / 1000));
  buf.fill(0x20, 148, 156);
  buf.write(typeflag, 156, 1, 'ascii');
  buf.write('ustar\0', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;
  return buf;
}

export function paxPathHeaderChunks(name: string): Buffer[] {
  const record = ` path=${name}\n`;
  // Pax record length counts BYTES; a multibyte (e.g. Vietnamese)
  // path measured in UTF-16 code units declares a short record and
  // strict tar readers truncate/misparse the name.
  const recordBytes = Buffer.byteLength(record, 'utf8');
  let length = recordBytes + String(recordBytes).length;
  while (String(length).length + recordBytes !== length) {
    length = String(length).length + recordBytes;
  }
  const data = Buffer.from(`${length}${record}`, 'utf8');
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return [tarEntryHeader('pax-header', data.length, 0o644, 0, 'x'), padded];
}

export interface ScannedEntry extends SnapFileEntry {
  mtimeMs: number;
}

function checkEntryShape(
  head: TarHead,
  caps: SnapCaps,
  seen: Map<string, 'file' | 'dir'>,
  seenFold: Map<string, string>,
  /* Folded proper ancestors of every entry seen so far (shared across
     the scan/filter, like `seen`): rejects a file entry that arrives
     after entries under it, not only entries under an earlier file. */
  ancestorsFold: Set<string>,
  allowDuplicate = false,
): { path: string; type: 'file' | 'dir'; duplicate: boolean } {
  if (head.typeflag !== '0' && head.typeflag !== '\0' && head.typeflag !== '5') {
    throw invalid('File .micasnap chứa loại mục không được phép (link/thiết bị).');
  }
  const path = canonicalSnapPath(head.name);
  if (!path) {
    throw invalid('File .micasnap chứa đường dẫn không an toàn, đã từ chối.');
  }
  if (path.split('/').length > caps.maxDepth) {
    throw new SnapError('too-large', 'File .micasnap có đường dẫn quá sâu.', 413);
  }
  const type = head.typeflag === '5' ? 'dir' : 'file';
  /* A dir entry declaring data bytes is a size lie (gzip bomb /
     payload corruption); real writers always declare 0. */
  if (type === 'dir' && head.size !== 0) {
    throw invalid('File .micasnap có thư mục khai báo kích thước dữ liệu.');
  }
  const prior = seen.get(path);
  if (prior && prior !== type) {
    throw invalid('File .micasnap có đường dẫn vừa là tệp vừa là thư mục.');
  }
  /* Duplicate payload entries are refused on import: a repeated path
     could mask a manifest file that is missing from the payload.
     Export filtering tolerates agent-archive duplicates (overlapping
     backup paths) and keeps the first occurrence. */
  const duplicate = prior !== undefined;
  if (duplicate && !allowDuplicate) {
    throw invalid('File .micasnap có đường dẫn trùng lặp trong payload.');
  }
  const fold = snapPathFold(path);
  const foldPrior = seenFold.get(fold);
  if (foldPrior !== undefined && foldPrior !== path) {
    throw invalid('File .micasnap có đường dẫn xung đột hoa/thường hoặc chuẩn hóa Unicode.');
  }
  const segments = path.split('/');
  for (let i = 1; i < segments.length; i++) {
    const ancestor = segments.slice(0, i).join('/');
    const foldAncestor = seenFold.get(snapPathFold(ancestor));
    if (seen.get(ancestor) === 'file'
      || (foldAncestor !== undefined && seen.get(foldAncestor) === 'file')) {
      throw invalid('File .micasnap có mục nằm dưới một tệp.');
    }
  }
  if (type === 'file' && ancestorsFold.has(fold)) {
    throw invalid('File .micasnap có tệp chứa mục khác nằm dưới nó.');
  }
  seen.set(path, type);
  seenFold.set(fold, path);
  for (let i = 1; i < segments.length; i++) {
    ancestorsFold.add(snapPathFold(segments.slice(0, i).join('/')));
  }
  return { path, type, duplicate };
}

/**
 * Rewrite a tar.gz keeping only entries `keep` accepts, hashing kept
 * files. Used at export to strip secrets/jars/managed addon binaries
 * from the agent archive, blank known secret keys inside small text
 * configs, and strip executable bits from payload files. Duplicate
 * paths keep the first occurrence. Kept and dropped bytes/entries
 * are both capped, and every decompressed byte counts toward the
 * reader cap, so a crafted agent archive cannot bomb the panel.
 */
export async function filterTarGz(
  inPath: string,
  outPath: string,
  keep: (entry: { path: string; type: 'file' | 'dir'; size: number }) => boolean,
  caps: SnapCaps,
  options: {
    /** Rewrite a buffered text config after secret redaction (export
     *  strips allocation keys, import pins the target port). Applied
     *  to every buffered config; return the text unchanged for paths
     *  that need no rewrite. */
    rewriteConfigText?: (path: string, text: string) => string;
  } = {},
): Promise<{
  entries: ScannedEntry[]; totalBytes: number; dropped: string[];
  redactedFiles: number; rewrittenFiles: number;
}> {
  const reader = gunzipReader(
    inPath, caps.maxTotalBytes * 2 + headerAllowance(caps));
  const gzip = createGzip({ level: 6 });
  const out = createWriteStream(outPath, { flags: 'wx', mode: 0o600 });
  /* Round8: listen for output errors from the start. The old code
     only attached out.on('error') at the very end, so an ENOSPC /
     bad-path failure mid-filter was an unhandled stream error that
     could take the panel down instead of failing the operation. */
  let streamError: Error | null = null;
  let rejectPending: ((error: Error) => void) | null = null;
  const onStreamError = (error: Error) => {
    streamError ??= error;
    rejectPending?.(error);
    rejectPending = null;
  };
  gzip.on('error', onStreamError);
  out.on('error', onStreamError);
  gzip.pipe(out);
  const write = (chunk: Buffer) => new Promise<void>((resolveWrite, rejectWrite) => {
    if (streamError) { rejectWrite(streamError); return; }
    rejectPending = rejectWrite;
    gzip.write(chunk, (error) => {
      rejectPending = null;
      if (error) rejectWrite(error);
      else if (streamError) rejectWrite(streamError);
      else resolveWrite();
    });
  });
  const entries: ScannedEntry[] = [];
  const dropped: string[] = [];
  const seen = new Map<string, 'file' | 'dir'>();
  const seenFold = new Map<string, string>();
  const ancestorsFold = new Set<string>();
  const keptPaths = new Set<string>();
  let totalBytes = 0;
  let droppedBytes = 0;
  let redactedFiles = 0;
  let rewrittenFiles = 0;
  try {
    for await (const { head, copyData } of tarEntries(reader, caps)) {
      const { path, type, duplicate } = checkEntryShape(
        head, caps, seen, seenFold, ancestorsFold, true);
      const size = type === 'dir' ? 0 : head.size;
      if (duplicate || keptPaths.has(path) || !keep({ path, type, size })) {
        dropped.push(path);
        if (dropped.length > caps.maxEntries) {
          throw new SnapError('too-large', 'Server có quá nhiều tệp để xuất .micasnap.', 413);
        }
        droppedBytes += head.size;
        if (droppedBytes > caps.maxTotalBytes) {
          throw new SnapError('too-large',
            'Dữ liệu server giải nén vượt quá dung lượng xuất .micasnap.', 413);
        }
        await copyData(head.size, null, null);
        continue;
      }
      if (entries.length + 1 > caps.maxEntries) {
        throw new SnapError('too-large', 'Server có quá nhiều tệp để xuất .micasnap.', 413);
      }
      keptPaths.add(path);
      const name = path + (type === 'dir' ? '/' : '');
      const mode = type === 'file' ? head.mode & ~0o111 : head.mode;
      const writeHeader = async (entrySize: number) => {
        if (Buffer.byteLength(name) > 100) {
          for (const chunk of paxPathHeaderChunks(name)) await write(chunk);
        }
        await write(tarEntryHeader(
          name, entrySize, mode, head.mtimeMs, type === 'dir' ? '5' : '0'));
      };
      /* server.properties is buffered past the redaction cap (real ones
         are a few KB; 4 MiB is already pathological) so allocation-key
         normalization cannot be dodged by padding the file. */
      const bufferable = type === 'file' && (isRedactableSnapConfig(path, size)
        || ((path.split('/').pop() ?? '').toLowerCase() === 'server.properties'
          && size <= 4 * 1024 * 1024));
      if (bufferable) {
        /* Buffer small text configs so secret values can be blanked
           before they reach the payload; size/hash describe the
           redacted bytes actually written. */
        const parts: Buffer[] = [];
        await copyData(head.size, async (chunk) => { parts.push(chunk); }, null);
        const original = Buffer.concat(parts);
        const originalText = original.toString('utf8');
        const redacted = redactSnapConfigText(path, originalText);
        let text = redacted && redacted.redactions > 0
          ? redacted.text : originalText;
        if (redacted && redacted.redactions > 0) redactedFiles += 1;
        if (options.rewriteConfigText) {
          const rewritten = options.rewriteConfigText(path, text);
          if (rewritten !== text) rewrittenFiles += 1;
          text = rewritten;
        }
        const body = text === originalText
          ? original : Buffer.from(text, 'utf8');
        totalBytes += body.length;
        if (totalBytes > caps.maxTotalBytes) {
          throw new SnapError('too-large', 'Server vượt quá dung lượng xuất .micasnap.', 413);
        }
        await writeHeader(body.length);
        await write(body);
        const pad = (512 - (body.length % 512)) % 512;
        if (pad) await write(Buffer.alloc(pad));
        entries.push({
          path, type, size: body.length, mode, mtimeMs: head.mtimeMs,
          sha256: createHash('sha256').update(body).digest('hex'),
        });
        continue;
      }
      totalBytes += size;
      if (totalBytes > caps.maxTotalBytes) {
        throw new SnapError('too-large', 'Server vượt quá dung lượng xuất .micasnap.', 413);
      }
      await writeHeader(size);
      const hash = type === 'file' ? createHash('sha256') : null;
      const nestedTail = type === 'file' && isNestedPackPath(path)
        ? new TailBuffer() : null;
      await copyData(head.size, async (chunk) => {
        nestedTail?.push(chunk);
        await write(chunk);
      }, hash);
      if (nestedTail) assertNestedPackSafe(path, nestedTail, size);
      const pad = (512 - (size % 512)) % 512;
      if (pad) await write(Buffer.alloc(pad));
      entries.push({
        path, type, size, mode, mtimeMs: head.mtimeMs,
        sha256: hash ? hash.digest('hex') : null,
      });
    }
    await write(Buffer.alloc(1024));
    if (streamError) throw streamError;
    gzip.end();
    await new Promise<void>((resolveEnd, rejectEnd) => {
      if (streamError) { rejectEnd(streamError); return; }
      rejectPending = rejectEnd;
      out.on('finish', () => { rejectPending = null; resolveEnd(); });
    });
  } catch (error) {
    gzip.destroy();
    out.destroy();
    throw error;
  }
  return { entries, totalBytes, dropped, redactedFiles, rewrittenFiles };
}

/** Scan a payload tar.gz (or a slice of a .micasnap) and hash entries. */
export async function scanTarGz(
  filePath: string,
  caps: SnapCaps,
  range?: { start: number; size: number },
): Promise<{ entries: ScannedEntry[]; totalBytes: number }> {
  const maxDecompressed = caps.maxTotalBytes + headerAllowance(caps);
  const reader = range
    ? gunzipReader(filePath, maxDecompressed, range.start, range.start + range.size - 1)
    : gunzipReader(filePath, maxDecompressed);
  const entries: ScannedEntry[] = [];
  const seen = new Map<string, 'file' | 'dir'>();
  const seenFold = new Map<string, string>();
  const ancestorsFold = new Set<string>();
  let totalBytes = 0;
  for await (const { head, copyData } of tarEntries(reader, caps)) {
    const { path, type } = checkEntryShape(
      head, caps, seen, seenFold, ancestorsFold);
    if (entries.length + 1 > caps.maxEntries) {
      throw new SnapError('too-large', 'File .micasnap có quá nhiều tệp.', 413);
    }
    const size = type === 'dir' ? 0 : head.size;
    totalBytes += size;
    if (totalBytes > caps.maxTotalBytes) {
      throw new SnapError('too-large',
        'File .micasnap giải nén vượt quá dung lượng cho phép.', 413);
    }
    const hash = type === 'file' ? createHash('sha256') : null;
    const nestedTail = type === 'file' && isNestedPackPath(path)
      ? new TailBuffer() : null;
    await copyData(
      head.size,
      nestedTail ? async (chunk) => { nestedTail.push(chunk); } : null,
      hash);
    if (nestedTail) assertNestedPackSafe(path, nestedTail, size);
    entries.push({
      path, type, size, mode: head.mode, mtimeMs: head.mtimeMs,
      sha256: hash ? hash.digest('hex') : null,
    });
  }
  return { entries, totalBytes };
}

/* ------------------------------------------------------------------ */
/* Whole-file assembly / parsing                                       */
/* ------------------------------------------------------------------ */

async function hashFileRange(
  filePath: string, start: number, size: number,
): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath, { start, end: start + size - 1 });
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function readFileRange(
  filePath: string, start: number, size: number,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  const stream = createReadStream(filePath, { start, end: start + size - 1 });
  for await (const chunk of stream) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
}

export type SnapManifestDraft = Omit<SnapManifest, 'payload'> & {
  payload: Omit<SnapManifest['payload'], 'sizeBytes' | 'sha256'>;
};

/** Assemble header + manifest + payload + whole-file checksum trailer. */
export async function buildSnapFile(
  payloadPath: string,
  draft: SnapManifestDraft,
  outPath: string,
  caps: SnapCaps,
): Promise<{ manifest: SnapManifest; sizeBytes: number; sha256: string }> {
  const payloadSize = statSync(payloadPath).size;
  const payloadSha = await hashFileRange(payloadPath, 0, payloadSize);
  const manifest: SnapManifest = {
    ...draft,
    payload: { ...draft.payload, sizeBytes: payloadSize, sha256: payloadSha },
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
  if (manifestBytes.length > caps.maxManifestBytes) {
    throw new SnapError('too-large', 'Manifest .micasnap quá lớn.', 413);
  }
  const totalSize = SNAP_HEADER_BYTES + manifestBytes.length
    + payloadSize + SNAP_TRAILER_BYTES;
  if (totalSize > caps.maxFileBytes) {
    throw new SnapError('too-large',
      'File .micasnap vượt quá giới hạn dung lượng xuất.', 413);
  }
  const header = Buffer.alloc(SNAP_HEADER_BYTES);
  header.write(SNAP_MAGIC, 0, 'ascii');
  header.writeUInt16BE(SNAP_FORMAT_VERSION, 8);
  header.writeUInt32BE(manifestBytes.length, 10);

  const whole = createHash('sha256');
  const fileHash = createHash('sha256');
  const out = createWriteStream(outPath, { flags: 'wx', mode: 0o600 });
  /* One error listener for the whole build: the old per-chunk
     out.once('error') accumulated a listener per payload chunk
     (MaxListeners warnings / retained closures on big snaps). */
  let streamError: Error | null = null;
  let rejectPending: ((error: Error) => void) | null = null;
  out.on('error', (error) => {
    streamError = error;
    rejectPending?.(error);
    rejectPending = null;
  });
  const write = (chunk: Buffer) => new Promise<void>((resolveWrite, rejectWrite) => {
    if (streamError) { rejectWrite(streamError); return; }
    whole.update(chunk);
    fileHash.update(chunk);
    rejectPending = rejectWrite;
    if (!out.write(chunk)) {
      out.once('drain', () => { rejectPending = null; resolveWrite(); });
    } else {
      rejectPending = null;
      resolveWrite();
    }
  });
  try {
    await write(header);
    await write(manifestBytes);
    for await (const chunk of createReadStream(payloadPath)) {
      await write(chunk as Buffer);
    }
    const trailer = whole.digest();
    fileHash.update(trailer);
    await new Promise<void>((resolveEnd, rejectEnd) => {
      if (streamError) { rejectEnd(streamError); return; }
      rejectPending = rejectEnd;
      out.end(trailer, () => { rejectPending = null; resolveEnd(); });
    });
    return { manifest, sizeBytes: totalSize, sha256: fileHash.digest('hex') };
  } catch (error) {
    out.destroy();
    throw error;
  }
}

export interface ParsedSnap {
  manifest: SnapManifest;
  payloadOffset: number;
  payloadSize: number;
  sizeBytes: number;
  sha256: string;
}

/**
 * Full import-side validation of a .micasnap on disk: size, magic,
 * version, whole-file checksum, manifest schema, payload checksum,
 * and every payload entry against the manifest (path/type/size/sha).
 */
export async function parseSnapFile(
  filePath: string,
  caps: SnapCaps,
): Promise<ParsedSnap> {
  const sizeBytes = statSync(filePath).size;
  if (sizeBytes > caps.maxFileBytes) {
    throw new SnapError('too-large', 'File .micasnap vượt quá giới hạn dung lượng nhập.', 413);
  }
  if (sizeBytes < SNAP_HEADER_BYTES + 2 + SNAP_TRAILER_BYTES) {
    throw invalid('File không phải .micasnap hợp lệ.');
  }
  const header = await readFileRange(filePath, 0, SNAP_HEADER_BYTES);
  if (header.toString('ascii', 0, 8) !== SNAP_MAGIC) {
    throw invalid('File không phải .micasnap (thiếu dấu hiệu nhận dạng).');
  }
  const version = header.readUInt16BE(8);
  if (version !== SNAP_FORMAT_VERSION) {
    throw invalid(`File .micasnap phiên bản ${version} chưa được hỗ trợ.`);
  }
  const manifestLength = header.readUInt32BE(10);
  if (manifestLength < 2 || manifestLength > caps.maxManifestBytes) {
    throw new SnapError('too-large', 'Manifest trong file .micasnap quá lớn.', 413);
  }
  const payloadOffset = SNAP_HEADER_BYTES + manifestLength;
  if (payloadOffset + SNAP_TRAILER_BYTES > sizeBytes) {
    throw invalid('File .micasnap bị cắt ngắn.');
  }
  const trailer = await readFileRange(
    filePath, sizeBytes - SNAP_TRAILER_BYTES, SNAP_TRAILER_BYTES);
  const wholeSha = await hashFileRange(
    filePath, 0, sizeBytes - SNAP_TRAILER_BYTES);
  if (wholeSha !== trailer.toString('hex')) {
    throw new SnapError('checksum',
      'File .micasnap hỏng hoặc đã bị sửa (checksum toàn file không khớp).', 400);
  }
  let manifestRaw: unknown;
  try {
    manifestRaw = JSON.parse(
      (await readFileRange(filePath, SNAP_HEADER_BYTES, manifestLength))
        .toString('utf8'));
  } catch {
    throw invalid('Manifest trong file .micasnap không đọc được.');
  }
  const manifest = validateSnapManifest(manifestRaw, caps);
  const payloadSize = sizeBytes - SNAP_TRAILER_BYTES - payloadOffset;
  if (payloadSize !== manifest.payload.sizeBytes) {
    throw new SnapError('checksum',
      'Kích thước payload không khớp manifest, file có thể đã bị sửa.', 400);
  }
  const payloadSha = await hashFileRange(filePath, payloadOffset, payloadSize);
  if (payloadSha !== manifest.payload.sha256) {
    throw new SnapError('checksum',
      'Payload trong file .micasnap hỏng (checksum không khớp).', 400);
  }
  const scanned = await scanTarGz(filePath, caps, {
    start: payloadOffset, size: payloadSize,
  });
  if (scanned.entries.length !== manifest.files.length) {
    throw new SnapError('checksum',
      'Danh sách tệp trong payload không khớp manifest.', 400);
  }
  const byPath = new Map(manifest.files.map((f) => [f.path, f]));
  const scannedPaths = new Set(scanned.entries.map((e) => e.path));
  /* Bidirectional: every manifest file must be present in the
     payload exactly once (scan already refused duplicates), so a
     repeated entry cannot mask a missing file. */
  for (const file of manifest.files) {
    if (!scannedPaths.has(file.path)) {
      throw new SnapError('checksum',
        `Tệp ${file.path.slice(0, 80)} trong manifest thiếu ở payload.`, 400);
    }
  }
  for (const entry of scanned.entries) {
    const expected = byPath.get(entry.path);
    if (!expected || expected.type !== entry.type
      || expected.size !== entry.size
      || expected.mode !== entry.mode
      || expected.sha256 !== entry.sha256) {
      throw new SnapError('checksum',
        `Tệp ${entry.path.slice(0, 80)} không khớp checksum trong manifest.`, 400);
    }
    if ((entry.type === 'file' || isSessionLockPath(entry.path))
      && isForbiddenPayloadPath(entry.path)) {
      throw invalid('File .micasnap chứa jar/chương trình chạy được; plugin/mod chỉ được cài lại từ Modrinth.');
    }
    if (isSecretSnapPath(entry.path)) {
      throw invalid('File .micasnap chứa tệp bí mật, đã từ chối để bảo vệ server.');
    }
  }
  return {
    manifest,
    payloadOffset,
    payloadSize,
    sizeBytes,
    sha256: await hashFileRange(filePath, 0, sizeBytes),
  };
}

/** Copy the payload slice out as a standalone tar.gz for agent restore. */
export async function extractSnapPayload(
  snapPath: string,
  parsed: ParsedSnap,
  outPath: string,
): Promise<void> {
  const input = createReadStream(snapPath, {
    start: parsed.payloadOffset,
    end: parsed.payloadOffset + parsed.payloadSize - 1,
  });
  const out = createWriteStream(outPath, { flags: 'wx', mode: 0o600 });
  await new Promise<void>((resolveEnd, rejectEnd) => {
    input.on('error', rejectEnd);
    out.on('error', rejectEnd);
    out.on('finish', () => resolveEnd());
    input.pipe(out);
  });
}
