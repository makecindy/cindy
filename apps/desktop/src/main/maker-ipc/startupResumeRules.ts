import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '@cindy/maker-shared/synthetic-trigger';

import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import type { SavedNetworkRecoveryWait } from './networkRecoveryStore.js';

export const OUTBOUND_CONNECTIVITY_PROBE_TIMEOUT_MS = 4_000;

export async function hasStartupAutoResumeStoppedIn(
  records: readonly SavedNetworkRecoveryWait[],
  sessionId: string,
  readRow: (sessionId: string) => Promise<Pick<SessionRowSnapshot, 'activeTurnStartedAt'> | null>,
): Promise<boolean> {
  const stopped = records.filter(
    (record) =>
      record.sessionId === sessionId &&
      record.autoResumeStoppedAt !== undefined &&
      record.startupInterruptedAt !== undefined,
  );
  if (stopped.length === 0) return false;
  const row = await readRow(sessionId);
  if (!row) return false;
  return stopped.some(
    (record) => record.startupInterruptedAt === row.activeTurnStartedAt,
  );
}

export function startupContinueQueuedItem(row: SessionRowSnapshot, clientId: string): AgentInputQueuedMessage {
  const agentKind = row.agentKind ? dbToMakerAgentKind(row.agentKind) : 'claude-code';
  const model = row.model || '';
  const effort = (row.effort || 'medium') as AgentInputQueuedMessage['effort'];
  const permissionMode = (row.permissionMode || 'default') as AgentInputQueuedMessage['permissionMode'];
  const workingDir = row.workingDir || '';
  return {
    clientId,
    text: CONTINUE_AFTER_APP_EXIT_PROMPT,
    persistedContent: CONTINUE_AFTER_APP_EXIT_PROMPT,
    originalSyntheticTrigger: 'continue',
    autoResume: true,
    autoReviewUserText: { kind: 'delegated-continuation', interrupted: true },
    model,
    effort,
    permissionMode,
    workingDir,
    chatMessage: {
      clientId,
      role: 'user',
      content: CONTINUE_AFTER_APP_EXIT_PROMPT,
      createdAt: new Date().toISOString(),
    },
    createOpts: {
      agentKind,
      model,
      effort,
      permissionMode,
      workingDir,
      planMode: row.planModeEnabled === true,
      ...(row.fastMode !== undefined && row.fastMode !== null ? { fastMode: row.fastMode } : {}),
      ...(row.providerId !== undefined ? { providerId: row.providerId } : {}),
      ...(row.sdkSessionId ? { resumeSessionId: row.sdkSessionId } : {}),
      ...(row.remoteHostId ? { remoteHostId: row.remoteHostId } : {}),
    },
  };
}

export function isPersistedStartupContinuation(item: Pick<AgentInputQueuedMessage, 'originalSyntheticTrigger'>): boolean {
  return item.originalSyntheticTrigger === 'continue';
}
