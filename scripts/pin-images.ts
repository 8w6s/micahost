/**
 * `bun run images:pin` — resolve digest hiện tại cho mọi image trong
 * eggs/*.mica.json (dockerImages + installContainer) qua Registry
 * HTTP API v2 / OCI, chỉ đọc metadata, token ẩn danh, không pull.
 *
 *   bun run images:pin              # báo cáo, không ghi file
 *   bun run images:pin -- --write   # ghi tag@sha256:… vào egg +
 *                                   # cập nhật eggs/image-pins.json
 *   bun run images:pin -- --check   # kiểm tra digest đã pin còn tồn tại
 *   bun run images:pin -- --only minecraft-paper,terraria
 *   bun run images:pin -- --tier top        # top | second | code
 *   bun run images:pin -- --json            # báo cáo JSON
 *   bun run images:pin -- --strict          # exit 1 nếu còn unresolved
 *
 * Image không resolve được (private, 404, rate limit…) giữ nguyên
 * chưa pin kèm lý do — không bao giờ đoán digest. Chi tiết vận hành:
 * docs/image-pinning.md.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  RegistryClient,
  collectEggImageRefs,
  emptyPinManifest,
  hasDigestPin,
  mergePinManifest,
  parseImageReference,
  type EggImageRef,
  type ImagePinManifest,
  type ResolveResult,
} from '../server/image-pinning';

const args = process.argv.slice(2).filter((arg) => arg !== '--');
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
// Đợt 17: strict flag parsing — a typo'd --chek used to run a report
// and exit 0 (CI gate silently green), and --only without a value
// meant "no filter" so --write pinned every egg.
{
  const boolFlags = ['--write', '--check', '--json', '--strict', '--help', '-h'];
  const valueFlags = ['--only', '--tier'];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (boolFlags.includes(arg)) continue;
    if (valueFlags.includes(arg)) {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        console.error(`images:pin: ${arg} needs a value.`);
        process.exit(2);
      }
      i += 1;
      continue;
    }
    console.error(`images:pin: unknown flag "${arg}". Usage: bun run images:pin -- [--write|--check] [--only egg-id,...] [--tier top|second|code] [--json] [--strict]`);
    process.exit(2);
  }
  if (flag('--write') && flag('--check')) {
    console.error('images:pin: --write and --check are mutually exclusive.');
    process.exit(2);
  }
  const tierValue = value('--tier');
  if (tierValue && !['top', 'second', 'code'].includes(tierValue)) {
    console.error(`images:pin: --tier must be top|second|code (got "${tierValue}").`);
    process.exit(2);
  }
}
if (flag('--help') || flag('-h')) {
  console.log('Usage: bun run images:pin -- [--write|--check] [--only egg-id,...] [--tier top|second|code] [--json] [--strict]');
  process.exit(0);
}
const mode = flag('--write') ? 'write' : flag('--check') ? 'check' : 'report';
const only = value('--only')?.split(',').map((s) => s.trim()).filter(Boolean);
const tier = value('--tier');
const eggsDir = resolve(process.cwd(), 'eggs');
if (!existsSync(eggsDir)) {
  console.error(`Không thấy thư mục eggs/ ở ${eggsDir} — chạy từ gốc repo.`);
  process.exit(2);
}

let refs = collectEggImageRefs(eggsDir);
if (only?.length) {
  // Đợt 17: a typo'd egg id in --only must fail loud, not silently
  // narrow the run (with --strict it previously still exited 0).
  const known = new Set(refs.map((r) => r.eggId));
  const unknown = only.filter((id) => !known.has(id));
  if (unknown.length) {
    console.error(`images:pin: unknown egg id(s) in --only: ${unknown.join(', ')}`);
    process.exit(2);
  }
  refs = refs.filter((r) => only.includes(r.eggId));
}
if (tier === 'code') refs = refs.filter((r) => r.category !== 'game' && r.category !== 'minecraft');
else if (tier) refs = refs.filter((r) => r.tier === tier);
if (!refs.length) {
  console.error('Không có egg/image nào khớp bộ lọc.');
  process.exit(2);
}

const client = new RegistryClient();
const shortDigest = (digest: string | null) =>
  digest ? `${digest.slice(0, 19)}…` : '—';

interface Row {
  egg: string;
  field: string;
  image: string;
  tag: string;
  digest: string | null;
  resolvedAt: string | null;
  status: string;
}

const rows: Row[] = [];
let failures = 0;

if (mode === 'check') {
  const byImage = new Map<string, EggImageRef[]>();
  for (const ref of refs) {
    const uses = byImage.get(ref.image) ?? [];
    uses.push(ref);
    byImage.set(ref.image, uses);
  }
  for (const [image, uses] of byImage) {
    const parsed = parseImageReference(image);
    let status: string;
    if (!hasDigestPin(image)) {
      failures++;
      status = 'UNPINNED (chưa pin digest)';
    } else {
      const checked = await client.checkDigest(image);
      if (checked.exists !== true) failures++;
      status = checked.exists === true ? 'OK'
        : checked.exists === false ? `MISSING (${checked.detail})`
        : `UNKNOWN (${checked.failure}: ${checked.detail})`;
    }
    for (const use of uses) {
      rows.push({
        egg: use.eggId, field: use.field, image,
        tag: parsed?.tag ?? '—', digest: parsed?.digest ?? null,
        resolvedAt: null, status,
      });
    }
  }
} else {
  // Dedupe theo repo:tag — 13 image duy nhất phục vụ 29 egg.
  const byTaggedRef = new Map<string, { sample: EggImageRef; uses: EggImageRef[] }>();
  for (const ref of refs) {
    const parsed = parseImageReference(ref.image);
    const key = parsed?.taggedRef ?? ref.image;
    const entry = byTaggedRef.get(key) ?? { sample: ref, uses: [] };
    entry.uses.push(ref);
    byTaggedRef.set(key, entry);
  }
  const results: ResolveResult[] = [];
  for (const { sample, uses } of byTaggedRef.values()) {
    const result = await client.resolveDigest(sample.image);
    results.push(result);
    if (!result.ok) failures++;
    for (const use of uses) {
      rows.push({
        egg: use.eggId,
        field: use.field,
        image: use.image,
        tag: result.ref?.tag ?? '—',
        digest: result.digest,
        resolvedAt: result.resolvedAt,
        status: result.ok
          ? `resolved${result.manifestList ? ' (manifest list)' : ''}`
            + (result.detail !== 'ok' ? ` — ${result.detail}` : '')
          : `UNRESOLVED (${result.failure}: ${result.detail})`,
      });
    }
  }

  if (mode === 'write') {
    const { rewriteEggImage } = await import('../server/image-pinning');
    const byFile = new Map<string, ResolveResult[]>();
    for (const result of results) {
      if (!result.ok || !result.pinnedRef) continue;
      for (const use of refs) {
        if (parseImageReference(use.image)?.taggedRef !== result.ref?.taggedRef) continue;
        const list = byFile.get(use.file) ?? [];
        if (!list.includes(result)) list.push(result);
        byFile.set(use.file, list);
      }
    }
    let changedFiles = 0;
    for (const [file, fileResults] of byFile) {
      const path = join(eggsDir, file);
      let content = readFileSync(path, 'utf8');
      const before = content;
      for (const result of fileResults) {
        // Thay mọi dạng ref cũ của cùng repo:tag (có/không digest cũ).
        for (const use of refs.filter((r) => r.file === file)) {
          if (parseImageReference(use.image)?.taggedRef !== result.ref?.taggedRef) continue;
          content = rewriteEggImage(content, use.image, result.pinnedRef!).content;
        }
      }
      if (content !== before) {
        writeFileSync(path, content);
        changedFiles++;
      }
    }
    const manifestPath = join(eggsDir, 'image-pins.json');
    let manifest: ImagePinManifest = emptyPinManifest();
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as ImagePinManifest;
        if (parsed?.schema === 'mica-image-pins/1') manifest = parsed;
      } catch { /* manifest hỏng: ghi lại từ đầu */ }
    }
    manifest = mergePinManifest(manifest, results);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    console.error(`Đã ghi pin vào ${changedFiles} file egg + eggs/image-pins.json `
      + `(${Object.keys(manifest.pins).length} image trong manifest).`);
  }
}

rows.sort((a, b) => a.egg.localeCompare(b.egg) || a.field.localeCompare(b.field));
if (flag('--json')) {
  console.log(JSON.stringify({ mode, failures, rows }, null, 2));
} else {
  const widths = {
    egg: Math.max(3, ...rows.map((r) => r.egg.length)),
    image: Math.max(5, ...rows.map((r) => r.image.length)),
  };
  console.log(`${'egg'.padEnd(widths.egg)}  ${'image'.padEnd(widths.image)}  tag/digest/resolved-at/status`);
  for (const row of rows) {
    console.log(
      `${row.egg.padEnd(widths.egg)}  ${row.image.padEnd(widths.image)}  `
      + `${row.tag}  ${shortDigest(row.digest)}  ${row.resolvedAt ?? '—'}  ${row.status}`,
    );
  }
  console.log(`\n${rows.length} lượt dùng image, ${failures} image duy nhất unresolved/lỗi`
    + (mode === 'report' ? ' (chạy --write để ghi pin)' : ''));
}
if (flag('--strict') && failures > 0) process.exit(1);
if (mode === 'check' && failures > 0) process.exit(1);
