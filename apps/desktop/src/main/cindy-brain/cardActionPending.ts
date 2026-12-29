import type { CardClickUpdate, SettledCardClick } from './ghostSessionActivity.js';
import {
  acknowledgeGhostCardPending,
  advanceGhostCardPending,
  beginGhostCardPending,
  ghostCardPendingDeadline,
  ghostCardOffersAction,
  ghostCardPendingView,
  ghostCardUpdateAnswersPending,
  isGhostCardClickId,
  isGhostCardPendingLocking,
  normalizeGhostCardActionAckNote,
  type GhostCardPendingRecord,
  type GhostCardPendingView,
} from '@cindy/maker-shared/ghost-card-action';


const FINISHED_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 512;

interface Entry {
  record: GhostCardPendingRecord;
  ghostId: string;
  sessionId: string | null;
  spawnCallId: string;
  finishedAt?: number;
  timer?: unknown;
  delivered?: boolean;
  acceptedByPlugin?: boolean;
}

export interface CardActionPendingChange {
  callId: string;
  sessionId: string | null;
  pending: GhostCardPendingView | null;
}

export interface CardActionPendingTrackerDeps {
  now(): number;
  newClickId(): string;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  onChange(change: CardActionPendingChange, settled?: SettledCardClick): void;
  log?: { info(msg: string, meta?: Record<string, unknown>): void };
}

export class CardActionPendingTracker {
  private readonly byCall = new Map<string, Entry>();

  constructor(private readonly deps: CardActionPendingTrackerDeps) {}

  hasPendingForGhost(ghostId: string): boolean {
    for (const entry of this.byCall.values()) {
      if (entry.ghostId === ghostId && isGhostCardPendingLocking(entry.record)) return true;
    }
    return false;
  }

  isLocked(callId: string): boolean {
    const entry = this.byCall.get(callId);
    return !!entry?.record.label && isGhostCardPendingLocking(entry.record);
  }

  view(callId: string): GhostCardPendingView | null {
    const entry = this.byCall.get(callId);
    return entry ? ghostCardPendingView(entry.record) : null;
  }

  snapshot(): Record<string, GhostCardPendingView> {
    const out: Record<string, GhostCardPendingView> = {};
    for (const [callId, entry] of this.byCall) out[callId] = ghostCardPendingView(entry.record);
    return out;
  }

  begin(input: { callId: string; spawnCallId: string; ghostId: string; sessionId: string | null; actionId: string; label?: string }): string {
    this.prune();
    const previous = this.byCall.get(input.callId);
    if (previous) this.drop(input.callId, previous, false);
    const clickId = this.deps.newClickId();
    const entry: Entry = {
      record: beginGhostCardPending({ clickId, actionId: input.actionId, label: input.label, now: this.deps.now() }),
      ghostId: input.ghostId,
      sessionId: input.sessionId,
      spawnCallId: input.spawnCallId,
    };
    this.byCall.set(input.callId, entry);
    this.schedule(input.callId, entry);
    this.emit(input.callId, entry);
    return clickId;
  }

  markDelivered(callId: string, clickId: string): void {
    const entry = this.byCall.get(callId);
    if (entry?.record.clickId === clickId) entry.delivered = true;
  }

  cancel(callId: string, clickId: string): void {
    const entry = this.byCall.get(callId);
    if (entry?.record.clickId !== clickId) return;
    this.drop(callId, entry, true, true);
  }

  cancelGhost(ghostId: string): void {
    for (const [callId, entry] of [...this.byCall]) {
      if (entry.ghostId === ghostId) this.drop(callId, entry, true, true);
    }
  }

  acknowledge(senderGhostId: string, payload: unknown): boolean {
    if (!payload || typeof payload !== 'object') return false;
    const { clickId, status, note } = payload as { clickId?: unknown; status?: unknown; note?: unknown };
    if (!isGhostCardClickId(clickId) || (status !== 'accepted' && status !== 'rejected' && status !== 'done')) return false;
    for (const [callId, entry] of this.byCall) {
      if (entry.record.clickId !== clickId) continue;
      if (entry.ghostId !== senderGhostId) return false;
      if (status === 'done') {
        if (entry.record.phase === 'rejected') return true;
        this.deps.log?.info('card-action acknowledged', { callId, status });
        this.drop(callId, entry, true, true);
        return true;
      }
      if (status === 'accepted') entry.acceptedByPlugin = true;
      const next = acknowledgeGhostCardPending(entry.record, { status, note: normalizeGhostCardActionAckNote(note) }, this.deps.now());
      if (next === entry.record) {
        if (status === 'rejected') this.emit(callId, entry, true);
        return true;
      }
      entry.record = next;
      this.deps.log?.info('card-action acknowledged', { callId, status });
      if (!isGhostCardPendingLocking(next)) entry.finishedAt = this.deps.now();
      this.schedule(callId, entry);
      this.emit(callId, entry, status === 'rejected' ? true : undefined);
      return true;
    }
    return false;
  }

  holdForRestore(ghostId: string, clickId: string): boolean {
    for (const [callId, entry] of this.byCall) {
      if (entry.record.clickId !== clickId) continue;
      if (entry.ghostId !== ghostId || !isGhostCardPendingLocking(entry.record)) return false;
      const next = acknowledgeGhostCardPending(entry.record, { status: 'accepted' }, this.deps.now());
      if (next !== entry.record) {
        entry.record = next;
        this.schedule(callId, entry);
      }
      return true;
    }
    return false;
  }

  releaseRestoreHold(callId: string, clickId: string, label?: string): void {
    const entry = this.byCall.get(callId);
    if (entry?.record.clickId !== clickId) return;
    if (!isGhostCardPendingLocking(entry.record) || entry.record.label === label) return;
    const next = { ...entry.record };
    if (label) next.label = label;
    else {
      delete next.label;
      delete next.acceptedAt;
      next.phase = 'pending';
    }
    entry.record = next;
    this.schedule(callId, entry);
    this.emit(callId, entry);
  }

  captureUpdate(callId: string, html: string): { click: CardClickUpdate | null; settle(): void } {
    const answered = [...this.byCall].filter(([ownerCallId, { record, delivered, spawnCallId }]) => {
      if (ownerCallId !== callId && spawnCallId !== callId) return false;
      if (!isGhostCardPendingLocking(record)) return true;
      return delivered && (ownerCallId !== callId || ghostCardUpdateAnswersPending(record, html));
    });
    const current = this.byCall.get(callId);
    const click = current?.delivered && isGhostCardPendingLocking(current.record) ? {
      clickId: current.record.clickId,
      answered: ghostCardUpdateAnswersPending(current.record, html) &&
        (current.acceptedByPlugin || current.record.acceptedAt === undefined || !ghostCardOffersAction(html, current.record.actionId)),
    } : null;
    return {
      click,
      settle: () => { for (const [ownerCallId, entry] of answered) this.drop(ownerCallId, entry, true); },
    };
  }

  cardUpdated(callId: string, html: string): void {
    this.captureUpdate(callId, html).settle();
  }

  clear(): void {
    for (const [callId, entry] of [...this.byCall]) this.drop(callId, entry, true, true);
  }

  private schedule(callId: string, entry: Entry): void {
    if (entry.timer !== undefined) this.deps.clearTimer(entry.timer);
    entry.timer = undefined;
    const deadline = ghostCardPendingDeadline(entry.record);
    if (deadline === null) return;
    entry.timer = this.deps.setTimer(() => {
      entry.timer = undefined;
      if (this.byCall.get(callId) !== entry) return;
      const next = advanceGhostCardPending(entry.record, this.deps.now());
      if (!next) { this.drop(callId, entry, true); return; }
      if (next !== entry.record) {
        entry.record = next;
        if (!isGhostCardPendingLocking(next)) {
          entry.finishedAt = this.deps.now();
          this.deps.log?.info('card-action unconfirmed', { callId, actionId: next.actionId });
        }
        this.emit(callId, entry, isGhostCardPendingLocking(next) ? undefined : false);
      }
      this.schedule(callId, entry);
    }, Math.max(0, deadline - this.deps.now()));
  }

  private drop(callId: string, entry: Entry, notify: boolean, answered?: boolean): void {
    if (entry.timer !== undefined) this.deps.clearTimer(entry.timer);
    entry.timer = undefined;
    if (this.byCall.get(callId) !== entry) return;
    this.byCall.delete(callId);
    if (notify) this.deps.onChange({ callId, sessionId: entry.sessionId, pending: null }, this.settled(callId, entry, answered));
  }

  private emit(callId: string, entry: Entry, answered?: boolean): void {
    this.deps.onChange({ callId, sessionId: entry.sessionId, pending: ghostCardPendingView(entry.record) }, this.settled(callId, entry, answered));
  }

  private settled(callId: string, entry: Entry, answered?: boolean): SettledCardClick | undefined {
    return answered === undefined ? undefined : { clickId: entry.record.clickId, callId, spawnCallId: entry.spawnCallId, answered };
  }

  private prune(): void {
    const now = this.deps.now();
    for (const [callId, entry] of [...this.byCall]) {
      if (entry.finishedAt !== undefined && now - entry.finishedAt > FINISHED_TTL_MS) this.drop(callId, entry, false);
    }
    while (this.byCall.size >= MAX_ENTRIES) {
      const oldest = this.byCall.entries().next().value as [string, Entry] | undefined;
      if (!oldest) break;
      this.drop(oldest[0], oldest[1], true);
    }
  }
}
