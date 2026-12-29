/*
 * Progressive enhancement for native <select> elements.
 * Keeping the real <select> in DOM preserves FormData submission, HTML5
 * required validation, inline onchange attributes, and external change listeners
 * while rendering an accessible dark-theme popup menu in the top layer.
 */

interface ActiveMenuState {
  select: HTMLSelectElement;
  trigger: HTMLButtonElement;
  menu: HTMLDivElement;
  cleanup: () => void;
  onKeyDown: (event: KeyboardEvent) => void;
  reposition: () => void;
}

const SEARCH_THRESHOLD = 8;
let activeMenu: ActiveMenuState | null = null;
let menuUid = 0;
let globalListenersBound = false;

function foldText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function selectedLabel(select: HTMLSelectElement): string {
  const chosen = select.selectedOptions[0] ?? select.options[select.selectedIndex];
  return chosen ? chosen.textContent?.trim() || chosen.label || '' : '';
}

function chevronSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('mica-dd-chevron');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'm6 9 6 6 6-6');
  svg.appendChild(path);
  return svg;
}

function checkSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('mica-dd-check');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M3.5 8.5 6.5 11.5 13 4.5');
  svg.appendChild(path);
  return svg;
}

function searchSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const circle = document.createElementNS(ns, 'circle');
  circle.setAttribute('cx', '11');
  circle.setAttribute('cy', '11');
  circle.setAttribute('r', '7');
  const line = document.createElementNS(ns, 'path');
  line.setAttribute('d', 'm20 20-3.5-3.5');
  svg.append(circle, line);
  return svg;
}

function closeActiveMenu(restoreFocus = false) {
  if (!activeMenu) return;
  const current = activeMenu;
  activeMenu = null;
  current.cleanup();
  current.trigger.setAttribute('aria-expanded', 'false');
  current.trigger.removeAttribute('aria-activedescendant');
  current.trigger.removeAttribute('aria-controls');
  current.trigger.classList.remove('is-open');
  current.menu.remove();
  if (restoreFocus && current.trigger.isConnected) {
    current.trigger.focus({ preventScroll: true });
  }
}

function bindGlobalListeners() {
  if (globalListenersBound) return;
  globalListenersBound = true;

  document.addEventListener('pointerdown', (event) => {
    if (!activeMenu) return;
    const target = event.target as Node | null;
    if (!target) return;
    if (activeMenu.menu.contains(target) || activeMenu.trigger.contains(target)) return;
    /* Label tap toggles via the select click handler below; closing
       here first would make that handler reopen it (flicker, never
       closes). */
    const label = target instanceof Element ? target.closest('label') : null;
    if (label?.control === activeMenu.select) return;
    closeActiveMenu(false);
  }, true);

  document.addEventListener('keydown', (event) => {
    if (!activeMenu) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeActiveMenu(true);
    }
  }, true);

  /* Round9: resize/scroll used to CLOSE the menu. On mobile, tapping
     the search box opens the software keyboard, which resizes the
     viewport and scrolls the page — the menu vanished before a single
     character could be typed, so filtering long lists (locations, OS)
     was impossible on a phone. Re-anchor to the trigger instead;
     close only when the trigger itself is gone/hidden. */
  let repositionQueued = false;
  const queueReposition = () => {
    if (!activeMenu || repositionQueued) return;
    repositionQueued = true;
    requestAnimationFrame(() => {
      repositionQueued = false;
      if (!activeMenu) return;
      if (!activeMenu.trigger.isConnected || activeMenu.trigger.getClientRects().length === 0) {
        closeActiveMenu(false);
        return;
      }
      activeMenu.reposition();
    });
  };
  window.addEventListener('resize', queueReposition, { passive: true });
  window.visualViewport?.addEventListener('resize', queueReposition);
  window.addEventListener('scroll', (event) => {
    if (!activeMenu) return;
    const target = event.target as Node | null;
    if (target && activeMenu.menu.contains(target)) return;
    queueReposition();
  }, { capture: true, passive: true });
}

function positionMenu(trigger: HTMLButtonElement, menu: HTMLDivElement, list: HTMLDivElement) {
  const rect = trigger.getBoundingClientRect();
  const margin = 8;
  const gap = 6;
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = document.documentElement.clientHeight || window.innerHeight;

  const minWidth = Math.max(rect.width, 200);
  const maxWidth = Math.max(200, viewportWidth - margin * 2);
  menu.style.minWidth = `${Math.min(minWidth, maxWidth)}px`;
  menu.style.maxWidth = `${Math.min(Math.max(rect.width + 80, 340), maxWidth)}px`;

  const spaceBelow = Math.max(120, viewportHeight - rect.bottom - gap - margin);
  const spaceAbove = Math.max(120, rect.top - gap - margin);
  const openUpward = spaceBelow < 220 && spaceAbove > spaceBelow;
  const availableHeight = openUpward ? spaceAbove : spaceBelow;
  const searchHeight = menu.querySelector('.mica-dd-search') ? 48 : 0;
  list.style.maxHeight = `${Math.max(110, Math.min(280, availableHeight - searchHeight - 12))}px`;

  const menuRect = menu.getBoundingClientRect();
  const clampedLeft = Math.max(margin, Math.min(rect.left, viewportWidth - menuRect.width - margin));
  const top = openUpward
    ? Math.max(margin, rect.top - gap - menuRect.height)
    : Math.min(viewportHeight - margin - menuRect.height, rect.bottom + gap);

  menu.style.left = `${Math.round(clampedLeft)}px`;
  menu.style.top = `${Math.round(Math.max(margin, top))}px`;
  menu.dataset.placement = openUpward ? 'top' : 'bottom';
}

function openMenuFor(select: HTMLSelectElement, trigger: HTMLButtonElement) {
  if (select.disabled) return;
  if (activeMenu && activeMenu.select === select) {
    closeActiveMenu(true);
    return;
  }
  closeActiveMenu(false);
  bindGlobalListeners();

  const isEn = document.documentElement.lang === 'en';
  const menu = document.createElement('div');
  menu.className = 'mica-dd-menu';
  const labelText = select.getAttribute('aria-label') || trigger.textContent || (isEn ? 'Options list' : 'Danh sách lựa chọn');
  const listId = `mica-dd-list-${++menuUid}`;
  trigger.setAttribute('aria-controls', listId);

  const options = Array.from(select.options);
  let searchInput: HTMLInputElement | null = null;
  if (options.length >= SEARCH_THRESHOLD) {
    const searchWrap = document.createElement('div');
    searchWrap.className = 'mica-dd-search';
    searchWrap.appendChild(searchSvg());
    searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.placeholder = isEn ? 'Quick filter...' : 'Tìm nhanh...';
    searchInput.setAttribute('aria-label', isEn ? 'Filter options' : 'Lọc lựa chọn');
    searchInput.setAttribute('role', 'combobox');
    searchInput.setAttribute('aria-expanded', 'true');
    searchInput.setAttribute('aria-controls', listId);
    searchInput.setAttribute('aria-autocomplete', 'list');
    searchInput.autocomplete = 'off';
    searchInput.spellcheck = false;
    searchWrap.appendChild(searchInput);
    menu.appendChild(searchWrap);
  }

  const list = document.createElement('div');
  list.className = 'mica-dd-list';
  list.id = listId;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', labelText);

  const optionButtons: { button: HTMLButtonElement; option: HTMLOptionElement; labelFold: string; groupEl: HTMLDivElement | null }[] = [];
  const groups: HTMLDivElement[] = [];

  const createOptionButton = (option: HTMLOptionElement, groupEl: HTMLDivElement | null) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mica-dd-option';
    btn.id = `${listId}-opt-${option.index}`;
    /* Highlight is exposed via aria-activedescendant on the trigger /
       search combobox; options themselves stay out of the tab order. */
    btn.tabIndex = -1;
    btn.setAttribute('role', 'option');
    btn.disabled = option.disabled;
    const text = document.createElement('span');
    text.textContent = option.textContent?.trim() || option.label || option.value;
    btn.appendChild(text);

    const selected = option.index === select.selectedIndex;
    btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    if (selected) {
      btn.classList.add('is-selected');
      btn.appendChild(checkSvg());
    }

    btn.addEventListener('click', () => {
      if (option.disabled || select.disabled) return;
      const changed = select.selectedIndex !== option.index;
      select.selectedIndex = option.index;
      const labelEl = trigger.querySelector('.mica-dd-label');
      if (labelEl) labelEl.textContent = selectedLabel(select);
      closeActiveMenu(true);
      if (changed) {
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });

    optionButtons.push({
      button: btn,
      option,
      labelFold: foldText(`${text.textContent ?? ''} ${option.value}`),
      groupEl,
    });
    return btn;
  };

  for (const child of Array.from(select.children)) {
    if (child instanceof HTMLOptGroupElement) {
      const groupWrap = document.createElement('div');
      groupWrap.className = 'mica-dd-group';
      if (child.label) {
        groupWrap.setAttribute('role', 'group');
        groupWrap.setAttribute('aria-label', child.label);
        const heading = document.createElement('div');
        heading.className = 'mica-dd-group-label';
        heading.setAttribute('aria-hidden', 'true');
        heading.textContent = child.label;
        groupWrap.appendChild(heading);
      }
      for (const opt of Array.from(child.children)) {
        if (opt instanceof HTMLOptionElement) {
          groupWrap.appendChild(createOptionButton(opt, groupWrap));
        }
      }
      groups.push(groupWrap);
      list.appendChild(groupWrap);
    } else if (child instanceof HTMLOptionElement) {
      list.appendChild(createOptionButton(child, null));
    }
  }

  const emptyEl = document.createElement('div');
  emptyEl.className = 'mica-dd-empty';
  emptyEl.textContent = isEn ? 'No matching options' : 'Không tìm thấy mục phù hợp';
  emptyEl.hidden = true;
  list.appendChild(emptyEl);

  menu.appendChild(list);

  /* Render inside an open modal <dialog> so top-layer backdrop does not trap or cover the menu. */
  const hostDialog = select.closest('dialog[open]');
  (hostDialog ?? document.body).appendChild(menu);

  trigger.setAttribute('aria-expanded', 'true');
  trigger.classList.add('is-open');
  positionMenu(trigger, menu, list);

  const visibleEnabledButtons = () =>
    optionButtons
      .filter((item) => !item.button.hidden && !item.button.disabled)
      .map((item) => item.button);

  let highlightedIndex = -1;
  const setHighlight = (index: number) => {
    const visible = visibleEnabledButtons();
    for (const item of optionButtons) item.button.classList.remove('is-active');
    if (!visible.length) {
      highlightedIndex = -1;
      // Bughunt22: filtering to zero matches left activedescendant
      // pointing at a hidden option — SR announced a phantom choice.
      (searchInput ?? trigger).removeAttribute('aria-activedescendant');
      return;
    }
    const clamped = ((index % visible.length) + visible.length) % visible.length;
    highlightedIndex = clamped;
    const target = visible[clamped];
    target.classList.add('is-active');
    /* Without this the arrow-key highlight was visual-only: screen
       readers never announced which option Enter would pick. */
    (searchInput ?? trigger).setAttribute('aria-activedescendant', target.id);
    target.scrollIntoView({ block: 'nearest' });
  };

  const selectedVisibleIdx = visibleEnabledButtons().findIndex((btn) => btn.classList.contains('is-selected'));
  if (selectedVisibleIdx >= 0) {
    setHighlight(selectedVisibleIdx);
  } else if (visibleEnabledButtons().length > 0) {
    setHighlight(0);
  }

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      const q = foldText(searchInput!.value);
      let visibleCount = 0;
      for (const item of optionButtons) {
        const matched = !q || item.labelFold.includes(q);
        item.button.hidden = !matched;
        if (matched) visibleCount++;
      }
      for (const grp of groups) {
        const hasVisible = optionButtons.some((item) => item.groupEl === grp && !item.button.hidden);
        grp.hidden = !hasVisible;
      }
      emptyEl.hidden = visibleCount > 0;
      setHighlight(0);
    });
    if (window.matchMedia('(pointer: fine)').matches) {
      requestAnimationFrame(() => searchInput?.focus({ preventScroll: true }));
    }
  }

  let typeBuffer = '';
  let typeAt = 0;
  const onMenuKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlight(highlightedIndex + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlight(highlightedIndex - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setHighlight(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setHighlight(visibleEnabledButtons().length - 1);
    } else if (event.key === 'PageDown' || event.key === 'PageUp') {
      event.preventDefault();
      setHighlight(highlightedIndex + (event.key === 'PageDown' ? 10 : -10));
    } else if (event.key === 'Enter' || (event.key === ' ' && !(event.target instanceof HTMLInputElement))) {
      const visible = visibleEnabledButtons();
      const target = visible[highlightedIndex];
      if (target) {
        event.preventDefault();
        target.click();
      }
    } else if (event.key === 'Tab') {
      closeActiveMenu(false);
    } else if (!searchInput && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      /* Native-select typeahead for short lists (no search box). */
      const now = Date.now();
      typeBuffer = now - typeAt > 700 ? event.key : typeBuffer + event.key;
      typeAt = now;
      const needle = foldText(typeBuffer);
      const visible = visibleEnabledButtons();
      const start = typeBuffer.length === 1 ? highlightedIndex + 1 : Math.max(highlightedIndex, 0);
      for (let step = 0; step < visible.length; step++) {
        const idx = (start + step) % visible.length;
        const item = optionButtons.find((entry) => entry.button === visible[idx]);
        if (item && item.labelFold.startsWith(needle)) { setHighlight(idx); break; }
      }
    }
  };
  menu.addEventListener('keydown', onMenuKeyDown);

  const onMouseMove = (event: MouseEvent) => {
    const target = (event.target as Element | null)?.closest('.mica-dd-option');
    if (!(target instanceof HTMLButtonElement) || target.disabled) return;
    const idx = visibleEnabledButtons().indexOf(target);
    if (idx >= 0 && idx !== highlightedIndex) {
      for (const item of optionButtons) item.button.classList.remove('is-active');
      highlightedIndex = idx;
      target.classList.add('is-active');
      // Bughunt22: keep aria-activedescendant in sync with the mouse
      // highlight, or Enter/SR state disagrees with what is shown.
      (searchInput ?? trigger).setAttribute('aria-activedescendant', target.id);
    }
  };
  list.addEventListener('mousemove', onMouseMove);

  activeMenu = {
    select,
    trigger,
    menu,
    onKeyDown: onMenuKeyDown,
    reposition: () => positionMenu(trigger, menu, list),
    cleanup: () => {
      menu.removeEventListener('keydown', onMenuKeyDown);
      list.removeEventListener('mousemove', onMouseMove);
    },
  };
}

function enhanceSelect(select: HTMLSelectElement) {
  if (select.dataset.micaEnhanced === '1') return;
  if (select.multiple || select.size > 1 || select.hasAttribute('data-native-select')) return;
  select.dataset.micaEnhanced = '1';

  const wrapper = document.createElement('div');
  wrapper.className = 'mica-dd';
  if (select.classList.contains('ui-select')) wrapper.classList.add('is-ui-select');

  const parent = select.parentNode;
  if (!parent) return;
  parent.insertBefore(wrapper, select);
  wrapper.appendChild(select);
  select.classList.add('mica-native-select');
  select.tabIndex = -1;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'mica-dd-trigger';
  // Select-only combobox (APG): aria-activedescendant is only honoured
  // on combobox/textbox roles — a plain button silently dropped the
  // arrow-key highlight announcement in screen readers.
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const ariaLabel = select.getAttribute('aria-label');
  const labelText = select.labels?.[0]?.textContent?.replace(/\s+/g, ' ').trim();
  /* aria-label replaces content, so a label-only name hid the current
     value from screen readers; sync() appends the selected option. */
  const baseLabel = ariaLabel || labelText || '';

  const labelEl = document.createElement('span');
  labelEl.className = 'mica-dd-label';
  trigger.append(labelEl, chevronSvg());
  wrapper.appendChild(trigger);

  const sync = () => {
    const label = selectedLabel(select);
    labelEl.textContent = label || (document.documentElement.lang === 'en' ? 'Select an option' : 'Chọn một mục');
    const currentBase = select.getAttribute('aria-label') || labelText || baseLabel;
    if (currentBase) trigger.setAttribute('aria-label', label ? `${currentBase}: ${label}` : currentBase);
    trigger.disabled = select.disabled;
    wrapper.classList.toggle('is-disabled', select.disabled);
    // Bughunt22: the native select is 1px/opacity-0, so required /
    // invalid / hint state living only on it never reaches the SR user
    // focused on the trigger. Mirror it (and keep mirroring on change).
    if (select.required) trigger.setAttribute('aria-required', 'true');
    else trigger.removeAttribute('aria-required');
    const invalid = select.getAttribute('aria-invalid');
    if (invalid) trigger.setAttribute('aria-invalid', invalid);
    else trigger.removeAttribute('aria-invalid');
    const describedBy = select.getAttribute('aria-describedby');
    if (describedBy) trigger.setAttribute('aria-describedby', describedBy);
    else trigger.removeAttribute('aria-describedby');
  };
  sync();

  trigger.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    openMenuFor(select, trigger);
  });

  trigger.addEventListener('keydown', (event) => {
    /* Focus stays on the trigger for short lists, so menu keys arrive
       here, not on the menu element: route them to the open menu
       instead of toggling it closed (arrow navigation was dead). */
    if (activeMenu && activeMenu.select === select) {
      activeMenu.onKeyDown(event);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openMenuFor(select, trigger);
    }
  });

  /* Forward label-for or native focus onto the visible trigger button. */
  select.addEventListener('focus', () => {
    trigger.focus({ preventScroll: true });
  });
  /* Round9: tapping the visible <label> text only focused the trigger
     (synthetic click lands on the 1px native select); the menu never
     opened, so the first tap looked dead. Open it like a trigger tap.
     Guard: a click whose target is the trigger bubbles through the
     label too — trigger handler already toggled, do not re-open. */
  select.addEventListener('click', (event) => {
    event.preventDefault();
    if (select.disabled) return;
    if (activeMenu && activeMenu.select === select) { closeActiveMenu(true); return; }
    trigger.focus({ preventScroll: true });
    openMenuFor(select, trigger);
  });

  select.addEventListener('change', sync);
  select.form?.addEventListener('reset', () => requestAnimationFrame(sync));

  const observer = new MutationObserver(() => sync());
  observer.observe(select, {
    attributes: true,
    attributeFilter: ['disabled', 'required', 'aria-invalid', 'aria-describedby', 'aria-label'],
    childList: true,
    subtree: true,
  });
}

export function initCustomSelects(root: ParentNode = document) {
  root.querySelectorAll<HTMLSelectElement>('select').forEach(enhanceSelect);
}

if (typeof document !== 'undefined') {
  const startObserver = () => {
    initCustomSelects();
    const domObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node instanceof HTMLSelectElement) enhanceSelect(node);
          else if (node instanceof Element && node.querySelector('select')) initCustomSelects(node);
        }
      }
    });
    if (document.body) domObserver.observe(document.body, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserver, { once: true });
  } else {
    startObserver();
  }
}
