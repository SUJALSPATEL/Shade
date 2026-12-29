import { NextResponse, type NextRequest } from 'next/server';

/** Sign Vercel's platform-provided client address before the API trusts it. */
export async function middleware(request: NextRequest) {
  const headers = new Headers(request.headers);
  headers.delete('x-shade-client-address');
  headers.delete('x-shade-client-address-signature');

  const address = request.headers.get('x-vercel-forwarded-for')?.trim();
  const secret = process.env.CLIENT_ADDRESS_SECRET;
  if (address && secret) {
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(address));
    const hex = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
    headers.set('x-shade-client-address', address);
    headers.set('x-shade-client-address-signature', hex);
  }

  return NextResponse.next({ request: { headers } });
}

export const config = { matcher: ['/api/:path*'] };
