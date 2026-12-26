// Ux8: wallet history truth. Rows are written by many subsystems
// with type payment/refund, so the reference_type decides what the
// money actually was — play hours and world-keeping fees are not
// "invoice payment". Notes are stored in Vietnamese; known note
// shapes are re-rendered from locale templates for English readers.
// Admin free-text notes stay as written.
export type WalletTxKind =
  | 'topup' | 'payment' | 'refund' | 'adjust'
  | 'play' | 'disk' | 'session' | 'recipe' | 'card';

export function walletTxKind(tx: { type: string; reference_type?: string | null; note?: string | null }): WalletTxKind {
  switch (tx.reference_type) {
    case 'sleep_usage': return 'play';
    case 'sleep_disk': return 'disk';
    case 'sleep_conversion': return 'refund';
    case 'rental_session': return 'session';
    // Bughunt31: bundle buy/refund rows fell through to invoice
    // payment/refund — they are sessions.
    case 'session_bundle': return 'session';
    case 'egg_recipe': return 'recipe';
    case 'card_topup': return 'card';
    case 'admin': return 'adjust';
    default:
      // Bughunt31: creditWalletAmount writes type=topup for money
      // returned to the wallet (quota full, held game, overpayment,
      // deposit) — the customer never topped up, so label it refund.
      if (tx.type === 'topup' && /^Cộng ví /.test(tx.note ?? '')) return 'refund';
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
  // Bughunt31: real session/bundle/credit note shapes.
  sessionPay?: string;
  sessionExtend?: string;
  bundleBuy?: string;
  walletCredit?: string;
  upgradeDiffRefund?: string;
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
  if ((m = text.match(/^Trả phần chia buổi chơi (\S+)(?: \((.+)\))?(?: qua VietQR)?$/))) {
    const rest = m[2] ? `${m[1]} (${m[2]})` : m[1];
    return fill(t.sessionPay ?? t.sessionShare, { rest });
  }
  if ((m = text.match(/^Host trả nốt phần còn thiếu buổi chơi (\S+)$/))) {
    return fill(t.sessionPay ?? t.sessionShare, { rest: m[1] });
  }
  if ((m = text.match(/^Gia hạn buổi chơi (\S+) thêm (\d+)h$/))) {
    return fill(t.sessionExtend ?? t.sessionShare, { rest: `${m[1]} +${m[2]}h` });
  }
  if ((m = text.match(/^Mua gói (\d+) buổi (.+) (\d+)h\/buổi$/))) {
    return fill(t.bundleBuy ?? t.sessionShare, { rest: `${m[1]} sessions · ${m[2]} · ${m[3]}h/session` });
  }
  if ((m = text.match(/^Hoàn phần chênh giá gia hạn đã trả theo gói nâng cấp \(hóa đơn (.+)\)$/))) {
    return fill(t.upgradeDiffRefund ?? t.invoiceRefund, { rest: `(invoice ${m[1]})` });
  }
  if (text.startsWith('Cộng ví ')) {
    // Returned-money credits: keep the invoice number and a mapped
    // reason; the stored VI sentence must not leak into EN history.
    const invoice = text.match(/hóa đơn (?:nâng cấp )?([A-Za-z0-9-]+)/)?.[1];
    const reasons: Array<[string, string]> = [
      ['quota gói tháng đã đầy', 'monthly quota was full; waitlisted'],
      ['không gia hạn theo tháng', 'session services renew on the sessions page'],
      ['không có phí tháng', 'pay-by-play has no monthly fee'],
      ['chờ xác nhận quyền bán', 'game not yet cleared for commercial hosting'],
      ['hết hạn/tạm ngưng trước khi thanh toán', 'service expired or suspended before payment'],
      ['không còn mở bán tại khu vực', 'target plan no longer sold in this region'],
      ['tiền đặt cọc trả theo giờ chơi', 'pay-by-play deposit, drawn down by play hours'],
      ['phần chuyển thừa', 'overpayment excess'],
      ['không còn chờ thanh toán', 'invoice no longer awaiting payment'],
      ['đã thanh toán trước đó', 'invoice already paid'],
      ['(đã hủy)', 'invoice cancelled'],
      ['duyệt thủ công', 'manual approval'],
    ];
    const reason = reasons.find(([vi]) => text.includes(vi))?.[1];
    const rest = [invoice ? `(invoice ${invoice})` : '', reason ? `— ${reason}` : '']
      .filter(Boolean).join(' ');
    return fill(t.walletCredit ?? t.invoiceRefund, { rest });
  }
  return text;
}
