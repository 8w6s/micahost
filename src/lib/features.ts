/**
 * Single source of truth for product-family visibility in the UI.
 * Hosting is the primary focus; VPS stays cleanly hidden unless explicitly
 * enabled via MICAHOST_ENABLE_VPS=1 (or true/yes). Micahost does not sell a
 * sandbox VPS yet: isolation/abuse controls are not proven safe enough
 * (docs/sandbox-vps-decision.md). Do not enable this flag for production
 * sales without a separate safety review.
 */
export function isVpsEnabled(): boolean {
  const raw = process.env.MICAHOST_ENABLE_VPS?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

/**
 * Infrastructure/node setup (Proxmox, Docker endpoints, Mica Agent nodes)
 * is hidden infrastructure, not part of what Micahost sells, so it stays
 * hidden unless explicitly enabled via MICAHOST_ENABLE_INFRA=1. Game
 * servers run on the custom Micahost panel + Mica Agent (Docker core).
 */
export function isInfraEnabled(): boolean {
  const raw = process.env.MICAHOST_ENABLE_INFRA?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

/**
 * Web hosting panel is design + interface prototype only (docs/web-panel.md):
 * no real sites, domains or databases exist behind it. The prototype page
 * stays hidden (404, no links to it) unless explicitly enabled via
 * MICAHOST_ENABLE_WEB_PANEL_PROTOTYPE=1 for design review.
 */
export function isWebPanelPrototypeEnabled(): boolean {
  const raw = process.env.MICAHOST_ENABLE_WEB_PANEL_PROTOTYPE?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}
