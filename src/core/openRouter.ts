export function isOpenRouterBaseUrl(apiBaseUrl: string): boolean {
  const trimmed = (apiBaseUrl ?? '').trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
  } catch {
    return /(?:^|\/\/|\.)openrouter\.ai(?:\/|:|$)/i.test(trimmed);
  }
}
