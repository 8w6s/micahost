import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/* Security round9 — accessibility / mobile UX real-bug guards.
   Static assertions in the style of a11y.test.ts: these regressions
   are invisible in screenshots (bfcache state, live-region cadence,
   keyboard-resize handling, forced-colors). */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('round9 bfcache dead-submit', () => {
  test('auth submit lock restores on pageshow and re-locks', () => {
    const auth = read('../components/AuthForm.astro');
    expect(auth).toContain("window.addEventListener('pageshow'");
    expect(auth).toContain('delete form.dataset.submitting');
    expect(auth).toContain("form.dataset.submitting === 'true'");
    // once-only handler spent the lock on the bfcache snapshot
    expect(auth).not.toContain('}, { once: true });\n  });\n  /* Round9');
  });

  test('revealed password re-hides on bfcache restore', () => {
    const pw = read('../components/ui/PasswordInput.astro');
    expect(pw).toContain("window.addEventListener('pageshow'");
    expect(pw).toContain('[data-password-toggle][aria-pressed="true"]');
  });

  test('admin OTP gate has paste-strip, submit lock, error association', () => {
    const gate = read('../pages/admin-otp/index.astro');
    expect(gate).toContain("replace(/\\D/g, '').slice(0, 6)");
    expect(gate).toContain('aria-describedby={errorText ? "admin-otp-error admin-otp-hint" : "admin-otp-hint"}');
    expect(gate).toContain("window.addEventListener('pageshow'");
  });
});

describe('round9 live-region cadence', () => {
  test('guest QR per-second countdown is not a live region', () => {
    const guest = read('../pages/sessions/guest/[token]/index.astro');
    expect(guest).not.toContain('data-guest-qr-state role="status"');
    expect(guest).toContain('data-guest-qr-announce role="status"');
    expect(guest).toContain('data-collect-countdown={String(view.collect_deadline_at)} aria-hidden="true"');
  });

  test('session countdowns hidden from AT, progressbar labelled', () => {
    const sr = read('../components/SessionRental.astro');
    expect(sr).toContain('aria-labelledby="sr-progress-label"');
    expect(sr.match(/data-sr-countdown[^>]*aria-hidden="true"/g)?.length).toBe(2);
  });

  test('live clocks are decorative for AT', () => {
    expect(read('../components/Workspace.astro')).toContain('data-live-clock aria-hidden="true"');
    expect(read('../components/PanelWorkspaceFrame.astro')).toContain('aria-hidden="true"');
  });
});

describe('round9 custom select mobile', () => {
  const select = read('./custom-select.ts');
  test('resize/scroll reposition instead of closing (software keyboard)', () => {
    expect(select).toContain('queueReposition');
    expect(select).toContain('visualViewport?.addEventListener');
    expect(select).not.toContain("window.addEventListener('resize', () => closeActiveMenu(false)");
  });
  test('label tap toggles, option click rechecks disabled', () => {
    expect(select).toContain("label?.control === activeMenu.select");
    expect(select).toContain('if (option.disabled || select.disabled) return;');
  });
});

describe('round9 global css', () => {
  const css = read('../styles/global.css');
  test('coarse-pointer 16px floor stops iOS focus zoom, OTP exempt', () => {
    expect(css).toContain('@media (pointer: coarse)');
    expect(css).toContain('font-size: max(16px, 1em) !important');
    expect(css).toContain('input:not(.auth-otp-input)');
  });
  test('forced-colors keeps a visible focus indicator', () => {
    expect(css).toContain('@media (forced-colors: active)');
    expect(css).toContain('outline: 2px solid Highlight !important');
  });
  test('bottom bars do not cover focused/anchored targets', () => {
    expect(css).toContain('scroll-padding-bottom: 104px');
  });
});

describe('round9 copy fallback', () => {
  test('copyText falls back to execCommand without clipboard API', () => {
    const ui = read('./ui-client.ts');
    expect(ui).toContain("document.execCommand('copy')");
  });
  test('payment/address copies use the shared fallback', () => {
    const ws = read('../components/Workspace.astro');
    expect(ws).toContain("import { copyText } from '../lib/ui-client'");
    expect(ws).not.toContain('navigator.clipboard?.writeText');
    const panel = read('../components/PanelWorkspaceFrame.astro');
    expect(panel).not.toContain('navigator.clipboard?.writeText');
  });
});

describe('round9 names and targets', () => {
  test('every thead header cell carries scope=col', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (entry.endsWith('.astro')) {
          const text = readFileSync(path, 'utf8');
          for (const head of text.matchAll(/<thead>[\s\S]*?<\/thead>/g)) {
            for (const th of head[0].matchAll(/<th(?=[\s>])[^>]*>/g)) {
              if (!th[0].includes('scope=')) offenders.push(`${path}: ${th[0]}`);
            }
          }
        }
      }
    };
    walk(new URL('..', import.meta.url).pathname);
    expect(offenders).toEqual([]);
  });

  test('custom sliders announce units, progressbars have names', () => {
    const cw = read('../components/CustomerWorkspace.astro');
    expect(cw).toContain('aria-valuetext={`${customCfg.cpuMin} vCPU`}');
    expect(cw).toContain("setAttribute('aria-valuetext', `${cpu} vCPU`)");
    const guest = read('../pages/sessions/guest/[token]/index.astro');
    expect(guest).toMatch(/role="progressbar" aria-label=/);
  });

  test('toast close is a 44px target, file editor textarea named', () => {
    expect(read('../components/ui/Notification.astro')).toContain('width: 44px;\n    height: 44px;\n    margin: -9px');
    expect(read('../components/GameServerPanel.astro')).toContain('data-file-content aria-label=');
  });
});
