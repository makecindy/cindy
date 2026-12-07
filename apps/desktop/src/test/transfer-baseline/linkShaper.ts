/**
 * Deterministic WebSocket link shaper for the transfer baseline.
 *
 * Wraps a controller WebSocket *after* `WireMeter.tap(ws, 'controller')` so:
 *  - `WireMeter` observes every raw wire frame (including dropped inbound segments and
 *    subsequent real `DeviceLinkClient` retransmissions);
 *  - `LinkShaper` paces outbound sends and inbound deliveries through independent FIFO
 *    directional pipes modeled by `NetworkProfile` (propagation delay + deterministic
 *    jitter + bottleneck bandwidth serialization);
 *  - Wall-clock delays are compressed by `timeScale` (`0 < timeScale <= 1`) so loopback
 *    benchmarks finish in seconds, while virtual-clock `simulatedDurationMs` records the
 *    exact unscaled transfer span (excluding post-stage `settle()` idle waits).
 */
import type WebSocket from 'ws';
import { byteLength, parseTransportPayload, type Envelope } from '@cindy/device-link';
import { createRandom } from './fixture';
import type { NetworkProfile, NetworkProfileId } from './profiles';
import { webSocketFrameBytes, type Direction } from './wireMeter';

export interface ShaperDirectionCounts {
  controller_to_host: number;
  host_to_controller: number;
}

export interface StageNetworkSummary {
  stage: string;
  profile: NetworkProfileId;
  rttMs: number;
  bandwidthBytesPerSec: number | null;
  timeScale: number;
  /** Elapsed wall-clock time from stage start to the last shaped frame delivery (ms). */
  wallDurationMs: number;
  /** Unscaled virtual-clock time from stage start to the last shaped frame delivery (ms). */
  simulatedDurationMs: number;
  shapedFrames: ShaperDirectionCounts;
  shapedBytes: ShaperDirectionCounts;
  droppedFrames: ShaperDirectionCounts;
  peakQueueBytes: ShaperDirectionCounts;
}

export interface DropRuleContext {
  direction: Direction;
  stage: string;
  frameIndex: number;
  wireBytes: number;
  text: string;
  envelope?: Envelope;
  reliableKey?: string;
}

export type ShaperDropRule = (context: DropRuleContext) => boolean;

/**
 * Drop the first reliable `invoke-result` data segment matching `matchIndex` (1-based)
 * exactly once per `streamId:seq:segmentIndex`. Because the frame is dropped after
 * `WireMeter` observes it and before `DeviceLinkClient` receives it, the host's real
 * reliable transport retransmits it and `WireMeter` attributes `retransmitFrames` to the
 * actual channel.
 */
export function createDropOnceReliableResultRule(targetMatchIndices: readonly number[] = [1]): ShaperDropRule {
  const targets = new Set(targetMatchIndices);
  const droppedKeys = new Set<string>();
  let seenResults = 0;
  return (ctx) => {
    if (ctx.direction !== 'host_to_controller' || !ctx.reliableKey || ctx.envelope?.kind !== 'invoke-result') {
      return false;
    }
    if (droppedKeys.has(ctx.reliableKey)) return false;
    seenResults += 1;
    if (!targets.has(seenResults)) return false;
    droppedKeys.add(ctx.reliableKey);
    return true;
  };
}

interface DirectionPipe {
  busyUntilSimMs: number;
  lastDeliverSimMs: number;
  lastDeliverWallMs: number;
  inFlightBytes: number;
  frameCount: number;
}

interface StageAccumulator {
  stage: string;
  startedWallMs: number;
  startedSimMs: number;
  hasFrames: boolean;
  lastDeliverWallMs: number;
  lastDeliverSimMs: number;
  shapedFrames: ShaperDirectionCounts;
  shapedBytes: ShaperDirectionCounts;
  droppedFrames: ShaperDirectionCounts;
  peakQueueBytes: ShaperDirectionCounts;
}

type MessageListener = (data: WebSocket.RawData, isBinary: boolean) => void;

export interface LinkShaperOptions {
  /** Override wall-clock compression factor in `(0, 1]`. Defaults to `profile.defaultTimeScale`. */
  timeScale?: number;
  /** Deterministic PRNG seed for per-frame jitter. */
  seed?: number;
  /** Monotonic millisecond clock (defaults to `Date.now` so `vi.useFakeTimers()` controls it cleanly). */
  now?: () => number;
}

export class LinkShaper {
  readonly profile: NetworkProfile;
  readonly timeScale: number;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly epochWallMs: number;
  private readonly pipes: Record<Direction, DirectionPipe>;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly summaries: StageNetworkSummary[] = [];
  private current: StageAccumulator;
  private dropRule: ShaperDropRule | null = null;
  private closed = false;

  constructor(profile: NetworkProfile, options: LinkShaperOptions = {}) {
    const timeScale = options.timeScale ?? profile.defaultTimeScale;
    if (!Number.isFinite(timeScale) || timeScale <= 0 || timeScale > 1) {
      throw new Error(`LinkShaper timeScale must be in (0, 1], got ${String(timeScale)}`);
    }
    this.profile = profile;
    this.timeScale = timeScale;
    this.random = createRandom(options.seed ?? 20261207);
    this.now = options.now ?? (() => Date.now());
    this.epochWallMs = this.now();
    this.pipes = {
      controller_to_host: { busyUntilSimMs: 0, lastDeliverSimMs: 0, lastDeliverWallMs: this.epochWallMs, inFlightBytes: 0, frameCount: 0 },
      host_to_controller: { busyUntilSimMs: 0, lastDeliverSimMs: 0, lastDeliverWallMs: this.epochWallMs, inFlightBytes: 0, frameCount: 0 },
    };
    this.current = this.makeAccumulator('setup');
  }

  private simNow(wallNow = this.now()): number {
    return (wallNow - this.epochWallMs) / this.timeScale;
  }

  private makeAccumulator(stage: string): StageAccumulator {
    const wallNow = this.now();
    const sim = this.simNow(wallNow);
    return {
      stage,
      startedWallMs: wallNow,
      startedSimMs: sim,
      hasFrames: false,
      lastDeliverWallMs: wallNow,
      lastDeliverSimMs: sim,
      shapedFrames: { controller_to_host: 0, host_to_controller: 0 },
      shapedBytes: { controller_to_host: 0, host_to_controller: 0 },
      droppedFrames: { controller_to_host: 0, host_to_controller: 0 },
      peakQueueBytes: { controller_to_host: 0, host_to_controller: 0 },
    };
  }

  private finalizeCurrent(): void {
    if (!this.current.hasFrames && this.current.droppedFrames.controller_to_host === 0 && this.current.droppedFrames.host_to_controller === 0) {
      return;
    }
    this.summaries.push({
      stage: this.current.stage,
      profile: this.profile.id,
      rttMs: this.profile.rttMs,
      bandwidthBytesPerSec: this.profile.bandwidthBytesPerSec,
      timeScale: this.timeScale,
      wallDurationMs: this.current.hasFrames ? Math.max(0, Math.round(this.current.lastDeliverWallMs - this.current.startedWallMs)) : 0,
      simulatedDurationMs: this.current.hasFrames ? Math.max(0, Math.round(this.current.lastDeliverSimMs - this.current.startedSimMs)) : 0,
      shapedFrames: { ...this.current.shapedFrames },
      shapedBytes: { ...this.current.shapedBytes },
      droppedFrames: { ...this.current.droppedFrames },
      peakQueueBytes: { ...this.current.peakQueueBytes },
    });
  }

  setStage(stage: string): void {
    this.finalizeCurrent();
    this.current = this.makeAccumulator(stage);
  }

  setDropRule(rule: ShaperDropRule | null): void {
    this.dropRule = rule;
  }

  /** Number of frames currently delayed in the shaper pipes. */
  pendingCount(): number {
    return this.timers.size;
  }

  /**
   * Reliable-transport retry interval for shaped benchmark runs. Keeps a 400 ms floor
   * because `DeviceLinkClient`'s delayed-ACK window (200 ms) and delivery estimator
   * run on real wall-clock timers; shrinking below that triggers artificial head-of-line
   * bufferbloat spirals under compressed timeScale while dropped frames still retry promptly.
   */
  scaledRetryIntervalMs(): number {
    return Math.max(400, Math.round(this.profile.transportRetryIntervalMs * this.timeScale));
  }

  private parseFrameContext(direction: Direction, text: string, wireBytes: number, frameIndex: number): DropRuleContext {
    let envelope: Envelope | undefined;
    let reliableKey: string | undefined;
    try {
      envelope = JSON.parse(text) as Envelope;
      if (envelope.kind === 'invoke' || envelope.kind === 'invoke-result' || envelope.kind === 'push') {
        const reliable = parseTransportPayload(envelope.payload);
        if (reliable) {
          reliableKey = `${reliable.meta.streamId}:${reliable.meta.seq}:${reliable.meta.segment?.index ?? 0}`;
        }
      }
    } catch {
      // Unparsed text frames are never dropped by reliable rules.
    }
    return { direction, stage: this.current.stage, frameIndex, wireBytes, text, envelope, reliableKey };
  }

  /**
   * Schedule one frame on `direction` and return `{ deliverDelayWallMs, deliverSimMs, dropped }`.
   * Pure scheduling math uses the virtual clock so `simulatedDurationMs` stays accurate regardless
   * of `timeScale`.
   */
  private scheduleFrame(direction: Direction, text: string, masked: boolean): {
    delayWallMs: number;
    deliverSimMs: number;
    deliverWallMs: number;
    wireBytes: number;
    dropped: boolean;
  } {
    const wireBytes = webSocketFrameBytes(byteLength(text), masked);
    const pipe = this.pipes[direction];
    pipe.frameCount += 1;
    const acc = this.current;
    const wallNow = this.now();
    const simNow = this.simNow(wallNow);

    const txSimMs = this.profile.bandwidthBytesPerSec && this.profile.bandwidthBytesPerSec > 0
      ? (wireBytes / this.profile.bandwidthBytesPerSec) * 1_000
      : 0;
    const startSerializeSimMs = Math.max(simNow, pipe.busyUntilSimMs);
    const finishSerializeSimMs = startSerializeSimMs + txSimMs;
    pipe.busyUntilSimMs = finishSerializeSimMs;

    const jitterSimMs = this.profile.jitterMs > 0 ? (this.random() - 0.5) * this.profile.jitterMs : 0;
    const propagationSimMs = Math.max(0, this.profile.oneWayDelayMs + jitterSimMs);
    const deliverSimMs = Math.max(pipe.lastDeliverSimMs, finishSerializeSimMs + propagationSimMs);
    pipe.lastDeliverSimMs = deliverSimMs;

    const rawDelayWallMs = Math.max(0, Math.round((deliverSimMs - simNow) * this.timeScale));
    const deliverWallMs = Math.max(pipe.lastDeliverWallMs, wallNow + rawDelayWallMs);
    pipe.lastDeliverWallMs = deliverWallMs;
    const delayWallMs = Math.max(0, deliverWallMs - wallNow);

    acc.hasFrames = true;
    acc.shapedFrames[direction] += 1;
    acc.shapedBytes[direction] += wireBytes;
    if (deliverSimMs > acc.lastDeliverSimMs) acc.lastDeliverSimMs = deliverSimMs;
    if (deliverWallMs > acc.lastDeliverWallMs) acc.lastDeliverWallMs = deliverWallMs;

    if (this.dropRule) {
      const ctx = this.parseFrameContext(direction, text, wireBytes, pipe.frameCount);
      if (this.dropRule(ctx)) {
        acc.droppedFrames[direction] += 1;
        return { delayWallMs, deliverSimMs, deliverWallMs, wireBytes, dropped: true };
      }
    }
    return { delayWallMs, deliverSimMs, deliverWallMs, wireBytes, dropped: false };
  }

  /**
   * Wrap a controller WebSocket *after* `WireMeter.tap(ws, 'controller')`.
   * Outbound frames are delayed before calling the metered `ws.send`; inbound frames
   * hit `WireMeter`'s `'message'` listener immediately on raw arrival, and are then
   * paced (or dropped once) before reaching `DeviceLinkClient`'s `'message'` listeners.
   */
  wrap(ws: WebSocket): WebSocket {
    const isUnshaped = this.profile.rttMs === 0
      && this.profile.oneWayDelayMs === 0
      && this.profile.jitterMs === 0
      && this.profile.bandwidthBytesPerSec === null;
    const socketTimers = new Map<ReturnType<typeof setTimeout>, { direction: Direction; wireBytes: number }>();
    let socketClosed = false;

    const cancelSocketTimers = () => {
      socketClosed = true;
      for (const [timer, meta] of socketTimers) {
        clearTimeout(timer);
        this.timers.delete(timer);
        const pipe = this.pipes[meta.direction];
        pipe.inFlightBytes = Math.max(0, pipe.inFlightBytes - meta.wireBytes);
      }
      socketTimers.clear();
      // Reset virtual/wall pipe cursors if nothing remains queued so a reconnected
      // socket does not inherit stale queue horizons from frames dropped with the dead link.
      if (this.timers.size === 0) {
        const wallNow = this.now();
        const simNow = this.simNow(wallNow);
        for (const dir of ['controller_to_host', 'host_to_controller'] as const) {
          this.pipes[dir].busyUntilSimMs = Math.min(this.pipes[dir].busyUntilSimMs, simNow);
          this.pipes[dir].lastDeliverSimMs = Math.min(this.pipes[dir].lastDeliverSimMs, simNow);
          this.pipes[dir].lastDeliverWallMs = Math.min(this.pipes[dir].lastDeliverWallMs, wallNow);
        }
      }
    };
    ws.on('close', cancelSocketTimers);
    ws.on('error', cancelSocketTimers);

    const scheduleDelivery = (direction: Direction, wireBytes: number, delayWallMs: number, deliver: () => void) => {
      if (delayWallMs <= 0) {
        if (!socketClosed && !this.closed) deliver();
        return;
      }
      const pipe = this.pipes[direction];
      const acc = this.current;
      pipe.inFlightBytes += wireBytes;
      if (pipe.inFlightBytes > acc.peakQueueBytes[direction]) {
        acc.peakQueueBytes[direction] = pipe.inFlightBytes;
      }
      const timer = setTimeout(() => {
        socketTimers.delete(timer);
        this.timers.delete(timer);
        pipe.inFlightBytes = Math.max(0, pipe.inFlightBytes - wireBytes);
        if (!socketClosed && !this.closed) deliver();
      }, delayWallMs);
      socketTimers.set(timer, { direction, wireBytes });
      this.timers.add(timer);
    };

    // Outbound: intercept `ws.send` (downstream of DeviceLinkClient, upstream of WireMeter.send).
    const rawSend = ws.send.bind(ws) as (data: unknown, ...rest: unknown[]) => void;
    (ws as unknown as { send: (...args: unknown[]) => void }).send = (data: unknown, ...rest: unknown[]) => {
      if (socketClosed || this.closed) return;
      if (typeof data !== 'string') {
        rawSend(data, ...rest);
        return;
      }
      const scheduled = this.scheduleFrame('controller_to_host', data, true);
      if (scheduled.dropped) return;
      const sendIfOpen = () => {
        const state = (ws as unknown as { readyState?: number }).readyState;
        if (typeof state === 'number' && state !== 1) return;
        rawSend(data, ...rest);
      };
      if (isUnshaped && scheduled.delayWallMs === 0) {
        sendIfOpen();
        return;
      }
      scheduleDelivery('controller_to_host', scheduled.wireBytes, scheduled.delayWallMs, sendIfOpen);
    };

    // Inbound: attach one raw `'message'` listener right after WireMeter's listener,
    // and route all subsequent `'message'` registrations (DeviceLinkClient) through it.
    const downstreamListeners: Array<{ fn: MessageListener; once: boolean }> = [];
    const rawOn = ws.on.bind(ws);
    const rawAddListener = ws.addListener.bind(ws);
    const rawOnce = ws.once.bind(ws);
    const rawOff = ws.off.bind(ws);
    const rawRemoveListener = ws.removeListener.bind(ws);
    const rawRemoveAllListeners = ws.removeAllListeners.bind(ws);

    const dispatchDownstream = (data: WebSocket.RawData, isBinary: boolean) => {
      const snapshot = [...downstreamListeners];
      for (const entry of snapshot) {
        if (entry.once) {
          const idx = downstreamListeners.indexOf(entry);
          if (idx >= 0) downstreamListeners.splice(idx, 1);
        }
        entry.fn(data, isBinary);
      }
    };

    rawOn('message', (data: WebSocket.RawData, isBinary: boolean) => {
      if (socketClosed || this.closed) return;
      if (isBinary) {
        dispatchDownstream(data, isBinary);
        return;
      }
      const text = data.toString();
      const scheduled = this.scheduleFrame('host_to_controller', text, false);
      if (scheduled.dropped) return;
      if (isUnshaped && scheduled.delayWallMs === 0) {
        dispatchDownstream(data, isBinary);
        return;
      }
      scheduleDelivery('host_to_controller', scheduled.wireBytes, scheduled.delayWallMs, () => {
        dispatchDownstream(data, isBinary);
      });
    });

    const addDownstream = (fn: MessageListener, once: boolean) => {
      downstreamListeners.push({ fn, once });
      return ws;
    };
    const removeDownstream = (fn: MessageListener) => {
      const idx = downstreamListeners.findIndex((entry) => entry.fn === fn);
      if (idx >= 0) downstreamListeners.splice(idx, 1);
      return ws;
    };

    (ws as unknown as { on: (event: string | symbol, fn: (...args: unknown[]) => void) => WebSocket }).on = (event, fn) =>
      event === 'message' ? addDownstream(fn as MessageListener, false) : rawOn(event, fn as never);
    (ws as unknown as { addListener: (event: string | symbol, fn: (...args: unknown[]) => void) => WebSocket }).addListener = (event, fn) =>
      event === 'message' ? addDownstream(fn as MessageListener, false) : rawAddListener(event, fn as never);
    (ws as unknown as { once: (event: string | symbol, fn: (...args: unknown[]) => void) => WebSocket }).once = (event, fn) =>
      event === 'message' ? addDownstream(fn as MessageListener, true) : rawOnce(event, fn as never);
    (ws as unknown as { off: (event: string | symbol, fn: (...args: unknown[]) => void) => WebSocket }).off = (event, fn) =>
      event === 'message' ? removeDownstream(fn as MessageListener) : rawOff(event, fn as never);
    (ws as unknown as { removeListener: (event: string | symbol, fn: (...args: unknown[]) => void) => WebSocket }).removeListener = (event, fn) =>
      event === 'message' ? removeDownstream(fn as MessageListener) : rawRemoveListener(event, fn as never);
    (ws as unknown as { removeAllListeners: (event?: string | symbol) => WebSocket }).removeAllListeners = (event) => {
      if (event === undefined || event === 'message') downstreamListeners.length = 0;
      return event === 'message' ? ws : rawRemoveAllListeners(event);
    };

    // Ensure terminate() immediately drops queued frames too.
    if (typeof ws.terminate === 'function') {
      const rawTerminate = ws.terminate.bind(ws);
      ws.terminate = () => {
        cancelSocketTimers();
        return rawTerminate();
      };
    }

    return ws;
  }

  finish(): StageNetworkSummary[] {
    this.finalizeCurrent();
    this.close();
    return [...this.summaries];
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}
