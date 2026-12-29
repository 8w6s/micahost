import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { database } from './accounts';
import { validateMicaEgg, type MicaEgg, type MicaEggVariable } from './mica-egg';
import { blockPriceVnd, SLEEP_NET_ACTIVITY_BYTES } from './shop/sleep';
import { CODE_TIER_HOURLY_VND } from './pricing';
import { decryptSecret, encryptSecret } from './secret-box';

/**
 * Code/tool hosting line ("chạy thuê code/tool có giới hạn").
 *
 * Same Mica Egg format as game hosting (eggs/*.mica.json, mica.* extensions,
 * PTDL_v2 round-trip) — limit tiers are expressed through the egg resource
 * presets (Free/Mini/Standard/Plus/Pro) plus feature/tag flags:
 *   - tag `outbound-only`  -> bot/cron: no listening port is published.
 *   - tag `inbound-port`   -> app/worker: exactly one named HTTP port.
 *   - variable rule `secret` -> token fields, masked everywhere in the UI.
 *
 * Hard limits are generated here as a Docker HostConfig fragment and applied
 * by the Docker core (server/docker.ts provisionDockerContainer `hardening`)
 * and by Mica Agent (agent/agent.ts `limits`). Egress rate/quota and
 * sustained-CPU (mining) detection are policy + evaluation hooks here; the
 * byte/CPU shaping itself needs the node agent (tc/nft + stats sampling),
 * see docs/code-hosting.md.
 */

export type CodeTierId = 'free' | 'mini' | 'standard' | 'plus' | 'pro';

export interface CodeTier {
  id: CodeTierId;
  name: string;
  /** Percent of one core (Pterodactyl convention, matches egg presets). */
  cpuPercent: number;
  ramMb: number;
  diskMb: number;
  pidsLimit: number;
  nofileSoft: number;
  egressMbps: number;
  egressQuotaGbPerMonth: number;
  /** Draft monthly price (VND); admin publishes by enabling the product. */
  monthlyPriceVnd: number;
  /** Pay-by-run cho cron/tool ngủ được (pricing mục 4.2): tường minh theo
   *  tier, trần 30 ngày = giá tháng. Bot gateway 24/7 trả tháng. */
  hourlyPriceVnd: number;
  restartMaxRetry: number;
  tmpfsMb: number;
  blurb: string;
}

/**
 * Free tier: lấy từ pool ~5% RAM node (server/publish.ts freePoolState),
 * một dịch vụ/tài khoản, tự ngủ khi trống. Không nằm trong CODE_TIERS
 * (danh sách gói trả tiền trên trang code) nhưng codeTier() vẫn resolve
 * được để cấp phát/panel dùng chung giới hạn sandbox.
 */
export const FREE_CODE_TIER: CodeTier = {
  id: 'free', name: 'Free', cpuPercent: 10, ramMb: 256, diskMb: 512,
  pidsLimit: 32, nofileSoft: 256, egressMbps: 2, egressQuotaGbPerMonth: 10,
  monthlyPriceVnd: 0, hourlyPriceVnd: 0, restartMaxRetry: 3, tmpfsMb: 32,
  blurb: 'Bot/tool nhỏ dùng thử, tự ngủ khi trống, một gói mỗi tài khoản.',
};

/** Thang code đã duyệt 2026-12-26: 512MB–4GB ở 9/19/39/69k/tháng.
 *  Pay-by-run hòa vốn ~360–394 giờ thức/tháng, trần 30 ngày = giá tháng. */
export const CODE_TIERS: CodeTier[] = [
  {
    id: 'mini', name: 'Mini', cpuPercent: 25, ramMb: 512, diskMb: 2048,
    pidsLimit: 64, nofileSoft: 512, egressMbps: 5, egressQuotaGbPerMonth: 50,
    monthlyPriceVnd: 9_000, hourlyPriceVnd: CODE_TIER_HOURLY_VND.mini, restartMaxRetry: 5, tmpfsMb: 64,
    blurb: 'Bot nhỏ, tool chạy theo lịch, ít người dùng.',
  },
  {
    id: 'standard', name: 'Standard', cpuPercent: 50, ramMb: 1024, diskMb: 5120,
    pidsLimit: 128, nofileSoft: 1024, egressMbps: 10, egressQuotaGbPerMonth: 100,
    monthlyPriceVnd: 19_000, hourlyPriceVnd: CODE_TIER_HOURLY_VND.standard, restartMaxRetry: 5, tmpfsMb: 128,
    blurb: 'Bot cộng đồng, API/webhook nhỏ, worker nền.',
  },
  {
    id: 'plus', name: 'Plus', cpuPercent: 100, ramMb: 2048, diskMb: 10240,
    pidsLimit: 256, nofileSoft: 2048, egressMbps: 25, egressQuotaGbPerMonth: 300,
    monthlyPriceVnd: 39_000, hourlyPriceVnd: CODE_TIER_HOURLY_VND.plus, restartMaxRetry: 10, tmpfsMb: 256,
    blurb: 'Bot nhiều guild/server, worker cần RAM thật.',
  },
  {
    id: 'pro', name: 'Pro', cpuPercent: 200, ramMb: 4096, diskMb: 20480,
    pidsLimit: 512, nofileSoft: 4096, egressMbps: 50, egressQuotaGbPerMonth: 600,
    monthlyPriceVnd: 69_000, hourlyPriceVnd: CODE_TIER_HOURLY_VND.pro, restartMaxRetry: 10, tmpfsMb: 512,
    blurb: 'App/worker lớn, nhiều tiến trình con, CPU 2 nhân.',
  },
];

/** Mọi tier seed thành draft catalog (free + trả tiền). */
export const ALL_CODE_TIERS: CodeTier[] = [FREE_CODE_TIER, ...CODE_TIERS];

/* Mirrors server/env-store.ts blocked keys (code-exec / loader hijack).
 * Duplicated on purpose: importing env-store here would pin its .env path
 * at shop import time and break env-store's own tests. Keep in sync. */
const BLOCKED_ENV_KEYS = new Set([
  'NODE_OPTIONS', 'NODE_PATH', 'PATH', 'HOME', 'SHELL', 'IFS', 'ENV', 'BASH_ENV',
  'MICAHOST_UPDATE_PUBLIC_KEY',
  // Round5: sync with agent/agent.ts BLOCKED_AGENT_ENV_KEYS — loader/
  // interpreter hijack, TLS key-log exfil, package-manager redirection.
  // Egg variables are fixed, but product-config/recipe env reaches the
  // container through this list, so a planted PYTHONPATH or
  // npm_config_script_shell must die here too.
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS',
  'PYTHONSTARTUP', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONEXECUTABLE',
  'RUBYOPT', 'RUBYLIB', 'PERL5OPT', 'PERL5LIB', 'SHELLOPTS', 'ZDOTDIR',
  'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'SSLKEYLOGFILE', 'STARTUP',
  'VIRTUAL_ENV', 'CONDA_PREFIX', 'GEM_HOME', 'BUNDLE_GEMFILE',
  'CARGO_HOME', 'RUSTUP_HOME', 'GOPATH', 'DENO_DIR', 'COREPACK_HOME',
  'PNPM_HOME',
]);
export function isBlockedCodeEnvKey(rawKey: string): boolean {
  const key = rawKey.trim().toUpperCase();
  return BLOCKED_ENV_KEYS.has(key)
    || ['LD_', 'DYLD_', 'BUN_CONFIG_', 'NPM_CONFIG_', 'PIP_', 'UV_', 'COREPACK_']
      .some((p) => key.startsWith(p));
}

export function codeTier(id: string | null | undefined): CodeTier {
  return ALL_CODE_TIERS.find((t) => t.id === id) ?? CODE_TIERS[1];
}

/** Bughunt8: strict tier lookup for enforcement paths. codeTier()'s
 *  Standard fallback is fail-open for a Free/Mini service whose tier
 *  was lost (quota 10->100GB, egress 2->10Mbps). Provisioning must
 *  refuse an unresolvable tier; the abuse sampler falls back to the
 *  most restrictive tier instead of Standard. */
export function codeTierStrict(id: string | null | undefined): CodeTier | null {
  return ALL_CODE_TIERS.find((t) => t.id === id) ?? null;
}

// Ux19: exact tier lookup for choice-point labels — no fallback tier,
// so an unknown/missing codeTier never prints another tier's egress.
export function codeEgressForTierId(id: string | null | undefined): { mbps: number; quotaGb: number } | null {
  const tier = ALL_CODE_TIERS.find((t) => t.id === id);
  return tier ? { mbps: tier.egressMbps, quotaGb: tier.egressQuotaGbPerMonth } : null;
}

export function isFreeCodeTier(id: string | null | undefined): boolean {
  return id === FREE_CODE_TIER.id;
}

/* ------------------------------------------------------------------ */
/* Egg registry                                                        */
/* ------------------------------------------------------------------ */

export const CODE_EGG_IDS = [
  'discord-bot-node', 'discord-bot-bun', 'discord-bot-python',
  'telegram-bot-python', 'telegram-bot-node', 'bun-bot',
  'node-worker', 'bun-worker', 'python-worker', 'cron-runner',
] as const;

let eggCache: MicaEgg[] | null = null;

export function loadCodeEggs(eggsDir = resolve(process.cwd(), 'eggs')): MicaEgg[] {
  if (eggCache && eggsDir === resolve(process.cwd(), 'eggs')) return eggCache;
  const eggs: MicaEgg[] = [];
  if (existsSync(eggsDir)) {
    for (const file of readdirSync(eggsDir).filter((f) => f.endsWith('.mica.json')).sort()) {
      try {
        const egg = JSON.parse(readFileSync(resolve(eggsDir, file), 'utf8')) as MicaEgg;
        if ((CODE_EGG_IDS as readonly string[]).includes(egg.id)) eggs.push(egg);
      } catch { /* a broken egg file must not take the storefront down */ }
    }
  }
  eggs.sort((a, b) => CODE_EGG_IDS.indexOf(a.id as typeof CODE_EGG_IDS[number])
    - CODE_EGG_IDS.indexOf(b.id as typeof CODE_EGG_IDS[number]));
  if (eggsDir === resolve(process.cwd(), 'eggs')) eggCache = eggs;
  return eggs;
}

export function codeEggById(id: string | null | undefined): MicaEgg | null {
  if (!id) return null;
  return loadCodeEggs().find((e) => e.id === id) ?? null;
}

export function isCodeEgg(egg: MicaEgg): boolean {
  return egg.mica.tags.includes('code-hosting');
}

/** App/worker eggs publish exactly one named port; bots/cron are outbound-only. */
export function eggAllowsInbound(egg: MicaEgg): boolean {
  return egg.mica.tags.includes('inbound-port') && !egg.mica.tags.includes('outbound-only');
}

/** Hunt61: secret-looking env names beyond the original
 *  TOKEN/SECRET/PASSWORD/API_KEY suffixes — a future LICENSE_KEY /
 *  PRIVATE_KEY / AUTH variable must be masked/encrypted even if its
 *  egg forgot the `secret` rule. */
export function looksSecretEnvKey(envVariable: string): boolean {
  return /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|_KEY|_AUTH|LICENSE)/.test(envVariable);
}

export function isSecretVariable(v: Pick<MicaEggVariable, 'envVariable' | 'rules'>): boolean {
  return v.rules.split('|').map((r) => r.trim()).includes('secret')
    || looksSecretEnvKey(v.envVariable);
}

/** Fixed-length mask: never leaks the secret's length (same as env-store). */
export const maskSecretValue = (value: string) => (value ? '••••••••' : '');

/** Extra validation on top of validateMicaEgg for the code/tool line. */
export function validateCodeEgg(egg: MicaEgg): string[] {
  const errors = validateMicaEgg(egg);
  if (!isCodeEgg(egg)) errors.push('code egg must carry the code-hosting tag');
  const inbound = egg.mica.tags.includes('inbound-port');
  const outbound = egg.mica.tags.includes('outbound-only');
  if (inbound === outbound) errors.push('code egg must be exactly one of inbound-port / outbound-only');
  if (inbound && egg.mica.ports.length !== 1) errors.push('inbound code egg must declare exactly one named port');
  for (const tier of ALL_CODE_TIERS) {
    const preset = egg.mica.resourcePresets.find((p) => p.name === tier.name);
    if (!preset) { errors.push(`missing ${tier.name} resource preset`); continue; }
    if (preset.cpu !== tier.cpuPercent || preset.ramMb !== tier.ramMb || preset.diskMb !== tier.diskMb) {
      errors.push(`preset ${tier.name} must match tier limits (${tier.cpuPercent}% CPU/${tier.ramMb}MB/${tier.diskMb}MB)`);
    }
  }
  for (const v of egg.variables) {
    if (looksSecretEnvKey(v.envVariable) && !v.rules.split('|').map((r) => r.trim()).includes('secret')) {
      errors.push(`variable ${v.envVariable}: token/secret fields must carry the secret rule`);
    }
    if (isSecretVariable(v) && v.defaultValue) {
      errors.push(`variable ${v.envVariable}: secret variables must not ship a default value`);
    }
    if (isBlockedCodeEnvKey(v.envVariable)) errors.push(`variable ${v.envVariable}: blocked env key`);
  }
  if (egg.mica.files.backupPaths.some((p) => /(^|\/)\.env($|\/)/.test(p))) {
    errors.push('backupPaths must not include .env (secrets stay out of backups)');
  }
  if (!egg.installScript.includes('timeout')) {
    errors.push('install script must time-box package installation');
  }
  // Round5: package lifecycle scripts are customer code running in
  // the installer before the main sandbox exists; npm/bun installs
  // must ignore them (pip sdist builds remain, bounded by the same
  // sandbox + installer egress metering on the agent).
  if (/\b(npm|bun|yarn|pnpm)\s+install\b/.test(egg.installScript)
    && !egg.installScript.includes('--ignore-scripts')) {
    errors.push('install script must pass --ignore-scripts to npm/bun/yarn/pnpm install');
  }
  return errors;
}

/** Public/storefront view: secret defaults stripped, install script hidden. */
export function publicCodeEgg(egg: MicaEgg) {
  return {
    id: egg.id,
    name: egg.name,
    description: egg.description,
    category: egg.mica.category,
    icon: egg.mica.icon,
    color: egg.mica.color,
    tags: egg.mica.tags,
    runtime: egg.mica.runtime,
    inbound: eggAllowsInbound(egg),
    ports: egg.mica.ports,
    health: egg.mica.health,
    features: egg.mica.features,
    variables: egg.variables.map((v) => ({
      name: v.name,
      description: v.description,
      envVariable: v.envVariable,
      defaultValue: isSecretVariable(v) ? '' : v.defaultValue,
      secret: isSecretVariable(v),
      required: v.rules.split('|').includes('required'),
    })),
  };
}

/* ------------------------------------------------------------------ */
/* Hard limits -> Docker HostConfig fragment                           */
/* ------------------------------------------------------------------ */

export interface CodeContainerLimits {
  user: string;
  readonlyRootfs: boolean;
  tmpfs: Record<string, string>;
  pidsLimit: number;
  capDrop: string[];
  capAdd: string[];
  securityOpt: string[];
  privileged: false;
  restartPolicy: { Name: 'on-failure'; MaximumRetryCount: number };
  ulimits: Array<{ Name: string; Soft: number; Hard: number }>;
  labels: Record<string, string>;
  /** Port to publish, or null for outbound-only (bot/cron). */
  publishPort: number | null;
  egress: { rateMbps: number; quotaGbPerMonth: number };
  /** Round5: tier ceilings the Docker-direct path enforces against
   *  the requested resources, so catalog text cannot outgrow the tier. */
  maxCpuPercent: number;
  maxRamMb: number;
  maxDiskMb: number;
  shmSizeMb: number;
}

/** Non-root uid/gid inside every code container. The workspace bind mount
 *  must be owned by this uid on the node (agent chowns the server dir). */
export const CODE_CONTAINER_USER = '10001:10001';

export function buildCodeContainerLimits(egg: MicaEgg, tier: CodeTier, appPort?: number): CodeContainerLimits {
  const inbound = eggAllowsInbound(egg);
  const declaredPort = Number(egg.variables.find((v) => v.envVariable === 'PORT')?.defaultValue) || 3000;
  return {
    user: CODE_CONTAINER_USER,
    readonlyRootfs: true,
    tmpfs: { '/tmp': `rw,noexec,nosuid,nodev,size=${tier.tmpfsMb}m` },
    pidsLimit: tier.pidsLimit,
    capDrop: ['ALL'],
    // No CHOWN/SETUID/NET_BIND_SERVICE: process already runs as 10001 and
    // the only published port is >1024, so zero added capabilities.
    capAdd: [],
    securityOpt: ['no-new-privileges:true'],
    privileged: false,
    // Crash-loop guard at the daemon level; panel backoff below adds the
    // human-facing hold/notify policy on top.
    restartPolicy: { Name: 'on-failure', MaximumRetryCount: tier.restartMaxRetry },
    // Bughunt8: no RLIMIT_NPROC — it counts processes per real-uid on
    // the whole host, and every code container shares uid 10001, so one
    // customer's processes would block fork() for every other code
    // container on the node. Cgroup PidsLimit is the per-container cap.
    // Round5: hard == soft (the cap is the cap; soft could be raised
    // to the old 2x hard at will) and core=0 (no memory dump with the
    // bot token into the workspace, no core-file disk fill).
    ulimits: [
      { Name: 'nofile', Soft: tier.nofileSoft, Hard: tier.nofileSoft },
      { Name: 'core', Soft: 0, Hard: 0 },
    ],
    labels: {
      'mica.line': 'code',
      'mica.egg': egg.id,
      'mica.tier': tier.id,
      'mica.egress-mbps': String(tier.egressMbps),
      'mica.egress-quota-gb': String(tier.egressQuotaGbPerMonth),
      'mica.inbound': inbound ? 'named-port' : 'none',
    },
    publishPort: inbound ? (appPort && appPort > 1024 && appPort <= 65535 ? appPort : declaredPort) : null,
    egress: { rateMbps: tier.egressMbps, quotaGbPerMonth: tier.egressQuotaGbPerMonth },
    maxCpuPercent: tier.cpuPercent,
    maxRamMb: tier.ramMb,
    maxDiskMb: tier.diskMb,
    shmSizeMb: Math.min(64, tier.tmpfsMb),
  };
}

/** Shape Mica Agent accepts (agent/agent.ts ContainerLimits). Mapping here
 *  keeps tier knowledge in one place; provisioning MUST pass this on the
 *  agent path or the container falls back to game-server defaults
 *  (root, added caps, writable rootfs) — bug-hunt H1. */
export interface AgentContainerLimits {
  user: string;
  readonlyRootfs: true;
  tmpfsMb: number;
  pidsLimit: number;
  capAdd: string[];
  restartMaxRetry: number;
  nofileSoft: number;
  egressMbps: number;
  egressQuotaGbPerMonth: number;
  egressCycleAnchorDay: number;
  labels: Record<string, string>;
}

/** Monthly egress period resets on the service cycle day (activation
 *  day in Asia/Ho_Chi_Minh, clamped to 28 so every month has it). */
export function egressCycleAnchorDayFor(timestamp: number): number {
  const day = Number(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit',
  }).format(new Date(timestamp)));
  return Math.min(28, Math.max(1, day || 1));
}

export function toAgentContainerLimits(
  limits: CodeContainerLimits,
  tier: CodeTier,
  cycleAnchorDay = 1,
): AgentContainerLimits {
  return {
    user: limits.user,
    readonlyRootfs: true,
    tmpfsMb: tier.tmpfsMb,
    pidsLimit: limits.pidsLimit,
    capAdd: [],
    restartMaxRetry: limits.restartPolicy.MaximumRetryCount,
    nofileSoft: tier.nofileSoft,
    egressMbps: limits.egress.rateMbps,
    egressQuotaGbPerMonth: limits.egress.quotaGbPerMonth,
    egressCycleAnchorDay: Math.min(28, Math.max(1, Math.floor(cycleAnchorDay) || 1)),
    labels: { ...limits.labels },
  };
}

/* ------------------------------------------------------------------ */
/* Egress quota + sustained-CPU (mining) evaluation hooks              */
/* ------------------------------------------------------------------ */

export type EgressVerdict = 'ok' | 'warn' | 'exceeded';

export function evaluateEgressUsage(input: {
  txBytesThisPeriod: number;
  tier: CodeTier;
}): { verdict: EgressVerdict; usedGb: number; quotaGb: number; percent: number; action: string } {
  const quotaBytes = input.tier.egressQuotaGbPerMonth * 1024 ** 3;
  const percent = quotaBytes > 0 ? (input.txBytesThisPeriod / quotaBytes) * 100 : 0;
  const verdict: EgressVerdict = percent >= 100 ? 'exceeded' : percent >= 80 ? 'warn' : 'ok';
  return {
    verdict,
    usedGb: Math.round((input.txBytesThisPeriod / 1024 ** 3) * 100) / 100,
    quotaGb: input.tier.egressQuotaGbPerMonth,
    percent: Math.round(percent * 10) / 10,
    action: verdict === 'exceeded'
      ? 'Bóp băng thông egress xuống 1 Mbps tới kỳ sau nếu node bật shaping, chưa bật thì dừng container + tạo báo cáo abuse (resource_abuse) để admin xem xét'
      : verdict === 'warn'
        ? 'Gửi cảnh báo cho khách: đã dùng trên 80% quota egress tháng'
        : 'Không cần xử lý',
  };
}

export interface CpuSample { at: number; cpuPercentOfCap: number }

/**
 * Mining / sustained-abuse detector: a bot or tool has no legitimate reason
 * to pin ~100% of its CPU cap continuously. Flags at avg >=85% of cap
 * over >=30 minutes, or >=75% over >=90 minutes (duty-cycle miners).
 * This is a
 * review hook (abuse report category `mining`), not an auto-ban: a busy
 * legitimate worker can trip it and an admin decides.
 */
export function evaluateSustainedCpu(samples: CpuSample[]): {
  flagged: boolean; avgPercentOfCap: number; windowMinutes: number; reason: string;
} {
  if (samples.length < 2) return { flagged: false, avgPercentOfCap: 0, windowMinutes: 0, reason: 'Chưa đủ mẫu CPU' };
  const sorted = [...samples].sort((a, b) => a.at - b.at);
  /* Bughunt8: one quiet sample used to veto the flag forever (duty-cycle
     around the 1-minute sampler), and two samples 31 minutes apart
     flagged on first-last span alone. Require a real sample density
     and a sustained share of hot samples instead.
     Round5: a miner at a constant 89% of cap, or duty-cycling
     100%/idle at 80% average, stayed under the old avg>=90 rule
     forever. This is a review flag, not an auto-ban, so the cost of
     a lower threshold is one admin glance; a busy legit worker
     averaging ~60% stays unflagged. Evaluate the trailing 45-minute
     slice AND the full (up to ~2h) window: the long window catches
     duty cycles, the short slice keeps a fresh pin from being
     diluted by earlier idle samples. */
  const stats = (subset: CpuSample[]) => {
    const windowMinutes = (subset[subset.length - 1].at - subset[0].at) / 60_000;
    const avg = subset.reduce((sum, x) => sum + x.cpuPercentOfCap, 0) / subset.length;
    const hotShare = subset.filter((x) => x.cpuPercentOfCap >= 50).length / subset.length;
    return { windowMinutes, avg, hotShare, count: subset.length };
  };
  const lastAt = sorted[sorted.length - 1].at;
  const windows = [
    stats(sorted.filter((x) => lastAt - x.at <= 45 * 60_000)),
    stats(sorted),
  ];
  const hit = windows.find((w) =>
    (w.windowMinutes >= 30 && w.avg >= 85 && w.count >= 10 && w.hotShare >= 0.8)
    || (w.windowMinutes >= 90 && w.avg >= 75 && w.count >= 30 && w.hotShare >= 0.75));
  const shown = hit ?? windows[windows.length - 1];
  return {
    flagged: Boolean(hit),
    avgPercentOfCap: Math.round(shown.avg * 10) / 10,
    windowMinutes: Math.round(shown.windowMinutes),
    reason: hit
      ? `CPU trung bình ${Math.round(hit.avg)}% của trần gói trong ${Math.round(hit.windowMinutes)} phút liên tục — nghi đào coin / lạm dụng tài nguyên, cần admin xem xét`
      : 'CPU trong ngưỡng bình thường của bot/tool',
  };
}

/* ------------------------------------------------------------------ */
/* Crash-loop backoff                                                  */
/* ------------------------------------------------------------------ */

/** Delay before restart attempt N (1-based): 5s doubling, capped at 5 min. */
export function crashLoopBackoffMs(consecutiveCrashes: number): number {
  if (consecutiveCrashes <= 0) return 0;
  return Math.min(5_000 * 2 ** (consecutiveCrashes - 1), 300_000);
}

export function evaluateCrashLoop(crashTimestamps: number[], now = Date.now()): {
  crashesInWindow: number; hold: boolean; nextRestartDelayMs: number; action: string;
} {
  const windowMs = 10 * 60_000;
  const recent = crashTimestamps.filter((t) => t <= now && now - t <= windowMs).sort((a, b) => a - b);
  const hold = recent.length >= 5;
  return {
    crashesInWindow: recent.length,
    hold,
    nextRestartDelayMs: hold ? 0 : crashLoopBackoffMs(recent.length),
    action: hold
      ? 'Giữ container ở trạng thái dừng (crash-loop), thông báo cho khách kiểm tra log/token rồi bấm khởi động lại thủ công'
      : 'Tự khởi động lại sau thời gian chờ backoff',
  };
}

/* ------------------------------------------------------------------ */
/* Anti-abuse rules / ToS copy (Vietnamese, shown in UI)               */
/* ------------------------------------------------------------------ */

export const CODE_TOS_RULES_VI: Array<{ title: string; body: string }> = [
  { title: 'Không đào coin', body: 'Cấm mọi hình thức đào tiền mã hóa (crypto mining), kể cả chạy nền. CPU bị ghim liên tục ở trần gói sẽ bị hệ thống gắn cờ và admin xem xét tạm ngưng.' },
  { title: 'Không spam / DDoS / quét mạng', body: 'Cấm gửi spam, tấn công từ chối dịch vụ, quét cổng (port scanning), dò mật khẩu (credential stuffing/brute-force) và mọi lưu lượng gây hại cho bên thứ ba. Egress bị giới hạn tốc độ và quota tháng theo gói, chiều tải vào (ingress) cũng bị giới hạn tốc độ theo gói. Kết nối tới địa chỉ nội bộ/metadata của node và gửi mail trực tiếp qua cổng 25 bị chặn ở tầng mạng; gửi mail qua nhà cung cấp với cổng 465/587 vẫn dùng được.' },
  { title: 'Chỉ một tiến trình chính', body: 'Mỗi dịch vụ chạy một cây tiến trình duy nhất trong giới hạn CPU/RAM/disk/pids của gói. Không root, không privileged, rootfs chỉ đọc (ghi vào thư mục dịch vụ và /tmp).' },
  { title: 'Cổng mạng', body: 'Bot và tool theo lịch chỉ kết nối ra ngoài (outbound), không mở cổng vào. Gói app/worker mở đúng một cổng HTTP có tên được cấp.' },
  { title: 'Token là của bạn', body: 'Panel chưa có form tự nhập token/API key. Token đã lưu phía hệ thống được che (••••), không ghi vào log/backup. Micahost không bao giờ hỏi token qua chat, email hay ticket — đừng dán token vào ticket; nếu lộ token hãy thu hồi ở Discord/Telegram ngay.' },
  { title: 'Xử lý vi phạm', body: 'Báo cáo abuse được admin xử lý theo mức độ: cảnh báo, bóp băng thông, tạm ngưng dịch vụ. Vi phạm nặng (DDoS, spam, đào coin) có thể bị tạm ngưng ngay không hoàn tiền phần còn lại.' },
];

/* ------------------------------------------------------------------ */
/* Billing hooks: monthly + auto-sleep / pay-by-use                    */
/* ------------------------------------------------------------------ */

export function codeBillingOptions(tier: CodeTier) {
  const hourly = tier.hourlyPriceVnd;
  return {
    monthlyPriceVnd: tier.monthlyPriceVnd,
    hourlyPriceVnd: hourly,
    sleepBlockMinutes: 15,
    sleepBlockPriceVnd: blockPriceVnd(hourly),
    note: 'Thuê tháng qua hóa đơn/ví như gói thường, hoặc bật auto-sleep để trả theo block 15 phút thức (trừ ví, cùng ledger với game server).',
  };
}

/**
 * Idle definition for bots/tools (auto-sleep compatibility): no gateway
 * event recently AND negligible network delta. Cron tools are idle between
 * runs by definition — the scheduler wake path must start them before the
 * next cron minute (documented in docs/code-hosting.md).
 */
export function isCodeIdle(input: {
  lastEventAt: number | null;
  netDeltaBytes: number;
  idleMinutes: number;
  now?: number;
}): boolean {
  const now = input.now ?? Date.now();
  const eventIdle = input.lastEventAt === null || now - input.lastEventAt >= input.idleMinutes * 60_000;
  return eventIdle && input.netDeltaBytes < SLEEP_NET_ACTIVITY_BYTES;
}

/* ------------------------------------------------------------------ */
/* Per-service env/token store with authz + masking                    */
/* ------------------------------------------------------------------ */

export interface CodeEnvEntry {
  key: string;
  secret: boolean;
  /** Masked for secrets, plain value otherwise. Raw secret never leaves. */
  displayValue: string;
  hasValue: boolean;
  updatedAt: number;
}

const codeEnvMigratedFor = new WeakSet<object>();
export function ensureCodeEnvSchema(db = database()) {
  db.run(`CREATE TABLE IF NOT EXISTS service_code_env (
    service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    is_secret INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (service_id, key)
  )`);
  /* M12 migration: encrypt legacy plaintext secret rows in place, once
     per DB instance. AAD binds each ciphertext to its service+key. */
  if (!codeEnvMigratedFor.has(db)) {
    const legacy = db.query<{ service_id: string; key: string; value: string }, []>(
      "SELECT service_id, key, value FROM service_code_env WHERE is_secret = 1 AND value NOT LIKE 'enc:v1:%'",
    ).all();
    for (const row of legacy) {
      db.query('UPDATE service_code_env SET value = ? WHERE service_id = ? AND key = ?')
        .run(encryptSecret(row.value, codeEnvAad(row.service_id, row.key)), row.service_id, row.key);
    }
    /* Bughunt8: mark migrated only after every row succeeded — a
       mid-loop failure must retry on the next call, not leave the
       remaining secrets plaintext for the process lifetime. */
    codeEnvMigratedFor.add(db);
  }
}

const codeEnvAad = (serviceId: string, key: string) => `code-env:${serviceId}:${key}`;

/** Authz check usable before any egg lookup (no oracle for non-owners). */
export function assertCodeServiceAccess(serviceId: string, accountId: number, isAdmin: boolean) {
  return assertServiceAccess(serviceId, accountId, isAdmin);
}

function assertServiceAccess(serviceId: string, accountId: number, isAdmin: boolean) {
  const svc = database().query<{ id: string; account_id: number; panel_type: string; status: string }, [string]>(
    'SELECT id, account_id, panel_type, status FROM services WHERE id = ?',
  ).get(serviceId);
  if (!svc) throw new Error('Không tìm thấy dịch vụ.');
  if (!isAdmin && svc.account_id !== accountId) throw new Error('Bạn không có quyền với dịch vụ này.');
  if (svc.panel_type !== 'code') throw new Error('Dịch vụ này không phải gói code/tool.');
  return svc;
}

/** Hunt61: writes stay possible while pending/provisioning (token must
 *  exist before first provision), failed (fix then retry) and suspended
 *  (rotate a leaked token during an abuse suspension — writing env does
 *  not start anything). A terminated service will never provision
 *  again, so storing a fresh token there is pure retention risk. */
function assertEnvWritable(svc: { status: string }) {
  if (svc.status === 'terminated') {
    throw new Error('Dịch vụ đã chấm dứt, không sửa biến môi trường được nữa.');
  }
}

/** Bounded, shape-checked env key. The raw key is never echoed into an
 *  error/log line: it is caller-controlled and unbounded in the body. */
function cleanEnvKey(rawKey: string): string {
  const key = rawKey.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key)) throw new Error('Tên biến môi trường không hợp lệ.');
  return key;
}

export function listCodeEnv(serviceId: string, accountId: number, isAdmin = false): CodeEnvEntry[] {
  ensureCodeEnvSchema();
  assertServiceAccess(serviceId, accountId, isAdmin);
  const rows = database().query<{ key: string; value: string; is_secret: number; updated_at: number }, [string]>(
    'SELECT key, value, is_secret, updated_at FROM service_code_env WHERE service_id = ? ORDER BY key',
  ).all(serviceId);
  /* Hunt61: mask by the CURRENT egg classification too, not only the
     stored flag — a legacy row written before a variable gained the
     secret rule (or with is_secret=0 by an older build) must not leak
     its plaintext to the owner/staff read path. */
  const egg = eggForCodeService(serviceId);
  const secretKeys = new Set((egg?.variables ?? [])
    .filter((v) => isSecretVariable(v)).map((v) => v.envVariable));
  return rows.map((r) => {
    const secret = r.is_secret === 1 || secretKeys.has(r.key) || looksSecretEnvKey(r.key);
    return {
      key: r.key,
      secret,
      displayValue: secret ? maskSecretValue(r.value) : r.value,
      hasValue: r.value.length > 0,
      updatedAt: r.updated_at,
    };
  });
}

export function setCodeEnv(input: {
  serviceId: string; accountId: number; isAdmin?: boolean;
  egg: MicaEgg; key: string; value: string;
}): CodeEnvEntry[] {
  ensureCodeEnvSchema();
  assertEnvWritable(assertServiceAccess(input.serviceId, input.accountId, input.isAdmin ?? false));
  /* M12: never trust a caller-supplied egg object — it must be the egg
     actually attached to this service via its product config. */
  const attachedEgg = eggForCodeService(input.serviceId);
  if (!attachedEgg || attachedEgg.id !== input.egg.id) {
    throw new Error('Egg không khớp dịch vụ này.');
  }
  const key = cleanEnvKey(input.key);
  const variable = attachedEgg.variables.find((v) => v.envVariable === key);
  if (!variable) throw new Error(`Biến ${key} không thuộc egg ${attachedEgg.name}.`);
  if (isBlockedCodeEnvKey(key) || !variable.userEditable) throw new Error(`Biến ${key} không được sửa.`);
  /* Hunt61: trim paste whitespace at the edges (a token copied with a
     trailing space/newline is the classic silent auth failure); inner
     spaces stay for values like CRON_COMMAND. */
  const value = input.value.trim();
  if (value.length > 4096 || /[\0\r\n]/.test(value)) throw new Error('Giá trị tối đa 4096 ký tự, không chứa xuống dòng.');
  const rules = variable.rules.split('|').map((r) => r.trim());
  if (rules.includes('required') && !value) throw new Error(`Biến ${key} là bắt buộc.`);
  const inRule = rules.find((r) => r.startsWith('in:'));
  if (inRule && value && !inRule.slice(3).split(',').includes(value)) {
    throw new Error(`Biến ${key} phải là một trong: ${inRule.slice(3)}.`);
  }
  const min = rules.find((r) => r.startsWith('min:'));
  const max = rules.find((r) => r.startsWith('max:'));
  if (rules.includes('integer') && value) {
    /* Hunt61: integer/in/min rules were declared in eggs but never
       enforced here (PORT=abc stored fine, app then listened nowhere
       the published port points). Same min/max semantics as the
       recipe/snap validators: for integers max>=10 bounds the value,
       a small max (PORT max:5) bounds the length. */
    if (!/^-?\d+$/.test(value)) throw new Error(`Biến ${key} phải là số nguyên.`);
    const n = Number(value);
    if (min && n < Number(min.slice(4))) throw new Error(`Biến ${key} phải từ ${min.slice(4)} trở lên.`);
    if (max && Number(max.slice(4)) >= 10 && n > Number(max.slice(4))) {
      throw new Error(`Biến ${key} phải từ ${max.slice(4)} trở xuống.`);
    }
    if (max && Number(max.slice(4)) < 10 && value.length > Number(max.slice(4))) {
      throw new Error(`Biến ${key} vượt quá ${max.slice(4)} ký tự.`);
    }
  } else {
    if (min && value && value.length < Number(min.slice(4))) {
      throw new Error(`Biến ${key} phải có ít nhất ${min.slice(4)} ký tự.`);
    }
    if (max && value.length > Number(max.slice(4))) throw new Error(`Biến ${key} vượt quá ${max.slice(4)} ký tự.`);
  }
  /* Bughunt8: PORT is the published app port — the egg rule only bounds
     its length (max:5), so PORT=22/80/99999 stored fine and the app
     listened where the published port does not point (or on a
     privileged port, breaking the >1024 invariant). */
  if (key === 'PORT' && value) {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1025 || port > 65_535) {
      throw new Error('Biến PORT phải là cổng từ 1025 đến 65535.');
    }
  }
  const secret = isSecretVariable(variable);
  database().query(`INSERT INTO service_code_env (service_id, key, value, is_secret, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(service_id, key) DO UPDATE SET value = excluded.value, is_secret = excluded.is_secret, updated_at = excluded.updated_at`)
    .run(input.serviceId, key, secret && value ? encryptSecret(value, codeEnvAad(input.serviceId, key)) : value, secret ? 1 : 0, Date.now());
  return listCodeEnv(input.serviceId, input.accountId, input.isAdmin ?? false);
}

export function deleteCodeEnv(serviceId: string, accountId: number, key: string, isAdmin = false): CodeEnvEntry[] {
  ensureCodeEnvSchema();
  assertEnvWritable(assertServiceAccess(serviceId, accountId, isAdmin));
  const cleanKey = cleanEnvKey(key);
  /* M12: required variables (bot tokens) cannot be deleted out from
     under a running service — set a new value instead. Hunt61: an
     unknown key is an error, not a fake-success no-op the route then
     wrote into the panel operation log with attacker-chosen text. */
  const egg = eggForCodeService(serviceId);
  const variable = egg?.variables.find((v) => v.envVariable === cleanKey);
  if (!variable) throw new Error(`Biến ${cleanKey} không thuộc egg của dịch vụ này.`);
  if (variable.rules.split('|').includes('required')) {
    throw new Error(`Biến ${cleanKey} là bắt buộc, không thể xoá. Hãy đặt giá trị mới.`);
  }
  database().query('DELETE FROM service_code_env WHERE service_id = ? AND key = ?')
    .run(serviceId, cleanKey);
  return listCodeEnv(serviceId, accountId, isAdmin);
}

/** Raw env for provisioning only (server-side, never serialized to UI).
 *  Hunt61: only current egg variables pass — a legacy/manual row named
 *  STARTUP or NODE_OPTIONS must never override the startup command or
 *  loader keys when shop.ts merges this over the product env. */
export function codeEnvForProvision(serviceId: string): Record<string, string> {
  ensureCodeEnvSchema();
  const egg = eggForCodeService(serviceId);
  if (!egg) return {};
  const allowed = new Set(egg.variables
    .filter((v) => v.userEditable && !isBlockedCodeEnvKey(v.envVariable))
    .map((v) => v.envVariable));
  const rows = database().query<{ key: string; value: string; is_secret: number }, [string]>(
    'SELECT key, value, is_secret FROM service_code_env WHERE service_id = ?',
  ).all(serviceId).filter((r) => allowed.has(r.key));
  // M11: chỉ decrypt dòng secret — giá trị thường bắt đầu bằng enc:v1:
  // là dữ liệu của khách, không phải ciphertext.
  return Object.fromEntries(rows.map((r) => [
    r.key,
    r.is_secret === 1 ? decryptSecret(r.value, codeEnvAad(serviceId, r.key)) : r.value,
  ]));
}

/* ------------------------------------------------------------------ */
/* Draft catalog products (one per egg x tier, disabled until admin)   */
/* ------------------------------------------------------------------ */

export function codeDraftProducts() {
  return loadCodeEggs().flatMap((egg) => ALL_CODE_TIERS.map((tier) => {
    const limits = buildCodeContainerLimits(egg, tier);
    const image = Object.values(egg.dockerImages)[0];
    return {
      id: `code-${egg.id}-${tier.id}`,
      name: `${egg.name} · ${tier.name}`,
      cpu: `${tier.cpuPercent / 100} vCPU`,
      ram: tier.ramMb >= 1024 ? `${tier.ramMb / 1024} GB` : `${tier.ramMb} MB`,
      disk: tier.diskMb >= 1024 ? `${tier.diskMb / 1024} GB` : `${tier.diskMb} MB`,
      useCase: `${egg.description} Egress ${tier.egressMbps} Mbps, quota ${tier.egressQuotaGbPerMonth} GB/tháng.`,
      monthlyPriceVnd: tier.monthlyPriceVnd,
      provisionConfig: {
        dockerImage: image,
        startup: egg.startup,
        codeEggId: egg.id,
        codeTier: tier.id,
        ...(tier.hourlyPriceVnd > 0 ? { hourlyPriceVnd: tier.hourlyPriceVnd } : {}),
        ...(limits.publishPort ? { port: limits.publishPort } : {}),
      },
    };
  }));
}

/** Insert draft code products (enabled=0, template) if missing. Never
 *  overwrites an admin-edited/published product. */
export function seedCodeCatalogDrafts(db = database(), allowInsert = true) {
  const insert = db.query(`INSERT OR IGNORE INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'code', ?, ?, ?, ?, ?, ?, '[]', 0, 1, ?, ?)`);
  // Như seed game: nháp template chưa sửa thì đồng bộ provision_config
  // theo egg (đợt pin image tới được DB cũ), không đụng giá/trạng thái.
  // Bughunt53: use_case carries the tier egress figures, so refresh the
  // spec text too — a tier change must not leave stale Mbps/GB numbers
  // on an untouched draft that later gets published as-is.
  const refreshDraft = db.query(`
    UPDATE catalog_products SET provision_config = ?, cpu = ?, ram = ?, disk = ?, use_case = ?
    WHERE id = ? AND enabled = 0 AND is_template = 1
      AND (provision_config IS NOT ? OR cpu IS NOT ? OR ram IS NOT ? OR disk IS NOT ? OR use_case IS NOT ?)
  `);
  for (const p of codeDraftProducts()) {
    const provisionJson = JSON.stringify(p.provisionConfig);
    if (allowInsert) {
      insert.run(p.id, p.name, p.cpu, p.ram, p.disk, p.useCase, p.monthlyPriceVnd,
        provisionJson, Date.now());
    }
    refreshDraft.run(provisionJson, p.cpu, p.ram, p.disk, p.useCase, p.id,
      provisionJson, p.cpu, p.ram, p.disk, p.useCase);
  }
}

/** Egg attached to a code service via its product's provision config. */
export function eggForCodeService(serviceId: string): MicaEgg | null {
  const row = database().query<{ provision_config: string | null }, [string]>(`
    SELECT cp.provision_config FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE s.id = ?`).get(serviceId);
  if (!row?.provision_config) return null;
  try {
    const cfg = JSON.parse(row.provision_config) as { codeEggId?: string };
    return codeEggById(cfg.codeEggId);
  } catch {
    return null;
  }
}
