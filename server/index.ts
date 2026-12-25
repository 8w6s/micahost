import { Elysia } from 'elysia';
import { publicCatalogProduct } from './catalog-public';
import { getProxmoxVncUpstreamConfig, verifyVncWsToken } from './proxmox';
import { listCatalogProducts, startProxmoxProvisionScheduler, startShopScheduler, startSleepScheduler, startWakeProxyFromEnv } from './shop';
import { sweepRentalSessionsAsync, syncSessionSharePayments } from './session-rental';
import { startCodeAbuseScheduler } from './code-abuse';

const apiHost = process.env.MICAHOST_API_HOST || '127.0.0.1';
const apiPort = Number(process.env.MICAHOST_API_PORT ?? 3001);
if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) {
  throw new Error('invalid MICAHOST_API_PORT');
}

type VncBridgeState = {
  upstream?: WebSocket;
  pending: Array<string | ArrayBuffer | Uint8Array>;
};

const vncBridges = new Map<string, VncBridgeState>();

const startedAt = Date.now();
const app = new Elysia()
  .get('/health', () => ({ status: 'ok', uptimeSec: Math.floor((Date.now() - startedAt) / 1000) }))
  .get('/api/catalog', () => ({ products: listCatalogProducts(true).map(publicCatalogProduct) }))
  .ws('/ws/vnc', {
    open(ws) {
      const rawToken = typeof ws.data.query?.token === 'string' ? ws.data.query.token : '';
      const vnc = verifyVncWsToken(rawToken);
      if (!vnc) {
        ws.close(4001, 'Token VNC không hợp lệ hoặc đã hết hạn.');
        return;
      }
      const cfg = getProxmoxVncUpstreamConfig(vnc.node);
      if (!cfg) {
        ws.close(4002, 'Chưa cấu hình Proxmox.');
        return;
      }
      const wsOrigin = cfg.origin.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
      const upstreamUrl = `${wsOrigin}/api2/json/nodes/${encodeURIComponent(vnc.node)}/qemu/${vnc.vmid}/vncwebsocket?port=${encodeURIComponent(vnc.port)}&vncticket=${encodeURIComponent(vnc.ticket)}`;
      const state: VncBridgeState = { pending: [] };
      vncBridges.set(ws.id, state);

      const upstream = new WebSocket(upstreamUrl, {
        headers: {
          Authorization: `PVEAPIToken=${cfg.tokenId}=${cfg.tokenSecret}`,
        },
        tls: { rejectUnauthorized: true },
      } as unknown as string[]);
      upstream.binaryType = 'arraybuffer';
      state.upstream = upstream;

      upstream.onopen = () => {
        for (const chunk of state.pending) {
          upstream.send(chunk);
        }
        state.pending.length = 0;
      };
      upstream.onmessage = (event) => {
        ws.send(event.data as string | ArrayBuffer | Uint8Array);
      };
      upstream.onerror = () => {
        ws.close(1011, 'Lỗi kết nối Proxmox VNC.');
      };
      upstream.onclose = () => {
        vncBridges.delete(ws.id);
        ws.close(1000, 'VNC closed');
      };
    },
    message(ws, message) {
      const state = vncBridges.get(ws.id);
      if (!state?.upstream) return;
      const payload = message instanceof Uint8Array || message instanceof ArrayBuffer || typeof message === 'string'
        ? message
        : Buffer.from(JSON.stringify(message));
      if (state.upstream.readyState === WebSocket.OPEN) {
        state.upstream.send(payload);
      } else if (state.upstream.readyState === WebSocket.CONNECTING) {
        state.pending.push(payload);
      }
    },
    close(ws) {
      const state = vncBridges.get(ws.id);
      vncBridges.delete(ws.id);
      if (state?.upstream && state.upstream.readyState <= WebSocket.OPEN) {
        state.upstream.close();
      }
    },
  })
  .listen({ hostname: apiHost, port: apiPort });

console.log(`API listening on http://${app.server?.hostname}:${app.server?.port}`);
if (process.env.NODE_ENV === 'production') {
  if (!process.env.MICAHOST_ORIGIN?.startsWith('https://')) {
    console.warn('prod-check: MICAHOST_ORIGIN should be set to your exact https:// domain for Secure cookies and CSRF checks.');
  }
  if (!/^[a-f0-9]{64}$/i.test(process.env.MICAHOST_CONFIG_ENCRYPTION_KEY?.trim() ?? '')) {
    console.warn('prod-check: MICAHOST_CONFIG_ENCRYPTION_KEY is missing or not a 64-char hex string.');
  }
  if (process.env.MICAHOST_DEMO_MODE === '1') {
    console.warn('prod-check: MICAHOST_DEMO_MODE=1 is active in production mode.');
  }
}
startShopScheduler();
/* Buổi chơi: đồng bộ thanh toán QR + hoàn ví khi hết hạn gom tiền + đóng buổi hết giờ.
   Trang/API cũng gọi lười các hàm này; vòng định kỳ ở đây lo phần không ai mở trang. */
const rentalSweep = () => {
  /* Gồm: đồng bộ QR thành viên/khách/gia hạn, hoàn ví hết hạn gom tiền,
     cảnh báo 15 phút (email + thông báo), dừng container khi hết buổi. */
  try {
    syncSessionSharePayments();
    void sweepRentalSessionsAsync().catch((error) => {
      console.error('rental-session sweep failed', error);
    });
  } catch (error) {
    console.error('rental-session sweep failed', error);
  }
};
rentalSweep();
setInterval(rentalSweep, 60 * 1000);
startProxmoxProvisionScheduler();
startSleepScheduler();
startCodeAbuseScheduler();
/* Wake-on-join proxy: opt-in qua MICAHOST_WAKE_PROXY_PORT (chạy trên node). */
startWakeProxyFromEnv();

let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`API received ${signal}, shutting down cleanly...`);
  for (const state of vncBridges.values()) {
    try {
      if (state.upstream && state.upstream.readyState <= WebSocket.OPEN) state.upstream.close();
    } catch { /* ignore */ }
  }
  vncBridges.clear();
  try { void app.stop(); } catch { /* ignore */ }
  process.exit(0);
};
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
