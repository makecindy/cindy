import { buildOrcaQueueNote } from '@cindy/maker-shared/orca-queue';

import {
  isUncertainIsolatedQueueItem,
  type AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';

type OrcaCollaborationMessage = AgentInputQueuedMessage & {
  origin: Extract<NonNullable<AgentInputQueuedMessage['origin']>, { kind: 'orca' }>;
};

export function isOrcaCollaborationMessage(
  item: AgentInputQueuedMessage,
): item is OrcaCollaborationMessage {
  return (
    item.origin?.kind === 'orca' &&
    item.originalSyntheticTrigger === undefined &&
    item.autoResume !== true &&
    item.recoveryCheckpoint === undefined &&
    item.retrySourceClientId === undefined &&
    item.supersedesUserClientId === undefined
  );
}

export function buildOrcaQueueDispatchNote(
  item: AgentInputQueuedMessage,
  pendingQueue: readonly AgentInputQueuedMessage[],
): string | null {
  if (!isOrcaCollaborationMessage(item)) return null;
  const headSenderSessionId = item.origin.senderSessionId;
  return buildOrcaQueueNote(
    pendingQueue.flatMap((queued) =>
      queued.held !== true && !isUncertainIsolatedQueueItem(queued) && isOrcaCollaborationMessage(queued)
        ? [
            {
              queuedMessageId: queued.clientId,
              sameSender:
                headSenderSessionId !== undefined &&
                queued.origin.senderSessionId === headSenderSessionId,
              senderLabel: queued.origin.senderLabel,
              content: queued.origin.displayText ?? queued.text,
            },
          ]
        : [],
    ),
  );
}
