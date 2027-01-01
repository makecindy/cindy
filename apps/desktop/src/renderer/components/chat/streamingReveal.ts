import { useLayoutEffect, useRef, useState } from 'react';

import { isComposerTypingRecently } from '@/lib/composerTypingActivity';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { isPowerSavingMotion } from '@/lib/powerSavingMotion';

export const STREAM_REVEAL = {
  minLagMs: 75,
  maxLagMs: 600,
  lagPerArrivalGap: 1.25,
  comfortCharsPerSecond: 600,
  arrivalRateHeadroom: 1.25,
  arrivalGapSmoothing: 0.3,
  rateSmoothingMs: 80,
  minCharsPerSecond: 40,
  maxStepMs: 100,
  boundaryLookahead: 24,
  costFactor: 4,
  minPublishMs: 8,
  maxPublishMs: 400,
  typingPublishMs: 50,
  costSmoothing: 0.3,
  frameBudgetMs: 20,
  busyFactor: 4,
} as const;

const WIDE_CHAR = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
const BREAK_AFTER = /[\s.,;:!?)\]}>，。；：！？、）】」』》…—-]/;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isCutPoint(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const before = text[index - 1];
  const after = text[index];
  return (
    /\s/.test(after) ||
    BREAK_AFTER.test(before) ||
    WIDE_CHAR.test(before) ||
    WIDE_CHAR.test(after)
  );
}

function lineStartOf(text: string, index: number): number {
  return text.lastIndexOf('\n', Math.max(0, index - 1)) + 1;
}

export function alignRevealBoundary(text: string, index: number): number {
  if (index >= text.length) return text.length;
  if (index <= 0) return 0;
  const lineStart = lineStartOf(text, index);
  if (/^ {0,3}\|/.test(text.slice(lineStart, lineStart + 5))) {
    const lineEnd = text.indexOf('\n', index);
    return lineEnd === -1 ? text.length : lineEnd + 1;
  }
  const limit = Math.min(text.length, index + STREAM_REVEAL.boundaryLookahead);
  for (let cursor = index; cursor <= limit; cursor++) {
    if (isCutPoint(text, cursor)) {
      return isHighSurrogate(text.charCodeAt(cursor - 1)) ? cursor + 1 : cursor;
    }
  }
  return isHighSurrogate(text.charCodeAt(index - 1)) ? index + 1 : index;
}

export class StreamingRevealBuffer {
  private source = '';
  private shown = 0;
  private rate = 0;
  private carry = 0;
  private lastTickAt: number | null = null;
  private lastArrivalAt: number | null = null;
  private arrivalGapMs: number = STREAM_REVEAL.minLagMs / STREAM_REVEAL.lagPerArrivalGap;
  private arrivalCharsPerSecond = 0;

  constructor(initial = '') {
    this.source = initial;
    this.shown = initial.length;
  }

  get text(): string {
    return this.shown >= this.source.length ? this.source : this.source.slice(0, this.shown);
  }

  get pending(): boolean {
    return this.shown < this.source.length;
  }

  get backlog(): number {
    return this.source.length - this.shown;
  }

  update(source: string, now: number): void {
    if (source === this.source) return;
    const appended = source.length > this.source.length && source.startsWith(this.source);
    if (!appended) {
      this.source = source;
      this.flush();
      return;
    }
    if (this.lastArrivalAt !== null) {
      const gap = Math.max(0, now - this.lastArrivalAt);
      this.arrivalGapMs += (gap - this.arrivalGapMs) * STREAM_REVEAL.arrivalGapSmoothing;
      const instant = ((source.length - this.source.length) * 1000) / Math.max(gap, 16);
      this.arrivalCharsPerSecond =
        this.arrivalCharsPerSecond === 0
          ? instant
          : this.arrivalCharsPerSecond +
            (instant - this.arrivalCharsPerSecond) * STREAM_REVEAL.arrivalGapSmoothing;
    }
    this.lastArrivalAt = now;
    if (!this.pending) this.lastTickAt = now;
    this.source = source;
  }

  flush(): void {
    this.shown = this.source.length;
    this.rate = 0;
    this.carry = 0;
    this.lastTickAt = null;
  }

  restartClock(now: number): void {
    if (this.pending) this.lastTickAt = now;
  }

  get targetLagMs(): number {
    const byArrival = this.arrivalGapMs * STREAM_REVEAL.lagPerArrivalGap;
    const spreadRate = Math.max(
      STREAM_REVEAL.comfortCharsPerSecond,
      this.arrivalCharsPerSecond * STREAM_REVEAL.arrivalRateHeadroom,
    );
    const byBacklog = (this.backlog * 1000) / spreadRate;
    return Math.min(
      STREAM_REVEAL.maxLagMs,
      Math.max(STREAM_REVEAL.minLagMs, byArrival, byBacklog),
    );
  }

  tick(now: number, maxLagMs?: number): boolean {
    if (!this.pending) {
      this.lastTickAt = now;
      return false;
    }
    const previousTick = this.lastTickAt ?? now - 16;
    const dt = Math.min(STREAM_REVEAL.maxStepMs, Math.max(0, now - previousTick));
    this.lastTickAt = now;
    if (dt === 0) return false;
    const backlog = this.backlog;
    const targetRate = Math.max(
      STREAM_REVEAL.minCharsPerSecond,
      (backlog * 1000) /
        (maxLagMs === undefined ? this.targetLagMs : Math.max(16, Math.min(maxLagMs, this.targetLagMs))),
    );
    this.rate =
      this.rate === 0
        ? targetRate
        : this.rate + (targetRate - this.rate) * Math.min(1, dt / STREAM_REVEAL.rateSmoothingMs);
    const advance = (this.rate * dt) / 1000 + this.carry;
    const whole = Math.floor(advance);
    if (whole < 1) {
      this.carry = advance;
      return false;
    }
    const target = Math.min(this.source.length, this.shown + whole);
    const aligned = alignRevealBoundary(this.source, target);
    this.carry = aligned > target ? 0 : advance - whole;
    if (aligned <= this.shown) return false;
    this.shown = aligned;
    if (!this.pending) {
      this.rate = 0;
      this.carry = 0;
    }
    return true;
  }
}

export function streamingRevealPublishInterval(
  renderCostMs: number,
  typing: boolean,
  frameDelayMs = 0,
): number {
  const busy = Math.max(0, frameDelayMs - STREAM_REVEAL.frameBudgetMs) * STREAM_REVEAL.busyFactor;
  const byCost = Math.min(
    STREAM_REVEAL.maxPublishMs,
    Math.max(STREAM_REVEAL.minPublishMs, renderCostMs * STREAM_REVEAL.costFactor, busy),
  );
  return typing ? Math.max(byCost, STREAM_REVEAL.typingPublishMs) : byCost;
}

interface RevealController {
  buffer: StreamingRevealBuffer;
  frame: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  lastPublishAt: number;
  costMs: number;
  renderPending: boolean;
  renderStartedAt: number | null;
  frameDelayMs: number;
  frameRequestedAt: number;
  pace: boolean;
  drainUntil: number | null;
  publishedText: string;
  publish: (text: string, draining: boolean) => void;
}

function cancelScheduled(controller: RevealController): void {
  if (controller.frame !== null) cancelAnimationFrame(controller.frame);
  if (controller.timer !== null) clearTimeout(controller.timer);
  controller.frame = null;
  controller.timer = null;
}

function isDocumentHidden(): boolean {
  if (typeof document === 'undefined') return false;
  return document.visibilityState === 'hidden' || isWindowHidden();
}

export const STREAM_REVEAL_END_DRAIN_MS = 150;
const FRAME_SLACK_MS = 2;
const LONG_WAIT_MS = 34;
const HIDDEN_PUBLISH_MS = 100;
const POWER_SAVING_PUBLISH_MS = 50;

function runFrame(controller: RevealController, viaFrame = false): void {
  controller.frame = null;
  controller.timer = null;
  const now = performance.now();
  if (viaFrame) {
    const delay = now - controller.frameRequestedAt;
    controller.frameDelayMs += (delay - controller.frameDelayMs) * STREAM_REVEAL.costSmoothing;
  }
  const hidden = isDocumentHidden();
  const draining = controller.drainUntil !== null;
  const interval = draining
    ? 0
    : Math.max(
        streamingRevealPublishInterval(controller.costMs, isComposerTypingRecently(), controller.frameDelayMs),
        hidden ? HIDDEN_PUBLISH_MS : 0,
        isPowerSavingMotion() ? POWER_SAVING_PUBLISH_MS : 0,
      );
  const wait = controller.lastPublishAt + interval - now;
  if (wait > FRAME_SLACK_MS) {
    if (hidden || wait > LONG_WAIT_MS) {
      controller.timer = setTimeout(() => {
        controller.timer = null;
        scheduleReveal(controller, true);
      }, hidden ? wait : wait - LONG_WAIT_MS / 2);
    } else {
      controller.frameRequestedAt = performance.now();
      controller.frame = requestAnimationFrame(() => runFrame(controller, true));
    }
    return;
  }
  if (!controller.pace || hidden) controller.buffer.flush();
  else if (draining) controller.buffer.tick(now, controller.drainUntil! - now);
  else controller.buffer.tick(now);
  if (draining && now >= controller.drainUntil!) controller.buffer.flush();
  const next = controller.buffer.text;
  const finished = draining && !controller.buffer.pending;
  if (finished) controller.drainUntil = null;
  controller.lastPublishAt = now;
  if (next !== controller.publishedText) {
    controller.publish(next, draining);
  }
  if (finished) {
    controller.publish(next, false);
  }
  if (controller.buffer.pending) scheduleReveal(controller);
}

function scheduleReveal(controller: RevealController, fromTimer = false): void {
  if (controller.frame !== null || (controller.timer !== null && !fromTimer)) return;
  if (isDocumentHidden() || typeof requestAnimationFrame !== 'function') {
    controller.timer = setTimeout(() => runFrame(controller), STREAM_REVEAL.minPublishMs);
  } else {
    controller.frameRequestedAt = performance.now();
    controller.frame = requestAnimationFrame(() => runFrame(controller, true));
  }
}

export interface StreamingRevealState {
  text: string;
  draining: boolean;
}

export function useStreamingReveal(content: string, streaming: boolean, pace: boolean, skipEndDrain?: (source: string) => boolean): StreamingRevealState {
  const [state, setState] = useState<StreamingRevealState>({ text: content, draining: false });
  const controllerRef = useRef<RevealController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = {
      buffer: new StreamingRevealBuffer(content),
      frame: null,
      timer: null,
      lastPublishAt: 0,
      costMs: 0,
      renderPending: false,
      renderStartedAt: null,
      frameDelayMs: 0,
      frameRequestedAt: 0,
      pace,
      drainUntil: null,
      publishedText: content,
      publish: (text, draining) => {
        controllerRef.current!.renderPending = true;
        controllerRef.current!.publishedText = text;
        setState({ text, draining });
      },
    };
  }
  const controller = controllerRef.current;
  if (controller.renderPending && controller.renderStartedAt === null) {
    controller.renderStartedAt = performance.now();
  }
  const wasStreamingRef = useRef(streaming);
  const endingWithBacklog = !streaming && wasStreamingRef.current && pace && !isDocumentHidden() &&
    typeof requestAnimationFrame === 'function' && (controller.buffer.pending || content !== state.text) &&
    !skipEndDrain?.(content);

  useLayoutEffect(() => {
    wasStreamingRef.current = streaming;
    controller.pace = pace;
    const now = performance.now();
    if (streaming) {
      controller.drainUntil = null;
      controller.buffer.update(content, now);
      if (controller.buffer.text !== controller.publishedText || controller.buffer.pending) scheduleReveal(controller);
      return;
    }
    if (endingWithBacklog) {
      controller.buffer.update(content, now);
      if (controller.buffer.pending) {
        controller.drainUntil = now + STREAM_REVEAL_END_DRAIN_MS;
        controller.buffer.restartClock(now);
        controller.publishedText = controller.buffer.text;
        setState({ text: controller.buffer.text, draining: true });
        cancelScheduled(controller);
        scheduleReveal(controller);
        return;
      }
    }
    if (controller.drainUntil !== null && controller.buffer.pending) {
      controller.buffer.update(content, now);
      cancelScheduled(controller);
      scheduleReveal(controller);
      return;
    }
    cancelScheduled(controller);
    controller.drainUntil = null;
    controller.buffer = new StreamingRevealBuffer(content);
    controller.lastPublishAt = 0;
    controller.publishedText = content;
    if (state.text !== content || state.draining) setState({ text: content, draining: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, streaming, pace, controller]);

  useLayoutEffect(() => {
    if (controller.renderStartedAt === null) return;
    const cost = performance.now() - controller.renderStartedAt;
    controller.renderStartedAt = null;
    controller.renderPending = false;
    controller.costMs += (cost - controller.costMs) * STREAM_REVEAL.costSmoothing;
  }, [state, controller]);

  useLayoutEffect(() => () => cancelScheduled(controller), [controller]);

  const live = streaming || state.draining || endingWithBacklog;
  if (!live) return { text: content, draining: false };
  return {
    text: content.startsWith(state.text) ? state.text : content,
    draining: !streaming && (state.draining || endingWithBacklog),
  };
}
