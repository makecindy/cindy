import type { Metadata, Sharp } from 'sharp';
import { throwIpcError } from './utils/ipcValidate';
import { getSharp } from './utils/lazySharp.js';

export interface AvatarImageBytes {
  buffer: Buffer;
  mimeType: string;
}

type AvatarFormat = 'png' | 'jpeg' | 'webp';
type HdrTransfer = 'pq' | 'hlg';

interface Cicp {
  primaries: number;
  transfer: number;
  fullRange: boolean;
}

const H273_TRANSFER_PQ = 16;
const H273_TRANSFER_HLG = 18;

const HDR_REFERENCE_WHITE_NITS = 203;
const DEFAULT_HDR_PEAK_NITS = 1000;
const TONE_MAP_KNEE = 0.8;
const HDR_MAX_PIXELS = 2048 * 2048;
const HDR_MAX_INPUT_PIXELS = 64_000_000;
const PIXELS_PER_YIELD = 1 << 18;

function sniffFormat(buffer: Buffer): AvatarFormat | null {
  if (
    buffer.length >= 8 &&
    buffer.readUInt32BE(0) === 0x89504e47 &&
    buffer.readUInt32BE(4) === 0x0d0a1a0a
  ) {
    return 'png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)
    return 'jpeg';
  if (
    buffer.length >= 12 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

export function readPngHdrChunks(buffer: Buffer): {
  cicp: Cicp | null;
  maxCllNits: number | null;
  animated: boolean;
} {
  let cicp: Cicp | null = null;
  let maxCllNits: number | null = null;
  let animated = false;
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const data = offset + 8;
    if (type === 'IDAT' || type === 'IEND' || data + length > buffer.length) break;
    if (type === 'cICP' && length === 4) {
      cicp = {
        primaries: buffer[data]!,
        transfer: buffer[data + 1]!,
        fullRange: buffer[data + 3] !== 0,
      };
    } else if (type === 'cLLI' && length === 8) {
      const value = buffer.readUInt32BE(data) / 10_000;
      maxCllNits = value > 0 ? value : null;
    } else if (type === 'acTL') {
      animated = true;
    }
    offset = data + length + 4;
  }
  return { cicp, maxCllNits, animated };
}

export function readIccCicp(icc: Buffer | undefined): Cicp | null {
  if (!icc || icc.length < 132) return null;
  const count = icc.readUInt32BE(128);
  for (let index = 0; index < count; index++) {
    const entry = 132 + index * 12;
    if (entry + 12 > icc.length) return null;
    if (icc.toString('latin1', entry, entry + 4) !== 'cicp') continue;
    const offset = icc.readUInt32BE(entry + 4);
    const size = icc.readUInt32BE(entry + 8);
    if (
      size < 12 ||
      offset + 12 > icc.length ||
      icc.toString('latin1', offset, offset + 4) !== 'cicp'
    ) {
      return null;
    }
    return {
      primaries: icc[offset + 8]!,
      transfer: icc[offset + 9]!,
      fullRange: icc[offset + 11] !== 0,
    };
  }
  return null;
}

export function hdrTransferOf(cicp: Cicp | null): HdrTransfer | null {
  if (cicp?.transfer === H273_TRANSFER_PQ) return 'pq';
  if (cicp?.transfer === H273_TRANSFER_HLG) return 'hlg';
  return null;
}

type Mat3 = [number, number, number, number, number, number, number, number, number];
type Chromaticities = {
  r: [number, number];
  g: [number, number];
  b: [number, number];
  white: [number, number];
};

const D65: [number, number] = [0.3127, 0.329];
const ILLUMINANT_C: [number, number] = [0.31, 0.316];
const BT709: Chromaticities = { r: [0.64, 0.33], g: [0.3, 0.6], b: [0.15, 0.06], white: D65 };
const SMPTE_170M: Chromaticities = {
  r: [0.63, 0.34],
  g: [0.31, 0.595],
  b: [0.155, 0.07],
  white: D65,
};
const BT2020: Chromaticities = {
  r: [0.708, 0.292],
  g: [0.17, 0.797],
  b: [0.131, 0.046],
  white: D65,
};
const P3_D65: Chromaticities = { r: [0.68, 0.32], g: [0.265, 0.69], b: [0.15, 0.06], white: D65 };
const DCI_P3: Chromaticities = { ...P3_D65, white: [0.314, 0.351] };
const BRADFORD: Mat3 = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];

const PRIMARIES_BY_CODE: Record<number, Chromaticities> = {
  1: BT709,
  2: BT2020,
  4: { r: [0.67, 0.33], g: [0.21, 0.71], b: [0.14, 0.08], white: ILLUMINANT_C },
  5: { r: [0.64, 0.33], g: [0.29, 0.6], b: [0.15, 0.06], white: D65 },
  6: SMPTE_170M,
  7: SMPTE_170M,
  8: { r: [0.681, 0.319], g: [0.243, 0.692], b: [0.145, 0.049], white: ILLUMINANT_C },
  9: BT2020,
  11: DCI_P3,
  12: P3_D65,
  22: { r: [0.63, 0.34], g: [0.295, 0.605], b: [0.155, 0.077], white: D65 },
};

function primariesFor(code: number): Chromaticities | null {
  return PRIMARIES_BY_CODE[code] ?? null;
}

function multiply(a: Mat3, b: Mat3): Mat3 {
  const out = new Array(9).fill(0) as Mat3;
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      out[row * 3 + col] =
        a[row * 3]! * b[col]! + a[row * 3 + 1]! * b[3 + col]! + a[row * 3 + 2]! * b[6 + col]!;
    }
  }
  return out;
}

function invert(m: Mat3): Mat3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    A / det,
    -(b * i - c * h) / det,
    (b * f - c * e) / det,
    B / det,
    (a * i - c * g) / det,
    -(a * f - c * d) / det,
    C / det,
    -(a * h - b * g) / det,
    (a * e - b * d) / det,
  ];
}

function xyToXyz([x, y]: [number, number]): [number, number, number] {
  return [x / y, 1, (1 - x - y) / y];
}

function apply(m: Mat3, [x, y, z]: [number, number, number]): [number, number, number] {
  return [
    m[0] * x + m[1] * y + m[2] * z,
    m[3] * x + m[4] * y + m[5] * z,
    m[6] * x + m[7] * y + m[8] * z,
  ];
}

function diagonal([a, b, c]: [number, number, number]): Mat3 {
  return [a, 0, 0, 0, b, 0, 0, 0, c];
}

function rgbToXyz({ r, g, b, white }: Chromaticities): Mat3 {
  const [rx, ry, rz] = xyToXyz(r);
  const [gx, gy, gz] = xyToXyz(g);
  const [bx, by, bz] = xyToXyz(b);
  const primaries: Mat3 = [rx, gx, bx, ry, gy, by, rz, gz, bz];
  const toXyz = multiply(primaries, diagonal(apply(invert(primaries), xyToXyz(white))));
  if (white === D65) return toXyz;
  const [ls, ms, ss] = apply(BRADFORD, xyToXyz(white));
  const [ld, md, sd] = apply(BRADFORD, xyToXyz(D65));
  const scale = diagonal([ld / ls, md / ms, sd / ss]);
  return multiply(multiply(invert(BRADFORD), multiply(scale, BRADFORD)), toXyz);
}

function pqToNits(encoded: number): number {
  const m1 = 2610 / 16384;
  const m2 = (2523 / 4096) * 128;
  const c1 = 3424 / 4096;
  const c2 = (2413 / 4096) * 32;
  const c3 = (2392 / 4096) * 32;
  const p = Math.pow(Math.max(encoded, 0), 1 / m2);
  return 10_000 * Math.pow(Math.max(p - c1, 0) / (c2 - c3 * p), 1 / m1);
}

function hlgToSceneLinear(encoded: number): number {
  const a = 0.17883277;
  const b = 1 - 4 * a;
  const c = 0.5 - a * Math.log(4 * a);
  const e = Math.max(encoded, 0);
  return e <= 0.5 ? (e * e) / 3 : (Math.exp((e - c) / a) + b) / 12;
}

function srgbEncode(linear: number): number {
  return linear <= 0.0031308 ? 12.92 * linear : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
}

function toneMapMax(max: number, peak: number): number {
  if (max <= TONE_MAP_KNEE || peak <= 1) return Math.min(max, 1);
  if (max >= peak) return 1;
  const t = (max - TONE_MAP_KNEE) / (1 - TONE_MAP_KNEE);
  const white = (peak - TONE_MAP_KNEE) / (1 - TONE_MAP_KNEE);
  return TONE_MAP_KNEE + (1 - TONE_MAP_KNEE) * ((t * (1 + t / (white * white))) / (1 + t));
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

async function encode(pipeline: Sharp, format: AvatarFormat): Promise<AvatarImageBytes> {
  if (format === 'png') return { buffer: await pipeline.png().toBuffer(), mimeType: 'image/png' };
  if (format === 'webp')
    return { buffer: await pipeline.webp({ quality: 90 }).toBuffer(), mimeType: 'image/webp' };
  return { buffer: await pipeline.jpeg({ quality: 90 }).toBuffer(), mimeType: 'image/jpeg' };
}

function openHdrSource(buffer: Buffer, metadata: Metadata, ignoreIcc: boolean): Sharp {
  const pipeline = getSharp()(buffer, {
    ignoreIcc,
    autoOrient: true,
    limitInputPixels: HDR_MAX_INPUT_PIXELS,
  });
  const width = metadata.autoOrient?.width ?? metadata.width ?? 0;
  const height = metadata.autoOrient?.height ?? metadata.height ?? 0;
  if (width * height <= HDR_MAX_PIXELS) return pipeline;
  const scale = Math.sqrt(HDR_MAX_PIXELS / (width * height));
  return pipeline.resize(
    Math.max(1, Math.floor(width * scale)),
    Math.max(1, Math.floor(height * scale)),
    { fit: 'fill' },
  );
}

async function dropGainMap(buffer: Buffer, metadata: Metadata): Promise<AvatarImageBytes> {
  return encode(openHdrSource(buffer, metadata, false).keepIccProfile(), 'jpeg');
}

async function toneMapToSdr(
  buffer: Buffer,
  metadata: Metadata,
  format: AvatarFormat,
  cicp: Cicp,
  primaries: Chromaticities,
  transfer: HdrTransfer,
  maxCllNits: number | null,
): Promise<AvatarImageBytes> {
  const wide = metadata.depth === 'ushort';
  const { data, info } = await openHdrSource(buffer, metadata, true)
    .toColourspace(wide ? 'rgb16' : 'srgb')
    .raw({ depth: wide ? 'ushort' : 'uchar' })
    .toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  if (channels < 3) throw new Error('unexpected channel count');
  const source = wide
    ? new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2)
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const maxCode = wide ? 65535 : 255;

  const narrowScale = wide ? 256 : 1;
  const decode = new Float32Array(maxCode + 1);
  for (let code = 0; code <= maxCode; code++) {
    const signal = cicp.fullRange
      ? code / maxCode
      : (code - 16 * narrowScale) / (219 * narrowScale);
    decode[code] =
      transfer === 'pq' ? pqToNits(signal) / HDR_REFERENCE_WHITE_NITS : hlgToSceneLinear(signal);
  }
  const encodeLut = new Uint8Array(65536);
  for (let index = 0; index < encodeLut.length; index++) {
    encodeLut[index] = Math.round(srgbEncode(index / 65535) * 255);
  }

  const sourceToXyz = rgbToXyz(primaries);
  const toBt709 = multiply(invert(rgbToXyz(BT709)), sourceToXyz);
  const [yr, yg, yb] = [sourceToXyz[3], sourceToXyz[4], sourceToXyz[5]];
  const peakNits =
    transfer === 'pq'
      ? Math.min(Math.max(maxCllNits ?? DEFAULT_HDR_PEAK_NITS, HDR_REFERENCE_WHITE_NITS), 10_000)
      : DEFAULT_HDR_PEAK_NITS;
  const peak = peakNits / HDR_REFERENCE_WHITE_NITS;

  const pixels = info.width * info.height;
  const out = Buffer.alloc(pixels * channels);
  for (let start = 0; start < pixels; start += PIXELS_PER_YIELD) {
    const end = Math.min(pixels, start + PIXELS_PER_YIELD);
    for (let pixel = start; pixel < end; pixel++) {
      const i = pixel * channels;
      let r = decode[source[i]!]!;
      let g = decode[source[i + 1]!]!;
      let b = decode[source[i + 2]!]!;
      if (transfer === 'hlg') {
        const ys = yr * r + yg * g + yb * b;
        const gain =
          (DEFAULT_HDR_PEAK_NITS * Math.pow(Math.max(ys, 0), 0.2)) / HDR_REFERENCE_WHITE_NITS;
        r *= gain;
        g *= gain;
        b *= gain;
      }
      const lr = Math.max(0, toBt709[0] * r + toBt709[1] * g + toBt709[2] * b);
      const lg = Math.max(0, toBt709[3] * r + toBt709[4] * g + toBt709[5] * b);
      const lb = Math.max(0, toBt709[6] * r + toBt709[7] * g + toBt709[8] * b);
      const max = Math.max(lr, lg, lb);
      const scale = max > 0 ? toneMapMax(max, peak) / max : 0;
      out[i] = encodeLut[Math.round(Math.min(lr * scale, 1) * 65535)]!;
      out[i + 1] = encodeLut[Math.round(Math.min(lg * scale, 1) * 65535)]!;
      out[i + 2] = encodeLut[Math.round(Math.min(lb * scale, 1) * 65535)]!;
      if (channels === 4)
        out[i + 3] = wide ? Math.round((source[i + 3]! * 255) / 65535) : source[i + 3]!;
    }
    if (end < pixels) await yieldToEventLoop();
  }
  return encode(
    getSharp()(out, { raw: { width: info.width, height: info.height, channels: channels as 3 | 4 } }),
    format,
  );
}

export async function toSdrAvatarImage(image: AvatarImageBytes): Promise<AvatarImageBytes> {
  const format = sniffFormat(image.buffer);
  if (!format) return image;
  const png =
    format === 'png'
      ? readPngHdrChunks(image.buffer)
      : { cicp: null, maxCllNits: null, animated: false };
  let metadata: Metadata;
  try {
    metadata = await getSharp()(image.buffer, { limitInputPixels: false }).metadata();
  } catch {
    if (hdrTransferOf(png.cicp)) {
      throwIpcError('INVALID_PARAMS', 'HDR avatar could not be converted to SDR');
    }
    return image;
  }
  const cicp = png.cicp ?? readIccCicp(metadata.icc);
  const transfer = hdrTransferOf(cicp);
  const gainMap = format === 'jpeg' && Boolean(metadata.gainMap);
  if (!transfer && !gainMap) return image;
  if ((metadata.pages ?? 1) > 1 || png.animated) {
    throwIpcError('INVALID_PARAMS', 'Animated HDR avatars cannot be converted to SDR');
  }
  if ((metadata.width ?? 0) * (metadata.height ?? 0) > HDR_MAX_INPUT_PIXELS) {
    throwIpcError('INVALID_PARAMS', 'HDR avatar dimensions exceed the conversion limit');
  }
  const primaries = cicp ? primariesFor(cicp.primaries) : null;
  if (transfer && !primaries) {
    throwIpcError('INVALID_PARAMS', 'HDR avatar declares unsupported colour primaries');
  }
  try {
    return transfer && cicp && primaries
      ? await toneMapToSdr(image.buffer, metadata, format, cicp, primaries, transfer, png.maxCllNits)
      : await dropGainMap(image.buffer, metadata);
  } catch {
    throwIpcError('INVALID_PARAMS', 'HDR avatar could not be converted to SDR');
  }
}
