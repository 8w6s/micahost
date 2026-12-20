/**
 * Single source of truth for product-family visibility in the UI.
 * Hosting is the primary focus; VPS stays cleanly hidden unless explicitly
 * enabled via MICAHOST_ENABLE_VPS=1 (or true/yes).
 */
export function isVpsEnabled(): boolean {
  const raw = process.env.MICAHOST_ENABLE_VPS?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}
