import { defineConfig } from 'astro/config';
import node from '@astrojs/node';
import { readFileSync } from 'node:fs';

/**
 * Defer Monaco editor CSS until the editor actually opens
 * (perf 2026-12-27). Astro links every stylesheet reachable from a
 * page's script graph, including dynamic imports, so the game panel
 * shipped ~28KB gz of Monaco CSS to every visitor who never opens a
 * file. This plugin stubs monaco-editor's .css imports in the client
 * build, concatenates them (rewriting the codicon font URL), and
 * emits them as one deferred asset; monaco-host injects the <link>
 * on first mount. Dev is untouched (Vite serves the CSS normally).
 */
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
      if (!collected.has(cleanId)) collected.set(cleanId, code);
      return { code: '', map: null };
    },
    async generateBundle() {
      if (collected.size === 0) return;
      let css = [...collected.values()]
        .join('\n')
        .replaceAll('url(./codicon.ttf)', 'url(/codicon.ttf)');
      try {
        // lightningcss ships with Vite; minify so the deferred asset
        // is no larger than the previously linked bundles.
        const { transform } = await import('lightningcss');
        css = transform({ filename: 'monaco-editor.css', code: Buffer.from(css), minify: true }).code;
      } catch { /* unminified asset is still correct */ }
      this.emitFile({ type: 'asset', fileName: 'monaco-editor.css', source: css });
      const codicon = [...collected.keys()].find((id) => id.endsWith('/codicon.css'));
      if (codicon) {
        const fontPath = codicon.replace(/codicon\.css$/, 'codicon.ttf');
        this.emitFile({
          type: 'asset',
          fileName: 'codicon.ttf',
          source: readFileSync(fontPath),
        });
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
    plugins: [deferMonacoCss()],
    // Keep small scripts external so auth-page CSP can reject inline JavaScript.
    build: { assetsInlineLimit: 0 },
    server: { allowedHosts: ['.trycloudflare.com', '.e2b.app'] },
    ssr: { external: ['bun:sqlite'] },
  },
});
