import { defineConfig } from 'astro/config';
import node from '@astrojs/node';

export default defineConfig({
  adapter: node({ mode: 'standalone' }),
  security: { checkOrigin: false },
  vite: { ssr: { external: ['bun:sqlite'] } },
});
