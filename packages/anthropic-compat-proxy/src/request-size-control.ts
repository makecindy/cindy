import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { sha256HexChunked } from './incremental-hash.js';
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
  parsedBody?: unknown;
  priorMedia?: {
    sharedPrefix: (items: readonly string[], latestUser: number) => number;
    find?: (hash: string, mimeType: string) => Promise<string | null>;
  };
}

export type RequestSizeControlStage = 'media_scan' | 'rewrite' | 'serialize' | 'json_parse' | 'output_too_large';

export interface RequestSizeControlDiagnostics {
  originalBytes: number;
  stage: RequestSizeControlStage | null;
  firstFailureStage: RequestSizeControlStage | null;
  rawJsonParseable: boolean | null;
  processedBytes: number | null;
  processedSha256: string | null;
  imageCount?: number;
  removedImages?: number;
}

export type RequestSizeControlObserver = (diagnostics: RequestSizeControlDiagnostics) => void;

export interface RequestSizeResult {
  parsedBody?: unknown;
  body: Buffer;
  changed: boolean;
  originalBytes: number;
  bytes: number;
  removedImages: number;
  imageCount: number;
  reason: string;
  diagnostics?: RequestSizeControlDiagnostics;
}

export function readRequestSizeControlDiagnostics(error: unknown): RequestSizeControlDiagnostics | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const value = (error as { requestSizeDiagnostics?: unknown }).requestSizeDiagnostics;
  return value && typeof value === 'object' ? value as RequestSizeControlDiagnostics : undefined;
}

function attachRequestSizeControlDiagnostics(error: unknown, diagnostics: RequestSizeControlDiagnostics): void {
  if (!error || typeof error !== 'object') return;
  try {
    Object.defineProperty(error, 'requestSizeDiagnostics', {
      value: { ...diagnostics },
      enumerable: false,
      configurable: true,
    });
  } catch { }
}

const MiB = 1024 * 1024;
export const DEFAULT_REQUEST_SIZE_TRIGGER = 32 * MiB;
export const DEFAULT_REQUEST_SIZE_TARGET = 14 * MiB;
export const DEFAULT_QUICK_PATH_BYTES = 4 * MiB;

const YIELD_MIN_BODY_BYTES = 1 * MiB;
const YIELD_SLICE_MS = 8;
const nativeSetImmediate = globalThis.setImmediate;

const TYPE_KEY_BYTES = Buffer.from('"type"');
const MEDIA_TYPES = ['input_image', 'input_file', 'image', 'document', 'image_url'];
function mediaMarkers(types: string[]) {
  return {
    values: types.map(type => Buffer.from(JSON.stringify(type))),
    pattern: new RegExp(`"type"\\s*:\\s*"(?:${types.join('|')})"`),
  };
}
const NON_AUDIO_MARKERS = mediaMarkers(MEDIA_TYPES);
const ALL_MEDIA_MARKERS = mediaMarkers([...MEDIA_TYPES, 'input_audio']);
const EMPTY_JSON_STRING = Buffer.from('""');

const STRICT_BASE64_LUT = new Uint8Array(256);
for (let c = 0x41; c <= 0x5a; c++) STRICT_BASE64_LUT[c] = 1;
for (let c = 0x61; c <= 0x7a; c++) STRICT_BASE64_LUT[c] = 1;
for (let c = 0x30; c <= 0x39; c++) STRICT_BASE64_LUT[c] = 1;
STRICT_BASE64_LUT[0x2b] = 1;
STRICT_BASE64_LUT[0x2f] = 1;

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

export function hasRequestMediaMarkers(body: Buffer, includeAudio = true): boolean {
  const markers = includeAudio ? ALL_MEDIA_MARKERS : NON_AUDIO_MARKERS;
  const len = body.length;
  let pos = 0;
  while (pos < len) {
    const idx = body.indexOf(TYPE_KEY_BYTES, pos);
    if (idx === -1) return false;
    let p = idx + TYPE_KEY_BYTES.length;
    while (p < len && isAsciiWhitespace(body[p])) p++;
    if (p < len && body[p] >= 0x80) {
      if (markers.pattern.test(body.toString('utf8', idx, Math.min(len, idx + 64)))) return true;
      pos = idx + TYPE_KEY_BYTES.length;
      continue;
    }
    if (p < len && body[p] === 0x3a) {
      p++;
      while (p < len && isAsciiWhitespace(body[p])) p++;
      if (p < len && body[p] >= 0x80) {
        if (markers.pattern.test(body.toString('utf8', idx, Math.min(len, idx + 64)))) return true;
        pos = idx + TYPE_KEY_BYTES.length;
        continue;
      }
      if (p < len && body[p] === 0x22) {
        for (const marker of markers.values) {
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
  audio: boolean;
  priorEligible?: boolean;
  preserveDimensions?: boolean;
  path: Array<string | number>;
}

const MAX_HISTORY_ITEMS = 4096;

interface ScannedFormatResult {
  candidates: MediaCandidate[];
  assistantCount: number;
  latestUserInput: number;
  items?: Array<{ start: number; end: number }>;
  incremental?: boolean;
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
    const comma = content.subarray(0, searchEnd).indexOf(0x2c);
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

class BufferJsonMediaScanner {
  private offset = 0;
  private latestUserInput = -1;
  private readonly len: number;

  private items?: ScannedFormatResult['items'];

  constructor(private readonly buf: Buffer, private readonly trackHistory = false) {
    this.len = buf.length;
  }

  scan(formats: readonly WireFormat[]): Map<WireFormat, ScannedFormatResult> {
    const results = new Map<WireFormat, ScannedFormatResult>();
    for (const format of formats) {
      results.set(format, { candidates: [], assistantCount: 0, latestUserInput: -1 });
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

    this.offset++;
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
      const key = this.decodeKeyIfShort(keyRange, this.trackHistory ? 20 : 8);
      if (this.trackHistory && (key === 'previous_response_id' || key === 'conversation')) {
        results.get('responses')!.incremental = true;
      }
      if (wantInput && key === 'input') {
        const entry = results.get('responses')!;
        entry.candidates.length = 0;
        entry.assistantCount = 0;
        const state = { count: 0 };
        this.latestUserInput = -1;
        if (this.trackHistory) {
          if (entry.items) entry.incremental = true;
          this.items = entry.items = [];
        }
        pathStack.push('input');
        this.scanTopArray('responses', entry.candidates, state, pathStack);
        pathStack.pop();
        entry.assistantCount = state.count;
        entry.latestUserInput = this.latestUserInput;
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
      if (this.items) this.ws();
      const start = this.offset;
      this.walkValue(format, out, assistants, pathStack);
      if (this.items && this.items.length <= MAX_HISTORY_ITEMS) this.items.push({ start, end: this.offset });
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
    this.offset++;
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
    let audioUrlStr: StringRange | undefined;
    let sourceType: string | undefined;
    let sourceDataStr: StringRange | undefined;
    let sourceMediaType: string | undefined;

    while (this.offset < this.len) {
      this.ws();
      const keyRange = this.readStringRange();
      this.ws();
      if (this.offset >= this.len || this.buf[this.offset++] !== 0x3a) throw new Error('invalid JSON object');
      const key = this.decodeKeyIfShort(keyRange, 11);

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
      } else if ((key === 'file_data' || key === 'audio_url') && format === 'responses') {
        this.ws();
        const range = this.buf[this.offset] === 0x22 ? this.readStringRange() : undefined;
        if (!range) this.skipValue();
        if (key === 'file_data') fileDataStr = range;
        else audioUrlStr = range;
      } else if ((key === 'source' && format === 'anthropic') || (key === 'input_audio' && format === 'responses')) {
        this.ws();
        if (this.offset < this.len && this.buf[this.offset] === 0x7b) {
          const src = this.readMediaSourceObject(key);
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

    const isResponsesToolOutput = objectType === 'function_call_output' || objectType === 'custom_tool_call_output';
    if (format === 'responses' && pathStack.length === 2) {
      const isUserMessage = role === 'user' && (objectType === undefined || objectType === 'message');
      if (isUserMessage) this.latestUserInput = pathStack[1] as number;
      const audioContainer = isResponsesToolOutput ? 'output' : isUserMessage ? 'content' : undefined;
      let kept = occurrenceStartIdx;
      for (let i = occurrenceStartIdx; i < out.length; i++) {
        if (this.items && out[i].path[2] !== audioContainer) out[i].priorEligible = false;
        if (!out[i].audio || out[i].path[2] === audioContainer) out[kept++] = out[i];
      }
      out.length = kept;
    }
    if (role === 'tool' || objectType === 'tool_result' || isResponsesToolOutput) {
      for (let i = occurrenceStartIdx; i < out.length; i++) out[i].preserveDimensions = true;
    }

    let sourceRange: StringRange | undefined;
    let defaultMimeType = 'application/octet-stream';
    const textType: 'text' | 'input_text' = format === 'responses' ? 'input_text' : 'text';
    if (format === 'responses' && objectType === 'input_image') {
      sourceRange = imageUrlStr;
    } else if (format === 'responses' && objectType === 'input_file') {
      sourceRange = fileDataStr;
    } else if (format === 'responses' && objectType === 'input_audio'
      && pathStack.length === 4 && (pathStack[2] === 'output' || pathStack[2] === 'content') && typeof pathStack[3] === 'number') {
      sourceRange = audioUrlStr;
      if (!audioUrlStr && sourceType === 'wav') {
        sourceRange = sourceDataStr;
        defaultMimeType = 'audio/wav';
      }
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
        const audio = objectType === 'input_audio';
        if (audio && (!/^audio\/[\w.+-]+$/i.test(candidate.mimeType)
          || !candidate.rawBuf.length || candidate.rawBuf.length % 4 !== 0)) return;
        const entry: MediaCandidate = {
          byteStart,
          byteEnd,
          valueStart: sourceRange.start,
          valueEnd: sourceRange.end,
          ...candidate,
          audio,
          priorEligible: !!this.items && pathStack.length === 4 && typeof pathStack[3] === 'number'
            && (audio || (objectType === 'input_image' && isImageMimeType(candidate.mimeType))),
          assistantCount: assistantCountBefore + (isAssistant ? 1 : 0),
          path: pathStack.slice(),
        };
        if (occurrenceStartIdx === out.length) out.push(entry);
        else out.splice(occurrenceStartIdx, 0, entry);
      }
    }
  }

  private readChatImageUrlObject(): StringRange | undefined {
    this.offset++;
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

  private readMediaSourceObject(source: 'source' | 'input_audio'): { type?: string; data?: StringRange; mediaType?: string } {
    this.offset++;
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
      if (key === (source === 'input_audio' ? 'format' : 'type')) {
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
    if (ch === 0x74) {
      if (o + 4 <= this.len && this.buf[o + 1] === 0x72 && this.buf[o + 2] === 0x75 && this.buf[o + 3] === 0x65) {
        this.offset = o + 4;
        return;
      }
      throw new Error('invalid JSON value');
    }
    if (ch === 0x66) {
      if (o + 5 <= this.len && this.buf[o + 1] === 0x61 && this.buf[o + 2] === 0x6c && this.buf[o + 3] === 0x73 && this.buf[o + 4] === 0x65) {
        this.offset = o + 5;
        return;
      }
      throw new Error('invalid JSON value');
    }
    if (ch === 0x6e) {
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

export interface InlineImageSourceStats {
  imageCount: number;
  toolResultImageCount: number;
  toolResultEncodedBytes: number;
  otherImageCount: number;
  otherEncodedBytes: number;
  totalEncodedBytes: number;
}

export function summarizeInlineRequestImages(body: Buffer, format?: WireFormat): InlineImageSourceStats {
  const emptyStats = (): InlineImageSourceStats => ({
    imageCount: 0, toolResultImageCount: 0, toolResultEncodedBytes: 0,
    otherImageCount: 0, otherEncodedBytes: 0, totalEncodedBytes: 0,
  });
  if (!hasRequestMediaMarkers(body, false)) return emptyStats();
  try {
    const formats: WireFormat[] = format ? [format] : ['responses', 'anthropic', 'chat'];
    const scanned = new BufferJsonMediaScanner(body).scan(formats);
    const stats = emptyStats();
    for (const wire of formats) {
      for (const candidate of scanned.get(wire)?.candidates ?? []) {
        if (!isImageMimeType(candidate.mimeType) || !isStrictBase64Buffer(candidate.rawBuf, candidate.allowEmpty)) continue;
        const encodedBytes = candidate.rawBuf.length;
        stats.imageCount++;
        stats.totalEncodedBytes += encodedBytes;
        if (candidate.preserveDimensions) {
          stats.toolResultImageCount++;
          stats.toolResultEncodedBytes += encodedBytes;
        } else {
          stats.otherImageCount++;
          stats.otherEncodedBytes += encodedBytes;
        }
      }
    }
    return stats;
  } catch { return emptyStats(); }
}

export function countInlineRequestImages(body: Buffer, format?: WireFormat): number {
  return summarizeInlineRequestImages(body, format).imageCount;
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

export function mergeRequestSizeBudgets(previous: RequestSizeBudget = {}, next: RequestSizeBudget): RequestSizeBudget {
  const merged = { ...previous };
  for (const key of ['triggerBytes', 'targetBytes', 'triggerImages', 'targetImages', 'singleImageMaxBytes'] as const) {
    if (next[key] !== undefined) merged[key] = Math.min(previous[key] ?? Infinity, next[key]);
  }
  return merged;
}

export function requestSizeBudgetAfterRejection(
  previous: RequestSizeBudget | undefined, error: RequestSizeError,
  actual: { bytes: number; images: number }, modelFamily: RequestSizePolicy['modelFamily'],
): RequestSizeBudget {
  const next: RequestSizeBudget = {};
  if (error.kind === 'single-image-too-large') {
    if (error.limitBytes !== undefined) next.singleImageMaxBytes = error.limitBytes;
  } else {
    if (error.kind === 'request-too-large' || error.limitBytes !== undefined) {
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

function replacementText(path: string, seenAssistant: boolean, audio: boolean): string {
  const media = audio ? 'Audio' : 'Media';
  const tool = audio ? 'audio' : 'image/file';
  return `${media} omitted from this request. ${seenAssistant ? 'An assistant response occurred before this media was removed.' : 'No assistant response occurred before this media was removed; it may be unseen.'} Preserved local file: ${JSON.stringify(path)}. Read that file with an ${tool}-reading tool when needed. Do not read all previously omitted media back into the request.`;
}

function parseMediaBlockStub(body: Buffer, occurrence: MediaCandidate): Record<string, unknown> {
  const stub = Buffer.concat([
    body.subarray(occurrence.byteStart, occurrence.valueStart),
    EMPTY_JSON_STRING,
    body.subarray(occurrence.valueEnd, occurrence.byteEnd),
  ]);
  return JSON.parse(stub.toString('utf8')) as Record<string, unknown>;
}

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

export async function controlRequestSize(
  body: Buffer,
  format: WireFormat,
  policy: RequestSizePolicy = {},
  preserve: (bytes: Buffer, mimeType: string, occurrence: number) => Promise<string>,
  observer?: RequestSizeControlObserver,
): Promise<RequestSizeResult | null> {
  const disableRemoval = policy.allowRemoval === false;
  const history = !disableRemoval && format === 'responses' ? policy.priorMedia : undefined;
  const trigger = disableRemoval ? Number.MAX_SAFE_INTEGER : policy.triggerBytes ?? DEFAULT_REQUEST_SIZE_TRIGGER;
  const target = disableRemoval ? Number.MAX_SAFE_INTEGER : policy.targetBytes ?? DEFAULT_REQUEST_SIZE_TARGET;
  const familyPolicy = disableRemoval ? undefined : policy.triggerImages === undefined ? familyLimit(policy.modelFamily)
    : { trigger: policy.triggerImages, keep: policy.targetImages ?? Math.floor(policy.triggerImages * 0.44) };
  const quickLimit = Math.min(trigger, DEFAULT_QUICK_PATH_BYTES);
  if (body.length <= quickLimit && !hasRequestMediaMarkers(body, !!history)) return null;

  const diagnostics: RequestSizeControlDiagnostics = {
    originalBytes: body.length,
    stage: null,
    firstFailureStage: null,
    rawJsonParseable: null,
    processedBytes: null,
    processedSha256: null,
  };
  const report = (patch: Partial<RequestSizeControlDiagnostics>): void => {
    Object.assign(diagnostics, patch);
    observer?.({ ...diagnostics });
  };
  const fail = (error: unknown, failureStage: RequestSizeControlStage, patch: Partial<RequestSizeControlDiagnostics> = {}): never => {
    report({
      stage: failureStage,
      firstFailureStage: diagnostics.firstFailureStage ?? failureStage,
      ...patch,
    });
    attachRequestSizeControlDiagnostics(error, diagnostics);
    throw error;
  };
  report({ stage: 'media_scan' });
  let scanned: ScannedFormatResult;
  try {
    scanned = new BufferJsonMediaScanner(body, !!history).scan([format]).get(format)!;
  } catch (error) {
    return fail(error, 'media_scan', { rawJsonParseable: false });
  }
  report({ rawJsonParseable: true });
  const rawCandidates = scanned.candidates;
  if (body.length > trigger && rawCandidates.length === 0) {
    return fail(new Error('REQUEST_TEXT_TOO_LARGE'), 'output_too_large');
  }
  let currentStage: RequestSizeControlStage = 'rewrite';
  try {
  report({ stage: currentStage });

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

  const prior = new Set<MediaCandidate>();
  let priorImages = 0;
  if (history && !scanned.incremental && scanned.items && scanned.items.length <= MAX_HISTORY_ITEMS && scanned.latestUserInput >= 0) {
    const digests: string[] = [];
    for (const item of scanned.items) {
      signal.throwIfAborted();
      digests.push(await sha256HexChunked(body.subarray(item.start, item.end)));
    }
    const count = Math.min(history.sharedPrefix(digests, scanned.latestUserInput), scanned.latestUserInput);
    for (const candidate of rawCandidates) {
      const index = candidate.path[1];
      if (!candidate.priorEligible || typeof index !== 'number' || index >= count) continue;
      if (candidate.rawBuf.length % 4 === 0 && isStrictBase64Buffer(candidate.rawBuf, false)) prior.add(candidate);
    }
  }

  for (const candidate of rawCandidates) {
    policy.signal?.throwIfAborted();
    await maybeYield();
    if (prior.has(candidate)) {
      if (!candidate.audio) priorImages++;
      occurrences.push(candidate);
      continue;
    }
    if (!isImageMimeType(candidate.mimeType)) {
      if (!isStrictBase64Buffer(candidate.rawBuf, candidate.allowEmpty)) continue;
      occurrences.push(candidate);
      continue;
    }

    const rawLen = candidate.rawBuf.length;
    if (rawLen === 0 || (rawLen & 3) !== 0) {
      if (!isStrictBase64Buffer(candidate.rawBuf, candidate.allowEmpty)) continue;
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
      }
    }

    const index = occurrences.length;
    occurrences.push(candidate);
    prepared.set(index, next);
  }

  if (body.length > trigger && occurrences.length === 0) {
    return fail(new Error('REQUEST_TEXT_TOO_LARGE'), 'output_too_large');
  }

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

  const isLatestUserAudio = (index: number) => occurrences[index].audio
    && occurrences[index].path[1] === scanned.latestUserInput;
  const omitMedia = async (index: number, assistantCount: number) => {
    const occurrence = occurrences[index];
    const item = prepared.get(index);
    const bytesToPreserve = item?.bytes ?? decodeBase64Buffer(occurrence.rawBuf);
    const mimeType = item?.mimeType ?? occurrence.mimeType;
    const existing = prior.has(occurrence) && history?.find
      ? await history.find(await sha256HexChunked(bytesToPreserve), mimeType) : null;
    const localPath = existing ?? await preserve(bytesToPreserve, mimeType, index);
    if (prior.has(occurrence) && !localPath) throw new Error('Attachment unavailable');
    const replacement: Record<string, unknown> = {
      type: occurrence.textType,
      text: replacementText(localPath, occurrence.assistantCount < assistantCount, occurrence.audio),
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
        while (oldest < retained.length && (removed.has(retained[oldest]) || isLatestUserAudio(retained[oldest]))) oldest++;
        if (oldest === retained.length) break;
        index = retained[oldest++];
      } else {
        while (oldestImage < retained.length && (removed.has(retained[oldestImage])
          || !isImageMimeType(occurrences[retained[oldestImage]].mimeType))) oldestImage++;
        if (oldestImage === retained.length) break;
        index = retained[oldestImage++];
      }
      await omitMedia(index, assistantCount);
    }
  };
  for (const [index, occurrence] of occurrences.entries()) {
    prefixBytes += (occurrence.byteStart - prefixEnd) + inlineBytes[index];
    prefixEnd = occurrence.byteEnd;
    const image = prepared.get(index);
    if (isImageMimeType(occurrence.mimeType)) retainedImageCount++;
    if (prior.has(occurrence) || (!disableRemoval && policy.singleImageMaxBytes !== undefined && image && image.byteLength > policy.singleImageMaxBytes)) {
      await omitMedia(index, occurrence.assistantCount);
    } else retained.push(index);
    await compactPrefix(occurrence.assistantCount);
  }
  prefixBytes += body.length - prefixEnd;
  await compactPrefix(scanned.assistantCount);
  for (const index of retained) {
    if (disableRemoval || prefixBytes <= trigger) break;
    if (!removed.has(index) && isLatestUserAudio(index)) await omitMedia(index, scanned.assistantCount);
  }
  if (prefixBytes > trigger) {
    return fail(new Error('REQUEST_TEXT_TOO_LARGE'), 'output_too_large');
  }
  if (rewrites.size === 0) {
    report({ processedBytes: null, processedSha256: null });
    observer?.({ ...diagnostics, imageCount: prepared.size + priorImages, removedImages });
    return null;
  }

  currentStage = 'serialize';
  report({ stage: currentStage });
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
    return fail(new Error('REQUEST_TEXT_TOO_LARGE'), 'output_too_large');
  }
  const result = Buffer.concat(segments, totalBytes);
  const processedSha256 = observer ? await sha256HexChunked(result) : null;
  report({ processedBytes: result.length, processedSha256 });

  currentStage = 'json_parse';
  report({ stage: currentStage });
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
    try {
      parsedBody = JSON.parse(result.toString('utf8'));
    } catch (error) {
      return fail(error, 'json_parse');
    }
  }

  const finishedDiagnostics: RequestSizeControlDiagnostics = {
    ...diagnostics,
    stage: 'json_parse',
    firstFailureStage: null,
    rawJsonParseable: diagnostics.rawJsonParseable ?? true,
    processedBytes: result.length,
    processedSha256,
    imageCount: prepared.size + priorImages,
    removedImages,
  };
  observer?.({ ...finishedDiagnostics });
  return {
    body: result,
    parsedBody,
    changed: !result.equals(body),
    originalBytes: body.length,
    bytes: result.length,
    removedImages,
    imageCount: prepared.size + priorImages,
    reason: policy.reason ?? (prior.size ? 'prior-media' : removed.size ? 'budget' : 'preprocessed'),
    diagnostics: finishedDiagnostics,
  };
  } catch (error) {
    if (readRequestSizeControlDiagnostics(error)) throw error;
    return fail(error, currentStage);
  }
}

export function routeInfoFor(model: string, endpoint?: string): ImageRouteInfo {
  return { modelId: model, endpoint };
}

export function hashImageBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
