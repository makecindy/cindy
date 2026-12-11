import { createDesktopOnlyConfirmationRequestId } from '../cindy-brain/desktopOnlyConfirmationProjection.js';
import { MAKER_PUSH } from '../maker-ipc/channels';
import { HOST_CONFIRM_TIMEOUT_MS } from '../maker-ipc/hostConfirmTiming.js';

export interface RenameSessionsConfirmItem {
  sessionId: string;
  currentTitle: string | null;
  newTitle: string;
  workingDir: string | null;
  updatedAt: string;
}

export type RenameSessionsConfirmDecision =
  | { confirmed: true }
  | {
      confirmed: false;
      reason: 'cancelled' | 'timeout' | 'session_closed' | 'session_aborted';
    };

export interface RenameSessionsConfirmInteractionSnapshot {
  kind: 'rename_sessions_confirm';
  requestId: string;
  changes: RenameSessionsConfirmItem[];
}

export interface RenameSessionsConfirmBridgeDeps {
  broadcast: (channel: string, payload: unknown) => void;
  timeoutMs?: number;
  logger?: { warn: (...args: unknown[]) => void };
  onDesktopOnlyConfirmPending?: (sessionId: string) => void;
}

interface PendingConfirmEntry {
  sessionId: string;
  request: RenameSessionsConfirmInteractionSnapshot;
  resolve: (decision: RenameSessionsConfirmDecision) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

export class RenameSessionsConfirmBridge {
  private readonly pending = new Map<string, PendingConfirmEntry>();

  constructor(private readonly deps: RenameSessionsConfirmBridgeDeps) {}

  request(
    sessionId: string,
    changes: RenameSessionsConfirmItem[],
  ): Promise<RenameSessionsConfirmDecision> {
    const requestId = createDesktopOnlyConfirmationRequestId();
    const request: RenameSessionsConfirmInteractionSnapshot = {
      kind: 'rename_sessions_confirm',
      requestId,
      changes,
    };
    return new Promise<RenameSessionsConfirmDecision>((resolve) => {
      const timeoutMs = this.deps.timeoutMs ?? HOST_CONFIRM_TIMEOUT_MS;
      const timeoutId = setTimeout(() => {
        this.settle(requestId, { confirmed: false, reason: 'timeout' }, 'timeout');
      }, timeoutMs);
      this.pending.set(requestId, { sessionId, request, resolve, timeoutId });
      this.deps.broadcast(MAKER_PUSH.INTERACTION_REQUEST, {
        sessionId,
        request,
      });
      try {
        this.deps.onDesktopOnlyConfirmPending?.(sessionId);
      } catch (err) {
        this.deps.logger?.warn('onDesktopOnlyConfirmPending threw (ignored)', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  pendingSnapshots(sessionId?: string): Array<{
    sessionId: string;
    request: RenameSessionsConfirmInteractionSnapshot;
  }> {
    return Array.from(this.pending.values())
      .filter((entry) => sessionId === undefined || entry.sessionId === sessionId)
      .map((entry) => ({ sessionId: entry.sessionId, request: entry.request }));
  }

  resolve(requestId: string, rawDecision: unknown): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    let decision = parseDecision(rawDecision);
    if (!decision) {
      this.deps.logger?.warn(
        'rename-sessions-confirm: invalid decision shape, fallback to cancelled',
        {
          requestId,
        },
      );
      decision = { confirmed: false, reason: 'cancelled' };
    }
    this.settlePending(requestId, entry, decision);
    this.deps.broadcast(MAKER_PUSH.INTERACTION_DISMISSED, {
      sessionId: entry.sessionId,
      requestId,
      reason: 'resolved',
      resolvedAs: decision.confirmed ? 'allow' : 'deny',
    });
    return true;
  }

  cleanupForSession(sessionId: string, reason: 'session_closed' | 'session_aborted'): void {
    for (const [requestId, entry] of Array.from(this.pending.entries())) {
      if (entry.sessionId !== sessionId) continue;
      this.settle(requestId, { confirmed: false, reason }, reason);
    }
  }

  private settle(
    requestId: string,
    decision: RenameSessionsConfirmDecision & { confirmed: false },
    dismissReason: string,
  ): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.settlePending(requestId, entry, decision);
    this.deps.broadcast(MAKER_PUSH.INTERACTION_DISMISSED, {
      sessionId: entry.sessionId,
      requestId,
      reason: dismissReason,
      resolvedAs: 'deny',
    });
  }

  private settlePending(
    requestId: string,
    entry: PendingConfirmEntry,
    decision: RenameSessionsConfirmDecision,
  ): void {
    this.pending.delete(requestId);
    clearTimeout(entry.timeoutId);
    entry.resolve(decision);
  }
}

function parseDecision(raw: unknown): RenameSessionsConfirmDecision | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.confirmed === true) return { confirmed: true };
  if (obj.confirmed === false) return { confirmed: false, reason: 'cancelled' };
  return null;
}
