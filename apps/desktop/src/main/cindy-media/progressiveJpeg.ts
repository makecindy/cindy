import type { Metadata } from 'sharp';
import { LARGE_IMAGE_FIT_EDGE, LARGE_IMAGE_MAX_PIXELS, LARGE_IMAGE_PIXELS } from '../../shared/composerImagePreview.js';

const MIN_LONG_EDGE_FOR_EIGHTH_SCALE = LARGE_IMAGE_FIT_EDGE * 9;
const MAX_QUANTIZED_DC_MAGNITUDE = 128 * 8 + 128;

class UnsupportedScan extends Error {}

function requireScan(ok: unknown): asserts ok {
  if (!ok) throw new UnsupportedScan();
}

export function isProgressive444(meta: Metadata) {
  return meta.format === 'jpeg' && meta.isProgressive && meta.depth === 'uchar' &&
    meta.chromaSubsampling === '4:4:4' && meta.space === 'srgb' && meta.channels === 3 &&
    !meta.hasProfile && (meta.orientation ?? 1) === 1;
}

function readHuffmanTables(segment: Uint8Array, tables: Map<number, Uint16Array>) {
  let offset = 0;
  while (offset < segment.length) {
    const id = segment[offset++];
    requireScan((id <= 3 || (id >= 16 && id <= 19)) && offset + 16 <= segment.length);
    const counts = segment.subarray(offset, offset + 16);
    offset += 16;
    if (id >= 16) {
      offset += counts.reduce((sum, count) => sum + count, 0);
      requireScan(offset <= segment.length);
      continue;
    }
    requireScan(!tables.has(id) && counts.some(count => count > 0));
    const lookup = new Uint16Array(1 << 16);
    let start = 0;
    for (let length = 1; length <= 16; length++) {
      const span = 1 << (16 - length);
      for (let n = 0; n < counts[length - 1]; n++) {
        const size = segment[offset++];
        requireScan(size <= 11 && start + span < lookup.length);
        lookup.fill((length << 8) | size, start, start + span);
        start += span;
      }
    }
    tables.set(id, lookup);
  }
}

function readFirstScan(bytes: Uint8Array, meta: Metadata) {
  const quantizers = new Map<number, number>();
  const tables = new Map<number, Uint16Array>();
  const channels: number[] = [];
  let offset = 2;
  requireScan(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9);
  while (offset + 4 <= bytes.length) {
    requireScan(bytes[offset] === 0xff);
    const marker = bytes[offset + 1];
    const length = bytes[offset + 2] * 256 + bytes[offset + 3];
    requireScan(length >= 2 && offset + length + 2 <= bytes.length);
    const segment = bytes.subarray(offset + 4, offset + length + 2);
    offset += length + 2;
    if (marker === 0xdb) {
      requireScan(segment.length % 65 === 0);
      for (let i = 0; i < segment.length; i += 65) {
        const id = segment[i];
        requireScan(id < 4 && !quantizers.has(id) && segment[i + 1] > 0);
        quantizers.set(id, segment[i + 1]);
      }
    } else if (marker === 0xc2) {
      requireScan(!channels.length && segment.length === 15 && segment[0] === 8 && segment[5] === 3 &&
        segment[1] * 256 + segment[2] === meta.height && segment[3] * 256 + segment[4] === meta.width);
      for (let i = 0; i < 3; i++) {
        requireScan(segment[6 + 3 * i] === i + 1 && segment[7 + 3 * i] === 0x11);
        channels.push(segment[8 + 3 * i]);
      }
    } else if (marker === 0xc4) {
      readHuffmanTables(segment, tables);
    } else if (marker === 0xda) {
      requireScan(channels.length === 3 && segment.length === 10 && segment[0] === 3 &&
        segment[7] === 0 && segment[8] === 0 && segment[9] === 0);
      const components = channels.map((id, i) => {
        requireScan(segment[1 + i * 2] === i + 1);
        const table = tables.get(segment[2 + i * 2] >> 4);
        const quantizer = quantizers.get(id);
        requireScan(table && quantizer);
        return { table, quantizer, predictor: 0 };
      });
      return { offset, components };
    } else if (marker === 0xee) {
      requireScan(segment.length >= 12 && String.fromCharCode(...segment.subarray(0, 5)) === 'Adobe' && segment[11] === 1);
    } else {
      requireScan((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe);
    }
  }
  throw new UnsupportedScan();
}

function clamp(value: number) {
  return Math.min(255, Math.max(0, value));
}

function decodeBlocks(bytes: Uint8Array, meta: Metadata) {
  const { offset, components } = readFirstScan(bytes, meta);
  let cursor = offset;
  let bits = 0;
  let buffered = 0;
  let padding = 0;

  function refill() {
    requireScan(cursor < bytes.length);
    const value = bytes[cursor++];
    if (value === 0xff) {
      if (bytes[cursor] === 0) cursor++;
      else {
        requireScan(++padding <= 2);
        cursor--;
      }
    }
    buffered = (buffered << 8) | value;
    bits += 8;
  }

  function dc(channel: typeof components[number]) {
    while (bits < 16) refill();
    const match = channel.table[(buffered >>> (bits - 16)) & 0xffff];
    requireScan(match);
    const size = match & 255;
    bits -= match >>> 8;
    while (bits < size) refill();
    bits -= size;
    const mask = (1 << size) - 1;
    const diff = (buffered >>> bits) & mask;
    channel.predictor += size && diff < (1 << (size - 1)) ? diff - mask : diff;
    const scaled = channel.predictor * channel.quantizer;
    requireScan(Math.abs(scaled) <= MAX_QUANTIZED_DC_MAGNITUDE);
    return clamp(128 + ((scaled + 4) >> 3));
  }

  const width = Math.floor(meta.width / 8);
  const height = Math.floor(meta.height / 8);
  const data = Buffer.alloc(width * height * 3);
  const [luma, blue, red] = components;
  let out = 0;
  for (let y = 0; y < meta.height; y += 8) {
    for (let x = 0; x < meta.width; x += 8) {
      const value = dc(luma);
      const cb = dc(blue) - 128;
      const cr = dc(red) - 128;
      if (y + 8 > meta.height || x + 8 > meta.width) continue;
      data[out++] = clamp(value + ((91881 * cr + 32768) >> 16));
      data[out++] = clamp(value + ((-22554 * cb - 46802 * cr + 32768) >> 16));
      data[out++] = clamp(value + ((116130 * cb + 32768) >> 16));
    }
  }
  const unused = bits - padding * 8;
  requireScan(unused >= 0 && unused < 8 && (buffered & ((1 << unused) - 1)) === (1 << unused) - 1);
  requireScan(bytes[cursor] === 0xff &&
    (bytes[cursor + 1] === 0xda || bytes[cursor + 1] === 0xc4));
  return { data, raw: { width, height, channels: 3 as const } };
}

export function progressiveJpegPreview(bytes: Uint8Array, meta: Metadata) {
  const pixels = meta.width * meta.height;
  if (!isProgressive444(meta) || pixels < LARGE_IMAGE_PIXELS || pixels > LARGE_IMAGE_MAX_PIXELS ||
      Math.max(meta.width, meta.height) < MIN_LONG_EDGE_FOR_EIGHTH_SCALE || Math.min(meta.width, meta.height) < 8) return null;
  try {
    return decodeBlocks(bytes, meta);
  } catch (error) {
    if (error instanceof UnsupportedScan) return null;
    throw error;
  }
}
