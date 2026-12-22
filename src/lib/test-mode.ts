/**
 * Runtime test/demo mode helper.
 * Reads `TEST_MODE` (or legacy `MICAHOST_DEMO_MODE`) from the environment.
 * Set `TEST_MODE=1` in `.env` to auto-load demo preview components and sample data.
 */
export function isTestMode(): boolean {
  const raw =
    (typeof process !== 'undefined' && process.env ? process.env.TEST_MODE : undefined) ??
    (typeof import.meta !== 'undefined' && (import.meta as { env?: Record<string, string | undefined> }).env
      ? (import.meta as { env?: Record<string, string | undefined> }).env?.TEST_MODE
      : undefined) ??
    '0';
  return raw === '1' || raw.toLowerCase() === 'true';
}
