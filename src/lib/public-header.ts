/**
 * Public header behaviour shared by every public page.
 *
 * The desktop row (brand + 6 nowrap nav links + language toggle + sign-in /
 * sign-up) needs roughly 1100px; below that the header collapses to the
 * menu button. `HEADER_COLLAPSE_MAX_WIDTH` must stay in sync with the
 * `@media (max-width: 1100px)` block in `src/styles/global.css` — a test
 * asserts the two agree (bughunt14 M1: at 801–1050px the old 800px
 * breakpoint clipped sign-in/sign-up off-screen).
 */
export const HEADER_COLLAPSE_MAX_WIDTH = 1100;

export type HeaderScrollState = 'top' | 'visible' | 'hidden';

/**
 * Hide on scroll down (past the header's own height), show on scroll up,
 * always show near the top or while the mobile menu is open.
 * (bughunt14 M2: this was inverted — scrolling up hid the header exactly
 * when the user was reaching for the nav.)
 */
export function nextHeaderScrollState(
  y: number,
  lastY: number,
  menuOpen: boolean,
  current: HeaderScrollState,
): HeaderScrollState {
  if (y <= 32 || menuOpen) return 'top';
  if (y > lastY + 4) return y > 120 ? 'hidden' : 'visible';
  if (y < lastY - 4) return 'visible';
  return current === 'top' ? 'visible' : current;
}
