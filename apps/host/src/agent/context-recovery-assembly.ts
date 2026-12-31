import { eq } from 'drizzle-orm';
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
import { clearUnusedNativeSessionInDrizzle, commitContextRebuildWithPorts } from '../../../desktop/src/main/localDb/contextRebuildPersistence.ts';
import { findLatestContextRebuildMeta, findLatestUserMessageForRebuild } from '../../../desktop/src/main/localDb/contextRebuildQueries.ts';
import { COMPANION_SESSION_IDS_LIMIT } from '../../../desktop/src/main/maker-ipc/agentHandoff.ts';
import { listBotRecallSessionIds } from '../../../desktop/src/main/localDb/botHistoryScope.ts';
import { listMessagesForAgentHandoff, readAgentHandoffHistoryPage } from '../../../desktop/src/main/localDb/agentHandoffHistory.ts';
import { findPendingAgentHandoff } from '../../../desktop/src/main/localDb/agentHandoffPendingQueries.ts';
import { dbToMakerAgentKind, dbToMakerEngineKind } from '../../../desktop/src/shared/agentKindConversion.ts';
import { DEFAULT_MODEL_COMPACTION_PCT } from '../../../desktop/src/shared/modelContextLimit.ts';
import { MESSAGE_METADATA_REFRESH } from '../events.mjs';
import { applySessionRuntimeOverrideForStart } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts';
import { createHostAccountSwitch } from './accountSwitchCore.js';
import { activeHostSubscriptionAccounts } from './subscriptionAccountsCore.js';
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
  persistRoute?(sessionId: string, providerId: string): Promise<unknown>;
  log: Log;
}

export interface HostRecoveryRuntimePorts {
  replay: ReplayContextRecoveryPorts['sendToAgentAcceptedUnlocked'];
  assertCurrent(): void;
  drainHistories(): Promise<void>;
  behindDurableWrites(sessionId: string, label: string, write: () => Promise<void>): Promise<void>;
  resetWireNotes: RecoveryCallbackPorts['resetWireNotes'];
  readAutoReviewHistory: ReplayContextRecoveryPorts['readAutoReviewHistory'];
  coordinator: NonNullable<ReturnType<RecoveryCallbackPorts['getCoordinator']>>;
  noteRebuilt(sessionId: string): void;
  cancelUsageLimitWait?(sessionId: string): void;
}

type Rollover = ReturnType<typeof createContextOverflowRollover>;
type Retry = Parameters<Rollover['prepareNativeSessionRecovery']>[4];

export function createHostContextRecoveryRollover(host: HostRecoveryPorts, runtime: HostRecoveryRuntimePorts) {
  const readSession = (sessionId: string) => readContextRecoverySessionWithPorts({
    getDbClient, sessions, botSessionLinks, botProfiles, eq: (left, right) => eq(left, right),
  }, sessionId);
  const callbacks: RecoveryCallbackPorts = explicitPorts<RecoveryCallbackPorts>({
    getCoordinator: () => runtime.coordinator,
    resetWireNotes: (id, deviceNote) => runtime.resetWireNotes(id, deviceNote),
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
  const rollover = createContextOverflowRollover(explicitPorts<Parameters<typeof createContextOverflowRollover>[0]>({
    hasExternalRecoveryOwner: () => false,
    listCompanionSessionIds: (sessionId) => listBotRecallSessionIds(sessionId, COMPANION_SESSION_IDS_LIMIT),
    sendToSessionHint: undefined,
    needsNativeSessionHandoff: async (sessionId, row) => {
      const target = { ...row, id: sessionId, agentKind: dbToMakerEngineKind(row.agentKind), model: row.model ?? undefined };
      applySessionRuntimeOverrideForStart(target, false);
      return await activeHostSubscriptionAccounts()?.needsNewSession(sessionId, target) ?? false;
    },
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
    listReplayMessages: sessionId => readAgentHandoffHistoryPage(sessionId, { limit: null, role: 'replay' }),
    findLatestUser: sessionId => findLatestUserMessageForRebuild(sessionId) as ReturnType<NonNullable<ContextOverflowRolloverDeps['findLatestUser']>>,
    findLatestRebuildMeta: findLatestContextRebuildMeta,
    getLiveSession: sessionId => host.getMaker().getSession(sessionId),
    closeSession: sessionId => {
      runtime.assertCurrent();
      return host.getMaker().closeSession(sessionId, 'runtime-refresh');
    },
    drainPersistQueue: () => runtime.drainHistories(),
    commitRebuild: (sessionId, handoff, meta, signal, assertBeforeCommit) => commitContextRecoveryWithPorts({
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
    }, sessionId, handoff, meta, signal, assertBeforeCommit),
    clearNativeSession: (sessionId, expectedClearedAt, expectedSdkSessionId, signal, assertBeforeCommit) => clearNativeSessionRecoveryWithPorts({
      captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent,
      getCurrentDbClientSnapshot: () => {
        runtime.assertCurrent();
        return getCurrentDbClientSnapshot();
      },
      clearUnusedNativeSessionInDb: (id, clearedAt, sdkId) =>
        clearUnusedNativeSessionInDrizzle(getDbClient().drizzle, id, clearedAt, sdkId),
      broadcastSessionPatched: (id, patch) => host.publish({ type: 'session_changed', sessionId: id, patch }),
    }, sessionId, expectedClearedAt, expectedSdkSessionId, signal, assertBeforeCommit),
    setPendingHandoff: (...args) => {
      runtime.assertCurrent();
      return host.pendingHandoff.set(...args);
    },
    readPendingHandoffGeneration: sessionId => host.pendingHandoff.readGeneration(sessionId),
    hasPendingUnconsumedHandoff: async sessionId => Boolean(await findPendingAgentHandoff(sessionId)),
    onRebuilt: (sessionId, source) => {
      contextRecoveryRebuilt(callbacks, sessionId, source);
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
  const accounts = createHostAccountSwitch<NonNullable<Retry>>({
    getLiveSession: sessionId => host.getMaker().getSession(sessionId),
    resolveCodexHistoryHome: async threadId => (await host.codexHistory.readCodexThreadStorageReadOnly(threadId))?.historyHome,
    rebuild: async (sessionId, assertCurrent, retry) => {
      await rollover.prepareNativeSessionRecovery(sessionId, 'retain-route', () => {
        runtime.assertCurrent();
        assertCurrent();
      }, runtime.coordinator.getInputAbortSignal?.(sessionId), retry);
    },
    persistRoute: host.persistRoute,
    cancelUsageLimitWait: sessionId => runtime.cancelUsageLimitWait?.(sessionId),
    log: host.log,
  });
  return {
    ...rollover,
    async prepareUnhealthySession(...[sessionId, freshInputClientId, userInitiated, onCommitted, acpMedia, guards, retry]:
      [...Parameters<Rollover['prepareUnhealthySession']>, retry?: Retry]): Promise<boolean> {
      if (!onCommitted && await accounts.prepare(sessionId, retry)) return true;
      return rollover.prepareUnhealthySession(sessionId, freshInputClientId, userInitiated, onCommitted, acpMedia, guards);
    },
  };
}
