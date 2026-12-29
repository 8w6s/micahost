/**
 * Single shared blocklist for environment variables that turn "set an
 * env var" into code execution / loader hijack inside a customer
 * container (or the panel process itself). Recipe variables, code-env,
 * product cfg.env/environmentJson, egg defaults, per-service overrides
 * and the agent's last-line normalize all consult this list — the old
 * per-surface copies drifted (recipe knew PYTHONPATH, code-env did
 * not; neither knew JAVA_TOOL_OPTIONS on the code line, ...).
 *
 * agent/agent.ts carries a standalone copy (single-file deployment);
 * keep the two in sync. Inline assignments inside a startup command
 * (e.g. `LD_LIBRARY_PATH=. ./bedrock_server`) are NOT env vars and are
 * unaffected — only container Env entries are filtered.
 */

export const DANGEROUS_ENV_KEYS = new Set([
  // Shell / process basics
  'PATH', 'HOME', 'SHELL', 'IFS', 'ENV', 'BASH_ENV', 'ZDOTDIR',
  'PROMPT_COMMAND', 'PS1', 'PS2', 'PS4', 'SHELLOPTS', 'BASHOPTS',
  'GLOBIGNORE', 'HOSTALIASES', 'CDPATH',
  // Dynamic loader
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'LD_DEBUG', 'LD_BIND_NOW',
  'LD_BIND_NOT', 'LD_DYNAMIC_WEAK', 'LD_ORIGIN_PATH', 'LD_POINTER_GUARD',
  'LD_USE_LOAD_BIAS', 'LD_SHOW_AUXV', 'LD_PROFILE', 'LD_HWCAP_MASK',
  // Node / Bun / Deno
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED',
  'DENO_DIR', 'DENO_NO_PROMPT',
  // Python
  'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PYTHONEXECUTABLE',
  'PYTHONUSERBASE', 'PYTHONBREAKPOINT', 'PYTHONINSPECT', 'PYTHONWARNINGS',
  'PYTHONHASHSEED', 'PYTHONDONTWRITEBYTECODE', 'PYTHONSAFEPATH',
  'VIRTUAL_ENV', 'CONDA_PREFIX',
  // JVM
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'CLASSPATH',
  'JAVA_HOME', 'JRE_HOME', 'JDK_HOME', 'MAVEN_OPTS', 'GRADLE_OPTS',
  'SBT_OPTS', 'JAVA_OPTS', 'CATALINA_OPTS', 'JPDA_OPTS',
  // Ruby / Perl / PHP / Lua / Go / Rust / .NET
  'RUBYOPT', 'RUBYLIB', 'RUBYLIB_PREFIX', 'GEM_HOME', 'GEM_PATH',
  'BUNDLE_GEMFILE', 'BUNDLER_VERSION',
  'PERL5OPT', 'PERL5LIB', 'PERLLIB', 'PERL_LOCAL_LIB_ROOT', 'PERL_MB_OPT', 'PERL_MM_OPT',
  'PHPRC', 'PHP_INI_SCAN_DIR', 'LUA_PATH', 'LUA_CPATH', 'LUA_INIT', 'LUA_INIT_5_4',
  'GOFLAGS', 'GOROOT', 'GOPATH', 'CGO_CFLAGS', 'CGO_LDFLAGS',
  'RUSTFLAGS', 'RUSTDOCFLAGS', 'CARGO_HOME', 'RUSTUP_HOME',
  'DOTNET_STARTUP_HOOKS', 'DOTNET_ROOT', 'CORECLR_PROFILER', 'CORECLR_ENABLE_PROFILING',
  // TLS / crypto config injection
  'OPENSSL_CONF', 'OPENSSL_ENGINES', 'OPENSSL_MODULES', 'SSLKEYLOGFILE',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO', 'GNUTLS_SYSTEM_PRIORITY_FILE',
  // VCS / package managers / build tools (command hooks + config)
  'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT',
  'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR',
  'GIT_TEMPLATE_DIR', 'GIT_EXEC_PATH', 'GIT_DIR', 'GIT_WORK_TREE',
  'PIP_INDEX_URL', 'PIP_EXTRA_INDEX_URL', 'PIP_TRUSTED_HOST', 'PIP_CONFIG_FILE',
  'UV_INDEX_URL', 'UV_EXTRA_INDEX_URL',
  'YARN_RC_FILENAME', 'COREPACK_ENABLE_PROJECT_SPEC', 'COREPACK_HOME',
  'PNPM_HOME',
  'CARGO_REGISTRIES_CRATES_IO_PROTOCOL',
  // Editors / pagers / terminal hooks that execute on invocation
  'EDITOR', 'VISUAL', 'PAGER', 'LESS', 'LESSOPEN', 'LESSCLOSE', 'MANPAGER',
  'BROWSER', 'TERMINAL', 'COLORTERM',
  // Misc loader/config hijack
  'GLIBC_TUNABLES', 'MALLOC_CHECK_', 'MALLOC_TRACE', 'TMPDIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'DBUS_SESSION_BUS_ADDRESS', 'GSETTINGS_SCHEMA_DIR',
  'QT_PLUGIN_PATH', 'GTK_PATH', 'GTK_MODULES', 'GIO_MODULE_DIR',
  'FONTCONFIG_PATH', 'FONTCONFIG_FILE',
  'STARTUP', 'MICAHOST_UPDATE_PUBLIC_KEY',
]);

export const DANGEROUS_ENV_PREFIXES = [
  'LD_', 'DYLD_', 'BUN_CONFIG_', 'NPM_CONFIG_', 'GIT_CONFIG_KEY_',
  'GIT_CONFIG_VALUE_', 'PYTHON', 'PERL5', 'RUBY', 'JAVA_', 'JDK_',
  '_JAVA', 'OPENSSL_', 'MICAHOST_CUSTOM_', 'PIP_', 'UV_', 'COREPACK_',
];

/** True when `rawKey` must never reach a container/panel env. PYTHON*
 *  prefix is deliberately broad but PYTHON_VERSION-style informational
 *  vars are not a thing eggs need; fail closed. */
export function isDangerousEnvKey(rawKey: string): boolean {
  const key = rawKey.trim().toUpperCase();
  if (!key) return true;
  // Exact informational exceptions that merely share a prefix.
  if (['PYTHON_VERSION', 'JAVA_VERSION', 'RUBY_VERSION',
    'PYTHONUNBUFFERED', 'PYTHONIOENCODING', 'PYTHONUTF8',
    'PYTHONDONTWRITEBYTECODE', 'PYTHONFAULTHANDLER'].includes(key)) {
    return false;
  }
  return DANGEROUS_ENV_KEYS.has(key)
    || DANGEROUS_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Copy of `env` without dangerous keys (last-line strip). */
export function stripDangerousEnv(
  env: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !isDangerousEnvKey(key)),
  );
}

/** Filter `KEY=value` env-list entries (Docker-direct path). */
export function stripDangerousEnvList(entries: string[]): string[] {
  return entries.filter((entry) => {
    const eq = entry.indexOf('=');
    const key = eq > 0 ? entry.slice(0, eq) : entry;
    // STARTUP is set by provisioning itself, not by product config;
    // callers that legitimately carry it re-add it after stripping.
    return !isDangerousEnvKey(key);
  });
}
