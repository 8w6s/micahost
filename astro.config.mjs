import { defineConfig } from 'astro/config';
import node from '@astrojs/node';

export default defineConfig({
  adapter: node({ mode: 'standalone' }),
  server: { host: '127.0.0.1' },
  devToolbar: { enabled: false },
  security: { checkOrigin: false },
  vite: {
    // Keep small scripts external so auth-page CSP can reject inline JavaScript.
    build: { assetsInlineLimit: 0 },
    server: { allowedHosts: ['.trycloudflare.com', '.e2b.app'] },
    ssr: { external: ['bun:sqlite'] },
  },
});
