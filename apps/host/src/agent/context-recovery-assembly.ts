import { and, eq, isNull, ne } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import {
  AUTO_REVIEW_SOURCE_CONTENT,
  AUTO_REVIEW_USER_INTENT,
  INHERITED_CAPABILITY_SELECTION,
  PI_CACHE_RECOVERY_EXPECTATION,
} from '@cindy/maker-core';
import {
  canContinueContextRecovery,
  createContextOverflowRollover,
  persistedUserContentToWireMessage,
  type ContextOverflowRolloverDeps,
} from '../../../desktop/src/main/maker-ipc/contextOverflowRollover.ts';
import {
  classifyCodexHistoryWithPorts,
  clearNativeSessionRecoveryWithPorts,
  commitContextRecoveryWithPorts,
  contextRecoveryAbortSignal,
  contextRecoveryRebuilt,
  readContextRecoverySessionWithPorts,
  replayContextRecoveryWithPorts,
  type ClassifyCodexHistoryPorts,
  type CommitContextRecoveryPorts,
  type RecoveryCallbackPorts,
  type ReplayContextRecoveryPorts,
} from '../../../desktop/src/main/maker-ipc/contextRecoveryAssembly.ts';
import { readAutoReviewUserText, restoreAutoReviewUserIntent } from '../../../desktop/src/main/maker-ipc/autoReviewUserIntent.ts';
import { directoryGrantsForRuntime } from '../../../desktop/src/main/maker-ipc/extraDirsValidator.ts';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { withRehydrateCloseSuppressed } from '../../../desktop/src/main/maker-host/rehydrateCloseSuppression.ts';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../../../desktop/src/main/device-link/broadcast-tap.ts';
import { messageToCamel } from '../../../desktop/src/main/localDb/mapper.js';
import { markOversizedInputSkippedRow } from '../../../desktop/src/main/localDb/messageMutations.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { commitContextRebuildWithPorts } from '../../../desktop/src/main/localDb/contextRebuildPersistence.ts';
import { findLatestContextRebuildMeta, findLatestUserMessageForRebuild } from '../../../desktop/src/main/localDb/contextRebuildQueries.ts';
import { COMPANION_SESSION_IDS_LIMIT } from '../../../desktop/src/main/maker-ipc/agentHandoff.ts';
import { listBotRecallSessionIds } from '../../../desktop/src/main/localDb/botHistoryScope.ts';
import { listMessagesForAgentHandoff } from '../../../desktop/src/main/localDb/agentHandoffHistory.ts';
import { findPendingAgentHandoff } from '../../../desktop/src/main/localDb/agentHandoffPendingQueries.ts';
import { dbToMakerAgentKind } from '../../../desktop/src/shared/agentKindConversion.ts';
import { DEFAULT_MODEL_COMPACTION_PCT } from '../../../desktop/src/shared/modelContextLimit.ts';
import { MESSAGE_METADATA_REFRESH } from '../events.mjs';
import { explicitPorts } from './explicit-ports.ts';
import { isSessionSharedTaskActive } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { sharedNativeSessionNeedsAccountIndexScrub } from '../../../desktop/src/main/im/shared/channelSessionLanes.ts';

type Log = ContextOverflowRolloverDeps['log'];

export interface HostRecoveryPorts {
  getMaker(): {
    getSession(sessionId: string): ReturnType<ContextOverflowRolloverDeps['getLiveSession']>;
    closeSession(sessionId: string, reason?: string): Promise<void>;
  };
  persistMessage: CommitContextRecoveryPorts['createDbMessage'];
  publish(event: Record<string, unknown>): void;
  buildCreateOptsWithStderr: ReplayContextRecoveryPorts['buildCreateOptsWithStderr'];
  readSessionExtraDirsFromDb: ReplayContextRecoveryPorts['readSessionExtraDirsFromDb'];
  readSessionWritableDirsFromDb: ReplayContextRecoveryPorts['readSessionWritableDirsFromDb'];
  resolveVerifiedWindow?: ContextOverflowRolloverDeps['resolveVerifiedWindow'];
  resolveHandoffWindow?: ContextOverflowRolloverDeps['resolveHandoffWindow'];
  rehydrateColdPiRuntimeForWindowVerification?: ContextOverflowRolloverDeps['rehydrateColdPiRuntimeForWindowVerification'];
  codexHistory: Pick<ClassifyCodexHistoryPorts, 'readCodexThreadStorageReadOnly' | 'classifyCodexHistoryOversized'>;
  piCompat?: {
    read: NonNullable<ContextOverflowRolloverDeps['readPiNativeCompatOverride']>;
    record: NonNullable<ContextOverflowRolloverDeps['recordPiNativeCompatOverride']>;
  };
  pendingHandoff: {
    set: NonNullable<ContextOverflowRolloverDeps['setPendingHandoff']>;
    readGeneration: NonNullable<ContextOverflowRolloverDeps['readPendingHandoffGeneration']>;
  };
  log: Log;
}

export interface HostRecoveryRuntimePorts {
  replay: ReplayContextRecoveryPorts['sendToAgentAcceptedUnlocked'];
  assertCurrent(): void;
  drainHistories(): Promise<void>;
  behindDurableWrites(sessionId: string, label: string, write: () => Promise<void>): Promise<void>;
  resetWireNotes(sessionId: string): void;
  readAutoReviewHistory: ReplayContextRecoveryPorts['readAutoReviewHistory'];
  coordinator: NonNullable<ReturnType<RecoveryCallbackPorts['getCoordinator']>>;
  noteRebuilt(sessionId: string): void;
}

export function createHostContextRecoveryRollover(host: HostRecoveryPorts, runtime: HostRecoveryRuntimePorts) {
  const readSession = (sessionId: string) => readContextRecoverySessionWithPorts({
    getDbClient, sessions, botSessionLinks, botProfiles, eq: (left, right) => eq(left, right),
  }, sessionId);
  const callbacks: RecoveryCallbackPorts = explicitPorts<RecoveryCallbackPorts>({
    getCoordinator: () => runtime.coordinator,
    resetWireNotes: id => runtime.resetWireNotes(id),
    persistSkippedOversizedInput: (sessionId, clientId) => {
      const owner = getCurrentDbClientSnapshot();
      if (!owner) return;
      void runtime.behindDurableWrites(sessionId, 'oversized-input-skipped', async () => {
        runtime.assertCurrent();
        if (getCurrentDbClientSnapshot() !== owner) return;
        const row = await markOversizedInputSkippedRow(owner.client, sessionId, clientId);
        if (row && getCurrentDbClientSnapshot() === owner) {
          const event = {
            type: 'message_created', sessionId, messageId: row.id, message: messageToCamel(row),
            [MESSAGE_METADATA_REFRESH]: true,
          };
          host.publish(event);
        }
      }).catch(() => host.log.warn('Could not save the skipped input notice', { sessionId }));
    },
  });
  return createContextOverflowRollover(explicitPorts<Parameters<typeof createContextOverflowRollover>[0]>({
    hasExternalRecoveryOwner: () => false,
    listCompanionSessionIds: (sessionId) => listBotRecallSessionIds(sessionId, COMPANION_SESSION_IDS_LIMIT),
    sendToSessionHint: undefined,
    needsNativeSessionHandoff: undefined,
    needsSharedAccountIndexRebuild: (id, row) => sharedNativeSessionNeedsAccountIndexScrub(id, row, isSessionSharedTaskActive(id)),
    getRuntimeSession: sessionId => host.getMaker().getSession(sessionId),
    rehydrateColdPiRuntimeForWindowVerification: host.rehydrateColdPiRuntimeForWindowVerification,
    getSessionRow: readSession,
    classifyCodexHistory: (threadId: string) => classifyCodexHistoryWithPorts({
      captureDataOwnerBroadcastScope, getCurrentDbClientSnapshot, isDataOwnerBroadcastScopeCurrent,
      ...host.codexHistory,
    }, threadId),
    getAutoCompactThresholdPct: () => DEFAULT_MODEL_COMPACTION_PCT,
    resolveVerifiedWindow: host.resolveVerifiedWindow,
    resolveHandoffWindow: host.resolveHandoffWindow,
    listMessages: sessionId => listMessagesForAgentHandoff(sessionId, 400) as ReturnType<ContextOverflowRolloverDeps['listMessages']>,
    listReplayMessages: sessionId => listMessagesForAgentHandoff(sessionId, null, undefined, 'replay'),
    findLatestUser: sessionId => findLatestUserMessageForRebuild(sessionId) as ReturnType<NonNullable<ContextOverflowRolloverDeps['findLatestUser']>>,
    findLatestRebuildMeta: findLatestContextRebuildMeta,
    getLiveSession: sessionId => host.getMaker().getSession(sessionId),
    closeSession: sessionId => {
      runtime.assertCurrent();
      return host.getMaker().closeSession(sessionId, 'runtime-refresh');
    },
    drainPersistQueue: () => runtime.drainHistories(),
    commitRebuild: (sessionId, handoff, meta, signal) => commitContextRecoveryWithPorts({
      captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent,
      getCurrentDbClientSnapshot: () => {
        runtime.assertCurrent();
        return getCurrentDbClientSnapshot();
      },
      sessions, eq: (left, right) => eq(left, right),
      commitContextRebuild: (id, text, rebuildMeta) => commitContextRebuildWithPorts({
        now: () => Date.now(), createId: () => createId(), tx: (name, args) => getDbClient().tx(name, args),
      }, id, text, rebuildMeta),
      broadcastSessionPatched: (id, patch) => host.publish({ type: 'session_changed', sessionId: id, patch }),
      createDbMessage: host.persistMessage,
      createId: () => createId(),
      log: host.log,
    }, sessionId, handoff, meta, signal),
    clearNativeSession: (sessionId, expectedClearedAt, expectedSdkSessionId, signal) => clearNativeSessionRecoveryWithPorts({
      captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent,
      getCurrentDbClientSnapshot: () => {
        runtime.assertCurrent();
        return getCurrentDbClientSnapshot();
      },
      clearUnusedNativeSessionInDb: async (id, clearedAt, sdkId) => {
        const updatedAt = Date.now();
        const rows = await getDbClient().drizzle
          .update(sessions)
          .set({ sdkSessionId: null, contextTokens: 0, updatedAt })
          .where(and(
            eq(sessions.id, id),
            clearedAt === null ? isNull(sessions.clearedAt) : eq(sessions.clearedAt, clearedAt),
            eq(sessions.sdkSessionId, sdkId),
            ne(sessions.status, 'deleted'),
          ))
          .returning({ id: sessions.id })
          .all();
        if (rows.length !== 1) {
          throw Object.assign(new Error('Session missing or clear-boundary changed: ' + id), {
            code: 'PRECONDITION_FAILED',
          });
        }
        return { updatedAt };
      },
      broadcastSessionPatched: (id, patch) => host.publish({ type: 'session_changed', sessionId: id, patch }),
    }, sessionId, expectedClearedAt, expectedSdkSessionId, signal),
    setPendingHandoff: (sessionId, handoff, expectedGeneration) => {
      runtime.assertCurrent();
      return host.pendingHandoff.set(sessionId, handoff, expectedGeneration);
    },
    readPendingHandoffGeneration: sessionId => host.pendingHandoff.readGeneration(sessionId),
    hasPendingUnconsumedHandoff: async sessionId => Boolean(await findPendingAgentHandoff(sessionId)),
    onRebuilt: sessionId => {
      contextRecoveryRebuilt(callbacks, sessionId);
      runtime.noteRebuilt(sessionId);
    },
    getRecoveryAbortSignal: (sessionId, claim) => contextRecoveryAbortSignal(callbacks, sessionId, claim),
    readPiNativeCompatOverride: host.piCompat?.read,
    recordPiNativeCompatOverride: host.piCompat?.record,
    replayUserMessage: (sessionId, content, agentFacingWireContent, recovery) => replayContextRecoveryWithPorts({
      getDbClient, sessions, eq: (left, right) => eq(left, right),
      buildCreateOptsWithStderr: host.buildCreateOptsWithStderr,
      dbToMakerAgentKind,
      readSessionExtraDirsFromDb: host.readSessionExtraDirsFromDb,
      directoryGrantsForRuntime,
      log: host.log,
      readSessionWritableDirsFromDb: host.readSessionWritableDirsFromDb,
      restoreAutoReviewUserIntent,
      readAutoReviewHistory: runtime.readAutoReviewHistory,
      readContextRecoverySession: readSession,
      canContinueContextRecovery,
      isHeadlessGhostSetupTurn: () => false,
      bindingStore: { findByTarget: () => null },
      sendToAgentAcceptedUnlocked: runtime.replay,
      persistedUserContentToWireMessage,
      PI_CACHE_RECOVERY_EXPECTATION,
      INHERITED_CAPABILITY_SELECTION,
      AUTO_REVIEW_SOURCE_CONTENT,
      readAutoReviewUserText,
      AUTO_REVIEW_USER_INTENT,
      withCindyMakeProjectUse: async (_userData, _workingDir, run) => run(),
      app: { getPath: () => '' },
    }, sessionId, content, agentFacingWireContent, recovery),
    withSessionLock: withSendToSessionLock,
    withCloseSuppressed: withRehydrateCloseSuppressed,
    log: host.log,
  }));
}
