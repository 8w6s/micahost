export function getTurnstileSiteKey(): string {
  return (process.env.TURNSTILE_SITE_KEY ?? '').trim();
}

export function isTurnstileEnabled(): boolean {
  return Boolean(getTurnstileSiteKey() && (process.env.TURNSTILE_SECRET_KEY ?? '').trim());
}

export async function verifyTurnstileToken(token: string | null | undefined, remoteIp?: string): Promise<boolean> {
  if (!isTurnstileEnabled()) return true;
  const secret = (process.env.TURNSTILE_SECRET_KEY ?? '').trim();
  const cleanToken = (token ?? '').trim();
  if (!cleanToken) return false;
  try {
    const body = new URLSearchParams({ secret, response: cleanToken });
    if (remoteIp) body.set('remoteip', remoteIp);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: boolean };
    return Boolean(data.success);
  } catch {
    return false;
  }
}
