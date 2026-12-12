import type { DataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';

export const LOCAL_DELTA_IPC_BATCH_MS = 8;

type OwnerStamp = DataOwnerBroadcastScope['ownerStamp'];
type OwnerScope = DataOwnerBroadcastScope;

type PendingLocalDeltaBroadcast = {
  sessionId: string;
  kind: 'text' | 'thinking';
  blockId?: string;
  persistId?: string;
  source?: string;
  agentMeta?: Record<string, unknown>;
  turnContinuationId?: number;
  turnScope?: string;
  turnOrigin?: unknown;
  phase?: unknown;
  runtimeRecovery?: boolean;
  agentMessageId?: string;
  text: string;
  ownerStamp: OwnerStamp;
  ownerScope: OwnerScope;
  send: (payload: unknown, ownerStamp: OwnerStamp) => void;
  isOwnerScopeCurrent: (scope: OwnerScope) => boolean;
};

const MAX_TURN_ORIGIN_COMPARE_DEPTH = 4;
const hasOwn = Object.prototype.hasOwnProperty;

function sameTurnOriginValue(a: unknown, b: unknown, depth: number): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (depth >= MAX_TURN_ORIGIN_COMPARE_DEPTH) return false;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameTurnOriginValue(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  let leftDefinedCount = 0;
  for (const key in left) {
    if (!hasOwn.call(left, key)) continue;
    const leftVal = left[key];
    if (leftVal === undefined) continue;
    leftDefinedCount += 1;
    const rightVal = right[key];
    if (leftVal !== rightVal) {
      if (!hasOwn.call(right, key)) return false;
      if (!sameTurnOriginValue(leftVal, rightVal, depth + 1)) return false;
    } else if (!hasOwn.call(right, key)) {
      return false;
    }
  }
  let rightDefinedCount = 0;
  for (const key in right) {
    if (!hasOwn.call(right, key)) continue;
    if (right[key] !== undefined) rightDefinedCount += 1;
  }
  return leftDefinedCount === rightDefinedCount;
}

export function sameTurnOrigin(a: unknown, b: unknown): boolean {
  return sameTurnOriginValue(a, b, 0);
}

function sameAgentMetaRouting(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  return (
    a?.parentUuid === b?.parentUuid &&
    a?.botPrivateReply === b?.botPrivateReply &&
    a?.replyToClientId === b?.replyToClientId
  );
}

export class LocalMakerDeltaBatcher {
  private readonly pending = new Map<string, PendingLocalDeltaBroadcast>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly batchMs = LOCAL_DELTA_IPC_BATCH_MS) {}

  tryCoalesce(params: {
    payload: unknown;
    ownerStamp: OwnerStamp;
    ownerScope: OwnerScope;
    send: (payload: unknown, ownerStamp: OwnerStamp) => void;
    isOwnerScopeCurrent: (scope: OwnerScope) => boolean;
  }): boolean {
    const { payload, ownerStamp, ownerScope, send, isOwnerScopeCurrent } = params;
    if (!payload || typeof payload !== 'object') return false;
    const record = payload as {
      sessionId?: unknown;
      event?: {
        type?: unknown;
        data?: Record<string, unknown> | null;
        source?: string;
        agentMeta?: Record<string, unknown>;
        turnContinuationId?: number;
        turnScope?: string;
        turnOrigin?: unknown;
        __deviceLinkTruncated?: unknown;
      };
      persistId?: string;
      resolvedContent?: string;
    };
    if (
      typeof record.sessionId !== 'string' ||
      !record.event ||
      record.resolvedContent !== undefined
    ) {
      return false;
    }
    const { sessionId, event, persistId } = record;
    const data = event.data;
    if (!data || typeof data !== 'object') return false;

    let kind: 'text' | 'thinking' | null = null;
    let text = '';
    let blockId: string | undefined;
    let phase: unknown;
    let runtimeRecovery: boolean | undefined;
    let agentMessageId: string | undefined;

    if (
      event.type === 'text' &&
      data.isFinal === false &&
      typeof data.text === 'string' &&
      data.text.length > 0 &&
      data.snapshot === undefined &&
      data.isFullText !== true &&
      data.__deviceLinkTruncated !== true &&
      event.__deviceLinkTruncated !== true
    ) {
      kind = 'text';
      text = data.text;
      phase = data.phase;
      runtimeRecovery = typeof data.runtimeRecovery === 'boolean' ? data.runtimeRecovery : undefined;
      agentMessageId = typeof data.agentMessageId === 'string' ? data.agentMessageId : undefined;
    } else if (
      event.type === 'thinking' &&
      data.stage === 'delta' &&
      typeof data.blockId === 'string' &&
      data.blockId.length > 0 &&
      typeof data.text === 'string' &&
      data.text.length > 0
    ) {
      kind = 'thinking';
      blockId = data.blockId;
      text = data.text;
    } else {
      return false;
    }

    const existing = this.pending.get(sessionId);
    if (existing) {
      const canMerge =
        existing.kind === kind &&
        existing.blockId === blockId &&
        existing.source === event.source &&
        existing.turnContinuationId === event.turnContinuationId &&
        existing.turnScope === event.turnScope &&
        sameTurnOrigin(existing.turnOrigin, event.turnOrigin) &&
        existing.phase === phase &&
        existing.runtimeRecovery === runtimeRecovery &&
        existing.agentMessageId === agentMessageId &&
        existing.persistId === persistId &&
        sameAgentMetaRouting(existing.agentMeta, event.agentMeta) &&
        existing.ownerStamp?.dataOwnerId === ownerStamp?.dataOwnerId &&
        existing.ownerStamp?.ownerGeneration === ownerStamp?.ownerGeneration &&
        existing.ownerScope?.ownerScopeKey === ownerScope?.ownerScopeKey;
      if (canMerge) {
        existing.text += text;
        if (event.agentMeta) existing.agentMeta = { ...existing.agentMeta, ...event.agentMeta };
        return true;
      }
      this.flushSession(sessionId);
    }

    this.pending.set(sessionId, {
      sessionId,
      kind,
      blockId,
      persistId,
      source: event.source,
      ...(event.agentMeta ? { agentMeta: { ...event.agentMeta } } : {}),
      turnContinuationId: event.turnContinuationId,
      turnScope: event.turnScope,
      turnOrigin: event.turnOrigin,
      phase,
      runtimeRecovery,
      agentMessageId,
      text,
      ownerStamp,
      ownerScope,
      send,
      isOwnerScopeCurrent,
    });
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.flushAll();
      }, this.batchMs);
      this.timer.unref?.();
    }
    return true;
  }

  flushSession(sessionId: string): void {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    this.pending.delete(sessionId);
    if (this.pending.size === 0 && this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (entry.ownerScope && !entry.isOwnerScopeCurrent(entry.ownerScope)) return;
    const event =
      entry.kind === 'text'
        ? {
            type: 'text',
            ...(entry.source ? { source: entry.source } : {}),
            ...(entry.agentMeta ? { agentMeta: entry.agentMeta } : {}),
            ...(entry.turnContinuationId !== undefined
              ? { turnContinuationId: entry.turnContinuationId }
              : {}),
            ...(entry.turnScope !== undefined ? { turnScope: entry.turnScope } : {}),
            ...(entry.turnOrigin !== undefined ? { turnOrigin: entry.turnOrigin } : {}),
            data: {
              text: entry.text,
              isFinal: false,
              ...(entry.phase !== undefined ? { phase: entry.phase } : {}),
              ...(entry.runtimeRecovery !== undefined
                ? { runtimeRecovery: entry.runtimeRecovery }
                : {}),
              ...(entry.agentMessageId !== undefined
                ? { agentMessageId: entry.agentMessageId }
                : {}),
            },
          }
        : {
            type: 'thinking',
            ...(entry.source ? { source: entry.source } : {}),
            ...(entry.agentMeta ? { agentMeta: entry.agentMeta } : {}),
            ...(entry.turnContinuationId !== undefined
              ? { turnContinuationId: entry.turnContinuationId }
              : {}),
            ...(entry.turnScope !== undefined ? { turnScope: entry.turnScope } : {}),
            ...(entry.turnOrigin !== undefined ? { turnOrigin: entry.turnOrigin } : {}),
            data: {
              stage: 'delta',
              blockId: entry.blockId,
              text: entry.text,
            },
          };
    entry.send(
      {
        sessionId: entry.sessionId,
        event,
        ...(entry.persistId !== undefined ? { persistId: entry.persistId } : {}),
      },
      entry.ownerStamp,
    );
  }

  flushAll(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const sessionIds = [...this.pending.keys()];
    for (const sessionId of sessionIds) {
      this.flushSession(sessionId);
    }
  }

  discardSession(sessionId: string): void {
    if (!this.pending.delete(sessionId)) return;
    if (this.pending.size === 0 && this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  discardMessages(sessionId: string, messageIds: ReadonlySet<string>): void {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    if (entry.persistId && messageIds.has(entry.persistId)) {
      this.discardSession(sessionId);
      return;
    }
    this.flushSession(sessionId);
  }

  clearAll(): void {
    this.pending.clear();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

export const localMakerDeltaBatcher = new LocalMakerDeltaBatcher();

export function flushLocalDeltaBroadcastForSession(sessionId: string): void {
  localMakerDeltaBatcher.flushSession(sessionId);
}

export function discardLocalDeltaBroadcastForSession(sessionId: string): void {
  localMakerDeltaBatcher.discardSession(sessionId);
}

export function discardLocalDeltaBroadcastForMessages(
  sessionId: string,
  messageIds: readonly string[],
): void {
  localMakerDeltaBatcher.discardMessages(sessionId, new Set(messageIds));
}

export function clearAllLocalDeltaBroadcasts(): void {
  localMakerDeltaBatcher.clearAll();
}
