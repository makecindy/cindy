import { buildHandoff, type HandoffCoverage, type HandoffSourceMessage } from './agentHandoff.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import type {
  MessageDeletionTarget,
  SubagentTurnDeletionWindow,
} from '../localDb/ipc/messages.js';
import { throwIpcError } from '../utils/ipcValidate.js';

interface ContextSourceMessage extends HandoffSourceMessage {
  clientId: string;
}

interface MessageDeleteSessionRow {
  status: string;
  agentKind: string;
}

interface MessageDeleteCommittedPayload {
  sessionId: string;
  deletedClientIds: string[];
  subagentRunIds: string[];
  updatedAt: number;
  preview: string | null;
}

export interface MessageDeleteHandlerDeps {
  getSessionRow(sessionId: string): Promise<MessageDeleteSessionRow | null>;
  getMessage(
    sessionId: string,
    clientId: string,
  ): Promise<MessageDeletionTarget | null>;
  listMessagesForContext(sessionId: string): Promise<{ messages: ContextSourceMessage[]; complete: boolean }>;
  resolveHandoffWindow?(sessionId: string): Promise<number | null>;
  getLiveSession(sessionId: string): { isTurnRunning(): boolean } | null | undefined;
  hasBackgroundActivity(sessionId: string): boolean;
  closeSession(sessionId: string): Promise<void>;
  drainPersistQueue(): Promise<void>;
  commitDeletion(
    sessionId: string,
    clientIds: string[],
    handoff: string,
    subagentTurnWindow?: SubagentTurnDeletionWindow,
    handoffCoverage?: HandoffCoverage,
  ): Promise<MessageDeleteCommittedPayload>;
  setPendingHandoff(sessionId: string, handoff: string, expectedGeneration?: number): void;
  readPendingHandoffGeneration?(sessionId: string): number;
  onCommitted(
    payload: MessageDeleteCommittedPayload,
    requestedClientId: string,
  ): void | Promise<void>;
  withCloseSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
  };
}

function engineLabel(agentKind: string): string {
  return agentKind === 'codex' ? 'Codex' : agentKind === 'pi' ? 'Pi' : 'Claude Code';
}

export async function performMessageDeletion(
  deps: MessageDeleteHandlerDeps,
  params: { sessionId: unknown; clientId: unknown },
): Promise<{ sessionId: string; clientId: string; clientIds: string[] }> {
  const { sessionId, clientId } = params;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throwIpcError('INVALID_PARAMS', 'sessionId required');
  }
  if (typeof clientId !== 'string' || clientId.length === 0) {
    throwIpcError('INVALID_PARAMS', 'clientId required');
  }

  const [sessionRow, initialTarget] = await Promise.all([
    deps.getSessionRow(sessionId),
    deps.getMessage(sessionId, clientId),
  ]);
  if (!sessionRow || sessionRow.status === 'deleted') {
    throwIpcError('NOT_FOUND', `Session ${sessionId} not found`);
  }
  if (!initialTarget) {
    throwIpcError('NOT_FOUND', 'Message 不存在或不可删除');
  }

  const live = deps.getLiveSession(sessionId);
  if (live?.isTurnRunning()) {
    throwIpcError('SESSION_RUNNING', `Session ${sessionId} is running a turn`);
  }
  if (deps.hasBackgroundActivity(sessionId)) {
    throwIpcError('SESSION_RUNNING', `Session ${sessionId} has background activity`);
  }

  return deps.withCloseSuppressed(sessionId, async () => {
    const currentLive = deps.getLiveSession(sessionId);
    if (currentLive?.isTurnRunning()) {
      throwIpcError('SESSION_RUNNING', `Session ${sessionId} is running a turn`);
    }
    if (deps.hasBackgroundActivity(sessionId)) {
      throwIpcError('SESSION_RUNNING', `Session ${sessionId} has background activity`);
    }
    if (currentLive) await deps.closeSession(sessionId);
    await deps.drainPersistQueue();

    const targetContextWindow = await deps.resolveHandoffWindow?.(sessionId);
    const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
    const [target, source] = await Promise.all([
      deps.getMessage(sessionId, clientId),
      deps.listMessagesForContext(sessionId),
    ]);
    if (!target) {
      throwIpcError('NOT_FOUND', 'Message 不存在或不可删除');
    }
    const deletedClientIds = new Set(target.deletedClientIds);
    const remaining = source.messages.filter((message) => !deletedClientIds.has(message.clientId));
    const label = engineLabel(sessionRow.agentKind);
    const { handoff, handoffCoverage } = buildHandoff(remaining, {
      sqlTruncated: !source.complete,
      fromLabel: label,
      toLabel: label,
      sessionId,
      targetContextWindow,
      reason: 'message-deletion',
    });

    const committed = await deps.commitDeletion(
      sessionId,
      target.deletedClientIds,
      handoff,
      target.subagentTurnWindow,
      handoffCoverage,
    );
    deps.setPendingHandoff(sessionId, handoff, handoffGeneration);
    await deps.onCommitted(committed, clientId);
    deps.log.info('message delete committed; native context will rebuild on next send', {
      sessionId,
      clientId,
      deletedRole: target.role,
      deletedMessages: committed.deletedClientIds.length,
      remainingMessages: remaining.length,
    });
    return {
      sessionId,
      clientId,
      clientIds: committed.deletedClientIds,
    };
  });
}

export function registerMakerMessageDeleteHandler(
  registry: IpcHandlerRegistry,
  deps: MessageDeleteHandlerDeps,
): void {
  registry.handle(MAKER_INVOKE.DELETE_MESSAGE, (_event, sessionId, clientId) =>
    performMessageDeletion(deps, { sessionId, clientId }),
  );
}
