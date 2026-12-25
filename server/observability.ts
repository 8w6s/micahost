import { agentHealthGauges } from './agent-health';
import { getHeartbeats } from './heartbeat';
import { renderPrometheus, type GaugeSample } from './metrics';

/** Scrape-time gauges shared by the API `/metrics` and web
 *  `/api/metrics` endpoints (each process renders its own counters;
 *  gauges read shared DB/heartbeat state). Never throws: a metrics
 *  scrape must not 500 because one gauge source hiccuped. */
export function collectGauges(processName: string, startedAt: number, now = Date.now()): GaugeSample[] {
  const gauges: GaugeSample[] = [{
    name: 'micahost_process_uptime_seconds',
    help: 'Seconds since this process started.',
    labels: { process: processName },
    value: Math.max(0, Math.floor((now - startedAt) / 1000)),
  }];
  try {
    for (const beat of getHeartbeats()) {
      gauges.push({
        name: 'micahost_scheduler_heartbeat_age_seconds',
        help: 'Seconds since each scheduler job last ticked in this process.',
        labels: { job: beat.name },
        value: Math.max(0, Math.floor((now - beat.lastRunAt) / 1000)),
      });
    }
  } catch { /* gauges are best-effort */ }
  try {
    gauges.push(...agentHealthGauges(undefined, now));
  } catch { /* gauges are best-effort */ }
  return gauges;
}

export function renderMetrics(processName: string, startedAt: number): string {
  return renderPrometheus(collectGauges(processName, startedAt));
}
