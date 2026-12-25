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
