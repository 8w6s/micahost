import { startWakeProxyFromEnv } from './shop/wake-proxy';

/**
 * Standalone wake-on-join proxy process (systemd: micahost-wake-proxy).
 *
 * The API process can also host the proxy (same env var), but running it
 * separately means restarting the proxy never restarts the billing
 * schedulers, and the public Minecraft port can be firewalled/monitored
 * on its own. It shares the panel SQLite DB (WAL) for hostname routing
 * and wake/billing guards, so it runs on the panel host — the backend
 * connection then goes to the node's published game port. See
 * docs/deploy.md for the topology and its limits.
 */

if (!process.env.MICAHOST_WAKE_PROXY_PORT?.trim()) {
  console.error('MICAHOST_WAKE_PROXY_PORT is not set; refusing to start an idle wake proxy.');
  process.exit(1);
}

if (!startWakeProxyFromEnv()) {
  console.error(`Invalid MICAHOST_WAKE_PROXY_PORT: ${process.env.MICAHOST_WAKE_PROXY_PORT}`);
  process.exit(1);
}

const shutdown = (signal: string) => {
  console.info(`wake-proxy received ${signal}, shutting down...`);
  process.exit(0);
};
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
