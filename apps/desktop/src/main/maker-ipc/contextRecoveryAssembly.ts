import { verifiedOwnerRequestText } from '@cindy/maker-shared/auto-review-intent';
import { ACCEPTED_ATTACHMENT_REPLAY } from './attachmentReplay.js';
import { handoffPreviewText } from './agentHandoff.js';
import type { ClaimedOversizedInput, ContextOverflowRolloverDeps } from './contextOverflowRollover.js';
import type { MakerSessionCreateOpts as CreateOpts } from './sessionRequest.js';
import type { AgentMeta } from '../../renderer/lib/ccAgent.types';

export interface ReadContextRecoveryPorts {
  getDbClient: typeof import('../localDb/client/current.js').getDbClient;
  sessions: typeof import('../localDb/schema.js').sessions;
  botSessionLinks: typeof import('../localDb/schema.js').botSessionLinks;
  botProfiles: typeof import('../localDb/schema.js').botProfiles;
  eq(left: import('drizzle-orm').SQLWrapper, right: unknown): import('drizzle-orm').SQL;
}

export async function readContextRecoverySessionWithPorts(ports: ReadContextRecoveryPorts, sessionId: string) {
    const [row] = await ports.getDbClient()
      .drizzle.select({
        status: ports.sessions.status,
        source: ports.sessions.source,
        botRole: ports.botSessionLinks.role,
        botLinkArchivedAt: ports.botSessionLinks.archivedAt,
        botStatus: ports.botProfiles.status,
        botHiddenAt: ports.botProfiles.hiddenAt,
        agentKind: ports.sessions.agentKind,
        remoteHostId: ports.sessions.remoteHostId,
        agentDeviceId: ports.sessions.agentDeviceId,
        clearedAt: ports.sessions.clearedAt,
        sdkSessionId: ports.sessions.sdkSessionId,
        contextTokens: ports.sessions.contextTokens,
        contextWindow: ports.sessions.contextWindow,
        model: ports.sessions.model,
        providerId: ports.sessions.providerId,
        workingDir: ports.sessions.workingDir,
      })
      .from(ports.sessions)
      .leftJoin(ports.botSessionLinks, ports.eq(ports.botSessionLinks.sessionId, ports.sessions.id))
      .leftJoin(ports.botProfiles, ports.eq(ports.botProfiles.id, ports.botSessionLinks.botId))
      .where(ports.eq(ports.sessions.id, sessionId))
      .limit(1);
    if (!row) return null;
    return {
      ...row,
      botRole: row.botStatus === 'active' && !row.botHiddenAt && row.botLinkArchivedAt === null
        ? row.botRole : null,
    };
}

export interface ClassifyCodexHistoryPorts {
  captureDataOwnerBroadcastScope: typeof import('../device-link/broadcast-tap.js').captureDataOwnerBroadcastScope;
  getCurrentDbClientSnapshot: typeof import('../localDb/client/current.js').getCurrentDbClientSnapshot;
  readCodexThreadStorageReadOnly: typeof import('../maker-host/codex-thread-storage.js').readCodexThreadStorageReadOnly;
  classifyCodexHistoryOversized: typeof import('../maker-host/codex-local-sessions.js').classifyCodexHistoryOversized;
  isDataOwnerBroadcastScopeCurrent: typeof import('../device-link/broadcast-tap.js').isDataOwnerBroadcastScopeCurrent;
}

export async function classifyCodexHistoryWithPorts(ports: ClassifyCodexHistoryPorts, threadId: string) {
      const ownerScope = ports.captureDataOwnerBroadcastScope();
      const dbSnapshot = ports.getCurrentDbClientSnapshot();
      const storage = await ports.readCodexThreadStorageReadOnly(threadId).catch(() => null);
      const result = storage === null ? 'unknown' : await ports.classifyCodexHistoryOversized(threadId, storage);
      if (
        !dbSnapshot || !ports.isDataOwnerBroadcastScopeCurrent(ownerScope) ||
        ports.getCurrentDbClientSnapshot()?.clientEpoch !== dbSnapshot.clientEpoch
      ) {
        throw new Error('Codex history owner changed during inspection');
      }
      return result;
}

export interface CommitContextRecoveryPorts {
  captureDataOwnerBroadcastScope: typeof import('../device-link/broadcast-tap.js').captureDataOwnerBroadcastScope;
  getCurrentDbClientSnapshot: typeof import('../localDb/client/current.js').getCurrentDbClientSnapshot;
  sessions: typeof import('../localDb/schema.js').sessions;
  eq(left: import('drizzle-orm').SQLWrapper, right: unknown): import('drizzle-orm').SQL;
  isDataOwnerBroadcastScopeCurrent: typeof import('../device-link/broadcast-tap.js').isDataOwnerBroadcastScopeCurrent;
  commitContextRebuild: typeof import('../localDb/ipc/messages.js').commitContextRebuild;
  broadcastSessionPatched: typeof import('../localDb/ipc/sessions.js').broadcastSessionPatched;
  createDbMessage: typeof import('../localDb/ipc/messages.js').createMessage;
  createId: typeof import('@paralleldrive/cuid2').createId;
  log: Pick<ReturnType<typeof import('../logger.js').createLogger>, 'info' | 'warn'>;
}

export async function commitContextRecoveryWithPorts(ports: CommitContextRecoveryPorts, ...args: Parameters<ContextOverflowRolloverDeps['commitRebuild']>) {
  const [sessionId, handoff, meta, signal] = args;
      const ownerScope = ports.captureDataOwnerBroadcastScope();
      const dbSnapshot = ports.getCurrentDbClientSnapshot();
      if (!dbSnapshot) throw new Error('context rebuild requires an active Profile database');
      const [sessionKindRow] = await dbSnapshot.client.drizzle
        .select({
          agentKind: ports.sessions.agentKind,
          contextWindow: ports.sessions.contextWindow,
        })
        .from(ports.sessions)
        .where(ports.eq(ports.sessions.id, sessionId))
        .limit(1);
      if (
        !ports.isDataOwnerBroadcastScopeCurrent(ownerScope) ||
        ports.getCurrentDbClientSnapshot()?.clientEpoch !== dbSnapshot.clientEpoch
      ) {
        throw new Error('context rebuild owner changed before commit');
      }
      signal?.throwIfAborted();
      const { updatedAt } = await ports.commitContextRebuild(sessionId, handoff, meta);
      if (
        !ports.isDataOwnerBroadcastScopeCurrent(ownerScope) ||
        ports.getCurrentDbClientSnapshot()?.clientEpoch !== dbSnapshot.clientEpoch
      ) {
        throw new Error('context rebuild owner changed after commit');
      }
      const projectionContextWindow =
        typeof sessionKindRow?.contextWindow === 'number' &&
        Number.isFinite(sessionKindRow.contextWindow) &&
        sessionKindRow.contextWindow > 0
          ? sessionKindRow.contextWindow
          : undefined;
      const cardAgentKind =
        sessionKindRow?.agentKind === 'codex'
          ? 'codex'
          : sessionKindRow?.agentKind === 'pi'
            ? 'pi'
            : sessionKindRow?.agentKind === 'acp'
              ? 'acp'
              : 'cc';
      ports.broadcastSessionPatched(
        sessionId,
        {
          sdkSessionId: null,
          contextTokens: 0,
          ...(meta.replacementRoute ? {
            model: meta.replacementRoute.model,
            providerId: meta.replacementRoute.providerId,
            effort: meta.replacementRoute.effort,
            fastMode: meta.replacementRoute.fastMode,
          } : {}),
          ...(projectionContextWindow === undefined
            ? {}
            : { contextWindow: projectionContextWindow }),
          updatedAt: new Date(updatedAt).toISOString(),
        },
        ownerScope,
      );
      try {
        await ports.createDbMessage(
          sessionId,
          {
            clientId: `context-rebuild-card:${ports.createId()}`,
            role: 'assistant',
            content: '',
            agentKind: cardAgentKind,
            agentMeta: { contextRebuild: {
              reason: meta.reason,
              handoff: handoffPreviewText(handoff),
              handoffCoverage: meta.handoffCoverage,
            } } as AgentMeta,
          },
          {
            broadcastOwnerScope: ownerScope,
            shouldBroadcast: () =>
              ports.isDataOwnerBroadcastScopeCurrent(ownerScope) &&
              ports.getCurrentDbClientSnapshot()?.clientEpoch === dbSnapshot.clientEpoch,
          },
        );
      } catch (error) {
        ports.log.warn('context rebuild card creation failed after commit', {
          sessionId,
          reason: meta.reason,
          error: error instanceof Error ? error.message : String(error),
        });
      }
}

export interface ClearNativeSessionRecoveryPorts {
  captureDataOwnerBroadcastScope: typeof import('../device-link/broadcast-tap.js').captureDataOwnerBroadcastScope;
  getCurrentDbClientSnapshot: typeof import('../localDb/client/current.js').getCurrentDbClientSnapshot;
  isDataOwnerBroadcastScopeCurrent: typeof import('../device-link/broadcast-tap.js').isDataOwnerBroadcastScopeCurrent;
  clearUnusedNativeSessionInDb: (
    sessionId: string,
    expectedClearedAt: number | null,
    expectedSdkSessionId: string,
  ) => Promise<{ updatedAt: number }>;
  broadcastSessionPatched: typeof import('../localDb/ipc/sessions.js').broadcastSessionPatched;
}

export async function clearNativeSessionRecoveryWithPorts(
  ports: ClearNativeSessionRecoveryPorts,
  sessionId: string,
  expectedClearedAt: number | null,
  expectedSdkSessionId: string,
  signal?: AbortSignal,
): Promise<void> {
  const ownerScope = ports.captureDataOwnerBroadcastScope();
  const dbSnapshot = ports.getCurrentDbClientSnapshot();
  if (!dbSnapshot) throw new Error('context rebuild requires an active Profile database');
  signal?.throwIfAborted();
  const { updatedAt } = await ports.clearUnusedNativeSessionInDb(
    sessionId,
    expectedClearedAt,
    expectedSdkSessionId,
  );
  if (
    !ports.isDataOwnerBroadcastScopeCurrent(ownerScope) ||
    ports.getCurrentDbClientSnapshot()?.clientEpoch !== dbSnapshot.clientEpoch
  ) {
    throw new Error('context rebuild owner changed after commit');
  }
  signal?.throwIfAborted();
  ports.broadcastSessionPatched(
    sessionId,
    {
      sdkSessionId: null,
      contextTokens: 0,
      updatedAt: new Date(updatedAt).toISOString(),
    },
    ownerScope,
  );
}

export interface ReplayContextRecoveryPorts {
  getDbClient: typeof import('../localDb/client/current.js').getDbClient;
  sessions: typeof import('../localDb/schema.js').sessions;
  eq(left: import('drizzle-orm').SQLWrapper, right: unknown): import('drizzle-orm').SQL;
  buildCreateOptsWithStderr: ReturnType<typeof import('./sessionRequest.js').createSessionStderrOptions>;
  dbToMakerAgentKind: typeof import('../../shared/agentKindConversion.js').dbToMakerAgentKind;
  readSessionExtraDirsFromDb: typeof import('../maker-host/session-storage.js').readSessionExtraDirsFromDb;
  directoryGrantsForRuntime: typeof import('./extraDirsValidator.js').directoryGrantsForRuntime;
  log: Pick<ReturnType<typeof import('../logger.js').createLogger>, 'info' | 'warn'>;
  readSessionWritableDirsFromDb: typeof import('../maker-host/session-storage.js').readSessionWritableDirsFromDb;
  restoreAutoReviewUserIntent: typeof import('./autoReviewUserIntent.js').restoreAutoReviewUserIntent;
  readAutoReviewHistory: (sessionId: string) => Promise<import('./autoReviewUserIntent.js').AutoReviewHistory>;
  readContextRecoverySession: (sessionId: string) => ReturnType<typeof readContextRecoverySessionWithPorts>;
  canContinueContextRecovery: typeof import('./contextOverflowRollover.js').canContinueContextRecovery;
  isHeadlessGhostSetupTurn: (sessionId: string) => boolean;
  bindingStore: { findByTarget(sessionId: string): unknown };
  sendToAgentAcceptedUnlocked: ReturnType<typeof import('./makerSendTransaction.js').createMakerSendTransaction>['sendToAgentAccepted'];
  persistedUserContentToWireMessage: typeof import('./contextOverflowRollover.js').persistedUserContentToWireMessage;
  PI_CACHE_RECOVERY_EXPECTATION: typeof import('@cindy/maker-core').PI_CACHE_RECOVERY_EXPECTATION;
  INHERITED_CAPABILITY_SELECTION: typeof import('@cindy/maker-core').INHERITED_CAPABILITY_SELECTION;
  AUTO_REVIEW_SOURCE_CONTENT: typeof import('@cindy/maker-core').AUTO_REVIEW_SOURCE_CONTENT;
  readAutoReviewUserText: typeof import('./autoReviewUserIntent.js').readAutoReviewUserText;
  AUTO_REVIEW_USER_INTENT: typeof import('@cindy/maker-core').AUTO_REVIEW_USER_INTENT;
  withCindyMakeProjectUse: typeof import('../cindy-make/projectAccess.js').withCindyMakeProjectUse;
  app: { getPath(name: 'userData'): string };
}

export async function replayContextRecoveryWithPorts(ports: ReplayContextRecoveryPorts, ...args: Parameters<ContextOverflowRolloverDeps['replayUserMessage']>) {
  const [sessionId, content, agentFacingWireContent, recovery] = args;
      const [row] = await ports.getDbClient()
        .drizzle.select()
        .from(ports.sessions)
        .where(ports.eq(ports.sessions.id, sessionId))
        .limit(1);
      if (!row?.workingDir) return { accepted: false };
      if (recovery?.signal?.aborted) return { accepted: false };
      const pluginEngine = row.agentKind === 'acp';
      const createOpts = ports.buildCreateOptsWithStderr({
        id: sessionId,
        agentKind: pluginEngine ? 'acp' : ports.dbToMakerAgentKind(row.agentKind),
        workingDir: row.workingDir,
        model: row.model ?? undefined,
        providerId: row.providerId,
        effort: (row.effort ?? undefined) as CreateOpts['effort'],
        fastMode: pluginEngine ? false : (row.fastMode ?? false),
        permissionMode: (row.permissionMode ?? 'ask') as CreateOpts['permissionMode'],
        planMode: !!row.planModeEnabled,
        title: row.title ?? undefined,
        remoteHostId: row.remoteHostId ?? undefined,
      });
      if (createOpts.extraDirs === undefined) {
        try {
          const extraDirs = await ports.readSessionExtraDirsFromDb(sessionId);
          if (extraDirs.length > 0) Object.assign(createOpts, ports.directoryGrantsForRuntime(extraDirs));
        } catch (err) {
          ports.log.warn('overflow replay: read extra_dirs from DB failed (non-fatal)', {
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (createOpts.writableDirs === undefined) {
        const writableDirs = await ports.readSessionWritableDirsFromDb(sessionId).catch(() => []);
        if (writableDirs.length > 0) createOpts.writableDirs = writableDirs;
      }
      const resolvePreservedAutoReview = async (): Promise<Record<symbol, unknown> | undefined> => {
        if (!recovery) return undefined;
        if (recovery.continueFromHistory) {
          const hasExplicitReceipt =
            Object.hasOwn(recovery, 'sourceAutoReviewUserText') &&
            recovery.sourceAutoReviewUserText !== undefined;
          if (hasExplicitReceipt && typeof recovery.sourceAutoReviewUserText === 'string') {
            const authoredText = recovery.sourceAutoReviewUserText;
            const intent =
              authoredText.trim().length === 0
                ? ''
                : ports.restoreAutoReviewUserIntent(await ports.readAutoReviewHistory(sessionId), {
                    clientId: recovery.sourceUserClientId,
                    content: recovery.sourceUserContent,
                    authoredText,
                  });
            return {
              [ports.AUTO_REVIEW_SOURCE_CONTENT]: authoredText,
              [ports.AUTO_REVIEW_USER_INTENT]: intent,
            };
          }
          const intent = ports.restoreAutoReviewUserIntent(await ports.readAutoReviewHistory(sessionId), {
            clientId: recovery.sourceUserClientId,
            content: recovery.sourceUserContent,
          });
          return {
            [ports.AUTO_REVIEW_SOURCE_CONTENT]: ports.readAutoReviewUserText(recovery.sourceUserContent) ?? '',
            [ports.AUTO_REVIEW_USER_INTENT]: intent,
          };
        }
        if (!Object.hasOwn(recovery, 'sourceAutoReviewUserText')) return undefined;
        const receipt = recovery.sourceAutoReviewUserText;
        const meta = recovery.sourceUserAgentMeta;
        if (typeof receipt === 'string') {
          const intent =
            receipt.trim().length === 0
              ? ''
              : ports.restoreAutoReviewUserIntent(await ports.readAutoReviewHistory(sessionId), {
                  clientId: recovery.sourceUserClientId ?? '',
                  content: recovery.sourceUserContent,
                  authoredText: receipt,
                });
          return {
            [ports.AUTO_REVIEW_SOURCE_CONTENT]: receipt,
            [ports.AUTO_REVIEW_USER_INTENT]: intent,
          };
        }
        if (receipt && typeof receipt === 'object' && !Array.isArray(receipt)) {
          const kind = (receipt as { kind?: unknown }).kind;
          const verified =
            !meta?.sourcePlugin && !meta?.sharedTaskAuthor
              ? verifiedOwnerRequestText(receipt)
              : undefined;
          if (kind === 'delegated-continuation') {
            return {
              [ports.AUTO_REVIEW_SOURCE_CONTENT]: '',
              [ports.AUTO_REVIEW_USER_INTENT]:
                verified ?? ports.restoreAutoReviewUserIntent(await ports.readAutoReviewHistory(sessionId)),
            };
          }
          if (kind === 'agent-request') {
            return {
              [ports.AUTO_REVIEW_SOURCE_CONTENT]: '',
              [ports.AUTO_REVIEW_USER_INTENT]: verified ?? '',
            };
          }
        }
        return {
          [ports.AUTO_REVIEW_SOURCE_CONTENT]: '',
          [ports.AUTO_REVIEW_USER_INTENT]: '',
        };
      };
      const preservedAutoReview = await resolvePreservedAutoReview();
      if (recovery?.continueFromHistory) {
        const current = await ports.readContextRecoverySession(sessionId);
        if (!current || !ports.canContinueContextRecovery(current) || current.status !== 'active'
          || ports.isHeadlessGhostSetupTurn(sessionId) || ports.bindingStore.findByTarget(sessionId)) {
          return { accepted: false };
        }
      }
      const sendReplay = () => ports.sendToAgentAcceptedUnlocked(
        sessionId,
        ports.persistedUserContentToWireMessage(agentFacingWireContent ?? content),
        createOpts,
        {
          signal: recovery?.signal,
          [ACCEPTED_ATTACHMENT_REPLAY]: true,
          ...(recovery?.continueFromHistory && {
            [ports.PI_CACHE_RECOVERY_EXPECTATION]: recovery.piCacheCompatibility,
            ...(recovery.piCacheCompatibility ? { retryUserClientId: recovery.sourceUserClientId } : {}),
            [ports.INHERITED_CAPABILITY_SELECTION]: recovery.sourceCapabilitySelectionText,
          }),
          ...(preservedAutoReview ?? {}),
        },
      );
      const result = row.remoteHostId ? await sendReplay()
        : await ports.withCindyMakeProjectUse(ports.app.getPath('userData'), row.workingDir, sendReplay);
      return { accepted: result.accepted === true };
}

export interface RecoveryCallbackPorts {
  getCoordinator(): {
    clearError(sessionId: string): void;
    hasPendingQueuedWork(sessionId: string): boolean;
    hasInFlightPreSendAutoResume?(sessionId: string): boolean;
    getInputAbortSignal(sessionId: string): AbortSignal;
    skippedOversizedInputClientId?(sessionId: string, claim: ClaimedOversizedInput): string | undefined;
  } | null;
  resetWireNotes(sessionId: string): void;
  persistSkippedOversizedInput?(sessionId: string, clientId: string): void;
}

export function contextRecoveryRebuilt(
  ports: RecoveryCallbackPorts, sessionId: string,
): void {
  const coordinator = ports.getCoordinator();
  if (!coordinator?.hasInFlightPreSendAutoResume?.(sessionId)) {
    coordinator?.clearError(sessionId);
  }
  ports.resetWireNotes(sessionId);
}

export function contextRecoveryAbortSignal(
  ports: RecoveryCallbackPorts, sessionId: string, skippedInput?: ClaimedOversizedInput,
): AbortSignal {
  const coordinator = ports.getCoordinator()!;
  if (coordinator.hasPendingQueuedWork(sessionId)) {
    const skippedClientId = skippedInput
      ? coordinator.skippedOversizedInputClientId?.(sessionId, skippedInput) : undefined;
    coordinator.clearError(sessionId);
    if (skippedClientId) ports.persistSkippedOversizedInput?.(sessionId, skippedClientId);
    return AbortSignal.abort();
  }
  return coordinator.getInputAbortSignal(sessionId);
}
