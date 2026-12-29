import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportPterodactylEgg, importPterodactylEgg, validateMicaEgg } from './mica-egg';
import {
  CODE_EGG_IDS,
  CODE_TIERS,
  buildCodeContainerLimits,
  codeBillingOptions,
  codeDraftProducts,
  codeEggById,
  codeTier,
  crashLoopBackoffMs,
  eggAllowsInbound,
  evaluateCrashLoop,
  evaluateEgressUsage,
  evaluateSustainedCpu,
  isCodeIdle,
  isSecretVariable,
  loadCodeEggs,
  maskSecretValue,
  publicCodeEgg,
  validateCodeEgg,
} from './code-hosting';

const dbPath = join(tmpdir(), `micahost-code-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let code: typeof import('./code-hosting');
let shop: typeof import('./shop');
let ownerId: number;
let otherId: number;
let adminId: number;
let serviceId: string;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  code = await import('./code-hosting');
  shop = await import('./shop');
  const db = database();
  const insert = db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', ?)");
  ownerId = Number(insert.run('code-owner@example.test', 'customer').lastInsertRowid);
  otherId = Number(insert.run('code-other@example.test', 'customer').lastInsertRowid);
  adminId = Number(insert.run('code-admin@example.test', 'admin').lastInsertRowid);
  shop.seedCatalog();
  code.seedCodeCatalogDrafts(db); // seedCatalog's once-flag may belong to another test file's DB
  const now = Date.now();
  const orderId = crypto.randomUUID();
  serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'code-discord-bot-node-standard', 'Discord Bot · Standard', 'hosting', 'code', 'VN', '0.5 vCPU', '512 MB', '2 GB', 1, 39000, 39000, 'active', ?)`)
    .run(orderId, ownerId, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, 'Discord Bot · Standard', 'hosting', 'code', 'VN', '0.5 vCPU', '512 MB', '2 GB', 'active', ?, ?)`)
    .run(serviceId, orderId, ownerId, now, now + 30 * 86_400_000);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

describe('code eggs', () => {
  test('all code/tool eggs load, validate, and carry tier presets', () => {
    const eggs = loadCodeEggs();
    expect(eggs.map((e) => e.id)).toEqual([...CODE_EGG_IDS]);
    for (const egg of eggs) {
      expect(validateMicaEgg(egg)).toEqual([]);
      expect(validateCodeEgg(egg)).toEqual([]);
      expect(egg.mica.resourcePresets.map((p) => p.name)).toEqual(['Free', 'Mini', 'Standard', 'Plus', 'Pro']);
    }
  });

  test('required egg families exist with masked token fields', () => {
    for (const id of ['discord-bot-node', 'discord-bot-bun', 'discord-bot-python', 'telegram-bot-python', 'node-worker', 'bun-worker', 'python-worker', 'cron-runner']) {
      expect(codeEggById(id)).not.toBeNull();
    }
    const discord = codeEggById('discord-bot-node')!;
    const token = discord.variables.find((v) => v.envVariable === 'DISCORD_TOKEN')!;
    expect(isSecretVariable(token)).toBe(true);
    expect(token.defaultValue).toBe('');
    expect(maskSecretValue('super-secret-token-value')).toBe('••••••••');
    expect(publicCodeEgg(discord).variables.find((v) => v.envVariable === 'DISCORD_TOKEN')?.defaultValue).toBe('');
  });

  test('PTDL_v2 round-trip preserves code eggs incl. mica limits/tags', () => {
    for (const egg of loadCodeEggs()) {
      const exported = exportPterodactylEgg(egg);
      expect((exported.meta as { version: string }).version).toBe('PTDL_v2');
      const reimported = importPterodactylEgg(exported);
      expect(reimported.startup).toBe(egg.startup);
      expect(reimported.variables).toEqual(egg.variables);
      expect(reimported.mica.tags).toEqual(egg.mica.tags);
      expect(reimported.mica.resourcePresets).toEqual(egg.mica.resourcePresets);
      expect(validateCodeEgg(reimported)).toEqual([]);
    }
  });

  test('validator rejects unmasked token, .env backup, wrong preset', () => {
    const egg = structuredClone(codeEggById('discord-bot-node')!);
    egg.variables[0].rules = 'required|string';
    egg.mica.files.backupPaths = ['.env'];
    egg.mica.resourcePresets.find((p) => p.name === 'Mini')!.ramMb = 8192;
    const errors = validateCodeEgg(egg).join(' ');
    expect(errors).toContain('secret rule');
    expect(errors).toContain('.env');
    expect(errors).toContain('Mini');
  });
});

describe('hard limits per tier', () => {
  test('bot egg: outbound-only, no published port, zero caps, non-root, ro rootfs', () => {
    const egg = codeEggById('telegram-bot-python')!;
    expect(eggAllowsInbound(egg)).toBe(false);
    for (const tier of CODE_TIERS) {
      const limits = buildCodeContainerLimits(egg, tier, 3000);
      expect(limits.publishPort).toBeNull();
      expect(limits.user).toBe('10001:10001');
      expect(limits.readonlyRootfs).toBe(true);
      expect(limits.privileged).toBe(false);
      expect(limits.capDrop).toEqual(['ALL']);
      expect(limits.capAdd).toEqual([]);
      expect(limits.securityOpt).toContain('no-new-privileges:true');
      expect(limits.pidsLimit).toBe(tier.pidsLimit);
      expect(limits.restartPolicy).toEqual({ Name: 'on-failure', MaximumRetryCount: tier.restartMaxRetry });
      expect(limits.labels['mica.egress-mbps']).toBe(String(tier.egressMbps));
      expect(limits.egress.quotaGbPerMonth).toBe(tier.egressQuotaGbPerMonth);
      expect(limits.tmpfs['/tmp']).toContain('noexec');
    }
  });

  test('app egg: exactly the named port is published, low ports refused', () => {
    const egg = codeEggById('node-worker')!;
    expect(eggAllowsInbound(egg)).toBe(true);
    expect(buildCodeContainerLimits(egg, codeTier('mini')).publishPort).toBe(3000);
    expect(buildCodeContainerLimits(egg, codeTier('mini'), 8080).publishPort).toBe(8080);
    expect(buildCodeContainerLimits(egg, codeTier('mini'), 80).publishPort).toBe(3000);
    expect(codeEggById('python-worker')!.mica.ports).toHaveLength(1);
  });

  test('docker core applies hardening caps in the create body (mock daemon)', async () => {
    const { provisionDockerContainer } = await import('./docker');
    const bodies: Array<Record<string, any>> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname;
      if (init.body) bodies.push(JSON.parse(String(init.body)));
      if (path.startsWith('/images/create')) return new Response('{}', { status: 200 });
      if (path === '/info') return Response.json({ Driver: 'overlay2', DriverStatus: [['Backing Filesystem', 'extfs']] });
      if (path === '/networks/create') return Response.json({ Id: 'net1' });
      if (path === '/containers/create') return Response.json({ Id: 'abc123container' });
      if (path.endsWith('/start')) return new Response(null, { status: 204 });
      if (path.endsWith('/json')) {
        return Response.json({
          Id: 'abc123container', Name: '/mica-test', State: { Status: 'running', Running: true },
          Config: { Image: 'node:22-slim' }, HostConfig: { Memory: 268435456 },
          NetworkSettings: { IPAddress: '172.18.0.2', Ports: {}, Networks: {} },
        });
      }
      if (path.endsWith('/stats')) return Response.json({ cpu_stats: {}, precpu_stats: {}, memory_stats: {}, networks: {} });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      const egg = codeEggById('discord-bot-node')!;
      const tier = codeTier('mini');
      const result = await provisionDockerContainer(
        { id: 'n1', name: 'mock', driver: 'docker', endpoint: 'http://172.18.0.1:2375', auth_token: null } as never,
        {
          name: 'mica-test', image: 'node:22-slim', memoryMb: tier.ramMb, diskMb: tier.diskMb,
          nanoCpus: tier.cpuPercent * 10_000_000, env: ['DISCORD_TOKEN=x'],
          hardening: buildCodeContainerLimits(egg, tier),
        },
      );
      expect(result.containerId).toBe('abc123container');
      expect(result.hostPort).toBeUndefined();
      const create = bodies.find((b) => b.Image === 'node:22-slim')!;
      expect(create.User).toBe('10001:10001');
      expect(create.ExposedPorts).toBeUndefined();
      expect(create.HostConfig.Memory).toBe(512 * 1024 * 1024);
      expect(create.HostConfig.MemorySwap).toBe(512 * 1024 * 1024);
      expect(create.HostConfig.NanoCpus).toBe(250_000_000);
      expect(create.HostConfig.PidsLimit).toBe(64);
      expect(create.HostConfig.CapDrop).toEqual(['ALL']);
      expect(create.HostConfig.CapAdd).toEqual([]);
      expect(create.HostConfig.Privileged).toBe(false);
      expect(create.HostConfig.ReadonlyRootfs).toBe(true);
      expect(create.HostConfig.RestartPolicy).toEqual({ Name: 'on-failure', MaximumRetryCount: 5 });
      expect(create.HostConfig.PortBindings).toBeUndefined();
      expect(create.Labels['mica.line']).toBe('code');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('egress, mining, crash-loop policy', () => {
  test('egress quota verdicts at 80%/100%', () => {
    const tier = codeTier('mini'); // 50 GB
    expect(evaluateEgressUsage({ txBytesThisPeriod: 10 * 1024 ** 3, tier }).verdict).toBe('ok');
    expect(evaluateEgressUsage({ txBytesThisPeriod: 41 * 1024 ** 3, tier }).verdict).toBe('warn');
    const over = evaluateEgressUsage({ txBytesThisPeriod: 55 * 1024 ** 3, tier });
    expect(over.verdict).toBe('exceeded');
    expect(over.action).toContain('abuse');
  });

  test('sustained CPU flags mining suspect only when pinned >=30min', () => {
    const t0 = Date.now();
    // Sampler runs every minute: 31 samples over 30 minutes.
    const pinned = Array.from({ length: 31 }, (_, i) => ({ at: t0 + i * 60_000, cpuPercentOfCap: 97 }));
    expect(evaluateSustainedCpu(pinned).flagged).toBe(true);
    const bursty = pinned.map((s, i) => ({ ...s, cpuPercentOfCap: i % 2 ? 20 : 98 }));
    expect(evaluateSustainedCpu(bursty).flagged).toBe(false);
    const short = pinned.slice(0, 3);
    expect(evaluateSustainedCpu(short).flagged).toBe(false);
    // Bughunt8: one quiet sample no longer vetoes a pinned window, and
    // two hot samples 31 minutes apart (sparse) do not flag.
    const oneQuiet = pinned.map((s, i) => ({ ...s, cpuPercentOfCap: i === 15 ? 10 : 97 }));
    expect(evaluateSustainedCpu(oneQuiet).flagged).toBe(true);
    const sparse = [
      { at: t0, cpuPercentOfCap: 97 },
      { at: t0 + 31 * 60_000, cpuPercentOfCap: 97 },
    ];
    expect(evaluateSustainedCpu(sparse).flagged).toBe(false);
  });

  test('crash-loop backoff doubles, caps, and holds after 5 in 10min', () => {
    expect(crashLoopBackoffMs(1)).toBe(5_000);
    expect(crashLoopBackoffMs(2)).toBe(10_000);
    expect(crashLoopBackoffMs(20)).toBe(300_000);
    const now = Date.now();
    expect(evaluateCrashLoop([now - 1000, now - 2000], now).hold).toBe(false);
    const loop = evaluateCrashLoop([0, 1, 2, 3, 4].map((i) => now - i * 60_000), now);
    expect(loop.hold).toBe(true);
    expect(loop.action).toContain('crash-loop');
  });
});

describe('billing hooks', () => {
  test('monthly + pay-by-run pricing explicit per tier (9/19/39/69k)', () => {
    const billing = codeBillingOptions(codeTier('standard'));
    expect(billing.monthlyPriceVnd).toBe(19_000);
    expect(billing.hourlyPriceVnd).toBe(50);
    expect(billing.sleepBlockPriceVnd).toBe(13); // ceil(50/4), disclosed
    expect(codeBillingOptions(codeTier('mini'))).toMatchObject({
      monthlyPriceVnd: 9_000, hourlyPriceVnd: 25,
    });
    expect(codeBillingOptions(codeTier('plus'))).toMatchObject({
      monthlyPriceVnd: 39_000, hourlyPriceVnd: 100,
    });
    expect(codeBillingOptions(codeTier('pro'))).toMatchObject({
      monthlyPriceVnd: 69_000, hourlyPriceVnd: 175,
    });
    // Thang RAM đã duyệt 512MB/1/2/4GB + free 256MB ngoài danh sách trả tiền.
    expect(CODE_TIERS.map((t) => t.ramMb)).toEqual([512, 1024, 2048, 4096]);
    expect(codeTier('free').monthlyPriceVnd).toBe(0);
    expect(codeTier('free').ramMb).toBe(256);
    // Draft provision mang hourly của tier để metering/panel không suy
    // theo thang giờ game (comp5: Mini niêm yết 25₫/h, game 512MB 50₫/h).
    const mini = codeDraftProducts().find((d) => d.id === 'code-discord-bot-node-mini')!;
    expect(mini.provisionConfig).toMatchObject({ codeTier: 'mini', hourlyPriceVnd: 25 });
    const free = codeDraftProducts().find((d) => d.id === 'code-discord-bot-node-free')!;
    expect(free.provisionConfig).not.toHaveProperty('hourlyPriceVnd');
  });

  test('bot idle = no recent event and negligible net delta', () => {
    const now = Date.now();
    expect(isCodeIdle({ lastEventAt: now - 20 * 60_000, netDeltaBytes: 1024, idleMinutes: 15, now })).toBe(true);
    expect(isCodeIdle({ lastEventAt: now - 60_000, netDeltaBytes: 0, idleMinutes: 15, now })).toBe(false);
    expect(isCodeIdle({ lastEventAt: null, netDeltaBytes: 10 * 1024 * 1024, idleMinutes: 15, now })).toBe(false);
  });
});

describe('catalog drafts + env secrets authz', () => {
  test('draft products seeded disabled, one per egg x tier, with egg/tier config', () => {
    const drafts = codeDraftProducts();
    expect(drafts).toHaveLength(CODE_EGG_IDS.length * (CODE_TIERS.length + 1)); // + free tier
    const rows = database().query<{ panel_type: string; enabled: number; is_template: number; monthly_price: number; provision_config: string }, []>(
      "SELECT panel_type, enabled, is_template, monthly_price, provision_config FROM catalog_products WHERE panel_type = 'code'",
    ).all();
    expect(rows).toHaveLength(drafts.length);
    expect(rows.every((r) => r.enabled === 0 && r.is_template === 1 && r.monthly_price >= 0)).toBe(true);
    expect(rows.filter((r) => r.monthly_price === 0)).toHaveLength(CODE_EGG_IDS.length); // free drafts
    const bot = rows.map((r) => JSON.parse(r.provision_config)).find((c) => c.codeEggId === 'discord-bot-node' && c.codeTier === 'mini');
    expect(bot.port).toBeUndefined(); // outbound-only: no port in config
    const app = rows.map((r) => JSON.parse(r.provision_config)).find((c) => c.codeEggId === 'node-worker');
    expect(app.port).toBe(3000);
    // Drafts are not publicly orderable until an admin publishes them.
    expect(shop.listCatalogProducts(true).some((p) => p.panel_type === 'code')).toBe(false);
  });

  test('env secrets: owner sets, masked on read, other customer denied, admin allowed', () => {
    const egg = codeEggById('discord-bot-node')!;
    const entries = code.setCodeEnv({ serviceId, accountId: ownerId, egg, key: 'DISCORD_TOKEN', value: 'fake-token-for-test' });
    const token = entries.find((e) => e.key === 'DISCORD_TOKEN')!;
    expect(token.secret).toBe(true);
    expect(token.displayValue).toBe('••••••••');
    expect(JSON.stringify(entries)).not.toContain('fake-token-for-test');
    expect(code.listCodeEnv(serviceId, ownerId)).toHaveLength(1);
    expect(() => code.listCodeEnv(serviceId, otherId)).toThrow('không có quyền');
    expect(() => code.setCodeEnv({ serviceId, accountId: otherId, egg, key: 'DISCORD_TOKEN', value: 'x' })).toThrow('không có quyền');
    expect(code.listCodeEnv(serviceId, adminId, true)).toHaveLength(1);
    // Provisioning path is the only raw read.
    expect(code.codeEnvForProvision(serviceId).DISCORD_TOKEN).toBe('fake-token-for-test');
    expect(code.eggForCodeService(serviceId)?.id).toBe('discord-bot-node');
  });

  test('M12: secret encrypted at rest, required var undeletable, foreign egg rejected', () => {
    const stored = database().query<{ value: string }, [string]>(
      'SELECT value FROM service_code_env WHERE service_id = ? AND key = \'DISCORD_TOKEN\'',
    ).get(serviceId)!;
    expect(stored.value).toStartWith('enc:v1:');
    expect(stored.value).not.toContain('fake-token-for-test');
    expect(() => code.deleteCodeEnv(serviceId, ownerId, 'DISCORD_TOKEN')).toThrow('bắt buộc');
    const foreignEgg = codeEggById('telegram-bot-node')!;
    expect(() => code.setCodeEnv({
      serviceId, accountId: ownerId, egg: foreignEgg, key: 'TELEGRAM_TOKEN', value: 'x',
    })).toThrow('không khớp');
    // Non-required var can be set + deleted.
    const egg = codeEggById('discord-bot-node')!;
    code.setCodeEnv({ serviceId, accountId: ownerId, egg, key: 'DISCORD_CLIENT_ID', value: '123' });
    expect(code.codeEnvForProvision(serviceId).DISCORD_CLIENT_ID).toBe('123');
    code.deleteCodeEnv(serviceId, ownerId, 'DISCORD_CLIENT_ID');
    expect(code.codeEnvForProvision(serviceId).DISCORD_CLIENT_ID).toBeUndefined();
  });

  test('env validation: unknown/blocked keys and oversize values rejected', () => {
    const egg = codeEggById('discord-bot-node')!;
    expect(() => code.setCodeEnv({ serviceId, accountId: ownerId, egg, key: 'LD_PRELOAD', value: '/tmp/x.so' })).toThrow();
    expect(() => code.setCodeEnv({ serviceId, accountId: ownerId, egg, key: 'NOT_A_VAR', value: 'x' })).toThrow('không thuộc egg');
    expect(() => code.setCodeEnv({ serviceId, accountId: ownerId, egg, key: 'DISCORD_TOKEN', value: 'x'.repeat(600) })).toThrow('vượt quá');
    expect(() => code.setCodeEnv({ serviceId, accountId: ownerId, egg, key: 'DISCORD_TOKEN', value: '' })).toThrow('bắt buộc');
  });
});
