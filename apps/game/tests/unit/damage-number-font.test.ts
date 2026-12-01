import { describe, expect, test } from 'vitest';
import battle from '../../public/assets/fgui/ActivityDungeon1017Battle.json';
import { damageNumberAtlas } from '../../src/fgui/damage-number-font';
import type { FguiPackage } from '../../src/fgui/package';

const pkg = battle as unknown as FguiPackage;

describe('damage number atlases', () => {
  test('both authored digit fonts share the active battle atlas', () => {
    for (const id of ['gevl1z', 'mj1454']) {
      const font = pkg.items[id]!.bitmapFont!;
      expect(damageNumberAtlas(pkg, font)).toBe('ActivityDungeon1017Battle_atlas0.png');
    }
  });

  test('a rotated, trimmed or differently sized digit keeps the ordinary bitmap renderer', () => {
    const font = pkg.items['gevl1z']!.bitmapFont!;
    const id = font.glyphs['1']!.image;
    const editedPackage = (properties: object) => ({
      ...pkg, items: { ...pkg.items, [id]: { ...pkg.items[id], sprite: { ...pkg.items[id]!.sprite, ...properties } } },
    }) as FguiPackage;
    expect(damageNumberAtlas(editedPackage({ rotated: true }), font)).toBeUndefined();
    expect(damageNumberAtlas(editedPackage({ offset: [1, 0] }), font)).toBeUndefined();
    expect(damageNumberAtlas(editedPackage({ height: 20 }), font)).toBeUndefined();
    expect(damageNumberAtlas(editedPackage({ atlasFile: 'other.png' }), font)).toBeUndefined();
  });
});
