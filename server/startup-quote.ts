/**
 * Shell-safe substitution of {{VAR}} placeholders in egg startup commands
 * (bughunt4 H1).
 *
 * Startup commands run through `/bin/sh -c` (agent) or an image entrypoint
 * that evals $STARTUP (Docker-direct). Values can come from a community
 * recipe author, so a substituted value must always be data — never shell
 * syntax. Values made only of shell-safe word characters pass through raw
 * (preserving the historical command text for ports, jar names, …);
 * anything else is single-quoted, breaking out of a surrounding double-
 * or single-quoted context first so `"{{SERVER_NAME}}"` and
 * `SessionName={{SERVER_NAME}}?Port=…` both yield exactly one word with
 * the literal value (spaces/unicode included).
 *
 * agent/agent.ts carries a standalone copy of this logic (single-file
 * deployment); keep the two in sync.
 */

const SHELL_SAFE_VALUE = /^[A-Za-z0-9_@%+=:,.\/-]+$/;

/** Characters that must never appear in a recipe-supplied string variable:
 *  command substitution, chaining, redirection and grouping. Quotes are
 *  allowed (the quoting layer neutralizes them) so legitimate server
 *  names like `Bob's SMP` keep working. */
export const SHELL_METACHARACTERS = /[$`;|&<>(){}\\\u0000-\u001f\u007f]/;

export function hasShellMetacharacters(value: string): boolean {
  return SHELL_METACHARACTERS.test(value);
}

/** F8: a {{VAR}} placeholder inside a heredoc body cannot be quoted —
 *  heredoc lines undergo no quote processing, so the quoting layer
 *  would emit literal quotes and a value equal to the delimiter could
 *  terminate the heredoc early. Such templates are rejected.
 *  agent/agent.ts carries a standalone copy — keep in sync. */
export function startupHeredocPlaceholder(startup: string): boolean {
  const heredoc = /<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?/.exec(startup);
  if (!heredoc) return false;
  return startup.indexOf('{{', heredoc.index) !== -1;
}

/** F5: game-level option injection survives shell quoting. ARK parses
 *  ?Key=Value inside one argv word (SessionName={{SERVER_NAME}}?Port=…),
 *  Source-engine games parse +command words (+map {{MAP}}), and a
 *  leading dash turns a value into a flag. Recipe/snap variables are
 *  third-party input, so MAP/SERVER_NAME-class variables get a charset
 *  allowlist, not just shell-metacharacter rejection.
 *  Returns an error string, or null when the value is clean. */
const TOKEN_VARIABLES = new Set([
  'MAP', 'GAMEMODE', 'MODE', 'LOADER',
  'SERVER_SOFTWARE', 'MINECRAFT_VERSION', 'DISCORD_CLIENT_ID',
]);
const TOKEN_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Display names: unicode letters/digits, spaces and light punctuation.
 *  No ?, +, =, /, \\ or leading -/+ — those are option syntax. */
const NAME_VALUE_RE = /^[\p{L}\p{N}[][\p{L}\p{N} ._'!()#:\[\]-]*$/u;

export function validateStartupVariableValue(
  key: string, value: string,
): string | null {
  if (value === '') return null; // required/nullable is the caller's rule
  if (TOKEN_VARIABLES.has(key)) {
    return TOKEN_VALUE_RE.test(value)
      ? null
      : `variable ${key} must be a single token [A-Za-z0-9._-] not starting with '-' or '.'`;
  }
  if (key === 'SERVER_NAME' || key.endsWith('_NAME')) {
    return NAME_VALUE_RE.test(value)
      ? null
      : `variable ${key} must not contain '?', '+', '=', '/' or start with '-'`;
  }
  if (/^\s*[-+]/.test(value)) {
    return `variable ${key} must not start with '-' or '+' (option injection)`;
  }
  if (/\?[A-Za-z][A-Za-z0-9_.]*=/.test(value)) {
    return `variable ${key} must not contain '?Key=Value' option injection`;
  }
  if (/(^|\s)\+[A-Za-z]/.test(value)) {
    return `variable ${key} must not contain '+command' option injection`;
  }
  return null;
}

function quoteValue(value: string, context: 'none' | 'single' | 'double'): string {
  if (SHELL_SAFE_VALUE.test(value)) return value;
  const escaped = value.replace(/'/g, `'\\''`);
  if (context === 'single') return escaped;
  if (context === 'double') return `"'${escaped}'"`;
  return `'${escaped}'`;
}

export interface SubstituteStartupOptions {
  primaryPort?: number;
  /** Throw on unknown placeholders (agent) instead of leaving them for a
   *  downstream entrypoint to resolve (Docker-direct STARTUP). */
  strict?: boolean;
}

export function substituteStartupCommand(
  startup: string,
  env: Record<string, string>,
  options: SubstituteStartupOptions = {},
): string {
  if (startupHeredocPlaceholder(startup)) {
    throw new Error(
      'startup placeholder inside a heredoc cannot be quoted safely; pass the value as an argument instead');
  }
  const missing: string[] = [];
  let out = '';
  let context: 'none' | 'single' | 'double' = 'none';
  let i = 0;
  while (i < startup.length) {
    if (startup.startsWith('{{', i)) {
      const end = startup.indexOf('}}', i + 2);
      if (end !== -1) {
        const key = startup.slice(i + 2, end).trim();
        if (/^[^{}]+$/.test(key)) {
          let value: string | undefined;
          if (key === 'server.build.default.port') {
            value = options.primaryPort ? String(options.primaryPort) : '';
          } else if (key === 'server.build.default.ip') {
            value = '0.0.0.0';
          } else if (Object.prototype.hasOwnProperty.call(env, key)) {
            value = env[key];
          }
          if (value === undefined) {
            if (options.strict) missing.push(key);
            else out += startup.slice(i, end + 2);
          } else {
            out += quoteValue(value, context);
          }
          i = end + 2;
          continue;
        }
      }
    }
    const ch = startup[i];
    out += ch;
    if (ch === '\\' && context !== 'single' && i + 1 < startup.length) {
      out += startup[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'" && context !== 'double') {
      context = context === 'single' ? 'none' : 'single';
    } else if (ch === '"' && context !== 'single') {
      context = context === 'double' ? 'none' : 'double';
    }
    i += 1;
  }
  if (missing.length) {
    throw new Error(`startup references unknown variable(s): ${[...new Set(missing)].join(', ')}`);
  }
  return out;
}
