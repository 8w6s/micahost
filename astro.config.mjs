import { defineConfig } from 'astro/config';
import node from '@astrojs/node';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

/**
 * Defer Monaco editor CSS until the editor actually opens
 * (perf 2026-12-27). Astro links every stylesheet reachable from a
 * page's script graph, including dynamic imports, so the game panel
 * shipped ~28KB gz of Monaco CSS to every visitor who never opens a
 * file. This plugin stubs monaco-editor's .css imports in the client
 * build, concatenates them (rewriting the codicon font URL), and
 * emits them as one deferred asset; monaco-host injects the <link>
 * on first mount. Dev is untouched (Vite serves the CSS normally).
 *
 * Perf3 2026-12-27: the deferred CSS + codicon font are emitted
 * content-hashed under /_astro/ (like every other Vite asset) and
 * the placeholder URL in monaco-host is rewritten in the bundle.
 * The previous fixed /monaco-editor.css + /codicon.ttf URLs could
 * only revalidate (max-age=0 + ETag on every editor open) because
 * caching them across a Monaco upgrade would serve stale CSS
 * against new editor JS. Hashed names are safe for the immutable
 * 1y Cache-Control the Caddy templates now set for /_astro/*.
 */
/**
 * Bughunt23: build stamp for the /plan-cards fragment ETag. The
 * fragment ETag hashed only plan data + lang + checkout state, so a
 * deploy that changed only PlanCard markup, i18n strings, icons or
 * pricing derivation revalidated to 304 forever — browsers kept the
 * old cards until catalog data happened to change. Hash the source
 * files that can change the rendered fragment and expose it to the
 * fragment page via import.meta.env.
 */
function planFragmentBuildStamp() {
  const files = [
    'src/pages/plan-cards/[category].astro',
    'src/components/PlanCard.astro',
    'src/components/Icon.astro',
    'src/lib/home-plans.ts',
    'src/lib/i18n.ts',
    'src/lib/locales/vi.ts',
    'src/lib/locales/en.ts',
    'server/pricing.ts',
    'server/shop.ts',
  ];
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file);
    hash.update(readFileSync(new URL(file, import.meta.url)));
  }
  return hash.digest('hex').slice(0, 16);
}

function deferMonacoCss() {
  const collected = new Map();
  return {
    name: 'micahost-defer-monaco-css',
    enforce: 'pre',
    apply: 'build',
    // Astro builds several Vite environments; only the client
    // bundle contains Monaco. (config.build.ssr is true for all.)
    applyToEnvironment(environment) {
      return environment.name === 'client';
    },
    transform(code, id) {
      const cleanId = id.split('?')[0];
      if (!cleanId.includes('node_modules/monaco-editor/') || !cleanId.endsWith('.css')) {
        return null;
      }
      // Bughunt23: always store the latest transform — keeping the
      // first version served stale CSS after a Monaco change in a
      // watch rebuild.
      collected.set(cleanId, code);
      return { code: '', map: null };
    },
    async generateBundle(_options, bundle) {
      if (collected.size === 0) return;
      const hash = (data) => createHash('sha256').update(data).digest('hex').slice(0, 10);
      const codicon = [...collected.keys()].find((id) => id.endsWith('/codicon.css'));
      let fontUrl = '/codicon.ttf';
      if (codicon) {
        const fontPath = codicon.replace(/codicon\.css$/, 'codicon.ttf');
        const font = readFileSync(fontPath);
        fontUrl = `/_astro/codicon.${hash(font)}.ttf`;
        this.emitFile({ type: 'asset', fileName: fontUrl.slice(1), source: font });
      }
      // Deterministic order by path. Transform/module order varies
      // between builds, which changed the content hash (busting the
      // immutable cache) on every deploy with identical Monaco CSS.
      // Monaco's per-widget CSS has no cross-file same-selector
      // conflicts that depend on order (checked 0.58: only @keyframes
      // stops and !important), and the previous concatenation order
      // was already effectively random per build.
      const orderedIds = [...collected.keys()].sort();
      let css = orderedIds.map((id) => collected.get(id))
        .join('\n')
        .replaceAll('url(./codicon.ttf)', `url(${fontUrl})`);
      // Bughunt23: fail the build if the codicon font reference was
      // not rewritten (Monaco changed its quoting/path) — shipping
      // it would 404 the icon font against the hashed CSS URL.
      if (codicon && !css.includes(fontUrl)) {
        throw new Error('micahost-defer-monaco-css: codicon font URL not rewritten in Monaco CSS');
      }
      try {
        // lightningcss ships with Vite; minify so the deferred asset
        // is no larger than the previously linked bundles.
        const { transform } = await import('lightningcss');
        css = transform({ filename: 'monaco-editor.css', code: Buffer.from(css), minify: true }).code;
      } catch { /* unminified asset is still correct */ }
      const cssUrl = `/_astro/monaco-editor.${hash(css)}.css`;
      this.emitFile({ type: 'asset', fileName: cssUrl.slice(1), source: css });
      // Rewrite the placeholder monaco-host ships with. Failing to
      // find it would leave the editor unstyled in production, so
      // warn loudly at build time instead of silently.
      let replaced = 0;
      for (const item of Object.values(bundle)) {
        if (item.type === 'chunk' && item.code.includes('/__micahost_monaco_css__')) {
          item.code = item.code.replaceAll('/__micahost_monaco_css__', cssUrl);
          replaced += 1;
        }
      }
      // Bughunt23: fail loud — a warning here shipped an unstyled
      // editor to production if the placeholder ever drifted.
      if (!replaced) {
        throw new Error('micahost-defer-monaco-css: placeholder URL not found in client bundle');
      }
    },
  };
}

export default defineConfig({
  adapter: node({ mode: 'standalone' }),
  server: { host: '127.0.0.1' },
  devToolbar: { enabled: false },
  security: { checkOrigin: false },
  vite: {
    define: {
      'import.meta.env.MICAHOST_PLAN_FRAGMENT_BUILD': JSON.stringify(planFragmentBuildStamp()),
    },
    plugins: [deferMonacoCss()],
    // Keep small scripts external so auth-page CSP can reject inline JavaScript.
    build: { assetsInlineLimit: 0 },
    server: { allowedHosts: ['.trycloudflare.com', '.e2b.app'] },
    ssr: { external: ['bun:sqlite'] },
  },
});
