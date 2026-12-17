import { Elysia } from 'elysia';
import { publicCatalogProduct } from './catalog-public';
import { getProxmoxVncUpstreamConfig, verifyVncWsToken } from './proxmox';
import { listCatalogProducts, startProxmoxProvisionScheduler, startShopScheduler } from './shop';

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

const app = new Elysia()
  .get('/health', () => ({ status: 'ok' }))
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
startShopScheduler();
startProxmoxProvisionScheduler();
