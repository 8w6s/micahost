export async function copyText(value: string): Promise<boolean> {
  if (!value) return false;

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
    throw new Error('clipboard unavailable');
  } catch {
    /* Round9: navigator.clipboard is undefined in non-secure contexts
       and some in-app webviews (banking/Discord browsers) — payment
       amount/account/memo copy buttons were simply dead there.
       execCommand fallback works in those contexts; it needs a
       temporary selectable field inside the user gesture. */
    try {
      const field = document.createElement('textarea');
      field.value = value;
      field.setAttribute('readonly', '');
      field.style.position = 'fixed';
      field.style.opacity = '0';
      document.body.appendChild(field);
      field.select();
      field.setSelectionRange(0, value.length);
      const ok = document.execCommand('copy');
      field.remove();
      return ok;
    } catch {
      return false;
    }
  }
}


let uiInteractionsBound = false;

export function bindUiInteractions() {
  if (typeof document === 'undefined' || uiInteractionsBound) return;
  uiInteractionsBound = true;

  const showToast = (text: string, tone: 'success' | 'danger' = 'success') => {
    window.micaNotify?.({ tone, message: text, duration: 2400 });
  };

  const selectTab = (tab: HTMLButtonElement, focus = false) => {
    const tabset = tab.closest<HTMLElement>('[data-ui-tabset]');
    const group = tabset?.querySelector<HTMLElement>('[data-ui-tabs]');
    const tabs = Array.from(group?.querySelectorAll<HTMLButtonElement>('[data-ui-tab]') ?? []);
    if (!tabset || !tabs.includes(tab)) return;

    tabs.forEach((item) => {
      const selected = item === tab;
      item.setAttribute('aria-selected', String(selected));
      item.tabIndex = selected ? 0 : -1;
    });

    tabset.querySelectorAll<HTMLElement>('[data-ui-tab-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.uiTabPanel !== tab.dataset.uiTab;
    });
    if (focus) tab.focus();
  };

  document.querySelectorAll<HTMLElement>('[data-ui-tabset]').forEach((tabset) => {
    const selected = tabset.querySelector<HTMLButtonElement>('[data-ui-tab][aria-selected="true"]')
      ?? tabset.querySelector<HTMLButtonElement>('[data-ui-tab]');
    if (selected) selectTab(selected);
  });

  document.addEventListener('click', async (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const openButton = target.closest<HTMLElement>('[data-ui-open-dialog]');
    if (openButton?.dataset.uiOpenDialog) {
      const dialog = document.getElementById(openButton.dataset.uiOpenDialog) as HTMLDialogElement | null;
      if (dialog && !dialog.open) dialog.showModal();
    }

    const closeButton = target.closest<HTMLElement>('[data-ui-dialog-close]');
    if (closeButton) closeButton.closest('dialog')?.close();

    const copyButton = target.closest<HTMLElement>('[data-ui-copy]');
    if (copyButton?.dataset.uiCopy) {
      const isEn = document.documentElement.lang === 'en';
      const copied = await copyText(copyButton.dataset.uiCopy);
      showToast(copied
        ? (isEn ? 'Copied.' : 'Đã sao chép.')
        : (isEn ? 'Unable to copy this value.' : 'Không thể sao chép nội dung này.'), copied ? 'success' : 'danger');
    }

    const toastButton = target.closest<HTMLElement>('[data-ui-toast]');
    if (toastButton?.dataset.uiToast) showToast(toastButton.dataset.uiToast);

    const tab = target.closest<HTMLButtonElement>('[data-ui-tab]');
    if (tab) selectTab(tab);
  });

  document.addEventListener('keydown', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || !target.matches('[data-ui-tab]')) return;
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;

    const group = target.closest<HTMLElement>('[data-ui-tabs]');
    const tabs = Array.from(group?.querySelectorAll<HTMLButtonElement>('[data-ui-tab]:not(:disabled)') ?? []);
    const index = tabs.indexOf(target);
    if (index < 0 || tabs.length === 0) return;

    event.preventDefault();
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? tabs.length - 1
        : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    selectTab(tabs[nextIndex], true);
  });

  document.querySelectorAll<HTMLDialogElement>('.mica-ui-dialog').forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
  });
}

let terminalDemosBound = false;

export function bindTerminalDemos() {
  if (typeof document === 'undefined' || terminalDemosBound) return;
  terminalDemosBound = true;

  document.querySelectorAll<HTMLFormElement>('[data-terminal-form]').forEach((form) => {
    const input = form.querySelector<HTMLInputElement>('[data-terminal-input]');
    const output = form.closest<HTMLElement>('[data-terminal-demo]')?.querySelector<HTMLElement>('[data-terminal-output]');
    if (!input || !output) return;

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const command = input.value.trim().toLowerCase();
      if (!command) return;
      const isEn = document.documentElement.lang === 'en';
      const replies: Record<string, string> = {
        help: isEn ? 'Sample commands: help, status, clear' : 'Lệnh minh họa: help, status, clear',
        status: 'VPS demo: running · 4 vCPU · 8 GB RAM',
      };
      output.textContent = command === 'clear'
        ? ''
        : `$ ${command}\n${replies[command] ?? (isEn ? 'This command does not run in preview mode.' : 'Lệnh này không chạy trong bản demo.')}`;
      input.value = '';
      output.scrollTop = output.scrollHeight;
    });
  });
}
