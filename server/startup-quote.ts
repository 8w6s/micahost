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

/** Env keys that turn a container env into loader/interpreter code
 *  execution (security round5: this list used to differ per layer —
 *  the agent blocked JAVA_TOOL_OPTIONS/PYTHONSTARTUP/… while the
 *  panel's code-env check did not, so a game product env or legacy
 *  override could carry them into Docker-direct provisioning and
 *  only fail, inconsistently, on agent nodes). One list for every
 *  layer: egg validation, recipe/snap overrides, product env,
 *  Docker-direct env and resolved provision env. The agent carries
 *  a standalone copy — keep in sync. */
const BLOCKED_CONTAINER_ENV_KEYS = new Set([
  'LD_PRELOAD', 'LD_AUDIT', 'LD_LIBRARY_PATH', 'LD_DEBUG', 'LD_PROFILE',
  'GLIBC_TUNABLES', 'OPENSSL_CONF',
  'NODE_OPTIONS', 'NODE_PATH',
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'CLASSPATH',
  'PYTHONSTARTUP', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONEXECUTABLE',
  'RUBYOPT', 'RUBYLIB', 'PERL5OPT', 'PERL5LIB',
  'BASH_ENV', 'ENV', 'SHELLOPTS', 'ZDOTDIR',
  'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF',
  'PATH', 'HOME', 'SHELL', 'IFS', 'STARTUP',
  'MICAHOST_UPDATE_PUBLIC_KEY',
  /* Code-sandbox round5: TLS key-log exfil, interpreter homes and
     package-manager registry/script redirection. */
  'SSLKEYLOGFILE', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'GEM_HOME',
  'BUNDLE_GEMFILE', 'CARGO_HOME', 'RUSTUP_HOME', 'GOPATH', 'DENO_DIR',
  'COREPACK_HOME', 'PNPM_HOME',
]);
const BLOCKED_CONTAINER_ENV_PREFIXES = [
  'LD_', 'DYLD_', 'BUN_CONFIG_', 'GIT_CONFIG_',
  'NPM_CONFIG_', 'PIP_', 'UV_', 'COREPACK_',
];

export function isBlockedContainerEnvKey(rawKey: string): boolean {
  const key = rawKey.trim().toUpperCase();
  return BLOCKED_CONTAINER_ENV_KEYS.has(key)
    || BLOCKED_CONTAINER_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** F8 + security round5: a {{VAR}} placeholder is only quotable in a
 *  plain shell word context. Inside a heredoc body there is no quote
 *  processing (a value equal to the delimiter ends the heredoc);
 *  inside arithmetic `$((…))`/`((…))` a shell-safe value is evaluated
 *  as an expression, not data; inside parameter expansion `${…}` and
 *  backtick substitution single quotes do not protect the value.
 *  Such templates are rejected instead of substituted. The heredoc
 *  delimiter itself is parsed like the shell does (quote removal over
 *  concatenated fragments), so `<<\EOF`, `<<$EOF` and `<<'E'OF` are
 *  all recognised — the old regex missed the first two.
 *  Returns the unsafe context name, or null when every placeholder
 *  sits in a quotable word. agent/agent.ts carries a standalone
 *  copy — keep in sync. */
export function startupUnsafePlaceholderContext(startup: string): string | null {
  let context: 'none' | 'single' | 'double' = 'none';
  let backtick = false;
  /* Stack of expansion frames: arithmetic counts parens, parameter
     expansion counts braces. */
  const frames: Array<{ kind: 'arith' | 'param'; depth: number }> = [];
  const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let i = 0;
  while (i < startup.length) {
    /* Heredoc bodies start after the newline that ends the command
       line carrying the operator(s); consume whole lines until each
       delimiter line, in queue order. */
    if (heredocs.length && startup[i] === '\n' && context === 'none' && !backtick) {
      i++;
      while (heredocs.length) {
        const { delimiter, stripTabs } = heredocs[0];
        const lineEnd = startup.indexOf('\n', i);
        const line = lineEnd === -1 ? startup.slice(i) : startup.slice(i, lineEnd);
        const comparable = stripTabs ? line.replace(/^\t+/, '') : line;
        if (comparable === delimiter) {
          heredocs.shift();
          i = lineEnd === -1 ? startup.length : lineEnd + 1;
          continue;
        }
        if (line.includes('{{')) return 'heredoc';
        if (lineEnd === -1) return null;
        i = lineEnd + 1;
      }
      continue;
    }
    if (startup.startsWith('{{', i)) {
      if (backtick) return 'backtick';
      if (frames.length) return frames[frames.length - 1].kind === 'arith' ? 'arithmetic' : 'parameter-expansion';
      const end = startup.indexOf('}}', i + 2);
      i = end === -1 ? i + 2 : end + 2;
      continue;
    }
    const ch = startup[i];
    if (ch === '\\' && context !== 'single') { i += 2; continue; }
    if (context === 'single') {
      if (ch === "'") context = 'none';
      i++;
      continue;
    }
    if (ch === "'" && context !== 'double' && !backtick) { context = 'single'; i++; continue; }
    if (ch === '"' && !backtick) {
      context = context === 'double' ? 'none' : 'double';
      i++;
      continue;
    }
    if (ch === '`') { backtick = !backtick; i++; continue; }
    if (!backtick && ch === '$' && startup[i + 1] === '(' && startup[i + 2] === '(') {
      frames.push({ kind: 'arith', depth: 2 });
      i += 3;
      continue;
    }
    if (!backtick && ch === '$' && startup[i + 1] === '{') {
      frames.push({ kind: 'param', depth: 1 });
      i += 2;
      continue;
    }
    if (!backtick && context === 'none' && ch === '(' && startup[i + 1] === '('
      && frames[frames.length - 1]?.kind !== 'arith') {
      /* Standalone arithmetic command / for-loop header. A nested
         subshell `(( … ))` is caught too — no egg needs one, and
         quoting cannot be proven inside it. */
      frames.push({ kind: 'arith', depth: 2 });
      i += 2;
      continue;
    }
    const top = frames[frames.length - 1];
    if (top?.kind === 'arith' && (ch === '(' || ch === ')')) {
      top.depth += ch === '(' ? 1 : -1;
      if (top.depth <= 0) frames.pop();
      i++;
      continue;
    }
    if (top?.kind === 'param' && (ch === '{' || ch === '}')) {
      top.depth += ch === '{' ? 1 : -1;
      if (top.depth <= 0) frames.pop();
      i++;
      continue;
    }
    if (!backtick && context === 'none' && ch === '<' && startup[i + 1] === '<'
      && startup[i + 2] === '<') {
      /* Herestring: the word is quotable, skip the operator. */
      i += 3;
      continue;
    }
    if (!backtick && context === 'none' && ch === '<' && startup[i + 1] === '<') {
      /* Heredoc operator (not a herestring): parse the delimiter
         word with shell quote removal. */
      let j = i + 2;
      let stripTabs = false;
      if (startup[j] === '-') { stripTabs = true; j++; }
      while (startup[j] === ' ' || startup[j] === '\t') j++;
      let delimiter = '';
      let valid = true;
      while (j < startup.length && !/[\s;|&<>()]/.test(startup[j])) {
        const c = startup[j];
        if (c === '\\' && j + 1 < startup.length) { delimiter += startup[j + 1]; j += 2; continue; }
        if (c === "'" || c === '"') {
          const close = startup.indexOf(c, j + 1);
          if (close === -1) { valid = false; break; }
          delimiter += startup.slice(j + 1, close);
          j = close + 1;
          continue;
        }
        if (startup.startsWith('{{', j)) return 'heredoc';
        delimiter += c;
        j++;
      }
      if (valid && delimiter) {
        heredocs.push({ delimiter, stripTabs });
        i = j;
        continue;
      }
    }
    i++;
  }
  return null;
}

export function startupHeredocPlaceholder(startup: string): boolean {
  return startupUnsafePlaceholderContext(startup) === 'heredoc';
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
  const unsafeContext = startupUnsafePlaceholderContext(startup);
  if (unsafeContext) {
    throw new Error(
      `startup placeholder inside ${unsafeContext === 'heredoc' ? 'a heredoc' : unsafeContext} cannot be quoted safely; pass the value as an argument instead`);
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
