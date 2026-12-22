import { byteLength } from '@cindy/device-link';
import { extractSegments, MAX_BINARY_SEGMENTS, restoreSegments } from './binarySegments.js';

export const SESSION_LANES = ['control', 'normal', 'background'] as const;
export type SessionLane = typeof SESSION_LANES[number];
export type SessionMessageClass = 'control' | 'request' | 'result' | 'push';

export const MAX_SESSION_MESSAGE_BYTES = 16 * 1024 * 1024;
export const BULK_REQUEST_BYTES = 256 * 1024;
export const MAX_SESSION_HELD_BYTES = 64 * 1024 * 1024;
export const BODY_STREAM_BYTES = 64 * 1024;
const INLINE_RESULT_PREFIX_BYTES = 4 + 64;
const MAX_ABANDONABLE_BODIES = 256;
const MAX_OPEN_BODIES = 1024;
const MAX_ABANDONED_KEYS = 1024;

const LANE_INDEX: Record<SessionLane, number> = { control: 0, normal: 1, background: 2 };
const encoder = new TextEncoder(), decoder = new TextDecoder();

interface Frame {
  m?: unknown; c: SessionMessageClass; p?: [number, number, number]; r?: number; b?: number; o?: 1; z?: [number, number]; i?: string; x?: number;
  y?: number[];
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFrame(value: unknown, lane: SessionLane): value is Frame {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { m, c, p, r, b, o, z, i, x, y } = value as Record<string, unknown>;
  if (x !== undefined) return c === 'control' && lane === 'control' && m === undefined && z === undefined && isCount(x) && x > 0;
  return (c === 'control' || c === 'request' || c === 'result' || c === 'push')
    && (p === undefined || (Array.isArray(p) && p.length === SESSION_LANES.length && p.every(isCount)))
    && (r === undefined || isCount(r))
    && (b === undefined || isCount(b))
    && (o === undefined || (o === 1 && c === 'request' && lane === 'background'))
    && (z === undefined || (m === undefined && Array.isArray(z) && z.length === 2 && z.every(isCount) && (z[1] as number) <= MAX_SESSION_MESSAGE_BYTES))
    && (i === undefined || (z !== undefined && c === 'result' && typeof i === 'string' && i.length <= 256))
    && (y === undefined || (z !== undefined && Array.isArray(y) && y.length >= 2 && y.length <= MAX_BINARY_SEGMENTS + 1 && y.every(isCount)
      && (y as number[]).reduce((total, part) => total + part, 0) === (z as number[])[1]));
}
export interface SessionSendOptions { unordered?: boolean; afterEarlier?: boolean; id?: string }

export interface SessionLanesOptions {
  write(lane: SessionLane, bytes: Uint8Array): void;
  deliver(message: unknown, lane: SessionLane): void | Promise<void>;
  onError(error: Error): void;
  openBody?(lane: SessionLane, key: number): import('../types.js').SessionBodyWriter | null;
  onProgress?(id: string, received: number, total: number): void;
  onInlineResult?(id: string, complete: boolean): void;
}

interface InboundBody { chunks: Uint8Array[]; length: number; ended: boolean; total?: number; id?: string }

export class SessionLanes {
  private readonly sentPushes: [number, number, number] = [0, 0, 0];
  private sentNormalRequests = 0;
  private readonly deliveredPushes: [number, number, number] = [0, 0, 0];
  private deliveredNormalRequests = 0;
  private sentMovedRequests = 0;
  private deliveredMovedRequests = 0;
  private readonly inbound: Inbound[] = SESSION_LANES.map(() => ({ chunks: [], length: 0, queue: [], busy: false }));
  private heldBytes = 0;
  private closed = false;
  private nextBodyKey = 1 + Math.floor(Math.random() * 0x3fffffff);
  private readonly outgoingBodies = new Map<string, { writer: import('../types.js').SessionBodyWriter; key: number }>();
  private readonly inboundBodies = new Map<number, InboundBody>();
  private readonly abandonedKeys = new Set<number>();

  constructor(private readonly options: SessionLanesOptions) {}

  send(lane: SessionLane, kind: SessionMessageClass, message: unknown, options: SessionSendOptions = {}): SessionLane {
    if (this.closed) throw new Error('AGENT_NET_SESSION_CLOSED');
    const frame: Frame = { m: message, c: kind };
    if (kind === 'result' || options.afterEarlier) frame.p = [...this.sentPushes] as [number, number, number];
    if ((kind === 'request' && lane === 'control') || options.afterEarlier) frame.r = this.sentNormalRequests;
    const ordered = (kind === 'request' && lane !== 'background' && !options.unordered) || options.afterEarlier;
    if (ordered && this.sentMovedRequests > 0) frame.b = this.sentMovedRequests;
    const json = JSON.stringify(message) as string | undefined;
    const jsonBytes = json === undefined ? 0 : byteLength(json);
    const encodeStamps = () => (json === undefined ? JSON.stringify(frame) : JSON.stringify({ ...frame, m: undefined }));
    let stampsJson = encodeStamps();
    let bodyBytes = json === undefined ? byteLength(stampsJson) : 5 + jsonBytes + byteLength(stampsJson);
    let moved = false;
    if (kind === 'request' && lane !== 'background' && bodyBytes > BULK_REQUEST_BYTES) {
      lane = 'background';
      moved = true;
      frame.r = this.sentNormalRequests;
      delete frame.b;
      if (!options.unordered) frame.o = 1;
      stampsJson = encodeStamps();
      bodyBytes = json === undefined ? byteLength(stampsJson) : 5 + jsonBytes + byteLength(stampsJson);
    }
    const index = LANE_INDEX[lane];
    if (bodyBytes > MAX_SESSION_MESSAGE_BYTES) throw new Error('PAYLOAD_TOO_LARGE');
    if (bodyBytes >= BODY_STREAM_BYTES && json !== undefined && this.options.openBody) {
      const key = this.nextBodyKey;
      const writer = this.options.openBody(lane, key);
      if (writer) {
        this.nextBodyKey = this.nextBodyKey >= 0x7fffffff ? 1 : this.nextBodyKey + 1;
        const { json: text, segments } = extractSegments(message, json);
        const content = encoder.encode(text);
        const total = segments.reduce((sum, segment) => sum + segment.length, content.length);
        const { m: _message, ...stamps } = frame;
        const stub: Frame = { ...stamps, z: [key, total], ...(kind === 'result' && options.id ? { i: options.id } : {}),
          ...(segments.length ? { y: [content.length, ...segments.map(segment => segment.length)] } : {}) };
        this.writeFrame(lane, encoder.encode(JSON.stringify(stub)));
        writer.write(content);
        for (const segment of segments) writer.write(segment);
        writer.finish();
        if (kind === 'result' && options.id) {
          if (this.outgoingBodies.size >= MAX_ABANDONABLE_BODIES) this.outgoingBodies.delete(this.outgoingBodies.keys().next().value as string);
          this.outgoingBodies.set(options.id, { writer, key });
        }
        this.counted(kind, lane, index, moved, options);
        return lane;
      }
    }
    this.writeInlineFrame(lane, json, stampsJson, jsonBytes, bodyBytes);
    this.counted(kind, lane, index, moved, options);
    return lane;
  }

  private writeInlineFrame(lane: SessionLane, json: string | undefined, stampsJson: string, jsonBytes: number, bodyBytes: number): void {
    const bytes = new Uint8Array(4 + bodyBytes);
    new DataView(bytes.buffer).setUint32(0, bodyBytes, false);
    if (typeof encoder.encodeInto === 'function') {
      if (json === undefined) {
        encoder.encodeInto(stampsJson, bytes.subarray(4));
      } else {
        bytes[4] = 0x7b;
        bytes[5] = 0x22;
        bytes[6] = 0x6d;
        bytes[7] = 0x22;
        bytes[8] = 0x3a;
        encoder.encodeInto(json, bytes.subarray(9, 9 + jsonBytes));
        bytes[9 + jsonBytes] = 0x2c;
        encoder.encodeInto(stampsJson.slice(1), bytes.subarray(10 + jsonBytes));
      }
    } else {
      const encoded = encoder.encode(json === undefined ? stampsJson : `{"m":${json},${stampsJson.slice(1)}`);
      bytes.set(encoded, 4);
    }
    this.options.write(lane, bytes);
  }

  private writeFrame(lane: SessionLane, body: Uint8Array): void {
    const bytes = new Uint8Array(4 + body.length);
    new DataView(bytes.buffer).setUint32(0, body.length, false);
    bytes.set(body, 4);
    this.options.write(lane, bytes);
  }

  private counted(kind: SessionMessageClass, lane: SessionLane, index: number, moved: boolean, options: SessionSendOptions): void {
    if (kind === 'push') this.sentPushes[index]++;
    if (kind === 'request' && lane === 'normal') this.sentNormalRequests++;
    if (moved && !options.unordered) this.sentMovedRequests++;
  }

  abandonResult(id: string): boolean {
    const body = this.outgoingBodies.get(id);
    if (!body) return false;
    this.outgoingBodies.delete(id);
    body.writer.abandon();
    if (!this.closed) this.writeFrame('control', encoder.encode(JSON.stringify({ c: 'control', x: body.key } satisfies Frame)));
    return true;
  }

  receiveBody(key: number, bytes: Uint8Array | null): void {
    if (this.closed || this.abandonedKeys.has(key)) return;
    let body = this.inboundBodies.get(key);
    if (!body) {
      if (bytes === null) return;
      if (this.inboundBodies.size >= MAX_OPEN_BODIES) { this.fail(new Error('AGENT_NET_SESSION_BACKLOG')); return; }
      body = { chunks: [], length: 0, ended: false };
      this.inboundBodies.set(key, body);
    }
    if (bytes === null) { body.ended = true; this.pump(); return; }
    if (body.ended) { this.fail(new Error('AGENT_NET_SESSION_FRAME_INVALID')); return; }
    if (!bytes.length) return;
    const retained = bytes.buffer.byteLength > bytes.byteLength * 2 ? bytes.slice() : bytes;
    body.chunks.push(retained); body.length += retained.length; this.heldBytes += retained.length;
    if (body.length > (body.total ?? MAX_SESSION_MESSAGE_BYTES)) { this.fail(new Error('AGENT_NET_SESSION_FRAME_TOO_LARGE')); return; }
    if (this.heldBytes > MAX_SESSION_HELD_BYTES) { this.fail(new Error('AGENT_NET_SESSION_BACKLOG')); return; }
    if (body.id !== undefined) this.options.onProgress?.(body.id, body.length, body.total!);
    if (body.length === body.total) this.pump();
  }

  receive(lane: SessionLane, bytes: Uint8Array): void {
    if (this.closed) return;
    const state = this.inbound[LANE_INDEX[lane]];
    if (bytes.length) { state.chunks.push(bytes); state.length += bytes.length; }
    while (state.length >= 4) {
      const head = peek(state, 4);
      const length = new DataView(head.buffer, head.byteOffset, 4).getUint32(0, false);
      if (length > MAX_SESSION_MESSAGE_BYTES) { this.fail(new Error('AGENT_NET_SESSION_FRAME_TOO_LARGE')); return; }
      if (state.length < 4 + length) {
        if (this.options.onInlineResult && state.length >= INLINE_RESULT_PREFIX_BYTES
          && state.length - bytes.length < INLINE_RESULT_PREFIX_BYTES) {
          const prefix = decoder.decode(peek(state, INLINE_RESULT_PREFIX_BYTES).subarray(4));
          const id = /^\{"m":\{"t":"result","id":"([^"\\]+)",/.exec(prefix)?.[1];
          state.inlineResultId = id;
        }
        if (state.inlineResultId && bytes.length) this.options.onInlineResult?.(state.inlineResultId, false);
        break;
      }
      state.inlineResultId = undefined;
      const body = take(state, 4 + length).subarray(4);
      let frame: unknown;
      try { frame = JSON.parse(decoder.decode(body)); }
      catch { this.fail(new Error('AGENT_NET_SESSION_FRAME_INVALID')); return; }
      if (!isFrame(frame, lane)) {
        this.fail(new Error('AGENT_NET_SESSION_FRAME_INVALID')); return;
      }
      if (frame.x !== undefined) { this.bodyAbandoned(frame.x); continue; }
      if (frame.z && !this.expectBody(frame)) return;
      if (frame.c === 'result' && !frame.z) {
        const message = frame.m as { t?: unknown; id?: unknown } | undefined;
        if (message?.t === 'result' && typeof message.id === 'string') this.options.onInlineResult?.(message.id, true);
      }
      state.queue.push({ frame, bytes: length });
      this.heldBytes += length;
    }
    if (this.heldBytes + state.length > MAX_SESSION_HELD_BYTES) { this.fail(new Error('AGENT_NET_SESSION_BACKLOG')); return; }
    const chunkCount = state.chunks.length;
    if (chunkCount > 0) {
      const head = state.chunks[0];
      if (head.buffer.byteLength > head.byteLength * 2) state.chunks[0] = head.slice();
      if (chunkCount > 1) {
        const tail = state.chunks[chunkCount - 1];
        if (tail.buffer.byteLength > tail.byteLength * 2) state.chunks[chunkCount - 1] = tail.slice();
      }
    }
    this.pump();
  }

  close(): void {
    this.closed = true;
    for (const state of this.inbound) { state.queue.length = 0; state.chunks = []; state.length = 0; }
    this.inboundBodies.clear();
    this.outgoingBodies.clear();
    this.abandonedKeys.clear();
    this.heldBytes = 0;
  }

  private bodyAbandoned(key: number): void {
    if (this.abandonedKeys.size >= MAX_ABANDONED_KEYS) this.abandonedKeys.delete(this.abandonedKeys.values().next().value as number);
    this.abandonedKeys.add(key);
    const body = this.inboundBodies.get(key);
    if (!body) return;
    this.heldBytes -= body.length;
    body.chunks = []; body.length = 0; body.ended = true;
  }

  private expectBody(frame: Frame): boolean {
    const [key, total] = frame.z!;
    let body = this.inboundBodies.get(key);
    if (!body) {
      if (this.inboundBodies.size >= MAX_OPEN_BODIES) { this.fail(new Error('AGENT_NET_SESSION_BACKLOG')); return false; }
      body = { chunks: [], length: 0, ended: false };
      this.inboundBodies.set(key, body);
    }
    if (body.total !== undefined || body.length > total) { this.fail(new Error('AGENT_NET_SESSION_FRAME_INVALID')); return false; }
    body.total = total;
    if (this.abandonedKeys.has(key)) { body.ended = true; return true; }
    body.id = frame.i;
    if (body.id !== undefined && body.length > 0) this.options.onProgress?.(body.id, body.length, total);
    return true;
  }

  private ready(lane: number, frame: Frame): boolean {
    if (frame.z) {
      const body = this.inboundBodies.get(frame.z[0]);
      if (!body || (!body.ended && body.length < frame.z[1])) return false;
    }
    if (frame.p && frame.p.some((count, index) => this.deliveredPushes[index] < count)) return false;
    if (frame.r !== undefined && this.deliveredNormalRequests < frame.r) return false;
    if (frame.b !== undefined && this.deliveredMovedRequests < frame.b) return false;
    return true;
  }

  private pumping = false;
  private pumpAgain = false;

  private pump(): void {
    if (this.pumping) { this.pumpAgain = true; return; }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        for (let lane = 0; lane < this.inbound.length && !this.closed; lane++) {
          const state = this.inbound[lane];
          while (!state.busy && !this.closed) {
            let pick = -1;
            for (let index = 0; index < state.queue.length; index++) {
              const entry = state.queue[index];
              if (index > 0 && entry.frame.c !== 'result') break;
              if (this.ready(lane, entry.frame)) { pick = index; break; }
              if (entry.frame.c !== 'result' || !entry.frame.z) break;
            }
            if (pick < 0) break;
            const head = pick === 0 ? state.queue.shift()! : state.queue.splice(pick, 1)[0];
            this.heldBytes -= head.bytes;
            let message = head.frame.m;
            if (head.frame.z) {
              const [key, total] = head.frame.z;
              const body = this.inboundBodies.get(key)!;
              this.inboundBodies.delete(key);
              this.heldBytes -= body.length;
              if (body.length < total) { this.delivered(lane, head.frame); this.pumpAgain = true; continue; }
              try {
                const bytes = join(body.chunks, body.length), y = head.frame.y;
                if (!y) message = JSON.parse(decoder.decode(bytes));
                else {
                  const segments: Uint8Array[] = [];
                  for (let index = 1, offset = y[0]; index < y.length; offset += y[index], index++) segments.push(bytes.subarray(offset, offset + y[index]));
                  message = restoreSegments(decoder.decode(bytes.subarray(0, y[0])), segments);
                }
              } catch { this.fail(new Error('AGENT_NET_SESSION_FRAME_INVALID')); return; }
            }
            state.busy = true;
            let result: void | Promise<void> = undefined;
            try { result = this.options.deliver(message, SESSION_LANES[lane]); } catch { result = undefined; }
            if (result && typeof (result as Promise<void>).then === 'function') {
              const settle = () => { this.delivered(lane, head.frame); this.pump(); };
              (result as Promise<void>).then(settle, settle);
            } else {
              this.delivered(lane, head.frame);
              this.pumpAgain = true;
            }
          }
        }
      } while (this.pumpAgain && !this.closed);
    } finally { this.pumping = false; }
  }

  private delivered(lane: number, frame: Frame): void {
    this.inbound[lane].busy = false;
    if (frame.c === 'push') this.deliveredPushes[lane]++;
    if (frame.c === 'request' && lane === LANE_INDEX.normal) this.deliveredNormalRequests++;
    if (frame.c === 'request' && frame.o === 1) this.deliveredMovedRequests++;
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.close();
    this.options.onError(error);
  }
}

interface Inbound { inlineResultId?: string; chunks: Uint8Array[]; length: number; queue: Array<{ frame: Frame; bytes: number }>; busy: boolean }

function join(chunks: Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

function peek(state: Inbound, count: number): Uint8Array {
  const first = state.chunks[0];
  if (first.length >= count) return first.subarray(0, count);
  const out = new Uint8Array(count);
  let filled = 0;
  for (const chunk of state.chunks) {
    const part = chunk.subarray(0, count - filled);
    out.set(part, filled);
    filled += part.length;
    if (filled === count) break;
  }
  return out;
}

function take(state: Inbound, count: number): Uint8Array {
  state.length -= count;
  const first = state.chunks[0];
  if (first.length >= count) {
    if (first.length === count) state.chunks.shift();
    else state.chunks[0] = first.subarray(count);
    return first.subarray(0, count);
  }
  const out = new Uint8Array(count);
  let filled = 0, used = 0;
  while (filled < count) {
    const chunk = state.chunks[used];
    const part = chunk.subarray(0, count - filled);
    out.set(part, filled);
    filled += part.length;
    if (part.length === chunk.length) used++;
    else state.chunks[used] = chunk.subarray(part.length);
  }
  state.chunks.splice(0, used);
  return out;
}
