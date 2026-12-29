import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export function verifiedClientAddress(
  address: string | undefined,
  signature: string | undefined,
  secret: string,
  fallback: string,
): string {
  if (!secret || !address || !signature || isIP(address) === 0 || !/^[a-f\d]{64}$/i.test(signature)) return fallback;
  const expected = createHmac('sha256', secret).update(address).digest();
  const supplied = Buffer.from(signature, 'hex');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected) ? address : fallback;
}

/** IPv4 keeps its host address; IPv6 clients share their network's /64. */
export function anonymousAddressKey(address: string): string {
  if (isIP(address) === 4) return `ipv4:${address}`;
  if (isIP(address) !== 6) return `unknown:${address}`;

  let value = address.toLowerCase().split('%')[0] ?? address.toLowerCase();
  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':');
    const ipv4 = value.slice(lastColon + 1).split('.').map(Number);
    if (ipv4.length !== 4 || ipv4.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return `ipv6:${value}`;
    value = `${value.slice(0, lastColon)}:${((ipv4[0]! << 8) | ipv4[1]!).toString(16)}:${((ipv4[2]! << 8) | ipv4[3]!).toString(16)}`;
  }

  const [leftText = '', rightText = ''] = value.split('::');
  const left = leftText ? leftText.split(':') : [];
  const right = rightText ? rightText.split(':') : [];
  const groups = value.includes('::')
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : value.split(':');
  if (groups.length !== 8 || groups.some((group) => !/^[a-f\d]{1,4}$/.test(group))) return `ipv6:${value}`;
  const numeric = groups.map((group) => Number.parseInt(group, 16));
  if (numeric.slice(0, 5).every((part) => part === 0) && numeric[5] === 0xffff) {
    return `ipv4:${numeric[6]! >> 8}.${numeric[6]! & 255}.${numeric[7]! >> 8}.${numeric[7]! & 255}`;
  }
  return `ipv6:${numeric.slice(0, 4).map((part) => part.toString(16)).join(':')}::/64`;
}
