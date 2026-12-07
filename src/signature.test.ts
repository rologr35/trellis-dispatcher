import {describe, expect, it} from 'vitest';
import {hmacHex, sha256Hex, timingSafeEqual} from './signature';

describe('hmacHex', () => {
  it('matches the example of GitHub documentation for X-Hub-Signature-256', async () => {
    expect(await hmacHex('It\'s a Secret to Everybody', 'Hello, World!'))
      .toBe('757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17');
  });

  it('changes with the secret and with the body', async () => {
    const base = await hmacHex('secret', 'body');
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await hmacHex('secret2', 'body')).not.toBe(base);
    expect(await hmacHex('secret', 'body ')).not.toBe(base);
  });
});

describe('timingSafeEqual', () => {
  it('answers true for equal strings', () => {
    expect(timingSafeEqual('sha256=abc', 'sha256=abc')).toBe(true);
    expect(timingSafeEqual('', '')).toBe(true);
  });

  it('answers false for a difference anywhere, or a different length', () => {
    expect(timingSafeEqual('sha256=abc', 'sha256=abd')).toBe(false);
    expect(timingSafeEqual('xha256=abc', 'sha256=abc')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('sha256Hex', () => {
  it('answers the SHA-256 of a text, as long whatever the text', async () => {
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await sha256Hex('')).toHaveLength(64);
    expect(await sha256Hex('x'.repeat(1000))).toHaveLength(64);
  });
});
