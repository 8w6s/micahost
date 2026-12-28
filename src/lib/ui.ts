export type UiTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export type IconName =
  | 'arrow-right'
  | 'arrow-left'
  | 'close'
  | 'plus'
  | 'menu'
  | 'box'
  | 'server'
  | 'console'
  | 'keyboard'
  | 'share'
  | 'dashboard'
  | 'order'
  | 'invoice'
  | 'shop'
  | 'support'
  | 'catalog'
  | 'settings'
  | 'infrastructure'
  | 'hardware'
  | 'network'
  | 'snapshot'
  | 'backup'
  | 'activity'
  | 'play'
  | 'refresh'
  | 'pause'
  | 'terminate'
  | 'info'
  | 'check'
  | 'chart'
  | 'user'
  | 'folder'
  | 'calendar'
  | 'copy'
  | 'key'
  | 'database'
  | 'code'
  | 'image'
  | 'file'
  | 'text'
  | 'archive-file'
  | 'upload'
  | 'search'
  | 'download'
  | 'shield'
  | 'lock'
  | 'unlock'
  | 'cpu'
  | 'ram'
  | 'disk'
  | 'globe'
  | 'location'
  | 'wallet'
  | 'qr'
  | 'bank'
  | 'bell'
  | 'mail'
  | 'edit'
  | 'trash'
  | 'filter'
  | 'eye'
  | 'eye-off'
  | 'external'
  | 'gamepad'
  | 'rocket'
  | 'bot'
  | 'warning'
  | 'error'
  | 'crypto'
  | 'paypal'
  | 'card'
  | 'print'
  | 'docker'
  | 'cloud'
  | 'bolt'
  | 'clock'
  | 'sliders'
  | 'layers'
  | 'power'
  | 'restart'
  | 'check-double'
  | 'coupon'
  | 'wallet-plus'
  | 'trend-up'
  | 'shield-check'
  | 'terminal'
  | 'os-linux'
  | 'renew'
  | 'coins'
  | 'upgrade'
  | 'refund'
  | 'export'
  | 'pulse'
  | 'compare'
  | 'devices'
  | 'ban'
  | 'user-ban'
  | 'users'
  | 'user-cog'
  | 'cloud-sync'
  | 'analytics'
  | 'automation'
  | 'audit'
  | 'logout'
  | 'plugin'
  | 'mod'
  | 'modpack'
  | 'players-online'
  | 'tps'
  | 'world'
  | 'sftp'
  | 'stop'
  | 'kill'
  | 'ticket'
  | 'antiddos'
  | 'schedule'
  | 'startup'
  | 'console-command'
  | 'restore'
  | 'cron'
  | 'archive'
  | 'gauge'
  | 'map'
  | 'message'
  | 'history'
  | 'signal'
  | 'moon'
  | 'link'
  | 'chevron-down'
  | 'chevron-right'
  | 'more-vertical'
  | 'sidebar'
  | 'sort'
  | 'check-circle'
  | 'x-circle'
  | 'domain'
  | 'pin'
  | 'list'
  | 'tag';

export function cx(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(' ');
}

export function formatVnd(amount: number, lang: 'vi' | 'en' = 'vi') {
  if (!Number.isFinite(amount)) return '—';
  return new Intl.NumberFormat(lang === 'en' ? 'en-GB' : 'vi-VN', { maximumFractionDigits: 0 }).format(amount) + ' ₫';
}

export function formatCustomerId(id: number): string {
  return `#MC${String(Math.max(0, Math.trunc(id))).padStart(6, '0')}`;
}

export function formatBytes(value?: number, locale = 'vi-VN') {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const unit = value === 0 ? 0 : Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const amount = value / 1024 ** unit;
  return new Intl.NumberFormat(locale, { maximumFractionDigits: unit === 0 ? 0 : 1 }).format(amount) + ' ' + units[unit];
}

export function clampPercent(value: number, max = 100) {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return 0;
  return Math.min(100, Math.max(0, (value / max) * 100));
}

export function formatPercent(value: number, max = 100, lang: 'vi' | 'en' = 'vi') {
  return new Intl.NumberFormat(lang === 'en' ? 'en-GB' : 'vi-VN', { maximumFractionDigits: 1 }).format(clampPercent(value, max)) + '%';
}
