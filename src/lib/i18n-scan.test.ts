import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Hardcoded-Vietnamese coverage scan for UI/API source under src/.
 * Locale dictionaries (src/lib/locales/*) are the home for copy; a VI
 * string anywhere else must either sit in an EN/VI ternary branch or be
 * allowlisted below with a reason. Server-side stored strings (audit
 * actions, service-event notes, seed/catalog names) are matched/mapped
 * to EN at render time, which is why matching code is allowlisted.
 */
const VI = /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i;
const EN_BRANCH = /(lang === 'en'|lang !== 'en'|isEn|wsLang|pLang|editorIsEn|=== 'en-GB'|\ben \?)/;

// Whole-file exclusions, each with a reason. Keep this list small.
const EXCLUDED_FILES: Record<string, string> = {
  // Internal component demo page, not a customer/admin surface.
  'src/pages/ui-kit/index.astro': 'internal UI-kit demo page',
  // Route handler: stored audit action/detail strings (mapped to EN in
  // AdminAuditLogs) + VI halves of bilingual customer emails. UI copy
  // for these sections lives in components/locales.
  'src/pages/admin/[...section].astro': 'audit strings + bilingual email VI halves',
  // Same: bilingual email VI halves + internal support-team mail.
  'src/pages/customer/[...section].astro': 'bilingual email VI halves + support-team mail',
  // Bilingual auth emails (VI half).
  'src/pages/api/auth/[action].ts': 'bilingual email VI halves',
  'src/pages/api/auth/oauth/[provider]/callback.ts': 'bilingual email VI halves',
  // Seed/demo catalog names; use-case strings localized via i18n.ts map.
  'src/data/plans.ts': 'seed catalog data',
  // Demo file-preview sample contents (EN variant generated in-file).
  'src/lib/game-file-preview.ts': 'demo sample file contents',
};

// Line-level allowlist: [file substring, line substring, reason].
const ALLOWLIST: Array<[string, string, string]> = [
  // Matching stored Vietnamese values to render EN / classify.
  ['AdminAuditLogs.astro', '.includes(', 'classifies stored VI audit actions'],
  ['AdminAuditLogs.astro', "': '", 'VI audit action -> EN label map'],
  ['CustomerWorkspace.astro', '.test(detail)', 'classifies stored VI activity notes'],
  ['CustomerWorkspace.astro', 'ticketDepartmentPrefill', 'stored department values (VI+EN)'],
  ['CustomerWorkspace.astro', 'deptEnMap', 'stored VI department -> EN map'],
  ['CustomerWorkspace.astro', "': '", 'stored VI wallet title -> EN map'],
  ['TicketThread.astro', 'deptEnMap', 'stored VI department -> EN map'],
  ['service-events.ts', '', 'matches stored VI service-event notes'],
  ['wallet-history.ts', '', 'matches stored VI wallet notes'],
  ['CustomerWorkspace.astro', 'ticketDepartmentAliases', 'stored department values (VI+EN)'],
  ['CustomerWorkspace.astro', 'note.trim() ===', 'matches stored legacy queue reject note to render plain copy'],
  ['CustomerWorkspace.astro', 'data-renewal-hold-note', 'matches stored VI expiry suspension note to classify the hold'],
  ['src/lib/i18n.ts', "': '", 'stored VI catalog/payment copy -> EN map'],
  ['coupons/validate.ts', '.includes(', 'matches VI coupon error to render EN'],
  ['coupons/validate.ts', 'coupon invalid', 'VI message kept for compat, code added'],
  ['code/[id]/env.ts', '.includes(', 'matches VI server throw to assign error code'],
  ['code/[id]/usage.ts', '.includes(', 'matches VI server throw to assign error code'],
  ['code/[id]/env.ts', 'biến môi trường', 'stored panel-operation note'],
  ['code/[id]/env.ts', 'note_code', 'VI note kept for compat, note_code added'],
  ['panel/[id]/[action].ts', 'recordPanelOperation', 'stored panel-operation note'],
  ['panel/[id]/[action].ts', "'Chưa bật chế độ tự ngủ'", 'whitelist matching VI sleep errors'],
  ['panel/[id]/[action].ts', "'Dịch vụ đang bị tạm ngưng'", 'whitelist matching VI sleep errors'],
  ['panel/[id]/[action].ts', "'không đủ số dư'", 'whitelist matching VI sleep errors'],
  ['panel/[id]/[action].ts', "'Link đánh thức chưa được bật'", 'whitelist matching VI sleep errors'],
  ['ServerControlPanel.astro', 'proxmoxReadError.includes(', 'matches stored VI error prefixes'],
  ['games/[slug].astro', 'playersLabel.replace', 'strips VI suffix from stored label'],
  ['games/index.astro', 'playersLabel.replace', 'strips VI suffix from stored label'],
  ['admin/export.ts', 'Xuất báo cáo CSV', 'stored audit action'],
  ['panel/[id].astro', 'recordPanelOperation', 'stored panel-operation note'],
  // Compat VI messages paired with a stable code (EN clients use code).
  ['recipes/_shared.ts', 'invalid recipe', 'VI message kept for compat, code added'],
  ['wake/[token].ts', 'reason:', 'VI reason kept for compat, reason_code added'],
  ['sessions/_shared.ts', 'Khách mời', 'default guest display name (stored data)'],
  // Demo/example content, not UI copy.
  ['EggRecipes.astro', 'Server nhóm mình', 'example MOTD in placeholder JSON'],
  ['GameServerPanel.astro', 'say Xin chào', 'example console quick command'],
  ['AdminCommerce.astro', 'VNĐ', 'currency proper name'],
  ['AdminServiceHistory.astro', 'Dữ liệu giả để review giao diện', 'matches demo seed note prefix'],
  ['order/index.astro', 'Không vào được danh sách chờ', 'VI flash message; EN renders generic'],
  ['index.astro', 'Quản lý gói Hosting', 'VI branch of multi-line EN/VI ternary'],
  ['services/index.astro', 'product-guide', 'VI only inside a locale-key expression'],
  ['HostingPanel.astro', 'Cảnh báo: Nếu hủy', 'VI branch of EN/VI ternary'],
  ['CustomerWorkspace.astro', 'OVERDUE_HOLD_NOTE', 'matches stored VI expiry suspension note to classify the hold (ux22)'],
  ['CustomerWorkspace.astro', 'EXPIRY_TERMINATED_NOTE', 'matches stored VI window-expiry termination note to classify the banner (ux25)'],
  ['HostingPanel.astro', 'isOverdueHold', 'matches stored VI expiry suspension note to classify the hold (ux22)'],
  ['AdminDbBackend.astro', '', 'VI half of bilingual copy object (EN half above it)'],
  // Stored catalog location names matched to a product-code region
  // (display labels live in locales/product-code.ts).
  ['src/lib/id.ts', 'locations:', 'stored catalog location names matched for region coding'],
];

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* walk(path);
    else if (/\.(ts|astro)$/.test(name)) yield path;
  }
}

test('no hardcoded Vietnamese UI strings outside locale files / allowlist', () => {
  const hits: string[] = [];
  for (const file of walk('src')) {
    if (file.includes('src/lib/locales/') || file.endsWith('.test.ts')) continue;
    if (EXCLUDED_FILES[file]) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    let inBlockComment = false;
    lines.forEach((raw, i) => {
      const line = raw.trim();
      if (inBlockComment) {
        if (line.includes('*/')) inBlockComment = false;
        return;
      }
      if (line.startsWith('/*') && !line.includes('*/', 2)) { inBlockComment = true; return; }
      if (line.startsWith('//') || line.startsWith('*') || line.startsWith('<!--') || line.startsWith('/*')) return;
      if (!VI.test(line)) return;
      if (EN_BRANCH.test(line)) return;
      // VI branch of a multi-line EN/VI ternary.
      if (/^:\s*\(?[^=]*['"`<>]/.test(line)
        && lines.slice(Math.max(0, i - 5), i).some((prev) => EN_BRANCH.test(prev))) return;
      if (!/['"`>][^'"`<>]*[à-ỹđ]/i.test(line)) return;
      if (ALLOWLIST.some(([f, sub]) => file.includes(f) && line.includes(sub))) return;
      hits.push(`${file}:${i + 1}: ${line.slice(0, 140)}`);
    });
  }
  expect(hits).toEqual([]);
});

test('allowlist stays explicit and small', () => {
  expect(Object.keys(EXCLUDED_FILES).length).toBeLessThanOrEqual(8);
  for (const [, , reason] of ALLOWLIST) expect(reason.length).toBeGreaterThan(10);
  for (const reason of Object.values(EXCLUDED_FILES)) expect(reason.length).toBeGreaterThan(10);
});
