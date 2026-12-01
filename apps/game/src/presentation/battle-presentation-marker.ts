/** Diagnostic tiles read by the desktop presentation sampler. */
export function stampBattlePresentation(gl: WebGLRenderingContext, markerId: number): void {
  if (!Number.isSafeInteger(markerId) || markerId <= 0 || markerId >= 0x100000) return;
  const size = 6, x = 2, y = Math.floor(gl.drawingBufferHeight * 0.43);
  const tile = (index: number, red: number, green: number, blue: number) => {
    gl.scissor(x + size * index, gl.drawingBufferHeight - y - size, size, size);
    gl.clearColor(red / 255, green / 255, blue / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  };
  gl.enable(gl.SCISSOR_TEST);
  try {
    tile(0, 244, 32, 161);
    let checksum = 0;
    for (let i = 0; i < 5; i++) {
      const nibble = (markerId >>> (i * 4)) & 15;
      const color = 8 + nibble * 16;
      checksum ^= nibble;
      tile(i + 1, color, color, color);
    }
    const check = 8 + checksum * 16;
    tile(6, check, check, check);
    tile(7, 25, 234, 109);
  } finally {
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
  }
}
