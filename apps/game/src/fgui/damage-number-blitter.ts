import Phaser from 'phaser';

const TransformMatrix = Phaser.GameObjects.Components.TransformMatrix;
type Matrix = Phaser.GameObjects.Components.TransformMatrix;
const textMatrix = new TransformMatrix();
const digitMatrix = new TransformMatrix();
const translatedParent = new TransformMatrix();
const transformed = { quad: new Float32Array(8) };
const texturer: { frame?: Phaser.Textures.Frame; uvSource?: Phaser.Textures.Frame } = {};
const tinter = { tintEffect: 0, tintTopLeft: 0, tintBottomLeft: 0, tintTopRight: 0, tintBottomRight: 0 };

interface Digit {
  x: number;
  y: number;
  frame: Phaser.Textures.Frame;
}

// SubmitterQuad accepts precomputed frame, vertices and tint descriptors.
interface QuadSubmitter {
  run(context: Phaser.Renderer.WebGL.DrawingContext, source: DamageNumberBlitter, parentMatrix: Matrix,
    element: undefined, texture: typeof texturer, positions: typeof transformed, tint: typeof tinter,
    normalMap: undefined, normalMapRotation: number): void;
}

// The stock Blitter omits the Image renderer's pixel rounding. Popup transitions
// have fractional scales and positions, so retain those rules for each atlas quad.
export class DamageNumberBlitter extends Phaser.GameObjects.Blitter {
  renderCanvas(
    renderer: Phaser.Renderer.Canvas.CanvasRenderer,
    source: DamageNumberBlitter,
    camera: Phaser.Cameras.Scene2D.Camera,
    parentMatrix: Matrix,
  ): void {
    const digits = source.getRenderList() as unknown as readonly Digit[];
    const alpha = camera.alpha * source.alpha;
    if (!digits.length || alpha === 0) return;
    camera.addToRenderList(source);

    const ctx = renderer.currentContext;
    const round = camera.roundPixels;
    const parent = source.x === 0 && source.y === 0 ? parentMatrix : translatedParent.copyFrom(parentMatrix).translate(source.x, source.y);
    textMatrix.copyWithScrollFactorFrom(camera.matrixCombined, camera.scrollX, camera.scrollY,
      source.scrollFactorX, source.scrollFactorY);
    textMatrix.multiply(parent);
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.globalCompositeOperation = renderer.blendModes[Number(source.blendMode)];
    ctx.imageSmoothingEnabled = !source.frame.source.scaleMode;
    const padding = round ? 0.5 : 0;
    for (const digit of digits) {
      const frame = digit.frame;
      const clip = frame.canvasData as { x: number; y: number };
      digitMatrix.copyFrom(textMatrix).translate(round ? Math.floor(digit.x) : digit.x, round ? Math.floor(digit.y) : digit.y);
      if (camera.renderRoundPixels) {
        digitMatrix.e = Math.floor(digitMatrix.e + 0.5);
        digitMatrix.f = Math.floor(digitMatrix.f + 0.5);
      }
      digitMatrix.setToContext(ctx);
      ctx.drawImage(frame.source.image as CanvasImageSource, clip.x, clip.y, frame.cutWidth, frame.cutHeight,
        0, 0, frame.cutWidth / frame.source.resolution + padding, frame.cutHeight / frame.source.resolution + padding);
    }
    ctx.restore();
  }

  renderWebGL(
    _renderer: Phaser.Renderer.WebGL.WebGLRenderer,
    source: DamageNumberBlitter,
    context: Phaser.Renderer.WebGL.DrawingContext,
    parentMatrix: Matrix,
  ): void {
    const digits = source.getRenderList() as unknown as readonly Digit[];
    const camera = context.camera;
    if (!camera || !digits.length) return;
    camera.addToRenderList(source);
    const parent = source.x === 0 && source.y === 0 ? parentMatrix : translatedParent.copyFrom(parentMatrix).translate(source.x, source.y);
    textMatrix.copyWithScrollFactorFrom(camera.getViewMatrix(!context.useCanvas), camera.scrollX, camera.scrollY,
      source.scrollFactorX, source.scrollFactorY);
    textMatrix.multiply(parent);
    const translationOnly = textMatrix.a === 1 && textMatrix.b === 0 && textMatrix.c === 0 && textMatrix.d === 1;
    const round = source.willRoundVertices(camera, translationOnly);
    // WebGL containers multiply the four corner values independently without
    // updating the object's aggregate alpha.
    const tint = Phaser.Renderer.WebGL.Utils.getTintAppendFloatAlpha;
    tinter.tintTopLeft = tint(0xffffff, source.alphaTopLeft);
    tinter.tintTopRight = tint(0xffffff, source.alphaTopRight);
    tinter.tintBottomLeft = tint(0xffffff, source.alphaBottomLeft);
    tinter.tintBottomRight = tint(0xffffff, source.alphaBottomRight);
    const { Submitter } = source.defaultRenderNodes as { Submitter: QuadSubmitter };
    for (const digit of digits) {
      const frame = digit.frame;
      digitMatrix.copyFrom(textMatrix).translate(digit.x, digit.y);
      const quad = transformed.quad;
      digitMatrix.setQuad(0, 0, frame.width, frame.height, quad);
      if (round) for (let i = 0; i < quad.length; i++) quad[i] = Math.round(quad[i]!);
      texturer.frame = texturer.uvSource = frame;
      Submitter.run(context, source, parent, undefined, texturer, transformed, tinter, undefined, 0);
    }
  }
}
