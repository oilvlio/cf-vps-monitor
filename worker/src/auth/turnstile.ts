export async function verifyLoginTurnstile(settings: Record<string, string>, token: unknown,
  hostname: string, ip: string, send: typeof fetch = fetch): Promise<boolean> {
  if (settings.turnstile_enabled !== 'true') return true;
  if (!settings.turnstile_site_key || !settings.turnstile_secret_key
    || typeof token !== 'string' || !token || token.length > 2048) return false;
  try {
    const response = await send('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: settings.turnstile_secret_key, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return false;
    const result = await response.json() as { success?: boolean; hostname?: string; action?: string };
    return result.success === true && result.hostname === hostname && result.action === 'login';
  } catch {
    return false;
  }
}
