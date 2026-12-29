import { database, hasStaffPermission } from './accounts';
import { sendShopEmail } from './notifications';

/** STAFF_PERMISSION_DEFS bit 4 = tickets. */
const TICKETS_PERMISSION_BIT = 4;

/**
 * Hunt65: this used to mail every role='admin' account — including
 * banned admins (sessions revoked, cannot sign in) and staff whose
 * role has no tickets permission. The body carries the customer's
 * email + ticket subject, so that bypassed the staff permission
 * model and leaked customer PII to mailboxes Micahost cannot revoke.
 * Only unbanned full admins and staff holding the tickets bit are
 * support recipients now (same gate as the admin support section).
 */
export function supportEmailRecipients(): string[] {
  const rows = database().query<{ id: number; email: string }, []>(
    `SELECT id, email FROM accounts
     WHERE role = 'admin' AND COALESCE(banned_at, 0) <= 0
     ORDER BY id`,
  ).all();
  return rows
    .filter((row) => hasStaffPermission(row.id, TICKETS_PERMISSION_BIT))
    .map((row) => row.email);
}

/**
 * Hunt69: a security report's subject is its summary ("[Bảo mật] IDOR
 * ..."). Ticket notification mail used to quote the full subject into
 * every ticket-permission staff mailbox and back to the reporter on
 * reply/status mail — copies Micahost cannot revoke, forwardable and
 * readable if a mailbox is compromised, before any fix exists. The
 * body was never emailed; now the subject of a security-tagged ticket
 * is not either. Detection follows the published reporting format
 * (FAQ q27: subject starts [Bảo mật]/[Security]) plus the obvious
 * variants a reporter actually types; a false positive only makes
 * one notification generic.
 */
const flatSubject = (subject: string) => subject
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/đ/g, 'd').replace(/Đ/g, 'D')
  .toLowerCase();

/** Ux36: accessibility barrier reports follow the published format
 * (FAQ q28: subject starts [Trợ năng]/[Accessibility]). Detection only
 * drives form/thread guidance, so a false positive just shows the
 * barrier-report checklist. */
export function isAccessibilityTicketSubject(subject: string): boolean {
  const flat = flatSubject(subject);
  return /^\s*[[({\u3010]?\s*(tro nang|accessibility|wcag)\b/.test(flat)
    || /[[({\u3010]\s*(tro nang|accessibility|wcag)\s*[\])}\u3011]/.test(flat);
}

/** Ux38: data/subprocessor/DPA questions follow the published format
 * (FAQ q29: subject starts [Dữ liệu]/[Data]). Detection only drives
 * form/thread guidance, like accessibility. The generic words need
 * the bracket tag — a bare "Dữ liệu server bị mất" is a data-loss
 * report, not a subprocessor question; only the specific terms
 * (subprocessor/DPA) match bare. */
export function isDataTicketSubject(subject: string): boolean {
  const flat = flatSubject(subject);
  return /^\s*(subprocessor|dpa)\b/.test(flat)
    || /[[({\u3010]\s*(du lieu|data|subprocessor|dpa)\s*[\])}\u3011]/.test(flat);
}

/** Ux39: performance/lag reports follow the published format (FAQ
 * q30: subject starts [Hiệu năng]/[Performance]). Detection only
 * drives form/thread guidance, like data. The generic word "lag"
 * needs the bracket tag — a bare "Server bị lag" is still a normal
 * support subject and must not hijack the form; only the published
 * tag words match bare at the start. */
export function isPerformanceTicketSubject(subject: string): boolean {
  const flat = flatSubject(subject);
  return /^\s*(hieu nang|performance)\b/.test(flat)
    || /[[({\u3010]\s*(hieu nang|performance|lag)\s*[\])}\u3011]/.test(flat);
}

/** Ux40: clone/snapshot-import/template questions follow the
 * published format (FAQ q31: subject starts [Nhân bản]/[Clone]).
 * Detection only drives form/thread guidance, like performance. The
 * generic word "template" needs the bracket tag — a bare "Template
 * server bị lỗi" is a recipe/template bug report, not necessarily a
 * clone question; only the published tag words match bare at the
 * start, and a mid-subject "muốn clone server" does not hijack. */
export function isCloneTicketSubject(subject: string): boolean {
  const flat = flatSubject(subject);
  return /^\s*(nhan ban|clone)\b/.test(flat)
    || /[[({\u3010]\s*(nhan ban|clone|template)\s*[\])}\u3011]/.test(flat);
}

/** Ux41: custom-domain/DNS/HTTPS questions follow the published
 * format (FAQ q32: subject starts [Tên miền]/[Domain]). Detection
 * only drives form/thread guidance, like clone. The generic words
 * need the bracket tag — a bare "Tên miền của tôi hết hạn" is a
 * registrar/expiry report, not necessarily a Micahost domain-setup
 * question; only the specific terms (tên miền riêng/custom domain/
 * ssl/https) match bare at the start. */
export function isDomainTicketSubject(subject: string): boolean {
  const flat = flatSubject(subject);
  return /^\s*(ten mien rieng|custom domain|ssl|https)\b/.test(flat)
    || /[[({\u3010]\s*(ten mien|domain|dns|ssl|https)\s*[\])}\u3011]/.test(flat);
}

/** Ux42: payment-dispute/chargeback tickets follow the published
 * format (FAQ q33 / refund section 4: subject starts [Tranh chấp]/
 * [Dispute], Billing department). Detection only drives form/thread
 * guidance, like domain. The generic words need the bracket tag — a
 * bare "Tranh chấp với người chơi khác" is a gameplay argument, not
 * a payment dispute; only the specific terms (tranh chấp thanh
 * toán/payment dispute/chargeback) match bare at the start. */
export function isDisputeTicketSubject(subject: string): boolean {
  const flat = flatSubject(subject);
  return /^\s*(tranh chap thanh toan|payment dispute|chargeback)\b/.test(flat)
    || /[[({\u3010]\s*(tranh chap|dispute|chargeback)\s*[\])}\u3011]/.test(flat);
}

/** Ux43: age/parent tickets follow the published format (FAQ q34 /
 * contact / terms s1 / privacy s1: subject starts [Tuổi]/[Age],
 * Billing department). Detection only drives form/thread guidance,
 * like dispute. The generic word needs the bracket tag — a bare
 * "Tuổi của server…" or "server age" is about a server's age, not a
 * child's account, and must not hijack the form; only the specific
 * parent/minimum-age terms match bare at the start. */
export function isAgeTicketSubject(subject: string): boolean {
  const flat = flatSubject(subject);
  return /^\s*(phu huynh|parent or guardian|parental consent|dong y cua phu huynh|do tuoi toi thieu|minimum age)\b/.test(flat)
    || /[[({\u3010]\s*(tuoi|age)\s*[\])}\u3011]/.test(flat);
}

/** Hunt77: copyright reports follow the published format (FAQ q35 /
 * contact / terms s3: subject starts [Bản quyền]/[Copyright],
 * Other department). Detection only drives form/thread guidance,
 * like age. The generic words need the bracket tag or the start of
 * the subject — a mid-subject "plugin vi phạm bản quyền" appeal or
 * a gameplay argument about copyright must not hijack the form;
 * only the published tag words and DMCA match bare at the start. */
export function isCopyrightTicketSubject(subject: string): boolean {
  const flat = flatSubject(subject);
  return /^\s*[[({\u3010]?\s*(ban quyen|copyright|dmca)\b/.test(flat)
    || /[[({\u3010]\s*(ban quyen|copyright|dmca)\s*[\])}\u3011]/.test(flat);
}

export function isSecurityTicketSubject(subject: string): boolean {
  const flat = subject
    .normalize('NFD')
    .replace(/[\u0300-\u036f\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
    .replace(/đ/g, 'd').replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[-_]+/g, ' ');
  // Beyond the published tag position: reporters write "Báo cáo bảo
  // mật: IDOR…" / "Critical security: …" naturally. But a plain
  // question about account security ("Hỏi về bảo mật tài khoản") is a
  // normal ticket and keeps its subject (hunt69).
  return /^\s*[[({\u3010]?\s*(bao mat|security|lo hong|vulnerability|bug bounty)\b/.test(flat)
    || /[[({\u3010]\s*(bao mat|security|lo hong|vulnerability|bug bounty)\s*[\])}\u3011]/.test(flat)
    || /\b(bao mat|security|lo hong|vulnerability|bug bounty)\s*:/.test(flat)
    || /\b(bao cao|report|phat hien|found|critical|nghiem trong)\b[^.]{0,40}\b(bao mat|security|lo hong|vulnerability)\b/.test(flat)
    || /\b(idor|xss|csrf|sql injection|rce|ssrf|auth bypass|privilege escalation)\b/.test(flat);
}

/** Subject safe to quote in notification email, or null to redact. */
export function emailSafeTicketSubject(subject: string): string | null {
  return isSecurityTicketSubject(subject) ? null : subject;
}

export async function emailSupportTeam(subject: string, body: string, path?: string) {
  try {
    const recipients = supportEmailRecipients();
    const results = await Promise.all(recipients.map((email) => sendShopEmail(email, subject, body, path)));
    return results.some(Boolean);
  } catch (error) {
    console.warn('shop: support email lookup failed', error instanceof Error ? error.name : 'unknown error');
    return false;
  }
}
