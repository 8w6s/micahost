/**
 * Mica Agent — runs on a provisioning node, the only thing Micahost talks to.
 * Docker stays on its unix socket; the agent exposes a narrow, token-guarded
 * API: health/heartbeat, Mica Egg server lifecycle, capped logs, stats and
 * file list/read/write inside each server's own directory.
 * No arbitrary shell exec endpoint exists by design: the only command ever
 * run inside a container is the egg startup command, fixed at create time.
 *
 * Standalone on purpose (no imports from ../server) so a node only needs
 * this file + wake-proxy.ts + Bun. Egg validation here is a minimal mirror
 * of server/mica-egg.ts validateMicaEgg().
 *
 * Wake-on-join (opt-in MICA_AGENT_WAKE_PROXY=1): the agent also runs the
 * Minecraft wake proxy beside the containers (agent/wake-proxy.ts). The
 * panel pushes sleep-state/port config and stays the only wake authority
 * via a signed callback; the agent never wakes a container on its own.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { connect as netConnect, type Socket } from 'node:net';
import { createGunzip, createGzip } from 'node:zlib';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import {
  WakeConfigError,
  WakeProxyManager,
  createPanelWakeRequester,
  normalizeWakeConfig,
  normalizeWakeConfigWithReport,
  type WakeConfig,
  type WakeProxyStatus,
} from './wake-proxy';
import { YoukiRunner, resolveEntrypoint, writeBundle } from './youki-backend';
import {
  Ipam, applyNetwork, canEnforceCgroup, canIsolateNetwork, planNetwork,
  probeCapabilities, teardownNetwork, type NetworkPlan,
} from './youki-network';

export const AGENT_VERSION = 'mica-agent/0.5';
/** Wire protocol + capability list reported on /v1/health so the
 *  panel can gate config pushes (wake/egress) on what this agent
 *  actually supports instead of failing with a bare 404. */
export const AGENT_PROTOCOL = 1;
export const AGENT_FEATURES = [
  'egress', 'wake', 'backup-archive', 'resources', 'files', 'token-rotation',
  'container-runtime', 'request-signing', 'restore-sha256', 'file-version',
] as const;
export const MAX_LOG_BYTES = 256 * 1024;
export const MAX_FILE_BYTES = 1024 * 1024;
/** Panel file-upload cap (PUT .../files/content?upload=1). Editor writes
 *  stay at MAX_FILE_BYTES; uploads may be larger (worlds/plugins). */
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_BODY_BYTES = 256 * 1024; // create-server payload (egg JSON)
const MAX_LIST_ENTRIES = 1000;
const CONTAINER_HOME = '/home/container'; // Pterodactyl convention


/** Container runtime selection (test option, default unchanged).
 *  Unset/empty/'default'/'runc' -> '' meaning: send no HostConfig.Runtime
 *  at all, so Docker uses the daemon default (runc) exactly as before.
 *  'youki' -> direct youki backend (agent/youki-backend.ts): OCI
 *  bundle per egg server, youki CLI lifecycle, no Docker daemon.
 *  Needs MICA_AGENT_YOUKI_ROOTFS (prepared rootfs) and optionally
 *  MICA_AGENT_YOUKI_BIN / MICA_AGENT_YOUKI_JRE; see agent/README.md
 *  for the proven-VM limits (host network, no cgroup enforcement).
 *  Anything else is a startup error: a typo must never silently run
 *  customer containers on an unintended runtime. youki was proven on
 *  this VM 2026-12-27 (Alpine bundle + real Paper Minecraft reaching
 *  "Done" in-container); it stays opt-in per node, never the default. */
export function parseContainerRuntime(raw: string | undefined): string {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'default' || value === 'runc') return '';
  if (value === 'youki') return 'youki';
  throw new Error(
    `MICA_AGENT_CONTAINER_RUNTIME không hỗ trợ: ${raw} (để trống = runtime mặc định của Docker, hoặc youki)`);
}

const config = {
  port: Number(process.env.MICA_AGENT_PORT ?? 9710),
  host: process.env.MICA_AGENT_HOST ?? '0.0.0.0',
  token: process.env.MICA_AGENT_TOKEN ?? '',
  // Rotation: during a token rotation the panel installs the new
  // token here first; both are accepted until the admin promotes
  // NEXT to MICA_AGENT_TOKEN and removes the old one. Wake callbacks
  // keep signing with the primary token throughout.
  tokenNext: process.env.MICA_AGENT_TOKEN_NEXT ?? '',
  // L3: pending NEXT expires (panel snippet sets this); an abandoned
  // rotation must not leave a second live credential forever.
  tokenNextExpiresAt: process.env.MICA_AGENT_TOKEN_NEXT_EXPIRES_AT ?? '',
  dockerSocket: process.env.MICA_DOCKER_SOCKET ?? '/var/run/docker.sock',
  dockerHttp: (process.env.MICA_DOCKER_HTTP ?? '').replace(/\/+$/, ''), // test-only override
  // Opt-in OCI runtime for created containers ('' = daemon default).
  containerRuntime: parseContainerRuntime(process.env.MICA_AGENT_CONTAINER_RUNTIME),
  youkiBin: process.env.MICA_AGENT_YOUKI_BIN ?? 'youki',
  youkiRootfs: process.env.MICA_AGENT_YOUKI_ROOTFS ?? '',
  youkiJre: process.env.MICA_AGENT_YOUKI_JRE ?? '',
  // Operator resolv.conf for youki bundles. On the proven VM the host
  // file (IPv6 nameserver + trust-ad) breaks musl wget DNS inside the
  // container while nslookup works; a sanitized IPv4-only copy fixes it.
  youkiResolvConf: process.env.MICA_AGENT_YOUKI_RESOLV_CONF ?? '',
  // Inherit the agent process's lowercase proxy vars into youki
  // bundles (nodes whose egress requires a proxy; egg env names are
  // uppercase-only and GNU wget ignores HTTPS_PROXY). Bundle-time
  // only: never written into server meta.
  youkiEgressProxy: process.env.MICA_AGENT_YOUKI_EGRESS_PROXY === '1',
  // host (VM degradation, default) | isolated (real root node:
  // netns+veth+bridge+nft, fails closed when probe says impossible)
  youkiNetwork: (process.env.MICA_AGENT_YOUKI_NETWORK ?? 'host').toLowerCase(),
  youkiWanIface: process.env.MICA_AGENT_YOUKI_WAN_IFACE ?? 'eth0',
  // auto (enforce when probe proves it, else report degraded) |
  // required (fail create when impossible) | off
  youkiCgroup: (process.env.MICA_AGENT_YOUKI_CGROUP ?? 'auto').toLowerCase(),
  dataDir: path.resolve(process.env.MICA_AGENT_DATA_DIR ?? '/var/lib/mica-agent/servers'),
  // StorageOpt size quotas only work on overlay2+xfs(pquota); opt-in so
  // creating a server never fails on nodes without quota support.
  diskQuota: process.env.MICA_AGENT_DISK_QUOTA === '1',
  // F1: the server dir is a bind mount, so StorageOpt (writable layer
  // only) never capped it. A periodic sampler measures dir bytes/inodes
  // and stops containers over their meta diskMb quota. Default on;
  // MICA_AGENT_DISK_SAMPLER_MS=0 disables (then diskQuotaEnforced=false).
  diskSamplerMs: (() => {
    const raw = Number(process.env.MICA_AGENT_DISK_SAMPLER_MS ?? 60_000);
    return Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 3_600_000) : 60_000;
  })(),
  // F3: sold/production services must never run youki host-network
  // (no tenant isolation). Operator sets this on selling nodes.
  soldServices: process.env.MICA_AGENT_SOLD_SERVICES === '1'
    || process.env.MICA_AGENT_PRODUCTION === '1',
  // Egress shaping (tc HTB via IFB, nft policer fallback) touches host
  // networking and needs CAP_NET_ADMIN + iproute2/nftables on the node.
  // Default OFF until the node is verified (see docs/code-hosting.md);
  // accounting runs regardless, and the panel's reactive sampler stays
  // the enforcement fallback while shaping is off/unavailable.
  egressShaping: process.env.MICA_AGENT_EGRESS_SHAPING === '1',
  pullTimeoutMs: Number(process.env.MICA_AGENT_PULL_TIMEOUT_MS ?? 600_000),
  // Wake-on-join proxy on the node. Default OFF: opening a public
  // Minecraft listener + firewall/DNS changes are a deliberate operator
  // decision per node. Panel mode MICAHOST_WAKE_MODE=node pushes config;
  // without this flag config pushes are refused (409) and nothing binds.
  wakeProxy: process.env.MICA_AGENT_WAKE_PROXY === '1',
  wakeHost: process.env.MICA_AGENT_WAKE_HOST ?? '0.0.0.0',
  // Panel->agent request signing (anti-replay, see
  // verifyAgentRequestSignature). Signed requests are always
  // verified; unsigned ones still pass on bearer alone until the
  // operator sets this after every node/panel signs. Bearer is NOT
  // dropped in this round, so replay protection only bites once
  // this is on (and a leaked bearer stays full access until a
  // future round removes it).
  requireSigning: process.env.MICA_AGENT_REQUIRE_SIGNING === '1',
};

export class AgentError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
/** Egg install-once marker in the server dir (bughunt54). */
export const INSTALL_MARKER = '.mica-installed';
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);

/* ------------------------------------------------------------------ */
/* Egg + create-input validation (pure, unit-tested)                   */
/* ------------------------------------------------------------------ */

export interface PortSpec {
  containerPort: number;
  hostPort?: number;
  protocol: 'tcp' | 'udp';
}

/** Hard limits for the code/tool line. The panel computes these from the
 *  tier (server/code-hosting.ts); the agent only validates/clamps and
 *  applies them — it never invents looser values. */
export interface ContainerLimits {
  user: string;
  readonlyRootfs: boolean;
  tmpfsMb: number;
  pidsLimit: number;
  capAdd: string[];
  restartMaxRetry: number;
  nofileSoft: number;
  egressMbps: number;
  egressQuotaGbPerMonth: number;
  /** Day of month (1..28, Asia/Ho_Chi_Minh) the monthly egress period
   *  resets, anchored to the service billing cycle. */
  egressCycleAnchorDay: number;
  labels: Record<string, string>;
}

export interface NormalizedCreate {
  name: string;
  eggId: string;
  image: string;
  startup: string;
  env: Record<string, string>;
  resources: { cpu: number; ramMb: number; diskMb: number };
  ports: PortSpec[];
  fileDenylist: string[];
  templates: Record<string, string>;
  stopCommand: string;
  install: { script: string; container: string; entrypoint: string } | null;
  configFiles: Record<string, { find: Record<string, string> }>;
  start: boolean;
  limits: ContainerLimits | null;
}

const LIMIT_LABEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** Round5: code/tool ceilings = the largest sold tier (Pro in
 *  server/code-hosting.ts ALL_CODE_TIERS — keep in sync). The agent is
 *  the last line of defense if the panel is buggy/compromised: before
 *  this, limits could carry 1000 Mbps / 100 TB quota / 4096 pids and
 *  ride along with game-scale resources (64 cores, 1 TB RAM, 16
 *  published ports) under a Free/Mini price. */
export const CODE_LIMIT_CEILINGS = {
  cpuPercent: 200, ramMb: 4096, diskMb: 20_480, ports: 1,
  tmpfsMb: 512, pidsLimit: 512, nofileSoft: 4096,
  egressMbps: 50, egressQuotaGbPerMonth: 600, restartMaxRetry: 10,
} as const;
/** The one uid/gid code containers run as (workspace chown target). Any
 *  other uid could collide with a host/other-tenant account. */
export const CODE_CONTAINER_USER = '10001:10001';

/** Round5: shared ceiling check for create + resource-update, so an
 *  upgrade call cannot raise a code container past the top tier. */
export function assertCodeResourceCeilings(cpu: number, ramMb: number, diskMb?: number): void {
  if (cpu > CODE_LIMIT_CEILINGS.cpuPercent) {
    throw new AgentError(400, `resources.cpu must be <= ${CODE_LIMIT_CEILINGS.cpuPercent} for code/tool containers`);
  }
  if (ramMb > CODE_LIMIT_CEILINGS.ramMb) {
    throw new AgentError(400, `resources.ramMb must be <= ${CODE_LIMIT_CEILINGS.ramMb} for code/tool containers`);
  }
  if (diskMb !== undefined && (diskMb < 512 || diskMb > CODE_LIMIT_CEILINGS.diskMb)) {
    throw new AgentError(400, `resources.diskMb must be 512..${CODE_LIMIT_CEILINGS.diskMb} for code/tool containers (0 = no disk quota)`);
  }
}

export function normalizeLimits(raw: unknown): ContainerLimits | null {
  if (raw === undefined || raw === null) return null;
  const input = record(raw);
  const user = str(input.user).trim();
  if (user !== CODE_CONTAINER_USER) {
    throw new AgentError(400, `limits.user must be ${CODE_CONTAINER_USER} for code/tool containers`);
  }
  const clampInt = (value: unknown, min: number, max: number, field: string) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw new AgentError(400, `limits.${field} must be ${min}..${max}`);
    return n;
  };
  const capAddRaw = Array.isArray(input.capAdd) ? input.capAdd : [];
  // Code containers get zero added capabilities; anything else is refused
  // rather than silently granted.
  if (capAddRaw.length) throw new AgentError(400, 'limits.capAdd must be empty for code/tool containers');
  if (input.readonlyRootfs === false) {
    throw new AgentError(400, 'limits.readonlyRootfs must be true for code/tool containers');
  }
  const egressMbps = clampInt(input.egressMbps ?? 5, 1, CODE_LIMIT_CEILINGS.egressMbps, 'egressMbps');
  const egressQuotaGbPerMonth = clampInt(input.egressQuotaGbPerMonth ?? 50, 1, CODE_LIMIT_CEILINGS.egressQuotaGbPerMonth, 'egressQuotaGbPerMonth');
  const egressCycleAnchorDay = clampInt(input.egressCycleAnchorDay ?? 1, 1, 28, 'egressCycleAnchorDay');
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries(record(input.labels)).slice(0, 16)) {
    /* Identity labels are agent-authoritative: resolveManaged trusts
       mica.server for the server directory, so a caller-supplied
       mica.server/mica.managed/mica.installer/mica.egg would point
       file/backup/power ops at another server's directory. Only the
       descriptive mica.tier/mica.inbound may ride along. */
    if (key.toLowerCase().startsWith('mica.')
      && key !== 'mica.tier' && key !== 'mica.inbound') continue;
    if (LIMIT_LABEL_RE.test(key) && typeof value === 'string' && value.length <= 64) labels[key] = value;
  }
  return {
    user,
    readonlyRootfs: input.readonlyRootfs !== false,
    tmpfsMb: clampInt(input.tmpfsMb ?? 64, 8, CODE_LIMIT_CEILINGS.tmpfsMb, 'tmpfsMb'),
    pidsLimit: clampInt(input.pidsLimit, 16, CODE_LIMIT_CEILINGS.pidsLimit, 'pidsLimit'),
    capAdd: [],
    restartMaxRetry: clampInt(input.restartMaxRetry ?? 5, 0, CODE_LIMIT_CEILINGS.restartMaxRetry, 'restartMaxRetry'),
    nofileSoft: clampInt(input.nofileSoft ?? 1024, 64, CODE_LIMIT_CEILINGS.nofileSoft, 'nofileSoft'),
    egressMbps,
    egressQuotaGbPerMonth,
    egressCycleAnchorDay,
    // Egress labels are authoritative from validated fields, not caller text:
    // the panel abuse sampler reads tier policy from its own DB, and these
    // labels let node-side tooling (tc/nft) shape per container.
    labels: { ...labels, 'mica.line': 'code', 'mica.egress-mbps': String(egressMbps), 'mica.egress-quota-gb': String(egressQuotaGbPerMonth) },
  };
}

/* Shared dangerous-env blocklist — standalone copy of
 * server/dangerous-env.ts (single-file deployment); keep in sync.
 * Env vars that turn "set a variable" into code execution / loader
 * hijack never reach a container, whoever supplied them (egg default,
 * product config, recipe override, caller env). Inline startup
 * assignments (LD_LIBRARY_PATH=. ./server) are not env entries. */
const DANGEROUS_ENV_KEYS = new Set([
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
const DANGEROUS_ENV_PREFIXES = [
  'LD_', 'DYLD_', 'BUN_CONFIG_', 'NPM_CONFIG_', 'GIT_CONFIG_KEY_',
  'GIT_CONFIG_VALUE_', 'PYTHON', 'PERL5', 'RUBY', 'JAVA_', 'JDK_',
  '_JAVA', 'OPENSSL_', 'MICAHOST_CUSTOM_', 'PIP_', 'UV_', 'COREPACK_',
];
export function isDangerousEnvKey(rawKey: string): boolean {
  const key = rawKey.trim().toUpperCase();
  if (!key) return true;
  if (['PYTHON_VERSION', 'JAVA_VERSION', 'RUBY_VERSION',
    'PYTHONUNBUFFERED', 'PYTHONIOENCODING', 'PYTHONUTF8',
    'PYTHONDONTWRITEBYTECODE', 'PYTHONFAULTHANDLER'].includes(key)) {
    return false;
  }
  return DANGEROUS_ENV_KEYS.has(key)
    || DANGEROUS_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Substitute {{VAR}} placeholders from env. Unknown variables are an error
 *  (fail loudly at provisioning instead of starting a broken server).
 *
 *  H1: values may come from a community recipe, so they are always data,
 *  never shell syntax. Shell-safe word values pass raw; anything else is
 *  single-quoted, breaking out of a surrounding quote context first so
 *  `"{{SERVER_NAME}}"` and `SessionName={{SERVER_NAME}}?Port=…` both yield
 *  exactly one word with the literal value. Standalone copy of
 *  server/startup-quote.ts — keep in sync. */
/**
 * Fail-closed template gate: a {{VAR}} placeholder inside command
 * substitution `$(...)` / backticks / process substitution, arithmetic
 * `$((...))` / `((...))` / `$[...]`, or an unquoted heredoc body is
 * refused outright. Shell quoting cannot make the substituted value
 * data there — inside $() the quotes we add still run as a command
 * argument the template author controls around, inside arithmetic the
 * value is re-evaluated as an expression (array-subscript injection),
 * and in an unquoted heredoc `$(...)` in the *value* executes. The
 * template must pass the value as a plain argument / env var instead.
 * Placeholders in ordinary position (bare, single- or double-quoted)
 * and in quoted heredocs (`<<'EOF'`, body is literal) stay legal.
 */
function assertSafeStartupTemplate(startup: string): void {
  type Ctx = 'none' | 'single' | 'double';
  interface Frame { type: 'cmd' | 'arith' | 'backtick'; depth: number; saved: Ctx }
  const stack: Frame[] = [];
  let context: Ctx = 'none';
  // Heredocs declared on the current line; bodies start after newline.
  const pendingHeredocs: Array<{ delim: string; quoted: boolean; stripTabs: boolean }> = [];
  let activeHeredoc: { delim: string; quoted: boolean; stripTabs: boolean } | null = null;
  let atLineStart = true;
  const fail = (where: string): never => {
    throw new AgentError(400, `startup template unsafe: placeholder inside ${where} is refused (pass the value as a plain argument or env var)`);
  };
  let i = 0;
  while (i < startup.length) {
    if (activeHeredoc) {
      // Consume one body line at a time.
      const nl = startup.indexOf('\n', i);
      const lineEnd = nl === -1 ? startup.length : nl;
      let line = startup.slice(i, lineEnd);
      if (activeHeredoc.stripTabs) line = line.replace(/^\t+/, '');
      if (line.trimEnd() === activeHeredoc.delim) {
        activeHeredoc = pendingHeredocs.shift() ?? null;
      } else if (!activeHeredoc.quoted && /\{\{[^{}]+\}\}/.test(line)) {
        fail('an unquoted heredoc');
      }
      i = nl === -1 ? startup.length : nl + 1;
      atLineStart = true;
      continue;
    }
    if (startup.startsWith('{{', i)) {
      const end = startup.indexOf('}}', i + 2);
      if (end !== -1 && /^[^{}]+$/.test(startup.slice(i + 2, end).trim())) {
        if (stack.length) {
          fail(stack[stack.length - 1].type === 'arith'
            ? 'arithmetic expansion' : 'command substitution');
        }
        i = end + 2;
        atLineStart = false;
        continue;
      }
    }
    const ch = startup[i];
    const next = startup[i + 1] ?? '';
    if (ch === '\n' && context === 'none' && !stack.length) {
      if (pendingHeredocs.length) activeHeredoc = pendingHeredocs.shift()!;
      atLineStart = true;
      i += 1;
      continue;
    }
    if (ch === '\\' && context !== 'single') { i += 2; atLineStart = false; continue; }
    if (context === 'single') {
      if (ch === "'") context = 'none';
      i += 1;
      continue;
    }
    // Heredoc declaration (not <<< herestring, not << shift in arith).
    if (context === 'none' && !stack.length && ch === '<' && next === '<'
      && startup[i + 2] !== '<') {
      const m = /^<<(-)?[ \t]*(\\?)(['"]?)([A-Za-z_][A-Za-z0-9_]*)\3/.exec(startup.slice(i));
      if (m) {
        pendingHeredocs.push({
          delim: m[4],
          quoted: Boolean(m[2] || m[3]),
          stripTabs: Boolean(m[1]),
        });
        i += m[0].length;
        atLineStart = false;
        continue;
      }
    }
    if (ch === '$' && next === '(') {
      const arith = startup[i + 2] === '(';
      stack.push({ type: arith ? 'arith' : 'cmd', depth: arith ? 2 : 1, saved: context });
      context = 'none';
      i += arith ? 3 : 2;
      atLineStart = false;
      continue;
    }
    if (ch === '$' && next === '[') {
      stack.push({ type: 'arith', depth: 1, saved: context });
      context = 'none';
      i += 2;
      atLineStart = false;
      continue;
    }
    if (ch === '`') {
      if (stack.length && stack[stack.length - 1].type === 'backtick') {
        context = stack.pop()!.saved;
      } else {
        stack.push({ type: 'backtick', depth: 1, saved: context });
        context = 'none';
      }
      i += 1;
      atLineStart = false;
      continue;
    }
    if (context === 'none' && (ch === '<' || ch === '>') && next === '(') {
      stack.push({ type: 'cmd', depth: 1, saved: context });
      i += 2;
      atLineStart = false;
      continue;
    }
    if (context === 'none' && ch === '(' && next === '('
      && (atLineStart || /[\s;&|]/.test(startup[i - 1] ?? ' '))
      && !(stack.length && stack[stack.length - 1].type === 'cmd')) {
      // (( arithmetic command )) — but a nested (( inside $(...) is a
      // subshell pair, handled by paren depth below.
      stack.push({ type: 'arith', depth: 2, saved: context });
      i += 2;
      atLineStart = false;
      continue;
    }
    if (stack.length && context === 'none') {
      const top = stack[stack.length - 1];
      if (top.type !== 'backtick') {
        if (ch === '(') top.depth += 1;
        else if (ch === ')') {
          top.depth -= 1;
          if (top.depth <= 0) context = stack.pop()!.saved;
        } else if (ch === ']' && top.type === 'arith' && top.depth === 1) {
          context = stack.pop()!.saved;
        }
      }
    }
    if (ch === "'" && context !== 'double') context = 'single';
    else if (ch === '"') context = context === 'double' ? 'none' : 'double';
    if (!/\s/.test(ch)) atLineStart = false;
    else if (ch === '\n') atLineStart = true;
    i += 1;
  }
  if (activeHeredoc && !activeHeredoc.quoted) {
    // Unterminated unquoted heredoc: body already checked line by line;
    // a trailing placeholder without newline was consumed above.
  }
}

const SHELL_SAFE_VALUE = /^[A-Za-z0-9_@%+=:,./-]+$/;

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

/** F7: env keys that turn a container env into loader/interpreter
 *  code execution. Rejected from egg defaults AND caller env; the
 *  agent sets HOME/STARTUP itself after this check. */
const BLOCKED_AGENT_ENV_KEYS = new Set([
  'LD_PRELOAD', 'LD_AUDIT', 'LD_LIBRARY_PATH', 'LD_DEBUG', 'LD_PROFILE',
  'GLIBC_TUNABLES', 'OPENSSL_CONF',
  'NODE_OPTIONS', 'NODE_PATH', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS', 'CLASSPATH', 'PYTHONSTARTUP', 'PYTHONPATH',
  'PYTHONHOME', 'PYTHONEXECUTABLE', 'RUBYOPT', 'RUBYLIB', 'PERL5OPT',
  'PERL5LIB', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'ZDOTDIR',
  'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'PATH', 'SHELL',
  'IFS', 'STARTUP', 'HOME', 'MICAHOST_UPDATE_PUBLIC_KEY',
  // Round5: TLS key-log exfil to the workspace, interpreter homes and
  // package-manager registry/script redirection.
  'SSLKEYLOGFILE', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'GEM_HOME',
  'BUNDLE_GEMFILE', 'CARGO_HOME', 'RUSTUP_HOME', 'GOPATH', 'DENO_DIR',
  'COREPACK_HOME', 'PNPM_HOME',
]);
export function isBlockedAgentEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  return BLOCKED_AGENT_ENV_KEYS.has(upper)
    || upper.startsWith('LD_') || upper.startsWith('DYLD_')
    || upper.startsWith('BUN_CONFIG_') || upper.startsWith('GIT_CONFIG_')
    || upper.startsWith('NPM_CONFIG_') || upper.startsWith('PIP_')
    || upper.startsWith('UV_') || upper.startsWith('COREPACK_');
}

/** F7: host ports a customer container must never squat: privileged,
 *  this agent, Docker, panel/dev, databases and node infra. */
export const RESERVED_HOST_PORTS = new Set([
  2375, 2376, 2379, 2380, 3000, 3001, 3306, 4321, 4328, 5432, 6379,
  6443, 8080, 8443, 9200, 9710, 10250, 11211, 27017,
]);
export function isReservedHostPort(port: number, agentPort = config.port): boolean {
  return !Number.isInteger(port) || port < 1024 || port > 65535
    || port === agentPort || RESERVED_HOST_PORTS.has(port);
}
export function substituteStartup(
  startup: string,
  env: Record<string, string>,
  primaryPort?: number,
): string {
  assertSafeStartupTemplate(startup);
  const unsafeContext = startupUnsafePlaceholderContext(startup);
  if (unsafeContext) {
    throw new AgentError(400,
      `startup placeholder inside ${unsafeContext === 'heredoc' ? 'a heredoc' : unsafeContext} cannot be quoted safely; pass the value as an argument instead`);
  }
  const quote = (value: string, context: 'none' | 'single' | 'double'): string => {
    if (SHELL_SAFE_VALUE.test(value)) return value;
    const escaped = value.replace(/'/g, `'\\''`);
    if (context === 'single') return escaped;
    if (context === 'double') return `"'${escaped}'"`;
    return `'${escaped}'`;
  };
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
          if (key === 'server.build.default.port') value = primaryPort ? String(primaryPort) : '';
          else if (key === 'server.build.default.ip') value = '0.0.0.0';
          else if (Object.prototype.hasOwnProperty.call(env, key)) value = env[key];
          if (value === undefined) missing.push(key);
          else out += quote(value, context);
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
    if (ch === "'" && context !== 'double') context = context === 'single' ? 'none' : 'single';
    else if (ch === '"' && context !== 'single') context = context === 'double' ? 'none' : 'double';
    i += 1;
  }
  if (missing.length) {
    throw new AgentError(400, `startup references unknown variable(s): ${[...new Set(missing)].join(', ')}`);
  }
  return out;
}


/** Provision image gate — standalone copy of the policy in
 *  server/image-pinning.ts assertProvisionImageAllowed. Game/code
 *  (egg category minecraft/game/bot, or code limits present) must be
 *  digest-pinned; every image must come from docker.io/ghcr.io or
 *  MICA_AGENT_IMAGE_REGISTRY_ALLOWLIST (comma-separated hosts). */
export function assertProvisionImage(image: string, requireDigest: boolean): void {
  const ref = image.trim();
  const digest = /@sha256:[a-f0-9]{64}$/i.test(ref);
  const namePart = ref.split('@')[0];
  const first = namePart.split('/')[0];
  const hasRegistry = namePart.includes('/')
    && (first.includes('.') || first.includes(':') || first === 'localhost');
  let registry = hasRegistry ? first.toLowerCase() : 'docker.io';
  if (['index.docker.io', 'registry-1.docker.io', 'registry.docker.io'].includes(registry)) {
    registry = 'docker.io';
  }
  const allowed = new Set(['docker.io', 'ghcr.io']);
  for (const host of (process.env.MICA_AGENT_IMAGE_REGISTRY_ALLOWLIST ?? '').split(',')) {
    const clean = host.trim().toLowerCase();
    if (/^[a-z0-9.-]+(?::\d+)?$/.test(clean)) allowed.add(clean);
  }
  if (!allowed.has(registry)) {
    throw new AgentError(400, `image registry ${registry} is not allowlisted for provisioning`);
  }
  if (requireDigest && !digest) {
    throw new AgentError(400, `unpinned Docker image: ${ref} — game/code provisioning requires a digest pin (@sha256:…)`);
  }
}

function normalizePorts(raw: unknown): PortSpec[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AgentError(400, 'ports must be an array');
  if (raw.length > 16) throw new AgentError(400, 'at most 16 ports');
  const seen = new Set<string>();
  const ports: PortSpec[] = [];
  for (const item of raw) {
    const obj = typeof item === 'number' ? { containerPort: item } : record(item);
    const containerPort = Number(obj.containerPort ?? obj.port);
    const protocol = str(obj.protocol, 'tcp').toLowerCase();
    const hostPortRaw = obj.hostPort === undefined || obj.hostPort === null || obj.hostPort === 0
      ? undefined
      : Number(obj.hostPort);
    if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) {
      throw new AgentError(400, `invalid containerPort: ${String(obj.containerPort ?? obj.port)}`);
    }
    if (protocol !== 'tcp' && protocol !== 'udp') throw new AgentError(400, `invalid protocol: ${protocol}`);
    if (hostPortRaw !== undefined && (!Number.isInteger(hostPortRaw) || hostPortRaw < 1 || hostPortRaw > 65535)) {
      throw new AgentError(400, `invalid hostPort: ${String(obj.hostPort)}`);
    }
    // Bughunt19: the agent is the last line of defense if the panel is
    // buggy/compromised — a customer container must never squat host
    // service ports (SSH, panel, docker, this agent) or privileged ports.
    if (hostPortRaw !== undefined && isReservedHostPort(hostPortRaw)) {
      throw new AgentError(400, `hostPort is reserved: ${hostPortRaw}`);
    }
    const key = `${containerPort}/${protocol}`;
    if (seen.has(key)) throw new AgentError(400, `duplicate port ${key}`);
    seen.add(key);
    ports.push({ containerPort, hostPort: hostPortRaw, protocol });
  }
  return ports;
}

export function normalizeCreateInput(raw: unknown): NormalizedCreate {
  const input = record(raw);
  const egg = record(input.egg);
  const name = str(input.name).trim();
  if (!NAME_RE.test(name)) {
    throw new AgentError(400, 'name must match [a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}');
  }
  if (egg.schema !== 'mica-egg/1') throw new AgentError(400, 'egg.schema must be mica-egg/1');
  const dockerImages = record(egg.dockerImages);
  const imageValues = Object.values(dockerImages).filter((v): v is string => typeof v === 'string' && !!v);
  if (!imageValues.length) throw new AgentError(400, 'egg has no docker image');
  // egg.startup is optional: without it the image's own entrypoint/cmd
  // runs (web/VPS-style images), with it the agent runs it via sh -c.

  // Image must come from the egg (by value or label) — the create endpoint
  // must not become a run-any-image primitive.
  let image = imageValues[0];
  const requestedImage = str(input.image).trim();
  const requestedLabel = str(input.imageLabel).trim();
  if (requestedLabel) {
    const byLabel = dockerImages[requestedLabel];
    if (typeof byLabel !== 'string' || !byLabel) throw new AgentError(400, `unknown imageLabel: ${requestedLabel}`);
    image = byLabel;
  } else if (requestedImage) {
    if (!imageValues.includes(requestedImage)) throw new AgentError(400, 'image is not one of the egg dockerImages');
    image = requestedImage;
  }

  const eggCategory = str(record(egg.mica).category).toLowerCase();
  const requireDigestPin = ['minecraft', 'game', 'bot'].includes(eggCategory)
    || (input.limits !== undefined && input.limits !== null);
  assertProvisionImage(image, requireDigestPin);

  const resourcesRaw = record(input.resources);
  const cpu = Number(resourcesRaw.cpu ?? 100); // percent: 100 = 1 core (Pterodactyl convention)
  const ramMb = Number(resourcesRaw.ramMb ?? 1024);
  const diskMb = Number(resourcesRaw.diskMb ?? 0);
  if (!Number.isFinite(cpu) || cpu < 10 || cpu > 6400) throw new AgentError(400, 'resources.cpu must be 10..6400 (percent)');
  if (!Number.isFinite(ramMb) || ramMb < 64 || ramMb > 1024 * 1024) throw new AgentError(400, 'resources.ramMb must be 64..1048576');
  if (!Number.isFinite(diskMb) || diskMb < 0 || diskMb > 10 * 1024 * 1024) throw new AgentError(400, 'resources.diskMb out of range');

  const ports = normalizePorts(input.ports);
  // Round5: a code/tool create (limits present) must fit the largest
  // sold tier in resources and published ports too — limits alone do
  // not bound CPU/RAM/disk, which arrive as separate fields.
  const earlyLimits = normalizeLimits(input.limits);
  if (earlyLimits) {
    assertCodeResourceCeilings(cpu, ramMb, diskMb);
    if (ports.length > CODE_LIMIT_CEILINGS.ports) {
      throw new AgentError(400, 'code/tool containers publish at most one port');
    }
  }
  // Bughunt46: the first spec is the primary port by contract
  // (eggPortSpecs sorts primary first). First-TCP picked Rust+/Dynmap
  // extras over UDP primaries and set the wrong SERVER_PORT.
  const primaryPort = ports[0]?.containerPort;

  // Env: egg variable defaults, overridden by caller env. Egg rules are
  // checked lightly (required / max:N / numeric) — full rule engine lives
  // panel-side; the agent only refuses obviously broken provisioning.
  const env: Record<string, string> = {};
  const variables = Array.isArray(egg.variables) ? egg.variables : [];
  for (const item of variables) {
    const v = record(item);
    const key = str(v.envVariable);
    if (ENV_KEY_RE.test(key) && isBlockedAgentEnvKey(key)) {
      throw new AgentError(400, `env ${key} is not allowed (loader/interpreter hijack)`);
    }
    // Dangerous-env last line: egg defaults never plant loader hooks
    // (broader shared list strips silently; blocked keys above throw).
    if (ENV_KEY_RE.test(key) && !isDangerousEnvKey(key)) env[key] = str(v.defaultValue);
  }
  for (const [key, value] of Object.entries(record(input.env))) {
    if (!ENV_KEY_RE.test(key)) throw new AgentError(400, `invalid env name: ${key}`);
    if (isBlockedAgentEnvKey(key)) {
      throw new AgentError(400, `env ${key} is not allowed (loader/interpreter hijack)`);
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new AgentError(400, `env ${key} must be a string`);
    }
    const text = String(value);
    if (text.length > 4096 || /[\0\r\n]/.test(text)) throw new AgentError(400, `env ${key} too long or contains NUL/newline`);
    // Strip (not reject) dangerous keys: a legacy product config with
    // e.g. PYTHONPATH must not strand every provision, but the value
    // must never reach the container either.
    if (isDangerousEnvKey(key)) continue;
    env[key] = text;
  }
  for (const item of variables) {
    const v = record(item);
    const key = str(v.envVariable);
    if (!ENV_KEY_RE.test(key)) continue;
    const rules = str(v.rules).split('|');
    const value = env[key] ?? '';
    if (rules.includes('required') && !value) throw new AgentError(400, `variable ${key} is required`);
    const max = rules.find((r) => r.startsWith('max:'));
    if (max && value.length > Number(max.slice(4))) throw new AgentError(400, `variable ${key} exceeds ${max}`);
    if ((rules.includes('numeric') || rules.includes('integer')) && value && !/^-?\d+(\.\d+)?$/.test(value)) {
      throw new AgentError(400, `variable ${key} must be numeric`);
    }
  }
  if (primaryPort && !env.SERVER_PORT) env.SERVER_PORT = String(primaryPort);
  if (!env.SERVER_IP) env.SERVER_IP = '0.0.0.0';

  const startup = str(egg.startup).trim()
    ? substituteStartup(str(egg.startup), env, primaryPort)
    : '';
  if (startup) env.STARTUP = startup;
  env.HOME = CONTAINER_HOME;

  const mica = record(egg.mica);
  const micaFiles = record(mica.files);
  const templates: Record<string, string> = {};
  for (const [tplPath, content] of Object.entries(record(micaFiles.templates)).slice(0, 32)) {
    if (typeof content === 'string' && content.length <= 256 * 1024) templates[tplPath] = content;
  }
  // Bughunt54: the install-once marker is always denylisted. If the
  // file manager could delete it, the next recreate would silently
  // re-run the egg install script and jump the game version, breaking
  // the published version-freeze (install once at provisioning).
  const fileDenylist = [...new Set([
    INSTALL_MARKER,
    ...(Array.isArray(egg.fileDenylist) ? egg.fileDenylist : [])
      .filter((f): f is string => typeof f === 'string' && !!f),
  ])].slice(0, 64);
  if (variables.length > 64) throw new AgentError(400, 'egg has too many variables (max 64)');
  if (Object.keys(dockerImages).length > 16) throw new AgentError(400, 'egg has too many dockerImages (max 16)');
  for (const imageValue of imageValues) {
    if (imageValue.length > 256 || /[\s\0]/.test(imageValue)) {
      throw new AgentError(400, 'egg docker image name is invalid');
    }
  }
  if (str(egg.startup).length > 4096) throw new AgentError(400, 'egg.startup too long (max 4096)');
  const stopCommand = str(egg.stopCommand).trim();
  if (stopCommand.length > 500 || /[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]/.test(stopCommand)) {
    throw new AgentError(400, 'egg.stopCommand must be a single console line (max 500)');
  }
  const installScript = str(egg.installScript);
  let install: NormalizedCreate['install'] = null;
  if (installScript.trim()) {
    if (installScript.length > 256 * 1024) throw new AgentError(400, 'egg.installScript too long (max 256KB)');
    const installContainer = str(egg.installContainer, 'alpine:3.19@sha256:6baf43584bcb78f2e5847d1de515f23499913ac9f12bdf834811a3145eb11ca1').trim();
    const installEntrypoint = str(egg.installEntrypoint, 'ash').trim();
    if (!installContainer || installContainer.length > 256 || /[\s\0]/.test(installContainer)) {
      throw new AgentError(400, 'egg.installContainer is invalid');
    }
    assertProvisionImage(installContainer, requireDigestPin);
    /* Security round5: entrypoint runs as the install container's
       Entrypoint argv[0]; a traversal/absolute path (../../bin/sh)
       must not be expressible. Basename, optionally under /bin or
       /usr/bin — every shipped egg uses bash/ash. */
    if (!/^(?:\/usr)?\/bin\/[a-zA-Z0-9_-]{1,32}$|^[a-zA-Z0-9_-]{1,32}$/.test(installEntrypoint)) {
      throw new AgentError(400, 'egg.installEntrypoint is invalid');
    }
    install = { script: installScript, container: installContainer, entrypoint: installEntrypoint };
  }
  const configFiles: NormalizedCreate['configFiles'] = {};
  for (const [cfgPath, rawCfg] of Object.entries(record(egg.configFiles)).slice(0, 32)) {
    const find: Record<string, string> = {};
    for (const [key, value] of Object.entries(record(record(rawCfg).find)).slice(0, 64)) {
      if (typeof value === 'string' && key.length <= 128 && value.length <= 1024) find[key] = value;
    }
    if (Object.keys(find).length) configFiles[cfgPath] = { find };
  }

  return {
    name,
    eggId: str(egg.id, 'egg').slice(0, 64),
    image,
    startup,
    env,
    resources: { cpu, ramMb: Math.round(ramMb), diskMb: Math.round(diskMb) },
    ports,
    fileDenylist,
    templates,
    stopCommand,
    install,
    configFiles,
    start: input.start !== false,
    limits: earlyLimits,
  };
}

/** Docker Engine container-create body for a normalized egg server. */
export function buildContainerSpec(
  n: NormalizedCreate,
  opts: { serverDir: string; networkName: string | null; diskQuota: boolean },
): Record<string, unknown> {
  const exposedPorts: Record<string, object> = {};
  const portBindings: Record<string, Array<{ HostPort: string }>> = {};
  for (const p of n.ports) {
    const key = `${p.containerPort}/${p.protocol}`;
    exposedPorts[key] = {};
    portBindings[key] = [{ HostPort: p.hostPort ? String(p.hostPort) : '' }];
  }
  const memoryBytes = n.resources.ramMb * 1024 * 1024;
  return {
    Image: n.image,
    // With an egg startup: run the substituted command via sh,
    // deterministically across images. (Yolk images also read $STARTUP,
    // which we set, but their entrypoint user-switching is bypassed; see
    // agent/README.md limitations.) Without one, keep the image default
    // entrypoint/cmd untouched.
    ...(n.startup ? { Entrypoint: ['/bin/sh', '-c'], Cmd: [n.startup] } : {}),
    Env: Object.entries(n.env).map(([k, v]) => `${k}=${v}`),
    WorkingDir: CONTAINER_HOME,
    Labels: {
      // Caller labels first, identity labels below always win, even if
      // a NormalizedCreate was built without normalizeLimits. Reserved
      // mica.* keys other than the descriptive/egress set are dropped
      // outright (a planted mica.stop-signal/mica.installer must not
      // survive just because the authoritative value is absent).
      ...Object.fromEntries(Object.entries(n.limits?.labels ?? {})
        .filter(([key]) => !key.toLowerCase().startsWith('mica.')
          || ['mica.tier', 'mica.inbound', 'mica.line',
            'mica.egress-mbps', 'mica.egress-quota-gb'].includes(key))),
      'mica.managed': 'true',
      'mica.server': n.name,
      'mica.egg': n.eggId,
      ...(isInterruptStopCommand(n.stopCommand) ? { 'mica.stop-signal': 'SIGINT' } : {}),
    },
    ...(n.limits ? { User: n.limits.user } : {}),
    ExposedPorts: exposedPorts,
    OpenStdin: true,
    AttachStdin: true,
    StdinOnce: false,
    Tty: false,
    // ^C eggs save on SIGINT: make Docker's own stop/restart send it
    // instead of the default SIGTERM (bughunt14 M3).
    ...(isInterruptStopCommand(n.stopCommand) ? { StopSignal: 'SIGINT' } : {}),
    HostConfig: {
      Memory: memoryBytes,
      MemorySwap: memoryBytes, // no swap beyond the RAM limit
      NanoCpus: Math.round((n.resources.cpu / 100) * 1e9),
      PidsLimit: n.limits?.pidsLimit ?? 512,
      CapDrop: ['ALL'],
      // Game servers: minimal set so entrypoints can chown + drop to the app
      // user and bind low ports. Code/tool containers (limits set) run as a
      // non-root user on a >1024 port, so they get zero added capabilities.
      CapAdd: n.limits ? [] : ['CHOWN', 'SETUID', 'SETGID', 'DAC_OVERRIDE', 'FOWNER', 'NET_BIND_SERVICE'],
      SecurityOpt: ['no-new-privileges:true'],
      Privileged: false,
      ...(n.limits
        ? {
            ReadonlyRootfs: n.limits.readonlyRootfs,
            Tmpfs: { '/tmp': `rw,noexec,nosuid,nodev,size=${n.limits.tmpfsMb}m` },
            // Round5: /dev/shm default (64MB tmpfs) sat outside the
            // tier tmpfs budget; bound it by the same budget (cap
            // 64MB). Init reaps zombies a bot's children leave behind
            // (they count against PidsLimit) and forwards signals.
            ShmSize: Math.min(64, n.limits.tmpfsMb) * 1024 * 1024,
            Init: true,
            BlkioWeight: 100,
          }
        : {}),
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
      /* Bughunt8: no RLIMIT_NPROC for code containers — it is counted
         per real-uid host-wide and all code containers share uid
         10001, so one customer could block fork() for the rest.
         Cgroup PidsLimit above is the per-container cap. */
      // Round5: hard == soft, so the tier nofile cap is the cap (a
      // process could raise soft to the old 2x hard at will); core=0
      // so a crash cannot dump process memory (bot token) into the
      // workspace or fill the disk quota with core files.
      Ulimits: n.limits
        ? [
            { Name: 'nofile', Soft: n.limits.nofileSoft, Hard: n.limits.nofileSoft },
            { Name: 'core', Soft: 0, Hard: 0 },
          ]
        : [{ Name: 'nofile', Soft: 4096, Hard: 8192 }],
      Binds: [`${opts.serverDir}:${CONTAINER_HOME}:rw,nosuid,nodev`],
      ...(opts.diskQuota && n.resources.diskMb > 0
        ? { StorageOpt: { size: `${n.resources.diskMb}m` } }
        : {}),
      ...(opts.networkName ? { NetworkMode: opts.networkName } : {}),
      PortBindings: portBindings,
      RestartPolicy: n.limits
        ? { Name: 'on-failure', MaximumRetryCount: n.limits.restartMaxRetry }
        : { Name: 'unless-stopped' },
    },
    ...(opts.networkName
      ? { NetworkingConfig: { EndpointsConfig: { [opts.networkName]: {} } } }
      : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Docker Engine client (unix socket; HTTP only as test override)      */
/* ------------------------------------------------------------------ */

/** Docker Engine API version negotiation (docs.docker.com reference
 *  API, current v1.57; Docker 29 ships API 1.56, min 1.40). The agent
 *  pins a versioned path instead of relying on unversioned = latest:
 *  negotiate from the /_ping Api-Version header, clamped to the range
 *  this client is written against (1.44..1.57). */
export function negotiateDockerApiVersion(header: string | null): string {
  const match = /^1\.(\d+)$/.exec((header ?? '').trim());
  if (!match) return '1.44';
  const minor = Math.min(57, Math.max(44, Number(match[1])));
  return `1.${minor}`;
}

let dockerApiVersion: string | null = null;
async function dockerRaw(pathname: string, init?: RequestInit, timeoutMs = 30_000): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    if (config.dockerHttp) return await fetch(`${config.dockerHttp}${pathname}`, { ...init, signal });
    return await fetch(`http://docker${pathname}`, { ...init, signal, unix: config.dockerSocket } as RequestInit);
  } catch (error) {
    throw new AgentError(502, `cannot reach Docker daemon: ${error instanceof Error ? error.message : 'unknown'}`);
  }
}

async function docker(pathname: string, init?: RequestInit, timeoutMs = 30_000): Promise<Response> {
  if (pathname === '/_ping') {
    const res = await dockerRaw(pathname, init, timeoutMs);
    dockerApiVersion = negotiateDockerApiVersion(res.headers.get('api-version'));
    return res;
  }
  if (!dockerApiVersion) {
    const ping = await dockerRaw('/_ping', undefined, 5_000).catch(() => null);
    dockerApiVersion = negotiateDockerApiVersion(ping?.headers.get('api-version') ?? null);
  }
  return dockerRaw(`/v${dockerApiVersion}${pathname}`, init, timeoutMs);
}

export function dockerApiPrefix(): string {
  return dockerApiVersion ? `/v${dockerApiVersion}` : '';
}

async function readCapped(res: { body: ReadableStream<Uint8Array> | null }, cap: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      const merged = new Uint8Array(cap);
      let offset = 0;
      for (const chunk of [...chunks, value]) {
        const take = Math.min(chunk.length, cap - offset);
        merged.set(chunk.subarray(0, take), offset);
        offset += take;
        if (offset >= cap) break;
      }
      return { bytes: merged, truncated: true };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes: merged, truncated: false };
}

async function dockerJson<T>(pathname: string, init?: RequestInit, timeoutMs = 30_000): Promise<T> {
  const res = await docker(pathname, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  }, timeoutMs);
  const { bytes, truncated } = await readCapped(res, 1024 * 1024);
  if (truncated) throw new AgentError(502, 'Docker daemon response too large');
  const text = new TextDecoder().decode(bytes);
  if (!res.ok) {
    let detail = `Docker API ${res.status}`;
    try {
      const parsed = JSON.parse(text) as { message?: string };
      if (parsed.message) detail = parsed.message.slice(0, 300);
    } catch { /* keep default */ }
    const status = res.status === 404 ? 404 : res.status === 409 ? 409 : 502;
    throw new AgentError(status, detail);
  }
  return (text ? JSON.parse(text) : null) as T;
}

/** Scan a Docker pull progress stream for in-stream errors without
 *  buffering it (progress for a large image exceeds any sane cap, and
 *  cancelling the reader can abort the pull itself). */
export async function scanPullStream(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  if (!body) return null;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  const checkLine = (line: string): string | null => {
    if (!line.includes('"error"')) return null;
    try {
      const parsed = JSON.parse(line) as { error?: string; errorDetail?: { message?: string } };
      const message = parsed.error ?? parsed.errorDetail?.message;
      return message ? String(message).slice(0, 300) : null;
    } catch {
      return null;
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    let nl = pending.indexOf('\n');
    while (nl !== -1) {
      const found = checkLine(pending.slice(0, nl));
      if (found) {
        await reader.cancel().catch(() => {});
        return found;
      }
      pending = pending.slice(nl + 1);
      nl = pending.indexOf('\n');
    }
    // A single progress line is small; bound the buffer against a daemon
    // streaming one endless line.
    if (pending.length > 1024 * 1024) pending = pending.slice(-4096);
  }
  pending += decoder.decode();
  return checkLine(pending);
}

/** Pull image; daemon reports pull failures inside the JSON stream with
 *  HTTP 200, so scan the stream for an error line. */
async function pullImage(image: string): Promise<void> {
  const res = await docker(
    `/images/create?fromImage=${encodeURIComponent(image)}`,
    { method: 'POST' },
    config.pullTimeoutMs,
  );
  if (!res.ok) {
    const { bytes } = await readCapped(res, 8192);
    throw new AgentError(502, `image pull failed (${res.status}): ${new TextDecoder().decode(bytes).slice(0, 200)}`);
  }
  const error = await scanPullStream(res.body);
  if (error) throw new AgentError(502, `image pull failed: ${error}`);
}

/* ------------------------------------------------------------------ */
/* Server directories + metadata                                       */
/* ------------------------------------------------------------------ */

interface ServerMeta {
  name: string;
  eggId: string;
  image: string;
  resources: NormalizedCreate['resources'];
  ports: PortSpec[];
  fileDenylist: string[];
  stopCommand?: string;
  createdAt: number;
  /** youki only (bughunt54): last desired power state. Docker gets
   *  this from RestartPolicy unless-stopped; youki has no daemon, so
   *  the agent persists it and restores/crash-restarts from meta to
   *  match the published "crash/node restart starts again" truth. */
  desiredRunning?: boolean;
  /** Code/tool egress policy snapshot so boot reconcile can re-apply
   *  shaping/accounting without asking the panel. */
  egress?: { mbps: number; quotaGb: number; cycleAnchorDay: number };
  /** youki backend snapshot so start/restart after stop (or agent
   *  restart) can regenerate the OCI bundle without the panel. */
  runtime?: {
    backend: 'youki';
    startup: string;
    env: Record<string, string>;
    networkMode?: 'host' | 'isolated';
    networkIndex?: number;
    containerIp?: string;
    limitsEnforced?: boolean;
  };
}

const serverDir = (name: string) => path.join(config.dataDir, name);
const metaPath = (name: string) => path.join(config.dataDir, '.meta', `${name}.json`);

export function readMetaFile(file: string): ServerMeta | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ServerMeta>;
    // M11: a torn/foreign meta must read as missing (fail closed in
    // fileOpts), never as an empty denylist / zero quota.
    if (!parsed || typeof parsed.name !== 'string' || !NAME_RE.test(parsed.name)
      || !Array.isArray(parsed.fileDenylist)
      || !parsed.resources || typeof parsed.resources.diskMb !== 'number') return null;
    return parsed as ServerMeta;
  } catch {
    return null;
  }
}

function readMeta(name: string): ServerMeta | null {
  return readMetaFile(metaPath(name));
}

/* ------------------------------------------------------------------ */
/* youki direct backend dispatch (opt-in, MICA_AGENT_CONTAINER_RUNTIME) */
/* ------------------------------------------------------------------ */

const youkiMode = () => config.containerRuntime === 'youki';

/** F3: host-network youki has no tenant isolation (shared netns, host
 *  ports, metadata/LAN reachable). It is a VM/test degradation only:
 *  on a node flagged as selling services it is refused outright. */
export function assertYoukiNetworkAllowed(
  networkMode: 'host' | 'isolated', soldServices: boolean,
): void {
  if (networkMode === 'host' && soldServices) {
    throw new AgentError(500,
      'youki host-network mode is refused on a sold-services node '
      + '(MICA_AGENT_SOLD_SERVICES=1); set MICA_AGENT_YOUKI_NETWORK=isolated');
  }
}
let youkiRunner: YoukiRunner | null = null;
function youki(): YoukiRunner {
  if (!config.youkiRootfs) {
    throw new AgentError(500, 'MICA_AGENT_YOUKI_ROOTFS is required when MICA_AGENT_CONTAINER_RUNTIME=youki');
  }
  youkiRunner ??= new YoukiRunner(
    config.youkiBin, path.join(config.dataDir, '.youki-state'));
  return youkiRunner;
}
const youkiId = (name: string) => `mica-${name}`;
let capsCache: ReturnType<typeof probeCapabilities> | null = null;
const nodeCaps = () => (capsCache ??= probeCapabilities());
const youkiIpam = () => new Ipam(path.join(config.dataDir, '.youki-ipam.json'));

/**
 * Bughunt58: youki published host ports. The shop never passes
 * hostPort, so isolated DNAT used hostPort = containerPort — two
 * servers of the same game DNAT'd the same host port and the second
 * was unreachable while both panels showed the same address. In
 * isolated mode assign a unique host port per mapping (persisted in
 * meta, reused on recreate of the same server so the address stays
 * stable); in host-network mode the process binds the container
 * port itself, so a clash with another server fails loudly instead
 * of silently pointing players at the other tenant.
 */
export function allocateYoukiHostPorts(
  ports: PortSpec[],
  opts: {
    isolated: boolean;
    /** `protocol:hostPort` already claimed by other servers. */
    taken: Set<string>;
    /** This server's previous meta ports (address stability). */
    previous?: PortSpec[];
  },
): PortSpec[] {
  const taken = new Set(opts.taken);
  return ports.map((port) => {
    const previous = opts.previous?.find(
      (p) => p.containerPort === port.containerPort && p.protocol === port.protocol,
    );
    let hostPort = port.hostPort ?? previous?.hostPort;
    // F7: explicit/previous host ports obey the same denylist as the
    // Docker path; in host-network mode the container port IS the
    // host port, so it is checked there too.
    if (hostPort !== undefined && opts.isolated && isReservedHostPort(hostPort)) {
      if (port.hostPort) throw new AgentError(400, `hostPort is reserved: ${hostPort}`);
      hostPort = undefined; // stale previous claim on a now-reserved port
    }
    if (!opts.isolated) {
      if (isReservedHostPort(port.containerPort)) {
        throw new AgentError(400,
          `host port ${port.containerPort}/${port.protocol} is reserved on this node (youki host-network mode cannot remap it)`);
      }
      hostPort = port.containerPort;
      const key = `${port.protocol}:${hostPort}`;
      if (taken.has(key)) {
        throw new AgentError(409,
          `host port ${hostPort}/${port.protocol} is already used by another server on this node (youki host-network mode cannot remap it)`);
      }
      taken.add(key);
      return { ...port, hostPort };
    }
    if (hostPort && taken.has(`${port.protocol}:${hostPort}`)) {
      if (port.hostPort) {
        throw new AgentError(409,
          `host port ${hostPort}/${port.protocol} is already used by another server on this node`);
      }
      hostPort = undefined; // stale previous claim: allocate fresh
    }
    if (!hostPort) {
      for (let candidate = 40_000; candidate <= 60_999; candidate++) {
        if (!taken.has(`${port.protocol}:${candidate}`)) { hostPort = candidate; break; }
      }
      if (!hostPort) throw new AgentError(507, 'no free host port on this node');
    }
    taken.add(`${port.protocol}:${hostPort}`);
    return { ...port, hostPort };
  });
}

/** Host ports claimed by every other server meta on this node. */
function takenHostPorts(exceptName: string): Set<string> {
  const taken = new Set<string>();
  let files: string[] = [];
  try { files = fs.readdirSync(path.join(config.dataDir, '.meta')); } catch { return taken; }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const name = file.slice(0, -5);
    if (!NAME_RE.test(name) || name === exceptName) continue;
    const meta = readMeta(name);
    for (const port of meta?.ports ?? []) {
      taken.add(`${port.protocol}:${port.hostPort ?? port.containerPort}`);
    }
  }
  return taken;
}

function youkiPlan(server: ManagedServer): NetworkPlan | null {
  const runtime = server.meta?.runtime;
  if (!runtime || runtime.networkMode !== 'isolated' || !runtime.networkIndex) return null;
  return planNetwork(server.name, runtime.networkIndex,
    (server.meta?.ports ?? []).map((port) => ({
      containerPort: port.containerPort,
      hostPort: port.hostPort ?? port.containerPort,
      protocol: port.protocol,
    })));
}

function youkiLimits(server: ManagedServer) {
  if (config.youkiCgroup === 'off') return undefined;
  if (!canEnforceCgroup(nodeCaps())) {
    if (config.youkiCgroup === 'required') {
      throw new AgentError(500,
        `cgroup limits required but node cannot enforce: ${nodeCaps().degraded.join('; ')}`);
    }
    return undefined; // degraded VM: reported, never faked
  }
  const resources = server.meta?.resources ?? { cpu: 100, ramMb: 1024, diskMb: 0 };
  return {
    cpuPercent: resources.cpu, ramMb: resources.ramMb, pidsLimit: 512,
    cgroupsPath: `mica/${server.name}`,
  };
}
const youkiBundleDir = (name: string) => path.join(config.dataDir, '.youki', name, 'bundle');
const youkiLogFile = (name: string) => path.join(config.dataDir, '.youki', name, 'console.log');

function youkiBundleOpts(
  name: string, dir: string, mountPoint: string, cwd: string,
  args: string[], env: Record<string, string>,
  extra: { networkNamespace?: string; limits?: ReturnType<typeof youkiLimits> } = {},
) {
  const bundleEnv = { ...env };
  if (config.youkiEgressProxy) {
    for (const key of ['https_proxy', 'http_proxy', 'all_proxy', 'no_proxy']) {
      if (process.env[key]) bundleEnv[key] = process.env[key]!;
    }
  }
  return {
    name, rootfs: config.youkiRootfs, serverDir: dir, mountPoint, cwd,
    args, env: bundleEnv, hostname: `mica-${name}`,
    jreDir: config.youkiJre || undefined,
    resolvConf: config.youkiResolvConf
      || (fs.existsSync('/etc/resolv.conf') ? '/etc/resolv.conf' : undefined),
    networkNamespace: extra.networkNamespace,
    limits: extra.limits,
  };
}

async function resolveYouki(idOrName: string): Promise<ManagedServer> {
  const name = idOrName.startsWith('mica-') ? idOrName.slice(5) : idOrName;
  const meta = NAME_RE.test(name) ? readMeta(name) : null;
  if (!meta || meta.runtime?.backend !== 'youki') {
    throw new AgentError(404, 'server not found');
  }
  const state = await youki().state(youkiId(name)).catch(() => null);
  const running = state?.status === 'running';
  const ports: Record<string, Array<{ HostPort: string }>> = {};
  for (const port of meta.ports) {
    // Host network: container port is the host port.
    ports[`${port.containerPort}/${port.protocol}`] =
      [{ HostPort: String(port.hostPort ?? port.containerPort) }];
  }
  return {
    id: youkiId(name), name, dir: serverDir(name), meta,
    inspect: {
      Id: youkiId(name), Name: `/${youkiId(name)}`, RestartCount: 0,
      State: { Running: running, Status: running ? 'running' : 'exited', Pid: state?.pid ?? 0 },
      Config: {
        Image: meta.image, OpenStdin: true, AttachStdin: true,
        Labels: { 'mica.managed': 'true', 'mica.server': name, 'mica.egg': meta.eggId },
      },
      NetworkSettings: { Ports: ports },
    },
  };
}

async function startYoukiServer(server: ManagedServer): Promise<void> {
  assertYoukiNetworkAllowed(
    server.meta?.runtime?.networkMode ?? (config.youkiNetwork === 'isolated' ? 'isolated' : 'host'),
    config.soldServices);
  const meta = server.meta;
  if (!meta?.runtime) throw new AgentError(500, 'youki runtime snapshot missing; recreate the server');
  const plan = youkiPlan(server);
  if (plan) {
    if (!canIsolateNetwork(nodeCaps())) {
      throw new AgentError(500,
        `isolated network required but node cannot: ${nodeCaps().degraded.join('; ')}`);
    }
    try {
      await applyNetwork(plan, config.youkiWanIface);
    } catch (error) {
      throw new AgentError(502, error instanceof Error ? error.message : 'network setup failed');
    }
  }
  writeBundle(youkiBundleDir(server.name), youkiBundleOpts(
    server.name, server.dir, CONTAINER_HOME, CONTAINER_HOME,
    meta.runtime.startup ? ['/bin/sh', '-c', meta.runtime.startup] : ['/bin/sh'],
    meta.runtime.env,
    { networkNamespace: plan?.netns, limits: youkiLimits(server) },
  ));
  try {
    await youki().run(youkiId(server.name), youkiBundleDir(server.name), youkiLogFile(server.name));
  } catch (error) {
    throw new AgentError(502, error instanceof Error ? error.message : 'youki run failed');
  }
}

async function stopYoukiServer(server: ManagedServer, graceful: boolean): Promise<boolean> {
  const state = await youki().state(youkiId(server.name)).catch(() => null);
  if (!state || state.status !== 'running') {
    const plan = youkiPlan(server);
    if (plan) await teardownNetwork(plan).catch(() => null);
    return true;
  }
  const stopCommand = server.meta?.stopCommand?.trim();
  if (graceful && stopCommand && !isInterruptStopCommand(stopCommand)
    && youki().sendCommand(youkiId(server.name), stopCommand)) {
    if (await youki().waitExit(youkiId(server.name), 30_000)) return true;
  }
  await youki().kill(youkiId(server.name),
    graceful && isInterruptStopCommand(stopCommand) ? 'INT' : 'TERM').catch(() => null);
  if (await youki().waitExit(youkiId(server.name), 10_000)) return true;
  await youki().kill(youkiId(server.name), 'KILL').catch(() => null);
  const exited = await youki().waitExit(youkiId(server.name), 5_000);
  const plan = youkiPlan(server);
  if (plan) await teardownNetwork(plan).catch(() => null);
  return exited;
}

/** Bughunt54: youki crash/boot restore. Docker game containers use
 *  RestartPolicy unless-stopped, so a crash or node restart starts the
 *  server again (published FAQ/terms). youki has no daemon to do that;
 *  the agent persists desiredRunning in meta and a sweep restarts
 *  desired-running servers that are not running, capped so a crash
 *  loop cannot spin forever (manual start resets the cap). */
export const YOUKI_RESTART_MAX = 5;
export const YOUKI_RESTART_WINDOW_MS = 10 * 60_000;
export function youkiRestartDecision(
  desiredRunning: boolean | undefined,
  running: boolean,
  restartTimes: number[],
  now: number,
): { restart: boolean; restartTimes: number[] } {
  const recent = restartTimes.filter((t) => now - t < YOUKI_RESTART_WINDOW_MS);
  if (!desiredRunning || running) return { restart: false, restartTimes: recent };
  if (recent.length >= YOUKI_RESTART_MAX) return { restart: false, restartTimes: recent };
  return { restart: true, restartTimes: [...recent, now] };
}
const youkiRestartTimes = new Map<string, number[]>();
function setDesiredRunning(server: ManagedServer, desired: boolean): void {
  if (!server.meta) return;
  server.meta.desiredRunning = desired;
  try { writeMeta(server.meta); } catch { /* power action already applied */ }
  if (desired) youkiRestartTimes.delete(server.name);
}
let youkiSweepBusy = false;
async function youkiRestoreSweep(): Promise<void> {
  if (youkiSweepBusy) return;
  youkiSweepBusy = true;
  try {
    let files: string[] = [];
    try { files = fs.readdirSync(path.join(config.dataDir, '.meta')); } catch { return; }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const name = file.slice(0, -5);
      if (!NAME_RE.test(name)) continue;
      const meta = readMeta(name);
      if (!meta || meta.runtime?.backend !== 'youki' || !meta.desiredRunning) continue;
      const state = await youki().state(youkiId(name)).catch(() => null);
      const decision = youkiRestartDecision(
        meta.desiredRunning, state?.status === 'running',
        youkiRestartTimes.get(name) ?? [], Date.now());
      youkiRestartTimes.set(name, decision.restartTimes);
      if (!decision.restart) continue;
      const server = await resolveYouki(name).catch(() => null);
      if (!server) continue;
      console.warn(`mica-agent youki restore: restarting ${name} (crash or node/agent restart)`);
      await startYoukiServer(server).catch((error) =>
        console.warn(`mica-agent youki restore failed for ${name}:`, error));
    }
  } finally {
    youkiSweepBusy = false;
  }
}

/** Atomic meta write: tmp file in the same directory + fsync + rename, so
 *  a crash or concurrent update can never tear the JSON (M11). */
export function writeMetaFile(file: string, meta: ServerMeta): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(meta, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    try {
      const dirFd = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* directory fsync is best-effort (non-Linux dev) */ }
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function writeMeta(meta: ServerMeta): void {
  writeMetaFile(metaPath(meta.name), meta);
}

/** Canonicalize `rel` to path segments inside a server directory;
 *  rejects absolute paths and any `..` that would escape. `foo/../.env`
 *  canonicalizes to `.env`, so denylist checks see the real target. */
export function canonicalSegments(rel: string): string[] {
  if (rel.includes('\0')) throw new AgentError(400, 'invalid path');
  if (rel.startsWith('/') || rel.startsWith('\\') || /^[a-zA-Z]:/.test(rel)) {
    throw new AgentError(400, 'path must be relative');
  }
  if (rel.length > 1024) throw new AgentError(400, 'path too long');
  const segments: string[] = [];
  for (const segment of rel.split('/')) {
    // M12: bound depth/segment size so mkdir/delete walks stay finite.
    // Round8: segment cap is in BYTES (the filesystem limit) — 255
    // multibyte characters passed the old char check and then failed
    // ENAMETOOLONG mid-restore, after the clear pass.
    if (Buffer.byteLength(segment, 'utf8') > 255) {
      throw new AgentError(400, 'path segment too long');
    }
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (!segments.length) throw new AgentError(400, 'path escapes server directory');
      segments.pop();
      continue;
    }
    segments.push(segment);
    if (segments.length > 32) throw new AgentError(400, 'path too deep (max 32 segments)');
  }
  return segments;
}

/** Lexically resolve `rel` inside `base`. Symlink safety is enforced by
 *  the fd-anchored file operations below, not by this lexical join. */
export function resolveWithin(base: string, rel: string): string {
  const segments = canonicalSegments(rel);
  return segments.length ? path.join(base, ...segments) : base;
}

/* ------------------------------------------------------------------ */
/* Container resolution                                                */
/* ------------------------------------------------------------------ */

interface ManagedServer {
  id: string;
  name: string;
  dir: string;
  meta: ServerMeta | null;
  inspect: Record<string, any>;
}

/** Resolve a server by container id or name. Only containers the agent
 *  created (mica.managed label) are visible through /v1/servers/*. */
async function resolveManaged(idOrName: string): Promise<ManagedServer> {
  if (youkiMode()) return resolveYouki(idOrName);
  const candidates = idOrName.startsWith('mica-') ? [idOrName] : [idOrName, `mica-${idOrName}`];
  let inspect: Record<string, any> | null = null;
  for (const candidate of candidates) {
    try {
      inspect = await dockerJson<Record<string, any>>(`/containers/${encodeURIComponent(candidate)}/json`);
      break;
    } catch (error) {
      if (!(error instanceof AgentError) || error.status !== 404) throw error;
    }
  }
  const labels = record(record(inspect?.Config).Labels);
  const name = str(labels['mica.server']);
  if (!inspect || labels['mica.managed'] !== 'true' || labels['mica.installer'] === 'true' || !NAME_RE.test(name)) {
    throw new AgentError(404, 'server not found');
  }
  return { id: str(inspect.Id), name, dir: serverDir(name), meta: readMeta(name), inspect };
}

function parseInspectPorts(inspect: Record<string, any>): Array<PortSpec & { hostPort?: number }> {
  const ports = record(record(inspect.NetworkSettings).Ports);
  const out: Array<PortSpec & { hostPort?: number }> = [];
  for (const [key, bindings] of Object.entries(ports)) {
    const match = /^(\d+)\/(tcp|udp)$/.exec(key);
    if (!match) continue;
    const first = Array.isArray(bindings) ? record(bindings[0]) : {};
    const hostPort = Number(first.HostPort);
    out.push({
      containerPort: Number(match[1]),
      protocol: match[2] as 'tcp' | 'udp',
      hostPort: Number.isInteger(hostPort) && hostPort > 0 ? hostPort : undefined,
    });
  }
  return out.sort((a, b) => a.containerPort - b.containerPort
    || (a.protocol === b.protocol ? 0 : a.protocol === 'tcp' ? -1 : 1));
}

/**
 * Bughunt58: inspect order is not primary-first (numeric sort puts a
 * Geyser 19132/udp extra ahead of the 25565/tcp primary). The meta
 * port list is stored in requested order — primary first — so order
 * inspected mappings by it, appending anything unlisted after.
 */
export function orderPortsByMeta<T extends PortSpec>(
  inspected: T[],
  metaPorts: PortSpec[] | undefined,
): T[] {
  if (!metaPorts?.length) return inspected;
  const ordered = metaPorts.flatMap((spec) => {
    const found = inspected.find(
      (port) => port.containerPort === spec.containerPort && port.protocol === spec.protocol,
    );
    return found ? [found] : [];
  });
  const rest = inspected.filter((port) => !ordered.includes(port));
  return ordered.length ? [...ordered, ...rest] : inspected;
}

/* ------------------------------------------------------------------ */
/* Stats + logs (pure helpers, unit-tested)                            */
/* ------------------------------------------------------------------ */

export function computeStats(raw: Record<string, any>): Record<string, unknown> {
  const cpu = record(raw.cpu_stats);
  const pre = record(raw.precpu_stats);
  const cpuUsage = record(cpu.cpu_usage);
  const preUsage = record(pre.cpu_usage);
  const cpuDelta = Number(cpuUsage.total_usage ?? 0) - Number(preUsage.total_usage ?? 0);
  const systemDelta = Number(cpu.system_cpu_usage ?? 0) - Number(pre.system_cpu_usage ?? 0);
  const onlineCpus = Number(cpu.online_cpus ?? (Array.isArray(cpuUsage.percpu_usage) ? cpuUsage.percpu_usage.length : 1)) || 1;
  const cpuPercent = cpuDelta > 0 && systemDelta > 0
    ? Math.round((cpuDelta / systemDelta) * onlineCpus * 100 * 100) / 100
    : 0;
  const memory = record(raw.memory_stats);
  const memoryDetail = record(memory.stats);
  const cache = Number(memoryDetail.inactive_file ?? memoryDetail.total_inactive_file ?? memoryDetail.cache ?? 0);
  const memoryUsed = Math.max(0, Number(memory.usage ?? 0) - (Number.isFinite(cache) ? cache : 0));
  const memoryLimit = Number(memory.limit ?? 0);
  const networksRaw = record(raw.networks);
  let rx = 0;
  let tx = 0;
  const networks: Record<string, { rxBytes: number; txBytes: number }> = {};
  for (const [iface, value] of Object.entries(networksRaw).slice(0, 8)) {
    const net = record(value);
    const rxBytes = Number(net.rx_bytes ?? 0);
    const txBytes = Number(net.tx_bytes ?? 0);
    networks[iface.slice(0, 32)] = { rxBytes, txBytes };
    rx += rxBytes;
    tx += txBytes;
  }
  return {
    cpuPercent,
    onlineCpus,
    memoryUsedBytes: memoryUsed,
    memoryLimitBytes: memoryLimit,
    memoryPercent: memoryLimit > 0 ? Math.round((memoryUsed / memoryLimit) * 100 * 100) / 100 : 0,
    networkRxBytes: rx,
    networkTxBytes: tx,
    networks,
    pids: Number(record(raw.pids_stats).current ?? 0),
  };
}

/** Docker logs with Tty=false are multiplexed: 8-byte frame headers
 *  (stream byte + 3 zero bytes + big-endian length). Strip them when the
 *  buffer is framed; pass plain text through untouched. */
export function demuxDockerLogs(buf: Uint8Array): Uint8Array {
  const framed = buf.length >= 8
    && (buf[0] === 0 || buf[0] === 1 || buf[0] === 2)
    && buf[1] === 0 && buf[2] === 0 && buf[3] === 0;
  if (!framed) return buf;
  const parts: Uint8Array[] = [];
  let offset = 0;
  let total = 0;
  while (offset + 8 <= buf.length) {
    const stream = buf[offset];
    if ((stream !== 0 && stream !== 1 && stream !== 2) || buf[offset + 1] !== 0 || buf[offset + 2] !== 0 || buf[offset + 3] !== 0) break;
    const length = (buf[offset + 4] << 24) | (buf[offset + 5] << 16) | (buf[offset + 6] << 8) | buf[offset + 7];
    if (length < 0 || offset + 8 + length > buf.length) break;
    parts.push(buf.subarray(offset + 8, offset + 8 + length));
    total += length;
    offset += 8 + length;
  }
  if (!parts.length) return buf;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Handlers                                                            */
/* ------------------------------------------------------------------ */

/** Substitute {{env.X}} / {{server.build.default.port}} in egg config
 *  values; unknown placeholders are left untouched. */
/** Bughunt50: egg file templates may carry {{VAR}} placeholders
 * (e.g. max-players={{MAX_PLAYERS}}). Substitute from the provisioned
 * env at first creation only — templates are create-only-if-missing,
 * so a recipe/plan slot value lands in the initial config while later
 * customer file edits are never clobbered. Values with newlines are
 * refused (config-line injection); unknown placeholders stay literal. */
export function substituteTemplate(content: string, env: Record<string, string>, primaryPort?: number): string {
  return content.replace(/\{\{\s*([A-Z][A-Z0-9_]*)\s*\}\}/g, (whole, key: string) => {
    const value = env[key];
    if (value === undefined || /[\r\n\0]/.test(value)) return whole;
    return value;
  }).replace(/\{\{\s*server\.build\.default\.port\s*\}\}/g,
    primaryPort ? String(primaryPort) : '{{server.build.default.port}}');
}

export function substituteConfigValue(value: string, env: Record<string, string>, primaryPort?: number): string {
  return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, rawKey: string) => {
    const key = rawKey.trim();
    if (key === 'server.build.default.port') return primaryPort ? String(primaryPort) : whole;
    if (key === 'server.build.default.ip') return '0.0.0.0';
    if (key.startsWith('env.') && env[key.slice(4)] !== undefined) return env[key.slice(4)];
    if (env[key] !== undefined) return env[key];
    return whole;
  });
}

/** Apply egg configFiles `find` replacements to existing files in the
 *  server dir (properties-style `key=value` and yaml-style `key: value`
 *  lines). Missing files are skipped — the install script / first boot
 *  creates them; full PTDL parsers (json/xml) are not emulated. */
export function applyConfigFiles(n: NormalizedCreate, dir: string): void {
  const primaryPort = n.ports[0]?.containerPort; // primary-first contract (bughunt46)
  for (const [cfgPath, cfg] of Object.entries(n.configFiles)) {
    let existing: { content: Buffer };
    try {
      existing = readFileWithin(dir, cfgPath, { containWithin: path.dirname(dir) });
    } catch {
      continue;
    }
    let text = existing.content.toString('utf8');
    let changed = false;
    for (const [key, rawValue] of Object.entries(cfg.find)) {
      const value = substituteConfigValue(rawValue, n.env, primaryPort);
      // L4: a value with a newline would inject extra config lines.
      if (/[\r\n]/.test(value)) continue;
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const lineRe = new RegExp(`^(${escaped}\s*[:=]\s*).*$`, 'm');
      if (lineRe.test(text)) {
        // L4: function replacer — $&, $', $$ in values stay literal.
        text = text.replace(lineRe, (_m, prefix: string) => `${prefix}${value}`);
        changed = true;
      }
    }
    if (changed) {
      try {
        writeFileWithin(dir, cfgPath, new TextEncoder().encode(text), { containWithin: path.dirname(dir) });
      } catch { /* config apply must not fail provisioning */ }
    }
  }
}

/** Run the egg install script in a throwaway container (server dir bound
 *  at /mnt/server, Pterodactyl convention). Non-zero exit = provisioning
 *  failure with the tail of the installer log. */

/** Env an egg installer may see. Install scripts are customer-influenced
 *  code with network egress: secret-looking keys never reach them, on
 *  BOTH backends (youki used to pass the raw env). Bughunt19 widened the
 *  denylist (APIKEY, DATABASE_URL, WEBHOOK_URL, SESSION, JWT, DSN...). */
export function installerEnv(env: Record<string, string>): Record<string, string> {
  const secretKey = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|APIKEY|API_KEY|_KEY|AUTH|LICENSE|DATABASE_URL|WEBHOOK|SESSION|COOKIE|JWT|DSN)/;
  return Object.fromEntries(Object.entries(env)
    .filter(([k]) => !secretKey.test(k) && !isBlockedAgentEnvKey(k) && !isDangerousEnvKey(k)));
}

/** Docker create body for the throwaway egg installer container. The
 *  installer container (Docker backend). */
export function buildInstallerSpec(
  n: NormalizedCreate,
  opts: { dir: string; network: string },
): Record<string, unknown> {
  const install = n.install!;
  /* Bughunt8: the installer runs customer-influenced code (package
     lifecycle scripts, pip build backends). It must never see secret
     env (bot tokens were readable + exfiltratable, and installer log
     tails land in provisioning errors), and for code/tool services
     it runs with the same sandbox as the main container: non-root
     uid, zero caps, readonly rootfs, tier pids/nofile — not root
     with CHOWN/SETUID and a flat 512 pids for every tier. */
  const env = Object.entries(installerEnv(n.env)).map(([k, v]) => `${k}=${v}`);
  return {
    Image: install.container,
    Entrypoint: [install.entrypoint, '-c'],
    Cmd: [install.script],
    Env: env,
    WorkingDir: '/mnt/server',
    ...(n.limits ? { User: n.limits.user } : {}),
    Labels: { 'mica.managed': 'true', 'mica.server': n.name, 'mica.installer': 'true' },
    HostConfig: {
      Memory: Math.max(256, n.resources.ramMb) * 1024 * 1024,
      MemorySwap: Math.max(256, n.resources.ramMb) * 1024 * 1024,
      NanoCpus: Math.round((n.resources.cpu / 100) * 1e9),
      PidsLimit: n.limits?.pidsLimit ?? 512,
      CapDrop: ['ALL'],
      CapAdd: n.limits ? [] : ['CHOWN', 'SETUID', 'SETGID', 'DAC_OVERRIDE', 'FOWNER'],
      SecurityOpt: ['no-new-privileges:true'],
      Privileged: false,
      ...(n.limits
        ? {
            ReadonlyRootfs: true,
            Tmpfs: { '/tmp': `rw,noexec,nosuid,nodev,size=${n.limits.tmpfsMb}m` },
            ShmSize: Math.min(64, n.limits.tmpfsMb) * 1024 * 1024,
            Init: true,
            BlkioWeight: 100,
            Ulimits: [
              { Name: 'nofile', Soft: n.limits.nofileSoft, Hard: n.limits.nofileSoft },
              { Name: 'core', Soft: 0, Hard: 0 },
            ],
          }
        : {}),
      Binds: [`${opts.dir}:/mnt/server:rw,nosuid,nodev`],
      NetworkMode: opts.network,
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '1' } },
    },
  };
}

async function runInstallScript(n: NormalizedCreate, dir: string, network: string): Promise<void> {
  const install = n.install!;
  await pullImage(install.container);
  const created = await dockerJson<{ Id: string }>(
    `/containers/create?name=${encodeURIComponent(`mica-${n.name}-install`)}`,
    {
      method: 'POST',
      body: JSON.stringify(buildInstallerSpec(n, { dir, network })),
    },
  );
  if (!created?.Id) throw new AgentError(502, 'Docker daemon did not return an installer container id');
  const installStartedAt = Date.now();
  try {
    await dockerJson(`/containers/${encodeURIComponent(created.Id)}/start`, { method: 'POST' });
    // Round5: the installer runs customer-influenced code (pip build
    // backends, package fetches) — shape + guard it at the tier rate
    // like the main container instead of leaving the install window
    // unshaped. Best-effort; metering below is the hard bound.
    if (n.limits) {
      try {
        const inspect = await dockerJson<Record<string, any>>(
          `/containers/${encodeURIComponent(created.Id)}/json`).catch(() => null);
        if (inspect) {
          const { pid, ip, ip6 } = containerPidIp(inspect);
          await applyEgressShaping({
            name: n.name, mbps: n.limits.egressMbps, pid, ip, ip6,
            capability: await egressCapability(),
          }).catch(() => null);
        }
      } catch { /* shaping best-effort; meter still charges */ }
    }
    const waited = await dockerJson<{ StatusCode?: number }>(
      `/containers/${encodeURIComponent(created.Id)}/wait`,
      { method: 'POST' },
      config.pullTimeoutMs,
    );
    if (waited?.StatusCode !== 0) {
      const logRes = await docker(`/containers/${encodeURIComponent(created.Id)}/logs?stdout=1&stderr=1&tail=50`)
        .catch(() => null);
      let tail = '';
      if (logRes) {
        const { bytes } = await readCapped(logRes, 8192);
        tail = new TextDecoder().decode(demuxDockerLogs(bytes)).trim().slice(-500);
      }
      throw new AgentError(502, `egg install script failed (exit ${waited?.StatusCode ?? 'unknown'})${tail ? `: ${tail}` : ''}`);
    }
  } finally {
    // Round5: meter the installer's lifetime counters into the
    // monthly egress quota before deleting it (see chargeEgressBytes).
    // Stats unavailable -> charge elapsed x tier rate (capped 5 min),
    // never free.
    if (n.limits) {
      try {
        const now = Date.now();
        const raw = await dockerJson<Record<string, any>>(
          `/containers/${encodeURIComponent(created.Id)}/stats?stream=false`, undefined, 10_000,
        ).catch(() => null);
        const stats = raw ? computeStats(raw) : null;
        const fallback = egressResetMinimumBytes(n.limits.egressMbps, installStartedAt, now);
        const state = readEgressState(n.name) ?? freshEgressState({
          name: n.name, mbps: n.limits.egressMbps,
          quotaGb: n.limits.egressQuotaGbPerMonth,
          cycleAnchorDay: n.limits.egressCycleAnchorDay, now,
        });
        writeEgressState(chargeEgressBytes(state, {
          txBytes: stats ? Number(stats.networkTxBytes ?? 0) : fallback,
          rxBytes: stats ? Number(stats.networkRxBytes ?? 0) : fallback,
        }, now));
      } catch { /* metering best-effort; never mask the install result */ }
    }
    await dockerJson(`/containers/${encodeURIComponent(created.Id)}?force=1&v=0`, { method: 'DELETE' }, 30_000)
      .catch(() => {});
  }
}

/* M3/M4: per-server async mutex. Create/delete/power/resource changes and
   file mutations for one server serialize, so a provisioning retry cannot
   race the original create (orphan cleanup deleting the winner), delete
   cannot rm -rf under a running install, and parallel uploads cannot each
   pass the disk-quota check against the same baseline. */
const serverLocks = new Map<string, Promise<unknown>>();
/* Queue bound: the chain was unbounded, so spamming panel actions
   for one server (each queued closure retains its parsed body, and
   a queued restore retains its socket) grew agent memory without
   limit behind one long operation (install waits up to the pull
   timeout). Reject past the cap with 429 backpressure instead.
   Internal enforcement (disk-quota stop) bypasses the cap so tenant
   spam cannot starve it out of the queue entirely. */
export const MAX_SERVER_LOCK_QUEUE = 64;
const serverLockDepth = new Map<string, number>();
export function withServerLock<T>(
  name: string,
  fn: () => Promise<T> | T,
  opts: { bypassQueueCap?: boolean } = {},
): Promise<T> {
  const key = name.slice(0, 64);
  const depth = serverLockDepth.get(key) ?? 0;
  if (!opts.bypassQueueCap && depth >= MAX_SERVER_LOCK_QUEUE) {
    return Promise.reject(new AgentError(
      429, 'too many queued operations for this server; retry shortly'));
  }
  serverLockDepth.set(key, depth + 1);
  const previous = serverLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tracked = run.catch(() => {});
  serverLocks.set(key, tracked);
  void tracked.finally(() => {
    if (serverLocks.get(key) === tracked) serverLocks.delete(key);
    const remaining = (serverLockDepth.get(key) ?? 1) - 1;
    if (remaining <= 0) serverLockDepth.delete(key);
    else serverLockDepth.set(key, remaining);
  });
  return run;
}

async function createServer(raw: unknown): Promise<Response> {
  const n = normalizeCreateInput(raw);
  if (youkiMode()) return createYoukiServer(n);
  await pullImage(n.image);

  const dir = serverDir(n.name);
  try {
    const lst = fs.lstatSync(dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new AgentError(403, 'server directory exists and is not a directory');
    }
  } catch (error) {
    if (error instanceof AgentError) throw error;
    fs.mkdirSync(dir, { recursive: true });
  }
  // Egg file templates (eula.txt, ...): create only when missing so a
  // reinstall with kept files never clobbers customer edits. Written via
  // the fd-anchored file API so a planted symlink cannot redirect them.
  for (const [tplPath, content] of Object.entries(n.templates)) {
    try {
      writeFileWithin(dir, tplPath, new TextEncoder().encode(substituteTemplate(content, n.env, n.ports[0]?.containerPort)), {
        exclusive: true,
        containWithin: config.dataDir,
      });
    } catch { /* a bad/existing template path must not fail provisioning */ }
  }
  const existingMeta = readMeta(n.name);
  writeMeta({
    name: n.name,
    eggId: n.eggId,
    image: n.image,
    resources: n.resources,
    ports: n.ports,
    fileDenylist: n.fileDenylist,
    stopCommand: n.stopCommand,
    createdAt: existingMeta?.createdAt ?? Date.now(),
    ...(n.limits ? {
      egress: {
        mbps: n.limits.egressMbps,
        quotaGb: n.limits.egressQuotaGbPerMonth,
        cycleAnchorDay: n.limits.egressCycleAnchorDay,
      },
    } : {}),
  });

  // Dedicated bridge per server so customers cannot see each other.
  // 409 = reuse the existing network; any other failure aborts instead of
  // silently falling back to the shared default bridge (isolation loss).
  const networkName = `mica-${n.name}`;
  let networkCreated = false;
  try {
    await dockerJson('/networks/create', {
      method: 'POST',
      body: JSON.stringify({ Name: networkName, Driver: 'bridge', Labels: { 'mica.managed': 'true', 'mica.server': n.name } }),
    }, 10_000);
    networkCreated = true;
  } catch (error) {
    if (!(error instanceof AgentError) || error.status !== 409) throw error;
  }
  const network = networkName;

  /* Bughunt8: code/tool containers (installer + main) run as uid
     10001, but the workspace was created root-owned — the app could
     not write data/, caches or logs at all (docs claimed the agent
     chowned; it never did). Hand the tree to the container uid.
     Bounded walk, symlinks not followed. */
  if (n.limits) {
    const [uid, gid] = n.limits.user.split(':').map((v) => Number(v));
    if (Number.isInteger(uid) && uid > 0) {
      let budget = 200_000;
      // Iterative + capped reads: recursion over a tenant tree could
      // stack-overflow on deep nesting, and readdirSync materialized
      // a whole huge directory before the budget was consulted.
      const chownStack: Array<{ target: string; depth: number }> = [{ target: dir, depth: 0 }];
      while (chownStack.length && budget > 0) {
        const { target, depth } = chownStack.pop()!;
        budget -= 1;
        try {
          const lst = fs.lstatSync(target);
          if (lst.isSymbolicLink()) continue;
          fs.lchownSync(target, uid, Number.isInteger(gid) && gid > 0 ? gid : uid);
          if (lst.isDirectory() && depth < 64) {
            const { names } = readDirNamesCapped(target, budget + 1);
            for (const entry of names) {
              chownStack.push({ target: path.join(target, entry), depth: depth + 1 });
            }
          }
        } catch { /* best-effort per entry; install surfaces real failures */ }
      }
    }
  }

  // Egg install script: run once (marker file) in a throwaway installer
  // container with the server dir at /mnt/server, before the main
  // container exists. A failed install fails provisioning loudly.
  if (n.install && !fs.existsSync(path.join(dir, INSTALL_MARKER))) {
    await runInstallScript(n, dir, network);
    // Bughunt54: marker write must not be best-effort. Without it the
    // next recreate re-runs install and silently changes the game
    // version; fail provisioning loudly instead.
    try {
      writeFileWithin(dir, INSTALL_MARKER, new TextEncoder().encode(new Date().toISOString()), {
        containWithin: config.dataDir,
      });
    } catch (error) {
      throw new AgentError(502, `egg install succeeded but the install marker could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  applyConfigFiles(n, dir);

  let containerId: string;
  const createContainer = () => dockerJson<{ Id: string }>(
    `/containers/create?name=${encodeURIComponent(`mica-${n.name}`)}`,
    { method: 'POST', body: JSON.stringify(buildContainerSpec(n, { serverDir: dir, networkName: network, diskQuota: config.diskQuota })) },
  );
  try {
    let created: { Id: string };
    try {
      created = await createContainer();
    } catch (error) {
      // Orphan from a previous partial attempt: only remove it when it is
      // one of ours (managed label for this server), then create fresh.
      if (!(error instanceof AgentError) || error.status !== 409) throw error;
      const orphan = await resolveManaged(n.name).catch(() => null);
      if (!orphan) throw error;
      await (isInterruptStopCommand(orphan.meta?.stopCommand) ? interruptContainer(orphan.id) : docker(`/containers/${encodeURIComponent(orphan.id)}/stop?t=5`, { method: 'POST' }, 20_000)).catch(() => {});
      await dockerJson(`/containers/${encodeURIComponent(orphan.id)}?force=1&v=0`, { method: 'DELETE' }, 30_000);
      created = await createContainer();
    }
    if (!created?.Id) throw new AgentError(502, 'Docker daemon did not return a container id');
    containerId = created.Id;
  } catch (error) {
    if (networkCreated) {
      await docker(`/networks/${encodeURIComponent(networkName)}`, { method: 'DELETE' }).catch(() => {});
    }
    throw error;
  }

  let running = false;
  if (n.start) {
    try {
      await dockerJson(`/containers/${encodeURIComponent(containerId)}/start`, { method: 'POST' });
      running = true;
    } catch (error) {
      // Container exists; hand the id back so the panel can retry/delete.
      return json({
        error: error instanceof Error ? error.message : 'container start failed',
        id: containerId,
        name: n.name,
      }, 502);
    }
  }

  const inspect = await dockerJson<Record<string, any>>(`/containers/${encodeURIComponent(containerId)}/json`)
    .catch(() => ({} as Record<string, any>));
  // Code/tool: seed accounting + apply egress shaping (best-effort; a
  // shaping failure is recorded in state, never fails provisioning).
  let egress: ReturnType<typeof egressReport> | null = null;
  if (n.limits) {
    const managed: ManagedServer = {
      id: containerId, name: n.name, dir, meta: readMeta(n.name), inspect,
    };
    const state = running
      ? await applyEgressForServer(managed).catch(() => null)
      : loadOrCreateEgressState(managed);
    if (state) egress = egressReport(state);
  }
  return json({
    id: containerId,
    name: n.name,
    egg: n.eggId,
    image: n.image,
    running,
    network,
    resources: n.resources,
    diskQuotaEnforced: diskQuotaEnforcedFor(n.resources.diskMb),
    egress,
    // Requested order (primary first), not numeric: the panel picks the
    // first published host port as the service's main port.
    ports: (() => {
      const inspected = parseInspectPorts(inspect);
      const ordered = n.ports.flatMap((spec) => {
        const found = inspected.find((port) => port.containerPort === spec.containerPort && port.protocol === spec.protocol);
        return found ? [found] : [];
      });
      return ordered.length ? ordered : inspected;
    })(),
  }, 201);
}


/** youki backend create: same egg normalization/templates/meta as the
 *  Docker path, but the image is the prepared rootfs (no pull), the
 *  installer and server run as OCI bundles via the youki CLI, and
 *  ports are host ports in host-network mode (VM degradation) or
 *  DNAT-published from an isolated netns on a real root node.
 *  Code/tool limits are refused until egress accounting exists for
 *  this backend; game CPU/RAM/pids limits are enforced via cgroup
 *  v2 whenever the node probe proves it, else reported degraded. */
async function createYoukiServer(n: NormalizedCreate): Promise<Response> {
  if (n.limits) {
    throw new AgentError(400, 'youki backend does not support code/tool limits (no cgroup enforcement); use the Docker backend');
  }
  youki(); // validates rootfs config early
  const isolated = config.youkiNetwork === 'isolated';
  assertYoukiNetworkAllowed(isolated ? 'isolated' : 'host', config.soldServices);
  if (isolated && !canIsolateNetwork(nodeCaps())) {
    throw new AgentError(500,
      `isolated network required but node cannot: ${nodeCaps().degraded.join('; ')}`);
  }
  if (config.youkiCgroup === 'required' && !canEnforceCgroup(nodeCaps())) {
    throw new AgentError(500,
      `cgroup limits required but node cannot enforce: ${nodeCaps().degraded.join('; ')}`);
  }
  const existingMeta = readMeta(n.name);
  // Bughunt58: unique assigned host ports (isolated) / loud clash
  // failure (host mode), persisted in meta below.
  const allocatedPorts = allocateYoukiHostPorts(n.ports, {
    isolated,
    taken: takenHostPorts(n.name),
    previous: existingMeta?.ports,
  });
  const networkIndex = isolated ? youkiIpam().allocate(n.name) : undefined;
  const plan = isolated && networkIndex
    ? planNetwork(n.name, networkIndex, allocatedPorts.map((port) => ({
      containerPort: port.containerPort,
      hostPort: port.hostPort ?? port.containerPort,
      protocol: port.protocol,
    })))
    : null;
  const dir = serverDir(n.name);
  try {
    const lst = fs.lstatSync(dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new AgentError(403, 'server directory exists and is not a directory');
    }
  } catch (error) {
    if (error instanceof AgentError) throw error;
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const [tplPath, content] of Object.entries(n.templates)) {
    try {
      writeFileWithin(dir, tplPath, new TextEncoder().encode(substituteTemplate(content, n.env, n.ports[0]?.containerPort)), {
        exclusive: true, containWithin: config.dataDir,
      });
    } catch { /* template must not fail provisioning */ }
  }
  writeMeta({
    name: n.name, eggId: n.eggId, image: n.image, resources: n.resources,
    ports: allocatedPorts, fileDenylist: n.fileDenylist, stopCommand: n.stopCommand,
    createdAt: existingMeta?.createdAt ?? Date.now(),
    desiredRunning: n.start,
    runtime: {
      backend: 'youki', startup: n.startup, env: n.env,
      networkMode: isolated ? 'isolated' : 'host',
      networkIndex, containerIp: plan?.containerIp,
      limitsEnforced: config.youkiCgroup !== 'off' && canEnforceCgroup(nodeCaps()),
    },
  });
  // Egg install script once (marker), installer bundle at /mnt/server.
  if (n.install && !fs.existsSync(path.join(dir, INSTALL_MARKER))) {
    const installBundle = path.join(config.dataDir, '.youki', n.name, 'install-bundle');
    const installLog = path.join(config.dataDir, '.youki', n.name, 'install.log');
    if (plan) await applyNetwork(plan, config.youkiWanIface);
    writeBundle(installBundle, youkiBundleOpts(
      n.name, dir, '/mnt/server', '/mnt/server',
      [resolveEntrypoint(config.youkiRootfs, n.install.entrypoint), '-c', n.install.script], installerEnv(n.env),
      { networkNamespace: plan?.netns },
    ));
    let code: number;
    try {
      code = await youki().runForeground(
        `${youkiId(n.name)}-install`, installBundle, installLog, config.pullTimeoutMs);
    } catch (error) {
      throw new AgentError(502, error instanceof Error ? error.message : 'youki installer failed');
    }
    if (code !== 0) {
      const tail = youki().logTail(installLog, 50).slice(-500);
      throw new AgentError(502, `egg install script failed (exit ${code})${tail ? `: ${tail}` : ''}`);
    }
    try {
      writeFileWithin(dir, INSTALL_MARKER, new TextEncoder().encode(new Date().toISOString()), {
        containWithin: config.dataDir,
      });
    } catch (error) {
      throw new AgentError(502, `egg install succeeded but the install marker could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  applyConfigFiles(n, dir);
  let running = false;
  if (n.start) {
    const server = await resolveYouki(n.name);
    await startYoukiServer(server);
    running = true;
  } else if (plan) {
    await teardownNetwork(plan).catch(() => null);
  }
  return json({
    id: youkiId(n.name), name: n.name, egg: n.eggId, image: n.image,
    running, network: isolated ? 'isolated' : 'host', runtime: 'youki',
    containerIp: plan?.containerIp ?? null,
    limitsEnforced: config.youkiCgroup !== 'off' && canEnforceCgroup(nodeCaps()),
    degraded: nodeCaps().degraded,
    resources: n.resources, diskQuotaEnforced: diskQuotaEnforcedFor(n.resources.diskMb), egress: null,
    ports: allocatedPorts.map((port) => ({
      containerPort: port.containerPort, protocol: port.protocol,
      hostPort: port.hostPort ?? port.containerPort,
    })),
  }, 201);
}

/**
 * Đợt 24: delete-by-name ownership proof for the youki fallback.
 * A meta file alone is not proof: it must name THIS server and carry
 * the youki runtime snapshot (a Docker-era meta, or a meta planted
 * for another name, must not authorize removing a youki container
 * that happens to share the name). Exported for tests.
 */
export function youkiDeleteOwnershipOk(
  meta: ServerMeta | null, name: string,
): boolean {
  return Boolean(meta && meta.name === name
    && meta.runtime?.backend === 'youki');
}

async function deleteServer(idOrName: string, keepFiles: boolean): Promise<Response> {
  if (youkiMode()) {
    const server = await resolveYouki(idOrName).catch(() => null);
    const name = server?.name ?? idOrName.replace(/^mica-/, '');
    if (!NAME_RE.test(name)) throw new AgentError(404, 'server not found');
    const meta = server?.meta ?? readMeta(name);
    if (!youkiDeleteOwnershipOk(meta, name)) {
      throw new AgentError(404, 'server not found');
    }
    if (server) await stopYoukiServer(server, true).catch(() => false);
    /* Only remove youki containers whose bundle dir is ours: without
       it, mica-<name> may be a foreign container sharing the name. */
    if (fs.existsSync(youkiBundleDir(name))) {
      await youki().remove(youkiId(name)).catch(() => null);
    }
    if (fs.existsSync(path.join(config.dataDir, '.youki', name, 'install-bundle'))) {
      await youki().remove(`${youkiId(name)}-install`).catch(() => null);
    }
    fs.rmSync(path.join(config.dataDir, '.youki', name), { recursive: true, force: true });
    youkiIpam().release(name);
    if (!keepFiles) {
      fs.rmSync(serverDir(name), { recursive: true, force: true });
      fs.rmSync(metaPath(name), { force: true });
    } else if (server?.meta) {
      // Kept-files delete must not be resurrected by the restore sweep.
      setDesiredRunning(server, false);
    }
    youkiRestartTimes.delete(name);
    lastDiskSamples.delete(name);
    return json({ ok: true, name, filesKept: keepFiles });
  }
  let server: ManagedServer | null = null;
  try {
    server = await resolveManaged(idOrName);
  } catch (error) {
    // Container already gone (manual docker rm): still allow cleaning up
    // files/network when addressed by server name with known metadata.
    if (!(error instanceof AgentError) || error.status !== 404 || !NAME_RE.test(idOrName)) throw error;
    if (!readMeta(idOrName)) throw error;
  }
  const name = server?.name ?? idOrName;
  if (server) {
    // Final counter sample before the container (and its counters) go
    // away; the .egress state file is kept across delete/recreate so a
    // reinstall cannot reset the monthly quota meter.
    await sampleEgress(server, Date.now(), true).catch(() => null);
    await (isInterruptStopCommand(server.meta?.stopCommand) ? interruptContainer(server.id) : docker(`/containers/${encodeURIComponent(server.id)}/stop?t=10`, { method: 'POST' }, 20_000)).catch(() => {});
    await dockerJson(`/containers/${encodeURIComponent(server.id)}?force=1&v=0`, { method: 'DELETE' })
      .catch((error: unknown) => {
        if (!(error instanceof AgentError) || error.status !== 404) throw error;
      });
  }
  if (server) await removeEgressForServer(server).catch(() => {});
  await docker(`/networks/${encodeURIComponent(`mica-${name}`)}`, { method: 'DELETE' }).catch(() => {});
  if (!keepFiles) {
    fs.rmSync(serverDir(name), { recursive: true, force: true });
    fs.rmSync(metaPath(name), { force: true });
  }
  return json({ ok: true, name, filesKept: keepFiles });
}

/** Pterodactyl convention: stopCommand "^C" means "interrupt the process",
 *  not the two literal characters. Sending it to a pipe stdin does nothing
 *  (no TTY to turn it into SIGINT), so stop/restart burned the full 10s
 *  grace wait on every ^C egg (24 of them) before Docker stop. Treat ^C as
 *  interrupt: skip the stdin grace and let Docker stop (SIGTERM, t=10)
 *  do the interrupting. Found by local provisioning test 2026-12-26. */
export function isInterruptStopCommand(stopCommand: string | undefined): boolean {
  return /^(\^c\s*)+$/i.test((stopCommand ?? '').trim());
}

/** Wait until the container exits (or the grace runs out). */
async function waitForContainerExit(id: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const inspect = await dockerJson<Record<string, any>>(
      `/containers/${encodeURIComponent(id)}/json`, undefined, 5_000,
    ).catch(() => null);
    if (!inspect || record(inspect.State).Running !== true) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Graceful interrupt for ^C eggs (bughunt14 M3): SIGINT first — that is
 * what Pterodactyl ^C means and what these games save on — wait for exit,
 * and only then fall back to Docker stop (SIGTERM, then SIGKILL at t=10).
 * Works for existing containers created before StopSignal was set.
 */
async function interruptContainer(id: string): Promise<void> {
  const res = await docker(`/containers/${encodeURIComponent(id)}/kill?signal=SIGINT`, { method: 'POST' }, 10_000);
  if (res.status === 404) throw new AgentError(404, 'container not found');
  if (!res.ok && res.status !== 304 && res.status !== 409) {
    const { bytes } = await readCapped(res, 8192);
    throw new AgentError(502, `interrupt failed (${res.status}): ${new TextDecoder().decode(bytes).slice(0, 200)}`);
  }
  if (await waitForContainerExit(id, 10_000)) return;
  await powerContainer(id, 'stop');
}

/** Power a managed server. Stop/restart first sends the egg stopCommand
 *  to the console stdin (graceful world save) and waits up to 10s for the
 *  process to exit before falling back to Docker stop (SIGTERM).
 *  "^C" stopCommands skip the stdin step (see isInterruptStopCommand). */
async function powerServer(server: ManagedServer, action: string): Promise<Response> {
  if (!['start', 'stop', 'restart', 'kill'].includes(action)) {
    throw new AgentError(400, 'action must be start|stop|restart|kill');
  }
  // F1: a server stopped by the disk sampler (or downgraded under its
  // usage) must not simply be started again to keep filling the node;
  // file deletion works while stopped.
  if (action === 'start' || action === 'restart') {
    const sample = measureDiskQuota(server);
    if (sample?.overQuota) {
      throw new AgentError(413,
        `disk quota exceeded (${sample.diskMb}MB plan, ${sample.entries} entries); delete files before starting`);
    }
  }
  if (youkiMode()) {
    // Bughunt54: record desired state first so a crash during the
    // action still restores to what the customer asked for; explicit
    // stop/kill (panel, auto-sleep, session end) must not resurrect.
    setDesiredRunning(server, action === 'start' || action === 'restart');
    if (action === 'start') await startYoukiServer(server);
    else if (action === 'stop') await stopYoukiServer(server, true);
    else if (action === 'kill') {
      await youki().kill(youkiId(server.name), 'KILL').catch(() => null);
      await youki().waitExit(youkiId(server.name), 5_000);
    } else { // restart
      await stopYoukiServer(server, true);
      await startYoukiServer(server);
    }
    return json({ ok: true, action });
  }
  const stopCommand = server.meta?.stopCommand?.trim();
  const running = record(server.inspect.State).Running === true;
  // F6: sample counters BEFORE the graceful stop: after the process
  // exits the Docker counters are gone and the tail traffic since the
  // last sweep would be lost (then look like an unexplained reset).
  if ((action === 'stop' || action === 'kill' || action === 'restart') && running) {
    await sampleEgress(server, Date.now(), true).catch(() => null);
  }
  let gracefullyStopped = false;
  if ((action === 'stop' || action === 'restart') && running && isInterruptStopCommand(stopCommand)) {
    // ^C egg: SIGINT + grace + Docker-stop fallback (M3). Every caller
    // (panel stop/restart, auto-sleep, backup, session end) funnels here.
    await interruptContainer(server.id);
    gracefullyStopped = true;
  } else if ((action === 'stop' || action === 'restart') && stopCommand && running) {
    try {
      await sendCommand(server, stopCommand);
      gracefullyStopped = await waitForContainerExit(server.id, 10_000);
    } catch { /* fall through to Docker stop */ }
  }
  if (action === 'stop' || action === 'kill' || action === 'restart') {
    await sampleEgress(server, Date.now(), true).catch(() => null);
  }
  if (action === 'restart') {
    if (!gracefullyStopped) await powerContainer(server.id, 'stop').catch(() => {});
    const started = await powerContainer(server.id, 'start');
    await reapplyEgressAfterStart(server.id);
    return started;
  }
  if (action === 'stop' && gracefullyStopped) {
    await removeEgressForServer(server).catch(() => {});
    return json({ ok: true, action });
  }
  const result = await powerContainer(server.id, action);
  if (action === 'start') await reapplyEgressAfterStart(server.id);
  if (action === 'stop' || action === 'kill') await removeEgressForServer(server).catch(() => {});
  return result;
}

async function reapplyEgressAfterStart(id: string): Promise<void> {
  try {
    const fresh = await resolveManaged(id);
    if (record(fresh.inspect.State).Running === true) await applyEgressForServer(fresh);
  } catch { /* shaping is best-effort; sweep reconciles within a minute */ }
}

async function powerContainer(id: string, action: string): Promise<Response> {
  if (!['start', 'stop', 'restart', 'kill'].includes(action)) {
    throw new AgentError(400, 'action must be start|stop|restart|kill');
  }
  const query = action === 'stop' || action === 'restart' ? '?t=10' : '';
  const res = await docker(`/containers/${encodeURIComponent(id)}/${action}${query}`, { method: 'POST' }, 30_000);
  if (res.status === 404) throw new AgentError(404, 'container not found');
  if (!res.ok && res.status !== 304) {
    const { bytes } = await readCapped(res, 8192);
    throw new AgentError(502, `power ${action} failed (${res.status}): ${new TextDecoder().decode(bytes).slice(0, 200)}`);
  }
  return json({ ok: true, action });
}

async function containerLogs(server: ManagedServer, tailParam: string | null): Promise<Response> {
  const tail = Math.min(1000, Math.max(1, Number(tailParam ?? 200) || 200));
  if (youkiMode()) {
    const text = youki().logTail(youkiLogFile(server.name), tail);
    return new Response(text.slice(-MAX_LOG_BYTES), {
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  const id = server.id;
  const res = await docker(`/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&tail=${tail}`);
  if (res.status === 404) throw new AgentError(404, 'container not found');
  if (!res.ok) throw new AgentError(502, `logs failed (${res.status})`);
  // Read with headroom for frame headers, demux, then cap the tail.
  const { bytes } = await readCapped(res, MAX_LOG_BYTES * 2);
  const plain = demuxDockerLogs(bytes);
  const capped = plain.slice(Math.max(0, plain.length - MAX_LOG_BYTES));
  return new Response(capped, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

async function serverStats(server: ManagedServer): Promise<Response> {
  const running = record(server.inspect.State).Running === true;
  const disk = diskSampleForStats(server);
  const diskFields = {
    diskUsedBytes: disk?.bytes ?? null,
    diskEntries: disk?.entries ?? null,
    diskQuotaBytes: disk?.quotaBytes ?? 0,
    diskInodeLimit: disk?.inodeLimit ?? 0,
    diskOverQuota: disk?.overQuota ?? false,
    diskQuotaEnforced: diskQuotaEnforcedFor(server.meta?.resources.diskMb ?? 0),
  };
  if (!running) {
    return json({
      running: false, cpuPercent: 0, onlineCpus: 0, memoryUsedBytes: 0,
      memoryLimitBytes: server.meta ? server.meta.resources.ramMb * 1024 * 1024 : 0,
      memoryPercent: 0, networkRxBytes: 0, networkTxBytes: 0, networks: {}, pids: 0,
      ...diskFields,
    });
  }
  if (youkiMode()) {
    const stats = await youki().stats(youkiId(server.name));
    const limit = server.meta ? server.meta.resources.ramMb * 1024 * 1024 : 0;
    return json({
      running: true, runtime: 'youki', pid: stats.pid,
      cpuPercent: 0, cpuSeconds: Math.round(stats.cpuSeconds * 100) / 100,
      onlineCpus: 0, memoryUsedBytes: stats.rssBytes,
      memoryLimitBytes: limit,
      memoryLimitEnforced: config.youkiCgroup !== 'off' && canEnforceCgroup(nodeCaps()),
      memoryPercent: limit ? Math.round((stats.rssBytes / limit) * 10000) / 100 : 0,
      networkRxBytes: 0, networkTxBytes: 0, networks: {}, pids: stats.pids,
      ...diskFields,
    });
  }
  const raw = await dockerJson<Record<string, any>>(
    `/containers/${encodeURIComponent(server.id)}/stats?stream=false`, undefined, 10_000,
  );
  return json({ running: true, ...computeStats(raw), ...diskFields });
}


/* ------------------------------------------------------------------ */
/* Egress shaping + monthly byte accounting (code/tool line)           */
/*                                                                     */
/* Shaping: container egress arrives on the host veth as ingress, so   */
/* HTB cannot queue it there directly. Primary path redirects veth     */
/* ingress to a per-container IFB device and shapes with HTB+fq_codel  */
/* on the IFB (real queueing, burst = 100ms of rate). Fallback when    */
/* tc/IFB is unavailable: nftables `limit rate over … drop` policer    */
/* per container IP in the forward chain (drops instead of queues).    */
/* Both need host privileges, so shaping is behind                     */
/* MICA_AGENT_EGRESS_SHAPING=1 (default off) + capability detection;   */
/* every failure is a recorded no-op reason, never a lifecycle error,  */
/* and the panel's reactive sampler remains the fallback enforcer.     */
/*                                                                     */
/* Accounting: Docker stats TX/RX counters are sampled (lifecycle,     */
/* 60s sweep, on-read) and accumulated into a per-server state file    */
/* under .egress/, surviving container recreate + agent restart. The   */
/* monthly period is anchored to the service cycle day (1..28,         */
/* Asia/Ho_Chi_Minh). The panel pulls GET /v1/servers/:id/egress and   */
/* pushes throttle/restore via POST …/egress.                          */
/*                                                                     */
/* All host commands are argv arrays via execFile — no shell anywhere. */
/* Every interpolated value (iface, ip, rate, pid, name) is validated  */
/* against a strict pattern/range before it can reach a command.       */
/* ------------------------------------------------------------------ */

export type EgressExec = (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

const defaultEgressExec: EgressExec = (argv) => new Promise((resolve) => {
  execFile(argv[0], argv.slice(1), { timeout: 5_000, maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
    const code = error && typeof (error as { code?: unknown }).code === 'number'
      ? (error as { code: number }).code
      : error ? 1 : 0;
    resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? (error?.message ?? '')) });
  });
});

export interface EgressCapability {
  /** Shaping can be attempted (flag on + tools + CAP_NET_ADMIN). */
  available: boolean;
  /** 'ok' | 'disabled' | 'missing-tc' | 'missing-ip' | 'missing-nsenter' |
   *  'no-cap-net-admin' | 'nft-only' — recorded verbatim in state/panel. */
  reason: string;
  tc: boolean;
  nft: boolean;
}

const CAP_NET_ADMIN_BIT = 12n;

export function hasCapNetAdmin(capEffHex: string): boolean {
  try {
    return (BigInt(`0x${capEffHex.trim() || '0'}`) & (1n << CAP_NET_ADMIN_BIT)) !== 0n;
  } catch {
    return false;
  }
}

function readCapEff(): string {
  try {
    const status = fs.readFileSync('/proc/self/status', 'utf8');
    return /^CapEff:\s*([0-9a-fA-F]+)/m.exec(status)?.[1] ?? '';
  } catch {
    return '';
  }
}

/** Capability detection with injected exec/capability for tests. tc path
 *  needs tc+ip+nsenter (veth discovery); nft path needs nft only, so a
 *  node without iproute2 can still police via nft ('nft-only'). */
export async function detectEgressCapability(deps: {
  enabled: boolean;
  exec?: EgressExec;
  capEffHex?: string;
}): Promise<EgressCapability> {
  if (!deps.enabled) return { available: false, reason: 'disabled', tc: false, nft: false };
  const exec = deps.exec ?? defaultEgressExec;
  if (!hasCapNetAdmin(deps.capEffHex ?? readCapEff())) {
    return { available: false, reason: 'no-cap-net-admin', tc: false, nft: false };
  }
  const probe = async (argv: string[]) => {
    try { return (await exec(argv)).code === 0; } catch { return false; }
  };
  const [tc, ip, nsenter, nft] = await Promise.all([
    probe(['tc', '-Version']),
    probe(['ip', '-Version']),
    probe(['nsenter', '--version']),
    probe(['nft', '--version']),
  ]);
  if (tc && ip && nsenter) return { available: true, reason: 'ok', tc: true, nft };
  if (nft) return { available: true, reason: 'nft-only', tc: false, nft: true };
  const reason = !tc ? 'missing-tc' : !ip ? 'missing-ip' : 'missing-nsenter';
  return { available: false, reason, tc, nft };
}

let capabilityCache: { at: number; value: EgressCapability } | null = null;
async function egressCapability(): Promise<EgressCapability> {
  if (capabilityCache && Date.now() - capabilityCache.at < 60_000) return capabilityCache.value;
  const value = await detectEgressCapability({ enabled: config.egressShaping });
  capabilityCache = { at: Date.now(), value };
  return value;
}

const IFACE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$/;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export function validateEgressMbps(value: unknown, max = 1000): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new AgentError(400, `egress mbps must be an integer 1..${max}`);
  }
  return n;
}

function assertIface(iface: string): string {
  if (!IFACE_RE.test(iface)) throw new AgentError(400, `invalid interface name: ${iface.slice(0, 32)}`);
  return iface;
}

function assertIpv4(ip: string): string {
  if (!IPV4_RE.test(ip) || ip.split('.').some((o) => Number(o) > 255)) {
    throw new AgentError(400, `invalid IPv4 address: ${ip.slice(0, 32)}`);
  }
  return ip;
}

/** Stable short hash so IFB/chain names stay within kernel limits
 *  (IFNAMSIZ 15) and never contain caller-controlled text. */
export function egressNameHash(name: string): string {
  if (!NAME_RE.test(name)) throw new AgentError(400, 'invalid server name');
  // 44-bit (L9): 32-bit birthday collisions would share shaping between
  // containers; 11 hex chars still fits IFNAMSIZ with the mifb prefix.
  return createHash('sha256').update(name).digest('hex').slice(0, 11);
}

/** Pre-bughunt5 32-bit hash, only for cleaning up legacy IFB/nft names. */
export function egressNameHashLegacy(name: string): string {
  if (!NAME_RE.test(name)) throw new AgentError(400, 'invalid server name');
  return createHash('sha256').update(name).digest('hex').slice(0, 8);
}

export const ifbNameFor = (name: string) => `mifb${egressNameHash(name)}`;
export const nftChainFor = (name: string) => `c_${egressNameHash(name)}`;

/** tc HTB command sequence for one container. Burst/cburst = 100ms of
 *  rate (min 32kbit) so short bot bursts are not strangled.
 *  Round5: both directions are shaped — container TX via the IFB
 *  redirect, container RX (ingress flood / download abuse) via an HTB
 *  root qdisc on the host veth, whose egress is the container's RX. */
export function buildTcApplyCommands(input: { veth: string; ifb: string; mbps: number }): string[][] {
  const veth = assertIface(input.veth);
  const ifb = assertIface(input.ifb);
  const mbps = validateEgressMbps(input.mbps);
  const burstKbit = Math.max(32, Math.round(mbps * 100));
  const htbClass = (dev: string, parent: string, classid: string) => [
    'tc', 'class', 'replace', 'dev', dev, 'parent', parent, 'classid', classid, 'htb',
    'rate', `${mbps}mbit`, 'ceil', `${mbps}mbit`, 'burst', `${burstKbit}kbit`, 'cburst', `${burstKbit}kbit`,
  ];
  return [
    ['ip', 'link', 'add', 'dev', ifb, 'type', 'ifb'],
    ['ip', 'link', 'set', 'dev', ifb, 'up'],
    ['tc', 'qdisc', 'replace', 'dev', veth, 'handle', 'ffff:', 'ingress'],
    ['tc', 'filter', 'replace', 'dev', veth, 'parent', 'ffff:', 'protocol', 'all',
      'u32', 'match', 'u32', '0', '0', 'action', 'mirred', 'egress', 'redirect', 'dev', ifb],
    ['tc', 'qdisc', 'replace', 'dev', ifb, 'root', 'handle', '1:', 'htb', 'default', '10'],
    htbClass(ifb, '1:', '1:10'),
    ['tc', 'qdisc', 'replace', 'dev', ifb, 'parent', '1:10', 'handle', '10:', 'fq_codel'],
    // RX direction: host -> container.
    ['tc', 'qdisc', 'replace', 'dev', veth, 'root', 'handle', '2:', 'htb', 'default', '20'],
    htbClass(veth, '2:', '2:20'),
    ['tc', 'qdisc', 'replace', 'dev', veth, 'parent', '2:20', 'handle', '20:', 'fq_codel'],
  ];
}

export function buildTcRemoveCommands(input: { veth?: string | null; ifb: string }): string[][] {
  const ifb = assertIface(input.ifb);
  const commands: string[][] = [];
  if (input.veth) {
    commands.push(['tc', 'qdisc', 'del', 'dev', assertIface(input.veth), 'ingress']);
    commands.push(['tc', 'qdisc', 'del', 'dev', assertIface(input.veth), 'root']);
  }
  commands.push(['ip', 'link', 'del', 'dev', ifb]);
  return commands;
}

/** Round5 destination guard: a code/bot container has no legitimate
 *  reason to reach the node's LAN, other tenants' private space, the
 *  cloud metadata endpoint (169.254.169.254), link-local/CGNAT/
 *  documentation/multicast ranges, or to send direct SMTP on port 25
 *  (spam; authenticated submission on 465/587 stays available).
 *  Before this, shaping only capped rate — a 2 Mbps Free bot could
 *  port-scan the LAN, hit metadata, and burn the node IP's mail
 *  reputation within quota. DNS to a public resolver stays allowed
 *  (Docker's embedded 127.0.0.11 resolver never leaves the netns). */
export const EGRESS_GUARD_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
] as const;
export const EGRESS_GUARD_V6 = [
  '::/128', '::1/128', '::ffff:0:0/96', '64:ff9b::/96', '100::/64',
  '2001:db8::/32', 'fc00::/7', 'fe80::/10', 'ff00::/8',
] as const;

export const nftGuardChainFor = (name: string) => `g_${egressNameHash(name)}`;
export const nftRxChainFor = (name: string) => `r_${egressNameHash(name)}`;

/** Guard drop rules for one per-container chain (shared by the nft
 *  policer chain and the tc-path guard-only chain). */
function nftGuardRules(chain: string): string[][] {
  return [
    ['nft', 'add', 'rule', 'inet', 'mica_egress', chain,
      'ip', 'daddr', '{',
      ...EGRESS_GUARD_V4.map((prefix, i) => (i < EGRESS_GUARD_V4.length - 1 ? `${prefix},` : prefix)),
      '}', 'drop'],
    ['nft', 'add', 'rule', 'inet', 'mica_egress', chain,
      'ip6', 'daddr', '{',
      ...EGRESS_GUARD_V6.map((prefix, i) => (i < EGRESS_GUARD_V6.length - 1 ? `${prefix},` : prefix)),
      '}', 'drop'],
    ['nft', 'add', 'rule', 'inet', 'mica_egress', chain,
      'tcp', 'dport', '25', 'drop'],
  ];
}

const nftBaseChains = (): string[][] => [
  ['nft', 'add', 'table', 'inet', 'mica_egress'],
  ['nft', 'add', 'chain', 'inet', 'mica_egress', 'forward',
    '{', 'type', 'filter', 'hook', 'forward', 'priority', '-10', ';', 'policy', 'accept', ';', '}'],
  // Container -> host/gateway traffic takes the input hook, never
  // forward; without this chain the guard/policer missed the host
  // itself (agent/panel ports on the gateway address).
  ['nft', 'add', 'chain', 'inet', 'mica_egress', 'input',
    '{', 'type', 'filter', 'hook', 'input', 'priority', '-10', ';', 'policy', 'accept', ';', '}'],
];

/** Guard-only nft install for the tc path (tc shapes rate, nft drops
 *  forbidden destinations). Jumps tagged mica-guard:<hash>. */
export function buildNftGuardCommands(input: { name: string; ip: string; ip6?: string | null }): string[][] {
  const chain = nftGuardChainFor(input.name);
  const ip = assertIpv4(input.ip);
  const tag = `"mica-guard:${egressNameHash(input.name)}"`;
  const jump = (base: string, family: string, addr: string) => [
    'nft', 'add', 'rule', 'inet', 'mica_egress', base,
    family, 'saddr', addr, 'jump', chain, 'comment', tag,
  ];
  return [
    ...nftBaseChains(),
    ['nft', 'add', 'chain', 'inet', 'mica_egress', chain],
    ['nft', 'flush', 'chain', 'inet', 'mica_egress', chain],
    ...nftGuardRules(chain),
    jump('forward', 'ip', ip),
    jump('input', 'ip', ip),
    ...(input.ip6 && /^[0-9a-fA-F:]+$/.test(input.ip6)
      ? [jump('forward', 'ip6', input.ip6), jump('input', 'ip6', input.ip6)]
      : []),
  ];
}

/** nft policer fallback. Per-container TX chain holds the destination
 *  guard + limit rule, RX chain its own limit (ingress flood), and
 *  tagged jump rules in the shared forward/input chains match the
 *  container IP by source (TX) and destination (RX). */
export function buildNftApplyCommands(input: { name: string; ip: string; ip6?: string | null; mbps: number }): string[][] {
  const chain = nftChainFor(input.name);
  const rxChain = nftRxChainFor(input.name);
  const ip = assertIpv4(input.ip);
  const mbps = validateEgressMbps(input.mbps);
  const bytesPerSec = Math.round((mbps * 1_000_000) / 8);
  const burstBytes = Math.max(16_384, Math.round(bytesPerSec / 10));
  const limitRule = (target: string) => [
    'nft', 'add', 'rule', 'inet', 'mica_egress', target,
    'limit', 'rate', 'over', `${bytesPerSec}`, 'bytes/second',
    'burst', `${burstBytes}`, 'bytes', 'drop',
  ];
  const tag = `"mica-egress:${egressNameHash(input.name)}"`;
  const jump = (base: string, family: string, dir: string, addr: string, target: string) => [
    'nft', 'add', 'rule', 'inet', 'mica_egress', base,
    family, dir, addr, 'jump', target, 'comment', tag,
  ];
  const ip6 = input.ip6 && /^[0-9a-fA-F:]+$/.test(input.ip6) ? input.ip6 : null;
  return [
    ...nftBaseChains(),
    ['nft', 'add', 'chain', 'inet', 'mica_egress', chain],
    ['nft', 'flush', 'chain', 'inet', 'mica_egress', chain],
    // Guard before limit: forbidden destinations drop regardless of rate.
    ...nftGuardRules(chain),
    limitRule(chain),
    ['nft', 'add', 'chain', 'inet', 'mica_egress', rxChain],
    ['nft', 'flush', 'chain', 'inet', 'mica_egress', rxChain],
    limitRule(rxChain),
    // Jump rules are (re)added by applyEgressShaping only when the
    // comment+address lookup shows them missing/stale, so re-apply
    // never stacks duplicates and an IP change replaces the old rule.
    jump('forward', 'ip', 'saddr', ip, chain),
    jump('input', 'ip', 'saddr', ip, chain),
    jump('forward', 'ip', 'daddr', ip, rxChain),
    ...(ip6 ? [
      jump('forward', 'ip6', 'saddr', ip6, chain),
      jump('input', 'ip6', 'saddr', ip6, chain),
      jump('forward', 'ip6', 'daddr', ip6, rxChain),
    ] : []),
  ];
}

export function buildNftRemoveCommands(input: { name: string; jumpHandle?: number | null }): string[][] {
  const commands: string[][] = [];
  if (input.jumpHandle !== null && input.jumpHandle !== undefined) {
    if (!Number.isInteger(input.jumpHandle) || input.jumpHandle < 0) {
      throw new AgentError(400, 'invalid nft rule handle');
    }
    commands.push(['nft', 'delete', 'rule', 'inet', 'mica_egress', 'forward', 'handle', String(input.jumpHandle)]);
  }
  for (const chain of [nftChainFor(input.name), nftRxChainFor(input.name), nftGuardChainFor(input.name)]) {
    commands.push(['nft', 'flush', 'chain', 'inet', 'mica_egress', chain]);
    commands.push(['nft', 'delete', 'chain', 'inet', 'mica_egress', chain]);
  }
  return commands;
}

/** All our jump rules in an `nft -a list chain` listing, with the
 *  address/direction/target each matches (M8: a rule left over from a
 *  previous container IP matches nothing and must be replaced). */
export function parseNftJumpRules(
  listing: string, name: string, legacy = false, tagPrefix = 'mica-egress',
): Array<{ handle: number; address: string | null; direction: string | null; target: string | null }> {
  // Closing quote matters: the legacy 8-char tag is a prefix of the
  // current 11-char tag and must not match current rules.
  const tag = `${tagPrefix}:${legacy ? egressNameHashLegacy(name) : egressNameHash(name)}"`;
  const rules: Array<{ handle: number; address: string | null; direction: string | null; target: string | null }> = [];
  for (const line of listing.split('\n')) {
    if (!line.includes(tag)) continue;
    const handle = /# handle (\d+)/.exec(line);
    if (!handle) continue;
    const match = /\bip6? (saddr|daddr) ([0-9a-fA-F.:]+)/.exec(line);
    const target = /\bjump (\S+)/.exec(line)?.[1] ?? null;
    rules.push({
      handle: Number(handle[1]),
      address: match?.[2] ?? null,
      direction: match?.[1] ?? null,
      target,
    });
  }
  return rules;
}

/** Find our jump-rule handle in `nft -a list chain inet mica_egress forward`. */
export function parseNftJumpHandle(listing: string, name: string): number | null {
  return parseNftJumpRules(listing, name)[0]?.handle ?? null;
}

/** Container eth0 peer index from `nsenter -t <pid> -n ip -o link show dev eth0`
 *  ("2: eth0@if7: <BROADCAST,…>"), then the host veth name for that index
 *  from `ip -o link show` ("7: vethabc123@if2: …"). */
export function parseEth0IfLink(output: string): number | null {
  const match = /^\d+:\s+eth0@if(\d+):/m.exec(output);
  return match ? Number(match[1]) : null;
}

export function parseHostIfaceByIndex(output: string, ifindex: number): string | null {
  if (!Number.isInteger(ifindex) || ifindex <= 0) return null;
  for (const line of output.split('\n')) {
    const match = /^(\d+):\s+([a-zA-Z0-9_.-]+)(?:@\S+)?:/.exec(line.trim());
    if (match && Number(match[1]) === ifindex && IFACE_RE.test(match[2])) return match[2];
  }
  return null;
}

export interface EgressShapingStatus {
  applied: boolean;
  /** 'tc-htb' | 'nft-limit' | null */
  method: string | null;
  rateMbps: number | null;
  /** Why shaping is not applied (capability/failure reason), '' when applied. */
  reason: string;
  veth: string | null;
  ifb: string | null;
  /** Container identity shaping was applied to (M3): a crash-restart
   *  changes pid/IP/veth, which the sweep compares to detect that the
   *  host rules now point at a dead veth / stale IP. Absent on state
   *  files written before bughunt5 (treated as unknown -> re-apply). */
  pid?: number | null;
  ip?: string | null;
  /** Round5: destination guard (private/metadata/SMTP-25 drop) live.
   *  Absent on pre-round5 state files (= unknown, sweep re-applies). */
  guard?: boolean;
  updatedAt: number;
}

/** M3: does persisted shaping still describe the live container? */
export function shapingNeedsReapply(
  shaping: EgressShapingStatus,
  identity: { pid: number | null; ip: string | null },
  desiredMbps: number,
): boolean {
  if (!shaping.applied) return true;
  if (shaping.rateMbps !== desiredMbps) return true;
  if (shaping.guard !== true) return true;
  if (!shaping.pid || shaping.pid !== identity.pid) return true;
  if (shaping.ip && identity.ip && shaping.ip !== identity.ip) return true;
  if (shaping.method === 'nft-limit' && shaping.ip !== identity.ip) return true;
  return false;
}

export interface EgressState {
  name: string;
  mbps: number;
  quotaGb: number;
  cycleAnchorDay: number;
  periodKey: string;
  periodStart: number;
  periodEnd: number;
  txBytesPeriod: number;
  rxBytesPeriod: number;
  lastTxCounter: number | null;
  lastRxCounter: number | null;
  lastSampleAt: number | null;
  /** Desired throttle rate (1 = quota exceeded) or null for full tier rate.
   *  Kept even when shaping is unavailable so enabling the flag later
   *  reconciles to the throttled rate, not the full rate. */
  throttledMbps: number | null;
  /** F6: unexplained counter resets seen this period (charged at the
   *  minimum below, never free). Absent on pre-F6 state files. */
  counterResets?: number;
  /** F6: next counter reset is explained (we sampled on clean
   *  stop/delete), so no minimum charge applies to it. */
  resetExpected?: boolean;
  shaping: EgressShapingStatus;
  updatedAt: number;
}

const VN_TZ = 'Asia/Ho_Chi_Minh';

/** Monthly period anchored to the service cycle day, in Vietnam time.
 *  Anchor is clamped to 1..28 so every month has the day. Key is the
 *  period start date (YYYY-MM-DD); panel uses the identical function. */
export function egressPeriodFor(now: number, anchorDay: number): { key: string; start: number; end: number } {
  const anchor = Math.min(28, Math.max(1, Math.floor(anchorDay) || 1));
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(now));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  let year = get('year');
  let month = get('month');
  const day = get('day');
  if (day < anchor) {
    month -= 1;
    if (month < 1) { month = 12; year -= 1; }
  }
  // Asia/Ho_Chi_Minh is UTC+7 year-round (no DST), so period bounds are
  // exact UTC arithmetic once the VN calendar date is known.
  const start = Date.UTC(year, month - 1, anchor) - 7 * 3_600_000;
  const endMonth = month === 12 ? 1 : month + 1;
  const endYear = month === 12 ? year + 1 : year;
  const end = Date.UTC(endYear, endMonth - 1, anchor) - 7 * 3_600_000;
  const key = `${year}-${String(month).padStart(2, '0')}-${String(anchor).padStart(2, '0')}`;
  return { key, start, end };
}

const MAX_COUNTER_DELTA = 1024 ** 4; // 1 TiB per sample sanity cap

function counterDelta(
  current: number, previous: number | null,
  resetMinimumBytes = 0,
): { delta: number; reset: boolean } {
  if (previous === null || !Number.isFinite(current) || current < 0) {
    return { delta: 0, reset: false };
  }
  if (current >= previous) {
    return { delta: Math.min(current - previous, MAX_COUNTER_DELTA), reset: false };
  }
  // F6 counter reset (container restarted/recreated, iface rebuilt):
  // traffic between the last sample and the reset is invisible, so
  // charging only the new counter made restart-cycling a quota dodge.
  // Charge at least the minimum the shaped rate allows over the
  // elapsed window (capped in accumulateEgress); a genuine 64-bit
  // wrap is indistinguishable and handled the same way.
  return {
    delta: Math.min(Math.max(current, resetMinimumBytes), MAX_COUNTER_DELTA),
    reset: true,
  };
}

/** Minimum bytes charged for an unexplained reset: elapsed time at
 *  the effective shaped rate, elapsed capped at 5 minutes so a long
 *  panel/agent outage does not turn one reset into a huge bill. The
 *  30s sweep bounds the normal window; power/delete sample on exit
 *  first, so a clean stop rarely reaches this path. */
export function egressResetMinimumBytes(
  mbps: number, lastSampleAt: number | null, now: number,
): number {
  if (!lastSampleAt || !(mbps > 0) || now <= lastSampleAt) return 0;
  const elapsedMs = Math.min(now - lastSampleAt, 5 * 60_000);
  return Math.ceil((elapsedMs / 1000) * (mbps * 1_000_000 / 8));
}

/** Pure accumulation step: period rollover resets totals + throttle,
 *  counter resets count from zero, totals saturate instead of wrapping. */
export function accumulateEgress(
  prev: EgressState,
  sample: { txBytes: number; rxBytes: number },
  now: number,
): { state: EgressState; periodRolled: boolean; txDelta: number; rxDelta: number; counterReset: boolean } {
  const period = egressPeriodFor(now, prev.cycleAnchorDay);
  const periodRolled = period.key !== prev.periodKey;
  const resetMinimum = prev.resetExpected ? 0 : egressResetMinimumBytes(
    prev.throttledMbps ?? prev.mbps, prev.lastSampleAt, now);
  const tx = counterDelta(sample.txBytes, prev.lastTxCounter, resetMinimum);
  const rx = counterDelta(sample.rxBytes, prev.lastRxCounter, resetMinimum);
  const txDelta = tx.delta;
  const rxDelta = rx.delta;
  const saturate = (value: number) => Math.min(value, Number.MAX_SAFE_INTEGER);
  return {
    periodRolled,
    txDelta,
    rxDelta,
    counterReset: tx.reset || rx.reset,
    state: {
      ...prev,
      periodKey: period.key,
      periodStart: period.start,
      periodEnd: period.end,
      // L9: the delta since the last sample accrued (mostly) in the
      // OLD period; do not attribute it to the new one.
      txBytesPeriod: saturate(periodRolled ? 0 : prev.txBytesPeriod + txDelta),
      rxBytesPeriod: saturate(periodRolled ? 0 : prev.rxBytesPeriod + rxDelta),
      lastTxCounter: Number.isFinite(sample.txBytes) ? sample.txBytes : prev.lastTxCounter,
      lastRxCounter: Number.isFinite(sample.rxBytes) ? sample.rxBytes : prev.lastRxCounter,
      lastSampleAt: now,
      throttledMbps: periodRolled ? null : prev.throttledMbps,
      counterResets: periodRolled
        ? 0 : (prev.counterResets ?? 0) + ((tx.reset || rx.reset) && !prev.resetExpected ? 1 : 0),
      resetExpected: false,
      updatedAt: now,
    },
  };
}

/** Round5: charge a separate container's lifetime counters (the egg
 *  installer) into the monthly meter. Installer traffic used to be
 *  neither shaped nor counted: delete .mica-installed from inside the
 *  bot, trigger a recreate, and the install window (pip/bun lifecycle
 *  code, up to 300s) flooded/spammed for free, repeatably. Period
 *  rollover/throttle semantics mirror accumulateEgress. */
export function chargeEgressBytes(
  prev: EgressState,
  bytes: { txBytes: number; rxBytes: number },
  now: number,
): EgressState {
  const period = egressPeriodFor(now, prev.cycleAnchorDay);
  const periodRolled = period.key !== prev.periodKey;
  const sane = (v: number) => (Number.isFinite(v) && v > 0
    ? Math.min(Math.floor(v), MAX_COUNTER_DELTA) : 0);
  const saturate = (value: number) => Math.min(value, Number.MAX_SAFE_INTEGER);
  return {
    ...prev,
    periodKey: period.key,
    periodStart: period.start,
    periodEnd: period.end,
    txBytesPeriod: saturate((periodRolled ? 0 : prev.txBytesPeriod) + sane(bytes.txBytes)),
    rxBytesPeriod: saturate((periodRolled ? 0 : prev.rxBytesPeriod) + sane(bytes.rxBytes)),
    throttledMbps: periodRolled ? null : prev.throttledMbps,
    counterResets: periodRolled ? 0 : (prev.counterResets ?? 0),
    updatedAt: now,
  };
}

export function freshEgressState(input: {
  name: string; mbps: number; quotaGb: number; cycleAnchorDay: number; now: number;
}): EgressState {
  const period = egressPeriodFor(input.now, input.cycleAnchorDay);
  return {
    name: input.name,
    mbps: validateEgressMbps(input.mbps),
    quotaGb: Math.min(100_000, Math.max(1, Math.floor(input.quotaGb) || 50)),
    cycleAnchorDay: Math.min(28, Math.max(1, Math.floor(input.cycleAnchorDay) || 1)),
    periodKey: period.key,
    periodStart: period.start,
    periodEnd: period.end,
    txBytesPeriod: 0,
    rxBytesPeriod: 0,
    lastTxCounter: null,
    lastRxCounter: null,
    lastSampleAt: null,
    throttledMbps: null,
    counterResets: 0,
    shaping: { applied: false, method: null, rateMbps: null, reason: 'not-applied', veth: null, ifb: null, pid: null, ip: null, updatedAt: input.now },
    updatedAt: input.now,
  };
}

const egressStatePath = (name: string) => path.join(config.dataDir, '.egress', `${name}.json`);

export function readEgressStateFile(file: string, expectedName?: string): EgressState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<EgressState>;
    if (!parsed || typeof parsed.name !== 'string' || !NAME_RE.test(parsed.name)
      || typeof parsed.txBytesPeriod !== 'number' || typeof parsed.periodKey !== 'string') return null;
    // L9: a state file whose embedded name disagrees with the file it
    // was read from must not be adopted (or written back) for another
    // server.
    if (expectedName !== undefined && parsed.name !== expectedName) return null;
    return parsed as EgressState;
  } catch {
    return null;
  }
}

export function writeEgressStateFile(file: string, state: EgressState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(state, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function readEgressState(name: string): EgressState | null {
  return readEgressStateFile(egressStatePath(name), name);
}

function writeEgressState(state: EgressState): void {
  try {
    writeEgressStateFile(egressStatePath(state.name), state);
  } catch (error) {
    console.warn(`mica-agent egress: cannot persist state for ${state.name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Egress policy for a managed server: meta snapshot first, container
 *  labels as fallback (containers created before meta carried egress). */
function egressPolicyOf(server: ManagedServer): { mbps: number; quotaGb: number; cycleAnchorDay: number } | null {
  if (server.meta?.egress) return server.meta.egress;
  const labels = record(record(server.inspect.Config).Labels);
  if (labels['mica.line'] !== 'code') return null;
  const mbps = Number(labels['mica.egress-mbps']);
  const quotaGb = Number(labels['mica.egress-quota-gb']);
  return {
    mbps: Number.isInteger(mbps) && mbps >= 1 && mbps <= 1000 ? mbps : 5,
    quotaGb: Number.isInteger(quotaGb) && quotaGb >= 1 ? quotaGb : 50,
    cycleAnchorDay: 1,
  };
}

function loadOrCreateEgressState(server: ManagedServer, now = Date.now()): EgressState | null {
  const policy = egressPolicyOf(server);
  if (!policy) return null;
  const existing = readEgressState(server.name);
  if (!existing) {
    const fresh = freshEgressState({ name: server.name, ...policy, now });
    writeEgressState(fresh);
    return fresh;
  }
  // Policy may change on tier upgrade/recreate: adopt the new caps while
  // keeping accumulated bytes (an upgrade must not reset the quota meter,
  // a downgrade must not grant a fresh period either).
  if (existing.mbps !== policy.mbps || existing.quotaGb !== policy.quotaGb
    || existing.cycleAnchorDay !== policy.cycleAnchorDay) {
    const updated = { ...existing, ...policy, updatedAt: now };
    writeEgressState(updated);
    return updated;
  }
  return existing;
}

async function runCommands(
  exec: EgressExec,
  commands: string[][],
  tolerate: (argv: string[], stderr: string) => boolean = () => false,
): Promise<{ ok: boolean; failedAt?: string[]; stderr?: string }> {
  for (const argv of commands) {
    let result: { code: number; stdout: string; stderr: string };
    try {
      result = await exec(argv);
    } catch (error) {
      return { ok: false, failedAt: argv, stderr: error instanceof Error ? error.message : String(error) };
    }
    if (result.code !== 0 && !tolerate(argv, result.stderr)) {
      return { ok: false, failedAt: argv, stderr: result.stderr.slice(0, 200) };
    }
  }
  return { ok: true };
}

const tolerateExists = (_argv: string[], stderr: string) =>
  /file exists|already exists/i.test(stderr);
const tolerateMissing = (_argv: string[], stderr: string) =>
  /no such|not found|does not exist|cannot find|enoent|operation not permitted|permission denied/i.test(stderr);

/** Delete tagged jump rules from both base chains (forward + input). */
async function deleteNftJumps(
  exec: EgressExec, name: string, tagPrefix: string,
): Promise<void> {
  for (const base of ['forward', 'input']) {
    const listing = await exec(['nft', '-a', 'list', 'chain', 'inet', 'mica_egress', base])
      .catch(() => ({ code: 1, stdout: '', stderr: '' }));
    if (listing.code !== 0) continue;
    const rules = [
      ...parseNftJumpRules(listing.stdout, name, false, tagPrefix),
      ...(tagPrefix === 'mica-egress' ? parseNftJumpRules(listing.stdout, name, true, tagPrefix) : []),
    ];
    for (const rule of rules) {
      await runCommands(exec,
        [['nft', 'delete', 'rule', 'inet', 'mica_egress', base, 'handle', String(rule.handle)]],
        tolerateMissing);
    }
  }
}

/** Remove the nft policer+guard (jump rules incl. legacy-tagged +
 *  chains). Attempted regardless of the capability flag (M8): rules
 *  left behind by a previous method/flag state must not keep policing
 *  forever. All failures tolerated — binary/chain may not exist. */
async function removeNftShaping(exec: EgressExec, name: string): Promise<void> {
  await deleteNftJumps(exec, name, 'mica-egress');
  await deleteNftJumps(exec, name, 'mica-guard');
  await runCommands(exec, buildNftRemoveCommands({ name, jumpHandle: null }), tolerateMissing);
  const legacyChain = `c_${egressNameHashLegacy(name)}`;
  await runCommands(exec, [
    ['nft', 'flush', 'chain', 'inet', 'mica_egress', legacyChain],
    ['nft', 'delete', 'chain', 'inet', 'mica_egress', legacyChain],
  ], tolerateMissing);
}

/** Remove only the policer (tc path keeps/installs the guard chain). */
async function removeNftPolicer(exec: EgressExec, name: string): Promise<void> {
  await deleteNftJumps(exec, name, 'mica-egress');
  for (const chain of [nftChainFor(name), nftRxChainFor(name), `c_${egressNameHashLegacy(name)}`]) {
    await runCommands(exec, [
      ['nft', 'flush', 'chain', 'inet', 'mica_egress', chain],
      ['nft', 'delete', 'chain', 'inet', 'mica_egress', chain],
    ], tolerateMissing);
  }
}

/** Remove only the guard chain (nft policer path carries the guard
 *  rules inside its TX chain instead). */
async function removeNftGuard(exec: EgressExec, name: string): Promise<void> {
  await deleteNftJumps(exec, name, 'mica-guard');
  const chain = nftGuardChainFor(name);
  await runCommands(exec, [
    ['nft', 'flush', 'chain', 'inet', 'mica_egress', chain],
    ['nft', 'delete', 'chain', 'inet', 'mica_egress', chain],
  ], tolerateMissing);
}

/** Reconcile tagged jump rules in forward+input against the wanted
 *  set: delete stale-IP/duplicate/legacy rules, add missing ones.
 *  Returns false when a wanted jump could not be added. */
async function reconcileNftJumps(
  exec: EgressExec,
  name: string,
  tagPrefix: string,
  jumps: string[][],
): Promise<boolean> {
  for (const base of ['forward', 'input']) {
    const wanted = jumps.filter((j) => j[5] === base);
    const listing = await exec(['nft', '-a', 'list', 'chain', 'inet', 'mica_egress', base])
      .catch(() => ({ code: 1, stdout: '', stderr: '' }));
    const existing = listing.code === 0
      ? parseNftJumpRules(listing.stdout, name, false, tagPrefix) : [];
    const legacy = listing.code === 0 && tagPrefix === 'mica-egress'
      ? parseNftJumpRules(listing.stdout, name, true, tagPrefix) : [];
    const keyOf = (dir: string | null, addr: string | null, target: string | null) =>
      `${dir}:${addr}:${target}`;
    const wantedKeys = new Set(wanted.map((j) => {
      const dirIdx = j.findIndex((t) => t === 'saddr' || t === 'daddr');
      return keyOf(j[dirIdx], j[dirIdx + 1], j[j.indexOf('jump') + 1]);
    }));
    const kept = new Set<string>();
    for (const rule of [...existing, ...legacy]) {
      const key = keyOf(rule.direction, rule.address, rule.target);
      const isLegacy = legacy.includes(rule);
      if (!isLegacy && wantedKeys.has(key) && !kept.has(key)) {
        kept.add(key);
        continue;
      }
      await runCommands(exec,
        [['nft', 'delete', 'rule', 'inet', 'mica_egress', base, 'handle', String(rule.handle)]],
        tolerateMissing);
    }
    for (const jump of wanted) {
      const dirIdx = jump.findIndex((t) => t === 'saddr' || t === 'daddr');
      const key = keyOf(jump[dirIdx], jump[dirIdx + 1], jump[jump.indexOf('jump') + 1]);
      if (kept.has(key)) continue;
      const added = await runCommands(exec, [jump], tolerateExists);
      if (!added.ok) return false;
    }
  }
  return true;
}

/** Install the guard-only nft chain (tc path). Best-effort boolean. */
async function applyNftGuard(
  exec: EgressExec, name: string, ip: string, ip6?: string | null,
): Promise<boolean> {
  const commands = buildNftGuardCommands({ name, ip, ip6 });
  const jumps = commands.filter((c) => c.includes('jump'));
  const setup = commands.filter((c) => !c.includes('jump'));
  const setupResult = await runCommands(exec, setup, tolerateExists);
  if (!setupResult.ok) return false;
  return reconcileNftJumps(exec, name, 'mica-guard', jumps);
}

/** Remove tc IFB redirect + IFB device (incl. legacy-named IFB),
 *  regardless of capability flag (M8). */
async function removeTcShaping(
  exec: EgressExec, name: string, veth: string | null, deleteIfb = true,
): Promise<void> {
  if (veth) {
    await runCommands(exec, [
      ['tc', 'qdisc', 'del', 'dev', veth, 'ingress'],
      ['tc', 'qdisc', 'del', 'dev', veth, 'root'],
    ], tolerateMissing);
  }
  if (!deleteIfb) return;
  await runCommands(exec,
    [['ip', 'link', 'del', 'dev', ifbNameFor(name)]], tolerateMissing);
  await runCommands(exec,
    [['ip', 'link', 'del', 'dev', `mifb${egressNameHashLegacy(name)}`]], tolerateMissing);
}

/** Host veth for a container pid, or null (tools/pid unavailable). */
async function discoverVeth(exec: EgressExec, pid: number | null): Promise<string | null> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return null;
  const eth0 = await exec(['nsenter', '-t', String(pid), '-n', 'ip', '-o', 'link', 'show', 'dev', 'eth0'])
    .catch(() => ({ code: 1, stdout: '', stderr: '' }));
  const ifLink = eth0.code === 0 ? parseEth0IfLink(eth0.stdout) : null;
  if (ifLink === null) return null;
  const links = await exec(['ip', '-o', 'link', 'show'])
    .catch(() => ({ code: 1, stdout: '', stderr: '' }));
  return links.code === 0 ? parseHostIfaceByIndex(links.stdout, ifLink) : null;
}

/** Apply shaping for one container at `mbps`. Never throws: returns the
 *  recorded status (applied or reason) for state/panel. Mocked-exec
 *  unit tests cover command order, fallback and failure recording. */
export async function applyEgressShaping(input: {
  name: string;
  mbps: number;
  pid: number | null;
  ip: string | null;
  ip6?: string | null;
  /** Veth from the previously applied state, for tc cleanup when the
   *  method switches to nft and discovery is unavailable. */
  previousVeth?: string | null;
  capability: EgressCapability;
  exec?: EgressExec;
  now?: number;
}): Promise<EgressShapingStatus> {
  const now = input.now ?? Date.now();
  const base: EgressShapingStatus = {
    applied: false, method: null, rateMbps: null,
    reason: input.capability.reason, veth: null, ifb: ifbNameFor(input.name),
    pid: input.pid, ip: input.ip, updatedAt: now,
  };
  if (!input.capability.available) return base;
  const exec = input.exec ?? defaultEgressExec;
  const mbps = validateEgressMbps(input.mbps);

  if (input.capability.tc) {
    if (!input.pid || !Number.isInteger(input.pid) || input.pid <= 0) {
      // No pid: tc impossible, but nft may still police by IP.
      if (!input.capability.nft) return { ...base, reason: 'no-container-pid' };
      base.reason = 'no-container-pid';
    } else {
      const veth = await discoverVeth(exec, input.pid);
      if (!veth) {
        if (!input.capability.nft) return { ...base, reason: 'veth-not-found' };
        base.reason = 'veth-not-found';
      } else {
        const result = await runCommands(
          exec,
          buildTcApplyCommands({ veth, ifb: base.ifb!, mbps }),
          tolerateExists,
        );
        if (result.ok) {
          // M8: tc is live now — remove any nft policer left from a
          // previous method so its (possibly throttled) rate cannot
          // keep applying underneath the restored tc rate. Round5:
          // tc cannot drop by destination, so install the nft guard
          // chain alongside (recorded honestly when nft/IP missing).
          await removeNftPolicer(exec, input.name);
          const guard = input.capability.nft && input.ip && IPV4_RE.test(input.ip)
            ? await applyNftGuard(exec, input.name, input.ip, input.ip6).catch(() => false)
            : false;
          return {
            applied: true, method: 'tc-htb', rateMbps: mbps, reason: '',
            veth, ifb: base.ifb, pid: input.pid, ip: input.ip, guard, updatedAt: now,
          };
        }
        // tc failed (e.g. IFB module missing): fall through to nft if
        // present, keeping the tc failure as the reason if nft cannot
        // run either. Partial tc state is cleaned after nft succeeds.
        base.reason = `tc-failed:${(result.stderr ?? '').trim().slice(0, 120) || 'unknown'}`;
        base.veth = veth;
        if (!input.capability.nft) return base;
      }
    }
  }

  if (input.capability.nft) {
    if (!input.ip || !IPV4_RE.test(input.ip)) return { ...base, reason: base.reason === 'ok' || base.reason === 'nft-only' ? 'no-container-ip' : base.reason };
    const commands = buildNftApplyCommands({ name: input.name, ip: input.ip, ip6: input.ip6, mbps });
    const jumps = commands.filter((c) => c.includes('jump'));
    const setup = commands.filter((c) => !c.includes('jump'));
    const setupResult = await runCommands(exec, setup, tolerateExists);
    if (!setupResult.ok) return { ...base, reason: `nft-failed:${(setupResult.stderr ?? '').trim().slice(0, 120) || 'unknown'}` };
    const reconciled = await reconcileNftJumps(exec, input.name, 'mica-egress', jumps);
    if (!reconciled) return { ...base, reason: 'nft-failed:jump rule' };
    // Guard rules live inside the TX chain on this path; the tc-path
    // guard chain (possibly stale-IP) must not linger.
    await removeNftGuard(exec, input.name);
    // M8: nft is live now — remove any tc IFB redirect left from a
    // previous method (or a partially-failed tc attempt above). The
    // IFB device is only deleted once the redirect qdisc is known to
    // be gone; deleting it under a live mirred redirect would
    // blackhole the container's egress.
    const cleanupVeth = base.veth ?? input.previousVeth ?? await discoverVeth(exec, input.pid);
    await removeTcShaping(exec, input.name, cleanupVeth, cleanupVeth !== null);
    return {
      applied: true, method: 'nft-limit', rateMbps: mbps, reason: '',
      veth: base.veth, ifb: base.ifb, pid: input.pid, ip: input.ip, guard: true, updatedAt: now,
    };
  }

  return base;
}

/** Remove shaping (stop/delete). Best-effort and tolerant: the veth is
 *  usually already gone with the container, the IFB/chain are ours.
 *  M8: removal is attempted even when capability is unavailable (flag
 *  turned off / CAP lost) so stale rules do not live forever; the
 *  recorded reason still reports the capability state. */
export async function removeEgressShaping(input: {
  name: string;
  veth?: string | null;
  capability: EgressCapability;
  exec?: EgressExec;
  now?: number;
}): Promise<EgressShapingStatus> {
  const now = input.now ?? Date.now();
  const status: EgressShapingStatus = {
    applied: false, method: null, rateMbps: null,
    reason: input.capability.available ? 'removed' : input.capability.reason,
    veth: null, ifb: ifbNameFor(input.name), pid: null, ip: null, updatedAt: now,
  };
  const exec = input.exec ?? defaultEgressExec;
  await removeTcShaping(exec, input.name, input.veth ?? null);
  await removeNftShaping(exec, input.name);
  return status;
}

function containerPidIp(
  inspect: Record<string, any>,
): { pid: number | null; ip: string | null; ip6: string | null } {
  const pid = Number(record(inspect.State).Pid ?? 0);
  const networks = record(record(inspect.NetworkSettings).Networks);
  let ip: string | null = null;
  let ip6: string | null = null;
  for (const value of Object.values(networks)) {
    const candidate = str(record(value).IPAddress);
    if (!ip && IPV4_RE.test(candidate)) ip = candidate;
    const candidate6 = str(record(value).GlobalIPv6Address);
    if (!ip6 && /^[0-9a-fA-F:]+$/.test(candidate6) && candidate6.includes(':')) ip6 = candidate6;
  }
  return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, ip, ip6 };
}

/** Sample Docker counters into the persisted state (running containers
 *  only; a stopped container's counters are gone, the last sample stands). */
async function sampleEgress(server: ManagedServer, now = Date.now(), expectReset = false): Promise<EgressState | null> {
  let state = loadOrCreateEgressState(server, now);
  if (!state) return null;
  if (record(server.inspect.State).Running !== true) {
    // Still roll the period over so a stopped service's meter resets and
    // a stale throttle does not survive into the new cycle.
    const period = egressPeriodFor(now, state.cycleAnchorDay);
    if (period.key !== state.periodKey) {
      state = {
        ...state, periodKey: period.key, periodStart: period.start, periodEnd: period.end,
        txBytesPeriod: 0, rxBytesPeriod: 0, throttledMbps: null, counterResets: 0, updatedAt: now,
      };
      writeEgressState(state);
    }
    return state;
  }
  try {
    const raw = await dockerJson<Record<string, any>>(
      `/containers/${encodeURIComponent(server.id)}/stats?stream=false`, undefined, 10_000,
    );
    const stats = computeStats(raw);
    const { state: next, periodRolled } = accumulateEgress(state, {
      txBytes: Number(stats.networkTxBytes ?? 0),
      rxBytes: Number(stats.networkRxBytes ?? 0),
    }, now);
    state = expectReset ? { ...next, resetExpected: true } : next;
    writeEgressState(state);
    if (periodRolled && state.shaping.applied && state.shaping.rateMbps !== state.mbps) {
      // New cycle: restore the full tier rate automatically.
      await applyEgressForServer(server, state);
    }
  } catch {
    // Stats hiccup: keep the last persisted totals, next sweep retries.
  }
  return readEgressState(server.name) ?? state;
}

/** Apply shaping at the state's effective rate (throttle or tier). */
async function applyEgressForServer(server: ManagedServer, known?: EgressState): Promise<EgressState | null> {
  const state = known ?? loadOrCreateEgressState(server);
  if (!state) return null;
  const capability = await egressCapability();
  if (!capability.available) {
    // Record the reason once; the 60s sweep must not rewrite state (or
    // exec anything) every minute while shaping is off/unavailable.
    if (!state.shaping.applied && state.shaping.reason === capability.reason) return state;
    const recorded = {
      ...state,
      shaping: {
        applied: false, method: null, rateMbps: null, reason: capability.reason,
        veth: null, ifb: ifbNameFor(server.name), pid: null, ip: null, updatedAt: Date.now(),
      },
      updatedAt: Date.now(),
    };
    writeEgressState(recorded);
    return recorded;
  }
  const { pid, ip, ip6 } = containerPidIp(server.inspect);
  const shaping = await applyEgressShaping({
    name: server.name,
    mbps: state.throttledMbps ?? state.mbps,
    pid, ip, ip6, previousVeth: state.shaping.veth, capability,
  });
  const next = { ...state, shaping, updatedAt: Date.now() };
  writeEgressState(next);
  return next;
}

async function removeEgressForServer(server: ManagedServer): Promise<void> {
  const state = readEgressState(server.name);
  if (!state) return;
  const capability = await egressCapability();
  const shaping = await removeEgressShaping({
    name: server.name, veth: state.shaping.veth, capability,
  });
  writeEgressState({ ...state, shaping, updatedAt: Date.now() });
}

function egressReport(state: EgressState) {
  const quotaBytes = state.quotaGb * 1024 ** 3;
  const percent = quotaBytes > 0 ? Math.round((state.txBytesPeriod / quotaBytes) * 1000) / 10 : 0;
  return {
    name: state.name,
    mbps: state.mbps,
    quotaGb: state.quotaGb,
    cycleAnchorDay: state.cycleAnchorDay,
    periodKey: state.periodKey,
    periodStart: state.periodStart,
    periodEnd: state.periodEnd,
    txBytesPeriod: state.txBytesPeriod,
    rxBytesPeriod: state.rxBytesPeriod,
    quotaBytes,
    percent,
    verdict: percent >= 100 ? 'exceeded' : percent >= 80 ? 'warn' : 'ok',
    throttledMbps: state.throttledMbps,
    counterResets: state.counterResets ?? 0,
    shaping: state.shaping,
    lastSampleAt: state.lastSampleAt,
    updatedAt: state.updatedAt,
  };
}

async function getEgress(server: ManagedServer): Promise<Response> {
  const state = await sampleEgress(server);
  if (!state) throw new AgentError(404, 'egress accounting is only for code/tool servers');
  return json(egressReport(state));
}

/** Panel policy push: throttle to `mbps` (quota exceeded) or restore the
 *  tier rate. Records the desired rate even when shaping is unavailable
 *  and reports applied=false so the panel can fall back to stopping. */
async function setEgressThrottle(server: ManagedServer, raw: unknown): Promise<Response> {
  const input = record(raw);
  let state = await sampleEgress(server);
  if (!state) throw new AgentError(404, 'egress accounting is only for code/tool servers');
  if (input.action === 'restore') {
    state = { ...state, throttledMbps: null, updatedAt: Date.now() };
  } else {
    const mbps = validateEgressMbps(input.mbps, state.mbps);
    state = { ...state, throttledMbps: mbps, updatedAt: Date.now() };
  }
  writeEgressState(state);
  const running = record(server.inspect.State).Running === true;
  const applied = running ? await applyEgressForServer(server, state) : state;
  return json(egressReport(applied ?? state));
}

/** Boot reconcile + periodic sweep: re-apply shaping for running code
 *  containers (host qdiscs do not survive node reboot / agent restart
 *  is fine but container restart creates a fresh veth) and accumulate
 *  counters so a panel outage does not lose byte accounting. */
let egressSweepCursor = 0;

async function egressSweep(reconcile: boolean): Promise<void> {
  const filters = encodeURIComponent(JSON.stringify({ label: ['mica.managed=true', 'mica.line=code'] }));
  const containers = await dockerJson<Array<Record<string, any>>>(
    `/containers/json?all=1&filters=${filters}`, undefined, 15_000,
  ).catch(() => [] as Array<Record<string, any>>);
  // L9: rotate the 500-container window so nodes with more code
  // containers still sample/shape every one over successive sweeps
  // instead of starving everything past the first 500 forever.
  const windowSize = 500;
  const start = containers.length > windowSize ? egressSweepCursor % containers.length : 0;
  const window = containers.length > windowSize
    ? [...containers.slice(start, start + windowSize),
      ...containers.slice(0, Math.max(0, start + windowSize - containers.length))]
    : containers;
  egressSweepCursor = start + windowSize;
  for (const entry of window) {
    const id = str(entry.Id);
    if (!id) continue;
    try {
      const server = await resolveManaged(id);
      const state = await sampleEgress(server);
      if (!state) continue;
      const running = record(server.inspect.State).Running === true;
      // M3: a crash-restart (RestartPolicy on-failure) creates a fresh
      // veth/IP while persisted shaping still says applied=true. The
      // sweep compares the live pid/IP against the identity shaping
      // was applied to and re-applies on any change.
      const identity = containerPidIp(server.inspect);
      if (running && (reconcile
        || shapingNeedsReapply(state.shaping, identity, state.throttledMbps ?? state.mbps))) {
        await applyEgressForServer(server, state);
      }
    } catch (error) {
      console.warn(`mica-agent egress sweep: ${id.slice(0, 12)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Send one line to the server process stdin via the Docker attach
 *  endpoint (HTTP hijack). Customer input is data on stdin, never a shell
 *  command; there is deliberately no exec endpoint. */
async function sendCommand(server: ManagedServer, rawCommand: string): Promise<Response> {
  const command = rawCommand.trim();
  if (!command || command.length > 500 || /[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]/.test(command)) {
    throw new AgentError(400, 'command must be 1-500 characters without control characters');
  }
  const state = record(server.inspect.State);
  if (state.Running !== true) throw new AgentError(409, 'server is not running');
  if (youkiMode()) {
    if (isInterruptStopCommand(command)) {
      await youki().kill(youkiId(server.name), 'INT');
      return json({ ok: true, interrupt: true });
    }
    if (!youki().sendCommand(youkiId(server.name), command)) {
      throw new AgentError(409, 'console stdin unavailable (agent restarted since container start); stop/start the server to restore it');
    }
    return json({ ok: true });
  }
  if (isInterruptStopCommand(command)) {
    // A user typing ^C in the console means interrupt (M3); literal
    // stdin text would do nothing while reporting success.
    const res = await docker(`/containers/${encodeURIComponent(server.id)}/kill?signal=SIGINT`, { method: 'POST' }, 10_000);
    if (!res.ok && res.status !== 304 && res.status !== 409) {
      throw new AgentError(502, `interrupt failed (${res.status})`);
    }
    return json({ ok: true, interrupt: true });
  }
  const cfg = record(server.inspect.Config);
  if (!cfg.OpenStdin || !cfg.AttachStdin) {
    throw new AgentError(409, 'container was created without stdin console; recreate it to send commands');
  }
  const attachPath = `${dockerApiPrefix()}/containers/${encodeURIComponent(server.id)}/attach?stream=true&stdin=true&stdout=false&stderr=false&logs=false`;
  const headers = [
    `POST ${attachPath} HTTP/1.1`,
    'Host: docker',
    'Connection: Upgrade',
    'Upgrade: tcp',
    'Content-Type: application/octet-stream',
    '',
    '',
  ].join('\r\n');
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let socket: Socket;
    let settled = false;
    const fail = (message: string, status = 502) => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      rejectPromise(new AgentError(status, message));
    };
    const done = () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    };
    if (config.dockerHttp) {
      const url = new URL(config.dockerHttp);
      socket = netConnect({ host: url.hostname, port: Number(url.port || 80) });
    } else {
      socket = netConnect(config.dockerSocket);
    }
    socket.setTimeout(5_000, () => fail('timed out sending console command'));
    socket.on('error', () => fail('cannot reach Docker daemon'));
    socket.on('connect', () => socket.write(headers));
    let received = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const headerEnd = received.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (received.length > 16_384) fail('invalid attach response from Docker daemon');
        return;
      }
      const statusLine = received.subarray(0, headerEnd).toString('latin1').split('\r\n')[0];
      const status = Number(statusLine.match(/HTTP\/\d\.\d\s+(\d{3})/)?.[1] ?? 0);
      if (status === 101 || status === 200) {
        socket.end(`${command}\n`, () => done());
      } else {
        fail(
          status === 409
            ? 'container does not accept stdin (recreate it to enable the console)'
            : `Docker daemon refused console attach (${status || 'unknown'})`,
          status === 409 ? 409 : 502,
        );
      }
    });
    socket.on('close', () => {
      if (!settled) fail('console attach connection closed before the command was sent');
    });
  });
  return json({ ok: true });
}

/** Apply new CPU/RAM limits to the running container (Docker update API)
 *  and the new disk cap to the panel-write quota meta (bind mount). */
async function updateResources(server: ManagedServer, raw: unknown): Promise<Response> {
  if (youkiMode()) {
    const input = record(raw);
    const cpu = Number(input.cpu);
    const ramMb = Number(input.ramMb);
    const diskMb = input.diskMb === undefined ? undefined : Number(input.diskMb);
    if (!Number.isFinite(cpu) || cpu < 10 || cpu > 6400) {
      throw new AgentError(400, 'cpu must be 10..6400 (percent)');
    }
    if (!Number.isFinite(ramMb) || ramMb < 64 || ramMb > 1024 * 1024) {
      throw new AgentError(400, 'ramMb must be 64..1048576');
    }
    if (diskMb !== undefined && (!Number.isFinite(diskMb) || diskMb < 0 || diskMb > 10 * 1024 * 1024)) {
      throw new AgentError(400, 'diskMb out of range');
    }
    if (server.meta?.egress) assertCodeResourceCeilings(cpu, ramMb, diskMb);
    if (!canEnforceCgroup(nodeCaps()) || config.youkiCgroup === 'off') {
      throw new AgentError(400,
        `youki backend cannot enforce CPU/RAM limits on this node: ${nodeCaps().degraded.join('; ') || 'cgroup mode off'}`);
    }
    const cgDir = path.join('/sys/fs/cgroup', 'mica', server.name);
    try {
      fs.writeFileSync(path.join(cgDir, 'cpu.max'),
        `${Math.round((cpu / 100) * 100_000)} 100000`);
      fs.writeFileSync(path.join(cgDir, 'memory.max'), String(ramMb * 1024 * 1024));
      fs.writeFileSync(path.join(cgDir, 'memory.swap.max'), '0');
    } catch (error) {
      throw new AgentError(502,
        `cgroup update failed: ${error instanceof Error ? error.message : 'unknown'}`);
    }
    if (server.meta) {
      // Bughunt52: the meta diskMb is the panel-write quota baseline
      // over the bind-mounted server dir, so an upgrade applies it
      // immediately instead of keeping the old plan's cap.
      server.meta.resources = {
        ...server.meta.resources, cpu, ramMb,
        ...(diskMb !== undefined ? { diskMb: Math.round(diskMb) } : {}),
      };
      writeMeta(server.meta);
      diskUsageCache.invalidate(server.name);
    }
    return json({ ok: true, cpu, ramMb, diskPending: false, limitsEnforced: true, diskQuotaEnforced: diskQuotaEnforcedFor(server.meta?.resources.diskMb ?? 0) });
  }
  const input = record(raw);
  const cpu = Number(input.cpu);
  const ramMb = Number(input.ramMb);
  const diskMb = input.diskMb === undefined ? undefined : Number(input.diskMb);
  if (!Number.isFinite(cpu) || cpu < 10 || cpu > 6400) {
    throw new AgentError(400, 'cpu must be 10..6400 (percent)');
  }
  if (!Number.isFinite(ramMb) || ramMb < 64 || ramMb > 1024 * 1024) {
    throw new AgentError(400, 'ramMb must be 64..1048576');
  }
  if (diskMb !== undefined && (!Number.isFinite(diskMb) || diskMb < 0 || diskMb > 10 * 1024 * 1024)) {
    throw new AgentError(400, 'diskMb out of range');
  }
  if (server.meta?.egress) assertCodeResourceCeilings(cpu, ramMb, diskMb);
  if (!server.meta) {
    throw new AgentError(503, 'server metadata is missing or corrupt; recreate the server');
  }
  const memoryBytes = Math.round(ramMb) * 1024 * 1024;
  await dockerJson(`/containers/${encodeURIComponent(server.id)}/update`, {
    method: 'POST',
    body: JSON.stringify({
      Memory: memoryBytes,
      MemorySwap: memoryBytes,
      NanoCpus: Math.round((cpu / 100) * 1e9),
    }),
  });
  /* Bughunt52: server files live on the bind mount, not the
     container writable layer StorageOpt sizes, and the panel-write
     quota reads meta diskMb — so a disk upgrade applies immediately
     here. Keeping the old value left upgraded customers refused at
     the old cap until a manual recreate. */
  const nextDiskMb = diskMb !== undefined
    ? Math.round(diskMb)
    : (server.meta?.resources.diskMb ?? 0);
  writeMeta({
    ...server.meta,
    resources: { cpu, ramMb: Math.round(ramMb), diskMb: nextDiskMb },
  });
  diskUsageCache.invalidate(server.name);
  return json({
    ok: true,
    resources: { cpu, ramMb: Math.round(ramMb), diskMb: nextDiskMb },
    diskPending: false,
    diskQuotaEnforced: diskQuotaEnforcedFor(nextDiskMb),
  });
}

/* File API: the server directory is a bind mount on this node, so the
 * agent reads/writes it directly — no Docker exec, no shell, and it works
 * while the container is stopped.
 *
 * Symlink-race safety: customer code inside the container can swap path
 * components for symlinks at any moment, so lexical/realpath checks done
 * before an await (or before mkdir/rename) are not enough. Instead every
 * operation anchors the parent directory with an open file descriptor and
 * addresses children through /proc/self/fd/<fd>/... (openat semantics on
 * Linux): the fd pins the directory inode, each component is opened with
 * O_NOFOLLOW|O_DIRECTORY, and temp-file creation + rename happen through
 * the anchored parent, so a swapped-in symlink can never redirect the
 * write outside the server directory. Without /proc (non-Linux dev), it
 * falls back to lstat-checked lexical paths with revalidation. */

interface AnchoredDir {
  /** Path prefix that resolves to the pinned directory. */
  path: string;
  close: () => void;
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
/* Customer-planted FIFOs/devices: a plain O_RDONLY open of a FIFO blocks
   until a writer appears, hanging the agent on a file-manager read,
   chmod, backup or restore. Every open of a customer-controlled path
   therefore adds O_NONBLOCK and then fstats the fd, refusing anything
   that is not the expected regular file / directory before any I/O.
   O_NONBLOCK is a no-op for regular files and directories. */
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
let procFdCache: boolean | undefined;
function hasProcFd(): boolean {
  if (procFdCache === undefined) {
    try {
      fs.accessSync('/proc/self/fd');
      procFdCache = true;
    } catch {
      procFdCache = false;
    }
  }
  return procFdCache;
}

function openDirAnchored(dirPath: string): AnchoredDir {
  if (!hasProcFd()) return { path: dirPath, close: () => {} };
  const fd = fs.openSync(dirPath, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
  return {
    path: `/proc/self/fd/${fd}`,
    close: () => { try { fs.closeSync(fd); } catch { /* already closed */ } },
  };
}

/** Anchor the server directory itself. Its realpath must stay inside the
 *  agent data dir, so a swapped server-dir symlink cannot redirect file
 *  operations to another customer's directory or a host path. */
function anchorBase(base: string, containWithin?: string): AnchoredDir {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(base);
  } catch {
    throw new AgentError(404, 'server directory not found');
  }
  if (!lst.isDirectory()) throw new AgentError(403, 'server directory is not a directory');
  const anchored = openDirAnchored(base);
  try {
    if (containWithin) {
      const real = hasProcFd() ? fs.readlinkSync(anchored.path) : fs.realpathSync(base);
      const containerReal = fs.realpathSync(containWithin);
      if (real !== containerReal && !real.startsWith(containerReal + path.sep)) {
        throw new AgentError(403, 'server directory escapes the agent data directory');
      }
    }
  } catch (error) {
    anchored.close();
    throw error;
  }
  return anchored;
}

/** Walk `segments` from the anchored base, opening each component with
 *  O_NOFOLLOW so symlink components are refused, optionally creating
 *  missing directories one level at a time (never recursive mkdir through
 *  an unchecked path). Returns the anchored final directory. */
function anchorSegments(
  base: string,
  segments: string[],
  opts: { create?: boolean; containWithin?: string } = {},
): AnchoredDir {
  let current = anchorBase(base, opts.containWithin);
  try {
    for (const segment of segments) {
      const childPath = `${current.path}/${segment}`;
      let lst: fs.Stats | null = null;
      try {
        lst = fs.lstatSync(childPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (!lst) {
        if (!opts.create) throw new AgentError(404, 'directory not found');
        fs.mkdirSync(childPath);
        lst = fs.lstatSync(childPath);
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new AgentError(403, 'path escapes server directory (symlink)');
      }
      const next = openDirAnchored(childPath);
      current.close();
      current = next;
    }
    return current;
  } catch (error) {
    current.close();
    throw error;
  }
}

export interface FileOpOptions {
  denylist?: string[];
  containWithin?: string;
  /** H1 (bughunt8): atomic replace of an existing regular-file
   *  destination (installer temp+rename overwrite). Default rename
   *  still refuses an existing destination (file-manager semantics);
   *  replace never overwrites a directory or a symlink. */
  replace?: boolean;
}

function assertNotDenied(
  denylist: string[] | undefined,
  segments: string[],
  opts: { protectAncestors?: boolean } = {},
): void {
  if (!denylist?.length) return;
  const normalized = segments.join('/');
  for (const entry of denylist) {
    let denied: string;
    try {
      denied = canonicalSegments(entry.replace(/^\/+/, '')).join('/');
    } catch {
      continue;
    }
    if (!denied) continue;
    // M2: destructive ops on a PARENT of a denylisted entry destroy/move
    // the protected file too, so ancestors are denied for those ops.
    // Listing a parent stays allowed (the entry itself is hidden).
    if (normalized === denied || normalized.startsWith(`${denied}/`)
      || (opts.protectAncestors && denied.startsWith(`${normalized}/`))) {
      throw new AgentError(403, 'path is denylisted by the egg');
    }
  }
}

function fileSegments(rel: string): string[] {
  const segments = canonicalSegments(rel);
  if (!segments.length) throw new AgentError(400, 'path is required');
  return segments;
}

export function listFilesWithin(base: string, rel: string, opts: FileOpOptions = {}) {
  const segments = canonicalSegments(rel || '.');
  assertNotDenied(opts.denylist, segments);
  const dir = anchorSegments(base, segments, { containWithin: opts.containWithin });
  try {
    // M12: stop reading a huge directory after a bounded sample instead
    // of materializing/sorting every name on the event loop.
    const names: string[] = [];
    let truncated = false;
    const handle = fs.opendirSync(dir.path);
    try {
      for (;;) {
        const entry = handle.readSync();
        if (!entry) break;
        if (names.length >= MAX_LIST_ENTRIES * 5) { truncated = true; break; }
        names.push(entry.name);
      }
    } finally {
      handle.closeSync();
    }
    names.sort((a, b) => a.localeCompare(b));
    const entries = [];
    for (const entryName of names.slice(0, MAX_LIST_ENTRIES)) {
      if (opts.denylist?.length) {
        try {
          assertNotDenied(opts.denylist, [...segments, entryName]);
        } catch {
          continue;
        }
      }
      try {
        const lst = fs.lstatSync(`${dir.path}/${entryName}`);
        entries.push({
          name: entryName,
          type: lst.isSymbolicLink() ? 'symlink' : lst.isDirectory() ? 'dir' : lst.isFile() ? 'file' : 'other',
          size: lst.isFile() ? lst.size : 0,
          modifiedAt: Math.round(lst.mtimeMs),
        });
      } catch { /* entry vanished mid-list */ }
    }
    entries.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
    return { path: segments.join('/') || '.', entries, truncated: truncated || names.length > MAX_LIST_ENTRIES };
  } finally {
    dir.close();
  }
}

export function readFileWithin(base: string, rel: string, opts: FileOpOptions = {}) {
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments);
  const parent = anchorSegments(base, segments.slice(0, -1), { containWithin: opts.containWithin });
  try {
    let fd: number;
    try {
      fd = fs.openSync(`${parent.path}/${segments[segments.length - 1]}`,
        fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new AgentError(404, 'file not found');
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        throw new AgentError(400, 'refusing to read through a symlink');
      }
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new AgentError(400, 'path is not a file');
      if (stat.size > MAX_FILE_BYTES) throw new AgentError(413, `file exceeds ${MAX_FILE_BYTES} bytes`);
      const buf = Buffer.alloc(stat.size);
      // Round8: read in a loop and report the bytes actually read —
      // a single readSync could short-read, and a file shrinking
      // mid-read returned zero-padded content the editor would then
      // save back over the real file. The sha256 is the editor
      // version token: a later save must present it (see
      // writeFileWithin expectedSha256) so a stale tab cannot
      // clobber a newer save or a game rewrite.
      let read = 0;
      while (read < stat.size) {
        const n = fs.readSync(fd, buf, read, stat.size - read, read);
        if (n === 0) break;
        read += n;
      }
      const content = read === stat.size ? buf : buf.subarray(0, read);
      return {
        content,
        size: read,
        modifiedAt: Math.round(stat.mtimeMs),
        sha256: createHash('sha256').update(content).digest('hex'),
      };
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    parent.close();
  }
}

export function writeFileWithin(
  base: string,
  rel: string,
  body: Uint8Array,
  opts: FileOpOptions & {
    exclusive?: boolean;
    maxBytes?: number;
    /** Round8 editor stale-overwrite guard: sha256 of the content
     *  the editor opened. The write only lands when the file on
     *  disk still hashes to exactly this — a stale tab (another
     *  tab/staff/the game saved meanwhile) gets 409 instead of
     *  silently clobbering, and a deleted file is not resurrected. */
    expectedSha256?: string;
  } = {},
) {
  const maxBytes = opts.maxBytes ?? MAX_FILE_BYTES;
  if (body.length > maxBytes) throw new AgentError(413, `file exceeds ${maxBytes} bytes`);
  if (opts.expectedSha256 !== undefined
    && !/^[a-f0-9]{64}$/.test(opts.expectedSha256)) {
    throw new AgentError(400, 'expected file version is malformed');
  }
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments);
  const parent = anchorSegments(base, segments.slice(0, -1), {
    create: true,
    containWithin: opts.containWithin,
  });
  const name = segments[segments.length - 1];
  const target = `${parent.path}/${name}`;
  let existingMode: number | null = null;
  let existingOwner: { uid: number; gid: number } | null = null;
  let existingSize: number | null = null;
  try {
    try {
      const lst = fs.lstatSync(target);
      existingMode = lst.mode & 0o777;
      existingOwner = { uid: lst.uid, gid: lst.gid };
      existingSize = lst.size;
      if (opts.exclusive) throw new AgentError(409, 'file already exists');
      if (lst.isSymbolicLink()) throw new AgentError(400, 'refusing to write through a symlink');
      if (!lst.isFile()) throw new AgentError(400, 'path exists and is not a file');
    } catch (error) {
      if (error instanceof AgentError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      /* does not exist yet: fine */
    }
    if (opts.expectedSha256 !== undefined) {
      // Round8: compare against the file as it is NOW, inside the
      // per-server lock the route holds. Missing (deleted/renamed
      // since the editor opened it) or grown past the editor cap
      // can never match the opened version.
      const stale = () => new AgentError(409,
        'file has changed since it was opened; reload it before saving');
      if (existingSize === null || existingSize > maxBytes) throw stale();
      let fd: number;
      try {
        fd = fs.openSync(target,
          fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      } catch {
        throw stale();
      }
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > maxBytes) throw stale();
        const hash = createHash('sha256');
        const chunk = Buffer.alloc(256 * 1024);
        let offset = 0;
        for (;;) {
          const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
          if (n === 0) break;
          hash.update(chunk.subarray(0, n));
          offset += n;
          if (offset > maxBytes) throw stale();
        }
        if (hash.digest('hex') !== opts.expectedSha256) throw stale();
      } finally {
        fs.closeSync(fd);
      }
    }
    // Atomic replace via a temp file created inside the anchored parent;
    // rename through the same anchor cannot be redirected by a symlink
    // swapped in for the parent, and rename never follows a destination
    // symlink (it replaces the link itself, inside the server dir).
    const tmp = `${parent.path}/.mica-tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, body, { flag: 'wx', mode: 0o600 });
      // Bughunt19: atomic replace must not widen a 600 file to 644 or
      // strip the executable bit / owner the container relies on.
      if (existingMode !== null) fs.chmodSync(tmp, existingMode);
      if (existingOwner) { try { fs.chownSync(tmp, existingOwner.uid, existingOwner.gid); } catch { /* non-root dev */ } }
      fs.renameSync(tmp, target);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
    return {
      path: segments.join('/'),
      size: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
    };
  } finally {
    parent.close();
  }
}

export function mkdirWithin(base: string, rel: string, opts: FileOpOptions = {}) {
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments);
  const dir = anchorSegments(base, segments, { create: true, containWithin: opts.containWithin });
  dir.close();
  return { path: segments.join('/') };
}

export function renameWithin(base: string, fromRel: string, toRel: string, opts: FileOpOptions = {}) {
  const from = fileSegments(fromRel);
  const to = fileSegments(toRel);
  assertNotDenied(opts.denylist, from, { protectAncestors: true });
  assertNotDenied(opts.denylist, to, { protectAncestors: true });
  const fromParent = anchorSegments(base, from.slice(0, -1), { containWithin: opts.containWithin });
  try {
    const toParent = anchorSegments(base, to.slice(0, -1), {
      create: true,
      containWithin: opts.containWithin,
    });
    try {
      const src = `${fromParent.path}/${from[from.length - 1]}`;
      const dst = `${toParent.path}/${to[to.length - 1]}`;
      try {
        fs.lstatSync(src);
      } catch {
        throw new AgentError(404, 'file not found');
      }
      let dstStat: ReturnType<typeof fs.lstatSync> | null = null;
      try {
        dstStat = fs.lstatSync(dst);
      } catch { /* destination does not exist yet */ }
      if (dstStat && !opts.replace) {
        throw new AgentError(409, 'destination already exists');
      }
      if (dstStat && opts.replace) {
        const srcStat = fs.lstatSync(src);
        if (!srcStat.isFile() || srcStat.isSymbolicLink()
          || !dstStat.isFile() || dstStat.isSymbolicLink()) {
          throw new AgentError(409,
            'replace rename only overwrites a regular file with a regular file');
        }
      }
      /* POSIX rename(2) atomically replaces the destination file:
         readers see the old or the new jar, never a missing/half one. */
      fs.renameSync(src, dst);
      return { from: from.join('/'), to: to.join('/') };
    } finally {
      toParent.close();
    }
  } finally {
    fromParent.close();
  }
}

const MAX_DELETE_ENTRIES = 200_000;
const MAX_DELETE_DEPTH = 64;

/** Iterative, entry-budgeted recursive delete (M12): deep/wide customer
 *  trees cannot stack-overflow or stall the agent unboundedly. A counting
 *  pass refuses over-budget trees before anything is deleted; the delete
 *  pass is post-order through fd-anchored directories (symlinks are
 *  unlinked, never followed), holding one fd per depth level. */
function deleteAnchored(parent: AnchoredDir, name: string): void {
  const target = `${parent.path}/${name}`;
  const lst = fs.lstatSync(target);
  if (!lst.isDirectory() || lst.isSymbolicLink()) {
    fs.unlinkSync(target);
    return;
  }
  interface Frame {
    dir: AnchoredDir;
    parentDir: AnchoredDir;
    name: string;
    names: string[];
    index: number;
    depth: number;
    truncated: boolean;
  }
  const walk = (deleteEntries: boolean): void => {
    let seen = 0;
    const rootDir = openDirAnchored(target);
    const rootNames = readDirNamesCapped(rootDir.path, MAX_DELETE_ENTRIES + 1);
    const stack: Frame[] = [{
      dir: rootDir, parentDir: parent, name,
      names: rootNames.names, index: 0, depth: 1, truncated: rootNames.truncated,
    }];
    try {
      while (stack.length) {
        const frame = stack[stack.length - 1];
        if (frame.index >= frame.names.length && frame.truncated && deleteEntries) {
          // More entries than the capped read returned (tree grew
          // between the counting and delete passes): refill with the
          // next batch instead of rmdir-ing a non-empty directory.
          const refill = readDirNamesCapped(frame.dir.path, MAX_DELETE_ENTRIES + 1);
          frame.names = refill.names;
          frame.index = 0;
          frame.truncated = refill.truncated;
          if (frame.names.length) continue;
        }
        if (frame.index >= frame.names.length) {
          frame.dir.close();
          stack.pop();
          if (deleteEntries) fs.rmdirSync(`${frame.parentDir.path}/${frame.name}`);
          continue;
        }
        const entryName = frame.names[frame.index++];
        if (++seen > MAX_DELETE_ENTRIES) {
          throw new AgentError(413, `directory has too many entries to delete at once (max ${MAX_DELETE_ENTRIES})`);
        }
        const childPath = `${frame.dir.path}/${entryName}`;
        const child = fs.lstatSync(childPath);
        if (child.isDirectory() && !child.isSymbolicLink()) {
          if (frame.depth >= MAX_DELETE_DEPTH) {
            throw new AgentError(413, `directory tree too deep to delete (max ${MAX_DELETE_DEPTH} levels)`);
          }
          const childDir = openDirAnchored(childPath);
          const childNames = readDirNamesCapped(
            childDir.path, MAX_DELETE_ENTRIES - seen + 1);
          stack.push({
            dir: childDir, parentDir: frame.dir, name: entryName,
            names: childNames.names, index: 0, depth: frame.depth + 1,
            truncated: childNames.truncated,
          });
        } else if (deleteEntries) {
          fs.unlinkSync(childPath);
        }
      }
    } catch (error) {
      for (const frame of stack) frame.dir.close();
      throw error;
    }
  };
  walk(false);
  walk(true);
}

export function deleteWithin(base: string, rel: string, opts: FileOpOptions = {}) {
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments, { protectAncestors: true });
  const parent = anchorSegments(base, segments.slice(0, -1), { containWithin: opts.containWithin });
  try {
    try {
      deleteAnchored(parent, segments[segments.length - 1]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new AgentError(404, 'file not found');
      }
      throw error;
    }
    return { path: segments.join('/') };
  } finally {
    parent.close();
  }
}

export function chmodWithin(
  base: string,
  rel: string,
  mode: string,
  opts: FileOpOptions = {},
) {
  if (!/^[0-7]{3,4}$/.test(mode)) throw new AgentError(400, 'mode must be octal like 644 or 755');
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments, { protectAncestors: true });
  const parent = anchorSegments(base, segments.slice(0, -1), { containWithin: opts.containWithin });
  try {
    const target = `${parent.path}/${segments[segments.length - 1]}`;
    /* Bughunt8: strip setuid/setgid/sticky — chmod 4755 on a
       root-owned workspace file planted a setuid-root binary. */
    const masked = Number.parseInt(mode, 8) & 0o777;
    // Bughunt19: lstat+chmodSync(path) is a symlink-swap race — the
    // container could point the final component at /etc/mica-agent.env
    // between check and chmod. Open O_NOFOLLOW and fchmod the fd, so
    // the inode checked is the inode chmodded. O_NONBLOCK keeps a
    // planted FIFO from hanging the open; fstat then refuses
    // FIFOs/devices/sockets outright.
    let fd: number;
    try {
      fd = fs.openSync(target, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new AgentError(404, 'file not found');
      if (code === 'ELOOP') {
        throw new AgentError(400, 'refusing to chmod through a symlink');
      }
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() && !stat.isDirectory()) {
        throw new AgentError(400, 'path is not a regular file or directory');
      }
      fs.fchmodSync(fd, masked);
    } finally { fs.closeSync(fd); }
    return { path: segments.join('/'), mode: masked.toString(8).padStart(3, '0') };
  } finally {
    parent.close();
  }
}

/** F1: inode budget derived from the byte quota (avg 16KiB/entry,
 *  floored so small code plans still hold a node_modules, capped so
 *  the sampler walk stays bounded). */
export function diskInodeLimit(diskMb: number): number {
  if (!(diskMb > 0)) return 0;
  return Math.min(250_000, Math.max(20_000, Math.round(diskMb * 64)));
}

export interface DirectoryUsage {
  bytes: number;
  entries: number;
  /** Walk hit the entry cap: true usage is at least this much. */
  truncated: boolean;
}


/** Read at most `cap` names from a directory without materializing
 *  the whole listing. fs.readdirSync on a tenant directory with
 *  millions of entries (created between disk-sampler ticks, before
 *  the inode quota stops the container) allocated the full name
 *  array — and backup collection then localeCompare-sorted it —
 *  synchronously on the agent event loop, stalling every tenant on
 *  the node. Incremental opendir reads stop at the caller's budget;
 *  `truncated` reports that more names exist beyond the cap. */
export function readDirNamesCapped(
  dirPath: string, cap: number,
): { names: string[]; truncated: boolean } {
  const names: string[] = [];
  const handle = fs.opendirSync(dirPath);
  try {
    for (;;) {
      const entry = handle.readSync();
      if (!entry) return { names, truncated: false };
      if (names.length >= cap) return { names, truncated: true };
      names.push(entry.name);
    }
  } finally {
    handle.closeSync();
  }
}

/** Total bytes + entries under a server dir (bounded walk).
 *  Hardlinks counted once; sparse files count allocated blocks. */
export function directoryUsageDetailed(base: string, maxEntries = 100_000): DirectoryUsage {
  let total = 0;
  let seen = 0;
  const hardlinks = new Set<string>();
  const stack: Array<{ dir: string; depth: number }> = [{ dir: base, depth: 0 }];
  while (stack.length) {
    const { dir, depth } = stack.pop()!;
    let names: string[];
    try {
      // Never materialize more names than the remaining entry budget.
      names = readDirNamesCapped(dir, maxEntries - seen + 1).names;
    } catch {
      continue;
    }
    for (const name of names) {
      if (++seen > maxEntries) return { bytes: total, entries: seen, truncated: true };
      const child = `${dir}/${name}`;
      try {
        const lst = fs.lstatSync(child);
        if (lst.isDirectory() && !lst.isSymbolicLink()) {
          // Depth bound: a tenant tree nested thousands deep would
          // otherwise grow the stack with ever-longer path strings.
          if (depth >= 128) return { bytes: total, entries: seen, truncated: true };
          stack.push({ dir: child, depth: depth + 1 });
        }
        else if (lst.isFile()) {
          if (lst.nlink > 1) {
            const key = `${lst.dev}:${lst.ino}`;
            if (hardlinks.has(key)) continue;
            hardlinks.add(key);
          }
          const allocated = typeof lst.blocks === 'number' && lst.blocks > 0
            ? lst.blocks * 512
            : lst.size;
          total += Math.min(lst.size, allocated);
        }
      } catch { /* vanished mid-walk */ }
    }
  }
  return { bytes: total, entries: seen, truncated: false };
}

/** Back-compat wrapper: Infinity when the entry cap is exceeded (M4):
 *  an under-count would silently disable the quota exactly for the
 *  trees that abuse it. */
export function directoryUsageBytes(base: string, maxEntries = 100_000): number {
  const usage = directoryUsageDetailed(base, maxEntries);
  return usage.truncated ? Number.POSITIVE_INFINITY : usage.bytes;
}

export interface DiskQuotaSample extends DirectoryUsage {
  name: string;
  diskMb: number;
  quotaBytes: number;
  inodeLimit: number;
  overQuota: boolean;
  reason: 'bytes' | 'inodes' | null;
  at: number;
}

/** Pure quota verdict (unit-tested). A truncated walk is over quota:
 *  the entry cap is the inode limit, so truncation means inodes blown. */
export function diskQuotaVerdict(
  usage: DirectoryUsage, diskMb: number,
): { overQuota: boolean; reason: 'bytes' | 'inodes' | null; quotaBytes: number; inodeLimit: number } {
  const quotaBytes = diskMb > 0 ? diskMb * 1024 * 1024 : 0;
  const inodeLimit = diskInodeLimit(diskMb);
  if (!(diskMb > 0)) return { overQuota: false, reason: null, quotaBytes, inodeLimit };
  if (usage.truncated || usage.entries > inodeLimit) {
    return { overQuota: true, reason: 'inodes', quotaBytes, inodeLimit };
  }
  if (usage.bytes > quotaBytes) return { overQuota: true, reason: 'bytes', quotaBytes, inodeLimit };
  return { overQuota: false, reason: null, quotaBytes, inodeLimit };
}

/** Honest enforcement flag: the bind-mounted server dir is capped by
 *  the sampler (StorageOpt only sizes the writable layer), so quota
 *  is enforced exactly when the sampler runs and a quota is set. */
export function diskQuotaEnforcedFor(diskMb: number, samplerMs = config.diskSamplerMs): boolean {
  return diskMb > 0 && samplerMs > 0;
}

const lastDiskSamples = new Map<string, DiskQuotaSample>();

/** Measure one server dir against its meta quota and remember the
 *  sample for /stats. Returns null when no quota is set. */
export function measureDiskQuota(
  server: { name: string; dir: string; meta: ServerMeta | null },
  now = Date.now(),
): DiskQuotaSample | null {
  const diskMb = server.meta?.resources.diskMb ?? 0;
  if (!(diskMb > 0)) return null;
  const usage = directoryUsageDetailed(server.dir, diskInodeLimit(diskMb));
  const verdict = diskQuotaVerdict(usage, diskMb);
  const sample: DiskQuotaSample = {
    name: server.name, diskMb, ...usage, ...verdict, at: now,
  };
  lastDiskSamples.set(server.name, sample);
  if (!usage.truncated) diskUsageCache.setWalked(server.name, usage.bytes, now);
  return sample;
}

/** Cached sample for /stats, re-measuring when stale (>30s) so the
 *  panel sees current usage without a walk on every poll. */
function diskSampleForStats(server: ManagedServer): DiskQuotaSample | null {
  const cached = lastDiskSamples.get(server.name);
  if (cached && Date.now() - cached.at < 30_000
    && cached.diskMb === (server.meta?.resources.diskMb ?? 0)) return cached;
  return measureDiskQuota(server);
}

export interface DiskSweepEntry {
  name: string;
  dir: string;
  diskMb: number;
  running: boolean;
}

/** F1 sampler core (injectable stop for tests): measure every quota'd
 *  server; stop running containers over quota. Stopped servers are
 *  only sampled — start is refused while over quota (powerServer). */
export async function runDiskQuotaSweep(
  entries: DiskSweepEntry[],
  stop: (entry: DiskSweepEntry, sample: DiskQuotaSample) => Promise<void>,
  now = Date.now(),
): Promise<DiskQuotaSample[]> {
  const samples: DiskQuotaSample[] = [];
  for (const entry of entries) {
    if (!(entry.diskMb > 0)) continue;
    // Each walk is synchronous (up to the inode cap in lstats);
    // yield between servers so health/power/file ops for other
    // tenants interleave instead of waiting out the whole sweep.
    await new Promise((resolve) => setImmediate(resolve));
    const usage = directoryUsageDetailed(entry.dir, diskInodeLimit(entry.diskMb));
    const sample: DiskQuotaSample = {
      name: entry.name, diskMb: entry.diskMb, ...usage,
      ...diskQuotaVerdict(usage, entry.diskMb), at: now,
    };
    lastDiskSamples.set(entry.name, sample);
    if (!usage.truncated) diskUsageCache.setWalked(entry.name, usage.bytes, now);
    samples.push(sample);
    if (sample.overQuota && entry.running) {
      console.warn(
        `mica-agent disk quota: stopping ${entry.name} `
        + `(${sample.reason}: ${sample.bytes} bytes, ${sample.entries} entries, plan ${entry.diskMb}MB)`);
      await stop(entry, sample).catch((error) =>
        console.warn(`mica-agent disk quota: stop failed for ${entry.name}:`,
          error instanceof Error ? error.message : String(error)));
    }
  }
  return samples;
}

let diskSweepBusy = false;
/** Periodic sampler over every server meta on this node. */
async function diskQuotaSweep(): Promise<void> {
  if (diskSweepBusy || config.diskSamplerMs <= 0) return;
  diskSweepBusy = true;
  try {
    let files: string[] = [];
    try { files = fs.readdirSync(path.join(config.dataDir, '.meta')); } catch { return; }
    const entries: DiskSweepEntry[] = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const name = file.slice(0, -5);
      if (!NAME_RE.test(name)) continue;
      const meta = readMeta(name);
      if (!meta || !(meta.resources.diskMb > 0)) continue;
      const server = await resolveManaged(name).catch(() => null);
      entries.push({
        name, dir: serverDir(name), diskMb: meta.resources.diskMb,
        running: server !== null
          && record(server.inspect.State).Running === true,
      });
    }
    await runDiskQuotaSweep(entries, async (entry) => {
      // Serialize with panel power/file ops for this server, and
      // re-resolve inside the lock (state may have changed).
      await withServerLock(entry.name, async () => {
        const server = await resolveManaged(entry.name).catch(() => null);
        if (!server || record(server.inspect.State).Running !== true) return;
        const fresh = measureDiskQuota(server);
        if (fresh?.overQuota) await powerServer(server, 'stop');
      }, { bypassQueueCap: true });
    });
  } finally {
    diskSweepBusy = false;
  }
}

/** Size of an existing file inside the server dir (0 when absent), for
 *  quota accounting that subtracts the file being replaced (M4). */
export function fileSizeWithin(base: string, rel: string, opts: FileOpOptions = {}): number {
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments);
  let parent: AnchoredDir;
  try {
    parent = anchorSegments(base, segments.slice(0, -1), { containWithin: opts.containWithin });
  } catch (error) {
    if (error instanceof AgentError && error.status === 404) return 0;
    throw error;
  }
  try {
    try {
      const lst = fs.lstatSync(`${parent.path}/${segments[segments.length - 1]}`);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new AgentError(400, 'path exists and is not a regular file');
      }
      return lst.size;
    } catch (error) {
      if (error instanceof AgentError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
  } finally {
    parent.close();
  }
}

/**
 * H2 (bughunt9): quota accounting cache. A modpack staging run writes
 * up to 1500 files; walking the whole tree (up to 100k entries,
 * synchronously, under the per-server lock) for EVERY write blocks
 * the agent event loop for every server on the node. Cache the walked
 * total briefly and apply per-write deltas; re-walk after a short TTL
 * or a bounded number of writes so external growth (the game server
 * itself writing its world) is re-measured promptly. Rename/delete/
 * restore invalidate explicitly.
 */
export class DiskUsageCache {
  private entries = new Map<string, { used: number; at: number; writes: number }>();
  constructor(
    private ttlMs = 10_000,
    private maxWrites = 256,
  ) {}
  /** Cached usage, or null when a fresh walk is required. */
  get(name: string, now = Date.now()): number | null {
    const entry = this.entries.get(name);
    if (!entry) return null;
    if (now - entry.at > this.ttlMs || entry.writes >= this.maxWrites) return null;
    return entry.used;
  }
  setWalked(name: string, used: number, now = Date.now()) {
    this.entries.set(name, { used, at: now, writes: 0 });
  }
  applyWrite(name: string, deltaBytes: number) {
    const entry = this.entries.get(name);
    if (!entry) return;
    entry.used = Math.max(0, entry.used + deltaBytes);
    entry.writes += 1;
  }
  invalidate(name: string) {
    this.entries.delete(name);
  }
}
const diskUsageCache = new DiskUsageCache();

function fileOpts(server: ManagedServer): FileOpOptions {
  // M11 fail closed: without readable meta the denylist/quota are unknown,
  // so file operations refuse instead of running unprotected. Recreate the
  // server (or restore its meta) to recover.
  if (!server.meta) {
    throw new AgentError(503, 'server metadata is missing or corrupt; file operations are disabled until the server is recreated');
  }
  // Union the marker in for metas written before bughunt54.
  return {
    denylist: [...new Set([INSTALL_MARKER, ...server.meta.fileDenylist])],
    containWithin: config.dataDir,
  };
}

function listFiles(server: ManagedServer, rel: string): Response {
  return json(listFilesWithin(server.dir, rel, fileOpts(server)));
}

function readFile(server: ManagedServer, rel: string): Response {
  const { content, size, modifiedAt, sha256 } = readFileWithin(server.dir, rel, fileOpts(server));
  return new Response(content, {
    headers: {
      'content-type': 'application/octet-stream',
      'x-file-size': String(size),
      'x-file-modified-at': String(modifiedAt),
      // Round8 editor version token (see writeFileWithin).
      'x-file-sha256': sha256,
    },
  });
}

async function writeFile(
  server: ManagedServer,
  rel: string,
  req: Request,
  upload = false,
  // Round8: editor precondition, carried in the query string so the
  // request signature (method + path?query + body hash) covers it.
  precondition: { expectedSha256?: string; createOnly?: boolean } = {},
): Promise<Response> {
  const maxBytes = upload ? MAX_UPLOAD_BYTES : MAX_FILE_BYTES;
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw new AgentError(413, `file exceeds ${maxBytes} bytes`);
  // Read (and cap) the body BEFORE touching the filesystem, so a slow
  // upload cannot widen a check-then-write race window.
  const { bytes, truncated } = await readCapped(req, maxBytes);
  if (truncated) throw new AgentError(413, `file exceeds ${maxBytes} bytes`);
  const opts = fileOpts(server);
  // M4 + đợt 23: the route holds withServerLock across re-resolve +
  // this quota check + write (replacing a file subtracts its current
  // size instead of double-counting it), so a restore/power/delete
  // cannot interleave between resolve and write.
  const diskMb = server.meta?.resources.diskMb ?? 0;
  let replacedBytes = 0;
  if (diskMb > 0) {
    try {
      replacedBytes = fileSizeWithin(server.dir, rel, opts);
    } catch (error) {
      if (!(error instanceof AgentError) || error.status !== 404) throw error;
    }
    let used = diskUsageCache.get(server.name);
    if (used === null) {
      used = directoryUsageBytes(server.dir);
      if (Number.isFinite(used)) diskUsageCache.setWalked(server.name, used);
    }
    if (used - replacedBytes + bytes.length > diskMb * 1024 * 1024) {
      throw new AgentError(413, `disk quota exceeded (${diskMb}MB plan)`);
    }
  }
  const result = writeFileWithin(server.dir, rel, bytes, {
    ...opts,
    maxBytes,
    ...(precondition.expectedSha256
      ? { expectedSha256: precondition.expectedSha256 } : {}),
    ...(precondition.createOnly ? { exclusive: true } : {}),
  });
  if (diskMb > 0) diskUsageCache.applyWrite(server.name, bytes.length - replacedBytes);
  return json({ ok: true, path: result.path, size: result.size, sha256: result.sha256 });
}

/* ------------------------------------------------------------------ */
/* Backup archives (tar.gz of egg backup paths)                        */
/*                                                                     */
/* The panel owns scheduling/metadata/storage; the agent only turns    */
/* the egg's backup paths into a tar.gz stream and extracts one back.  */
/* Same fd-anchored, denylist-aware rules as the file API: symlinks    */
/* are never followed or archived, .env* secret files are always       */
/* skipped, and restore only accepts regular files/dirs whose paths    */
/* stay inside the requested backup paths. Restore validates the whole */
/* archive from a temp file BEFORE deleting the current paths, so a    */
/* corrupt upload cannot wipe a server (the panel additionally takes   */
/* a pre-restore backup and stops the container first).                */
/* ------------------------------------------------------------------ */

export const MAX_BACKUP_PATHS = 64;
export const MAX_BACKUP_ENTRIES = 200_000;
/** L6: walk/restore depth cap — recursion holds an fd per level. */
export const MAX_BACKUP_DEPTH = 64;
const DEFAULT_BACKUP_MAX_BYTES = 32 * 1024 * 1024 * 1024;

export function backupMaxBytes(): number {
  const raw = Number(process.env.MICA_AGENT_BACKUP_MAX_BYTES ?? 0);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_BACKUP_MAX_BYTES;
}

const SECRET_FILE_RE = /^(\.env($|\.(?!example$|sample$|template$))|\.envrc$)/;

/** Validate + canonicalize requested backup paths: relative, non-root,
 *  deduped, nested duplicates dropped (parent covers child). */
export function normalizeBackupPaths(raw: unknown): string[][] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_BACKUP_PATHS) {
    throw new AgentError(400, `paths must be 1..${MAX_BACKUP_PATHS} relative paths`);
  }
  const seen = new Map<string, string[]>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length > 512) {
      throw new AgentError(400, 'backup path must be a short relative path');
    }
    const segments = canonicalSegments(entry);
    if (!segments.length) throw new AgentError(400, 'backup path must not be the server root');
    seen.set(segments.join('/'), segments);
  }
  const all = [...seen.values()].sort((a, b) => a.length - b.length);
  return all.filter((segments, index) =>
    !all.slice(0, index).some((parent) =>
      parent.length < segments.length
      && parent.every((segment, i) => segment === segments[i])));
}

interface ArchiveEntry {
  segments: string[];
  type: 'file' | 'dir';
  size: number;
  mode: number;
  mtimeMs: number;
}

export interface BackupArchiveResult {
  stream: ReadableStream<Uint8Array>;
  included: string[];
  skipped: string[];
  entries: number;
  totalBytes: number;
}

function collectArchiveEntries(
  base: string,
  pathSegments: string[][],
  opts: FileOpOptions & { maxEntries?: number; maxBytes?: number },
): { entries: ArchiveEntry[]; included: string[]; skipped: string[]; totalBytes: number } {
  const maxEntries = opts.maxEntries ?? MAX_BACKUP_ENTRIES;
  const maxBytes = opts.maxBytes ?? backupMaxBytes();
  const entries: ArchiveEntry[] = [];
  const included: string[] = [];
  const skipped: string[] = [];
  let totalBytes = 0;
  // Visited-name budget: skipped entries (symlinks, secrets,
  // denylisted) never push, so the entry cap alone did not bound
  // walk work on a directory of millions of symlinks.
  let visited = 0;

  const push = (entry: ArchiveEntry) => {
    entries.push(entry);
    totalBytes += entry.size;
    if (entries.length > maxEntries) throw new AgentError(413, `backup exceeds ${maxEntries} entries`);
    if (totalBytes > maxBytes) throw new AgentError(413, `backup exceeds ${maxBytes} bytes`);
  };

  const walk = (dir: AnchoredDir, segments: string[]) => {
    if (segments.length > MAX_BACKUP_DEPTH) {
      throw new AgentError(413, `backup exceeds ${MAX_BACKUP_DEPTH} directory depth`);
    }
    const { names } = readDirNamesCapped(dir.path, maxEntries - visited + 1);
    for (const name of names.sort((a, b) => a.localeCompare(b))) {
      if (++visited > maxEntries) {
        throw new AgentError(413, `backup exceeds ${maxEntries} entries`);
      }
      const childSegments = [...segments, name];
      if (SECRET_FILE_RE.test(name)) continue;
      try {
        assertNotDenied(opts.denylist, childSegments);
      } catch {
        continue; // denylisted subtree stays out of the archive
      }
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(`${dir.path}/${name}`);
      } catch {
        continue; // vanished mid-walk (live server)
      }
      if (lst.isSymbolicLink()) continue; // never follow or archive links
      if (lst.isDirectory()) {
        push({ segments: childSegments, type: 'dir', size: 0, mode: lst.mode & 0o777, mtimeMs: lst.mtimeMs });
        const child = openDirAnchored(`${dir.path}/${name}`);
        try {
          walk(child, childSegments);
        } finally {
          child.close();
        }
      } else if (lst.isFile()) {
        push({ segments: childSegments, type: 'file', size: lst.size, mode: lst.mode & 0o777, mtimeMs: lst.mtimeMs });
      }
      // sockets/fifos/devices are not archivable; skip silently
    }
  };

  for (const segments of pathSegments) {
    assertNotDenied(opts.denylist, segments);
    if (SECRET_FILE_RE.test(segments[segments.length - 1])) {
      skipped.push(segments.join('/'));
      continue;
    }
    let parent: AnchoredDir;
    try {
      parent = anchorSegments(base, segments.slice(0, -1), { containWithin: opts.containWithin });
    } catch (error) {
      if (error instanceof AgentError && error.status === 404) {
        skipped.push(segments.join('/'));
        continue;
      }
      throw error;
    }
    try {
      const name = segments[segments.length - 1];
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(`${parent.path}/${name}`);
      } catch {
        skipped.push(segments.join('/'));
        continue;
      }
      if (lst.isSymbolicLink() || (!lst.isDirectory() && !lst.isFile())) {
        skipped.push(segments.join('/'));
        continue;
      }
      included.push(segments.join('/'));
      if (lst.isFile()) {
        push({ segments, type: 'file', size: lst.size, mode: lst.mode & 0o777, mtimeMs: lst.mtimeMs });
      } else {
        push({ segments, type: 'dir', size: 0, mode: lst.mode & 0o777, mtimeMs: lst.mtimeMs });
        const dir = openDirAnchored(`${parent.path}/${name}`);
        try {
          walk(dir, segments);
        } finally {
          dir.close();
        }
      }
    } finally {
      parent.close();
    }
  }
  return { entries, included, skipped, totalBytes };
}

/* --- minimal ustar writer (pax path for long names, base-256 size) --- */

function tarOctal(buf: Buffer, offset: number, length: number, value: number) {
  const text = Math.max(0, Math.trunc(value)).toString(8).padStart(length - 1, '0');
  buf.write(text.slice(-(length - 1)), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function tarSize(buf: Buffer, offset: number, length: number, value: number) {
  if (value < 0o77777777777) {
    tarOctal(buf, offset, length, value);
    return;
  }
  // GNU base-256: high bit of first byte set, big-endian magnitude.
  buf.fill(0, offset, offset + length);
  buf[offset] = 0x80;
  let remaining = BigInt(value);
  for (let i = offset + length - 1; i > offset && remaining > 0n; i--) {
    buf[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
}

function tarHeader(name: string, size: number, mode: number, mtimeMs: number, typeflag: string): Buffer {
  const buf = Buffer.alloc(512);
  buf.write(name.slice(0, 100), 0, 100, 'utf8');
  tarOctal(buf, 100, 8, mode || 0o644);
  tarOctal(buf, 108, 8, 0); // uid
  tarOctal(buf, 116, 8, 0); // gid
  tarSize(buf, 124, 12, size);
  tarOctal(buf, 136, 12, Math.floor(mtimeMs / 1000));
  buf.fill(0x20, 148, 156); // checksum field counts as spaces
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

function paxPathHeader(name: string): Buffer[] {
  const record = ` path=${name}\n`;
  // Pax record length counts BYTES, not UTF-16 code units: a
  // multibyte path measured in characters declares a short record.
  const recordBytes = Buffer.byteLength(record, 'utf8');
  let length = recordBytes + String(recordBytes).length;
  // Length prefix includes its own digits; iterate to a fixed point.
  while (String(length).length + recordBytes !== length) {
    length = String(length).length + recordBytes;
  }
  const data = Buffer.from(`${length}${record}`, 'utf8');
  const header = tarHeader('pax-header', data.length, 0o644, 0, 'x');
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return [header, padded];
}

const tarPad = (size: number) => Buffer.alloc((512 - (size % 512)) % 512);

/**
 * Stream a tar.gz of `paths` inside `base`. Throws before streaming when
 * nothing exists (404) or caps are exceeded, so the panel never stores an
 * empty/oversized artifact.
 */
export function createBackupArchiveWithin(
  base: string,
  rawPaths: unknown,
  opts: FileOpOptions & { maxEntries?: number; maxBytes?: number } = {},
): BackupArchiveResult {
  const pathSegments = normalizeBackupPaths(rawPaths);
  const { entries, included, skipped, totalBytes } = collectArchiveEntries(base, pathSegments, opts);
  if (!included.length) {
    throw new AgentError(404, 'none of the backup paths exist on the server');
  }
  const gzip = createGzip({ level: 6 });
  const produce = async () => {
    const write = (chunk: Buffer) => new Promise<void>((resolveWrite, rejectWrite) => {
      gzip.write(chunk, (error) => (error ? rejectWrite(error) : resolveWrite()));
    });
    for (const entry of entries) {
      const name = entry.segments.join('/') + (entry.type === 'dir' ? '/' : '');
      if (Buffer.byteLength(name) > 100) {
        for (const chunk of paxPathHeader(name)) await write(chunk);
      }
      await write(tarHeader(name, entry.type === 'file' ? entry.size : 0, entry.mode, entry.mtimeMs, entry.type === 'dir' ? '5' : '0'));
      if (entry.type !== 'file') continue;
      // Re-anchor the parent and open O_NOFOLLOW: a directory swapped for
      // a symlink since the walk cannot redirect the read outside.
      // O_NONBLOCK + fstat: a regular file swapped for a FIFO since the
      // walk must fail the backup, not hang it waiting for a writer.
      const parent = anchorSegments(base, entry.segments.slice(0, -1), { containWithin: opts.containWithin });
      let fd: number;
      try {
        fd = fs.openSync(`${parent.path}/${entry.segments[entry.segments.length - 1]}`,
          fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      } finally {
        parent.close();
      }
      if (!fs.fstatSync(fd).isFile()) {
        fs.closeSync(fd);
        throw new AgentError(400,
          `backup entry is no longer a regular file: ${entry.segments.join('/').slice(0, 80)}`);
      }
      try {
        let remaining = entry.size;
        const chunk = Buffer.alloc(256 * 1024);
        while (remaining > 0) {
          const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
          if (read === 0) break; // file shrank mid-backup; pad below
          await write(Buffer.from(chunk.subarray(0, read)));
          remaining -= read;
        }
        if (remaining > 0) await write(Buffer.alloc(remaining));
      } finally {
        fs.closeSync(fd);
      }
      const pad = tarPad(entry.size);
      if (pad.length) await write(pad);
    }
    await write(Buffer.alloc(1024)); // end-of-archive blocks
    gzip.end();
  };
  // M5: pull-based — production starts on first pull and the gzip
  // pauses whenever the consumer queue is full, so a slow panel cannot
  // make the agent buffer the whole archive in RAM.
  let started = false;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      gzip.on('data', (chunk: Buffer) => {
        if (closed) return;
        controller.enqueue(new Uint8Array(chunk));
        if ((controller.desiredSize ?? 1) <= 0) gzip.pause();
      });
      gzip.on('end', () => {
        if (!closed) { closed = true; controller.close(); }
      });
      gzip.on('error', (error) => {
        if (!closed) { closed = true; controller.error(error); }
      });
      gzip.pause();
    },
    pull() {
      if (!started) {
        started = true;
        produce().catch((error) => gzip.destroy(error instanceof Error ? error : new Error(String(error))));
      }
      gzip.resume();
    },
    cancel() {
      closed = true;
      gzip.destroy();
    },
  }, { highWaterMark: 1 });
  return {
    stream,
    included,
    skipped,
    entries: entries.length,
    totalBytes,
  };
}

/* --- tar.gz reader / restore --- */

interface TarEntryHead {
  name: string;
  size: number;
  mode: number;
  typeflag: string;
}

function parseTarNumber(buf: Buffer, offset: number, length: number): number {
  if (buf[offset] & 0x80) {
    let value = 0n;
    for (let i = offset; i < offset + length; i++) {
      value = (value << 8n) | BigInt(i === offset ? buf[i] & 0x7f : buf[i]);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new AgentError(400, 'archive entry too large');
    return Number(value);
  }
  const text = buf.toString('ascii', offset, offset + length).replace(/\0.*$/, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new AgentError(400, 'corrupt archive header');
  return Number.parseInt(text, 8);
}

/** Round8: pax records that may ride along without changing what
 *  extraction does. Anything else — size=, linkpath=, GNU.sparse.*,
 *  hdrcharset=, xattr records — makes other tar tools extract a
 *  different file than this reader validated (parser differential),
 *  so it is refused. Panel/agent writers only ever emit path=. */
const PAX_ALLOWED_KEYS = new Set(['path', 'mtime', 'atime', 'ctime', 'comment']);
const MAX_TAR_EXTENDED_HEADER_BYTES = 1024 * 1024;

export function parsePaxRecords(data: Buffer, global: boolean): string | null {
  let offset = 0;
  let pendingPath: string | null = null;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0 || space === offset) {
      throw new AgentError(400, 'corrupt archive (bad pax record)');
    }
    const lengthText = data.toString('ascii', offset, space);
    if (!/^[0-9]+$/.test(lengthText)) {
      throw new AgentError(400, 'corrupt archive (bad pax record)');
    }
    const length = Number(lengthText);
    if (length < space - offset + 2 || offset + length > data.length
      || data[offset + length - 1] !== 0x0a) {
      throw new AgentError(400, 'corrupt archive (bad pax record)');
    }
    const record = data.toString('utf8', space + 1, offset + length - 1);
    const eq = record.indexOf('=');
    if (eq <= 0) throw new AgentError(400, 'corrupt archive (bad pax record)');
    const key = record.slice(0, eq);
    if (!PAX_ALLOWED_KEYS.has(key) || (global && key === 'path')) {
      throw new AgentError(400, `archive pax record not allowed: ${key.slice(0, 40)}`);
    }
    if (key === 'path') pendingPath = record.slice(eq + 1);
    offset += length;
  }
  return pendingPath;
}

/** Sequential tar reader over an already-gunzipped temp file. */
class TarReader {
  private offset = 0;
  private pendingName: string | null = null;
  private extendedHeaders = 0;
  constructor(
    private fd: number,
    private fileSize: number,
    private maxEntries = MAX_BACKUP_ENTRIES,
  ) {}

  private readExact(length: number): Buffer {
    if (this.offset + length > this.fileSize) throw new AgentError(400, 'truncated archive');
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(this.fd, buf, read, length - read, this.offset + read);
      if (n === 0) throw new AgentError(400, 'truncated archive');
      read += n;
    }
    this.offset += length;
    return buf;
  }

  /** Next entry head, or null at end-of-archive. Data follows via readData/skipData. */
  next(): TarEntryHead | null {
    for (;;) {
      if (this.offset + 512 > this.fileSize) {
        if (this.offset >= this.fileSize) return null;
        throw new AgentError(400, 'truncated archive');
      }
      const header = this.readExact(512);
      if (header.every((byte) => byte === 0)) return null;
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i];
      const stored = parseTarNumber(header, 148, 8);
      if (sum !== stored) throw new AgentError(400, 'corrupt archive (bad header checksum)');
      const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
      const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
      const size = parseTarNumber(header, 124, 12);
      const mode = parseTarNumber(header, 100, 8) & 0o777;
      const typeflag = String.fromCharCode(header[156] || 0x30);
      if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L') {
        // Round8: extended headers are buffered whole, so cap their
        // size (a multi-GB pax header was a RAM bomb bounded only by
        // the gunzip cap) and count them toward the entry cap (a
        // flood of pax headers was unbounded walk work). Mirrors the
        // panel reader in server/micasnap-format.ts.
        this.extendedHeaders += 1;
        if (this.extendedHeaders > this.maxEntries) {
          throw new AgentError(413, `backup exceeds ${this.maxEntries} entries`);
        }
        if (size > MAX_TAR_EXTENDED_HEADER_BYTES) {
          throw new AgentError(400, 'archive extended header too large');
        }
        const data = this.readData(size);
        if (typeflag === 'L') {
          this.pendingName = data.toString('utf8').replace(/\0.*$/, '');
        } else {
          const paxPath = parsePaxRecords(data, typeflag === 'g');
          if (paxPath !== null) this.pendingName = paxPath;
        }
        continue;
      }
      const fullName = this.pendingName ?? (prefix ? `${prefix}/${name}` : name);
      this.pendingName = null;
      return { name: fullName, size, mode, typeflag };
    }
  }

  readData(size: number): Buffer {
    const data = this.readExact(size);
    const pad = (512 - (size % 512)) % 512;
    if (pad) this.readExact(pad);
    return data;
  }

  /** Stream entry data to `sink` in chunks (or discard when sink is null). */
  copyData(size: number, sink: ((chunk: Buffer) => void) | null) {
    let remaining = size;
    while (remaining > 0) {
      const chunk = this.readExact(Math.min(256 * 1024, remaining));
      sink?.(chunk);
      remaining -= chunk.length;
    }
    const pad = (512 - (size % 512)) % 512;
    if (pad) this.readExact(pad);
  }
}

function gunzipToTemp(archivePath: string, maxBytes: number): Promise<string> {
  const tmp = `${archivePath}.tar`;
  return new Promise<string>((resolveGunzip, rejectGunzip) => {
    const input = fs.createReadStream(archivePath);
    const output = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
    let written = 0;
    const gunzip = createGunzip();
    gunzip.on('data', (chunk: Buffer) => {
      written += chunk.length;
      if (written > maxBytes) {
        input.destroy();
        gunzip.destroy(new AgentError(413, `backup exceeds ${maxBytes} bytes`));
      }
    });
    const fail = (error: Error) => {
      output.destroy();
      fs.rmSync(tmp, { force: true });
      rejectGunzip(error);
    };
    input.on('error', fail);
    gunzip.on('error', fail);
    output.on('error', fail);
    output.on('finish', () => resolveGunzip(tmp));
    input.pipe(gunzip).pipe(output);
  });
}

export interface RestoreArchiveResult {
  files: number;
  dirs: number;
  bytes: number;
  restoredPaths: string[];
}

/**
 * Extract a tar.gz file into `base`, restricted to `rawPaths`.
 * Pass 1 validates every entry (paths, types, caps) without touching the
 * server directory; only then are the current backup paths removed and
 * pass 2 extracts, so a bad archive never destroys live data.
 */
export async function restoreBackupArchiveFileWithin(
  base: string,
  archivePath: string,
  rawPaths: unknown,
  opts: FileOpOptions & {
    maxEntries?: number; maxBytes?: number;
    /* Rollback-only: paths that did not exist when the safety backup
       was taken (so the archive cannot contain them) but may have
       been created by the failed import and must be removed again.
       They are cleared like `rawPaths` but exempt from the coverage
       guard below; derived by the panel from the safety backup's
       recorded path set, never from customer input. */
    clearPaths?: unknown;
  } = {},
): Promise<RestoreArchiveResult> {
  const allowed = normalizeBackupPaths(rawPaths);
  const clearOnly = Array.isArray(opts.clearPaths) && opts.clearPaths.length
    ? normalizeBackupPaths(opts.clearPaths) : [];
  for (const segments of [...allowed, ...clearOnly]) {
    assertNotDenied(opts.denylist, segments);
  }
  const maxEntries = opts.maxEntries ?? MAX_BACKUP_ENTRIES;
  const maxBytes = opts.maxBytes ?? backupMaxBytes();
  const tarPath = await gunzipToTemp(archivePath, maxBytes + 1024 * 1024);
  try {
    const validateEntry = (head: TarEntryHead): string[] => {
      if (head.typeflag !== '0' && head.typeflag !== '\0' && head.typeflag !== '5') {
        throw new AgentError(400, `archive entry type not allowed: ${head.name.slice(0, 80)}`);
      }
      const segments = canonicalSegments(head.name.replace(/\/$/, ''));
      if (!segments.length) throw new AgentError(400, 'archive entry has empty path');
      // Round8: control characters in entry names corrupt logs and
      // panel listings; no legitimate game file carries them.
      if (/[\u0000-\u001f\u007f]/.test(segments.join('/'))) {
        throw new AgentError(400, 'archive entry path contains control characters');
      }
      const inside = [...allowed, ...clearOnly].some((parent) =>
        parent.length <= segments.length
        && parent.every((segment, i) => segment === segments[i]));
      if (!inside) throw new AgentError(400, `archive entry outside backup paths: ${head.name.slice(0, 80)}`);
      assertNotDenied(opts.denylist, segments);
      if (SECRET_FILE_RE.test(segments[segments.length - 1])) {
        throw new AgentError(400, 'archive must not contain .env secret files');
      }
      return segments;
    };

    const tarSize = fs.statSync(tarPath).size;
    let files = 0;
    let dirs = 0;
    let bytes = 0;
    {
      const fd = fs.openSync(tarPath, fs.constants.O_RDONLY);
      try {
        const reader = new TarReader(fd, tarSize, maxEntries);
        let head: TarEntryHead | null;
        let count = 0;
        // L6: detect file/dir path conflicts in pass 1 so pass 2 cannot
        // fail halfway (partial state) on a tampered archive.
        const seenTypes = new Map<string, 'file' | 'dir'>();
        // Every proper ancestor of an entry seen so far. A later file
        // entry whose path is in this set already has entries under it
        // (reverse order: world/a/b then world/a as file), which the
        // ancestor-is-file check below cannot see. Tracking the set
        // keeps the check O(depth) instead of scanning all seen paths.
        const ancestors = new Set<string>();
        while ((head = reader.next()) !== null) {
          const segments = validateEntry(head);
          if (segments.length > MAX_BACKUP_DEPTH) {
            throw new AgentError(413, `backup exceeds ${MAX_BACKUP_DEPTH} directory depth`);
          }
          const type = head.typeflag === '5' ? 'dir' : 'file';
          const key = segments.join('/');
          const prior = seenTypes.get(key);
          if (prior && prior !== type) {
            throw new AgentError(400, `archive path is both file and directory: ${key.slice(0, 80)}`);
          }
          // Round8: duplicate entries made extraction last-wins
          // while byte/entry accounting counted both — a repeated
          // path could mask what the preview/manifest promised.
          // Panel writers (backup/world/snap) never emit duplicates.
          if (prior) {
            throw new AgentError(400, `archive contains duplicate path: ${key.slice(0, 80)}`);
          }
          for (let i = 1; i < segments.length; i++) {
            if (seenTypes.get(segments.slice(0, i).join('/')) === 'file') {
              throw new AgentError(400, `archive entry under a file path: ${key.slice(0, 80)}`);
            }
          }
          // Bughunt19: reverse order (world/a/b then world/a as file)
          // passed pass 1 and failed mid-extract AFTER the old data was
          // cleared. A file entry must not already have descendants.
          if (type === 'file' && ancestors.has(key)) {
            throw new AgentError(400, `archive file path has entries under it: ${key.slice(0, 80)}`);
          }
          seenTypes.set(key, type);
          for (let i = 1; i < segments.length; i++) {
            ancestors.add(segments.slice(0, i).join('/'));
          }
          count += 1;
          if (count > maxEntries) throw new AgentError(413, `backup exceeds ${maxEntries} entries`);
          // Dir entries never carry data; a declared size is a lie
          // that would otherwise be discarded uncounted.
          if (type === 'dir' && head.size !== 0) {
            throw new AgentError(400, `archive directory entry declares data: ${key.slice(0, 80)}`);
          }
          bytes += head.size;
          if (bytes > maxBytes) throw new AgentError(413, `backup exceeds ${maxBytes} bytes`);
          reader.copyData(head.size, null);
        }
        // Bughunt19: an empty (or truncated-to-empty) archive, or one
        // that does not cover every restore path it is about to clear,
        // must be refused BEFORE anything is deleted — it used to wipe
        // the current data and report success with 0 files. clearOnly
        // paths are exempt: absence from the archive is exactly their
        // pre-import state (regression đợt 20 — requiring coverage for
        // them made every micasnap/world rollback fail whenever a
        // dimension/config was absent before the import).
        if (count === 0) throw new AgentError(400, 'backup archive is empty');
        for (const parent of allowed) {
          const prefix = `${parent.join('/')}/`;
          const covered = [...seenTypes.keys()].some(
            (key) => key === parent.join('/') || key.startsWith(prefix));
          if (!covered) {
            throw new AgentError(400, `backup archive does not contain path: ${parent.join('/')}`);
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    }

    // Archive is valid: clear current backup paths (plus rollback
    // clearOnly paths) so files deleted since the backup — or created
    // by the failed import — do not linger, then extract.
    for (const segments of [...allowed, ...clearOnly]) {
      try {
        deleteWithin(base, segments.join('/'), opts);
      } catch (error) {
        if (!(error instanceof AgentError) || error.status !== 404) throw error;
      }
    }
    const fd = fs.openSync(tarPath, fs.constants.O_RDONLY);
    try {
      const reader = new TarReader(fd, tarSize, maxEntries);
      let head: TarEntryHead | null;
      while ((head = reader.next()) !== null) {
        const segments = validateEntry(head);
        if (head.typeflag === '5') {
          const dir = anchorSegments(base, segments, { create: true, containWithin: opts.containWithin });
          dir.close();
          dirs += 1;
          reader.copyData(head.size, null);
          continue;
        }
        const parent = anchorSegments(base, segments.slice(0, -1), {
          create: true,
          containWithin: opts.containWithin,
        });
        try {
          const target = `${parent.path}/${segments[segments.length - 1]}`;
          // O_NONBLOCK + fstat: a FIFO (re)planted at the destination
          // after the clear pass must not hang the extract waiting for
          // a reader (O_WRONLY on a FIFO blocks; with O_NONBLOCK it
          // fails ENXIO, and a FIFO with a reader is refused by fstat
          // before any byte is written).
          let outFd: number;
          try {
            outFd = fs.openSync(target,
              fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC
                | O_NOFOLLOW | O_NONBLOCK, 0o600);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'ENXIO' || code === 'ELOOP' || code === 'EISDIR') {
              throw new AgentError(400,
                `archive destination is not a regular file: ${segments.join('/').slice(0, 80)}`);
            }
            throw error;
          }
          try {
            if (!fs.fstatSync(outFd).isFile()) {
              throw new AgentError(400,
                `archive destination is not a regular file: ${segments.join('/').slice(0, 80)}`);
            }
            reader.copyData(head!.size, (chunk) => { fs.writeSync(outFd, chunk); });
            fs.fchmodSync(outFd, (head.mode & 0o777) | 0o600);
          } finally {
            fs.closeSync(outFd);
          }
        } finally {
          parent.close();
        }
        files += 1;
      }
    } finally {
      fs.closeSync(fd);
    }
    return { files, dirs, bytes, restoredPaths: allowed.map((s) => s.join('/')) };
  } finally {
    fs.rmSync(tarPath, { force: true });
  }
}

/** Buffer convenience wrapper (tests / small archives). */
export async function restoreBackupArchiveWithin(
  base: string,
  archive: Uint8Array,
  rawPaths: unknown,
  opts: FileOpOptions & {
    maxEntries?: number; maxBytes?: number; clearPaths?: unknown;
  } = {},
): Promise<RestoreArchiveResult> {
  const tmpDir = path.join(path.dirname(base), '.backup-tmp');
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(tmpDir, `restore-${process.pid}-${randomBytes(6).toString('hex')}.tar.gz`);
  try {
    fs.writeFileSync(tmp, archive, { flag: 'wx', mode: 0o600 });
    return await restoreBackupArchiveFileWithin(base, tmp, rawPaths, opts);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function createBackupArchive(server: ManagedServer, req: Request): Promise<Response> {
  const body = record(await readJsonBody(req));
  const result = createBackupArchiveWithin(server.dir, body.paths, fileOpts(server));
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  return new Response(result.stream, {
    headers: {
      'content-type': 'application/gzip',
      'x-mica-backup-included': encode(result.included),
      'x-mica-backup-skipped': encode(result.skipped),
      'x-mica-backup-entries': String(result.entries),
      'x-mica-backup-bytes': String(result.totalBytes),
    },
  });
}

/** Stream a restore upload to `tmp`, capped. Đợt 23: the write-error
 *  handler is attached immediately — ENOSPC mid-upload used to emit
 *  an unhandled 'error' (handler only attached at end-of-stream),
 *  crashing/hanging the agent instead of rejecting the restore. A
 *  pending drain/read rejects with the stream error. */
export async function receiveRestoreUpload(
  body: ReadableStream<Uint8Array>,
  tmp: string,
  maxCompressed: number,
  expectedSha256?: string | null,
): Promise<number> {
  const hash = expectedSha256 ? createHash('sha256') : null;
  const out = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
  let streamError: Error | null = null;
  let rejectPending: ((error: Error) => void) | null = null;
  out.on('error', (error) => {
    streamError = error;
    rejectPending?.(error);
    rejectPending = null;
  });
  let written = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      if (streamError) throw streamError;
      const { done, value } = await new Promise<{ done: boolean; value?: Uint8Array }>(
        (resolveRead, rejectRead) => {
          rejectPending = rejectRead;
          reader.read().then(
            (result) => { rejectPending = null; resolveRead(result); },
            (error) => { rejectPending = null; rejectRead(error); },
          );
        });
      if (done) break;
      written += value!.length;
      hash?.update(value!);
      if (written > maxCompressed) {
        throw new AgentError(413, 'backup archive too large');
      }
      if (streamError) throw streamError;
      if (!out.write(value!)) {
        await new Promise<void>((resolveDrain, rejectDrain) => {
          rejectPending = rejectDrain;
          out.once('drain', () => { rejectPending = null; resolveDrain(); });
        });
      }
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      if (streamError) { rejectEnd(streamError); return; }
      rejectPending = rejectEnd;
      out.end(() => { rejectPending = null; resolveEnd(); });
    });
    /* Đợt 24: integrity gate BEFORE extract — a corrupted/tampered
       archive is refused with the live data untouched. */
    if (hash && expectedSha256
      && hash.digest('hex') !== expectedSha256.toLowerCase()) {
      throw new AgentError(409, 'backup archive sha256 mismatch');
    }
    return written;
  } catch (error) {
    await reader.cancel().catch(() => {});
    out.destroy();
    throw error;
  }
}

async function restoreBackupArchive(server: ManagedServer, req: Request): Promise<Response> {
  const state = record(server.inspect.State);
  if (state.Running === true) {
    throw new AgentError(409, 'server must be stopped before restore');
  }
  const header = req.headers.get('x-mica-backup-paths') ?? '';
  let paths: unknown;
  try {
    paths = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
  } catch {
    throw new AgentError(400, 'x-mica-backup-paths header must be base64url JSON');
  }
  normalizeBackupPaths(paths); // fail fast before reading the body
  const clearHeader = req.headers.get('x-mica-backup-clear-paths') ?? '';
  let clearPaths: unknown;
  if (clearHeader) {
    try {
      clearPaths = JSON.parse(Buffer.from(clearHeader, 'base64url').toString('utf8'));
    } catch {
      throw new AgentError(400, 'x-mica-backup-clear-paths header must be base64url JSON');
    }
    if (Array.isArray(clearPaths) && clearPaths.length) {
      normalizeBackupPaths(clearPaths);
    }
  }
  // L6: panel may tighten the uncompressed cap to the plan disk quota;
  // never above the agent's own ceiling.
  const requestedMax = Number(req.headers.get('x-mica-backup-max-bytes') ?? 0);
  const maxBytes = Number.isSafeInteger(requestedMax) && requestedMax > 0
    ? Math.min(requestedMax, backupMaxBytes())
    : backupMaxBytes();
  const maxCompressed = Math.floor(maxBytes * 1.05) + 1024 * 1024;
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > maxCompressed) throw new AgentError(413, 'backup archive too large');
  /* Đợt 24: optional for old panels; when present it must match the
     received bytes (checked in receiveRestoreUpload, pre-extract). */
  const expectedSha256 = req.headers.get('x-mica-backup-sha256');
  if (expectedSha256 !== null && !/^[a-f0-9]{64}$/i.test(expectedSha256)) {
    throw new AgentError(400, 'x-mica-backup-sha256 header must be a sha256 hex digest');
  }
  if (!req.body) throw new AgentError(400, 'archive body required');
  const tmpDir = path.join(config.dataDir, '.backup-tmp');
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(tmpDir, `restore-${process.pid}-${randomBytes(6).toString('hex')}.tar.gz`);
  try {
    await receiveRestoreUpload(req.body, tmp, maxCompressed, expectedSha256);
    const result = await restoreBackupArchiveFileWithin(
      server.dir, tmp, paths, { ...fileOpts(server), maxBytes, clearPaths });
    return json({ ok: true, ...result });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/* ------------------------------------------------------------------ */
/* Wake-on-join proxy (node-side; panel remains wake authority)        */
/* ------------------------------------------------------------------ */

const wakeConfigPath = () => path.join(config.dataDir, '.wake-config.json');

let wakeManager: WakeProxyManager | null = null;
function getWakeManager(): WakeProxyManager {
  if (!wakeManager) {
    wakeManager = new WakeProxyManager({
      listenHost: config.wakeHost,
      requestWake: createPanelWakeRequester({
        agentToken: config.token,
        getConfig: () => wakeManager?.currentConfig() ?? null,
      }),
      log: (message) => console.log(`mica-agent ${message}`),
    });
  }
  return wakeManager;
}

/** Persist the last panel snapshot so MOTD + fail-closed kicks survive an
 *  agent restart during a panel outage. Contains no secret (the signing
 *  key is the agent token from env). Atomic tmp+rename like server meta. */
function persistWakeConfig(wakeConfig: WakeConfig): void {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const file = wakeConfigPath();
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(wakeConfig), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    console.warn('mica-agent wake config persist failed:', error);
  }
}

export function loadPersistedWakeConfig(file: string): WakeConfig | null {
  try {
    return normalizeWakeConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return null; // torn/foreign file = no config, panel re-pushes within a tick
  }
}

async function applyWakeConfigPush(raw: unknown): Promise<Response> {
  if (!config.wakeProxy) {
    return json({
      error: 'wake proxy disabled on this node (set MICA_AGENT_WAKE_PROXY=1)',
      wake: { enabled: false },
    }, 409);
  }
  let wakeConfig: WakeConfig;
  let rejected: ReturnType<typeof normalizeWakeConfigWithReport>['rejected'];
  try {
    // M4: per-service validation is isolated — valid services apply,
    // invalid ones are reported back instead of freezing the node.
    ({ config: wakeConfig, rejected } = normalizeWakeConfigWithReport(raw));
  } catch (error) {
    if (error instanceof WakeConfigError) throw new AgentError(400, error.message);
    throw error;
  }
  const result = await getWakeManager().applyConfig(wakeConfig);
  if (result.applied) persistWakeConfig(wakeConfig);
  // M3: a snapshot that applied but could not bind a listener is NOT
  // ok — the panel must see and log it (it retries on the next push,
  // and applyConfig re-binds errored listeners). Rejected services are
  // reported the same way for the panel to surface per service.
  const listenerErrors = result.status.listeners.filter((l) => l.error);
  return json({
    ok: result.applied && listenerErrors.length === 0,
    applied: result.applied,
    reason: result.reason
      ?? (listenerErrors.length
        ? `wake listener failed: ${listenerErrors.map((l) => `:${l.port} ${l.error}`).join('; ')}`
        : null),
    rejected,
    wake: result.status,
  });
}

function wakeStatus(): WakeProxyStatus | { enabled: false } {
  if (!config.wakeProxy) return { enabled: false };
  return getWakeManager().status();
}

/** Boot: restore the persisted snapshot (listeners + MOTD) before the
 *  panel's next config push arrives. Wake still needs the panel. */
async function restoreWakeProxy(): Promise<void> {
  if (!config.wakeProxy) return;
  const persisted = loadPersistedWakeConfig(wakeConfigPath());
  if (persisted) {
    const result = await getWakeManager().applyConfig(persisted);
    console.log(
      `mica-agent wake proxy restored config v${persisted.version} `
      + `(${persisted.services.length} services, applied=${result.applied})`,
    );
  } else {
    console.log('mica-agent wake proxy enabled, waiting for panel config push');
  }
}

/* ------------------------------------------------------------------ */
/* HTTP plumbing                                                       */
/* ------------------------------------------------------------------ */

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

/** Constant-time check against every accepted token (primary +
 *  rotation NEXT). All candidates are always compared so response
 *  timing does not reveal which slot matched. */
export function isAuthorizedToken(presented: string, tokens: string[]): boolean {
  const a = Buffer.from(presented);
  let ok = false;
  for (const token of tokens) {
    if (!token) continue;
    const b = Buffer.from(token);
    if (a.length === b.length && timingSafeEqual(a, b)) ok = true;
  }
  return ok;
}

export function tokenNextLiveAt(
  tokenNext: string, expiresAt: string, now = Date.now(),
): boolean {
  if (!tokenNext) return false;
  /* L7 (bughunt8) + L8 (bughunt9): a NEXT token without an expiry
     (legacy/manual env) must not stay live forever — fail closed;
     the primary token keeps working and the admin re-runs rotation
     to get a dated NEXT. */
  if (!expiresAt) return false;
  const expires = Date.parse(expiresAt);
  return Number.isFinite(expires) && expires > now;
}
function tokenNextLive(now = Date.now()): boolean {
  return tokenNextLiveAt(config.tokenNext, config.tokenNextExpiresAt, now);
}

function authorized(req: Request): boolean {
  const header = req.headers.get('authorization') ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
  return isAuthorizedToken(presented, [
    config.token,
    tokenNextLive() ? config.tokenNext : '',
  ]);
}

/* ------------------------------------------------------------------ */
/* Panel -> agent request signing (anti-replay)                        */
/*                                                                     */
/* Mirror of server/agent-signing.ts (agent is standalone, so the    */
/* algorithm is duplicated — keep in sync; the panel test suite pins */
/* both sides to one vector). Scheme, after the wake callback:       */
/*   key       = SHA256("mica-agent-request-v1\0" + agentToken)      */
/*   canonical = method "\n" path+query "\n" timestampMs "\n" nonce   */
/*               "\n" sha256hex(body)                                 */
/* Headers x-mica-timestamp / x-mica-nonce / x-mica-signature.       */
/* A request carrying any signing header must verify (±120s, nonce   */
/* claimed once); a request with none passes on bearer alone unless  */
/* MICA_AGENT_REQUIRE_SIGNING=1. Both the current token and a live    */
/* rotation NEXT verify, like bearer.                                 */
/* ------------------------------------------------------------------ */

export const AGENT_SIGNING_MAX_SKEW_MS = 120_000;
const AGENT_SIGNING_NONCE_CACHE_MAX = 10_000;
const seenSigningNonces = new Map<string, number>();

function claimSigningNonce(nonce: string, now: number): boolean {
  for (const [key, expiresAt] of seenSigningNonces) {
    if (expiresAt <= now) seenSigningNonces.delete(key);
    else break; // insertion order ~ expiry order
  }
  if (seenSigningNonces.has(nonce)) return false;
  // Full of live nonces: fail closed rather than forgetting one.
  if (seenSigningNonces.size >= AGENT_SIGNING_NONCE_CACHE_MAX) return false;
  seenSigningNonces.set(nonce, now + AGENT_SIGNING_MAX_SKEW_MS * 2);
  return true;
}

/** Test hook: forget replay state between cases. */
export function resetAgentSigningReplayCache(): void {
  seenSigningNonces.clear();
}

export function agentRequestBodyHash(body: Uint8Array): string {
  return createHash('sha256').update(body).digest('hex');
}

/** Backup restore streams a multi-GB archive to a temp file, so its
 *  bytes are not hashed: the signed body hash binds only the restore
 *  headers (paths / byte cap / clear paths). Method, path, timestamp
 *  and nonce are still signed (replay refused), but archive-byte
 *  tampering in transit is NOT caught by the signature — weaker by
 *  design for this one route; TLS/private network + archive
 *  validation carry integrity. Mirror of server/agent-signing.ts. */
export function isAgentStreamBodyPath(pathname: string): boolean {
  return pathname.endsWith('/backup/restore');
}

export function agentStreamBodyHash(headers: Headers): string {
  const sha256 = headers.get('x-mica-backup-sha256');
  /* Đợt 24 mirror of server/agent-signing.ts: sha256 header present
     -> v2 signed hash binding it; absent -> legacy v1 (old panel). */
  if (sha256) {
    return createHash('sha256')
      .update([
        'mica-agent-stream-body-v2',
        headers.get('x-mica-backup-paths') ?? '',
        headers.get('x-mica-backup-max-bytes') ?? '',
        headers.get('x-mica-backup-clear-paths') ?? '',
        sha256.toLowerCase(),
      ].join('\n'))
      .digest('hex');
  }
  return createHash('sha256')
    .update([
      'mica-agent-stream-body-v1',
      headers.get('x-mica-backup-paths') ?? '',
      headers.get('x-mica-backup-max-bytes') ?? '',
      headers.get('x-mica-backup-clear-paths') ?? '',
    ].join('\n'))
    .digest('hex');
}

export function expectedAgentRequestSignature(
  token: string,
  method: string,
  pathWithQuery: string,
  timestampMs: number,
  nonce: string,
  bodyHash: string,
): string {
  const key = createHash('sha256').update(`mica-agent-request-v1\0${token}`).digest();
  return createHmac('sha256', key)
    .update(`${method.toUpperCase()}\n${pathWithQuery}\n${timestampMs}\n${nonce}\n${bodyHash}`)
    .digest('hex');
}

export type AgentRequestSigningResult =
  | { ok: true; signed: boolean }
  | { ok: false; error: string };

export function verifyAgentRequestSignature(input: {
  method: string;
  pathWithQuery: string;
  headers: Headers;
  bodyHash: string;
  tokens: string[];
  requireSigning: boolean;
  now?: number;
}): AgentRequestSigningResult {
  const now = input.now ?? Date.now();
  const timestamp = input.headers.get('x-mica-timestamp');
  const nonce = input.headers.get('x-mica-nonce');
  const signature = input.headers.get('x-mica-signature');
  if (!timestamp && !nonce && !signature) {
    return input.requireSigning
      ? { ok: false, error: 'request signature required' }
      : { ok: true, signed: false };
  }
  if (!timestamp || !nonce || !signature) return { ok: false, error: 'missing signature headers' };
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) return { ok: false, error: 'invalid nonce' };
  if (!/^[a-f0-9]{64}$/i.test(signature)) return { ok: false, error: 'invalid signature' };
  const timestampMs = Number(timestamp);
  if (!Number.isInteger(timestampMs) || Math.abs(now - timestampMs) > AGENT_SIGNING_MAX_SKEW_MS) {
    return { ok: false, error: 'stale timestamp' };
  }
  const presented = Buffer.from(signature.toLowerCase());
  let signatureOk = false;
  for (const token of input.tokens) {
    if (!token) continue;
    const wanted = Buffer.from(expectedAgentRequestSignature(
      token, input.method, input.pathWithQuery, timestampMs, nonce, input.bodyHash));
    if (presented.length === wanted.length && timingSafeEqual(presented, wanted)) {
      signatureOk = true;
    }
  }
  if (!signatureOk) return { ok: false, error: 'bad signature' };
  // Claim only after the signature verifies, so an attacker cannot
  // burn a legitimate panel nonce.
  if (!claimSigningNonce(nonce, now)) return { ok: false, error: 'replayed nonce' };
  return { ok: true, signed: true };
}

/** Route gate: verify signing (buffering the body to hash it, except
 *  the streaming restore route) and hand back a request the handlers
 *  can still read. Unsigned legacy requests pass through untouched
 *  unless require-signing is on. Runs after the bearer check, so an
 *  unauthenticated caller cannot force body buffering. */
async function enforceRequestSigning(
  req: Request,
  url: URL,
): Promise<{ req: Request } | { error: string }> {
  const hasSigningHeaders = Boolean(
    req.headers.get('x-mica-timestamp')
    || req.headers.get('x-mica-nonce')
    || req.headers.get('x-mica-signature'));
  if (!hasSigningHeaders) {
    return config.requireSigning
      ? { error: 'request signature required' }
      : { req };
  }
  const pathWithQuery = `${url.pathname}${url.search}`;
  const tokens = [config.token, tokenNextLive() ? config.tokenNext : ''];
  if (isAgentStreamBodyPath(url.pathname)) {
    const verdict = verifyAgentRequestSignature({
      method: req.method, pathWithQuery, headers: req.headers,
      bodyHash: agentStreamBodyHash(req.headers), tokens,
      requireSigning: config.requireSigning,
    });
    return verdict.ok ? { req } : { error: verdict.error };
  }
  const isFileWrite = req.method === 'PUT' && url.pathname.endsWith('/files/content');
  const cap = isFileWrite
    ? (url.searchParams.get('upload') === '1' ? MAX_UPLOAD_BYTES : MAX_FILE_BYTES)
    : MAX_BODY_BYTES;
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > cap) throw new AgentError(413, 'request body too large');
  const { bytes, truncated } = await readCapped(req, cap);
  if (truncated) throw new AgentError(413, 'request body too large');
  const verdict = verifyAgentRequestSignature({
    method: req.method, pathWithQuery, headers: req.headers,
    bodyHash: agentRequestBodyHash(bytes), tokens,
    requireSigning: config.requireSigning,
  });
  if (!verdict.ok) return { error: verdict.error };
  const headers = new Headers(req.headers);
  if (req.method === 'GET' || req.method === 'HEAD') {
    // Body already hashed+verified; handlers never read it on GET.
    headers.delete('content-length');
    return { req: new Request(req.url, { method: req.method, headers }) };
  }
  return { req: new Request(req.url, { method: req.method, headers, body: bytes as BodyInit }) };
}

async function readJsonBody(req: Request): Promise<unknown> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) throw new AgentError(413, 'request body too large');
  // L5: chunked bodies are capped while streaming, never buffered whole.
  const { bytes: buf, truncated } = await readCapped(req, MAX_BODY_BYTES);
  if (truncated) throw new AgentError(413, 'request body too large');
  try {
    return JSON.parse(new TextDecoder().decode(buf));
  } catch {
    throw new AgentError(400, 'body must be JSON');
  }
}

async function hostStats() {
  const mem = await Bun.file('/proc/meminfo').text().catch(() => '');
  const total = Number(/MemTotal:\s+(\d+)/.exec(mem)?.[1] ?? 0) * 1024;
  const available = Number(/MemAvailable:\s+(\d+)/.exec(mem)?.[1] ?? 0) * 1024;
  const load = await Bun.file('/proc/loadavg').text().catch(() => '0');
  let diskTotalBytes = 0;
  let diskAvailableBytes = 0;
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const statfs = fs.statfsSync(config.dataDir);
    diskTotalBytes = statfs.blocks * statfs.bsize;
    diskAvailableBytes = statfs.bavail * statfs.bsize;
  } catch { /* data dir not ready yet */ }
  return {
    cpuCores: navigator.hardwareConcurrency,
    load1: Number(load.split(' ')[0] ?? 0),
    ramTotalBytes: total,
    ramAvailableBytes: available,
    diskTotalBytes,
    diskAvailableBytes,
  };
}

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (!authorized(req)) return json({ error: 'unauthorized' }, 401);
  const signing = await enforceRequestSigning(req, url);
  if ('error' in signing) return json({ error: signing.error }, 401);
  req = signing.req;

  if (pathname === '/v1/health' && req.method === 'GET') {
    const ping = youkiMode()
      ? (await youki().version().catch(() => null)) !== null
      : await docker('/_ping').then((r) => r.ok).catch(() => false);
    const capability = await egressCapability().catch(() => null);
    return json({
      ok: ping, agent: AGENT_VERSION, protocol: AGENT_PROTOCOL,
      features: [...AGENT_FEATURES],
      tokenRotation: tokenNextLive() ? 'dual' : 'single',
      requestSigningRequired: config.requireSigning,
      diskQuota: config.diskQuota,
      diskQuotaEnforced: config.diskSamplerMs > 0,
      diskQuotaMode: config.diskSamplerMs > 0
        ? (config.diskQuota ? 'sampler+storageopt' : 'sampler') : 'off',
      diskSamplerMs: config.diskSamplerMs,
      soldServices: config.soldServices,
      containerRuntime: config.containerRuntime || 'default',
      ...(youkiMode() ? {
        youkiVersion: await youki().version().catch(() => null),
        youkiNetwork: config.youkiNetwork, youkiCgroup: config.youkiCgroup,
        nodeCapabilities: nodeCaps(),
      } : {}),
      egressShaping: config.egressShaping,
      egressCapability: capability ? { available: capability.available, reason: capability.reason, tc: capability.tc, nft: capability.nft } : null,
      wake: wakeStatus(),
      maxUploadBytes: MAX_UPLOAD_BYTES, ...(await hostStats()),
    });
  }

  // Panel pushes the full wake snapshot (sleep state + ports + MOTD);
  // the agent reports listener/wake stats back. Bearer auth above is the
  // same per-node token; wake decisions still go through the signed
  // agent->panel callback, never local authority.
  if (pathname === '/v1/wake/config' && req.method === 'POST') {
    return applyWakeConfigPush(await readJsonBody(req));
  }
  if (pathname === '/v1/wake/status' && req.method === 'GET') {
    return json({ wake: wakeStatus() });
  }

  if (pathname === '/v1/servers' && req.method === 'POST') {
    const body = await readJsonBody(req);
    return withServerLock(str(record(body).name).trim(), () => createServer(body));
  }

  const serverRoute = /^\/v1\/servers\/([a-zA-Z0-9_.-]+)(\/.*)?$/.exec(pathname);
  if (serverRoute) {
    const [, id, rest = ''] = serverRoute;
    if (rest === '' && req.method === 'GET') {
      const server = await resolveManaged(id);
      const state = record(server.inspect.State);
      return json({
        id: server.id,
        name: server.name,
        egg: server.meta?.eggId ?? str(record(record(server.inspect.Config).Labels)['mica.egg']),
        image: str(record(server.inspect.Config).Image),
        running: state.Running === true,
        status: str(state.Status),
        // Bughunt58: primary first via meta order, not numeric sort.
        ports: orderPortsByMeta(parseInspectPorts(server.inspect), server.meta?.ports),
        resources: server.meta?.resources ?? null,
        restartCount: Number(server.inspect.RestartCount ?? 0) || 0,
      });
    }
    if (rest === '' && req.method === 'DELETE') {
      const keepFiles = ['1', 'true'].includes((url.searchParams.get('keepFiles') ?? '').toLowerCase());
      const known = await resolveManaged(id).catch(() => null);
      return withServerLock(known?.name ?? id, () => deleteServer(id, keepFiles));
    }
    if (rest === '/power' && req.method === 'POST') {
      const known = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      // Re-resolve inside the lock: state may have changed while queued.
      return withServerLock(known.name, async () => powerServer(await resolveManaged(id), str(body.action)));
    }
    if (rest === '/logs' && req.method === 'GET') {
      const server = await resolveManaged(id);
      return containerLogs(server, url.searchParams.get('tail'));
    }
    if (rest === '/stats' && req.method === 'GET') {
      return serverStats(await resolveManaged(id));
    }
    if (rest === '/egress' && req.method === 'GET') {
      return getEgress(await resolveManaged(id));
    }
    if (rest === '/egress' && req.method === 'POST') {
      const known = await resolveManaged(id);
      const body = await readJsonBody(req);
      return withServerLock(known.name, async () => setEgressThrottle(await resolveManaged(id), body));
    }
    if (rest === '/files' && req.method === 'GET') {
      return listFiles(await resolveManaged(id), url.searchParams.get('path') ?? '.');
    }
    if (rest === '/files/content' && req.method === 'GET') {
      return readFile(await resolveManaged(id), url.searchParams.get('path') ?? '');
    }
    if (rest === '/files/content' && req.method === 'PUT') {
      const known = await resolveManaged(id);
      // Đợt 23: was outside the per-server lock (only the final
      // write serialized, against a stale resolve) — a restore/
      // delete/recreate queued ahead could be written through.
      // Lock, then re-resolve inside like power/restore.
      return withServerLock(known.name, async () => writeFile(
        await resolveManaged(id),
        url.searchParams.get('path') ?? '',
        req,
        url.searchParams.get('upload') === '1',
        {
          expectedSha256: url.searchParams.get('expectedSha256') ?? undefined,
          createOnly: url.searchParams.get('createOnly') === '1',
        },
      ));
    }
    if (rest === '/files/chmod' && req.method === 'POST') {
      const server = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      return withServerLock(server.name, () => json({ ok: true, ...chmodWithin(server.dir, str(body.path), str(body.mode), fileOpts(server)) }));
    }
    if (rest === '/command' && req.method === 'POST') {
      const known = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      // Đợt 23: console commands serialize with power/restore/file
      // ops instead of racing a restore extraction or a stop, and
      // the running-check uses a fresh resolve inside the lock.
      return withServerLock(known.name, async () =>
        sendCommand(await resolveManaged(id), str(body.command)));
    }
    if (rest === '/resources' && req.method === 'POST') {
      const known = await resolveManaged(id);
      const body = await readJsonBody(req);
      return withServerLock(known.name, async () => updateResources(await resolveManaged(id), body));
    }
    if (rest === '/files/mkdir' && req.method === 'POST') {
      const server = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      return withServerLock(server.name, () => json({ ok: true, ...mkdirWithin(server.dir, str(body.path), fileOpts(server)) }));
    }
    if (rest === '/files/rename' && req.method === 'POST') {
      const server = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      return withServerLock(server.name, () => {
        const result = renameWithin(server.dir, str(body.from), str(body.to), { ...fileOpts(server), replace: body.replace === true });
        diskUsageCache.invalidate(server.name);
        return json({ ok: true, ...result });
      });
    }
    if (rest === '/files/delete' && req.method === 'POST') {
      const server = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      return withServerLock(server.name, () => {
        const result = deleteWithin(server.dir, str(body.path), fileOpts(server));
        diskUsageCache.invalidate(server.name);
        return json({ ok: true, ...result });
      });
    }
    if (rest === '/backup/archive' && req.method === 'POST') {
      return createBackupArchive(await resolveManaged(id), req);
    }
    if (rest === '/backup/restore' && req.method === 'POST') {
      const known = await resolveManaged(id);
      // Bughunt19: restore was the only mutation outside the per-server
      // lock, and its stopped-check was a stale snapshot taken before
      // the (long) upload. Lock, then re-resolve + re-check inside.
      return withServerLock(known.name, async () => {
        const server = await resolveManaged(id);
        diskUsageCache.invalidate(server.name);
        return restoreBackupArchive(server, req);
      });
    }
    return json({ error: 'not found' }, 404);
  }

  // Legacy container routes (pre-egg agent). Kept for compatibility, but
  // scoped to managed servers only: an unmanaged container on the node is
  // invisible here, so a compromised panel/token cannot power/log/inspect
  // arbitrary host containers.
  const power = /^\/v1\/containers\/([a-zA-Z0-9_.-]+)\/(start|stop|restart|kill)$/.exec(pathname);
  if (power && req.method === 'POST') {
    const known = await resolveManaged(power[1]);
    return withServerLock(known.name, async () => powerServer(await resolveManaged(power[1]), power[2]));
  }

  const logs = /^\/v1\/containers\/([a-zA-Z0-9_.-]+)\/logs$/.exec(pathname);
  if (logs && req.method === 'GET') {
    const server = await resolveManaged(logs[1]);
    return containerLogs(server, url.searchParams.get('tail'));
  }

  const inspect = /^\/v1\/containers\/([a-zA-Z0-9_.-]+)$/.exec(pathname);
  if (inspect && req.method === 'GET') {
    const server = await resolveManaged(inspect[1]);
    const state = record(server.inspect.State);
    return json({
      id: server.id,
      name: str(server.inspect.Name),
      running: state.Running === true,
      status: str(state.Status),
    });
  }

  return json({ error: 'not found' }, 404);
}

if (import.meta.main) {
  if (config.token.length < 32) {
    console.error('MICA_AGENT_TOKEN must be at least 32 characters');
    process.exit(1);
  }
  if (config.tokenNext && config.tokenNext.length < 32) {
    console.error('MICA_AGENT_TOKEN_NEXT must be at least 32 characters');
    process.exit(1);
  }
  if (config.tokenNext && config.tokenNext === config.token) {
    console.error('MICA_AGENT_TOKEN_NEXT must differ from MICA_AGENT_TOKEN');
    process.exit(1);
  }
  if (config.tokenNextExpiresAt
    && !Number.isFinite(Date.parse(config.tokenNextExpiresAt))) {
    console.error('MICA_AGENT_TOKEN_NEXT_EXPIRES_AT must be an ISO timestamp');
    process.exit(1);
  }
  if (config.tokenNext && !config.tokenNextExpiresAt) {
    console.error('MICA_AGENT_TOKEN_NEXT without MICA_AGENT_TOKEN_NEXT_EXPIRES_AT is NOT accepted (fail closed); re-run token rotation from the panel');
  }
  fs.mkdirSync(config.dataDir, { recursive: true });
  const server = Bun.serve({
    port: config.port,
    hostname: config.host,
    // Restore bodies stream to disk and are capped per-route; Bun's
    // 128MB default would silently break large backup restores.
    maxRequestBodySize: 40 * 1024 * 1024 * 1024,
    idleTimeout: 255,
    async fetch(req) {
      try {
        return await route(req);
      } catch (error) {
        if (error instanceof AgentError) return json({ error: error.message }, error.status);
        console.error('mica-agent internal error:', error);
        return json({ error: 'internal error' }, 500);
      }
    },
  });
  console.log(`mica-agent listening on ${config.host}:${server.port}, data dir ${config.dataDir}`);
  void restoreWakeProxy().catch((error) => console.warn('mica-agent wake proxy restore failed:', error));
  // Egress: reconcile shaping for already-running code containers, then
  // sample counters every 30s so accounting survives panel outages and
  // a crash-restart's unshaped window (M3) / shed counter delta (L9)
  // stay bounded to half a minute.
  if (youkiMode()) {
    // Bughunt54: restore desired-running youki servers after node/agent
    // restart and keep crash-restarting them (unless-stopped parity).
    void youkiRestoreSweep().catch((error) => console.warn('mica-agent youki boot restore failed:', error));
    setInterval(() => {
      void youkiRestoreSweep().catch((error) => console.warn('mica-agent youki restore sweep failed:', error));
    }, 30_000);
  }
  // F1 disk sampler (both backends): bind-mount quota enforcement.
  if (config.diskSamplerMs > 0) {
    void diskQuotaSweep().catch((error) => console.warn('mica-agent disk quota boot sweep failed:', error));
    setInterval(() => {
      void diskQuotaSweep().catch((error) => console.warn('mica-agent disk quota sweep failed:', error));
    }, config.diskSamplerMs);
  }
  if (!youkiMode()) void egressSweep(true).catch((error) => console.warn('mica-agent egress boot reconcile failed:', error));
  if (!youkiMode()) setInterval(() => {
    void egressSweep(false).catch((error) => console.warn('mica-agent egress sweep failed:', error));
  }, 30_000);
}
