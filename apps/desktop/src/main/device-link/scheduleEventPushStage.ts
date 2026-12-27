import { byteLength, type PushOwnerStamp } from '@cindy/device-link';
import {
  projectScheduleEvent,
  SCHEDULE_CHANGE_MAX_TEAMMATES,
  type NormalizedSchedulerEvent,
  type ScheduleEventProjection,
} from '@cindy/maker-shared/schedule-events';
import { PushStagePacer, isTransientPushError } from './pushStagePacer';

export const SCHEDULE_EVENT_STAGE_DELAY_MS = 125;
export const SCHEDULE_EVENT_STAGE_MAX_EVENTS = 64;
export const SCHEDULE_EVENT_STAGE_MAX_BYTES = 16 * 1024;

const SCHEDULE_EVENT_DRAIN_BATCH = 8;
const OVERFLOW_SLOT_MAX_BYTES = 1024;
const STALL_FAST_RETRY_MS = 250;
const RESYNC_PAYLOAD = Object.freeze({ type: 'resync' as const });

type RunLifecycleEvent = Extract<
  NormalizedSchedulerEvent,
  { type: 'fired' | 'deferred' | 'session-bound' | 'completed' | 'failed' | 'skipped' }
>;

interface StagedScheduleEvent {
  payload: unknown;
  proj: ScheduleEventProjection;
  bytes: number;
}

interface OrderedOverflowSlot {
  item: StagedScheduleEvent;
  order: number;
}

function measurePayloadBytes(payload: unknown): number {
  try {
    const json = JSON.stringify(payload);
    return typeof json === 'string' ? byteLength(json) : 64;
  } catch {
    return 64;
  }
}

function makeStagedEvent(payload: unknown): StagedScheduleEvent {
  return {
    payload,
    proj: projectScheduleEvent(payload),
    bytes: measurePayloadBytes(payload),
  };
}

const RESYNC_STAGED_EVENT: StagedScheduleEvent = makeStagedEvent(RESYNC_PAYLOAD);

function compactSlotEvent(item: StagedScheduleEvent): StagedScheduleEvent {
  if (item.bytes <= OVERFLOW_SLOT_MAX_BYTES) return item;
  const ev = item.proj.event;
  if (ev.type === 'failed') {
    const compactPayload = {
      type: 'failed' as const,
      scheduleId: ev.scheduleId,
      runId: ev.runId,
      error: ev.error.slice(0, 256),
      ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
      ...(ev.silenced ? { silenced: true as const } : {}),
    };
    return makeStagedEvent(compactPayload);
  }
  if (ev.type === 'unknown') return RESYNC_STAGED_EVENT;
  return makeStagedEvent(ev);
}

function isRunLifecycleEvent(event: NormalizedSchedulerEvent): event is RunLifecycleEvent {
  return (
    event.type === 'fired'
    || event.type === 'deferred'
    || event.type === 'session-bound'
    || event.type === 'completed'
    || event.type === 'failed'
    || event.type === 'skipped'
  );
}

function isBarrierForSchedule(event: NormalizedSchedulerEvent, scheduleId: string): boolean {
  if (event.type === 'all-read' || event.type === 'ready' || event.type === 'unknown') return true;
  if (event.type === 'read' && event.scheduleId === scheduleId) return true;
  return false;
}

export class ScheduleEventPushStage {
  private readonly queue: StagedScheduleEvent[] = [];
  private queuedBytes = 0;
  private inFlightItem: StagedScheduleEvent | null = null;
  private overflowed = false;
  private overflowOrder = 0;
  private overflowClear: OrderedOverflowSlot | null = null;
  private overflowSession: OrderedOverflowSlot | null = null;
  private overflowTail: OrderedOverflowSlot | null = null;
  private readonly pacer: PushStagePacer;

  constructor(
    readonly ownerStamp: PushOwnerStamp | undefined,
    private readonly writable: () => boolean,
    private readonly send: (payload: unknown, isCurrent: () => boolean) => Promise<void>,
    private readonly failed: (error: unknown) => void,
    canParkOnStall: () => boolean = () => true,
  ) {
    this.pacer = new PushStagePacer(
      SCHEDULE_EVENT_STAGE_DELAY_MS,
      STALL_FAST_RETRY_MS,
      () => this.queue.length > 0,
      writable,
      () => this.drain(),
      canParkOnStall,
    );
  }

  get size(): number {
    return this.queue.length;
  }

  get byteSize(): number {
    return this.queuedBytes;
  }

  get hasActiveTimer(): boolean {
    return this.pacer.hasActiveTimer;
  }

  enqueue(payload: unknown): void {
    if (this.pacer.isDisposed) return;
    let next = makeStagedEvent(payload);
    if (this.overflowed) {
      this.foldIntoOverflow(next);
      this.rebuildOverflowQueue();
    } else {
      next = this.compactBeforeAppend(next);
      if (
        this.queue.length + 1 > SCHEDULE_EVENT_STAGE_MAX_EVENTS
        || this.queuedBytes + next.bytes > SCHEDULE_EVENT_STAGE_MAX_BYTES
      ) {
        this.enterOverflow(next);
      } else {
        this.queue.push(next);
        this.queuedBytes += next.bytes;
      }
    }
    this.pacer.onEnqueue();
  }

  nudge(): void {
    this.pacer.nudge();
  }

  dispose(): void {
    this.pacer.dispose();
    this.inFlightItem = null;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.resetOverflowState();
  }

  private resetOverflowState(): void {
    this.overflowed = false;
    this.overflowOrder = 0;
    this.overflowClear = null;
    this.overflowSession = null;
    this.overflowTail = null;
  }

  private enterOverflow(next: StagedScheduleEvent): void {
    const start = this.inFlightItem !== null && this.queue[0] === this.inFlightItem ? 1 : 0;
    this.overflowed = true;
    this.overflowOrder = 0;
    this.overflowClear = null;
    this.overflowSession = null;
    this.overflowTail = null;
    for (let i = start; i < this.queue.length; i++) {
      this.foldIntoOverflow(this.queue[i]!);
    }
    this.foldIntoOverflow(next);
    this.rebuildOverflowQueue();
  }

  private foldIntoOverflow(item: StagedScheduleEvent): void {
    const compact = compactSlotEvent(item);
    const ev = compact.proj.event;
    if (ev.type === 'ready') {
      this.overflowSession = null;
      this.overflowTail = null;
      return;
    }
    const order = ++this.overflowOrder;
    if (ev.type === 'all-read') {
      this.overflowClear = { item: compact, order };
    } else if (ev.type === 'read') {
      if (this.overflowClear?.item.proj.event.type !== 'all-read') {
        this.overflowClear = { item: compact, order };
      }
    }
    if (compact.proj.runPatch.sessionId !== null) {
      this.overflowSession = { item: compact, order };
    }
    if (ev.type !== 'unknown') {
      this.overflowTail = { item: compact, order };
    }
  }

  private rebuildOverflowQueue(): void {
    const keepHead = this.inFlightItem !== null && this.queue[0] === this.inFlightItem
      ? this.inFlightItem
      : null;
    this.queue.length = 0;
    this.queuedBytes = 0;
    if (keepHead) {
      this.queue.push(keepHead);
      this.queuedBytes += keepHead.bytes;
    }
    this.queue.push(RESYNC_STAGED_EVENT);
    this.queuedBytes += RESYNC_STAGED_EVENT.bytes;

    const slots = [this.overflowClear, this.overflowSession, this.overflowTail]
      .filter((slot): slot is OrderedOverflowSlot => slot !== null)
      .sort((a, b) => a.order - b.order);
    const seen = new Set<StagedScheduleEvent>([RESYNC_STAGED_EVENT]);
    for (const slot of slots) {
      if (seen.has(slot.item)) continue;
      if (
        this.queue.length + 1 > SCHEDULE_EVENT_STAGE_MAX_EVENTS
        || this.queuedBytes + slot.item.bytes > SCHEDULE_EVENT_STAGE_MAX_BYTES
      ) {
        break;
      }
      seen.add(slot.item);
      this.queue.push(slot.item);
      this.queuedBytes += slot.item.bytes;
    }
  }

  private compactBeforeAppend(next: StagedScheduleEvent): StagedScheduleEvent {
    const start = this.inFlightItem !== null && this.queue[0] === this.inFlightItem ? 1 : 0;
    if (start >= this.queue.length) return next;
    const ev = next.proj.event;

    if (ev.type === 'ready') {
      this.removeWhere(start, (item) => item.proj.event.type === 'ready');
      return next;
    }
    if (ev.type === 'all-read') {
      this.removeWhere(
        start,
        (item) => item.proj.event.type === 'all-read' || item.proj.event.type === 'read',
      );
      return next;
    }
    if (ev.type === 'changed') {
      const previous = this.queue.slice(start).map(item => item.proj.event)
        .filter((item): item is Extract<NormalizedSchedulerEvent, { type: 'changed' }> =>
          item.type === 'changed' && item.scheduleId === ev.scheduleId);
      const hadUnconditionalChange = !!ev.skippedRunId && previous.some(item => !item.skippedRunId);
      const scopes = [ev.projectTeammateIds, ...previous.map(item => item.projectTeammateIds)];
      const ids = [...new Set(scopes.flatMap(scope => scope ?? []))];
      const scope = scopes.includes(null) || ids.length > SCHEDULE_CHANGE_MAX_TEAMMATES ? null
        : ids.length ? ids : undefined;
      this.removeWhere(
        start,
        (item) => item.proj.event.type === 'changed' && item.proj.event.scheduleId === ev.scheduleId,
      );
      if (!hadUnconditionalChange && scope === undefined) return next;
      return makeStagedEvent({
        type: 'changed', scheduleId: ev.scheduleId,
        ...(!hadUnconditionalChange && ev.skippedRunId ? { skippedRunId: ev.skippedRunId } : {}),
        ...(scope !== undefined ? { projectTeammateIds: scope } : {}),
      });
    }
    if (ev.type === 'read') {
      this.removeWhere(
        start,
        (item) => item.proj.event.type === 'read' && item.proj.event.scheduleId === ev.scheduleId,
      );
      return next;
    }
    if (!isRunLifecycleEvent(ev)) return next;

    let barrierIdx = start - 1;
    for (let i = this.queue.length - 1; i >= start; i--) {
      if (isBarrierForSchedule(this.queue[i]!.proj.event, ev.scheduleId)) {
        barrierIdx = i;
        break;
      }
    }

    const segIndices: number[] = [];
    for (let i = barrierIdx + 1; i < this.queue.length; i++) {
      const candidateEv = this.queue[i]!.proj.event;
      if (isRunLifecycleEvent(candidateEv) && candidateEv.scheduleId === ev.scheduleId) {
        segIndices.push(i);
      }
    }
    if (segIndices.length === 0) return next;

    const hasSkippedTimingPatch = (x: StagedScheduleEvent): boolean =>
      x.proj.event.type === 'skipped'
      && (x.proj.event.lastFiredAt !== undefined
        || x.proj.event.lastFinishedAt !== undefined
        || x.proj.event.nextFireAt !== undefined);
    const hasPreRunRecovery = (x: StagedScheduleEvent): boolean =>
      (x.proj.event.type === 'skipped' && x.proj.event.preRunCheckSucceeded === true)
      || (x.proj.refresh.sessionIndex && x.proj.refresh.unreadSummary);

    let kept: StagedScheduleEvent[] = [...segIndices.map((i) => this.queue[i]!), next];
    const origHasSessionIndex = kept.some((x) => x.proj.refresh.sessionIndex);
    const origHasUnreadIncrease = kept.some((x) => x.proj.unreadImpact === 'may-increase');
    const origHasPreRunRecovery = kept.some(hasPreRunRecovery);
    const toRemove = new Set<number>();

    for (const idx of segIndices) {
      const candidate = this.queue[idx]!;
      const pos = kept.indexOf(candidate);
      const after = pos >= 0 ? kept.slice(pos + 1) : [];
      const without = kept.filter((x) => x !== candidate);
      const keepsScheduleList = !candidate.proj.refresh.scheduleList || after.some((x) => x.proj.refresh.scheduleList);
      const keepsSessionIndex = without.some((x) => x.proj.refresh.sessionIndex) === origHasSessionIndex;
      const keepsUnreadIncrease =
        without.some((x) => x.proj.unreadImpact === 'may-increase') === origHasUnreadIncrease;
      const keepsPreRunRecovery = without.some(hasPreRunRecovery) === origHasPreRunRecovery;
      const sid = candidate.proj.runPatch.sessionId;
      const keepsSessionBinding =
        sid === null || without.some((x) => x.proj.runPatch.sessionId === sid);
      const keepsSkippedTiming =
        !hasSkippedTimingPatch(candidate)
        || after.some((x) => x.proj.refresh.sessionIndex || hasSkippedTimingPatch(x));
      if (
        keepsScheduleList
        && keepsSessionIndex
        && keepsUnreadIncrease
        && keepsPreRunRecovery
        && keepsSessionBinding
        && keepsSkippedTiming
      ) {
        kept = without;
        toRemove.add(idx);
      }
    }

    if (toRemove.size > 0) {
      let write = start;
      for (let read = start; read < this.queue.length; read++) {
        const item = this.queue[read]!;
        if (toRemove.has(read)) {
          this.queuedBytes -= item.bytes;
        } else {
          this.queue[write++] = item;
        }
      }
      this.queue.length = write;
    }
    return next;
  }

  private removeWhere(start: number, predicate: (item: StagedScheduleEvent) => boolean): void {
    let write = start;
    for (let read = start; read < this.queue.length; read++) {
      const item = this.queue[read]!;
      if (predicate(item)) {
        this.queuedBytes -= item.bytes;
      } else {
        this.queue[write++] = item;
      }
    }
    this.queue.length = write;
  }

  private async drain(): Promise<void> {
    if (!this.pacer.beginDrain()) return;
    let sentCount = 0;
    try {
      for (let count = 0; count < SCHEDULE_EVENT_DRAIN_BATCH && this.queue.length > 0; count++) {
        if (this.pacer.isDisposed || !this.writable()) break;
        const item = this.queue[0]!;
        this.inFlightItem = item;
        const isCurrent = () => !this.pacer.isDisposed && this.inFlightItem === item && this.queue[0] === item;
        try {
          await this.send(item.payload, isCurrent);
        } catch (error) {
          this.inFlightItem = null;
          if (isTransientPushError(error)) break;
          this.failed(error);
        }
        if (!this.pacer.isDisposed && this.queue[0] === item) {
          this.queue.shift();
          this.queuedBytes = Math.max(0, this.queuedBytes - item.bytes);
          sentCount += 1;
        }
        this.inFlightItem = null;
      }
      if (this.queue.length === 0) {
        this.queuedBytes = 0;
        this.resetOverflowState();
      }
    } finally {
      this.inFlightItem = null;
      this.pacer.finishDrain(sentCount);
    }
  }
}
