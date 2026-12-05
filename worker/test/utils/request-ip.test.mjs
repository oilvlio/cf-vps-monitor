import assert from 'node:assert/strict';
import test from 'node:test';
import { getRateLimitClientIp, isPublicIpAddress, normalizeRateLimitIp } from '../../src/utils/request-ip.ts';

test('public IPv4 and IPv6 baseline', () => {
  for (const ip of ['8.8.8.8', '2001:4860:4860::8888', '2a00:1450:4001:81b::200e']) {
    assert.equal(isPublicIpAddress(ip), true, `${ip} should be public`);
  }
  for (const ip of ['0.0.0.0', '10.0.0.1', '127.0.0.1', '169.254.1.1', '192.168.1.1', '::', '::1', 'fc00::1', 'fe80::1', '2001:db8::1']) {
    assert.equal(isPublicIpAddress(ip), false, `${ip} should not be public`);
  }
});

test('IPv4-mapped IPv6 uses the embedded address', () => {
  assert.equal(isPublicIpAddress('::ffff:8.8.8.8'), true);
  assert.equal(isPublicIpAddress('::ffff:7f00:1'), false);
  assert.equal(isPublicIpAddress('::ffff:808:808'), true);
  assert.equal(isPublicIpAddress('::ffff:c0a8:101'), false);
  assert.equal(isPublicIpAddress('::1'), false);
});

test('6to4 addresses inspect the embedded IPv4', () => {
  assert.equal(isPublicIpAddress('2002:808:808::1'), true);
  assert.equal(isPublicIpAddress('2002:0a00:1::'), false);
  assert.equal(isPublicIpAddress('2002:7f00:1::'), false);
  assert.equal(isPublicIpAddress('2002:c0a8:101::'), false);
});

test('Teredo addresses inspect the obfuscated client IPv4', () => {
  // 8.8.8.8 XOR 0xffff = f7f7:f7f7
  assert.equal(isPublicIpAddress('2001:0000:4136:e378:8000:63bf:f7f7:f7f7'), true);
  // 10.0.0.1 XOR 0xffff = f5ff:fffe
  assert.equal(isPublicIpAddress('2001:0000:4136:e378:8000:63bf:f5ff:fffe'), false);
  // 192.0.2.45 (TEST-NET-1) XOR 0xffff = 3fff:fdd2
  assert.equal(isPublicIpAddress('2001:0000:4136:e378:8000:63bf:3fff:fdd2'), false);
});

test('malformed IPv6 is rejected instead of treated as public', () => {
  for (const ip of ['2001:::1', '2001:db8:zzzz::1', '1:2:3:4:5:6:7:8:9', '::ffff:999.1.1.1']) {
    assert.equal(isPublicIpAddress(ip), false, `${ip} should be rejected`);
  }
});

test('rate limit identity: IPv6 shares a /64, IPv4-mapped collapses to IPv4, and normalizing twice changes nothing', () => {
  assert.equal(normalizeRateLimitIp('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(normalizeRateLimitIp('2001:DB8:1:2::1'), '2001:db8:1:2::/64');
  assert.equal(normalizeRateLimitIp('::ffff:8.8.4.4'), '8.8.4.4');
  assert.equal(normalizeRateLimitIp('8.8.4.4'), '8.8.4.4');
  assert.equal(normalizeRateLimitIp(''), 'unknown');
  for (const value of ['2001:db8:1:2:aaaa::1', '::ffff:8.8.4.4', '8.8.4.4', '2001:db8::1', 'not-an-ip']) {
    const once = normalizeRateLimitIp(value);
    assert.equal(normalizeRateLimitIp(once), once, `${value} -> ${once} must be a fixed point`);
  }
});

test('getRateLimitClientIp reads CF-Connecting-IP and normalizes it', () => {
  const context = ip => ({ req: { header: name => (name === 'CF-Connecting-IP' ? ip : undefined) } });
  assert.equal(getRateLimitClientIp(context('2001:db8:1:2:aaaa::1')), '2001:db8:1:2::/64');
  assert.equal(getRateLimitClientIp(context(undefined)), 'unknown');
});
