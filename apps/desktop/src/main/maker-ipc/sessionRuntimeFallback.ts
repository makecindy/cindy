import { and, eq } from 'drizzle-orm';
import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import { effectiveSourceIdForModel } from '@cindy/model-providers';
import { makerToDbEngineKind } from '../../shared/agentKindConversion.js';
import { modelGroupCandidateKey } from '../../shared/modelGroups.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import type { getDesktopProviderService as getProviderServiceType } from '../maker-host/createDesktopProviderService.js';
import {
  isConnectionUnreachableError,
  isRemoteLocationUnavailableError,
  modelGroupFailureScope,
  modelGroupCooldownTrigger,
  modelGroupSwitchCause,
  recoveryCandidateFailure,
  type ModelGroupRecovery,
  type RuntimeFallbackResult,
} from './botCandidateRecovery.js';

export type { ModelGroupRecovery } from './botCandidateRecovery.js';
import { hasExplicitSessionTaskModel } from './botDelegationHistory.js';
import { isContextUsageUnknownError } from './contextUsageUnknownError.js';
import { isRemoteModelSwitchRouteChangeError } from './runtimeSetModel.js';
import type { ModelGroupRecoveryRequest } from '../model-groups/switchOffer.js';
import type { MakerSessionAgentSwitchHandlerDeps } from './sessionAgentSwitchHandler.js';
import { withSendToSessionLock } from './sendToSessionLock.js';
import {
  acceptSessionRuntimeMutation,
  cancelPendingSessionRuntimeMutation,
  captureSessionRuntimeControlOwnerEpoch,
  getSessionRuntimeControlSnapshot,
  pickSessionRuntimeFallback,
  recordFailedSessionRuntimeFallbackCandidate,
  sessionRuntimeFallbackFailures,
  sessionRuntimeInheritedRouteExclusions,
  sessionRuntimeControlOwnerEpochMatches,
  type FallbackRouteProfile,
  type SessionRuntimeProfile,
  type SessionRuntimeRouteChangeAttribution,
} from './sessionRuntimeControl.js';

type FallbackPick = Parameters<typeof pickSessionRuntimeFallback>[0];
export type { FallbackRouteProfile } from './sessionRuntimeControl.js';

export type FallbackRuntimeSelection = (
  sessionId: string,
  model: string,
  providerId: string | null | undefined,
  selection: { effort: SessionRuntimeProfile['effort']; fastMode: boolean | 'ultrafast' },
  options: {
    source: 'fallback';
    sessionLockHeld: true;
    expectedGeneration: number;
    previousProfile: FallbackRouteProfile;
    effortExplicit: boolean;
    fastExplicit: boolean;
    persistRoute?: boolean;
    assertSelectionCurrent?: () => void;
    switchOfferAdmission?: SwitchOfferAdmission;
    routeChangeAttribution?: SessionRuntimeRouteChangeAttribution;
  },
) => Promise<{
  deferred: boolean;
  superseded: boolean;
  generation?: number;
  persistedRoute?: true;
  effectiveModelId?: string;
  effectiveProviderId?: string | null;
  contextWindowConfirmationRequired?: number;
  contextTokensForConfirmation?: number;
}>;

export interface SwitchOfferAdmission {
  assertCurrent(): void;
  assertDeliveryCurrent?(): void;
  publishProjection(sessionId: string, baseline?: SessionRuntimeProfile): Promise<void>;
}

type PerformSessionAgentSwitch = typeof import('./sessionAgentSwitchHandler.js').performSessionAgentSwitch;

async function sessionAllowsFallbackHandoff(
  sessionId: string,
  runtimeSession: { remoteHostId?: string | null } | null,
): Promise<boolean> {
  if (runtimeSession) return !runtimeSession.remoteHostId;
  const [row] = await getDbClient()
    .drizzle.select({ remoteHostId: sessions.remoteHostId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row !== undefined && !row.remoteHostId;
}

export interface SessionRuntimeFallbackPorts<RuntimeSession extends { agentKind: string; remoteHostId?: string | null }> {
  maker: { getSession(sessionId: string): RuntimeSession | undefined; closeSession(sessionId: string): Promise<void> };
  readSessionRuntimeProfiles(sessionId: string): Promise<{
    effective: SessionRuntimeProfile;
    control: { pending: unknown; generation: number; visitedRoutes: FallbackPick['visitedRoutes']; coolingRoutes?: readonly string[]; fallbackHop: number };
  } | null>;
  canApplyAutomaticRuntimeSelection(sessionId: string, generation: number): boolean;
  readBotFallbackCandidate(sessionId: string, current: FallbackRouteProfile, unavailableDeviceId?: string): Promise<{
    isBot: boolean;
    candidate: FallbackRouteProfile | null;
    routeLocked?: boolean;
  }>;
  readModelGroupFallbackCandidate?(
    sessionId: string,
    current: FallbackRouteProfile,
    visited: readonly string[],
    recovery: Omit<ModelGroupRecovery, 'locationUnavailable'> & Pick<ModelGroupRecoveryRequest, 'unavailableDeviceId' | 'diagnostics' | 'inheritedRouteExclusions'>,
    generation: number,
  ): Promise<{
    candidate: FallbackRouteProfile | null;
    bindCommittedRoute?(profile: FallbackRouteProfile): void;
    scheduledModelSwitch?: boolean;
    localAccount?: Parameters<PerformSessionAgentSwitch>[1]['localSubscriptionAccount'];
    labels?: { from: string; to: string };
  } | null>;
  readSessionAgentDeviceId(sessionId: string): Promise<string | null | undefined>;
  readSessionRuntimeFallbackSettings(): { enabled: boolean };
  getDesktopProviderService: typeof getProviderServiceType;
  pendingSessionRuntimeFallbackRebuilds: { set(session: RuntimeSession, attemptToken: number): unknown; delete(session: RuntimeSession): unknown };
  applySessionRuntimeSelection: FallbackRuntimeSelection;
  getPendingCredentialSwitchTarget(sessionId: string): { model?: string; providerId?: string | null } | null | undefined;
  clearPendingCredentialSwitchForSession(sessionId: string, options: { wake: false }): void;
  broadcastSessionRuntimeProjection(sessionId: string): Promise<unknown>;
  agentSwitchDeps: MakerSessionAgentSwitchHandlerDeps;
  performSessionAgentSwitch: PerformSessionAgentSwitch;
  releaseProviderGroup?(sessionId: string, target: { agentDeviceId: string | null; providerId: string | null }): Promise<void>;
  onCandidateFailed?(candidate: FallbackRouteProfile, error: { reason?: string; message?: string; code?: string }): void;
  runtimeSelectionRequiresModelWindowConfirmation(result: Awaited<ReturnType<FallbackRuntimeSelection>>): boolean;
  log: {
    debug(message: string, meta?: Record<string, unknown>): void;
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export function createSessionRuntimeFallback<RuntimeSession extends { agentKind: string; remoteHostId?: string | null }>({
  maker, readSessionRuntimeProfiles, canApplyAutomaticRuntimeSelection, readBotFallbackCandidate,
  readModelGroupFallbackCandidate, readSessionAgentDeviceId, readSessionRuntimeFallbackSettings, getDesktopProviderService,
  pendingSessionRuntimeFallbackRebuilds, applySessionRuntimeSelection, getPendingCredentialSwitchTarget,
  clearPendingCredentialSwitchForSession, broadcastSessionRuntimeProjection, agentSwitchDeps, performSessionAgentSwitch,
  releaseProviderGroup, onCandidateFailed,
  runtimeSelectionRequiresModelWindowConfirmation, log,
}: SessionRuntimeFallbackPorts<RuntimeSession>) {
  return async (
    sessionId: string,
    episodeAttempt: number,
    attemptToken: number,
    requireRouteChange = false,
    isCurrent: () => boolean = () => true,
    groupRecovery?: ModelGroupRecovery,
    fallbackReason?: string,
    retryClientId?: string,
    switchOfferAdmission?: SwitchOfferAdmission,
  ): Promise<RuntimeFallbackResult<RuntimeSession>> => {
    const runtimeOwnerEpoch = captureSessionRuntimeControlOwnerEpoch();
    const offerIsCurrent = () => !switchOfferAdmission || (isCurrent() && sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch));
    const assertCurrent = () => { if (!offerIsCurrent()) throw new Error('Session fallback request expired'); };
    const assertDeliveryCurrent = () => {
      if (!switchOfferAdmission) return;
      (switchOfferAdmission.assertDeliveryCurrent ?? assertCurrent)();
      if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) throw new Error('Session fallback request expired');
    };
    let runtimeSession: RuntimeSession | null = null;
    let blockAutoResumeForModelWindowConfirmation = false;
    let modelGroupRecoveryStop: RuntimeFallbackResult<RuntimeSession>['modelGroupRecoveryStop'];
    const stopped = (outcome: 'exhausted' | 'failed'): RuntimeFallbackResult<RuntimeSession> => ({
      session: runtimeSession, outcome, ...(modelGroupRecoveryStop ? { modelGroupRecoveryStop } : {}),
    });
    try {
      let profiles: {
        effective: FallbackRouteProfile;
        control: { pending: unknown; generation: number; visitedRoutes: FallbackPick['visitedRoutes']; coolingRoutes?: readonly string[]; fallbackHop: number };
      } | null = await readSessionRuntimeProfiles(sessionId);
      if (!profiles) {
        const [pluginRow] = await getDbClient()
          .drizzle.select({
            agentDeviceId: sessions.agentDeviceId,
            model: sessions.model,
            providerId: sessions.providerId,
            effort: sessions.effort,
            fastMode: sessions.fastMode,
          })
          .from(sessions)
          .where(and(eq(sessions.id, sessionId), eq(sessions.status, 'active'), eq(sessions.agentKind, 'acp')))
          .limit(1);
        if (pluginRow) {
          profiles = {
            effective: {
              agentKind: 'acp',
              agentDeviceId: pluginRow.agentDeviceId,
              model: pluginRow.model,
              providerId: pluginRow.providerId?.trim() || null,
              effort: pluginRow.effort,
              fastMode: pluginRow.fastMode ?? false,
            },
            control: getSessionRuntimeControlSnapshot(sessionId),
          };
        }
      }
      if (!profiles || !isCurrent()) return { session: null, outcome: 'superseded' };
      if (profiles.control.pending ||
          !canApplyAutomaticRuntimeSelection(sessionId, profiles.control.generation)) return { session: null, outcome: 'superseded' };
      const explicitTaskModel = await hasExplicitSessionTaskModel(sessionId);
      if (!isCurrent()) return { session: null, outcome: 'superseded' };
      if (explicitTaskModel) return { session: null, outcome: requireRouteChange ? 'exhausted' : 'unchanged' };
      if (groupRecovery?.retrySameSource) return { session: null, outcome: 'unchanged' };
      let unavailableDeviceId = groupRecovery?.locationUnavailable ? profiles.effective.agentDeviceId || undefined : undefined;
      const allowBotFallback = !groupRecovery?.turnPolicyUnsupported && groupRecovery?.excludeCurrentModel !== true;
      const botFallback = allowBotFallback
        ? await readBotFallbackCandidate(sessionId, profiles.effective, unavailableDeviceId)
        : { isBot: false, candidate: null, routeLocked: false };
      if (!isCurrent()) return { session: null, outcome: 'superseded' };
      let expectedGeneration = profiles.control.generation;
      let currentForFallback: FallbackRouteProfile = profiles.effective;
      let candidate: FallbackRouteProfile | null = botFallback.candidate;
      const readGroupCandidate = (
        current: FallbackRouteProfile,
        control: { generation: number; visitedRoutes: readonly string[]; coolingRoutes?: readonly string[] },
        { locationUnavailable: _locationUnavailable, ...recovery }: ModelGroupRecovery,
      ) => {
        const cooldownTrigger = recovery.cooldownTrigger ?? fallbackReason;
        return readModelGroupFallbackCandidate?.(
          sessionId,
          current,
          recovery.manual ? [] : control.visitedRoutes,
          {
            ...recovery,
            ...(cooldownTrigger && !recovery.manual ? { cooldownTrigger } : {}),
            ...(recovery.failureReason && !recovery.manual ? {
              diagnostics: {
                failureReason: recovery.failureReason,
                failures: sessionRuntimeFallbackFailures(sessionId),
                recordStop: result => { modelGroupRecoveryStop = result; },
              },
            } : {}),
            ...(unavailableDeviceId ? { unavailableDeviceId } : {}),
            ...(!recovery.manual ? {
              coolingRoutes: control.coolingRoutes,
              inheritedRouteExclusions: sessionRuntimeInheritedRouteExclusions(sessionId),
            } : {}),
            ...(botFallback.isBot && botFallback.candidate !== null
              ? { discardUnavailableOnNull: true as const }
              : {}),
          },
          control.generation,
        );
      };
      const group = groupRecovery && !groupRecovery.botOnly
        ? await readGroupCandidate(profiles.effective, profiles.control, groupRecovery)
        : null;
      if (!isCurrent()) return { session: null, outcome: 'superseded' };
      if (groupRecovery?.manualOffer && !group?.candidate) return { session: null, outcome: 'exhausted' };
      let usingGroup = Boolean(group?.candidate);
      if (group?.candidate) {
        candidate = group.candidate;
      } else if (groupRecovery && !botFallback.isBot) {
        if (!group) return stopped('exhausted');
        candidate = null;
      }
      let groupLabels = usingGroup ? group?.labels : undefined;
      let groupStep = usingGroup ? group : null;
      const switchedResult = (session: RuntimeSession | null, selected: FallbackRouteProfile): RuntimeFallbackResult<RuntimeSession> => {
        const from = profiles.effective.model || profiles.effective.agentKind;
        const to = selected.model || selected.agentKind;
        const sourceSwitch = groupLabels ?? { from, to };
        return { session, outcome: 'switched', sourceSwitch };
      };
      if (!botFallback.isBot && !group) {
        if (profiles.effective.agentKind === 'acp') return { session: null, outcome: requireRouteChange ? 'exhausted' : 'unchanged' };
        if (await readSessionAgentDeviceId(sessionId)) return { session: null, outcome: requireRouteChange ? 'exhausted' : 'unchanged' };
        if (requireRouteChange) return { session: null, outcome: 'exhausted' };
        if (episodeAttempt < 2 || !readSessionRuntimeFallbackSettings().enabled) return { session: null, outcome: 'unchanged' };
        const providers = await getDesktopProviderService().listProviders({
          allowSideEffects: false,
          catalog: getActiveCatalog(),
        });
        const builtinEffective = profiles.effective;
        currentForFallback =
          builtinEffective.providerId === null
            ? {
                ...builtinEffective,
                providerId: effectiveSourceIdForModel(
                  providers,
                  null,
                  builtinEffective.model,
                  builtinEffective.agentKind,
                ),
              }
            : builtinEffective;
        candidate = pickSessionRuntimeFallback({
            providers,
            current: currentForFallback,
            visitedRoutes: profiles.control.visitedRoutes,
            currentHop: profiles.control.fallbackHop,
            maxHops: 2,
          });
      }
      if (!candidate) return botFallback.routeLocked ? { session: null, outcome: 'unchanged' } : stopped('exhausted');
      runtimeSession = maker.getSession(sessionId) ?? null;
      if (runtimeSession) {
        pendingSessionRuntimeFallbackRebuilds.set(runtimeSession, attemptToken);
      }
      const recordFailedCandidate = async (
        failed: FallbackRouteProfile,
      ): Promise<boolean> => {
        let recorded = false;
        try {
          await withSendToSessionLock(sessionId, async () => {
            if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) return;
            if (!isCurrent()) return;
            const [runtimeStatus] = await getDbClient()
              .drizzle.select({ status: sessions.status })
              .from(sessions)
              .where(eq(sessions.id, sessionId))
              .limit(1);
            if (runtimeStatus?.status !== 'active') return;
            recorded = recordFailedSessionRuntimeFallbackCandidate(
              sessionId,
              expectedGeneration,
              failed,
            );
          });
        } catch (recordError) {
          log.debug('automatic runtime fallback failed-candidate record skipped', {
            sessionId,
            providerId: failed.providerId,
            model: failed.model,
            error: recordError instanceof Error ? recordError.message : String(recordError),
          });
        }
        return recorded;
      };
      const advanceConfiguredRoute = async (
        failed: FallbackRouteProfile,
        message?: string,
      ): Promise<boolean> => {
        if (groupRecovery?.manualOffer) return false;
        if (!await recordFailedCandidate(failed) || !isCurrent()) return false;
        if (usingGroup && groupRecovery) {
          const latestControl = getSessionRuntimeControlSnapshot(sessionId);
          if (latestControl.pending || latestControl.generation !== expectedGeneration ||
              !canApplyAutomaticRuntimeSelection(sessionId, latestControl.generation)) return false;
          if (failed !== currentForFallback && failed.providerId && groupRecovery.failureReason && !groupRecovery.manual) {
            const signals = { reason: 'LAZY_CREATE_FAILED', message };
            const key = modelGroupCandidateKey({
              ...failed, providerId: failed.providerId, agentKind: makerToDbEngineKind(failed.agentKind),
            });
            sessionRuntimeFallbackFailures(sessionId).set(key, message
              ? recoveryCandidateFailure(modelGroupSwitchCause(signals, modelGroupFailureScope(signals)))
              : 'failed');
          }
          const next = await readGroupCandidate(currentForFallback, latestControl, groupRecovery);
          if (next?.candidate) {
            candidate = next.candidate;
            groupLabels = next.labels;
            groupStep = next;
            return true;
          }
          usingGroup = false;
          groupLabels = undefined;
          groupStep = null;
          if (!botFallback.isBot) {
            candidate = null;
            return false;
          }
        }
        if (!botFallback.isBot) return false;
        const next = await readBotFallbackCandidate(sessionId, currentForFallback, unavailableDeviceId);
        candidate = next.candidate;
        return candidate !== null;
      };

      while (candidate) {
        if (!isCurrent()) return { session: runtimeSession, outcome: 'superseded' };
        const selected = candidate;
        const routeChangeAttribution: SessionRuntimeRouteChangeAttribution = {
          by: usingGroup ? 'model-group' : 'fallback',
          reason: fallbackReason ?? (usingGroup ? 'unavailable' : 'fallback'),
        };
        const step = groupStep;
        const applyCandidate = () => withSendToSessionLock(sessionId, async () => {
          if (!isCurrent() || !sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch) ||
              !canApplyAutomaticRuntimeSelection(sessionId, expectedGeneration)) {
            return { deferred: false, superseded: true };
          }
          const result = await applySessionRuntimeSelection(
            sessionId,
            selected.model,
            selected.providerId,
            { effort: selected.effort, fastMode: selected.fastMode },
            {
              source: 'fallback',
              sessionLockHeld: true,
              ...(switchOfferAdmission && { assertSelectionCurrent: assertCurrent, switchOfferAdmission }),
              expectedGeneration,
              previousProfile: currentForFallback,
              effortExplicit: false,
              fastExplicit: false,
              routeChangeAttribution,
              ...(usingGroup ? { persistRoute: true } : {}),
            },
          );
          const committedRoute = Boolean(result.persistedRoute && !result.deferred && !result.superseded);
          if (committedRoute) assertDeliveryCurrent();
          else if (!offerIsCurrent()) return { deferred: false, superseded: true };
          if (committedRoute && sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
            const committedProviderId = result.effectiveProviderId === undefined ? selected.providerId : result.effectiveProviderId;
            step?.bindCommittedRoute?.({
              ...selected,
              model: result.effectiveModelId ?? selected.model,
              providerId: committedProviderId,
            });
            if (step?.localAccount) {
              assertCurrent();
              await step.localAccount.commit().catch(() => undefined);
              assertDeliveryCurrent();
            }
            if (releaseProviderGroup) {
              let canRelease = true;
              try { assertCurrent(); } catch { assertDeliveryCurrent(); canRelease = false; }
              if (canRelease) {
                await releaseProviderGroup(sessionId, {
                  agentDeviceId: selected.agentDeviceId ?? null,
                  providerId: committedProviderId,
                }).catch(() => undefined);
              }
            }
          }
          if (committedRoute) assertDeliveryCurrent();
          else if (!offerIsCurrent()) return { deferred: false, superseded: true };
          if (requireRouteChange && result.deferred && result.generation !== undefined &&
              cancelPendingSessionRuntimeMutation(sessionId, result.generation)) {
            const pendingCredential = getPendingCredentialSwitchTarget(sessionId);
            if (pendingCredential?.model === selected.model &&
                pendingCredential.providerId === selected.providerId) {
              clearPendingCredentialSwitchForSession(sessionId, { wake: false });
            }
            assertCurrent();
            await (switchOfferAdmission?.publishProjection ?? broadcastSessionRuntimeProjection)(sessionId);
          }
          return result;
        });
        const pluginEngineChanges = selected.agentKind === 'acp' && selected.providerId !== currentForFallback.providerId;
        const cleanSafetyRebuild = groupRecovery?.excludeCurrentModel === true;
        const notifyCandidateFailed = typeof onCandidateFailed === 'function' ? onCandidateFailed : undefined;
        const parseCode = typeof parseAgentErrorCode === 'function' ? parseAgentErrorCode : undefined;
        const isWindowGateCode = (code: string | undefined): boolean =>
          Boolean(code && (code === 'MODEL_CONTEXT_USAGE_UNKNOWN' || code.startsWith('MODEL_WINDOW_')));
        const errorCodeOf = (error: unknown, message: string): string | undefined => (
          isContextUsageUnknownError(error)
            ? 'MODEL_CONTEXT_USAGE_UNKNOWN'
            : (parseCode?.(message)?.code
              ?? /\[?(MODEL_CONTEXT_USAGE_UNKNOWN|MODEL_WINDOW_[A-Z0-9_]+)\]?/.exec(message)?.[1]
              ?? (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
                ? (error as { code: string }).code
                : undefined))
        );
        const runAgentSwitchFallback = async (
          fallbackHandoffRebuild: boolean,
        ): Promise<'continue' | RuntimeFallbackResult<RuntimeSession>> => {
          let committedGeneration: number | undefined;
          try {
            const result = await withSendToSessionLock(sessionId, async () => {
              if (!isCurrent() || !sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch) ||
                  !canApplyAutomaticRuntimeSelection(sessionId, expectedGeneration)) return null;
              const localAccount = step?.localAccount;
              const effectiveRetryClientId = retryClientId ?? groupRecovery?.retryClientId;
              const effectiveRefusedTurnClientId = groupRecovery?.refusedTurnClientId;
              const switched = await performSessionAgentSwitch(agentSwitchDeps, {
                sessionId,
                ...(switchOfferAdmission && {
                  assertSelectionCurrent: assertCurrent,
                  switchOfferAdmission: { assertCurrent, assertDeliveryCurrent },
                }),
                targetAgentKind: selected.agentKind,
                agentDeviceId: selected.agentDeviceId ?? null,
                model: selected.model,
                providerId: selected.providerId,
                effort: selected.effort,
                fastMode: selected.fastMode,
                applyNow: true,
                configStaged: true,
                preserveModelGroupBinding: true,
                ...(step?.scheduledModelSwitch ? { scheduledModelSwitch: true } : {}),
                routeChangeAttribution,
                ...(cleanSafetyRebuild ? { cleanSafetyRebuild: true } : {}),
                ...(fallbackHandoffRebuild ? { fallbackHandoffRebuild: true } : {}),
                ...(effectiveRetryClientId ? { retryClientId: effectiveRetryClientId } : {}),
                ...(effectiveRefusedTurnClientId ? { refusedTurnClientId: effectiveRefusedTurnClientId } : {}),
                ...(localAccount ? {
                  localSubscriptionAccount: {
                    ...localAccount,
                    commit: async () => {
                      assertCurrent();
                      await localAccount.commit();
                      assertDeliveryCurrent();
                      if (sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) step?.bindCommittedRoute?.(selected);
                    },
                  },
                } : {}),
              });
              if (switched.switched && switched.engineReady) assertDeliveryCurrent();
              else if (!offerIsCurrent()) return null;
              if (switched.switched && sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
                if (!localAccount) step?.bindCommittedRoute?.(selected);
                committedGeneration = acceptSessionRuntimeMutation({
                  sessionId,
                  source: 'fallback',
                  profile: selected,
                  previousProfile: currentForFallback,
                  deferred: false,
                });
              }
              return switched;
            });
            if (!result) return { session: runtimeSession, outcome: 'superseded' };
            if (!result.switched) {
              if (await advanceConfiguredRoute(selected)) return 'continue';
              return stopped('exhausted');
            }
            if (!result.engineReady) {
              const code = result.bootstrapError && parseAgentErrorCode(result.bootstrapError)?.code;
              const poolLimited = code === 'REMOTE_AGENT_GROUP_USAGE_LIMIT';
              const groupCooling = code === 'REMOTE_AGENT_GROUP_COOLING';
              const bootstrapSignals = result.bootstrapError
                ? { reason: 'LAZY_CREATE_FAILED', message: result.bootstrapError }
                : null;
              const bootstrapScope = bootstrapSignals ? modelGroupFailureScope(bootstrapSignals) : null;
              const recoverableBootstrap = poolLimited || groupCooling
                || code === 'SUBSCRIPTION_ACCOUNT_LIMITED' || code === 'SUBSCRIPTION_POOL_MODEL_LIMITED'
                || (usingGroup && bootstrapScope !== null);
              if (result.bootstrapError && offerIsCurrent() && !isWindowGateCode(code || undefined)) {
                notifyCandidateFailed?.(selected, {
                  reason: 'LAZY_CREATE_FAILED',
                  message: result.bootstrapError,
                  ...(code ? { code } : {}),
                });
              }
              if (committedGeneration === undefined || result.retryPending || groupRecovery?.manual || !recoverableBootstrap) {
                return stopped('failed');
              }
              expectedGeneration = committedGeneration;
              currentForFallback = selected;
              if (bootstrapSignals && isRemoteLocationUnavailableError(bootstrapSignals) && selected.agentDeviceId) {
                unavailableDeviceId = selected.agentDeviceId;
              }
              if (groupRecovery) {
                const bootstrapUnreachable = Boolean(bootstrapSignals && isConnectionUnreachableError(bootstrapSignals));
                groupRecovery = {
                  ...groupRecovery,
                  ...(bootstrapSignals ? { cooldownTrigger: modelGroupCooldownTrigger(bootstrapSignals) } : {}),
                  ...(groupRecovery.failureReason && bootstrapSignals ? {
                    failureReason: recoveryCandidateFailure(modelGroupSwitchCause(bootstrapSignals, bootstrapScope)),
                  } : {}),
                  accountUnavailable: groupCooling
                    ? false
                    : (poolLimited || code === 'SUBSCRIPTION_ACCOUNT_LIMITED' || code === 'SUBSCRIPTION_POOL_MODEL_LIMITED'
                      || bootstrapScope === 'connection' || bootstrapUnreachable),
                  connectionUnreachable: bootstrapUnreachable ? true : undefined,
                  providerGroupExhausted: poolLimited || undefined,
                };
              }
              if (!isCurrent() || !sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch) ||
                  !canApplyAutomaticRuntimeSelection(sessionId, expectedGeneration)) {
                return { session: runtimeSession, outcome: 'superseded' };
              }
              if (await advanceConfiguredRoute(selected)) return 'continue';
              return stopped('exhausted');
            }
          } catch (error) {
            if (currentForFallback.agentKind === 'pi' && isContextUsageUnknownError(error)) throw error;
            const errMessage = error instanceof Error ? error.message : String(error);
            const errCode = errorCodeOf(error, errMessage);
            if (offerIsCurrent() && !isWindowGateCode(errCode)) {
              notifyCandidateFailed?.(selected, {
                reason: 'LAZY_CREATE_FAILED',
                message: errMessage,
                ...(errCode ? { code: errCode } : {}),
              });
            }
            if (committedGeneration !== undefined) {
              expectedGeneration = committedGeneration;
              currentForFallback = selected;
              if (!isCurrent() || !sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch) ||
                  !canApplyAutomaticRuntimeSelection(sessionId, expectedGeneration)) {
                return { session: runtimeSession, outcome: 'superseded' };
              }
              const catchSignals = { reason: 'LAZY_CREATE_FAILED', message: errMessage };
              if (isRemoteLocationUnavailableError(catchSignals) && selected.agentDeviceId) {
                unavailableDeviceId = selected.agentDeviceId;
              }
              if (groupRecovery) {
                const catchScope = modelGroupFailureScope(catchSignals);
                const catchUnreachable = isConnectionUnreachableError(catchSignals);
                groupRecovery = {
                  ...groupRecovery,
                  ...(groupRecovery.failureReason ? {
                    failureReason: recoveryCandidateFailure(modelGroupSwitchCause(catchSignals, catchScope)),
                  } : {}),
                  accountUnavailable: catchScope === 'connection' || catchUnreachable,
                  connectionUnreachable: catchUnreachable ? true : undefined,
                };
              }
              if (usingGroup && !groupRecovery?.manual && await advanceConfiguredRoute(selected)) return 'continue';
              throw error;
            }
            if (await advanceConfiguredRoute(selected, errMessage)) return 'continue';
            throw error;
          }
          log.info('automatic Bot runtime fallback switched harness', {
            sessionId,
            episodeAttempt,
            fromAgentKind: currentForFallback.agentKind,
            toAgentKind: selected.agentKind,
            toProviderId: selected.providerId,
            toModel: selected.model,
          });
          return switchedResult(runtimeSession, selected);
        };
        if (selected.agentKind !== currentForFallback.agentKind || pluginEngineChanges
          || (selected.agentDeviceId ?? null) !== (currentForFallback.agentDeviceId ?? null)
          || step?.localAccount?.changes === true
          || cleanSafetyRebuild) {
          const switched = await runAgentSwitchFallback(false);
          if (switched === 'continue') continue;
          return switched;
        }
        let result: Awaited<ReturnType<typeof applySessionRuntimeSelection>>;
        try {
          result = await applyCandidate();
        } catch (error) {
          if (currentForFallback.agentKind === 'pi' && isContextUsageUnknownError(error)) throw error;
          const errMessage = error instanceof Error ? error.message : String(error);
          const errCode = errorCodeOf(error, errMessage);
          if (isWindowGateCode(errCode)) {
            const allowsHandoff = await sessionAllowsFallbackHandoff(sessionId, runtimeSession);
            if (isContextUsageUnknownError(error) && !allowsHandoff) throw error;
            if (usingGroup && allowsHandoff && selected.agentKind !== 'acp') {
              log.info('automatic session runtime fallback switching via handoff after window gate refusal', {
                sessionId,
                episodeAttempt,
                attemptToken,
                providerId: selected.providerId,
                model: selected.model,
                code: errCode,
              });
              const switched = await runAgentSwitchFallback(true);
              if (switched === 'continue') continue;
              return switched;
            }
            if (await advanceConfiguredRoute(selected, errMessage)) continue;
            throw error;
          }
          if (
            runtimeSession?.agentKind !== 'claude-code' ||
            !runtimeSession.remoteHostId ||
            !isRemoteModelSwitchRouteChangeError(error)
          ) {
            if (offerIsCurrent()) {
              notifyCandidateFailed?.(selected, {
                reason: 'LAZY_CREATE_FAILED',
                message: errMessage,
                ...(errCode ? { code: errCode } : {}),
              });
            }
            if (await advanceConfiguredRoute(selected, errMessage)) continue;
            throw error;
          }
          switchOfferAdmission?.assertCurrent();
          log.info('automatic session runtime fallback rebuilding frozen remote route', {
            sessionId,
            episodeAttempt,
            attemptToken,
            remoteHostId: runtimeSession.remoteHostId,
            toProviderId: selected.providerId,
            toModel: selected.model,
          });
          await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));
          try {
            result = await applyCandidate();
          } catch (retryError) {
            const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
            const retryCode = errorCodeOf(retryError, retryMessage);
            if (offerIsCurrent() && !isWindowGateCode(retryCode)) {
              notifyCandidateFailed?.(selected, {
                reason: 'LAZY_CREATE_FAILED',
                message: retryMessage,
                ...(retryCode ? { code: retryCode } : {}),
              });
            }
            if (await advanceConfiguredRoute(selected, retryMessage)) continue;
            throw retryError;
          }
        }
        if (result.persistedRoute && !result.deferred && !result.superseded) assertDeliveryCurrent();
        else if (!offerIsCurrent()) return { session: runtimeSession, outcome: 'superseded' };
        if (runtimeSelectionRequiresModelWindowConfirmation(result)) {
          if (usingGroup && await advanceConfiguredRoute(selected)) continue;
          blockAutoResumeForModelWindowConfirmation = true;
          throw new Error(
            'automatic model-window confirmation is unsupported; runtime selection was not changed',
          );
        }
        if (result.deferred && requireRouteChange) {
          return stopped('failed');
        }
        log.info('automatic session runtime fallback evaluated', {
          sessionId,
          episodeAttempt,
          attemptToken,
          fromProviderId: currentForFallback.providerId,
          fromModel: currentForFallback.model,
          toProviderId: selected.providerId,
          toModel: selected.model,
          applied: !result.superseded,
        });
        return result.superseded ? { session: runtimeSession, outcome: 'superseded' } : switchedResult(runtimeSession, selected);
      }
      return stopped('exhausted');
    } catch (error) {
      log.warn('automatic session runtime fallback skipped after switch failure', {
        sessionId,
        episodeAttempt,
        attemptToken,
        error: error instanceof Error ? error.message : String(error),
      });
      if (blockAutoResumeForModelWindowConfirmation) {
        if (runtimeSession) pendingSessionRuntimeFallbackRebuilds.delete(runtimeSession);
        throw error;
      }
      return stopped('failed');
    }
  };
}
