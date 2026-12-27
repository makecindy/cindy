import http from 'node:http';
import {
  isLiveScreenOnlyInput,
  type DesktopInput,
  type RemoteDesktopLeaseScreen,
  type RemoteLiveScreen,
} from '@cindy/device-link';
import { createLogger } from '../logger';
import type { LiveScreenEvent, LiveScreenOpened } from '../cindy-brain/liveScreenHost';

const log = createLogger('remote-desktop:live-screen');

export interface LiveScreenSource {
  open(plugin: string, id: string, identity?: string): Promise<LiveScreenOpened>;
  input(plugin: string, id: string, events: LiveScreenEvent[], identity?: string): Promise<void>;
  control(
    plugin: string,
    id: string,
    options: { fps?: number; keyframe?: boolean },
    identity?: string,
  ): Promise<void>;
  close(plugin: string, id: string, identity?: string): Promise<void>;
}

export interface LiveScreenProvider extends LiveScreenSource {
  open(
    plugin: string,
    id: string,
    identity?: string,
    options?: { reconnect: boolean },
  ): Promise<LiveScreenOpened>;
  list(options?: { bypassBackoffFor?: string; keepLastKnown?: boolean }): Promise<RemoteLiveScreen[]>;
}

export const LIVE_SCREEN_MESSAGE = {
  description: 0x01,
  key: 0x02,
  delta: 0x03,
  jpeg: 0x04,
  png: 0x06,
  screen: 0x10,
} as const;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
const KEEPALIVE_MS = 20_000;
const MAX_WAITING_INPUT = 512;
const MAX_WAITING_TYPING = 32;
const MAX_BATCH_EVENTS = 64;
const isTyping = (event: LiveScreenEvent) => event.kind === 'key' || event.kind === 'text';
const MODIFIERS: Record<string, string> = {
  ShiftLeft: 'shift',
  ControlLeft: 'control',
  AltLeft: 'option',
  MetaLeft: 'command',
};

const EMPTY_BUFFER = Buffer.alloc(0);

export class LiveScreenFramer {
  private chunks: Buffer[] = [];
  private headIndex = 0;
  private headOffset = 0;
  private bufferedBytes = 0;
  private expectedLength: number | null = null;

  reset(): void {
    this.chunks.length = 0;
    this.headIndex = 0;
    this.headOffset = 0;
    this.bufferedBytes = 0;
    this.expectedLength = null;
  }

  push(chunk: Buffer): Uint8Array[] {
    if (chunk.length === 0) return [];
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.length;
    const messages: Uint8Array[] = [];
    while (true) {
      if (this.expectedLength === null) {
        if (this.bufferedBytes < 4) break;
        const length = this.readHeaderLength();
        if (length < 1 || length > MAX_MESSAGE_BYTES) {
          this.reset();
          throw new Error('DESKTOP_SCREEN_FRAME_INVALID');
        }
        this.expectedLength = length;
      }
      if (this.bufferedBytes < this.expectedLength) break;
      const length = this.expectedLength;
      this.expectedLength = null;
      messages.push(this.readPayload(length));
    }
    return messages;
  }

  private readHeaderLength(): number {
    const head = this.chunks[this.headIndex];
    if (head.length - this.headOffset >= 4) {
      const length = head.readUInt32BE(this.headOffset);
      this.advance(4);
      return length;
    }
    let length = 0;
    for (let i = 0; i < 4; i++) {
      const current = this.chunks[this.headIndex];
      length = (length << 8) | current[this.headOffset];
      this.advance(1);
    }
    return length >>> 0;
  }

  private readPayload(length: number): Uint8Array {
    const payload = new Uint8Array(length);
    let written = 0;
    while (written < length) {
      const head = this.chunks[this.headIndex];
      const available = head.length - this.headOffset;
      const take = Math.min(available, length - written);
      head.copy(payload, written, this.headOffset, this.headOffset + take);
      written += take;
      this.advance(take);
    }
    return payload;
  }

  private advance(bytes: number): void {
    this.headOffset += bytes;
    this.bufferedBytes -= bytes;
    if (this.bufferedBytes === 0) {
      this.chunks.length = 0;
      this.headIndex = 0;
      this.headOffset = 0;
      return;
    }
    if (this.headOffset === this.chunks[this.headIndex].length) {
      this.chunks[this.headIndex] = EMPTY_BUFFER;
      this.headIndex += 1;
      this.headOffset = 0;
      if (this.headIndex >= 64 && this.headIndex * 2 >= this.chunks.length) {
        this.chunks = this.chunks.slice(this.headIndex);
        this.headIndex = 0;
      }
    }
  }
}

export class LiveScreenInputMapper {
  private held = new Set<string>();
  reset(): void {
    this.held.clear();
  }
  map(events: DesktopInput[]): LiveScreenEvent[] {
    const mapped: LiveScreenEvent[] = [];
    for (const event of events) {
      if (isLiveScreenOnlyInput(event)) mapped.push(event as LiveScreenEvent);
      else if (event.kind === 'text') mapped.push({ kind: 'text', text: event.text });
      else if (event.kind === 'release') {
        this.held.clear();
        mapped.push({ kind: 'release' });
      } else if (event.kind === 'key') {
        const modifier = MODIFIERS[event.code];
        if (modifier) {
          if (event.down) this.held.add(modifier);
          else this.held.delete(modifier);
        } else if (event.down)
          mapped.push({
            kind: 'key',
            code: event.code,
            ...(this.held.size ? { modifiers: [...this.held] } : {}),
          });
      } else throw new Error('INVALID_REQUEST');
    }
    return mapped;
  }
}

export class LiveScreenSession {
  private opened: LiveScreenOpened | null;
  private reopening: Promise<void> | null = null;
  private request: http.ClientRequest | null = null;
  private queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private waiter: ((messages: Uint8Array[] | null) => void) | null = null;
  private streamEnded = false;
  private awaitingKey = false;
  private connectGeneration = 0;
  private closed = false;
  private uprightShape: { width: number; height: number } | null = null;
  private readonly shapeListeners = new Set<(shape: { width: number; height: number }) => void>();
  private inputChain = Promise.resolve();
  private waiting: LiveScreenEvent[] = [];
  private waitingTyping = 0;
  private sending = false;
  private touching = false;
  private readonly mapper = new LiveScreenInputMapper();
  private closing: Promise<void> | null = null;
  private readonly keepalive: ReturnType<typeof setInterval>;
  private keepaliveFailures = 0;

  constructor(
    readonly plugin: string,
    readonly id: string,
    readonly screen: RemoteDesktopLeaseScreen,
    readonly size: { width: number; height: number },
    opened: LiveScreenOpened,
    private readonly source: LiveScreenSource,
    private readonly ended: () => void,
  ) {
    this.opened = opened;
    this.keepalive = setInterval(() => {
      void this.source.control(this.plugin, this.id, {}).then(
        () => {
          this.keepaliveFailures = 0;
        },
        () => {
          if (++this.keepaliveFailures >= 3) this.end();
        },
      );
    }, KEEPALIVE_MS);
    this.keepalive.unref?.();
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('DESKTOP_SCREEN_ENDED');
    this.disconnect();
    const generation = ++this.connectGeneration;
    await this.reopening;
    if (this.closed || generation !== this.connectGeneration)
      throw new Error('DESKTOP_SCREEN_ENDED');
    let opened: LiveScreenOpened;
    try {
      opened = this.opened ?? (await this.source.open(this.plugin, this.id));
    } catch (error) {
      if (error instanceof Error && /DESKTOP_SCREEN_NOT_(RUNNING|FOUND)/.test(error.message))
        this.end();
      throw error;
    }
    this.opened = null;
    if (this.closed || generation !== this.connectGeneration)
      throw new Error('DESKTOP_SCREEN_ENDED');
    this.streamEnded = false;
    await new Promise<void>((resolve, reject) => {
      const framer = new LiveScreenFramer();
      const request = http.get(opened.url, { agent: false, timeout: 10_000 }, (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error('DESKTOP_SCREEN_UNAVAILABLE'));
          return;
        }
        request.setTimeout(0);
        resolve();
        response.on('data', (chunk: Buffer) => {
          if (generation !== this.connectGeneration) return;
          try {
            for (const message of framer.push(chunk)) this.enqueue(message);
          } catch (error) {
            log.warn('Live screen stream rejected', error);
            request.destroy();
          }
        });
        response.on('close', () => {
          if (generation === this.connectGeneration) this.streamClosed();
        });
      });
      request.on('timeout', () => request.destroy(new Error('DESKTOP_SCREEN_TIMEOUT')));
      request.on('error', (error) => {
        reject(error);
        if (generation === this.connectGeneration) this.streamClosed();
      });
      this.request = request;
    });
  }

  get shape(): { width: number; height: number } | null {
    return this.uprightShape;
  }

  onShape(listener: (shape: { width: number; height: number }) => void): () => void {
    this.shapeListeners.add(listener);
    return () => this.shapeListeners.delete(listener);
  }

  private enqueue(message: Uint8Array): void {
    const type = message[0];
    if (type === LIVE_SCREEN_MESSAGE.screen) {
      const shape = uprightShape(message);
      const previous = this.uprightShape;
      this.uprightShape = shape;
      if (shape && (shape.width !== previous?.width || shape.height !== previous?.height))
        for (const listener of [...this.shapeListeners]) listener(shape);
    }
    if (type === LIVE_SCREEN_MESSAGE.key) this.awaitingKey = false;
    if (type === LIVE_SCREEN_MESSAGE.delta && this.awaitingKey) return;
    if (this.queuedBytes + message.length > MAX_QUEUED_BYTES) {
      this.queue = this.queue.filter(
        (item) =>
          item[0] === LIVE_SCREEN_MESSAGE.description || item[0] === LIVE_SCREEN_MESSAGE.screen,
      );
      this.queuedBytes = this.queue.reduce((sum, item) => sum + item.length, 0);
      this.requestKeyframe();
      if (type === LIVE_SCREEN_MESSAGE.delta) return;
    }
    this.queue.push(message);
    this.queuedBytes += message.length;
    this.flush();
  }

  private flush(): void {
    if (!this.waiter || (!this.queue.length && !this.streamEnded)) return;
    const waiter = this.waiter;
    this.waiter = null;
    const messages = this.queue;
    this.queue = [];
    this.queuedBytes = 0;
    waiter(messages.length || !this.streamEnded ? messages : null);
  }

  private streamClosed(): void {
    this.request = null;
    this.streamEnded = true;
    this.flush();
    this.reopening ??= this.reopen().finally(() => {
      this.reopening = null;
    });
  }

  private async reopen(): Promise<void> {
    if (this.closed || this.opened) return;
    try {
      const opened = await this.source.open(this.plugin, this.id);
      if (!this.closed) this.opened ??= opened;
    } catch (error) {
      if (error instanceof Error && /DESKTOP_SCREEN_NOT_(RUNNING|FOUND)/.test(error.message))
        this.end();
    }
  }

  private requestKeyframe(): void {
    this.awaitingKey = true;
    void this.source.control(this.plugin, this.id, { keyframe: true }).catch(() => {});
  }

  pull(waitMs: number, keyframe = false): Promise<Uint8Array[] | null> {
    if (keyframe) {
      this.queue = this.queue.filter((item) => item[0] !== LIVE_SCREEN_MESSAGE.delta);
      this.queuedBytes = this.queue.reduce((sum, item) => sum + item.length, 0);
      this.requestKeyframe();
    }
    this.waiter?.([]);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiter === settle) {
          this.waiter = null;
          resolve([]);
        }
      }, waitMs);
      const settle = (messages: Uint8Array[] | null) => {
        clearTimeout(timer);
        resolve(messages);
      };
      this.waiter = settle;
      this.flush();
    });
  }

  disconnect(): void {
    this.connectGeneration++;
    this.request?.destroy();
    this.request = null;
    this.queue = [];
    this.queuedBytes = 0;
    this.awaitingKey = false;
    this.streamEnded = true;
    this.flush();
  }

  input(events: DesktopInput[]): void {
    const mapped = this.mapper.map(events);
    if (!mapped.length || this.closed) return;
    if (this.waiting.length + mapped.filter((e) => !isTyping(e)).length > MAX_WAITING_INPUT)
      throw new Error('DESKTOP_INPUT_BUSY');
    let dropped = 0;
    for (const event of mapped) {
      if (event.kind === 'touch')
        this.touching = event.touches.some((t) => t.phase !== 'ended' && t.phase !== 'cancelled');
      else if (event.kind === 'release') this.touching = false;
      if (isTyping(event)) {
        if (this.waitingTyping >= MAX_WAITING_TYPING) {
          dropped++;
          continue;
        }
        this.waitingTyping++;
      }
      const last = this.waiting.at(-1);
      if (last && isTouchMove(event) && isTouchMove(last) && sameFingers(last, event)) {
        this.waiting[this.waiting.length - 1] = event;
        continue;
      }
      this.waiting.push(event);
    }
    if (dropped) log.debug('Live screen typing ahead of the device; dropped', dropped);
    if (this.sending) return;
    this.sending = true;
    this.inputChain = this.drain();
  }

  private async drain(): Promise<void> {
    while (this.waiting.length) {
      const batch = this.waiting.splice(0, MAX_BATCH_EVENTS);
      this.waitingTyping -= batch.filter(isTyping).length;
      try {
        await this.source.input(this.plugin, this.id, batch);
      } catch (error) {
        log.debug('Live screen input failed', error);
      }
    }
    this.sending = false;
  }

  release(): void {
    this.mapper.reset();
    if (this.touching) this.input([{ kind: 'release' }]);
  }

  private end(): void {
    if (this.closed) return;
    void this.close();
    this.ended();
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.release();
    this.closed = true;
    clearInterval(this.keepalive);
    this.disconnect();
    const close = () => this.source.close(this.plugin, this.id).catch(() => {});
    this.closing = this.inputChain.then(close, close);
    return this.closing;
  }
}

export class LiveScreenRetirement {
  private pending: Promise<unknown> = Promise.resolve();
  retire(session: LiveScreenSession | null): void {
    if (session) this.pending = Promise.all([this.pending, session.close()]);
  }
  async settled(): Promise<void> {
    await this.pending;
  }
}

function uprightShape(message: Uint8Array): { width: number; height: number } | null {
  let value: { type?: unknown; width?: unknown; height?: unknown; rotation?: unknown };
  try {
    value = JSON.parse(Buffer.from(message.subarray(1)).toString('utf8'));
  } catch {
    return null;
  }
  const { width, height, rotation } = value;
  if (
    value?.type !== 'screen' ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    (width as number) <= 0 ||
    (height as number) <= 0
  )
    return null;
  const turned = Number.isInteger(rotation) && (rotation as number) % 2 === 1;
  return turned
    ? { width: height as number, height: width as number }
    : { width: width as number, height: height as number };
}

function isTouchMove(event: LiveScreenEvent): event is Extract<LiveScreenEvent, { kind: 'touch' }> {
  return (
    event.kind === 'touch' &&
    !event.edge &&
    event.touches.every((t) => t.phase === 'moved' || t.phase === 'stationary')
  );
}

function sameFingers(
  a: Extract<LiveScreenEvent, { kind: 'touch' }>,
  b: Extract<LiveScreenEvent, { kind: 'touch' }>,
): boolean {
  return (
    a.touches.length === b.touches.length &&
    a.touches.every((t) => b.touches.some((u) => u.id === t.id))
  );
}
