import { randomUUID } from 'node:crypto';
import { MAKER_PUSH } from '../maker-ipc/channels';
import { HOST_CONFIRM_TIMEOUT_MS } from '../maker-ipc/hostConfirmTiming.js';

export type GhostGrantLane =
  | 'attachments'
  | 'handoff'
  | 'dir'
  | 'save_dir'
  | 'reveal_path'
  | 'fs_write'
  | 'workspace'
  | 'forge_source'
  | 'outside_workdir';

export interface GhostGrantFileItem {
  name: string;
  absPath: string;
  size: number;
  mimeType?: string;
  previewDataUrl?: string;
  isDirectory?: boolean;
  fileCount?: number;
}

export interface GhostGrantConfirmPayload {
  ghostId: string;
  ghostName: string;
  lane: GhostGrantLane;
  items: GhostGrantFileItem[];
  sourceTool?: string;
  operation?: 'read' | 'write';
}

export type GhostGrantConfirmDecision =
  | {
      confirmed: true;
      allowDirs?: boolean;
    }
  | { confirmed: false; reason: 'cancelled' | 'timeout' | 'session_closed' | 'session_aborted' | 'lifecycle_invalidated' };

export interface GhostGrantConfirmInteractionSnapshot extends GhostGrantConfirmPayload {
  kind: 'ghost_grant_confirm';
  remoteConfirmSupported: true;
  requestId: string;
}

export interface GhostGrantConfirmBridgeDeps {
  broadcast: (channel: string, payload: unknown) => void;
  timeoutMs?: number;
  logger?: { warn: (...args: unknown[]) => void };
  onDesktopOnlyConfirmPending?: (sessionId: string, lane: GhostGrantLane) => void;
}

interface PendingGrantEntry {
  sessionId: string;
  request: GhostGrantConfirmInteractionSnapshot;
  resolve: (decision: GhostGrantConfirmDecision) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

export class GhostGrantConfirmBridge {
  private readonly pending = new Map<string, PendingGrantEntry>();

  constructor(private readonly deps: GhostGrantConfirmBridgeDeps) {}

  request(
    sessionId: string,
    payload: GhostGrantConfirmPayload,
  ): Promise<GhostGrantConfirmDecision> {
    const requestId = `ghost-grant-${randomUUID()}`;
    const request: GhostGrantConfirmInteractionSnapshot = {
      kind: 'ghost_grant_confirm',
      remoteConfirmSupported: true,
      requestId,
      ...payload,
    };
    return new Promise<GhostGrantConfirmDecision>((resolve) => {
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
        this.deps.onDesktopOnlyConfirmPending?.(sessionId, payload.lane);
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
    request: GhostGrantConfirmInteractionSnapshot;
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
      this.deps.logger?.warn('ghost-grant-confirm: invalid decision shape, fallback to cancelled', {
        requestId,
      });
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
    this.captureCleanupForSession(sessionId, reason)();
  }

  captureCleanupForSession(sessionId: string, reason: 'session_closed' | 'session_aborted'): () => void {
    const entries = Array.from(this.pending.entries()).filter(([, entry]) => entry.sessionId === sessionId);
    return () => {
      for (const [requestId, entry] of entries) {
        if (this.pending.get(requestId) !== entry) continue;
        this.settle(requestId, { confirmed: false, reason }, reason);
      }
    };
  }

  hasPendingForGhost(ghostId: string): boolean {
    for (const entry of this.pending.values()) {
      if (entry.request.ghostId === ghostId) return true;
    }
    return false;
  }

  invalidate(ghostId: string): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.request.ghostId === ghostId)
        this.settle(requestId, { confirmed: false, reason: 'lifecycle_invalidated' }, 'lifecycle_invalidated');
    }
  }

  cleanupAll(reason: 'session_closed' | 'session_aborted'): void {
    for (const requestId of Array.from(this.pending.keys())) {
      this.settle(requestId, { confirmed: false, reason }, reason);
    }
  }

  private settle(
    requestId: string,
    decision: GhostGrantConfirmDecision & { confirmed: false },
    dismissReason: string,
  ): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.settlePending(requestId, entry, decision);
    this.deps.broadcast(MAKER_PUSH.INTERACTION_DISMISSED, {
      sessionId: entry.sessionId,
      requestId,
      reason: dismissReason,
      ...(decision.reason === 'lifecycle_invalidated' ? {} : { resolvedAs: 'deny' }),
    });
  }

  private settlePending(
    requestId: string,
    entry: PendingGrantEntry,
    decision: GhostGrantConfirmDecision,
  ): void {
    this.pending.delete(requestId);
    clearTimeout(entry.timeoutId);
    entry.resolve(decision);
  }
}

export function isValidGhostGrantConfirmDecision(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== undefined && obj.kind !== 'ghost_grant_confirm') return false;
  if (typeof obj.confirmed !== 'boolean') return false;
  if (obj.allowDirs !== undefined && typeof obj.allowDirs !== 'boolean') return false;
  return true;
}

function parseDecision(raw: unknown): GhostGrantConfirmDecision | null {
  if (!isValidGhostGrantConfirmDecision(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.confirmed === true) return { confirmed: true, allowDirs: obj.allowDirs === true };
  if (obj.confirmed === false) return { confirmed: false, reason: 'cancelled' };
  return null;
}

let bridgeSingleton: GhostGrantConfirmBridge | null = null;

export function initGhostGrantConfirmBridge(
  deps: GhostGrantConfirmBridgeDeps,
): GhostGrantConfirmBridge {
  bridgeSingleton = new GhostGrantConfirmBridge(deps);
  return bridgeSingleton;
}

export function getGhostGrantConfirmBridge(): GhostGrantConfirmBridge | null {
  return bridgeSingleton;
}
