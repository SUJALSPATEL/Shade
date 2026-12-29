const LOCAL_ORIGIN = 'https://shade.invalid';

/** Resolve browser URL rules before accepting a login return target. */
export function safeRedirect(value: string | null): string {
  if (!value) return '/dashboard';
  try {
    const destination = new URL(value, LOCAL_ORIGIN);
    if (destination.origin !== LOCAL_ORIGIN) return '/dashboard';
    return `${destination.pathname}${destination.search}${destination.hash}`;
  } catch {
    return '/dashboard';
  }
}
