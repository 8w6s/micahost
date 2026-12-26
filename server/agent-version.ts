/**
 * Panel <-> Mica Agent version skew policy.
 *
 * The agent reports `mica-agent/<major>.<minor>` plus a feature list
 * on /v1/health. The panel knows the version it ships with and the
 * oldest it still supports:
 * - ok:          same as panel's agent
 * - outdated:    supported but older — warn, schedule an upgrade
 * - unsupported: below the floor (or unparseable) — health degrades,
 *                config pushes (wake/egress) refuse with a clear
 *                reason instead of failing opaquely on the node
 * - newer:       agent minor ahead of panel — warn to upgrade the
 *                panel; pushes still allowed. A higher MAJOR or a
 *                different wire protocol is unsupported (breaking).
 * - unknown:     never probed yet
 */
export const PANEL_AGENT_VERSION = 'mica-agent/0.5';
export const MIN_SUPPORTED_AGENT_VERSION = 'mica-agent/0.4';
/** Wire protocol this panel speaks (agent AGENT_PROTOCOL). */
export const PANEL_AGENT_PROTOCOL = 1;

export type AgentSkew = 'unknown' | 'ok' | 'outdated' | 'unsupported' | 'newer';

export function parseAgentVersion(version: string | null | undefined): { major: number; minor: number } | null {
  const match = /^mica-agent\/(\d+)\.(\d+)$/.exec((version ?? '').trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

function compare(a: { major: number; minor: number }, b: { major: number; minor: number }): number {
  return a.major !== b.major ? a.major - b.major : a.minor - b.minor;
}

export function assessAgentVersion(
  version: string | null | undefined,
  protocol?: number | null,
): AgentSkew {
  // L4: a different wire protocol is breaking regardless of version
  // string; a higher MAJOR is breaking too (minor bumps are additive).
  if (protocol !== null && protocol !== undefined
    && protocol !== PANEL_AGENT_PROTOCOL) return 'unsupported';
  if (!version) return 'unknown';
  const parsed = parseAgentVersion(version);
  if (!parsed) return 'unsupported';
  const current = parseAgentVersion(PANEL_AGENT_VERSION)!;
  const floor = parseAgentVersion(MIN_SUPPORTED_AGENT_VERSION)!;
  if (parsed.major !== current.major) return 'unsupported';
  if (compare(parsed, floor) < 0) return 'unsupported';
  if (compare(parsed, current) < 0) return 'outdated';
  if (compare(parsed, current) > 0) return 'newer';
  return 'ok';
}

/** Parse the stored JSON feature list (agent-health persists it). */
export function parseAgentFeatures(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((f): f is string => typeof f === 'string').slice(0, 32);
  } catch { return null; }
}

/** Features each agent generation is known to carry, for agents too
 *  old to report a feature list (pre-0.5). */
const FEATURES_BY_VERSION: Array<{ from: string; features: string[] }> = [
  { from: 'mica-agent/0.4', features: ['egress', 'wake', 'backup-archive', 'resources', 'files'] },
  { from: 'mica-agent/0.5', features: ['token-rotation'] },
];

export function agentSupportsFeature(
  version: string | null | undefined,
  reportedFeatures: string[] | null | undefined,
  feature: string,
): boolean {
  if (reportedFeatures && reportedFeatures.length) return reportedFeatures.includes(feature);
  const parsed = parseAgentVersion(version);
  if (!parsed) return false;
  return FEATURES_BY_VERSION.some((entry) =>
    compare(parsed, parseAgentVersion(entry.from)!) >= 0 && entry.features.includes(feature));
}

/** Gate for panel -> agent config pushes. Returns a refusal reason
 *  or null when the push may proceed. Unknown version (never probed)
 *  is allowed: the push itself is the probe, and blocking first
 *  contact would deadlock fresh nodes. */
export function agentPushRefusal(
  version: string | null | undefined,
  reportedFeatures: string[] | null | undefined,
  feature: string,
  protocol?: number | null,
): string | null {
  const skew = assessAgentVersion(version, protocol);
  if (skew === 'unsupported') {
    return `agent version ${version ?? '?'} (protocol ${protocol ?? '?'}) is not supported by this panel `
      + `(floor ${MIN_SUPPORTED_AGENT_VERSION}, protocol ${PANEL_AGENT_PROTOCOL}); upgrade the agent or the panel`;
  }
  if (skew !== 'unknown' && !agentSupportsFeature(version, reportedFeatures, feature)) {
    return `agent ${version} does not support ${feature}; upgrade the agent on the node`;
  }
  return null;
}
