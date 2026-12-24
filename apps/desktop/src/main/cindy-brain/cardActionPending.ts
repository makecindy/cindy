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
import { GHOST_SESSION_ACTIVITY_TTL_MS, ghostClickActivityKey } from './ghostSessionActivity.js';

const FINISHED_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 512;

export type CardActionPendingSettleReason =
  | 'ack-done'
  | 'ack-rejected'
  | 'card-updated'
  | 'unconfirmed'
  | 'aborted-before-delivery'
  | 'cancelled'
  | 'legacy-timeout'
  | 'replaced'
  | 'evicted';

export interface CardActionPendingSettled {
  callId: string;
  clickId: string;
  spawnCallId: string;
  activityKey: string;
  ghostId: string;
  sessionId: string | null;
  reason: CardActionPendingSettleReason;
  updatedCallId?: string;
}

export interface CapturedCardUpdate {
  callId: string;
  ghostId?: string;
  generation?: unknown;
  clickIds: string[];
  clearUiClickIds: string[];
}

interface UiEntry {
  record: GhostCardPendingRecord;
  ghostId: string;
  sessionId: string | null;
  spawnCallId: string;
  generation?: unknown;
  finishedAt?: number;
  timer?: unknown;
}

interface ClickTrack {
  callId: string;
  clickId: string;
  spawnCallId: string;
  activityKey: string;
  ghostId: string;
  sessionId: string | null;
  record: GhostCardPendingRecord;
  createdAt: number;
  generation?: unknown;
  delivered?: boolean;
  settled?: boolean;
}

interface WorkingCardState {
  ghostId?: string;
  generation?: unknown;
  ownerClickId: string | null;
  updatedAt: number;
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
  onSettled?(settled: CardActionPendingSettled): void;
  onForgetClick?(clickId: string): void;
  log?: { info(msg: string, meta?: Record<string, unknown>): void };
}

export class CardActionPendingTracker {
  private readonly uiByCall = new Map<string, UiEntry>();
  private readonly inflightByClick = new Map<string, ClickTrack>();
  private readonly workingCards = new Map<string, WorkingCardState>();

  constructor(private readonly deps: CardActionPendingTrackerDeps) {}

  isLocked(callId: string): boolean {
    const entry = this.uiByCall.get(callId);
    return !!entry?.record.label && isGhostCardPendingLocking(entry.record);
  }

  hasActiveClick(callId: string): boolean {
    for (const track of this.inflightByClick.values()) {
      if (!track.settled && (track.callId === callId || track.spawnCallId === callId)) return true;
    }
    return false;
  }

  view(callId: string): GhostCardPendingView | null {
    const entry = this.uiByCall.get(callId);
    return entry ? ghostCardPendingView(entry.record) : null;
  }

  snapshot(): Record<string, GhostCardPendingView> {
    const out: Record<string, GhostCardPendingView> = {};
    for (const [callId, entry] of this.uiByCall) out[callId] = ghostCardPendingView(entry.record);
    return out;
  }

  begin(input: { callId: string; spawnCallId: string; activityKey?: string; ghostId: string; sessionId: string | null; actionId: string; label?: string }): string {
    this.prune();
    const previous = this.uiByCall.get(input.callId);
    if (previous) this.dropUiEntry(input.callId, previous, false);
    const now = this.deps.now();
    const clickId = this.deps.newClickId();
    const record = beginGhostCardPending({ clickId, actionId: input.actionId, label: input.label, now });
    const uiEntry: UiEntry = {
      record,
      ghostId: input.ghostId,
      sessionId: input.sessionId,
      spawnCallId: input.spawnCallId,
    };
    const track: ClickTrack = {
      callId: input.callId,
      clickId,
      spawnCallId: input.spawnCallId,
      activityKey: input.activityKey ?? ghostClickActivityKey(clickId),
      ghostId: input.ghostId,
      sessionId: input.sessionId,
      record,
      createdAt: now,
    };
    this.uiByCall.set(input.callId, uiEntry);
    this.inflightByClick.set(clickId, track);
    this.schedule(input.callId, uiEntry);
    this.emit(input.callId, uiEntry);
    return clickId;
  }

  bindGeneration(callId: string, clickId: string, generation: unknown): void {
    const track = this.inflightByClick.get(clickId);
    if (track && track.callId === callId) track.generation = generation;
    const ui = this.uiByCall.get(callId);
    if (ui && ui.record.clickId === clickId) ui.generation = generation;
  }

  isDeliverable(callId: string, clickId: string): boolean {
    const track = this.inflightByClick.get(clickId);
    if (!track || track.callId !== callId || track.settled) return false;
    if (track.record.label) {
      const ui = this.uiByCall.get(callId);
      return !!ui && ui.record.clickId === clickId && isGhostCardPendingLocking(ui.record);
    }
    return true;
  }

  markDelivered(callId: string, clickId: string): void {
    const track = this.inflightByClick.get(clickId);
    if (track && track.callId === callId) track.delivered = true;
  }

  cancel(callId: string, clickId: string): void {
    const track = this.inflightByClick.get(clickId);
    if (track && track.callId === callId) {
      this.inflightByClick.delete(clickId);
      this.settleTrack(track, 'aborted-before-delivery');
    }
    const ui = this.uiByCall.get(callId);
    if (ui && ui.record.clickId === clickId) {
      this.dropUiEntry(callId, ui, true);
    } else {
      this.maybeForgetClick(clickId, callId);
    }
  }

  clearWorkingForGhost(ghostId: string, generation?: unknown): void {
    for (const [callId, working] of [...this.workingCards]) {
      if (working.ghostId !== ghostId) continue;
      if (generation !== undefined && working.generation !== undefined && working.generation !== generation) continue;
      this.workingCards.delete(callId);
    }
  }

  cancelGhost(ghostId: string): void {
    this.clearWorkingForGhost(ghostId);
    for (const track of [...this.inflightByClick.values()]) {
      if (track.ghostId === ghostId) {
        this.inflightByClick.delete(track.clickId);
        this.settleTrack(track, 'cancelled');
        this.maybeForgetClick(track.clickId, track.callId);
      }
    }
    for (const [callId, ui] of [...this.uiByCall]) {
      if (ui.ghostId === ghostId) this.dropUiEntry(callId, ui, true);
    }
  }

  acknowledge(senderGhostId: string, payload: unknown): boolean {
    if (!payload || typeof payload !== 'object') return false;
    const { clickId, status, note } = payload as { clickId?: unknown; status?: unknown; note?: unknown };
    if (!isGhostCardClickId(clickId) || (status !== 'accepted' && status !== 'rejected' && status !== 'done')) return false;

    const track = this.inflightByClick.get(clickId);
    if (track) {
      if (track.ghostId !== senderGhostId) return false;
      const { callId } = track;
      const ui = this.uiByCall.get(callId);
      const uiMatches = ui?.record.clickId === clickId;
      if (status === 'done') {
        this.deps.log?.info('card-action acknowledged', { callId, status });
        this.inflightByClick.delete(clickId);
        this.settleTrack(track, 'ack-done');
        if (uiMatches && ui) this.dropUiEntry(callId, ui, true);
        else this.maybeForgetClick(clickId, callId);
        return true;
      }
      const next = acknowledgeGhostCardPending(track.record, { status, note: normalizeGhostCardActionAckNote(note) }, this.deps.now());
      if (next === track.record) return true;
      track.record = next;
      this.deps.log?.info('card-action acknowledged', { callId, status });
      if (!isGhostCardPendingLocking(next)) {
        this.inflightByClick.delete(clickId);
        this.settleTrack(track, 'ack-rejected');
      }
      if (uiMatches && ui) {
        ui.record = next;
        if (!isGhostCardPendingLocking(next)) ui.finishedAt = this.deps.now();
        this.schedule(callId, ui);
        this.emit(callId, ui);
      } else {
        this.maybeForgetClick(clickId, callId);
      }
      return true;
    }

    for (const [callId, ui] of this.uiByCall) {
      if (ui.record.clickId !== clickId) continue;
      if (ui.ghostId !== senderGhostId) return false;
      if (status === 'done') {
        if (ui.record.phase === 'rejected') return true;
        this.deps.log?.info('card-action acknowledged', { callId, status });
        this.dropUiEntry(callId, ui, true);
        return true;
      }
      return true;
    }
    return false;
  }

  captureCardUpdate(
    senderGhostId: string | undefined,
    callId: string,
    html: string,
    generation?: unknown,
    state: 'working' | 'done' | null = null,
  ): CapturedCardUpdate {
    const clearUiClickIds: string[] = [];
    for (const [ownerCallId, ui] of this.uiByCall) {
      if (ownerCallId !== callId && ui.spawnCallId !== callId) continue;
      if (!this.matchesSender(ui.ghostId, ui.generation, senderGhostId, generation)) continue;
      if (!isGhostCardPendingLocking(ui.record)) {
        clearUiClickIds.push(ui.record.clickId);
      }
    }

    const now = this.deps.now();
    const rawWorking = this.workingCards.get(callId);
    let existingWorking = rawWorking;
    if (existingWorking && now - existingWorking.updatedAt >= GHOST_SESSION_ACTIVITY_TTL_MS) {
      this.workingCards.delete(callId);
      existingWorking = undefined;
    }
    const hasMatchingWorking = !!existingWorking
      && (existingWorking.ghostId === undefined || senderGhostId === undefined || existingWorking.ghostId === senderGhostId)
      && (existingWorking.generation === undefined || generation === undefined || existingWorking.generation === generation);

    if (state === 'done' && existingWorking && hasMatchingWorking) {
      this.workingCards.delete(callId);
      const clickIds: string[] = [];
      if (existingWorking.ownerClickId) {
        const ownerTrack = this.inflightByClick.get(existingWorking.ownerClickId);
        if (ownerTrack && this.matchesSender(ownerTrack.ghostId, ownerTrack.generation, senderGhostId, generation)) {
          clickIds.push(ownerTrack.clickId);
        }
      }
      return {
        callId,
        ghostId: senderGhostId,
        generation,
        clickIds,
        clearUiClickIds,
      };
    }

    const spawnedMatches: string[] = [];
    const inPlaceAccepted: ClickTrack[] = [];
    const inPlaceOther: ClickTrack[] = [];

    for (const track of this.inflightByClick.values()) {
      if (track.settled) continue;
      if (!this.matchesSender(track.ghostId, track.generation, senderGhostId, generation)) continue;
      if (track.spawnCallId === callId && track.callId !== callId) {
        spawnedMatches.push(track.clickId);
        continue;
      }
      if (track.callId === callId) {
        if (!ghostCardUpdateAnswersPending(track.record, html)) continue;
        if (track.record.acceptedAt !== undefined) inPlaceAccepted.push(track);
        else inPlaceOther.push(track);
      }
    }

    const clickIds: string[] = [...spawnedMatches];
    let matchedInPlaceClickId: string | null = null;
    if (inPlaceAccepted.length > 0) {
      matchedInPlaceClickId = inPlaceAccepted[0]!.clickId;
      clickIds.push(matchedInPlaceClickId);
    } else if (inPlaceOther.length > 0 && !(state === 'working' && hasMatchingWorking)) {
      matchedInPlaceClickId = inPlaceOther[0]!.clickId;
      clickIds.push(matchedInPlaceClickId);
    }

    if (state === 'working') {
      const ownerClickId = matchedInPlaceClickId ?? (spawnedMatches[0] ?? existingWorking?.ownerClickId ?? null);
      this.workingCards.set(callId, { ghostId: senderGhostId, generation, ownerClickId, updatedAt: now });
    } else if (state === null && hasMatchingWorking && existingWorking) {
      existingWorking.updatedAt = now;
    }

    return {
      callId,
      ghostId: senderGhostId,
      generation,
      clickIds,
      clearUiClickIds,
    };
  }

  commitCardUpdate(captured: CapturedCardUpdate): void {
    for (const clickId of captured.clickIds) {
      const track = this.inflightByClick.get(clickId);
      if (!track) continue;
      if (!this.matchesSender(track.ghostId, track.generation, captured.ghostId, captured.generation)) continue;
      this.inflightByClick.delete(clickId);
      this.settleTrack(track, 'card-updated', captured.callId);
      const ui = this.uiByCall.get(track.callId);
      if (ui && ui.record.clickId === clickId) {
        this.dropUiEntry(track.callId, ui, true);
      } else {
        this.maybeForgetClick(clickId, track.callId);
      }
    }
    for (const clickId of captured.clearUiClickIds) {
      for (const [ownerCallId, ui] of [...this.uiByCall]) {
        if (ui.record.clickId !== clickId) continue;
        if (!this.matchesSender(ui.ghostId, ui.generation, captured.ghostId, captured.generation)) continue;
        this.dropUiEntry(ownerCallId, ui, true);
      }
    }
  }

  cardUpdated(callId: string, html: string): void {
    this.commitCardUpdate(this.captureCardUpdate(undefined, callId, html));
  }

  clear(): void {
    this.workingCards.clear();
    for (const track of [...this.inflightByClick.values()]) {
      this.inflightByClick.delete(track.clickId);
      this.settleTrack(track, 'cancelled');
      this.maybeForgetClick(track.clickId, track.callId);
    }
    for (const [callId, ui] of [...this.uiByCall]) {
      this.dropUiEntry(callId, ui, true);
    }
  }

  private matchesSender(ghostId: string, generation: unknown, senderGhostId?: string, expectedGeneration?: unknown): boolean {
    if (senderGhostId !== undefined && ghostId !== senderGhostId) return false;
    if (expectedGeneration !== undefined && generation !== undefined && generation !== expectedGeneration) return false;
    return true;
  }

  private schedule(callId: string, entry: UiEntry): void {
    if (entry.timer !== undefined) this.deps.clearTimer(entry.timer);
    entry.timer = undefined;
    const deadline = ghostCardPendingDeadline(entry.record);
    if (deadline === null) return;
    entry.timer = this.deps.setTimer(() => {
      entry.timer = undefined;
      if (this.uiByCall.get(callId) !== entry) return;
      const next = advanceGhostCardPending(entry.record, this.deps.now());
      if (!next) {
        this.dropUiEntry(callId, entry, true);
        return;
      }
      if (next !== entry.record) {
        entry.record = next;
        const track = this.inflightByClick.get(entry.record.clickId);
        if (track) track.record = next;
        if (!isGhostCardPendingLocking(next)) {
          entry.finishedAt = this.deps.now();
          this.deps.log?.info('card-action unconfirmed', { callId, actionId: next.actionId });
          if (track) {
            this.inflightByClick.delete(track.clickId);
            this.settleTrack(track, 'unconfirmed');
          }
        }
        this.emit(callId, entry);
      }
      this.schedule(callId, entry);
    }, Math.max(0, deadline - this.deps.now()));
  }

  private settleTrack(
    track: ClickTrack,
    reason: CardActionPendingSettleReason,
    updatedCallId?: string,
  ): void {
    if (track.settled) return;
    track.settled = true;
    this.deps.onSettled?.({
      callId: track.callId,
      clickId: track.clickId,
      spawnCallId: track.spawnCallId,
      activityKey: track.activityKey,
      ghostId: track.ghostId,
      sessionId: track.sessionId,
      reason,
      ...(updatedCallId !== undefined ? { updatedCallId } : {}),
    });
  }

  private dropUiEntry(callId: string, entry: UiEntry, notify: boolean): void {
    if (entry.timer !== undefined) this.deps.clearTimer(entry.timer);
    entry.timer = undefined;
    if (this.uiByCall.get(callId) !== entry) return;
    this.uiByCall.delete(callId);
    if (notify) this.deps.onChange({ callId, sessionId: entry.sessionId, pending: null });
    this.maybeForgetClick(entry.record.clickId, callId);
  }

  private maybeForgetClick(clickId: string, callId: string): void {
    if (this.inflightByClick.has(clickId)) return;
    if (this.uiByCall.get(callId)?.record.clickId === clickId) return;
    this.deps.onForgetClick?.(clickId);
  }

  private emit(callId: string, entry: UiEntry): void {
    this.deps.onChange({ callId, sessionId: entry.sessionId, pending: ghostCardPendingView(entry.record) });
  }

  private prune(): void {
    const now = this.deps.now();
    for (const [callId, working] of [...this.workingCards]) {
      if (now - working.updatedAt >= GHOST_SESSION_ACTIVITY_TTL_MS) {
        this.workingCards.delete(callId);
      }
    }
    for (const [callId, entry] of [...this.uiByCall]) {
      if (entry.finishedAt !== undefined && now - entry.finishedAt > FINISHED_TTL_MS) {
        this.dropUiEntry(callId, entry, false);
      }
    }
    for (const track of [...this.inflightByClick.values()]) {
      if (now - track.createdAt > FINISHED_TTL_MS) {
        this.inflightByClick.delete(track.clickId);
        this.settleTrack(track, 'evicted');
        this.maybeForgetClick(track.clickId, track.callId);
      }
    }
    while (this.uiByCall.size >= MAX_ENTRIES) {
      const oldest = this.uiByCall.entries().next().value as [string, UiEntry] | undefined;
      if (!oldest) break;
      this.dropUiEntry(oldest[0], oldest[1], true);
    }
    while (this.inflightByClick.size >= MAX_ENTRIES) {
      const oldest = this.inflightByClick.entries().next().value as [string, ClickTrack] | undefined;
      if (!oldest) break;
      this.inflightByClick.delete(oldest[0]);
      this.settleTrack(oldest[1], 'evicted');
      this.maybeForgetClick(oldest[1].clickId, oldest[1].callId);
    }
  }
}
