import { isProductionEnv } from './env-validation';

/**
 * Demo/preview surfaces must never be reachable on the public production
 * site (launch round). The panel demo previews and the UI-kit page render
 * fabricated servers/prices with no backend; before this guard they were
 * public in production (middleware whitelisted the demo panel paths as
 * login-free previews and /ui-kit/ had no gate at all), which invites
 * confusion, screenshots-as-proof scams and pointless attack surface.
 *
 * Rule: in production these paths exist only for a signed-in FULL admin
 * (so the owner can still preview UI on the live host); everyone else —
 * anonymous, customers, limited staff — gets a plain 404, exactly as if
 * the route did not exist. Outside production they stay open for dev/demo
 * screenshots. TEST_MODE/MICAHOST_DEMO_MODE do not reopen them in
 * production: env-validation already refuses to boot with those flags on.
 */

export const DEMO_PREVIEW_PATHS = [
  '/panel/demo',
  '/panel/servers/demo',
  '/panel/game-servers/demo',
  '/ui-kit',
] as const;

/** Normalize like the middleware does: no trailing slash (root stays '/'). */
export function isDemoPreviewPath(pathname: string): boolean {
  // Bughunt14: Astro decodes route params, so /panel/%64emo renders the
  // demo page while the raw pathname slips past this guard. Decode each
  // segment (malformed escapes stay literal) before comparing.
  const decoded = pathname.split('/').map((segment) => {
    try { return decodeURIComponent(segment); } catch { return segment; }
  }).join('/');
  const path = decoded.replace(/\/+$/, '') || '/';
  return (DEMO_PREVIEW_PATHS as readonly string[]).includes(path);
}

export interface DemoPreviewContext {
  env?: Record<string, string | undefined>;
  /** Signed-in account role, if any. */
  role?: string | null;
  /** Full admin (no staff-role restriction); limited staff do not count. */
  fullAdmin?: boolean;
}

export function demoPreviewAllowed(context: DemoPreviewContext = {}): boolean {
  if (!isProductionEnv(context.env ?? process.env)) return true;
  return context.role === 'admin' && context.fullAdmin === true;
}

/** True when the request must be answered 404 (demo path, prod, not full admin). */
export function demoPreviewBlocked(pathname: string, context: DemoPreviewContext = {}): boolean {
  return isDemoPreviewPath(pathname) && !demoPreviewAllowed(context);
}

/**
 * Mock provider guard (real-logic audit R1). The card mock is stricter
 * (production boot refuses MICAHOST_CARD_MOCK outright, because mock
 * cards mint wallet balance). The OVH mock spends nothing and registers
 * its node disabled, but creating/advancing mock provisionings on the
 * live host still pollutes infra state and can be screenshotted as a
 * real node — so in production it needs the explicit operator flag
 * MICAHOST_OVH_MOCK=1, and the admin source page banners mock mode
 * whenever it is reachable. Outside production mock stays open for
 * dev/test.
 */
export function ovhMockAllowed(env: Record<string, string | undefined> = process.env): boolean {
  if (!isProductionEnv(env)) return true;
  return ['1', 'true', 'yes'].includes((env.MICAHOST_OVH_MOCK ?? '').trim().toLowerCase());
}
