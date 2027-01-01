import type { InvokePayload, InvokeResultPayload } from './protocol.js';
import { normalizeRemoteListingArgsKey } from './invokePolicy.js';
import { byteLength } from './transport.js';
import {
  applyInvokeResultPatchValue,
  computeInvokeResultPatch,
  sampleInvokeResultText,
  isInvokeDeltaChannel,
  type InvokeDeltaBases,
  type InvokeResultDelta,
  type InvokeResultPatch,
} from './invokeDelta.js';

export interface InvokeTransferOptions {
  gzip?: 1;
  ifNoneMatch?: string;
  delta?: 1;
  retired?: string[];
}

export interface InboundInvokeTransfer extends InvokeTransferOptions {
  requestKey?: string;
}

const MAX_UNVERIFIED_DELTAS = 8;

export interface InvokeResultTransfer {
  tag?: string;
  notModified?: true;
  gzipBase64?: string;
  delta?: InvokeResultDelta;
}

export interface DeviceLinkTransferCodec {
  gunzipBase64?(base64: string, maxChars: number): string;
  gunzipBase64Async?(base64: string, maxChars: number): Promise<string>;
  gzipBase64?(text: string): string;
  contentTag?(text: string): string;
  deflateRawBase64?(text: string, dictionary: string): string;
  inflateRawBase64?(base64: string, maxChars: number, dictionary: string): string;
}

export const INVOKE_TRANSFER_MIN_CHARS = 4 * 1024;
export const INVOKE_TRANSFER_MIN_GZIP_BYTES = 1024;
const INVOKE_TRANSFER_GZIP_WRAPPER_BYTES = 48;
const INVOKE_DELTA_GZIP_WRAPPER_BYTES = 16;
export const INVOKE_TRANSFER_MAX_CHARS = 4 * 1024 * 1024;
const MAX_TAG_CHARS = 128;
const MAX_RETIRED_REQUEST_IDS = 8;
const MAX_RETIRED_PEERS = 64;
const MAX_CACHE_KEY_CHARS = 4 * 1024;
const MAX_CACHE_ENTRIES = 128;
const MAX_CACHE_CHARS = INVOKE_TRANSFER_MAX_CHARS;
const MAX_INBOUND_OPTIONS = 512;

export function parseInvokeTransferOptions(value: unknown): InvokeTransferOptions | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const options: InvokeTransferOptions = {};
  if (raw.gzip === 1) options.gzip = 1;
  if (typeof raw.ifNoneMatch === 'string' && raw.ifNoneMatch.length > 0
    && raw.ifNoneMatch.length <= MAX_TAG_CHARS) {
    options.ifNoneMatch = raw.ifNoneMatch;
  }
  if (raw.delta === 1) options.delta = 1;
  if (Array.isArray(raw.retired)) {
    const retired: string[] = [];
    const seen = new Set<string>();
    for (const item of raw.retired) {
      if (typeof item !== 'string' || item.length === 0 || item.length > MAX_TAG_CHARS || seen.has(item)) continue;
      seen.add(item);
      retired.push(item);
      if (retired.length >= MAX_RETIRED_REQUEST_IDS) break;
    }
    if (retired.length > 0) options.retired = retired;
  }
  return options.gzip || options.ifNoneMatch || options.delta || options.retired ? options : null;
}

export class RetiredInvokeTracker {
  private readonly peers = new Map<string, string[]>();

  note(dst: string, requestId: string): void {
    if (!dst || !requestId || requestId.length > MAX_TAG_CHARS) return;
    let list = this.peers.get(dst);
    if (!list) {
      list = [];
      this.peers.set(dst, list);
      if (this.peers.size > MAX_RETIRED_PEERS) {
        this.peers.delete(this.peers.keys().next().value!);
      }
    } else {
      this.peers.delete(dst);
      this.peers.set(dst, list);
    }
    const existing = list.indexOf(requestId);
    if (existing >= 0) list.splice(existing, 1);
    list.push(requestId);
    while (list.length > MAX_RETIRED_REQUEST_IDS) list.shift();
  }

  peek(dst: string): string[] | undefined {
    const list = this.peers.get(dst);
    return list && list.length > 0 ? [...list] : undefined;
  }

  acknowledge(dst: string, ids: readonly string[]): void {
    const list = this.peers.get(dst);
    if (!list || ids.length === 0) return;
    const acked = new Set(ids);
    const remaining = list.filter((id) => !acked.has(id));
    if (remaining.length === 0) this.peers.delete(dst);
    else this.peers.set(dst, remaining);
  }

  clear(dst?: string): void {
    if (dst !== undefined) this.peers.delete(dst);
    else this.peers.clear();
  }
}

export interface InvokeResultDeltaContext {
  src: string;
  bases: InvokeDeltaBases;
}

export function encodeInvokeResultTransfer(
  options: InboundInvokeTransfer,
  payload: InvokeResultPayload,
  codec: DeviceLinkTransferCodec,
  deltaContext?: InvokeResultDeltaContext,
): InvokeResultPayload {
  if (!payload.ok || payload.transfer) return payload;
  let text: string | undefined;
  try {
    text = JSON.stringify(payload.result);
  } catch {
    return payload;
  }
  if (text === undefined || text.length > INVOKE_TRANSFER_MAX_CHARS) return payload;
  const taggable = text.length >= INVOKE_TRANSFER_MIN_CHARS;
  const bytes = options.gzip === 1 ? byteLength(text) : 0;
  const compressible = options.gzip === 1 && bytes >= INVOKE_TRANSFER_MIN_GZIP_BYTES;
  if (!taggable && !compressible) return payload;
  const tag = taggable ? codec.contentTag?.(text) : undefined;
  const requestKey = options.requestKey;
  const delta = deltaContext && requestKey && tag !== undefined ? { ...deltaContext, requestKey } : undefined;
  if (tag !== undefined && options.ifNoneMatch === tag) {
    delta?.bases.remember(delta.src, delta.requestKey, tag, text, tag);
    return { ok: true, result: null, transfer: { tag, notModified: true } };
  }
  if (delta && tag !== undefined) {
    const base = options.ifNoneMatch ? delta.bases.get(delta.src, delta.requestKey, options.ifNoneMatch) : undefined;
    delta.bases.remember(delta.src, delta.requestKey, tag, text, base ? options.ifNoneMatch : undefined);
    const patch = base?.tag === options.ifNoneMatch && base
      ? computeInvokeResultPatch(base.text, text, INVOKE_TRANSFER_MAX_CHARS) : null;
    if (patch) {
      return { ok: true, result: null, transfer: { tag, delta: encodeDelta(options, base!.tag, text, patch, codec) } };
    }
  }
  const gzipBase64 = compressible ? gzipWhenSmaller(text, bytes, INVOKE_TRANSFER_GZIP_WRAPPER_BYTES, codec) : undefined;
  if (gzipBase64 !== undefined) {
    return { ok: true, result: null, transfer: { ...(tag ? { tag } : {}), gzipBase64 } };
  }
  return tag ? { ...payload, transfer: { tag } } : payload;
}

function gzipWhenSmaller(text: string, bytes: number, wrapperBytes: number, codec: DeviceLinkTransferCodec): string | undefined {
  if (bytes < INVOKE_TRANSFER_MIN_GZIP_BYTES || !codec.gzipBase64) return undefined;
  const gzipBase64 = codec.gzipBase64(text);
  return gzipBase64.length + wrapperBytes < bytes * 0.9 ? gzipBase64 : undefined;
}

function encodeDelta(
  options: InvokeTransferOptions,
  base: string,
  text: string,
  patch: InvokeResultPatch,
  codec: DeviceLinkTransferCodec,
): InvokeResultDelta {
  const check = { base, length: text.length, sample: sampleInvokeResultText(text) };
  const patchText = JSON.stringify(patch);
  const patchBytes = options.gzip === 1 ? byteLength(patchText) : 0;
  const gzipBase64 = gzipWhenSmaller(patchText, patchBytes, INVOKE_DELTA_GZIP_WRAPPER_BYTES, codec);
  return gzipBase64 !== undefined ? { ...check, gzipBase64 } : { ...check, patch };
}

export class InboundInvokeTransferOptions {
  private readonly options = new Map<string, InboundInvokeTransfer>();

  record(src: string, requestId: string, payload: unknown): void {
    const invoke = payload as InvokePayload | undefined;
    const parsed = parseInvokeTransferOptions(invoke?.transfer);
    if (!parsed) return;
    const transfer: InboundInvokeTransfer = parsed;
    if (parsed.delta && isInvokeDeltaChannel(invoke?.channel)) {
      const requestKey = invokeRequestKey(invoke!);
      if (requestKey) transfer.requestKey = requestKey;
    }
    const key = `${src}\u0000${requestId}`;
    this.options.delete(key);
    this.options.set(key, transfer);
    while (this.options.size > MAX_INBOUND_OPTIONS) {
      this.options.delete(this.options.keys().next().value!);
    }
  }

  get(src: string, requestId: string): InboundInvokeTransfer | undefined {
    return this.options.get(`${src}\u0000${requestId}`);
  }

  clear(): void {
    this.options.clear();
  }
}

interface CachedResult {
  tag: string;
  text: string;
  unverified?: number;
}

export interface PreparedInvokeTransfer {
  payload: InvokePayload;
  decode(
    result: InvokeResultPayload,
    observe?: InvokeDecodeObserver,
  ): InvokeResultPayload | Promise<InvokeResultPayload>;
  retryWithoutBase(): boolean;
}

export type InvokeDecodeObserver = (timing: { inflateMs: number; parseMs: number }) => void;

function decodeClock(): number {
  return globalThis.performance?.now?.() ?? Date.now();
}

class CachedResultPool {
  private readonly entries = new Map<string, CachedResult>();
  private chars = 0;

  get(key: string): CachedResult | undefined {
    return this.entries.get(key);
  }

  forget(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.chars -= entry.text.length;
    this.entries.delete(key);
  }

  remember(key: string, entry: CachedResult): void {
    this.forget(key);
    if (entry.text.length > MAX_CACHE_CHARS) return;
    this.entries.set(key, entry);
    this.chars += entry.text.length;
    while (this.entries.size > MAX_CACHE_ENTRIES || this.chars > MAX_CACHE_CHARS) {
      this.forget(this.entries.keys().next().value!);
    }
  }

  clear(): void {
    this.entries.clear();
    this.chars = 0;
  }
}

interface CacheSlot {
  pool: CachedResultPool;
  key: string;
}

export class InvokeResultCache {
  private readonly deltaListings = new CachedResultPool();
  private readonly otherResults = new CachedResultPool();
  private epoch = 0;

  constructor(private readonly codec: DeviceLinkTransferCodec | undefined) {}

  prepare(dst: string, payload: InvokePayload, noResultCache = false): PreparedInvokeTransfer {
    const key = noResultCache ? null : cacheKey(dst, payload);
    const isDeltaListing = isInvokeDeltaChannel(payload.channel);
    const slot: CacheSlot | null = key ? { pool: isDeltaListing ? this.deltaListings : this.otherResults, key } : null;
    const epoch = this.epoch;
    const cached = slot?.pool.get(slot.key);
    const transfer: InvokeTransferOptions = {};
    if (this.codec?.gunzipBase64) transfer.gzip = 1;
    if (cached && (cached.unverified ?? 0) < MAX_UNVERIFIED_DELTAS) transfer.ifNoneMatch = cached.tag;
    if (slot && transfer.gzip && isDeltaListing) transfer.delta = 1;
    const prepared = transfer.gzip || transfer.ifNoneMatch || transfer.delta ? { ...payload, transfer } : payload;
    const state = { deltaFailed: false };
    return {
      payload: prepared,
      decode: (result, observe) => this.decode(slot, epoch, cached, result, observe, state),
      retryWithoutBase: () => state.deltaFailed,
    };
  }

  clear(): void {
    this.deltaListings.clear();
    this.otherResults.clear();
    this.epoch += 1;
  }

  fence(): void {
    this.epoch += 1;
  }

  private decode(
    slot: CacheSlot | null,
    epoch: number,
    cached: CachedResult | undefined,
    result: InvokeResultPayload,
    observe?: InvokeDecodeObserver,
    state?: { deltaFailed: boolean },
  ): InvokeResultPayload | Promise<InvokeResultPayload> {
    if (!result.ok || !result.transfer) return result;
    const transfer = result.transfer;
    const failed = (err: unknown): InvokeResultPayload => ({
      ok: false,
      error: {
        code: 'IPC_ERROR',
        message: `[INTERNAL] invalid invoke result transfer: ${err instanceof Error ? err.message : String(err)}`,
      },
    });
    const startedAt = decodeClock();
    const parsed = (text: string): InvokeResultPayload => {
      const inflatedAt = decodeClock();
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch (err) {
        return failed(err);
      }
      try {
        observe?.({ inflateMs: inflatedAt - startedAt, parseMs: decodeClock() - inflatedAt });
      } catch { }
      return this.finishDecode(slot, epoch, transfer, text, value);
    };
    if (transfer.notModified) {
      if (!cached || cached.tag !== transfer.tag) return failed(new Error('unexpected notModified'));
      return this.finishDecodeParsed(parsed(cached.text), slot, cached.unverified);
    }
    if (transfer.delta) {
      return this.decodeDelta(slot, cached, transfer, (text, value, inflatedAt) => {
        try {
          observe?.({ inflateMs: inflatedAt - startedAt, parseMs: decodeClock() - inflatedAt });
        } catch { }
        const unverified = this.codec?.contentTag ? 0 : (cached?.unverified ?? 0) + 1;
        return this.finishDecode(slot, epoch, transfer, text, value, unverified);
      }, state);
    }
    if (typeof transfer.gzipBase64 === 'string') {
      if (this.codec?.gunzipBase64Async) {
        return this.codec.gunzipBase64Async(transfer.gzipBase64, INVOKE_TRANSFER_MAX_CHARS)
          .then(parsed, failed);
      }
      if (!this.codec?.gunzipBase64) return failed(new Error('unexpected gzip result'));
      let text: string;
      try {
        text = this.codec.gunzipBase64(transfer.gzipBase64, INVOKE_TRANSFER_MAX_CHARS);
      } catch (err) {
        return failed(err);
      }
      return parsed(text);
    }
    let text: string;
    try {
      text = JSON.stringify(result.result);
    } catch (err) {
      return failed(err);
    }
    return this.finishDecode(slot, epoch, transfer, text, result.result, this.codec?.contentTag ? 0 : 1);
  }

  private finishDecodeParsed(result: InvokeResultPayload, slot: CacheSlot | null, unverified: number | undefined): InvokeResultPayload {
    if (result.ok && slot && unverified) {
      const entry = slot.pool.get(slot.key);
      if (entry) entry.unverified = unverified;
    }
    return result;
  }

  private decodeDelta(
    slot: CacheSlot | null,
    cached: CachedResult | undefined,
    transfer: InvokeResultTransfer,
    finish: (text: string, value: unknown, inflatedAt: number) => InvokeResultPayload,
    state?: { deltaFailed: boolean },
  ): InvokeResultPayload | Promise<InvokeResultPayload> {
    const delta = transfer.delta!;
    const failed = (err: unknown): InvokeResultPayload => {
      if (slot && slot.pool.get(slot.key) === cached) slot.pool.forget(slot.key);
      if (state) state.deltaFailed = true;
      return {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: `[INTERNAL] invalid invoke result delta: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    };
    const rebuild = (patch: unknown, inflatedAt = decodeClock()): InvokeResultPayload => {
      try {
        if (!cached || cached.tag !== delta.base) throw new Error('unexpected delta base');
        const { text, value } = applyInvokeResultPatchValue(cached.text, patch as InvokeResultPatch, INVOKE_TRANSFER_MAX_CHARS);
        if (text.length !== delta.length) throw new Error('delta length mismatch');
        if (sampleInvokeResultText(text) !== delta.sample) throw new Error('delta sample mismatch');
        if (this.codec?.contentTag && this.codec.contentTag(text) !== transfer.tag) throw new Error('delta tag mismatch');
        return finish(text, value, inflatedAt);
      } catch (err) {
        return failed(err);
      }
    };
    if (typeof delta.gzipBase64 === 'string') {
      const parsePatch = (text: string) => {
        const inflatedAt = decodeClock();
        try {
          return rebuild(JSON.parse(text), inflatedAt);
        } catch (err) {
          return failed(err);
        }
      };
      if (this.codec?.gunzipBase64Async) {
        return this.codec.gunzipBase64Async(delta.gzipBase64, INVOKE_TRANSFER_MAX_CHARS).then(parsePatch, failed);
      }
      if (!this.codec?.gunzipBase64) return failed(new Error('unexpected gzip delta'));
      let text: string;
      try {
        text = this.codec.gunzipBase64(delta.gzipBase64, INVOKE_TRANSFER_MAX_CHARS);
      } catch (err) {
        return failed(err);
      }
      return parsePatch(text);
    }
    return rebuild(delta.patch);
  }

  private finishDecode(
    slot: CacheSlot | null,
    epoch: number,
    transfer: InvokeResultTransfer,
    text: string,
    value: unknown,
    unverified = 0,
  ): InvokeResultPayload {
    if (slot && epoch === this.epoch) {
      if (typeof transfer.tag === 'string' && transfer.tag.length <= MAX_TAG_CHARS) {
        slot.pool.remember(slot.key, { tag: transfer.tag, text, ...(unverified ? { unverified } : {}) });
      } else {
        slot.pool.forget(slot.key);
      }
    }
    return { ok: true, result: value };
  }
}

function ghostComposerTransferKey(args: readonly unknown[] | undefined): string {
  const options = args?.[1];
  if (options && typeof options === 'object' && !Array.isArray(options)
    && (options as { iconRefs?: unknown }).iconRefs === 1) {
    return (options as { omitIcons?: unknown }).omitIcons === true
      ? 'ghosts:composer-list\u0000iconRefs:omit'
      : 'ghosts:composer-list\u0000iconRefs';
  }
  return 'ghosts:composer-list\u0000legacy';
}

function invokeRequestKey(payload: InvokePayload): string | null {
  if (payload.channel === 'ghosts:composer-list') {
    return ghostComposerTransferKey(payload.args);
  }
  if (
    payload.channel === 'local-db:sessions:list'
    || payload.channel === 'maker:schedule:list-sidebar-index-runs'
  ) {
    const normalized = normalizeRemoteListingArgsKey(payload.channel, payload.args, {
      preserveWireEncodingFlags: true,
    });
    if (normalized) return normalized.key.length <= MAX_CACHE_KEY_CHARS ? normalized.key : null;
  }
  let args: string;
  try {
    args = JSON.stringify(payload.args ?? []);
  } catch {
    return null;
  }
  const key = `${payload.channel}\u0000${args}`;
  return key.length <= MAX_CACHE_KEY_CHARS ? key : null;
}

function cacheKey(dst: string, payload: InvokePayload): string | null {
  const request = invokeRequestKey(payload);
  const key = request ? `${dst}\u0000${request}` : null;
  return key && key.length <= MAX_CACHE_KEY_CHARS ? key : null;
}
