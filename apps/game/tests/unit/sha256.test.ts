import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../src/platform/sha256';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('prefers the native digest and hashes only the supplied byte range', async () => {
  const digest = vi.spyOn(crypto.subtle, 'digest');
  const bytes = new TextEncoder().encode('_abc_').subarray(1, 4);
  expect(await sha256Hex(bytes)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  expect(digest).toHaveBeenCalledWith('SHA-256', bytes);
});

it.each([{}, { subtle: {} }])('verifies asset bytes without a native SHA-256 method', async cryptoApi => {
  vi.stubGlobal('crypto', cryptoApi);
  const backing = Uint8Array.from({length:1030}, (_, i) => i % 256);
  for (const size of [0, 1, 55, 56, 63, 64, 65, 1024]) {
    const slice = backing.subarray(3, 3 + size);
    expect(await sha256Hex(slice)).toBe(createHash('sha256').update(slice).digest('hex'));
  }
});
