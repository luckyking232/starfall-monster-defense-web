import { expect, test } from 'vitest';
import { stampBattlePresentation } from '../../src/presentation/battle-presentation-marker';

test('encodes the same tile locations, sentinel colors and checksum as the desktop marker', () => {
  const scissors: number[][] = [], colors: number[][] = [];
  const gl = {
    drawingBufferHeight: 750,
    scissor: (...values: number[]) => scissors.push(values),
    clearColor: (...values: number[]) => colors.push(values.map(value => Math.round(value * 255))),
    enable() {}, disable() {}, clear() {},
  } as unknown as WebGLRenderingContext;
  stampBattlePresentation(gl, 0x12345);
  expect(scissors).toEqual(Array.from({ length: 8 }, (_, index) => [2 + 6 * index, 422, 6, 6]));
  expect(colors).toEqual([
    [244, 32, 161, 255], [88, 88, 88, 255], [72, 72, 72, 255], [56, 56, 56, 255],
    [40, 40, 40, 255], [24, 24, 24, 255], [24, 24, 24, 255], [25, 234, 109, 255], [0, 0, 0, 0],
  ]);
});
