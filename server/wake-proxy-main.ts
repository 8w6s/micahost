import { startWakeProxyFromEnv, wakeMode } from './shop/wake-proxy';

/**
 * Standalone panel-host wake-on-join proxy process (systemd:
 * micahost-wake-proxy) — the fallback mode. The preferred mode runs the
 * proxy on each game node beside Mica Agent (MICAHOST_WAKE_MODE=node,
 * agent/wake-proxy.ts); this unit must stay stopped in that mode so two
 * proxies never compete for the same hostnames.
 *
 * The API process can also host the panel proxy only with explicit
 * MICAHOST_WAKE_PROXY_EMBEDDED=1 (then this unit must stay stopped),
 * but running it
 * separately means restarting the proxy never restarts the billing
 * schedulers, and the public Minecraft port can be firewalled/monitored
 * on its own. It shares the panel SQLite DB (WAL) for hostname routing
 * and wake/billing guards, so it runs on the panel host — the backend
 * connection then goes to the node's published game port. See
 * docs/deploy.md for the topology and its limits.
 */

if (wakeMode() !== 'panel') {
  console.error(
    `MICAHOST_WAKE_MODE=${process.env.MICAHOST_WAKE_MODE ?? '(unset)'}: `
    + 'panel-host wake proxy is not the selected mode; refusing to start. '
    + 'Stop this unit, or set MICAHOST_WAKE_MODE=panel.',
  );
  process.exit(1);
}

if (!process.env.MICAHOST_WAKE_PROXY_PORT?.trim()) {
  console.error('MICAHOST_WAKE_PROXY_PORT is not set; refusing to start an idle wake proxy.');
  process.exit(1);
}

/* Đợt 24: await the bind — EADDRINUSE (e.g. the API process also
   embedding the proxy) must exit non-zero so systemd reports the
   unit failed instead of a healthy-looking idle process. */
try {
  if (!await startWakeProxyFromEnv({ standalone: true })) {
    console.error(`Invalid MICAHOST_WAKE_PROXY_PORT: ${process.env.MICAHOST_WAKE_PROXY_PORT}`);
    process.exit(1);
  }
} catch (error) {
  console.error('wake-proxy failed to bind', error);
  process.exit(1);
}

const shutdown = (signal: string) => {
  console.info(`wake-proxy received ${signal}, shutting down...`);
  process.exit(0);
};
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
