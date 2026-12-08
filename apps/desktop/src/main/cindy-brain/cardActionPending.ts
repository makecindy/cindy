import {
  acknowledgeGhostCardPending,
  advanceGhostCardPending,
  beginGhostCardPending,
  ghostCardPendingDeadline,
  ghostCardPendingView,
  ghostCardUpdateAnswersPending,
  isGhostCardClickId,
  isGhostCardPendingLocking,
  normalizeGhostCardActionAckNote,
  type GhostCardPendingRecord,
  type GhostCardPendingView,
} from '@cindy/maker-shared/ghost-card-action';

// The desktop host's single record of clicks on plugin cards. Every client draws from it: the
// local card through a window push, phones and other computers through the card resource.

/** Finished notes (unconfirmed / refused) are forgotten after this long if the card never changes. */
const FINISHED_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 512;

interface Entry {
  record: GhostCardPendingRecord;
  ghostId: string;
  sessionId: string | null;
  spawnCallId: string;
  finishedAt?: number;
  timer?: unknown;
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
  onChange(change: CardActionPendingChange): void;
  log?: { info(msg: string, meta?: Record<string, unknown>): void };
}

export class CardActionPendingTracker {
  private readonly byCall = new Map<string, Entry>();

  constructor(private readonly deps: CardActionPendingTrackerDeps) {}

  /** A click with a processing text that is still unanswered blocks a second click on the same card. */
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

  /** The click never reached the plugin: forget it, the caller reports the failure. */
  cancel(callId: string, clickId: string): void {
    const entry = this.byCall.get(callId);
    if (entry?.record.clickId !== clickId) return;
    this.drop(callId, entry, true);
  }

  /** Plugin reply. Only the plugin that received the click can answer it. */
  acknowledge(senderGhostId: string, payload: unknown): boolean {
    if (!payload || typeof payload !== 'object') return false;
    const { clickId, status, note } = payload as { clickId?: unknown; status?: unknown; note?: unknown };
    if (!isGhostCardClickId(clickId) || (status !== 'accepted' && status !== 'rejected' && status !== 'done')) return false;
    for (const [callId, entry] of this.byCall) {
      if (entry.record.clickId !== clickId) continue;
      if (entry.ghostId !== senderGhostId) return false;
      if (status === 'done') {
        // Handled without changing the card (nothing to redraw): the click is simply over.
        if (!isGhostCardPendingLocking(entry.record)) return true;
        this.deps.log?.info('card-action acknowledged', { callId, status });
        this.drop(callId, entry, true);
        return true;
      }
      const next = acknowledgeGhostCardPending(entry.record, { status, note: normalizeGhostCardActionAckNote(note) }, this.deps.now());
      if (next === entry.record) return true;
      entry.record = next;
      this.deps.log?.info('card-action acknowledged', { callId, status });
      if (!isGhostCardPendingLocking(next)) entry.finishedAt = this.deps.now();
      this.schedule(callId, entry);
      this.emit(callId, entry);
      return true;
    }
    return false;
  }

  /** A new version of a card has been stored. It may answer a click on that card or on the card it grew from. */
  cardUpdated(callId: string, html: string): void {
    for (const [ownerCallId, entry] of [...this.byCall]) {
      if (ownerCallId !== callId && entry.spawnCallId !== callId) continue;
      if (isGhostCardPendingLocking(entry.record) && ownerCallId === callId && !ghostCardUpdateAnswersPending(entry.record, html)) continue;
      this.drop(ownerCallId, entry, true);
    }
  }

  clear(): void {
    for (const [callId, entry] of [...this.byCall]) this.drop(callId, entry, true);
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
        this.emit(callId, entry);
      }
      this.schedule(callId, entry);
    }, Math.max(0, deadline - this.deps.now()));
  }

  private drop(callId: string, entry: Entry, notify: boolean): void {
    if (entry.timer !== undefined) this.deps.clearTimer(entry.timer);
    entry.timer = undefined;
    if (this.byCall.get(callId) !== entry) return;
    this.byCall.delete(callId);
    if (notify) this.deps.onChange({ callId, sessionId: entry.sessionId, pending: null });
  }

  private emit(callId: string, entry: Entry): void {
    this.deps.onChange({ callId, sessionId: entry.sessionId, pending: ghostCardPendingView(entry.record) });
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
