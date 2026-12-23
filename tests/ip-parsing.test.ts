/**
 * v0.10.0 — IP literal parsing deduplicated into @crowclaw/core.
 *
 * runtime-node's trusted-proxy CIDR matcher used to carry its own, laxer
 * copies of these parsers (Number()-based octets accepted "1..2.3" and
 * "0x10"; parseInt-based groups accepted "1g"). Both now share core's strict
 * implementation.
 */

import { describe, expect, it } from 'vitest';
import { expandIpv6, ipv4ToInt, ipv6ToBigInt, validateFetchUrl } from '@crowclaw/core';
import { normalizeIp, parseCidrMatcher } from '../packages/runtime-node/src/route-handlers.js';

describe('ipv4ToInt', () => {
  it('parses dotted quads', () => {
    expect(ipv4ToInt('0.0.0.0')).toBe(0);
    expect(ipv4ToInt('10.0.0.1')).toBe(0x0a000001);
    expect(ipv4ToInt('255.255.255.255')).toBe(0xffffffff);
  });

  it('rejects malformed input', () => {
    for (const bad of ['1..2.3', '1.2.3', '1.2.3.4.5', '256.0.0.1', '0x10.0.0.1', '1.2.3.-4', ' 1.2.3.4', '1.2.3.4 ', '1e2.0.0.1', '0001.2.3.4', '']) {
      expect(ipv4ToInt(bad), bad).toBeNull();
    }
  });
});

describe('expandIpv6 / ipv6ToBigInt', () => {
  it('expands compressed, full, bracketed and zoned forms', () => {
    expect(expandIpv6('::')).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(expandIpv6('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(expandIpv6('fe80::1%eth0')).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1]);
    expect(expandIpv6('[2001:DB8::8:800:200C:417A]')).toEqual([0x2001, 0xdb8, 0, 0, 8, 0x800, 0x200c, 0x417a]);
    expect(expandIpv6('1:2:3:4:5:6:7::')).toEqual([1, 2, 3, 4, 5, 6, 7, 0]);
    expect(expandIpv6('1:2:3:4:5:6:7:8')).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('expands an embedded IPv4 tail', () => {
    expect(expandIpv6('::ffff:10.0.0.1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x0a00, 0x0001]);
    expect(expandIpv6('64:ff9b::192.0.2.33')).toEqual([0x64, 0xff9b, 0, 0, 0, 0, 0xc000, 0x0221]);
  });

  it('rejects malformed input', () => {
    for (const bad of ['1::2::3', '1:2:3:4:5:6:7:8::', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '12345::', '1g::', '::ffff:1..2.3', '10.0.0.1', '']) {
      expect(expandIpv6(bad), bad).toBeNull();
    }
  });

  it('converts to a 128-bit integer', () => {
    expect(ipv6ToBigInt('::1')).toBe(1n);
    expect(ipv6ToBigInt('ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')).toBe((1n << 128n) - 1n);
    expect(ipv6ToBigInt('not-an-ip')).toBeNull();
  });
});

describe('runtime-node trusted-proxy CIDR matcher (uses core parsers)', () => {
  it('matches IPv4 hosts and ranges', () => {
    const single = parseCidrMatcher('10.0.0.5')!;
    expect(single('10.0.0.5')).toBe(true);
    expect(single('10.0.0.6')).toBe(false);
    const range = parseCidrMatcher('192.168.0.0/16')!;
    expect(range('192.168.44.1')).toBe(true);
    expect(range('192.169.0.1')).toBe(false);
    expect(range('192.168..1')).toBe(false);
    expect(parseCidrMatcher('0.0.0.0/0')!('8.8.8.8')).toBe(true);
  });

  it('matches IPv6 ranges, including embedded-IPv4 addresses', () => {
    const ula = parseCidrMatcher('fd00::/8')!;
    expect(ula('fd12:3456::1')).toBe(true);
    expect(ula('fe80::1')).toBe(false);
    const nat64 = parseCidrMatcher('64:ff9b::/96')!;
    expect(nat64('64:ff9b::10.1.2.3')).toBe(true);
  });

  it('rejects malformed entries', () => {
    for (const bad of ['1..2.3/8', '10.0.0.0/33', 'fd00::/129', '1g::/16', '', '/8']) {
      expect(parseCidrMatcher(bad), bad).toBeNull();
    }
  });

  it('normalizes IPv4-mapped remote addresses before matching', () => {
    expect(normalizeIp('::ffff:10.0.0.5')).toBe('10.0.0.5');
    expect(parseCidrMatcher('10.0.0.0/24')!(normalizeIp('::ffff:10.0.0.5'))).toBe(true);
  });
});

describe('core SSRF tailnet allowlist still matches CIDRs', () => {
  it('honours IPv4 and IPv6 CIDR entries', () => {
    expect(validateFetchUrl('http://100.101.102.103/', { tailnetAllowlist: '100.64.0.0/10' }).safe).toBe(true);
    expect(validateFetchUrl('http://100.101.102.103/', { tailnetAllowlist: '100.64.0.0/16' }).safe).toBe(false);
    expect(validateFetchUrl('http://[fd7a:115c:a1e0::1]/', { tailnetAllowlist: 'fd7a:115c:a1e0::/48' }).safe).toBe(true);
    expect(validateFetchUrl('http://[fd7a:115c:a1e1::1]/', { tailnetAllowlist: 'fd7a:115c:a1e0::/48' }).safe).toBe(false);
  });
});
