import { database } from './accounts';
import { sendShopEmail } from './notifications';

export async function emailSupportTeam(subject: string, body: string, path?: string) {
  try {
    const recipients = database().query<{ email: string }, []>(
      "SELECT email FROM accounts WHERE role = 'admin' ORDER BY id"
    ).all();
    const results = await Promise.all(recipients.map(({ email }) => sendShopEmail(email, subject, body, path)));
    return results.some(Boolean);
  } catch (error) {
    console.warn('shop: support email lookup failed', error instanceof Error ? error.name : 'unknown error');
    return false;
  }
}
