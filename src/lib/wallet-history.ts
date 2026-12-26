// Ux8: wallet history truth. Rows are written by many subsystems
// with type payment/refund, so the reference_type decides what the
// money actually was — play hours and world-keeping fees are not
// "invoice payment". Notes are stored in Vietnamese; known note
// shapes are re-rendered from locale templates for English readers.
// Admin free-text notes stay as written.
export type WalletTxKind =
  | 'topup' | 'payment' | 'refund' | 'adjust'
  | 'play' | 'disk' | 'session' | 'recipe' | 'card';

export function walletTxKind(tx: { type: string; reference_type?: string | null }): WalletTxKind {
  switch (tx.reference_type) {
    case 'sleep_usage': return 'play';
    case 'sleep_disk': return 'disk';
    case 'sleep_conversion': return 'refund';
    case 'rental_session': return 'session';
    case 'egg_recipe': return 'recipe';
    case 'card_topup': return 'card';
    case 'admin': return 'adjust';
    default:
      return tx.type === 'topup' ? 'topup'
        : tx.type === 'refund' ? 'refund'
        : tx.type === 'admin_adjust' ? 'adjust'
        : 'payment';
  }
}

export interface WalletNoteTemplates {
  paidInvoice: string;
  topupInvoice: string;
  topupPlain: string;
  topupBonus: string;
  cardTopup: string;
  play: string;
  disk: string;
  sessionShare: string;
  sessionRefund: string;
  bundleRefund: string;
  conversionRefund: string;
  invoiceRefund: string;
  recipe: string;
  recipeRefund: string;
}

const fill = (template: string, values: Record<string, string>) =>
  template.replace(/\{(\w+)\}/g, (m, key) => values[key] ?? m);

export function localizeWalletNote(
  note: string | null | undefined,
  lang: string,
  t: WalletNoteTemplates,
): string {
  const text = note ?? '';
  if (!text) return '—';
  if (lang !== 'en') return text;
  let m: RegExpMatchArray | null;
  if ((m = text.match(/^Thanh toán hóa đơn (.+) bằng [Vv]í$/))) return fill(t.paidInvoice, { number: m[1] });
  if ((m = text.match(/^Nạp ví qua hóa đơn (.+)$/))) return fill(t.topupInvoice, { number: m[1] });
  if (/^Nạp tiền vào [Vv]í Micahost$/.test(text)) return t.topupPlain;
  if ((m = text.match(/^Tặng thêm ([\d.]+)% nạp ví VietQR từ (.+?) \(hóa đơn (.+)\)$/))) {
    return fill(t.topupBonus, { percent: m[1], min: m[2], number: m[3] });
  }
  if ((m = text.match(/^Tặng thêm nạp ví VietQR cho phần chuyển thừa hóa đơn (.+)$/))) {
    return fill(t.topupBonus, { percent: '', min: '', number: m[1] }).replace(/\s{2,}/g, ' ');
  }
  if ((m = text.match(/^Nạp thẻ cào (.+?) ([\d.]+ ₫) \(ghi nhận ([\d.]+)%\)$/))) {
    return fill(t.cardTopup, { label: m[1], face: m[2], percent: m[3] });
  }
  if ((m = text.match(/^Giờ chơi (.+)$/))) return fill(t.play, { rest: m[1] });
  if ((m = text.match(/^Phí (?:đĩa khi ngủ|giữ world) (.+)$/))) return fill(t.disk, { rest: m[1] });
  if ((m = text.match(/^Buổi chơi chia tiền (.+)$/))) return fill(t.sessionShare, { rest: m[1] });
  if ((m = text.match(/^Hoàn (?:phần chia buổi chơi|khoản gia hạn buổi|ví khoản gia hạn QR buổi) (.+)$/))) {
    const rest = m[1]
      .replace('(host đã huỷ buổi)', '(host cancelled the session)')
      .replace('(hết hạn chờ gom tiền)', '(funding window expired)')
      .replace('(server không cấp phát được)', '(server could not be provisioned)')
      .replace('(buổi đã đóng/quá hạn đánh thức)', '(session closed or wake window passed)')
      .replace('(buổi không gia hạn được lúc này)', '(session could not be extended)');
    return fill(t.sessionRefund, { rest });
  }
  if ((m = text.match(/^Hoàn (\d+) buổi chưa dùng (.+)$/))) {
    return fill(t.bundleRefund, { count: m[1], rest: m[2] });
  }
  if ((m = text.match(/^Hoàn phần phí tháng còn lại khi chuyển (.+)$/))) {
    return fill(t.conversionRefund, { rest: m[1] });
  }
  if ((m = text.match(/^Hoàn tiền hóa đơn (.+)$/))) return fill(t.invoiceRefund, { rest: m[1] });
  if ((m = text.match(/^Hoàn tiền công thức: (.+)$/))) return fill(t.recipeRefund, { rest: m[1] });
  if ((m = text.match(/^Dùng công thức (.+)$/))) return fill(t.recipe, { rest: m[1] });
  return text;
}
