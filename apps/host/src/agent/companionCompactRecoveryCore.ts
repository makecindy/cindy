import { and, eq, isNull } from 'drizzle-orm';
import { bindingStore } from '../../../desktop/src/main/im/binding.js';
import { listMessagesForAgentHandoff } from '../../../desktop/src/main/localDb/agentHandoffHistory.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import {
  findLatestContextRebuildMeta,
  findLatestUserMessageForRebuild,
} from '../../../desktop/src/main/localDb/contextRebuildQueries.js';
import { messageToCamel } from '../../../desktop/src/main/localDb/mapper.js';
import { writeMessageContentRow } from '../../../desktop/src/main/localDb/messageMutations.js';
import { botProfiles, botSessionLinks, messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import {
  tryCompactOversizedCompanionWithPorts,
  type OversizedCompanionCompactOutcome,
  type OversizedCompanionLiveSession,
} from '../../../desktop/src/main/maker-ipc/companionRequestTooLargeRecovery.js';
import { readContextRecoverySessionWithPorts } from '../../../desktop/src/main/maker-ipc/contextRecoveryAssembly.js';
import type { OverflowSourceMessage } from '../../../desktop/src/main/maker-ipc/contextOverflowRollover.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { MESSAGE_METADATA_REFRESH } from '../events.mjs';

export interface HostCompanionCompactRecoveryPorts {
  readonly assertCurrent: () => Promise<void>;
  readonly assertCommitSync: () => void;
  readonly getLiveSession: (sessionId: string) => OversizedCompanionLiveSession | null | undefined;
  readonly checkLiveProvider?: (live: OversizedCompanionLiveSession) => Promise<void>;
  readonly drainHistory: () => Promise<void>;
  readonly rebuildSession: (
    onCommitted?: () => Promise<void>,
    beforeMutation?: () => Promise<void>,
    beforeCommit?: () => void,
  ) => Promise<boolean>;
  readonly clearError: (sessionId: string) => void;
  readonly publishEvent?: (event: Record<string | symbol, unknown>) => void;
  readonly readOwnerStamp?: () => unknown;
  readonly beforeMutation?: () => Promise<void>;
  readonly beforeDelivery?: (live?: OversizedCompanionLiveSession) => Promise<void>;
  readonly isExternalSession?: (sessionId: string) => boolean;
  readonly log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

export async function tryCompactHostOversizedCompanion(
  sessionId: string,
  instructions: string | undefined,
  ports: HostCompanionCompactRecoveryPorts,
): Promise<OversizedCompanionCompactOutcome> {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) return { handled: false };

  const assertSnapshotCurrentSync = () => {
    ports.assertCommitSync();
    if (getCurrentDbClientSnapshot() !== snapshot) {
      throw createIpcError('PRECONDITION_FAILED', 'The session owner changed during compaction');
    }
  };
  const assertCurrent = async () => {
    assertSnapshotCurrentSync();
    await ports.assertCurrent();
    assertSnapshotCurrentSync();
  };

  return tryCompactOversizedCompanionWithPorts({
    sessionId,
    instructions,
    assertCurrent,
    readSession: (id) =>
      readContextRecoverySessionWithPorts(
        { getDbClient: () => snapshot.client, sessions, botSessionLinks, botProfiles, eq: (left, right) => eq(left, right) },
        id,
      ),
    isExternalSession: (id) => ports.isExternalSession?.(id) ?? Boolean(bindingStore.findByTarget(id)),
    drainPersistQueue: () => ports.drainHistory(),
    listHistory: (id) => listMessagesForAgentHandoff(id, 400) as Promise<OverflowSourceMessage[]>,
    findLatestRebuildMeta: findLatestContextRebuildMeta,
    findLatestUser: (id) =>
      findLatestUserMessageForRebuild(id) as Promise<Pick<OverflowSourceMessage, 'clientId' | 'createdAt' | 'rowid'> | null>,
    getLiveSession: ports.getLiveSession,
    checkLiveProvider: ports.checkLiveProvider,
    rebuildSession: ports.rebuildSession,
    markErrorDiagnosticOnly: async (errorClientId, diagnosticContent) => {
      assertSnapshotCurrentSync();
      const [original] = await snapshot.client.drizzle
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.sessionId, sessionId),
            eq(messages.clientId, errorClientId),
            eq(messages.role, 'error'),
            isNull(messages.rewindAt),
          ),
        )
        .limit(1);
      assertSnapshotCurrentSync();
      if (!original) {
        throw createIpcError('PRECONDITION_FAILED', 'The recovered error is no longer available');
      }
      const updated = await writeMessageContentRow(
        snapshot.client,
        sessionId,
        errorClientId,
        diagnosticContent,
        undefined,
        assertSnapshotCurrentSync,
        undefined,
        undefined,
        undefined,
        'error',
      );
      assertSnapshotCurrentSync();
      if (!updated) {
        throw createIpcError('PRECONDITION_FAILED', 'The recovered error is no longer available');
      }
      const message = messageToCamel(updated);
      ports.publishEvent?.({
        type: 'message_created',
        sessionId,
        messageId: message.id,
        message,
        ...(ports.readOwnerStamp ? { ownerStamp: ports.readOwnerStamp() } : {}),
        [MESSAGE_METADATA_REFRESH]: true,
      });
    },
    onCompactRecovered: ports.clearError,
    beforeMutation: ports.beforeMutation,
    beforeDelivery: ports.beforeDelivery,
    beforeCommit: assertSnapshotCurrentSync,
    log: ports.log,
  });
}
