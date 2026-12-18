// Overnight development loop.
// Each cycle: check the running site, pick a task from data/overnight-backlog.md,
// let the Codex CLI implement it, run checks, and commit the result locally.
// Run with: bun run overnight
// Stop with Ctrl+C or by stopping the background process.
//
// Environment flags:
//   OVERNIGHT_AGENT=0            only run site checks (no development)
//   OVERNIGHT_CYCLE_MS=30000     pause between cycles
//   OVERNIGHT_CHECK_EVERY=10     run bun test + check:api every N cycles
//   OVERNIGHT_AGENT_TIMEOUT_MS   max time for one Codex run (default 20 min)
//   OVERNIGHT_COMMIT=0           do not create local git commits

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const WEB = process.env.OVERNIGHT_WEB_URL ?? 'http://127.0.0.1:4328';
const API = process.env.OVERNIGHT_API_URL ?? 'http://127.0.0.1:3001';
const LOG_PATH = resolve(ROOT, 'data/overnight.log');
const AGENT_LOG_PATH = resolve(ROOT, 'data/overnight-agent.log');
const STATUS_PATH = resolve(ROOT, 'data/overnight-status.json');
const BACKLOG_PATH = resolve(ROOT, 'data/overnight-backlog.md');
const CYCLE_MS = Number(process.env.OVERNIGHT_CYCLE_MS ?? 30_000);
const CHECK_EVERY = Number(process.env.OVERNIGHT_CHECK_EVERY ?? 10);
const AGENT_ENABLED = process.env.OVERNIGHT_AGENT !== '0';
const AGENT_TIMEOUT_MS = Number(process.env.OVERNIGHT_AGENT_TIMEOUT_MS ?? 20 * 60_000);
const COMMIT_ENABLED = process.env.OVERNIGHT_COMMIT !== '0';

const SEED_BACKLOG = `# Overnight backlog

Mỗi dòng \`- [ ] ...\` là một nhiệm vụ. Script làm nhiệm vụ đầu tiên chưa xong.
\`- [x]\` là đã xong, \`- [!]\` là bị bỏ qua sau 2 lần thất bại.
Khi hết nhiệm vụ, script để Codex tự rà soát và chọn cải tiến tiếp theo.

- [ ] Bổ sung test cho server/payment-rates.ts: quy đổi tiền tệ, làm tròn và tỷ giá thiếu.
- [ ] Bổ sung test cho server/shop/wallet.ts: nạp tiền, trừ tiền, hoàn tiền và số dư không âm.
- [ ] Rà soát trang /status/: thêm menu mobile và kiểm tra hiển thị trên màn hình nhỏ.
- [ ] Rà soát khóa dịch vụ giữa src/lib/locales (vi và en): tìm khóa thiếu và bổ sung.
- [ ] Kiểm tra liên kết nội bộ trên các trang public: sửa liên kết hỏng hoặc trỏ sai.
- [ ] Rà soát form đăng nhập, đăng ký, quên mật khẩu: nhãn, thông báo lỗi và trạng thái tải.
- [ ] Bổ sung test cho server/shop/coupons-audit.ts: mã hết hạn, giới hạn lượt dùng.
`;

if (!existsSync(resolve(ROOT, 'data'))) mkdirSync(resolve(ROOT, 'data'));
if (!existsSync(BACKLOG_PATH)) writeFileSync(BACKLOG_PATH, SEED_BACKLOG, 'utf8');

function log(line: string) {
  const stamp = new Date().toISOString();
  const text = `[${stamp}] ${line}`;
  console.log(text);
  appendFileSync(LOG_PATH, text + '\n', 'utf8');
}

type Probe = { name: string; ok: boolean; detail: string };

async function fetchWithTimeout(url: string, init?: RequestInit, ms = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal, redirect: 'manual' });
  } finally {
    clearTimeout(timer);
  }
}

async function probePage(path: string, expectStatus: number, mustContain?: string): Promise<Probe> {
  try {
    const res = await fetchWithTimeout(`${WEB}${path}`);
    const body = await res.text();
    const statusOk = res.status === expectStatus;
    const contentOk = !mustContain || body.includes(mustContain);
    return {
      name: `GET ${path}`,
      ok: statusOk && contentOk,
      detail: `status=${res.status}${mustContain && !contentOk ? ' missing-marker' : ''}`,
    };
  } catch (error) {
    return { name: `GET ${path}`, ok: false, detail: `error=${(error as Error).message}` };
  }
}

async function probeRedirect(path: string, expectLocation: string): Promise<Probe> {
  try {
    const res = await fetchWithTimeout(`${WEB}${path}`);
    const location = res.headers.get('location') ?? '';
    return {
      name: `REDIRECT ${path}`,
      ok: [301, 302, 303, 307, 308].includes(res.status) && location.startsWith(expectLocation),
      detail: `status=${res.status} location=${location}`,
    };
  } catch (error) {
    return { name: `REDIRECT ${path}`, ok: false, detail: `error=${(error as Error).message}` };
  }
}

async function probeApi(path: string, validate: (body: any) => boolean): Promise<Probe> {
  try {
    const res = await fetchWithTimeout(`${API}${path}`);
    const body = await res.json().catch(() => null);
    return {
      name: `API ${path}`,
      ok: res.status === 200 && validate(body),
      detail: `status=${res.status}`,
    };
  } catch (error) {
    return { name: `API ${path}`, ok: false, detail: `error=${(error as Error).message}` };
  }
}

async function probeEnglish(): Promise<Probe> {
  try {
    const res = await fetchWithTimeout(`${WEB}/`, { headers: { Cookie: 'micahost_lang=en' } });
    const body = await res.text();
    const ok = res.status === 200 && /<html[^>]*lang="en"/.test(body);
    return { name: 'LANG en cookie', ok, detail: `status=${res.status}` };
  } catch (error) {
    return { name: 'LANG en cookie', ok: false, detail: `error=${(error as Error).message}` };
  }
}

async function runSiteChecks(): Promise<Probe[]> {
  return Promise.all([
    probePage('/', 200, 'micahost'),
    probePage('/services/', 200, 'micahost'),
    probePage('/hosting/', 200, 'micahost'),
    probePage('/vps/', 200, 'micahost'),
    probePage('/game-server/', 200, 'micahost'),
    probePage('/status/', 200, 'micahost'),
    probePage('/login/', 200, 'micahost'),
    probePage('/register/', 200, 'micahost'),
    probePage('/forgot-password/', 200, 'micahost'),
    probePage('/terms/', 200, 'micahost'),
    probePage('/privacy/', 200, 'micahost'),
    probePage('/refund/', 200, 'micahost'),
    probePage('/sla/', 200, 'micahost'),
    probePage('/contact/', 200, 'micahost'),
    probePage('/order/', 200, 'micahost'),
    probePage('/ui-kit/', 200, 'micahost'),
    probePage('/panel/servers/demo/', 200, 'micahost'),
    probePage('/khong-ton-tai', 404),
    probePage('/micahost-logo.png', 200),
    probeRedirect('/dang-nhap', '/login'),
    probeRedirect('/quan-tri', '/admin'),
    probeRedirect('/cua-hang', '/services'),
    probeApi('/health', (body) => body?.status === 'ok'),
    probeApi('/api/catalog', (body) => Array.isArray(body?.products)),
    probeEnglish(),
  ]);
}

function runCommand(args: string[], timeoutMs = 180_000): { ok: boolean; detail: string; output: string } {
  const result = Bun.spawnSync(args, { cwd: ROOT, stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs });
  const output = `${result.stdout.toString()}\n${result.stderr.toString()}`.trim();
  const tail = output.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
  return { ok: result.exitCode === 0, detail: `exit=${result.exitCode} ${tail}`.slice(0, 500), output };
}

function runChecks() {
  const tests = runCommand(['bun', 'test'], 300_000);
  const typecheck = runCommand(['bun', 'run', 'check:api'], 180_000);
  return { tests, typecheck, ok: tests.ok && typecheck.ok };
}

type BacklogTask = { index: number; text: string };

function readBacklog(): string[] {
  return readFileSync(BACKLOG_PATH, 'utf8').split(/\r?\n/);
}

function nextTask(): BacklogTask | null {
  const lines = readBacklog();
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^- \[ \] (.+)$/);
    if (match) return { index: i, text: match[1].trim() };
  }
  return null;
}

function updateTaskLine(index: number, marker: 'x' | '!') {
  const lines = readBacklog();
  if (lines[index]?.startsWith('- [ ] ')) {
    lines[index] = `- [${marker}] ${lines[index].slice(6)}`;
    writeFileSync(BACKLOG_PATH, lines.join('\n'), 'utf8');
  }
}

async function runCodex(prompt: string, label: string): Promise<{ ok: boolean; output: string; timedOut: boolean }> {
  const started = Date.now();
  appendFileSync(AGENT_LOG_PATH, `\n===== ${new Date().toISOString()} ${label} =====\n${prompt}\n--- output ---\n`, 'utf8');
  const child = Bun.spawn(['codex', 'exec', '--skip-git-repo-check', '--color', 'never', prompt], {
    cwd: ROOT,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill(); } catch {}
  }, AGENT_TIMEOUT_MS);
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timer);
  const exitCode = await child.exited;
  const output = `${stdout}\n${stderr}`.trim();
  appendFileSync(AGENT_LOG_PATH, `${output}\n===== end (exit=${exitCode}, ${Math.round((Date.now() - started) / 1000)}s) =====\n`, 'utf8');
  return { ok: exitCode === 0 && !timedOut, output, timedOut };
}

function buildPrompt(task: string | null, failureContext?: string): string {
  const taskText = task
    ? `Nhiệm vụ: ${task}`
    : 'Nhiệm vụ: Hãy tự rà soát dự án và chọn một cải tiến nhỏ, có giá trị, an toàn (ví dụ: sửa lỗi, bổ sung test, cải thiện accessibility hoặc i18n). Thực hiện cải tiến đó.';
  const retry = failureContext
    ? `\nLần chạy trước chưa đạt kiểm tra. Đây là lỗi cần sửa:\n${failureContext.slice(-3000)}\n`
    : '';
  return `Bạn là kỹ sư phần mềm đang phát triển dự án Micahost tại thư mục hiện tại (Astro SSR + Elysia + Bun + SQLite).
${taskText}
${retry}
Quy tắc bắt buộc:
- Chỉ sửa những gì cần cho nhiệm vụ này. Giữ thay đổi nhỏ và tập trung.
- Theo quy ước trong README.md và code hiện có. Không thêm thư viện mới nếu không cần.
- Không đọc hoặc sửa .env. Không sửa dữ liệu trong thư mục data/. Không chạy git push. Không xóa file của người dùng.
- Không sửa chính script scripts/overnight.ts và data/overnight-*.
- Sau khi sửa, chạy \`bun run check:api\` và \`bun test\`. Sửa cho đến khi cả hai đạt.
- Kết thúc bằng tóm tắt ngắn các file đã sửa và kết quả kiểm tra.`;
}

function commitChanges(task: string) {
  if (!COMMIT_ENABLED) return { ok: true, detail: 'commit disabled' };
  const paths = ['src', 'server', 'scripts', 'public', 'package.json', 'README.md', 'astro.config.mjs'];
  const add = runCommand(['git', 'add', '--', ...paths], 60_000);
  if (!add.ok) return { ok: false, detail: `git add failed: ${add.detail}` };
  const staged = runCommand(['git', 'diff', '--cached', '--quiet'], 30_000);
  if (staged.ok) return { ok: true, detail: 'nothing to commit' };
  const message = `overnight: ${task.slice(0, 72)}`;
  const commit = runCommand(['git', 'commit', '-m', message], 60_000);
  return { ok: commit.ok, detail: commit.ok ? `committed: ${message}` : `git commit failed: ${commit.detail}` };
}

async function developmentCycle(cycle: number, failureCounts: Map<string, number>) {
  const task = nextTask();
  const taskLabel = task ? task.text : 'tự rà soát và chọn cải tiến';
  log(`cycle ${cycle}: dev start — ${taskLabel}`);

  let result = await runCodex(buildPrompt(task?.text ?? null), `cycle ${cycle} attempt 1`);
  let checks = runChecks();

  if (!checks.ok) {
    const failureContext = `bun test: ${checks.tests.detail}\ncheck:api: ${checks.typecheck.detail}`;
    log(`cycle ${cycle}: checks failed after attempt 1 (${failureContext.slice(0, 200)}); asking Codex to fix`);
    result = await runCodex(buildPrompt(task?.text ?? null, failureContext), `cycle ${cycle} attempt 2`);
    checks = runChecks();
  }

  if (checks.ok) {
    if (task) updateTaskLine(task.index, 'x');
    const commit = commitChanges(taskLabel);
    log(`cycle ${cycle}: dev DONE — ${taskLabel}; checks PASS; ${commit.detail}`);
    if (task) failureCounts.delete(task.text);
    return { task: taskLabel, ok: true, checks: 'pass', commit: commit.detail, agentOk: result.ok };
  }

  const failureContext = `bun test: ${checks.tests.detail}\ncheck:api: ${checks.typecheck.detail}`;
  log(`cycle ${cycle}: dev FAILED — ${taskLabel}; ${failureContext.slice(0, 300)}`);
  if (task) {
    const count = (failureCounts.get(task.text) ?? 0) + 1;
    failureCounts.set(task.text, count);
    if (count >= 2) {
      updateTaskLine(task.index, '!');
      log(`cycle ${cycle}: task skipped after ${count} failures — ${task.text}`);
    }
  }
  return { task: taskLabel, ok: false, checks: 'fail', detail: failureContext.slice(0, 500), agentOk: result.ok };
}

async function main() {
  log(`overnight loop started: web=${WEB} api=${API} cycle=${CYCLE_MS}ms agent=${AGENT_ENABLED ? 'codex' : 'off'} commit=${COMMIT_ENABLED}`);
  let cycle = 0;
  let totalSiteFailures = 0;
  let devDone = 0;
  let devFailed = 0;
  const failureCounts = new Map<string, number>();

  while (true) {
    cycle += 1;
    const started = Date.now();
    const probes = await runSiteChecks();
    const failed = probes.filter((probe) => !probe.ok);
    totalSiteFailures += failed.length;

    if (failed.length) {
      log(`cycle ${cycle}: ${probes.length - failed.length}/${probes.length} site checks ok; FAILED: ${failed.map((p) => `${p.name} (${p.detail})`).join('; ')}`);
    } else {
      log(`cycle ${cycle}: ${probes.length}/${probes.length} site checks ok`);
    }

    if (cycle === 1 || cycle % CHECK_EVERY === 0) {
      const checks = runChecks();
      log(`cycle ${cycle}: bun test ${checks.tests.ok ? 'PASS' : 'FAIL'} (${checks.tests.detail})`);
      log(`cycle ${cycle}: check:api ${checks.typecheck.ok ? 'PASS' : 'FAIL'} (${checks.typecheck.detail})`);
    }

    let dev: Record<string, unknown> | null = null;
    if (AGENT_ENABLED) {
      try {
        dev = await developmentCycle(cycle, failureCounts);
        if (dev.ok) devDone += 1; else devFailed += 1;
      } catch (error) {
        devFailed += 1;
        log(`cycle ${cycle}: dev error — ${(error as Error).message}`);
        dev = { ok: false, error: (error as Error).message };
      }
    }

    const status = {
      updatedAt: new Date().toISOString(),
      cycle,
      siteChecks: { total: probes.length, failed: failed.length },
      totalSiteFailures,
      dev: { done: devDone, failed: devFailed, last: dev },
      lastFailures: failed,
      lastCycleMs: Date.now() - started,
    };
    Bun.write(STATUS_PATH, JSON.stringify(status, null, 2));

    await Bun.sleep(CYCLE_MS);
  }
}

main().catch((error) => {
  log(`fatal: ${(error as Error).stack ?? error}`);
  process.exit(1);
});
