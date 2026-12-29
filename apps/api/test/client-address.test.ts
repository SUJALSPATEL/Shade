import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { anonymousAddressKey, verifiedClientAddress } from '../src/auth/client-address.js';

test('only a valid shared-secret signature overrides the socket address', () => {
  const secret = 'test-shared-client-address-secret';
  const address = '203.0.113.24';
  const signature = createHmac('sha256', secret).update(address).digest('hex');
  assert.equal(verifiedClientAddress(address, signature, secret, '127.0.0.1'), address);
  assert.equal(verifiedClientAddress(address, '0'.repeat(64), secret, '127.0.0.1'), '127.0.0.1');
  assert.equal(verifiedClientAddress(address, signature, '', '127.0.0.1'), '127.0.0.1');
  assert.equal(verifiedClientAddress(address, undefined, secret, '127.0.0.1'), '127.0.0.1');
});

test('anonymous address keys retain IPv4 hosts and aggregate IPv6 by /64', () => {
  assert.notEqual(anonymousAddressKey('192.0.2.1'), anonymousAddressKey('192.0.2.2'));
  assert.equal(anonymousAddressKey('2001:db8:abcd:12::1'), anonymousAddressKey('2001:0db8:abcd:0012::abcd'));
  assert.notEqual(anonymousAddressKey('2001:db8:abcd:12::1'), anonymousAddressKey('2001:db8:abcd:13::1'));
  assert.equal(anonymousAddressKey('::ffff:192.0.2.1'), anonymousAddressKey('::ffff:c000:201'));
});
