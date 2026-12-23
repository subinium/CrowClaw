import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  approvePairing,
  createDefaultAccessPolicy,
  generatePairingCode,
  randomStringFromAlphabet,
  type PairingChallenge,
} from '@crowclaw/gateway';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pairing code generation', () => {
  it('produces 8 characters from the unambiguous alphabet', () => {
    for (let i = 0; i < 50; i += 1) {
      expect(generatePairingCode()).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    }
  });

  it('rejects bytes that would bias the modulo (rejection sampling)', () => {
    // Alphabet of 3: bytes >= 255 must be discarded (255 % 3 === 0 would
    // otherwise over-weight 'a').
    const bytes = [255, 255, 1, 255, 2, 0];
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      const view = array as unknown as Uint8Array;
      view.fill(255);
      bytes.forEach((b, i) => { if (i < view.length) view[i] = b; });
      return array;
    });
    expect(randomStringFromAlphabet(3, 'abc')).toBe('bca');
  });

  it('keeps drawing until enough unbiased bytes arrive', () => {
    let call = 0;
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      const view = array as unknown as Uint8Array;
      view.fill(call === 0 ? 255 : 4);
      call += 1;
      return array;
    });
    expect(randomStringFromAlphabet(2, 'abc')).toBe('bb');
    expect(call).toBe(2);
  });

  it('rejects empty or oversized alphabets', () => {
    expect(() => randomStringFromAlphabet(4, '')).toThrow(RangeError);
    expect(() => randomStringFromAlphabet(4, 'x'.repeat(257))).toThrow(RangeError);
  });
});

describe('approvePairing', () => {
  function challenge(expiresAt: string): PairingChallenge {
    return {
      code: 'ABCD2345',
      platform: 'telegram',
      senderId: '42',
      channelId: '99',
      createdAt: new Date(0).toISOString(),
      expiresAt,
    };
  }

  it('approves a live challenge case-insensitively', () => {
    const pending = new Map([['telegram:42', challenge(new Date(Date.now() + 60_000).toISOString())]]);
    const policy = createDefaultAccessPolicy();
    expect(approvePairing(pending, ' abcd2345 ', policy)).toEqual({ approved: true, senderId: '42', platform: 'telegram' });
    expect(policy.allowlist).toEqual(['42']);
    expect(pending.size).toBe(0);
  });

  it('refuses (and drops) an expired challenge', () => {
    const pending = new Map([['telegram:42', challenge(new Date(Date.now() - 1).toISOString())]]);
    const policy = createDefaultAccessPolicy();
    expect(approvePairing(pending, 'ABCD2345', policy)).toEqual({ approved: false });
    expect(policy.allowlist).toEqual([]);
    expect(pending.size).toBe(0);
  });
});
