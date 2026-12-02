import type { FguiBitmapFont, FguiPackage } from './package';

export function damageNumberAtlas(pkg: FguiPackage, font: FguiBitmapFont): string | undefined {
  if (font.resizable || font.tintable || Object.keys(font.glyphs).length !== 10) return undefined;
  let atlas: string | undefined;
  for (const digit of '0123456789') {
    const glyph = font.glyphs[digit];
    const image = glyph && pkg.items[glyph.image];
    const sprite = image?.sprite;
    if (!sprite || sprite.rotated || sprite.offset?.some(offset => offset !== 0) ||
        image.scale9Grid || image.scaleByTile ||
        image.width !== sprite.width || image.height !== sprite.height ||
        sprite.originalSize[0] !== sprite.width || sprite.originalSize[1] !== sprite.height ||
        (atlas !== undefined && atlas !== sprite.atlasFile)) return undefined;
    atlas = sprite.atlasFile;
  }
  return atlas;
}
