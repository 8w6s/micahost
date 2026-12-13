import { defineConfig } from 'astro/config';
import node from '@astrojs/node';

export default defineConfig({
  adapter: node({ mode: 'standalone' }),
  server: { host: '127.0.0.1' },
  devToolbar: { enabled: false },
  security: { checkOrigin: false },
  vite: {
    server: { allowedHosts: ['.trycloudflare.com'] },
    ssr: { external: ['bun:sqlite'] },
  },
});
