import type { Lang, Messages } from './i18n';

type EventType = 'created' | 'status' | 'renewal' | 'renewal_invoice';
type PanelMessages = Messages['panel']['vps'];

export function formatLocalizedServiceEventNote(note: string, eventType: string, lang: Lang, messages: PanelMessages, awaitingInfrastructure = false) {
  const provisioned = note.match(/^Đã cấp phát (.+?)(?: và (liên kết Pterodactyl|tạo tài khoản DirectAdmin))?$/);
  if (provisioned && awaitingInfrastructure && !provisioned[2]) {
    return messages.actEventWaitingForVm.replace('{service}', provisioned[1].trim());
  }
  if (lang !== 'en') return note;

  const invoiceCreated = note.match(/^Đã tạo hóa đơn gia hạn (?:(\d+) tháng(?: \(([^)]+)\))?|(.+))$/);
  if (invoiceCreated) {
    const months = invoiceCreated[1];
    const number = invoiceCreated[2] ?? (months ? '' : invoiceCreated[3]);
    return messages.actEventInvoiceCreated
      .replace('{number}', number ? ` (${number})` : '')
      .replace('{term}', months ? ` for ${months} month${months === '1' ? '' : 's'}` : '');
  }

  const invoiceUpdate = note.match(/^Đã (mở lại|hủy) hóa đơn gia hạn (.+)$/);
  if (invoiceUpdate) {
    const label = invoiceUpdate[1] === 'mở lại' ? messages.actEventInvoiceReopened : messages.actEventInvoiceCancelled;
    return label.replace('{number}', invoiceUpdate[2]);
  }

  const renewed = note.match(/^Đã gia hạn (\d+) tháng$/);
  if (renewed) return messages.actEventRenewed.replace('{months}', renewed[1]);

  const savedOs = note.match(/^Đã lưu OS ưu tiên ([^·]+)(?: ·(.*))?$/);
  if (savedOs) {
    const suffix = savedOs[2]?.trim() ?? '';
    const vmKey = suffix.match(/đã cập nhật SSH key Cloud-Init trên Proxmox VM (\d+)/i);
    if (vmKey) return messages.actEventOsSavedSshVm.replace('{os}', savedOs[1].trim()).replace('{vmid}', vmKey[1]);
    if (suffix.includes('đã lưu SSH key vào hồ sơ máy chủ')) return messages.actEventOsSavedSshProfile.replace('{os}', savedOs[1].trim());
    return messages.actEventOsSaved.replace('{os}', savedOs[1].trim());
  }

  if (note.startsWith('Đã thanh toán tức thì bằng Số dư Ví')) return messages.actEventWalletPaid;

  if (provisioned) {
    const service = provisioned[1].trim();
    if (provisioned[2] === 'liên kết Pterodactyl') return messages.actEventProvisionedPterodactyl.replace('{service}', service);
    if (provisioned[2] === 'tạo tài khoản DirectAdmin') return messages.actEventProvisionedDirectAdmin.replace('{service}', service);
    return messages.actEventProvisioned.replace('{service}', service);
  }

  const fallback: Record<EventType, string> = {
    created: messages.actEventCreated,
    status: messages.actEventStatus,
    renewal: messages.actEventRenewal,
    renewal_invoice: messages.actEventRenewalInvoice,
  };
  return fallback[eventType as EventType] ?? messages.actEventStatus;
}
