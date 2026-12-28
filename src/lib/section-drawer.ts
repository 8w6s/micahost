// UX37: enhance <details data-section-drawer> (SectionDrawer.astro).
// Desktop (>=1024px): forced open, summary hidden by CSS — a sticky
// side nav. Mobile: bottom-sheet drawer — backdrop, Escape, close
// button, focus return to the trigger, background inert (siblings of
// every ancestor up to <body>), scroll lock, current-section
// highlight via IntersectionObserver. No JS = plain details list.
const DESKTOP = '(min-width: 1024px)';
const REDUCED = '(prefers-reduced-motion: reduce)';

export function initSectionDrawers(root: ParentNode = document) {
  root.querySelectorAll<HTMLDetailsElement>('[data-section-drawer]').forEach(setup);
}

function setup(details: HTMLDetailsElement) {
  if (details.dataset.enhanced) return;
  details.dataset.enhanced = 'true';
  const trigger = details.querySelector<HTMLElement>('[data-sd-trigger]');
  const panel = details.querySelector<HTMLElement>('[data-sd-panel]');
  const backdrop = details.querySelector<HTMLElement>('[data-sd-backdrop]');
  const closeBtn = details.querySelector<HTMLButtonElement>('[data-sd-close]');
  const currentLabel = details.querySelector<HTMLElement>('[data-sd-current]');
  if (!trigger || !panel) return;
  const desktop = matchMedia(DESKTOP);
  let inerted: HTMLElement[] = [];
  let closing = false;

  const isMobileOpen = () => details.open && !desktop.matches;

  const setInert = (on: boolean) => {
    if (!on) {
      inerted.forEach((el) => el.removeAttribute('inert'));
      inerted = [];
      return;
    }
    // Inert everything that is not an ancestor of the drawer, level
    // by level, so the sheet stays interactive inside <main>.
    let node: HTMLElement = details;
    while (node.parentElement && node !== document.body) {
      for (const sib of node.parentElement.children) {
        if (sib !== node && sib instanceof HTMLElement && !sib.hasAttribute('inert')) {
          sib.setAttribute('inert', '');
          inerted.push(sib);
        }
      }
      node = node.parentElement;
    }
  };

  const applyMode = () => {
    if (desktop.matches) {
      details.open = true;
      panel.removeAttribute('role');
      panel.removeAttribute('aria-modal');
      panel.removeAttribute('aria-label');
      setInert(false);
      document.documentElement.classList.remove('sd-open');
    } else if (!details.open || closing) {
      details.open = false;
    }
  };

  const onOpen = () => {
    if (desktop.matches) return;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', panel.dataset.sdLabel ?? '');
    document.documentElement.classList.add('sd-open');
    setInert(true);
    // Land on the current section link if known, else the close btn.
    const target =
      panel.querySelector<HTMLElement>('a[aria-current="true"]') ?? closeBtn;
    target?.focus({ preventScroll: true });
  };

  const finishClose = (returnFocus: boolean) => {
    details.open = false;
    details.classList.remove('is-closing');
    closing = false;
    panel.removeAttribute('role');
    panel.removeAttribute('aria-modal');
    setInert(false);
    document.documentElement.classList.remove('sd-open');
    if (returnFocus) trigger.focus({ preventScroll: true });
  };

  const close = (returnFocus = true) => {
    if (!isMobileOpen() || closing) return;
    if (matchMedia(REDUCED).matches) return finishClose(returnFocus);
    closing = true;
    details.classList.add('is-closing');
    setTimeout(() => finishClose(returnFocus), 180);
  };

  details.addEventListener('toggle', () => {
    if (details.open && !desktop.matches && !closing) onOpen();
  });
  // Intercept summary clicks on mobile so closing can animate
  // (native toggle would hide the sheet instantly).
  trigger.addEventListener('click', (e) => {
    if (desktop.matches) return;
    if (details.open) {
      e.preventDefault();
      close();
    }
  });
  closeBtn?.addEventListener('click', () => close());
  backdrop?.addEventListener('click', () => close());
  details.addEventListener('keydown', (e) => {
    if (!isMobileOpen()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
    // Inert background already blocks tabbing out; this is a belt
    // for browsers without inert support.
    if (e.key === 'Tab' && !('inert' in HTMLElement.prototype)) {
      const focusables = [
        ...panel.querySelectorAll<HTMLElement>('a[href], button:not([disabled])'),
      ].filter((el) => el.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  // Anchor links: close the sheet, then let the browser jump; move
  // focus to the target section so keyboard/SR users land there too.
  panel.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[href^="#"]');
    if (!a) return;
    const target = document.getElementById(a.hash.slice(1));
    if (isMobileOpen()) close(false);
    if (target) {
      target.setAttribute('tabindex', '-1');
      // After the anchor jump + sheet close settle.
      setTimeout(() => target.focus({ preventScroll: true }), closing ? 200 : 60);
    }
  });

  // Current-section highlight for in-page links that have a target.
  const links = [...panel.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')].filter(
    (a) => document.getElementById(a.hash.slice(1)),
  );
  if (links.length && 'IntersectionObserver' in window) {
    const byId = new Map(links.map((a) => [a.hash.slice(1), a]));
    const seen = new Set<string>();
    const paint = () => {
      // Last section whose top has crossed the reading line (35%
      // viewport). "First intersecting" lagged one section after
      // anchor jumps: scroll-padding + scroll-margin stack, so the
      // previous card still crossed the band (UX37 measured).
      const line = innerHeight * 0.35;
      const crossed = links.filter((a) => {
        const el = document.getElementById(a.hash.slice(1));
        return el && el.getBoundingClientRect().top <= line;
      });
      const current =
        crossed[crossed.length - 1] ??
        links.find((a) => seen.has(a.hash.slice(1)));
      links.forEach((a) =>
        a === current
          ? a.setAttribute('aria-current', 'true')
          : a.removeAttribute('aria-current'),
      );
      if (currentLabel) {
        currentLabel.textContent = current
          ? (current.dataset.sdShort ?? current.textContent?.trim() ?? '')
          : '';
      }
    };
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((en) =>
          en.isIntersecting ? seen.add(en.target.id) : seen.delete(en.target.id),
        );
        paint();
      },
      // Narrow reading band under the sticky header/trigger: a wide
      // band kept the previous section "current" after an anchor
      // jump landed the next card at its scroll-margin.
      { rootMargin: '-150px 0px -72% 0px' },
    );
    byId.forEach((_, id) => io.observe(document.getElementById(id)!));
    // Deep link on load: mark it before the observer first fires.
    const hashLink = byId.get(location.hash.slice(1));
    if (hashLink) {
      seen.add(location.hash.slice(1));
      paint();
    }
  }

  desktop.addEventListener('change', applyMode);
  applyMode();
}
