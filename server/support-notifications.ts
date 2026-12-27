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
     WHERE role = 'admin' AND COALESCE(banned_at, 0) = 0
     ORDER BY id`,
  ).all();
  return rows
    .filter((row) => hasStaffPermission(row.id, TICKETS_PERMISSION_BIT))
    .map((row) => row.email);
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
