import { GIFEncoder, applyPalette, quantize } from 'gifenc';
import { MAX_RECORDING_BYTES } from '../../../shared/regionCapture';

const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export class GifEncoding {
  private readonly gif = GIFEncoder();
  private histogram = new Uint32Array(4096 * 4);
  private nextHistogram = new Uint32Array(4096 * 4);
  private readonly paletteBins = new Uint16Array(4096);
  private palette: number[][] | null = null;
  private previous: { pixels: Uint8ClampedArray; index: Uint8Array; palette: number[][]; at: number } | null = null;

  constructor(private readonly width: number, private readonly height: number) {}

  add(pixels: Uint8ClampedArray, at: number): boolean {
    if (this.previous && samePixels(this.previous.pixels, pixels)) return false;
    this.pause(at);
    const bins = this.nextHistogram;
    bins.fill(0);
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      const at = (((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)) * 4;
      bins[at]++; bins[at + 1] += r; bins[at + 2] += g; bins[at + 3] += b;
    }
    if (!this.palette || !bins.every((value, i) => value === this.histogram[i])) {
      this.palette = quantize(pixels, 256, { format: 'rgb444' });
    }
    [this.histogram, this.nextHistogram] = [bins, this.histogram];
    const palette = this.palette;
    this.previous = { pixels, palette, index: indexGifFrame(pixels, palette, this.paletteBins), at };
    return this.gif.bytesView().length > MAX_RECORDING_BYTES - 4 * 1024 * 1024;
  }

  pause(at: number): void {
    if (!this.previous) return;
    this.gif.writeFrame(this.previous.index, this.width, this.height, {
      palette: this.previous.palette, delay: Math.max(20, at - this.previous.at), repeat: 0,
    });
    this.previous = null;
  }

  finish(at: number): Uint8Array<ArrayBuffer> {
    this.pause(at);
    this.gif.finish();
    const bytes = this.gif.bytes();
    if (bytes.length > MAX_RECORDING_BYTES) throw new Error('Recording size limit');
    return bytes;
  }
}

function indexGifFrame(pixels: Uint8ClampedArray, palette: number[][], bins: Uint16Array): Uint8Array {
  // Use gifenc's palette search for complex frames and keep its behavior for unusual views.
  if (palette.length > 64 || !littleEndian || pixels.byteOffset !== 0 || pixels.byteLength !== pixels.buffer.byteLength
    || pixels.byteLength % 4 !== 0) return applyPalette(pixels, palette, 'rgb444');
  const rgba = new Uint32Array(pixels.buffer);
  const indices = new Uint8Array(rgba.length);
  bins.fill(0);
  for (let i = 0; i < rgba.length; i++) {
    const color = rgba[i];
    const key = ((color & 0xf0) << 4) | ((color >>> 8) & 0xf0) | ((color >>> 20) & 0xf);
    let index = bins[key];
    if (index === 0) {
      // As in gifenc rgb444, use the first exact RGB pixel in a bin, not its center.
      const r = color & 0xff;
      const g = (color >>> 8) & 0xff;
      const b = (color >>> 16) & 0xff;
      let distance = Infinity;
      index = 1;
      // Descending order makes equal distances favor the last palette entry.
      for (let j = palette.length - 1; j >= 0; j--) {
        const rgb = palette[j];
        const dr = rgb[0] - r, dg = rgb[1] - g, db = rgb[2] - b;
        const squared = dr * dr + dg * dg + db * db;
        if (squared < distance) {
          distance = squared;
          index = j + 1;
        }
      }
      bins[key] = index;
    }
    indices[i] = index - 1;
  }
  return indices;
}

function samePixels(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.length !== b.length) return false;
  const left = new Uint32Array(a.buffer, a.byteOffset, a.length / 4);
  const right = new Uint32Array(b.buffer, b.byteOffset, b.length / 4);
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

export type GifRequest =
  | { kind: 'init'; width: number; height: number }
  | { kind: 'add'; id: number; pixels: Uint8ClampedArray<ArrayBuffer>; at: number }
  | { kind: 'pause'; at: number }
  | { kind: 'finish'; id: number; at: number };
export type GifResponse =
  | { kind: 'added'; id: number; limit: boolean }
  | { kind: 'finished'; id: number; bytes: Uint8Array<ArrayBuffer> }
  | { kind: 'error'; message: string };
