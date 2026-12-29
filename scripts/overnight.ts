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

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { OVERNIGHT_COMMIT_PATHS, overnightCommitRefusal } from './overnight-guard';

const ROOT = process.cwd();
// Đợt 17 guards: this loop lets an agent edit + auto-commit the
// checkout. Never run it against a production host, from the wrong
// directory, or over the operator's uncommitted WIP (commitChanges
// stages whole trees, so pre-existing dirty files would be swept
// into an "overnight:" commit). Numeric env must be sane or the loop
// spins / kills the agent instantly.
if (process.env.NODE_ENV === 'production' || process.env.MICAHOST_ENV === 'production') {
  console.error('overnight: refusing to run with production env — this is a dev-only agent loop.');
  process.exit(2);
}
if (!existsSync(join(ROOT, 'package.json')) || !existsSync(join(ROOT, 'scripts', 'overnight.ts'))) {
  console.error(`overnight: ${ROOT} is not the micahost repo root; run from the repo root.`);
  process.exit(2);
}
function positiveEnvMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    console.error(`overnight: ${name} must be a positive number (got "${raw}").`);
    process.exit(2);
  }
  return value;
}
const WEB = process.env.OVERNIGHT_WEB_URL ?? 'http://127.0.0.1:4328';
const API = process.env.OVERNIGHT_API_URL ?? 'http://127.0.0.1:3001';
const LOG_PATH = resolve(ROOT, 'data/overnight.log');
const AGENT_LOG_PATH = resolve(ROOT, 'data/overnight-agent.log');
const STATUS_PATH = resolve(ROOT, 'data/overnight-status.json');
const BACKLOG_PATH = resolve(ROOT, 'data/overnight-backlog.md');
const FINDINGS_PATH = resolve(ROOT, 'data/overnight-findings.md');
const CYCLE_MS = positiveEnvMs('OVERNIGHT_CYCLE_MS', 30_000);
const CHECK_EVERY = Math.max(1, Math.floor(positiveEnvMs('OVERNIGHT_CHECK_EVERY', 10)));
const AGENT_ENABLED = process.env.OVERNIGHT_AGENT !== '0';
const AGENT_TIMEOUT_MS = positiveEnvMs('OVERNIGHT_AGENT_TIMEOUT_MS', 20 * 60_000);
const COMMIT_ENABLED = process.env.OVERNIGHT_COMMIT !== '0';
const AGENT_BACKOFF_MS = positiveEnvMs('OVERNIGHT_AGENT_BACKOFF_MS', 6 * 3600_000);
let agentBackoffUntil = 0;
let agentBackoffReason = '';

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

// Round7: probe bodies are capped — a compromised/misrouted local
// server must not OOM the loop with an unbounded response.
async function readBodyCapped(res: Response, cap = 1024 * 1024): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > cap) { await reader.cancel().catch(() => {}); break; }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function probePage(path: string, expectStatus: number, mustContain?: string): Promise<Probe> {
  try {
    const res = await fetchWithTimeout(`${WEB}${path}`);
    const body = await readBodyCapped(res);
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
    const body = JSON.parse(await readBodyCapped(res) || 'null');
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
    const body = await readBodyCapped(res);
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

async function runCodex(prompt: string, label: string): Promise<{ ok: boolean; output: string; timedOut: boolean; unavailable: boolean }> {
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
  const ok = exitCode === 0 && !timedOut;
  const unavailable = !ok && /usage limit|hit your .*limit|not logged in|authentication|unauthorized|invalid api key/i.test(output);
  return { ok, output, timedOut, unavailable };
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

let dirtyAtStart: Set<string> | null = null;
function commitChanges(task: string) {
  if (!COMMIT_ENABLED) return { ok: true, detail: 'commit disabled' };
  // Đợt 17: never sweep the operator's pre-existing WIP (or anything
  // they staged themselves) into an overnight commit.
  if (dirtyAtStart && dirtyAtStart.size > 0) {
    return { ok: false, detail: `working tree was dirty at start (${dirtyAtStart.size} path(s)); refusing to auto-commit over operator WIP — commit/stash first or set OVERNIGHT_COMMIT=0` };
  }
  // Round7: refuse out-of-allowlist / lifecycle-script changes
  // instead of silently leaving them dirty or committing them.
  const statusNow = runCommand(['git', 'status', '--porcelain'], 30_000);
  const dirtyNow = statusNow.ok
    ? statusNow.output.split('\n').map((line) => line.slice(3).trim()).filter(Boolean)
      .filter((path) => !path.startsWith('data/'))
      .map((path) => path.split(' -> ').pop()!)
    : [];
  const refusal = overnightCommitRefusal(
    dirtyNow,
    existsSync(join(ROOT, 'package.json')) ? readFileSync(join(ROOT, 'package.json'), 'utf8') : '{}',
  );
  if (refusal) return { ok: false, detail: refusal };
  const paths = [...OVERNIGHT_COMMIT_PATHS];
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
  if (result.unavailable) {
    agentBackoffUntil = Date.now() + AGENT_BACKOFF_MS;
    agentBackoffReason = result.output.split(/\r?\n/).filter((line) => /limit|login|auth|key/i.test(line)).slice(-1)[0] ?? 'Codex không sẵn sàng';
    log(`cycle ${cycle}: Codex không dùng được (${agentBackoffReason.slice(0, 160)}). Tạm nghỉ đến ${new Date(agentBackoffUntil).toISOString()} rồi thử lại.`);
    return { task: taskLabel, ok: false, skipped: true, reason: 'agent_unavailable' };
  }
  let checks = runChecks();

  if (!checks.ok) {
    const failureContext = `bun test: ${checks.tests.detail}\ncheck:api: ${checks.typecheck.detail}`;
    log(`cycle ${cycle}: checks failed after attempt 1 (${failureContext.slice(0, 200)}); asking Codex to fix`);
    result = await runCodex(buildPrompt(task?.text ?? null, failureContext), `cycle ${cycle} attempt 2`);
    if (result.unavailable) {
      agentBackoffUntil = Date.now() + AGENT_BACKOFF_MS;
      agentBackoffReason = result.output.split(/\r?\n/).filter((line) => /limit|login|auth|key/i.test(line)).slice(-1)[0] ?? 'Codex không sẵn sàng';
      log(`cycle ${cycle}: Codex không dùng được (${agentBackoffReason.slice(0, 160)}). Tạm nghỉ đến ${new Date(agentBackoffUntil).toISOString()} rồi thử lại.`);
      return { task: taskLabel, ok: false, skipped: true, reason: 'agent_unavailable' };
    }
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

// Local fallback development tasks that do not need an AI agent.
const CP1252_BYTES: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
  0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};
const CP1252_CONT = '[\\u0080-\\u00bf\\u0152\\u0153\\u0160\\u0161\\u0178\\u017d\\u017e\\u0192\\u02c6\\u02dc\\u2013\\u2014\\u2018-\\u201e\\u2020-\\u2022\\u2026\\u2030\\u2039\\u203a\\u20ac\\u2122]';
const MOJIBAKE_RE = new RegExp(`(?:Ã${CP1252_CONT}|Æ°|â‚«|Ä‘|á[º»]${CP1252_CONT}?|â€)`);
const TEXT_EXT = /\.(?:astro|ts|tsx|js|mjs|cjs|css|json|md|html|txt|svg|yml|yaml)$/i;

function decodeCp1252(text: string): string | null {
  const bytes: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (CP1252_BYTES[cp] !== undefined) bytes.push(CP1252_BYTES[cp]);
    else if (cp <= 0xff) bytes.push(cp);
    else return null;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

function repairMojibake(text: string): string | null {
  if (!MOJIBAKE_RE.test(text)) return null;
  const lines = text.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (!MOJIBAKE_RE.test(lines[i])) continue;
    const fixed = decodeCp1252(lines[i]);
    if (fixed === null || fixed === lines[i]) return null;
    lines[i] = fixed;
    changed = true;
  }
  return changed ? lines.join('\n') : null;
}

function walkTextFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === 'dist' || name === '.astro') continue;
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) walkTextFiles(full, out);
    else if (info.isFile() && info.size < 2_000_000 && TEXT_EXT.test(name)) out.push(full);
  }
  return out;
}

function scanMojibake() {
  const hits: Array<{ file: string; fixed: string | null }> = [];
  for (const dir of ['src', 'server', 'public']) {
    for (const file of walkTextFiles(resolve(ROOT, dir))) {
      const text = readFileSync(file, 'utf8');
      if (!MOJIBAKE_RE.test(text)) continue;
      hits.push({ file, fixed: repairMojibake(text) });
    }
  }
  return hits;
}

async function localeParityFindings(): Promise<string[]> {
  const lines: string[] = [];
  try {
    const vi = (await import('../src/lib/locales/vi.ts')).vi as Record<string, unknown>;
    const en = (await import('../src/lib/locales/en.ts')).en as Record<string, unknown>;
    const flatten = (obj: unknown, prefix = ''): string[] => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return prefix ? [prefix] : [];
      return Object.entries(obj as Record<string, unknown>).flatMap(([key, value]) => flatten(value, prefix ? `${prefix}.${key}` : key));
    };
    const viKeys = new Set(flatten(vi));
    const enKeys = new Set(flatten(en));
    const missingEn = [...viKeys].filter((key) => !enKeys.has(key));
    const missingVi = [...enKeys].filter((key) => !viKeys.has(key));
    if (missingEn.length) lines.push(`- Khóa có trong vi.ts nhưng thiếu trong en.ts (${missingEn.length}): ${missingEn.slice(0, 30).join(', ')}`);
    if (missingVi.length) lines.push(`- Khóa có trong en.ts nhưng thiếu trong vi.ts (${missingVi.length}): ${missingVi.slice(0, 30).join(', ')}`);
    if (!missingEn.length && !missingVi.length) lines.push('- Khóa dịch vi/en khớp nhau.');
  } catch (error) {
    lines.push(`- Không đọc được tệp ngôn ngữ: ${(error as Error).message}`);
  }
  return lines;
}

async function localCycle(cycle: number) {
  const mojibake = scanMojibake();
  const findings = [`# Kết quả rà soát tự động`, '', `Cập nhật: ${new Date().toISOString()}`, '', '## Mã hóa văn bản'];
  if (!mojibake.length) findings.push('- Không thấy lỗi mã hóa.');
  for (const hit of mojibake) {
    findings.push(`- ${hit.fixed ? 'Sửa được' : 'Cần sửa tay'}: ${hit.file.replace(ROOT, '').replace(/\\/g, '/')}`);
  }
  findings.push('', '## Khóa dịch vi/en', ...(await localeParityFindings()), '');
  writeFileSync(FINDINGS_PATH, findings.join('\n'), 'utf8');

  const repairable = mojibake.filter((hit) => hit.fixed);
  if (repairable.length) {
    const backups = repairable.map((hit) => ({ file: hit.file, text: readFileSync(hit.file, 'utf8') }));
    for (const hit of repairable) writeFileSync(hit.file, hit.fixed!, 'utf8');
    const checks = runChecks();
    if (checks.ok) {
      const commit = commitChanges('sửa lỗi mã hóa văn bản');
      log(`cycle ${cycle}: local DONE — sửa mã hóa ${repairable.length} tệp; checks PASS; ${commit.detail}`);
      return { task: 'local: sửa lỗi mã hóa văn bản', ok: true, checks: 'pass', commit: commit.detail };
    }
    for (const backup of backups) writeFileSync(backup.file, backup.text, 'utf8');
    log(`cycle ${cycle}: local FAILED — sửa mã hóa làm hỏng kiểm tra, đã khôi phục tệp`);
    return { task: 'local: sửa lỗi mã hóa văn bản', ok: false, checks: 'fail' };
  }
  log(`cycle ${cycle}: local — không có lỗi mã hóa; đã ghi báo cáo rà soát vào data/overnight-findings.md`);
  return { task: 'local: rà soát', ok: true, checks: 'skip' };
}

async function main() {
  const status = runCommand(['git', 'status', '--porcelain'], 30_000);
  dirtyAtStart = new Set(status.ok
    ? status.output.split('\n').map((line) => line.slice(3).trim()).filter(Boolean)
      // data/ is the loop's own scratch (backlog/logs), not operator WIP.
      .filter((path) => !path.startsWith('data/'))
    : []);
  if (dirtyAtStart.size > 0) {
    log(`overnight: working tree dirty at start (${[...dirtyAtStart].slice(0, 10).join(', ')}); auto-commit disabled for this run to protect operator WIP.`);
  }
  log(`overnight loop started: web=${WEB} api=${API} cycle=${CYCLE_MS}ms agent=${AGENT_ENABLED ? 'codex' : 'off'} commit=${COMMIT_ENABLED}`);
  let cycle = 0;
  let totalSiteFailures = 0;
  let devDone = 0;
  let devFailed = 0;
  let devSkipped = 0;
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
        if (Date.now() < agentBackoffUntil) {
          dev = await localCycle(cycle);
          dev.agentBackoffUntil = new Date(agentBackoffUntil).toISOString();
          dev.agentBackoffReason = agentBackoffReason;
          if (dev.ok) devDone += 1; else devFailed += 1;
        } else {
          dev = await developmentCycle(cycle, failureCounts);
          if (dev.skipped) {
            devSkipped += 1;
            const local = await localCycle(cycle);
            dev = { ...dev, local };
          } else if (dev.ok) devDone += 1; else devFailed += 1;
        }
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
      dev: {
        done: devDone,
        failed: devFailed,
        skipped: devSkipped,
        agentBackoffUntil: agentBackoffUntil > Date.now() ? new Date(agentBackoffUntil).toISOString() : null,
        agentBackoffReason: agentBackoffReason || null,
        last: dev,
      },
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
