// Generate docs/icon-preview.html from the icon registries in
// src/components/Icon.astro so the preview never drifts from the real set.
// Run with: bun run scripts/icon-preview.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const source = readFileSync(join(root, 'src/components/Icon.astro'), 'utf8');

function registry(name: string): Array<[string, string]> {
  const start = source.indexOf(`const ${name}`);
  if (start < 0) throw new Error(`registry ${name} not found`);
  const end = source.indexOf('\n};', start);
  const body = source.slice(start, end);
  return [...body.matchAll(/^ {2}'(mica-[a-z0-9-]+)': '(.*)',$/gm)].map(
    (m) => [m[1], m[2]] as [string, string],
  );
}

const typed = registry('customIcons');
const extra = registry('extraIcons');

function svg(body: string): string {
  return `<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

function cards(entries: Array<[string, string]>, badge: string): string {
  return entries
    .map(
      ([name, body]) =>
        `<figure class="card" data-name="${name}">${svg(body)}<figcaption>${name}<span class="badge">${badge}</span></figcaption></figure>`,
    )
    .join('\n');
}

const html = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Micahost — mica-* icon preview</title>
<style>
  :root { color-scheme: light; --bg:#f6f7f9; --card:#fff; --text:#171a21; --muted:#6b7280; --border:#e2e5ea; --accent:#2563eb; }
  body.dark { color-scheme: dark; --bg:#101318; --card:#1a1f27; --text:#eef1f6; --muted:#98a2b3; --border:#2a303b; --accent:#7aa7ff; }
  * { box-sizing: border-box; }
  body { margin:0; padding:24px; background:var(--bg); color:var(--text); font:14px/1.5 system-ui, sans-serif; }
  header { display:flex; flex-wrap:wrap; gap:12px; align-items:center; margin-bottom:8px; }
  h1 { font-size:20px; margin:0; }
  .meta { color:var(--muted); margin:0 0 20px; }
  input[type="search"] { padding:8px 12px; border:1px solid var(--border); border-radius:8px; background:var(--card); color:var(--text); min-width:220px; }
  button { padding:8px 14px; border:1px solid var(--border); border-radius:8px; background:var(--card); color:var(--text); cursor:pointer; }
  button:hover { border-color:var(--accent); color:var(--accent); }
  h2 { font-size:15px; margin:28px 0 12px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(128px,1fr)); gap:10px; }
  .card { margin:0; padding:16px 8px 12px; background:var(--card); border:1px solid var(--border); border-radius:12px; text-align:center; }
  .card:hover { border-color:var(--accent); color:var(--accent); }
  figcaption { margin-top:8px; font-size:11px; color:var(--muted); word-break:break-all; }
  .badge { display:block; margin-top:2px; font-size:10px; text-transform:uppercase; letter-spacing:.04em; }
  .hidden { display:none; }
</style>
</head>
<body>
<header>
  <h1>mica-* icons</h1>
  <input type="search" id="q" placeholder="Tìm icon… (vd: startup)" aria-label="Tìm icon" />
  <button id="theme" type="button">Chuyển nền tối / sáng</button>
</header>
<p class="meta">${typed.length + extra.length} icon vẽ tay gốc (stroke 2, viewBox 24). Sinh tự động từ <code>src/components/Icon.astro</code> bằng <code>bun run scripts/icon-preview.ts</code> — đừng sửa tay file này.</p>
<h2>Typed — customIcons (${typed.length}, khớp IconName trong src/lib/ui.ts)</h2>
<div class="grid">
${cards(typed, 'typed')}
</div>
<h2>Extra — extraIcons (${extra.length}, ngoài type, dùng qua chuỗi tự do)</h2>
<div class="grid">
${cards(extra, 'extra')}
</div>
<script>
  document.getElementById('theme').addEventListener('click', () => document.body.classList.toggle('dark'));
  document.getElementById('q').addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    for (const card of document.querySelectorAll('.card')) {
      card.classList.toggle('hidden', q !== '' && !card.dataset.name.includes(q));
    }
  });
</script>
</body>
</html>
`;

const out = join(root, 'docs/icon-preview.html');
writeFileSync(out, html);
console.log(`wrote ${out}: ${typed.length} typed + ${extra.length} extra = ${typed.length + extra.length} icons`);
