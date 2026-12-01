import { afterEach, expect, test, vi } from 'vitest';
import { loadBattleImage } from '../../src/presentation/gl-mesh';

afterEach(() => vi.unstubAllGlobals());

test('premultiplied atlas bitmaps are cached separately from straight-alpha mesh bitmaps', async () => {
  const source = new Blob(['test texture']);
  const url = 'https://assets.invalid/sprite-alpha.webp';
  const makeBitmap = vi.fn(async (_source: Blob, options: ImageBitmapOptions) => ({
    width: 1, height: 1, alpha: options.premultiplyAlpha,
  }));
  vi.stubGlobal('fetch', vi.fn(async () => new Response(source)));
  vi.stubGlobal('createImageBitmap', makeBitmap);

  const [atlas, mesh, atlasAgain] = await Promise.all([
    loadBattleImage(url, true, 'premultiply'),
    loadBattleImage(url, true),
    loadBattleImage(url, true, 'premultiply'),
  ]);

  expect(atlas).toMatchObject({ alpha: 'premultiply' });
  expect(mesh).toMatchObject({ alpha: 'none' });
  expect(atlasAgain).toBe(atlas);
  expect(await loadBattleImage(url, true)).toBe(mesh);
  expect(makeBitmap).toHaveBeenCalledTimes(2);
});
