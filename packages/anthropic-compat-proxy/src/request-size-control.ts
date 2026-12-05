import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { RequestSizeError } from './request-size-errors.js';

export type WireFormat = 'responses' | 'anthropic' | 'chat';
export type ImageRouteInfo = {
  providerId?: string;
  modelId?: string;
  endpoint?: string;
  deniedMimeTypes?: string[];
};

export interface PreparedImage {
  bytes: Buffer;
  mimeType: string;
  width: number;
  height: number;
  changed: boolean;
  cacheKey: string;
}

export interface InlineImagePrepareInput {
  bytes: Buffer;
  mimeType: string;
  preserveDimensions?: boolean;
  route: ImageRouteInfo;
  signal: AbortSignal;
}

export interface InlineImagePreprocessor {
  prepare(input: InlineImagePrepareInput): Promise<PreparedImage | null>;
  tighten?(input: { bytes: Buffer; mimeType: string; route: ImageRouteInfo; maxBytes: number; signal: AbortSignal }): Promise<PreparedImage | null>;
}

interface EncodedPrepareHint {
  base64: Buffer;
  markValidated: () => void;
}

// Optional raw-base64 side-channel attached to prepare(input) objects created by
// controlRequestSize. Preprocessors that cache by raw base64 can inspect this before
// accessing the lazy `input.bytes` getter, avoiding base64 decode on cache hits while
// keeping `prepare` as the sole entry point for wrappers and spies.
const encodedPrepareHints = new WeakMap<object, EncodedPrepareHint>();
export function readInlineImageBase64Hint(input: InlineImagePrepareInput): EncodedPrepareHint | undefined {
  return encodedPrepareHints.get(input);
}

export const NOOP_IMAGE_PREPROCESSOR: InlineImagePreprocessor = {
  async prepare() { return null; },
};

export interface RequestSizePolicy {
  triggerBytes?: number;
  targetBytes?: number;
  triggerImages?: number;
  targetImages?: number;
  modelFamily?: 'gpt' | 'claude' | 'other';
  route?: ImageRouteInfo;
  preprocessor?: InlineImagePreprocessor;
  singleImageMaxBytes?: number;
  signal?: AbortSignal;
  reason?: string;
  allowRemoval?: boolean;
  /** Optional already-parsed body matching `body`; never mutated in place. */
  parsedBody?: unknown;
}

export interface RequestSizeResult {
  /** Parsed projection of the returned bytes, for downstream routing/transforms. */
  parsedBody?: unknown;
  body: Buffer;
  changed: boolean;
  originalBytes: number;
  bytes: number;
  removedImages: number;
  imageCount: number;
  reason: string;
}

const MiB = 1024 * 1024;
/**
 * Hard ceiling for one model request's final wire body.
 *
 * Deliberately below the historical 32 MiB ingress guard: a body that large can
 * spend the whole request timeout uploading, and a text-only body cannot be shrunk
 * by attachment recovery. 16 MiB keeps the observed working size as headroom.
 * Override with `XDT_REQUEST_MAX_BYTES`; see docs/dev-rules/media-storage-and-protocols.md.
 */
export const DEFAULT_REQUEST_SIZE_TRIGGER = 16 * MiB;
export const REQUEST_SIZE_MAX_BYTES_ENV = 'XDT_REQUEST_MAX_BYTES';
export const REQUEST_TEXT_TOO_LARGE_MESSAGE = 'REQUEST_TEXT_TOO_LARGE';
/** Smallest accepted override (1 MiB), independent of the 4 MiB quick path. */
const MINIMUM_REQUEST_SIZE_BYTES = 1 * MiB;

/** Validate the hidden request-size override; invalid values keep the default. */
export function resolveRequestSizeBytes(value: string | undefined): number {
  const parsed = Number(value);
  // Below 1 MiB the cap would reject ordinary requests, so treat it as invalid.
  return Number.isFinite(parsed) && parsed >= MINIMUM_REQUEST_SIZE_BYTES
    ? Math.floor(parsed)
    : DEFAULT_REQUEST_SIZE_TRIGGER;
}

/** A text-only request that cannot be made smaller without dropping context. */
export class RequestTextTooLargeError extends Error {
  readonly code = 'request_text_too_large';

  constructor(readonly bytes: number, readonly limitBytes: number) {
    super(REQUEST_TEXT_TOO_LARGE_MESSAGE);
    this.name = 'RequestTextTooLargeError';
  }
}

export function isRequestTextTooLargeError(error: unknown): error is RequestTextTooLargeError {
  return error instanceof RequestTextTooLargeError
    || (error instanceof Error && error.message === REQUEST_TEXT_TOO_LARGE_MESSAGE);
}
export const DEFAULT_REQUEST_SIZE_TARGET = 14 * MiB;
export const DEFAULT_QUICK_PATH_BYTES = 4 * MiB;

const YIELD_MIN_BODY_BYTES = 1 * MiB;
const YIELD_SLICE_MS = 8;
const nativeSetImmediate = globalThis.setImmediate;

const TYPE_KEY_BYTES = Buffer.from('"type"');
const MEDIA_MARKER_VALUES = [
  Buffer.from('"input_image"'),
  Buffer.from('"input_file"'),
  Buffer.from('"image"'),
  Buffer.from('"document"'),
  Buffer.from('"image_url"'),
];
const MEDIA_MARKER_RE = /"type"\s*:\s*"(?:input_image|input_file|image|document|image_url)"/;
const EMPTY_JSON_STRING = Buffer.from('""');

// Precomputed lookup table for strict base64 characters [A-Za-z0-9+/].
const STRICT_BASE64_LUT = new Uint8Array(256);
for (let c = 0x41; c <= 0x5a; c++) STRICT_BASE64_LUT[c] = 1;
for (let c = 0x61; c <= 0x7a; c++) STRICT_BASE64_LUT[c] = 1;
for (let c = 0x30; c <= 0x39; c++) STRICT_BASE64_LUT[c] = 1;
STRICT_BASE64_LUT[0x2b] = 1; // '+'
STRICT_BASE64_LUT[0x2f] = 1; // '/'

// Cache a single ASCII base64 Buffer per PreparedImage instance (whose 4/3-size
// representation is charged to the preprocessor's 64 MiB byte budget); freed
// automatically when the image is evicted from the preprocessor's LRU cache.
const preparedBase64Cache = new WeakMap<PreparedImage, Buffer>();
function getPreparedEncodedBuffer(item: PreparedImage): Buffer {
  let cached = preparedBase64Cache.get(item);
  if (cached === undefined) {
    cached = Buffer.from(item.bytes.toString('base64'), 'ascii');
    preparedBase64Cache.set(item, cached);
  }
  return cached;
}

const BLOCK_B64_SENTINEL = '__CINDY_BASE64_PAYLOAD_SENTINEL__';

function serializeMediaBlockWithBase64(
  block: Record<string, unknown>,
  format: WireFormat,
  mimeType: string,
  encodedBuf: Buffer,
  populateBlock: boolean,
): Buffer {
  const applyValue = (value: string) => {
    if (format === 'anthropic' && record(block.source)) {
      block.source.data = value;
      block.source.media_type = mimeType;
    } else if (format === 'chat') {
      const url = `data:${mimeType};base64,${value}`;
      if (record(block.image_url)) block.image_url.url = url;
      else block.image_url = url;
    } else if (format === 'responses') {
      block[block.type === 'input_file' ? 'file_data' : 'image_url'] = `data:${mimeType};base64,${value}`;
    }
  };
  applyValue(BLOCK_B64_SENTINEL);
  const template = JSON.stringify(block);
  const firstIdx = template.indexOf(BLOCK_B64_SENTINEL);
  if (firstIdx !== -1 && template.indexOf(BLOCK_B64_SENTINEL, firstIdx + BLOCK_B64_SENTINEL.length) === -1) {
    if (populateBlock) applyValue(encodedBuf.toString('ascii'));
    const prefix = Buffer.from(template.slice(0, firstIdx), 'utf8');
    const suffix = Buffer.from(template.slice(firstIdx + BLOCK_B64_SENTINEL.length), 'utf8');
    return Buffer.concat([prefix, encodedBuf, suffix], prefix.length + encodedBuf.length + suffix.length);
  }
  applyValue(encodedBuf.toString('ascii'));
  return Buffer.from(JSON.stringify(block), 'utf8');
}

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x0b || byte === 0x0c;
}

function bufferStartsWithAt(buf: Buffer, offset: number, needle: Buffer): boolean {
  const end = offset + needle.length;
  if (end > buf.length) return false;
  for (let i = 0; i < needle.length; i++) {
    if (buf[offset + i] !== needle[i]) return false;
  }
  return true;
}

/** Cheap conservative hint; positive matches still go through the schema-aware scanner.
 * Keep legacy inline documents/files eligible for recovery as well as images.
 */
export function hasRequestMediaMarkers(body: Buffer): boolean {
  const len = body.length;
  let pos = 0;
  while (pos < len) {
    const idx = body.indexOf(TYPE_KEY_BYTES, pos);
    if (idx === -1) return false;
    let p = idx + TYPE_KEY_BYTES.length;
    while (p < len && isAsciiWhitespace(body[p])) p++;
    if (p < len && body[p] >= 0x80) {
      if (MEDIA_MARKER_RE.test(body.toString('utf8', idx, Math.min(len, idx + 64)))) return true;
      pos = idx + TYPE_KEY_BYTES.length;
      continue;
    }
    if (p < len && body[p] === 0x3a) { // ':'
      p++;
      while (p < len && isAsciiWhitespace(body[p])) p++;
      if (p < len && body[p] >= 0x80) {
        if (MEDIA_MARKER_RE.test(body.toString('utf8', idx, Math.min(len, idx + 64)))) return true;
        pos = idx + TYPE_KEY_BYTES.length;
        continue;
      }
      if (p < len && body[p] === 0x22) { // '"'
        for (const marker of MEDIA_MARKER_VALUES) {
          if (bufferStartsWithAt(body, p, marker)) return true;
        }
      }
    }
    pos = idx + TYPE_KEY_BYTES.length;
  }
  return false;
}

interface StringRange {
  start: number;
  end: number;
  hasEscape: boolean;
}

interface MediaCandidate {
  byteStart: number;
  byteEnd: number;
  valueStart: number;
  valueEnd: number;
  rawBuf: Buffer;
  allowEmpty: boolean;
  mimeType: string;
  textType: 'text' | 'input_text';
  assistantCount: number;
  preserveDimensions?: boolean;
  path: Array<string | number>;
}

interface ScannedFormatResult {
  candidates: MediaCandidate[];
  assistantCount: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isImageMimeType(mimeType: string): boolean {
  return mimeType.startsWith('image/');
}

function base64Padding(buf: Buffer): number {
  const len = buf.length;
  if (len >= 2 && buf[len - 1] === 0x3d && buf[len - 2] === 0x3d) return 2;
  if (len >= 1 && buf[len - 1] === 0x3d) return 1;
  return 0;
}

function isStrictBase64Buffer(buf: Buffer, allowEmpty: boolean): boolean {
  const len = buf.length;
  const pad = base64Padding(buf);
  const end = len - pad;
  if (!allowEmpty && end === 0) return false;
  for (let i = 0; i < end; i++) {
    if (STRICT_BASE64_LUT[buf[i]] === 0) return false;
  }
  return true;
}

/**
 * Validate and decode a non-empty multiple-of-4 strict base64 buffer in one native pass.
 * Returns null if any byte outside [A-Za-z0-9+/] (or misplaced '=') is present.
 * Node's base64 decoder accepts '-' and '_' (base64url) and ignores invalid bytes while
 * stopping at '=', so rejecting '-'/'_' via SIMD memchr and verifying exact decoded byte
 * length is mathematically equivalent to strict [A-Za-z0-9+/] validation.
 */
function tryDecodeStrictBase64(buf: Buffer): Buffer | null {
  const len = buf.length;
  if (len === 0 || (len & 3) !== 0) return null;
  const pad = base64Padding(buf);
  if (buf.indexOf(0x2d) !== -1 || buf.indexOf(0x5f) !== -1) return null;
  const decoded = Buffer.from(buf.toString('latin1'), 'base64');
  const expected = (len / 4) * 3 - pad;
  if (decoded.length !== expected) return null;
  return decoded;
}

function decodeBase64Buffer(buf: Buffer): Buffer {
  if (buf.length === 0 || (buf.length & 3) !== 0) throw new Error('invalid image base64');
  const decoded = tryDecodeStrictBase64(buf);
  if (!decoded) throw new Error('invalid image base64');
  return decoded;
}

function startsWithHttpPrefix(buf: Buffer): boolean {
  if (buf.length < 7) return false;
  if ((buf[0] | 0x20) !== 0x68 || (buf[1] | 0x20) !== 0x74 || (buf[2] | 0x20) !== 0x74 || (buf[3] | 0x20) !== 0x70) return false;
  if (buf[4] === 0x3a && buf[5] === 0x2f && buf[6] === 0x2f) return true;
  return buf.length >= 8 && (buf[4] | 0x20) === 0x73 && buf[5] === 0x3a && buf[6] === 0x2f && buf[7] === 0x2f;
}

function startsWithDataPrefix(buf: Buffer): boolean {
  return buf.length >= 6
    && (buf[0] | 0x20) === 0x64
    && (buf[1] | 0x20) === 0x61
    && (buf[2] | 0x20) === 0x74
    && (buf[3] | 0x20) === 0x61
    && buf[4] === 0x3a;
}

function extractRawMediaCandidate(
  body: Buffer,
  range: StringRange,
  defaultMimeType: string,
  textType: 'text' | 'input_text',
): { rawBuf: Buffer; allowEmpty: boolean; mimeType: string; textType: 'text' | 'input_text' } | null {
  let content: Buffer;
  if (!range.hasEscape) {
    content = body.subarray(range.start + 1, range.end - 1);
  } else {
    const decoded = JSON.parse(body.toString('utf8', range.start, range.end)) as string;
    content = Buffer.from(decoded, 'utf8');
  }
  if (startsWithHttpPrefix(content)) return null;
  if (startsWithDataPrefix(content)) {
    const searchEnd = Math.min(content.length, 2049);
    const comma = content.subarray(0, searchEnd).indexOf(0x2c); // ','
    if (comma < 5 || comma > 2048) return null;
    const header = /^data:([\w.+/-]+);base64$/i.exec(content.toString('utf8', 0, comma));
    if (!header) return null;
    return {
      rawBuf: content.subarray(comma + 1),
      allowEmpty: true,
      mimeType: header[1],
      textType,
    };
  }
  return {
    rawBuf: content,
    allowEmpty: false,
    mimeType: defaultMimeType,
    textType,
  };
}

/**
 * Single-pass UTF-8 Buffer JSON scanner that validates JSON syntax and extracts only
 * media block byte ranges without materializing the full UTF-8 string or JSON AST.
 */
class BufferJsonMediaScanner {
  private offset = 0;
  private readonly len: number;

  constructor(private readonly buf: Buffer) {
    this.len = buf.length;
  }

  scan(formats: readonly WireFormat[]): Map<WireFormat, ScannedFormatResult> {
    const results = new Map<WireFormat, ScannedFormatResult>();
    for (const format of formats) {
      results.set(format, { candidates: [], assistantCount: 0 });
    }
    const wantInput = formats.includes('responses');
    const messageFormats = formats.filter(f => f !== 'responses');
    const wantMessages = messageFormats.length > 0;

    this.ws();
    if (this.offset >= this.len) throw new Error('invalid JSON value');
    if (this.buf[this.offset] !== 0x7b) {
      this.skipValue();
      this.ws();
      if (this.offset !== this.len) throw new Error('invalid JSON tail');
      return results;
    }

    this.offset++; // '{'
    this.ws();
    if (this.offset < this.len && this.buf[this.offset] === 0x7d) {
      this.offset++;
      this.ws();
      if (this.offset !== this.len) throw new Error('invalid JSON tail');
      return results;
    }

    const pathStack: Array<string | number> = [];
    while (this.offset < this.len) {
      this.ws();
      const keyRange = this.readStringRange();
      this.ws();
      if (this.offset >= this.len || this.buf[this.offset++] !== 0x3a) throw new Error('invalid JSON object');
      const key = this.decodeKeyIfShort(keyRange, 8);
      if (wantInput && key === 'input') {
        const entry = results.get('responses')!;
        entry.candidates.length = 0;
        entry.assistantCount = 0;
        const state = { count: 0 };
        pathStack.push('input');
        this.scanTopArray('responses', entry.candidates, state, pathStack);
        pathStack.pop();
        entry.assistantCount = state.count;
      } else if (wantMessages && key === 'messages') {
        if (messageFormats.length === 1) {
          const fmt = messageFormats[0];
          const entry = results.get(fmt)!;
          entry.candidates.length = 0;
          entry.assistantCount = 0;
          const state = { count: 0 };
          pathStack.push('messages');
          this.scanTopArray(fmt, entry.candidates, state, pathStack);
          pathStack.pop();
          entry.assistantCount = state.count;
        } else {
          const valueStart = this.offset;
          let valueEnd = valueStart;
          for (const fmt of messageFormats) {
            this.offset = valueStart;
            const entry = results.get(fmt)!;
            entry.candidates.length = 0;
            entry.assistantCount = 0;
            const state = { count: 0 };
            pathStack.push('messages');
            this.scanTopArray(fmt, entry.candidates, state, pathStack);
            pathStack.pop();
            entry.assistantCount = state.count;
            valueEnd = this.offset;
          }
          this.offset = valueEnd;
        }
      } else {
        this.skipValue();
      }
      this.ws();
      if (this.offset >= this.len) throw new Error('invalid JSON object delimiter');
      const delimiter = this.buf[this.offset++];
      if (delimiter === 0x7d) break;
      if (delimiter !== 0x2c) throw new Error('invalid JSON object delimiter');
    }

    this.ws();
    if (this.offset !== this.len) throw new Error('invalid JSON tail');
    return results;
  }

  private scanTopArray(
    format: WireFormat,
    out: MediaCandidate[],
    assistants: { count: number },
    pathStack: Array<string | number>,
  ): void {
    this.ws();
    if (this.offset >= this.len) throw new Error('invalid JSON value');
    if (this.buf[this.offset] !== 0x5b) {
      this.skipValue();
      return;
    }
    this.offset++;
    this.ws();
    if (this.offset < this.len && this.buf[this.offset] === 0x5d) {
      this.offset++;
      return;
    }
    let index = 0;
    while (this.offset < this.len) {
      pathStack.push(index);
      this.walkValue(format, out, assistants, pathStack);
      pathStack.pop();
      index++;
      this.ws();
      if (this.offset >= this.len) throw new Error('invalid JSON array delimiter');
      const delimiter = this.buf[this.offset++];
      if (delimiter === 0x5d) break;
      if (delimiter !== 0x2c) throw new Error('invalid JSON array delimiter');
    }
  }

  private walkValue(
    format: WireFormat,
    out: MediaCandidate[],
    assistants: { count: number },
    pathStack: Array<string | number>,
  ): void {
    this.ws();
    if (this.offset >= this.len) throw new Error('invalid JSON value');
    const ch = this.buf[this.offset];
    if (ch === 0x7b) {
      this.walkObject(format, out, assistants, pathStack);
      return;
    }
    if (ch === 0x5b) {
      this.offset++;
      this.ws();
      if (this.offset < this.len && this.buf[this.offset] === 0x5d) {
        this.offset++;
        return;
      }
      let index = 0;
      while (this.offset < this.len) {
        pathStack.push(index);
        this.walkValue(format, out, assistants, pathStack);
        pathStack.pop();
        index++;
        this.ws();
        if (this.offset >= this.len) throw new Error('invalid JSON array delimiter');
        const delimiter = this.buf[this.offset++];
        if (delimiter === 0x5d) break;
        if (delimiter !== 0x2c) throw new Error('invalid JSON array delimiter');
      }
      return;
    }
    this.skipValue();
  }

  private walkObject(
    format: WireFormat,
    out: MediaCandidate[],
    assistants: { count: number },
    pathStack: Array<string | number>,
  ): void {
    const byteStart = this.offset;
    this.offset++; // '{'
    this.ws();
    if (this.offset < this.len && this.buf[this.offset] === 0x7d) {
      this.offset++;
      return;
    }

    const occurrenceStartIdx = out.length;
    const assistantCountBefore = assistants.count;
    let objectType: string | undefined;
    let role: string | undefined;
    let imageUrlStr: StringRange | undefined;
    let imageUrlNestedUrlStr: StringRange | undefined;
    let fileDataStr: StringRange | undefined;
    let sourceType: string | undefined;
    let sourceDataStr: StringRange | undefined;
    let sourceMediaType: string | undefined;

    while (this.offset < this.len) {
      this.ws();
      const keyRange = this.readStringRange();
      this.ws();
      if (this.offset >= this.len || this.buf[this.offset++] !== 0x3a) throw new Error('invalid JSON object');
      const key = this.decodeKeyIfShort(keyRange, 9);

      if (key === 'type') {
        objectType = this.readShortStringOrSkip(32);
      } else if (key === 'role') {
        role = this.readShortStringOrSkip(32);
      } else if (key === 'content' || key === 'output' || key === 'input') {
        pathStack.push(key);
        this.walkValue(format, out, assistants, pathStack);
        pathStack.pop();
      } else if (key === 'image_url' && (format === 'responses' || format === 'chat')) {
        this.ws();
        if (this.offset >= this.len) throw new Error('invalid JSON value');
        const ch = this.buf[this.offset];
        if (ch === 0x22) {
          imageUrlStr = this.readStringRange();
          imageUrlNestedUrlStr = undefined;
        } else if (ch === 0x7b && format === 'chat') {
          imageUrlStr = undefined;
          imageUrlNestedUrlStr = this.readChatImageUrlObject();
        } else {
          imageUrlStr = undefined;
          imageUrlNestedUrlStr = undefined;
          this.skipValue();
        }
      } else if (key === 'file_data' && format === 'responses') {
        this.ws();
        if (this.offset < this.len && this.buf[this.offset] === 0x22) {
          fileDataStr = this.readStringRange();
        } else {
          fileDataStr = undefined;
          this.skipValue();
        }
      } else if (key === 'source' && format === 'anthropic') {
        this.ws();
        if (this.offset < this.len && this.buf[this.offset] === 0x7b) {
          const src = this.readAnthropicSourceObject();
          sourceType = src.type;
          sourceDataStr = src.data;
          sourceMediaType = src.mediaType;
        } else {
          sourceType = undefined;
          sourceDataStr = undefined;
          sourceMediaType = undefined;
          this.skipValue();
        }
      } else {
        this.skipValue();
      }

      this.ws();
      if (this.offset >= this.len) throw new Error('invalid JSON object delimiter');
      const delimiter = this.buf[this.offset++];
      if (delimiter === 0x7d) break;
      if (delimiter !== 0x2c) throw new Error('invalid JSON object delimiter');
    }

    const byteEnd = this.offset;
    const isAssistant = role === 'assistant'
      || (format === 'responses' && (objectType === 'reasoning' || objectType === 'function_call' || objectType === 'custom_tool_call'));
    if (isAssistant) {
      assistants.count++;
      for (let i = occurrenceStartIdx; i < out.length; i++) {
        out[i].assistantCount++;
      }
    }

    // Tool-returned screenshots can carry a pixel-to-input coordinate mapping.
    // Mark descendants after parsing so the order of type/role and content is irrelevant.
    if (role === 'tool' || objectType === 'tool_result' || objectType === 'function_call_output' || objectType === 'custom_tool_call_output') {
      for (let i = occurrenceStartIdx; i < out.length; i++) out[i].preserveDimensions = true;
    }

    let sourceRange: StringRange | undefined;
    let defaultMimeType = 'application/octet-stream';
    const textType: 'text' | 'input_text' = format === 'responses' ? 'input_text' : 'text';
    if (format === 'responses' && objectType === 'input_image') {
      sourceRange = imageUrlStr;
    } else if (format === 'responses' && objectType === 'input_file') {
      sourceRange = fileDataStr;
    } else if (format === 'chat' && objectType === 'image_url') {
      sourceRange = imageUrlNestedUrlStr ?? imageUrlStr;
    } else if (format === 'anthropic' && (objectType === 'image' || objectType === 'document')) {
      if (sourceType === 'base64') {
        sourceRange = sourceDataStr;
        if (sourceMediaType !== undefined) defaultMimeType = sourceMediaType;
      }
    }

    if (sourceRange) {
      const candidate = extractRawMediaCandidate(this.buf, sourceRange, defaultMimeType, textType);
      if (candidate) {
        const entry: MediaCandidate = {
          byteStart,
          byteEnd,
          valueStart: sourceRange.start,
          valueEnd: sourceRange.end,
          ...candidate,
          assistantCount: assistantCountBefore + (isAssistant ? 1 : 0),
          path: pathStack.slice(),
        };
        if (occurrenceStartIdx === out.length) out.push(entry);
        else out.splice(occurrenceStartIdx, 0, entry);
      }
    }
  }

  private readChatImageUrlObject(): StringRange | undefined {
    this.offset++; // '{'
    this.ws();
    if (this.offset < this.len && this.buf[this.offset] === 0x7d) {
      this.offset++;
      return undefined;
    }
    let urlRange: StringRange | undefined;
    while (this.offset < this.len) {
      this.ws();
      const keyRange = this.readStringRange();
      this.ws();
      if (this.offset >= this.len || this.buf[this.offset++] !== 0x3a) throw new Error('invalid JSON object');
      const key = this.decodeKeyIfShort(keyRange, 3);
      if (key === 'url') {
        this.ws();
        if (this.offset < this.len && this.buf[this.offset] === 0x22) {
          urlRange = this.readStringRange();
        } else {
          urlRange = undefined;
          this.skipValue();
        }
      } else {
        this.skipValue();
      }
      this.ws();
      if (this.offset >= this.len) throw new Error('invalid JSON object delimiter');
      const delimiter = this.buf[this.offset++];
      if (delimiter === 0x7d) break;
      if (delimiter !== 0x2c) throw new Error('invalid JSON object delimiter');
    }
    return urlRange;
  }

  private readAnthropicSourceObject(): { type?: string; data?: StringRange; mediaType?: string } {
    this.offset++; // '{'
    this.ws();
    if (this.offset < this.len && this.buf[this.offset] === 0x7d) {
      this.offset++;
      return {};
    }
    let type: string | undefined;
    let data: StringRange | undefined;
    let mediaType: string | undefined;
    while (this.offset < this.len) {
      this.ws();
      const keyRange = this.readStringRange();
      this.ws();
      if (this.offset >= this.len || this.buf[this.offset++] !== 0x3a) throw new Error('invalid JSON object');
      const key = this.decodeKeyIfShort(keyRange, 10);
      if (key === 'type') {
        type = this.readShortStringOrSkip(32);
      } else if (key === 'data') {
        this.ws();
        if (this.offset < this.len && this.buf[this.offset] === 0x22) {
          data = this.readStringRange();
        } else {
          data = undefined;
          this.skipValue();
        }
      } else if (key === 'media_type') {
        mediaType = this.readShortStringOrSkip(256);
      } else {
        this.skipValue();
      }
      this.ws();
      if (this.offset >= this.len) throw new Error('invalid JSON object delimiter');
      const delimiter = this.buf[this.offset++];
      if (delimiter === 0x7d) break;
      if (delimiter !== 0x2c) throw new Error('invalid JSON object delimiter');
    }
    return { type, data, mediaType };
  }

  private ws(): void {
    while (this.offset < this.len && isAsciiWhitespace(this.buf[this.offset])) this.offset++;
  }

  private readStringRange(): StringRange {
    const start = this.offset;
    if (start >= this.len || this.buf[start] !== 0x22) throw new Error('invalid JSON value');
    let p = start + 1;
    let hasEscape = false;
    while (p < this.len) {
      const q = this.buf.indexOf(0x22, p);
      if (q === -1) throw new Error('unterminated JSON string');
      if (this.buf[q - 1] !== 0x5c) {
        if (!hasEscape && q > start + 1 && this.buf.subarray(start + 1, q).indexOf(0x5c) !== -1) {
          hasEscape = true;
        }
        this.offset = q + 1;
        return { start, end: q + 1, hasEscape };
      }
      hasEscape = true;
      let bs = q - 1;
      while (bs > start && this.buf[bs] === 0x5c) bs--;
      if (((q - 1 - bs) & 1) === 0) {
        this.offset = q + 1;
        return { start, end: q + 1, hasEscape };
      }
      p = q + 1;
    }
    throw new Error('unterminated JSON string');
  }

  private skipStringFast(): void {
    const start = this.offset;
    let p = start + 1;
    while (p < this.len) {
      const q = this.buf.indexOf(0x22, p);
      if (q === -1) throw new Error('unterminated JSON string');
      if (this.buf[q - 1] !== 0x5c) {
        this.offset = q + 1;
        return;
      }
      let bs = q - 1;
      while (bs > start && this.buf[bs] === 0x5c) bs--;
      if (((q - 1 - bs) & 1) === 0) {
        this.offset = q + 1;
        return;
      }
      p = q + 1;
    }
    throw new Error('unterminated JSON string');
  }

  private decodeKeyIfShort(range: StringRange, maxLen: number): string | null {
    if (!range.hasEscape) {
      const contentLen = range.end - range.start - 2;
      if (contentLen > maxLen) return null;
      return this.buf.toString('utf8', range.start + 1, range.end - 1);
    }
    if (range.end - range.start - 2 > maxLen * 6) return null;
    const decoded = JSON.parse(this.buf.toString('utf8', range.start, range.end)) as string;
    return decoded.length <= maxLen ? decoded : null;
  }

  private readShortStringOrSkip(maxLen: number): string | undefined {
    this.ws();
    if (this.offset >= this.len) throw new Error('invalid JSON value');
    if (this.buf[this.offset] !== 0x22) {
      this.skipValue();
      return undefined;
    }
    const range = this.readStringRange();
    if (!range.hasEscape) {
      if (range.end - range.start - 2 > maxLen) return undefined;
      return this.buf.toString('utf8', range.start + 1, range.end - 1);
    }
    if (range.end - range.start - 2 > maxLen * 6) return undefined;
    const decoded = JSON.parse(this.buf.toString('utf8', range.start, range.end)) as string;
    return decoded.length <= maxLen ? decoded : undefined;
  }

  private skipValue(): void {
    this.ws();
    if (this.offset >= this.len) throw new Error('invalid JSON value');
    const ch = this.buf[this.offset];
    if (ch === 0x22) { this.skipStringFast(); return; }
    if (ch === 0x7b) {
      this.offset++;
      this.ws();
      if (this.offset < this.len && this.buf[this.offset] === 0x7d) { this.offset++; return; }
      while (this.offset < this.len) {
        this.ws();
        if (this.offset >= this.len || this.buf[this.offset] !== 0x22) throw new Error('invalid JSON object');
        this.skipStringFast();
        this.ws();
        if (this.offset >= this.len || this.buf[this.offset++] !== 0x3a) throw new Error('invalid JSON object');
        this.skipValue();
        this.ws();
        if (this.offset >= this.len) throw new Error('invalid JSON object delimiter');
        const delimiter = this.buf[this.offset++];
        if (delimiter === 0x7d) return;
        if (delimiter !== 0x2c) throw new Error('invalid JSON object delimiter');
      }
      throw new Error('invalid JSON object delimiter');
    }
    if (ch === 0x5b) {
      this.offset++;
      this.ws();
      if (this.offset < this.len && this.buf[this.offset] === 0x5d) { this.offset++; return; }
      while (this.offset < this.len) {
        this.skipValue();
        this.ws();
        if (this.offset >= this.len) throw new Error('invalid JSON array delimiter');
        const delimiter = this.buf[this.offset++];
        if (delimiter === 0x5d) return;
        if (delimiter !== 0x2c) throw new Error('invalid JSON array delimiter');
      }
      throw new Error('invalid JSON array delimiter');
    }
    this.skipPrimitive();
  }

  private skipPrimitive(): void {
    const o = this.offset;
    const ch = this.buf[o];
    if (ch === 0x74) { // true
      if (o + 4 <= this.len && this.buf[o + 1] === 0x72 && this.buf[o + 2] === 0x75 && this.buf[o + 3] === 0x65) {
        this.offset = o + 4;
        return;
      }
      throw new Error('invalid JSON value');
    }
    if (ch === 0x66) { // false
      if (o + 5 <= this.len && this.buf[o + 1] === 0x61 && this.buf[o + 2] === 0x6c && this.buf[o + 3] === 0x73 && this.buf[o + 4] === 0x65) {
        this.offset = o + 5;
        return;
      }
      throw new Error('invalid JSON value');
    }
    if (ch === 0x6e) { // null
      if (o + 4 <= this.len && this.buf[o + 1] === 0x75 && this.buf[o + 2] === 0x6c && this.buf[o + 3] === 0x6c) {
        this.offset = o + 4;
        return;
      }
      throw new Error('invalid JSON value');
    }
    let p = o;
    if (this.buf[p] === 0x2d) p++;
    if (p >= this.len) throw new Error('invalid JSON value');
    const firstDigit = this.buf[p];
    if (firstDigit === 0x30) {
      p++;
    } else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
      p++;
      while (p < this.len && this.buf[p] >= 0x30 && this.buf[p] <= 0x39) p++;
    } else {
      throw new Error('invalid JSON value');
    }
    if (p < this.len && this.buf[p] === 0x2e) {
      p++;
      if (p >= this.len || this.buf[p] < 0x30 || this.buf[p] > 0x39) throw new Error('invalid JSON value');
      while (p < this.len && this.buf[p] >= 0x30 && this.buf[p] <= 0x39) p++;
    }
    if (p < this.len && (this.buf[p] === 0x65 || this.buf[p] === 0x45)) {
      p++;
      if (p < this.len && (this.buf[p] === 0x2b || this.buf[p] === 0x2d)) p++;
      if (p >= this.len || this.buf[p] < 0x30 || this.buf[p] > 0x39) throw new Error('invalid JSON value');
      while (p < this.len && this.buf[p] >= 0x30 && this.buf[p] <= 0x39) p++;
    }
    this.offset = p;
  }
}

/** Count actual wire images (including translated protocols), without decoding their bytes. */
export function countInlineRequestImages(body: Buffer, format?: WireFormat): number {
  if (!hasRequestMediaMarkers(body)) return 0;
  try {
    const formats: WireFormat[] = format ? [format] : ['responses', 'anthropic', 'chat'];
    const scanned = new BufferJsonMediaScanner(body).scan(formats);
    let count = 0;
    for (const wire of formats) {
      for (const candidate of scanned.get(wire)?.candidates ?? []) {
        if (isImageMimeType(candidate.mimeType) && isStrictBase64Buffer(candidate.rawBuf, candidate.allowEmpty)) {
          count++;
        }
      }
    }
    return count;
  } catch { return 0; } // A malformed body has no reliably identifiable image blocks.
}

function familyLimit(family: RequestSizePolicy['modelFamily']): { trigger: number; keep: number } | undefined {
  if (family === 'gpt') return { trigger: 50, keep: 22 };
  if (family === 'claude') return { trigger: 100, keep: 44 };
  return undefined;
}

export type RequestSizeBudget = Pick<RequestSizePolicy, 'triggerBytes' | 'targetBytes' | 'triggerImages' | 'targetImages' | 'singleImageMaxBytes'>;

export function requestSizeModelFamily(model = ''): NonNullable<RequestSizePolicy['modelFamily']> {
  const value = model.toLowerCase();
  return /(?:^|[/_-])(?:gpt|o[1-9]|codex)(?:[/_.-]|$)/.test(value)
    ? 'gpt' : value.includes('claude') ? 'claude' : 'other';
}

/** Merge at completion too: concurrent successful retries cannot loosen a rule. */
export function mergeRequestSizeBudgets(previous: RequestSizeBudget = {}, next: RequestSizeBudget): RequestSizeBudget {
  const merged = { ...previous };
  for (const key of ['triggerBytes', 'targetBytes', 'triggerImages', 'targetImages', 'singleImageMaxBytes'] as const) {
    if (next[key] !== undefined) merged[key] = Math.min(previous[key] ?? Infinity, next[key]);
  }
  return merged;
}

/** The retry and all later requests replay this same rule; there is no forced-cut mode. */
export function requestSizeBudgetAfterRejection(
  previous: RequestSizeBudget | undefined, error: RequestSizeError,
  actual: { bytes: number; images: number }, modelFamily: RequestSizePolicy['modelFamily'],
): RequestSizeBudget {
  const next: RequestSizeBudget = {};
  if (error.kind === 'single-image-too-large') {
    if (error.limitBytes !== undefined) next.singleImageMaxBytes = error.limitBytes;
  } else {
    if (error.kind === 'request-too-large' || error.limitBytes !== undefined) {
      // A gateway can advertise 100 MB while rejecting a 14 MiB request.
      // Only a limit below the rejected quantity explains this rejection;
      // otherwise derive the unknown-limit rule from the actual wire bytes.
      const limit = error.limitBytes !== undefined && error.limitBytes < actual.bytes
        ? error.limitBytes : Math.floor(actual.bytes * 0.44);
      next.triggerBytes = Math.max(1, Math.min(DEFAULT_REQUEST_SIZE_TRIGGER, previous?.triggerBytes ?? Infinity, limit));
      next.targetBytes = Math.max(1, Math.min(DEFAULT_REQUEST_SIZE_TARGET, previous?.targetBytes ?? Infinity, Math.floor(next.triggerBytes * 0.44)));
    }
    if (error.kind === 'image-count' || error.limitCount !== undefined) {
      const family = familyLimit(modelFamily);
      const limit = error.limitCount !== undefined && error.limitCount < actual.images
        ? error.limitCount : Math.floor(actual.images * 0.44);
      next.triggerImages = Math.min(family?.trigger ?? Infinity, previous?.triggerImages ?? Infinity, limit);
      next.targetImages = Math.min(family?.keep ?? Infinity, previous?.targetImages ?? Infinity, Math.floor(next.triggerImages * 0.44));
    }
  }
  return mergeRequestSizeBudgets(previous, next);
}

function replacementText(path: string, seenAssistant: boolean): string {
  return `Media omitted from this request. ${seenAssistant ? 'An assistant response occurred before this media was removed.' : 'No assistant response occurred before this media was removed; it may be unseen.'} Preserved local file: ${JSON.stringify(path)}. Read that file with an image/file-reading tool when needed. Do not read all previously omitted media back into the request.`;
}

function parseMediaBlockStub(body: Buffer, occurrence: MediaCandidate): Record<string, unknown> {
  const stub = Buffer.concat([
    body.subarray(occurrence.byteStart, occurrence.valueStart),
    EMPTY_JSON_STRING,
    body.subarray(occurrence.valueEnd, occurrence.byteEnd),
  ]);
  return JSON.parse(stub.toString('utf8')) as Record<string, unknown>;
}

/**
 * Apply rewritten block objects onto an existing parsedBody using shallow copy-on-write
 * along only the modified paths so the caller's object is never mutated and untouched
 * subtrees stay shared without re-parsing the full payload.
 * Returns undefined if the supplied parsedBody does not match the scanned paths.
 */
function applyCowParsedBody(
  root: unknown,
  updates: ReadonlyArray<{ path: ReadonlyArray<string | number>; block: Record<string, unknown> }>,
): unknown {
  if (!record(root) || updates.length === 0) return undefined;
  const clones = new WeakMap<object, Record<string, unknown> | unknown[]>();
  const ensureClone = (container: unknown): Record<string, unknown> | unknown[] | null => {
    if (!container || typeof container !== 'object') return null;
    const existing = clones.get(container);
    if (existing) return existing;
    const copy = Array.isArray(container) ? container.slice() : { ...(container as Record<string, unknown>) };
    clones.set(container, copy);
    return copy;
  };
  const rootClone = ensureClone(root);
  if (!rootClone) return undefined;
  for (const { path, block } of updates) {
    if (path.length === 0) return undefined;
    let orig: unknown = root;
    let current: Record<string, unknown> | unknown[] = rootClone;
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i];
      const nextOrig = Array.isArray(orig)
        ? (typeof seg === 'number' ? orig[seg] : undefined)
        : (record(orig) && typeof seg === 'string' ? orig[seg] : undefined);
      const nextClone = ensureClone(nextOrig);
      if (!nextClone) return undefined;
      if (Array.isArray(current)) current[seg as number] = nextClone;
      else current[seg as string] = nextClone;
      orig = nextOrig;
      current = nextClone;
    }
    const lastSeg = path[path.length - 1];
    if (Array.isArray(current)) {
      if (typeof lastSeg !== 'number' || lastSeg < 0 || lastSeg >= current.length) return undefined;
      current[lastSeg] = block;
    } else {
      if (typeof lastSeg !== 'string' || !(lastSeg in current)) return undefined;
      current[lastSeg] = block;
    }
  }
  return rootClone;
}

// Transient association between an inbound Buffer and its already-parsed JSON tree
// so server.ts can pass parsedBody to controlRequestSize across host wrapper spreads
// without changing the enumerable policy object shape or retaining parsedBody after return.
const parsedBodyHints = new WeakMap<Buffer, unknown>();
export async function withParsedBodyHint<T>(body: Buffer, parsed: unknown, run: () => Promise<T>): Promise<T> {
  if (parsed === undefined) return run();
  parsedBodyHints.set(body, parsed);
  try {
    return await run();
  } finally {
    parsedBodyHints.delete(body);
  }
}

const INVALID_BASE64_CANDIDATE = Symbol('INVALID_BASE64_CANDIDATE');

/**
 * Apply the request budget while preserving every byte outside replaced image blocks.
 * The function intentionally returns null for a fast-path request.
 */
export async function controlRequestSize(body: Buffer, format: WireFormat, policy: RequestSizePolicy = {}, preserve: (bytes: Buffer, mimeType: string, occurrence: number) => Promise<string>): Promise<RequestSizeResult | null> {
  const disableRemoval = policy.allowRemoval === false;
  const trigger = disableRemoval ? Number.MAX_SAFE_INTEGER : policy.triggerBytes ?? DEFAULT_REQUEST_SIZE_TRIGGER;
  const target = disableRemoval ? Number.MAX_SAFE_INTEGER : policy.targetBytes ?? DEFAULT_REQUEST_SIZE_TARGET;
  const familyPolicy = disableRemoval ? undefined : policy.triggerImages === undefined ? familyLimit(policy.modelFamily)
    : { trigger: policy.triggerImages, keep: policy.targetImages ?? Math.floor(policy.triggerImages * 0.44) };
  const quickLimit = Math.min(trigger, DEFAULT_QUICK_PATH_BYTES);
  if (body.length <= quickLimit && !hasRequestMediaMarkers(body)) return null;

  const scanned = new BufferJsonMediaScanner(body).scan([format]).get(format)!;
  const rawCandidates = scanned.candidates;
  if (body.length > trigger && rawCandidates.length === 0) throw new RequestTextTooLargeError(body.length, trigger);

  const shouldYield = body.length >= YIELD_MIN_BODY_BYTES;
  let sliceStart = shouldYield ? performance.now() : 0;
  const maybeYield = async (): Promise<void> => {
    if (!shouldYield) return;
    if (performance.now() - sliceStart >= YIELD_SLICE_MS) {
      await new Promise<void>(resolve => nativeSetImmediate(resolve));
      policy.signal?.throwIfAborted();
      sliceStart = performance.now();
    }
  };

  interface PreparedEntry {
    bytes?: Buffer;
    byteLength: number;
    mimeType: string;
    changed: boolean;
    preparedImage?: PreparedImage;
  }

  const occurrences: MediaCandidate[] = [];
  const prepared = new Map<number, PreparedEntry>();
  const preprocessor = policy.preprocessor ?? NOOP_IMAGE_PREPROCESSOR;
  const route = policy.route ?? {};
  const signal = policy.signal ?? new AbortController().signal;

  for (const candidate of rawCandidates) {
    policy.signal?.throwIfAborted();
    await maybeYield();
    // Files still consume the wire budget, but only images may enter the image
    // preprocessor. Decode non-images lazily if the replay actually removes them.
    if (!isImageMimeType(candidate.mimeType)) {
      if (!isStrictBase64Buffer(candidate.rawBuf, candidate.allowEmpty)) continue;
      occurrences.push(candidate);
      continue;
    }

    const rawLen = candidate.rawBuf.length;
    if (rawLen === 0 || (rawLen & 3) !== 0) {
      if (!isStrictBase64Buffer(candidate.rawBuf, candidate.allowEmpty)) continue;
      // Valid strict base64 characters with empty or non-multiple-of-4 length
      // matches the historical decodeBase64 error behavior.
      throw new Error('invalid image base64');
    }

    let original: Buffer | undefined;
    let invalidCandidate = false;
    let validated = false;
    const decodeOriginal = (): Buffer => {
      if (original) return original;
      const decoded = tryDecodeStrictBase64(candidate.rawBuf);
      if (!decoded) {
        invalidCandidate = true;
        throw INVALID_BASE64_CANDIDATE;
      }
      validated = true;
      original = decoded;
      return decoded;
    };

    const originalByteLength = (rawLen / 4) * 3 - base64Padding(candidate.rawBuf);
    let next: PreparedEntry = {
      byteLength: originalByteLength,
      mimeType: candidate.mimeType,
      changed: false,
    };

    const prepareInput: InlineImagePrepareInput = {
      get bytes(): Buffer { return decodeOriginal(); },
      mimeType: candidate.mimeType,
      preserveDimensions: candidate.preserveDimensions,
      route,
      signal,
    };
    encodedPrepareHints.set(prepareInput, {
      base64: candidate.rawBuf,
      markValidated: () => { validated = true; },
    });

    try {
      const output = await preprocessor.prepare(prepareInput);
      // A rejected format must be replaced even when its compatible encoding grows.
      const formatRequired = output && route.deniedMimeTypes?.includes(candidate.mimeType)
        && output.mimeType !== candidate.mimeType && !route.deniedMimeTypes.includes(output.mimeType);
      if (output?.bytes?.length && (output.bytes.length < originalByteLength || formatRequired)) {
        next = {
          bytes: output.bytes,
          byteLength: output.bytes.length,
          mimeType: output.mimeType,
          changed: true,
          preparedImage: output,
        };
      }
    } catch (err) {
      if (err === INVALID_BASE64_CANDIDATE) continue;
      /* noop is deliberately fail-open */
    } finally {
      encodedPrepareHints.delete(prepareInput);
    }
    if (invalidCandidate) continue;
    if (!validated && !isStrictBase64Buffer(candidate.rawBuf, candidate.allowEmpty)) continue;

    if (policy.singleImageMaxBytes && next.byteLength > policy.singleImageMaxBytes && preprocessor.tighten) {
      try {
        const orig = decodeOriginal();
        const tightened = await preprocessor.tighten({ bytes: orig, mimeType: candidate.mimeType, route, maxBytes: policy.singleImageMaxBytes, signal });
        if (tightened?.bytes?.length && tightened.bytes.length < next.byteLength) {
          next = {
            bytes: tightened.bytes,
            byteLength: tightened.bytes.length,
            mimeType: tightened.mimeType,
            changed: true,
            preparedImage: tightened,
          };
        }
      } catch (err) {
        if (err === INVALID_BASE64_CANDIDATE) continue;
        /* noop is deliberately fail-open */
      }
    }

    const index = occurrences.length;
    occurrences.push(candidate);
    prepared.set(index, next);
  }

  if (body.length > trigger && occurrences.length === 0) throw new RequestTextTooLargeError(body.length, trigger);

  // Serialize only prepared image blocks. All byte ledgers use these exact wire
  // bytes (including MIME/JSON overhead), as if preprocessing ran before replay.
  const needParsedBlocks = policy.parsedBody !== undefined || parsedBodyHints.has(body);
  const rewrites = new Map<number, { start: number; end: number; bytes: Buffer; block: Record<string, unknown> }>();
  const inlineBytes: number[] = [];
  for (const [index, occurrence] of occurrences.entries()) {
    await maybeYield();
    const item = prepared.get(index);
    const originalBytes = occurrence.byteEnd - occurrence.byteStart;
    let bytes = originalBytes;
    if (item?.changed && item.bytes) {
      const encodedBuf = item.preparedImage
        ? getPreparedEncodedBuffer(item.preparedImage)
        : Buffer.from(item.bytes.toString('base64'), 'ascii');
      const block = parseMediaBlockStub(body, occurrence);
      const replacementBytes = serializeMediaBlockWithBase64(
        block, format, item.mimeType, encodedBuf, needParsedBlocks,
      );
      bytes = replacementBytes.length;
      rewrites.set(index, { start: occurrence.byteStart, end: occurrence.byteEnd, bytes: replacementBytes, block });
    }
    inlineBytes.push(bytes);
  }

  let prefixBytes = 0;
  let prefixEnd = 0;
  const retained: number[] = [];
  let oldest = 0;
  let oldestImage = 0;
  let retainedImageCount = 0;
  let removedImages = 0;
  const removed = new Set<number>();

  const omitImage = async (index: number, assistantCount: number) => {
    const occurrence = occurrences[index];
    const item = prepared.get(index);
    const bytesToPreserve = item?.bytes ?? decodeBase64Buffer(occurrence.rawBuf);
    const mimeType = item?.mimeType ?? occurrence.mimeType;
    const localPath = await preserve(bytesToPreserve, mimeType, index);
    const replacement: Record<string, unknown> = {
      type: occurrence.textType,
      text: replacementText(localPath, occurrence.assistantCount < assistantCount),
    };
    const replacementBytes = Buffer.from(JSON.stringify(replacement), 'utf8');
    prefixBytes += replacementBytes.length - inlineBytes[index];
    rewrites.set(index, { start: occurrence.byteStart, end: occurrence.byteEnd, bytes: replacementBytes, block: replacement });
    removed.add(index);
    if (isImageMimeType(occurrence.mimeType)) { retainedImageCount--; removedImages++; }
  };
  const compactPrefix = async (assistantCount: number) => {
    const byteCrossing = prefixBytes > trigger;
    const countCrossing = familyPolicy !== undefined && retainedImageCount > familyPolicy.trigger;
    while (
      (byteCrossing && prefixBytes > target) ||
      (countCrossing && retainedImageCount > familyPolicy!.keep)
    ) {
      let index: number;
      if (byteCrossing && prefixBytes > target) {
        while (oldest < retained.length && removed.has(retained[oldest])) oldest++;
        if (oldest === retained.length) break;
        index = retained[oldest++];
      } else {
        // A count-only crossing must not offload intervening PDFs/documents.
        while (oldestImage < retained.length && (removed.has(retained[oldestImage])
          || !isImageMimeType(occurrences[retained[oldestImage]].mimeType))) oldestImage++;
        if (oldestImage === retained.length) break;
        index = retained[oldestImage++];
      }
      await omitImage(index, assistantCount);
    }
  };
  // Both limits cross at their historical positions. Appending another image
  // consumes the remaining window; it does not reapply a final-request count cap.
  for (const [index, occurrence] of occurrences.entries()) {
    prefixBytes += (occurrence.byteStart - prefixEnd) + inlineBytes[index];
    prefixEnd = occurrence.byteEnd;
    const image = prepared.get(index);
    if (image) retainedImageCount++;
    if (!disableRemoval && policy.singleImageMaxBytes !== undefined && image && image.byteLength > policy.singleImageMaxBytes) {
      await omitImage(index, occurrence.assistantCount);
    } else retained.push(index);
    await compactPrefix(occurrence.assistantCount);
  }
  prefixBytes += body.length - prefixEnd;
  await compactPrefix(scanned.assistantCount);
  if (prefixBytes > trigger) throw new RequestTextTooLargeError(prefixBytes, trigger);
  if (rewrites.size === 0) return null;

  const replacements = [...rewrites.values()].sort((a, b) => a.start - b.start);
  const segments: Buffer[] = [];
  let cursor = 0;
  let totalBytes = 0;
  for (const replacement of replacements) {
    if (replacement.start > cursor) {
      const slice = body.subarray(cursor, replacement.start);
      segments.push(slice);
      totalBytes += slice.length;
    }
    segments.push(replacement.bytes);
    totalBytes += replacement.bytes.length;
    cursor = replacement.end;
  }
  if (cursor < body.length) {
    const tail = body.subarray(cursor);
    segments.push(tail);
    totalBytes += tail.length;
  }
  if (totalBytes > trigger) {
    throw new RequestTextTooLargeError(totalBytes, trigger);
  }
  const result = Buffer.concat(segments, totalBytes);

  let parsedBody: unknown;
  const parsedSource = policy.parsedBody !== undefined ? policy.parsedBody : parsedBodyHints.get(body);
  if (parsedSource !== undefined) {
    const updates: Array<{ path: ReadonlyArray<string | number>; block: Record<string, unknown> }> = [];
    for (const [index, rewrite] of rewrites) {
      updates.push({ path: occurrences[index].path, block: rewrite.block });
    }
    parsedBody = applyCowParsedBody(parsedSource, updates);
  }
  if (parsedBody === undefined) {
    parsedBody = JSON.parse(result.toString('utf8'));
  }

  return {
    body: result,
    parsedBody,
    changed: !result.equals(body),
    originalBytes: body.length,
    bytes: result.length,
    removedImages,
    imageCount: prepared.size,
    reason: policy.reason ?? (removed.size ? 'budget' : 'preprocessed'),
  };
}

export function routeInfoFor(model: string, endpoint?: string): ImageRouteInfo {
  return { modelId: model, endpoint };
}

export function hashImageBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
