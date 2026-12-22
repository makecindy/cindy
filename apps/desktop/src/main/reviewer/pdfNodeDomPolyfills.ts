import {
  DOMMatrix as CanvasDOMMatrix,
  ImageData as CanvasImageData,
  Path2D as CanvasPath2D,
} from '@napi-rs/canvas';

if (typeof globalThis.DOMMatrix === 'undefined') {
  globalThis.DOMMatrix = CanvasDOMMatrix as unknown as typeof globalThis.DOMMatrix;
}
if (typeof globalThis.ImageData === 'undefined') {
  globalThis.ImageData = CanvasImageData as unknown as typeof globalThis.ImageData;
}
if (typeof globalThis.Path2D === 'undefined') {
  globalThis.Path2D = CanvasPath2D as unknown as typeof globalThis.Path2D;
}
