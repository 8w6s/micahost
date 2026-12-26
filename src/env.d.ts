declare namespace App {
  interface Locals {
    account?: import('../server/accounts').Account;
  }
}


declare module '@novnc/novnc' {
  export default class RFB {
    constructor(target: HTMLElement, url: string, options?: { credentials?: { password?: string } });
    scaleViewport: boolean;
    resizeSession: boolean;
    addEventListener(type: 'connect', listener: (event: Event) => void): void;
    addEventListener(type: 'disconnect', listener: (event: CustomEvent<{ clean?: boolean }>) => void): void;
  }
}

interface Window {
  micaNotify?: (opts: { tone?: string; title?: string; message?: string; time?: string; actionLabel?: string; actionHref?: string; duration?: number; persistent?: boolean }) => (() => void) | void;
}
