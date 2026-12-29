import { resolveClientIp } from '../../server/client-ip';

export { resolveClientIp };

export function clientIpOf(context: { clientAddress?: string; request: Request }): string {
  let socket = '';
  try { socket = context.clientAddress ?? ''; } catch { socket = ''; }
  return resolveClientIp(socket, context.request.headers);
}
