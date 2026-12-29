/**
 * Minimum-age policy prep (launch blocker, comp43 decision gate).
 *
 * Micahost currently has NO published minimum-age policy: registration
 * asks only username/email/password, nothing checks age or parental
 * consent (FAQ q34 / Terms / Privacy publish exactly that truth).
 * Choosing the ages is a user + VN legal-review decision — this module
 * deliberately does NOT pick a policy and is NOT wired into the
 * register/checkout paths yet, because the attestation UX (self-declared
 * age band vs date of birth vs parental consent flow) depends on that
 * decision. Wiring a guessed flow now would be feature creep with legal
 * surface.
 *
 * What exists here, ready to switch on once decided:
 * - Env config: MICAHOST_MIN_AGE_REGISTER / MICAHOST_MIN_AGE_PURCHASE
 *   (unset = undecided = gate off, current behaviour unchanged) and
 *   MICAHOST_AGE_POLICY_ENFORCED=1, an operator acknowledgement that
 *   the decided policy is actually enforced in code + public copy.
 *   Setting the ages alone never claims enforcement (launch checklist
 *   stays warn until the ack; undecided blocks in production).
 *   Round12 wiring safety: the ack alone must never fake-green the
 *   checklist while no live path calls evaluateAgeGate — AGE_GATE_WIRED
 *   below is the code-side truth, flipped only in the same change that
 *   wires register/purchase. Ack set while unwired = invalid config
 *   (env:check error + checklist block), not "enforced".
 * - A pure evaluator for the future register/purchase gate points.
 *
 * Data minimisation (design decision, revisit with legal): when the
 * gate is wired, store only an attestation flag — which minimum age
 * was attested and when — never a full date of birth. A DOB is
 * sensitive personal data (and, for under-16s, child data under the
 * VN Personal Data Protection Law 91/2025) that the shop does not
 * need once the threshold check has passed; the flag + timestamp is
 * enough to audit that the gate ran. If legal requires stronger
 * verification later, that is a new decision, not a silent upgrade.
 */

export interface AgeGateConfig {
  /** Minimum age to register, or null while undecided (gate off). */
  registerMinAge: number | null;
  /** Minimum age to purchase, or null while undecided (gate off). */
  purchaseMinAge: number | null;
  /** Operator ack: decided policy is enforced in code + public copy. */
  enforcedAck: boolean;
  /** Env vars that are set but unusable (typo must never pass silently). */
  invalid: string[];
}

export type AgeGateScope = 'register' | 'purchase';

/** What the future gate stores per account — flag + time, never a DOB. */
export interface AgeAttestation {
  /** The minimum-age threshold the user attested to meeting. */
  attestedMinAge: number;
  attestedAt: number;
}

export type AgeGateDecision =
  | { allowed: true; reason: 'gate-off' | 'attested' }
  | { allowed: false; reason: 'attestation-required' | 'below-minimum' };

const MIN_PLAUSIBLE_AGE = 5;
const MAX_PLAUSIBLE_AGE = 25;

/** Code-side truth: is evaluateAgeGate called from the live
 *  register/purchase paths? Flip to true ONLY in the change that
 *  actually wires those paths (plus public copy); until then an
 *  operator ack cannot verdict the launch checklist green. */
export const AGE_GATE_WIRED = false;

/** Attestations before this are planted/corrupt rows, not real proofs
 *  (the shop did not exist; a 1970 timestamp must not satisfy a gate). */
export const AGE_ATTESTATION_EARLIEST_MS = Date.UTC(2020, 0, 1);

function parseMinAge(
  env: Record<string, string | undefined>, key: string, invalid: string[],
): number | null {
  const raw = (env[key] ?? '').trim();
  if (!raw) return null;
  // Strict decimal only: Number() also accepts '0xD' (=13), '1e1',
  // '+13' — a config typo must read invalid, never as a decided age.
  if (!/^\d{1,3}$/.test(raw)) {
    invalid.push(key);
    return null;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_PLAUSIBLE_AGE || value > MAX_PLAUSIBLE_AGE) {
    invalid.push(key);
    return null;
  }
  return value;
}

export function readAgeGateConfig(
  env: Record<string, string | undefined> = process.env,
): AgeGateConfig {
  const invalid: string[] = [];
  const registerMinAge = parseMinAge(env, 'MICAHOST_MIN_AGE_REGISTER', invalid);
  const purchaseMinAge = parseMinAge(env, 'MICAHOST_MIN_AGE_PURCHASE', invalid);
  const ackRaw = (env.MICAHOST_AGE_POLICY_ENFORCED ?? '').trim().toLowerCase();
  const enforcedAck = ['1', 'true', 'yes'].includes(ackRaw);
  // A set-but-unrecognised ack ('on', 'ture', 'enabled') is a typo the
  // operator believes enforced the policy — invalid, never silently off.
  if (ackRaw && !enforcedAck && !['0', 'false', 'no'].includes(ackRaw)) {
    invalid.push('MICAHOST_AGE_POLICY_ENFORCED');
  }
  if (enforcedAck && !AGE_GATE_WIRED) {
    // Round12: acking enforcement that does not exist in code is the
    // one way this gate could fake-green a launch. Fail loud instead.
    invalid.push('MICAHOST_AGE_POLICY_ENFORCED (gate not wired in code yet)');
  }
  // Buying below the registration age makes no sense in any of the
  // candidate policies; treat it as a misconfiguration, not a policy.
  if (registerMinAge !== null && purchaseMinAge !== null && purchaseMinAge < registerMinAge) {
    invalid.push('MICAHOST_MIN_AGE_PURCHASE<MICAHOST_MIN_AGE_REGISTER');
  }
  if (enforcedAck && (registerMinAge === null || purchaseMinAge === null)) {
    invalid.push('MICAHOST_AGE_POLICY_ENFORCED');
  }
  return { registerMinAge, purchaseMinAge, enforcedAck, invalid };
}

/** Both thresholds chosen (and parseable) — decided, not yet enforced. */
export function agePolicyDecided(config: AgeGateConfig): boolean {
  return config.invalid.length === 0
    && config.registerMinAge !== null
    && config.purchaseMinAge !== null;
}

/**
 * Future gate point for register/purchase. While a threshold is unset
 * the gate is off and everything is allowed — exactly today's
 * behaviour. Once set, a missing attestation fails closed.
 * Not called from live paths yet (see module header).
 */
export function evaluateAgeGate(
  config: AgeGateConfig,
  scope: AgeGateScope,
  attestation?: AgeAttestation | null,
  now: number = Date.now(),
): AgeGateDecision {
  // Bughunt14: a misconfigured policy must fail closed, never silently
  // allow (invalid config / NaN attestation used to pass every check).
  if (config.invalid.length) return { allowed: false, reason: 'attestation-required' };
  const minAge = scope === 'register' ? config.registerMinAge : config.purchaseMinAge;
  if (minAge === null) return { allowed: true, reason: 'gate-off' };
  if (!attestation
    || !Number.isInteger(attestation.attestedMinAge)
    || attestation.attestedMinAge < MIN_PLAUSIBLE_AGE
    || attestation.attestedMinAge > MAX_PLAUSIBLE_AGE
    || !Number.isFinite(attestation.attestedAt) || attestation.attestedAt < AGE_ATTESTATION_EARLIEST_MS
    // Round7: a future-dated attestation (planted row, clock skew
    // far beyond any real device) must not pre-satisfy the gate.
    || attestation.attestedAt > now + 5 * 60_000) {
    return { allowed: false, reason: 'attestation-required' };
  }
  if (attestation.attestedMinAge < minAge) return { allowed: false, reason: 'below-minimum' };
  return { allowed: true, reason: 'attested' };
}
