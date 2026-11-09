import { Elysia } from 'elysia';

const app = new Elysia()
  .get('/health', () => ({ status: 'ok' }))
  .get('/api/catalog', () => ({
    mode: 'demo',
    message: 'Danh mục chưa kết nối nhà cung cấp.',
    categories: ['hosting', 'vps']
  }))
  .listen({ hostname: '127.0.0.1', port: 3001 });

console.log(`API listening on http://${app.server?.hostname}:${app.server?.port}`);
