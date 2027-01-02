import { logicalPoolShare, poolTargetByResourceId, poolTargetFor, receivedHostPeer } from '../../device-link/agentNetPoolTarget.js';
import { remoteReadShareIdentity, remoteRunResume, type RemoteRunEndedClaim, type RemoteRunReadCheckpoint } from './readRecovery';
import type { SharedAccessTeardown } from './proxyHandle';
import type { RemoteEventProjection } from './eventProjection';
import { withoutScheduledModelDispatch } from './scheduledModelDispatch.js';
import { acceptSharedTurnValue } from '../sharedTurnValue.js';
import { lookupShareAvailability, allocateShareAvailability, reportShareAvailabilityStatus } from '../../device-link/providerShareAvailability.js';
import type { PreserveAttachmentBatch } from '../../maker-host/attachmentPreservation.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

import type {
  AgentDeps,
  AgentEvent,
  AgentKind,
  EngineKind,
  AgentSessionHandle,
  Logger,
  MakerMemoryManager,
  McpProvider,
  PiExtraSpawnConfig,
  PiExtraSpawnConfigContext,
  PluginEngineBriefingSkill,
  StartSessionOptions,
} from '@cindy/maker-core';
import {
  LOCAL_AGENT_CLIENT,
  AgentStartupStoppedError,
  AgentStartupResourcesReleasedError,
  isolatedBotProfile,
  resolveAllowedManagedSkills,
  resolveMemoryScopeKey,
  snapshotManagedSkillGrants,
} from '@cindy/maker-core';
import { isLegacyRemoteChannelDenial, isProviderSharePeer, isScopedPeer, parseProviderSharePeer, providerShareHostPeer } from '@cindy/device-link';
import type { RelaySwitchTrace } from '../relaySwitchLogging';
import { createLogger } from '../../logger.js';
import { isLocalSleepExecution, REMOTE_AGENT_WAKE_GATE, remoteWakeNow } from '../../sleepAware.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { getClientEndpoint } from '../../clientEndpointsService.js';
import { canSwitchSharedHistoryOnRestoreFailure } from '../../../shared/sharedTaskRecovery.js';
import type { SharedProviderCredentialTrustInfo } from '../../../shared/providerShareCredentialConsent.js';
import { assertReceivedShareNotRemoved, findReceivedShare, findReceivedShareForExecution, getConfirmedReceivedShareIds,
  isReceivedShareExplicitlyLeft, onProviderShareReceivedChanged, parseProviderShareAgentDeviceId, providerShareAccessEpoch } from '../../device-link/providerShareGuest.js';
import { hasLinkedProviderShareGuest, noteLinkedProviderShareExecutor } from '../../device-link/agentNetLinkedShares.js';
import { getRemoteLinkCloseEpoch, getSelfDeviceId, isPeerDeliveringBusinessTraffic, notePeerRestartAuthorized, onPeerRestartRecovered, onRemoteLinkClosed, wasPeerRecentlyRestarted } from '../../device-link/index.js';
import { isTemporaryProviderMetadataFailure } from '../../device-link/providerMetadataContinuity.js';
import { credentialGrantFor } from '../executor/credentialGrants';
import type { ExecutorCaptureHooks, ExecutorTaskMedia } from '../executor/executor';
import type { PdfTextExtractor } from '../executor/files';
import type { GuardedFetch } from '../executor/webFetch';
import { isRemoteCapacityRejection, RemoteConnectionPool } from './connectionPool';
import { createDirectStatusBatcher } from './directStatusBatch.js';
import { clearAgentNetStandbyPlacement, readAgentNetStandbyPlacement, rememberAgentNetStandbyPlacement, type AgentNetStandbyPlacement } from './agentNetStandbyPlacement.js';
import { readAgentNetPoolPlacement, rememberAgentNetPoolPlacement } from './agentNetPoolPlacement.js';
import { isRetryableLinkError, isSharedTaskAuthorizationDenied, remoteAgentErrorFrom, type RemoteAgentInvoke } from './poller';
import { remoteAgentEventMapper } from './eventMap';
import {
  collectAncestorInstructionFiles,
  collectAncestorMarkers,
  collectInstructionImports,
  collectPersonalConfig,
  collectProjectInstructionFiles,
  type LocalManagedSkill,
} from './projectFiles';
import { isGitRepo, mcpTargets, prepareRemoteMemorySnapshot } from './localEnvironment.js';
import { RemoteAgentPoller, RemoteAgentRunClient, RemoteAgentRemoteError, remoteAgentInvoker, remoteAgentLinkError } from './runClient';
import { decideProviderGroupFailure, ProviderGroupUsageLimitError } from '../../provider-group/failurePolicy.js';
import { readProviderGroupBinding } from '../../provider-group/bindings.desktop.js';
import { registerPendingRemoteStart, startRemoteAgentSession, type PreparedRemoteMcp } from './startRemote';
import type { RemoteExecBackgroundContinuation } from './backgroundJobWakeup';
import { authorizeSharedTaskExecutor, authorizeSharedTaskHistory, sharedTaskLeaseDeadline,
  trackActiveSharedTaskProbe, trackLiveSharedTaskTarget, rememberSharedTaskAuthorization, forgetSharedTaskAuthorization,
  captureSharedTaskAuthorizationCheck } from './providerShareTaskLocation.js';
import { readStartupRecoveryRemainingMs } from '../../../shared/sharedTaskRecovery.js';
import { workingDirEquals } from '../../../shared/workingDir.js';

export interface DeviceAgentServiceDeps {
  attachmentPreservation?(sessionId: string): PreserveAttachmentBatch;
  attachmentStorageRoots?(sessionId: string): Record<string, string>;
  readImageDeliveryEpoch?(sessionId: string): Promise<number>;
  remoteInvoke(deviceId: string, channel: string, args: unknown[], options?: Parameters<RemoteAgentInvoke>[1]): Promise<{ ok: boolean; result?: unknown; error?: { code?: string; message?: string } }>;
  canCheckBeforeSend?(): boolean;
  renewSharedProviderLink?(peer: string): Promise<unknown>;
  rgPath(): string;
  codexPath?(): string | undefined;
  mcpProviders(): McpProvider[];
  prepareMcpBridge(
    providers: McpProvider[],
    logger: Logger,
    ctx: PiExtraSpawnConfigContext,
  ): Promise<PiExtraSpawnConfig | null>;
  makerMemory(): MakerMemoryManager | undefined;
  canInheritProjectMemory?(sessionId: string): Promise<boolean>;
  ghostRosterPrompt?(workingDir: string): string;
  managedSkills?(sessionId?: string): ReturnType<NonNullable<AgentDeps['getManagedSkills']>>;
  disabledSkillPaths?(kind: EngineKind): readonly string[] | Promise<readonly string[]>;
  captureKnownFileBefore(input: { sessionId: string; provider: 'claude-code' | 'pi' | 'acp'; cwd: string; targetPath: string }): Promise<void>;
  noteOpaqueTurnChange(input: { sessionId: string; provider: 'claude-code' | 'pi' | 'acp'; cwd: string }): void;
  mapEvent?: (kind: AgentKind) => ((event: AgentEvent) => AgentEvent) | undefined;
  extractPdfText?: PdfTextExtractor;
  readTaskMedia?(sessionId: string, url: string, signal?: AbortSignal): Promise<ExecutorTaskMedia>;
  isGroupAssigned?(sessionId: string): boolean;
  isPluginGroupAssigned?(sessionId: string, deviceId: string, providerId: string): Promise<boolean>;
  groupSwitch?: {
    takeForOpen(sessionId: string): string | undefined;
    release?(sessionId: string): void;
    offer(sessionId: string, token: string, trace?: RelaySwitchTrace): void;
    traceForOpen?(sessionId: string, token: string): RelaySwitchTrace | undefined;
    takeNewRound?(sessionId: string): boolean;
  };
  isSharedProviderDevice?(deviceId: string): boolean;
  skipSharedProviderCredentialConsent?(deviceId: string): boolean;
  sharedProviderCredentialTrustInfo?(deviceId: string): SharedProviderCredentialTrustInfo | null;
  trustSharedProviderCredentialConsent?(deviceId: string): Promise<void>;
  webFetch?: GuardedFetch;
  sharedProviderCredentialNotice?(ownerName?: string): string;
  ensureWorktreeReady?(sessionId: string, signal?: AbortSignal): Promise<void>;
  backgroundContinuation?(): RemoteExecBackgroundContinuation | null;
  backgroundCommandWork?(sessionId: string, reporterId: string, working: boolean): void;
  onRemotePluginEngineReset?(sessionId: string): void;
  onRemoteReadInterrupted?(sessionId: string, read: RemoteRunReadCheckpoint, projection: RemoteEventProjection): boolean;
  onRemoteRunEnded?(sessionId: string, run: RemoteRunReadCheckpoint): RemoteRunEndedClaim;
  onRemoteReadRestored?(sessionId: string, runId: string): void;
  listPluginEngineSkills?: (ctx: { workingDir?: string }) => Promise<readonly PluginEngineBriefingSkill[]>;
  logger: Logger;
}

const SHARED_PROVIDER_CREDENTIAL_NOTICE =
  "This task uses a shared provider, so what the agent reads passes through the sharer's computer or another computer they arrange. "
  + 'This may involve credentials, so it needs your confirmation. '
  + 'Always allow for this session skips further shared-provider credential confirmations in this task. '
  + 'Changing its permission mode or Plan mode, or quitting Cindy, requires confirmation again.';

function sharedProviderCredentialFallbackNotice(ownerName?: string): string {
  if (!ownerName) return SHARED_PROVIDER_CREDENTIAL_NOTICE;
  return `This task uses a provider shared by ${ownerName}, so what the agent reads passes through their computer or another computer they arrange. `
    + 'This step may involve credentials (such as keys or .env files) and needs your confirmation to continue.';
}

const sharedPollers = new WeakMap<DeviceAgentServiceDeps['remoteInvoke'], Map<string, RemoteAgentPoller>>();
const remoteReadSleepGate = {
  now: remoteWakeNow,
  hold: REMOTE_AGENT_WAKE_GATE.isHeld,
  subscribeAwake: REMOTE_AGENT_WAKE_GATE.subscribeAwake,
};

export interface DirectGuestRecovery {
  ownerRoute: string;
  isCurrent(): boolean;
  requestSwitch(): Promise<string | undefined>;
  dispose?(): void;
}

interface DirectGuestSession {
  ownerRoute: string;
  target?: string;
  requestSwitch(): Promise<string | undefined>;
  captureRecovery?(): DirectGuestRecovery | null;
  probeReconnect?(isCurrent?: () => boolean): Promise<'ok' | 'offline' | 'unavailable'>;
}

const liveDirectGuestSessions = new Map<string, DirectGuestSession & {
  identity: object;
  usesGrant?(ownerRoute: string, target: string, model: string): boolean;
  failedStartCleanup?(): void;
}>();
const DIRECT_GRANT_ID = /^[0-9a-f-]{36}$/;
const RENEWAL_TICK_MS = 60_000;

function confirmedStoppedStartup(error: unknown): error is RemoteAgentRemoteError {
  return error instanceof RemoteAgentRemoteError && error.phase === 'start'
    && (error.info.name === 'AgentStartupStoppedError' || error.info.name === 'AgentNotAuthenticatedError');
}

export function liveDirectGuestSession(sessionId: string): Readonly<DirectGuestSession> | null {
  return liveDirectGuestSessions.get(sessionId) ?? null;
}

export function remoteAgentPollerFor(
  deviceId: string,
  remoteInvoke: DeviceAgentServiceDeps['remoteInvoke'],
  log?: { warn(message: string, meta?: Record<string, unknown>): void },
): RemoteAgentPoller {
  let byDevice = sharedPollers.get(remoteInvoke);
  if (!byDevice) {
    byDevice = new Map();
    sharedPollers.set(remoteInvoke, byDevice);
  }
  let poller = byDevice.get(deviceId);
  if (!poller) {
    const canReauthorizeSharedPeerAfterRestart = isProviderSharePeer(deviceId);
    poller = new RemoteAgentPoller(
      remoteAgentInvoker(deviceId, remoteInvoke),
      log,
      Date.now,
      () => isPeerDeliveringBusinessTraffic(deviceId),
      canReauthorizeSharedPeerAfterRestart ? () => wasPeerRecentlyRestarted(deviceId) : undefined,
      (listener) => onPeerRestartRecovered(deviceId, listener),
      () => notePeerRestartAuthorized(deviceId),
      () => notePeerRestartAuthorized(deviceId),
      isLocalSleepExecution({ createOpts: { agentDeviceId: deviceId } }, getSelfDeviceId())
        ? undefined : remoteReadSleepGate,
    );
    byDevice.set(deviceId, poller);
  }
  return poller;
}

export function createDeviceAgentStarter(deps: DeviceAgentServiceDeps) {
  const log = deps.logger.child('remote-agent');
  const registerStatusBatch = createDirectStatusBatcher((owner, batch, beforeDispatch) =>
    remoteAgentInvoker(owner, deps.remoteInvoke)([batch], { beforeDispatch }));
  const startupLog = createLogger('remote-agent:startup');
  const pollerFor = (deviceId: string): RemoteAgentPoller => remoteAgentPollerFor(deviceId, deps.remoteInvoke, log);
  const renewSharedLink = async (peer: string): Promise<void> => {
    if (!deps.renewSharedProviderLink) return;
    try {
      await deps.renewSharedProviderLink(peer);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      throw remoteAgentLinkError(error, peer);
    }
  };
  const pools = new Map<string, RemoteConnectionPool>();
  const directTasks = new Map<string, { target: string; agentKind: AgentKind; model: string; reused?: boolean;
    availability?: boolean; standby?: boolean; directStatusBatch?: boolean; linkedShareExecutor?: boolean; linkedShareExecutorRequested?: boolean; until: number; authorizedUntil: number; leaseDeadline: number; wallDeadline: number; renewAt: number; accessEpoch: number; generation?: string }>();
  type StandbySource = Omit<AgentNetStandbyPlacement, 'admissionId'> & { scope: string; accessEpoch: number; closeEpoch: number;
    ownerCloseEpoch: number; sourceSessionId: string; agentKind: AgentKind; model: string; wallDeadline: number; leaseDeadline: number };
  const standbySources = new Map<string, StandbySource>();
  const standbyPreparationAt = new Map<string, number>();
  const rememberStandbySource = (source: StandbySource) => {
    const key = JSON.stringify([source.scope, source.shareId, source.target, source.agentKind, source.model]);
    standbySources.delete(key);
    if (standbySources.size >= 512) standbySources.delete(standbySources.keys().next().value!);
    standbySources.set(key, source);
  };
  const poolFor = (deviceId: string): RemoteConnectionPool => {
    let pool = pools.get(deviceId);
    if (!pool) {
      const invoke = remoteAgentInvoker(deviceId, deps.remoteInvoke);
      pool = new RemoteConnectionPool({ log, readCaps: () => RemoteAgentRunClient.caps(invoke) });
      pools.set(deviceId, pool);
    }
    return pool;
  };
  type StartInput = { agentKind: EngineKind; deviceId: string; options: StartSessionOptions };
  const startAttempt = async (input: StartInput, skipDirect: boolean,
    attempt: ReturnType<typeof registerPendingRemoteStart>, recoverLostHistoryGrant = true,
    reissuedHistory = false): Promise<AgentSessionHandle> => {
    const initialShareId = parseProviderShareAgentDeviceId(input.deviceId);
    const shared = !!initialShareId || deps.isSharedProviderDevice?.(input.deviceId) === true;
    const pluginEngine = input.agentKind === 'acp';
    const agentKind: AgentKind = input.agentKind === 'acp' ? 'pi' : input.agentKind;
    const ownerScope = activeOwnerScopeKey();
    const initialEndpoint = getClientEndpoint('deviceLinkApiBaseUrl');
    const initialRouteCloseEpoch = getRemoteLinkCloseEpoch(input.deviceId);
    const initialOwner = initialShareId ? findReceivedShareForExecution(initialShareId) : null;
    const projectedPoolTarget = initialOwner ? poolTargetFor(initialOwner) : undefined;
    const originalShareHost = projectedPoolTarget?.shareHostDeviceId ?? initialOwner?.hostDeviceId;
    const originalShareProvider = projectedPoolTarget?.shareProviderId ?? initialOwner?.providerId;
    const initialOwnerPeer = initialShareId && initialOwner?.hostDeviceId
      ? receivedHostPeer(initialOwner) : undefined;
    const initialOwnerCloseEpoch = initialOwnerPeer ? getRemoteLinkCloseEpoch(initialOwnerPeer) : undefined;
    const standbyPlacement = input.agentKind !== 'acp' && initialShareId && input.options.sessionId
      ? await readAgentNetStandbyPlacement(initialShareId, input.options.sessionId) : undefined;
    const poolPlacement = initialShareId && input.options.sessionId
      ? readAgentNetPoolPlacement(initialShareId, input.options.sessionId) : undefined;
    const placementMatches = !!poolPlacement && !!initialOwner
      && poolPlacement.memberId === initialOwner.memberId
      && poolPlacement.shareHostDeviceId === originalShareHost && poolPlacement.shareProviderId === originalShareProvider;
    const placedTarget = placementMatches ? poolTargetByResourceId(poolPlacement!.resourceId) : undefined;
    const placementTarget = placedTarget && placedTarget.hostDeviceId === poolPlacement!.hostDeviceId
      && placedTarget.memberId === poolPlacement!.memberId
      && providerShareHostPeer(placedTarget.resourceId, placedTarget.hostDeviceId) === poolPlacement!.target
      ? placedTarget : undefined;
    const placementIdentity = placementMatches ? poolPlacement : undefined;
    const poolTarget = placementTarget ?? (placementIdentity ? undefined
      : (input.options.resumeSessionId || standbyPlacement ? undefined : projectedPoolTarget));
    const poolPeer = placementIdentity ? placementIdentity.target
      : (poolTarget && initialOwner ? initialOwnerPeer : undefined);
    const initialPoolCloseEpoch = poolPeer ? getRemoteLinkCloseEpoch(poolPeer) : undefined;
    const poolIdentity = poolTarget ?? placementIdentity;
    const shareIdentity = initialOwner ? remoteReadShareIdentity(poolIdentity && initialOwner
      ? { ...initialOwner, hostDeviceId: poolIdentity.hostDeviceId, providerId: poolIdentity.providerId, status: 'active' }
      : initialOwner) : undefined;
    const initialAccessEpoch = initialShareId && initialOwner?.status === 'active'
      ? providerShareAccessEpoch(initialShareId) : undefined;
    const poolUnavailable = () => {
      if (!poolPeer || !poolIdentity || !initialShareId || !initialOwner) return false;
      if (poolTargetByResourceId(poolIdentity.resourceId)) return false;
      const live = findReceivedShareForExecution(initialShareId);
      if (!live || live.status !== 'active' || live.memberId !== initialOwner.memberId) return false;
      const projected = poolTargetFor(live);
      if (projected) return projected.shareHostDeviceId === originalShareHost && projected.shareProviderId === originalShareProvider;
      return live.hostDeviceId === originalShareHost && live.providerId === originalShareProvider;
    };
    const poolCurrent = () => {
      if (!poolPeer || !poolIdentity || !initialShareId || !initialOwner) return false;
      const live = findReceivedShareForExecution(initialShareId);
      if (!live || live.status !== 'active' || live.memberId !== initialOwner.memberId) return false;
      const current = poolTargetByResourceId(poolIdentity.resourceId);
      if (!current || current.hostDeviceId !== poolIdentity.hostDeviceId || current.memberId !== initialOwner.memberId
        || current.shareHostDeviceId !== originalShareHost || current.shareProviderId !== originalShareProvider) return false;
      if (providerShareHostPeer(current.resourceId, current.hostDeviceId) !== poolPeer) return false;
      const projected = poolTargetFor(live);
      if (projected) return projected.shareHostDeviceId === originalShareHost && projected.shareProviderId === originalShareProvider;
      return live.hostDeviceId === originalShareHost && live.providerId === originalShareProvider;
    };
    let assertOwnerLinkCurrent: (() => void) | undefined;
    let startupOwnerPeer: string | undefined;
    let inheritsProjectMemory = false;
    const sharedTrusted = () => deps.skipSharedProviderCredentialConsent?.(input.deviceId) === true;
    const requireCurrent = () => {
      attempt.signal.throwIfAborted();
      assertOwnerLinkCurrent?.();
      if (inheritsProjectMemory && (activeOwnerScopeKey() !== ownerScope || isAppSessionBoundaryPending())) {
        throw new Error('REMOTE_AGENT_ACCOUNT_CHANGED');
      }
      if (inheritsProjectMemory && (getRemoteLinkCloseEpoch(input.deviceId) !== initialRouteCloseEpoch
        || deps.makerMemory()?.isEnabled() !== true
        || (shared && !sharedTrusted()))) {
        throw new Error('[REMOTE_AGENT_UNAVAILABLE] Project memory access changed during startup');
      }
      if (initialShareId && initialAccessEpoch !== undefined && (findReceivedShareForExecution(initialShareId)?.status !== 'active'
        || (poolPeer ? !poolCurrent() : providerShareAccessEpoch(initialShareId) !== initialAccessEpoch)
        || activeOwnerScopeKey() !== ownerScope || isAppSessionBoundaryPending())) {
        if (poolUnavailable()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Shared pool executor is unavailable');
        throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared provider permission changed during startup');
      }
    };
    requireCurrent();
    const opts: StartSessionOptions = { ...input.options };
    if (shared) {
      delete opts.makerMemoryIndexSnapshot;
      delete opts.makerMemoryScopeKey;
      delete opts.makerMemoryProjectDir;
      opts.makerMemoryEnabled = false;
    }
    const allowProjectMemoryInheritance = shared
      ? input.options.makerMemoryEnabled !== false && !input.options.makerMemoryScopeKey && sharedTrusted()
      : opts.makerMemoryEnabled === undefined && !opts.makerMemoryScopeKey;
    if (allowProjectMemoryInheritance && opts.sessionId && !isScopedPeer(input.deviceId)
      && !opts[LOCAL_AGENT_CLIENT] && !opts.botRuntimeProfile && !opts.makerMemorySwitchOwned
      && !opts.reviewMode && !opts.readOnlyTools && !opts.remoteHostId
      && opts.workspaceKind !== 'dialogue') {
      opts.makerMemoryEnabled = deps.makerMemory()?.isEnabled() === true
        && (await opts.isNewMakerTask?.() === true || await deps.canInheritProjectMemory?.(opts.sessionId) === true);
      inheritsProjectMemory = opts.makerMemoryEnabled;
      requireCurrent();
      if (inheritsProjectMemory && opts.projectDir && !workingDirEquals(opts.workingDir, opts.projectDir)) {
        const [workScope, projectScope] = await Promise.all([
          resolveMemoryScopeKey(opts.workingDir), resolveMemoryScopeKey(opts.projectDir),
        ]);
        requireCurrent();
        inheritsProjectMemory = workingDirEquals(workScope, projectScope);
        opts.makerMemoryEnabled = inheritsProjectMemory;
        if (inheritsProjectMemory) opts.makerMemoryScopeKey = workScope;
      }
    }
    await prepareRemoteMemorySnapshot(
      opts,
      deps.makerMemory,
      requireCurrent,
      log,
      shared ? { projectOnly: true } : undefined,
    );
    const isolatedBot = isolatedBotProfile(opts.botRuntimeProfile);
    if (opts.ghostRosterSnapshot === undefined && isolatedBot) {
      opts.ghostRosterSnapshot = '';
    } else if (opts.ghostRosterSnapshot === undefined && deps.ghostRosterPrompt && !opts[LOCAL_AGENT_CLIENT]) {
      try {
        opts.ghostRosterSnapshot = deps.ghostRosterPrompt(opts.workingDir);
      } catch (error) {
        log.warn('remote agent: plugin roster unavailable; starting without it', { error: String(error) });
      }
    }
    requireCurrent();
    const sessionId = opts.sessionId;
    const pin = remoteRunResume.getStore();
    const pinned = pin && !pin.released && pin.sessionId === sessionId ? pin : undefined;
    if (pinned && (pinned.deviceId !== input.deviceId || pinned.nativeId !== opts.resumeSessionId
      || pinned.shareIdentity !== shareIdentity)) {
      throw new Error('[REMOTE_AGENT_HISTORY_UNAVAILABLE] The original remote conversation is no longer available on this device.');
    }
    const shareId = initialShareId;
    const pluginGroupAssigned = pluginEngine && !!sessionId && !!opts.providerId
      && !shared && !isScopedPeer(input.deviceId) && !opts[LOCAL_AGENT_CLIENT]
      && await deps.isPluginGroupAssigned?.(sessionId, input.deviceId, opts.providerId) === true;
    requireCurrent();
    const groupSwitch = (!pluginEngine || !!shareId) && sessionId && deps.groupSwitch ? deps.groupSwitch : null;
    const switchToken = groupSwitch && sessionId && !opts.resumeSessionId ? groupSwitch.takeForOpen(sessionId) : undefined;
    if (switchToken && sessionId) {
      directTasks.delete(`${parseProviderShareAgentDeviceId(input.deviceId) ?? ''}:${sessionId}`);
      forgetSharedTaskAuthorization(input.deviceId, sessionId);
    }
    let target = input.deviceId;
    let grantRenewable = true;
    let hasActiveTurn: (() => boolean) | undefined;
    let selectedDirectRoute: ReturnType<typeof directTasks.get>;
    let cloudAllocation = false;
    let prepareStandby: (() => Promise<void>) | undefined;
    let preparedAdmission: AgentNetStandbyPlacement | undefined;
    let standbyOpenRequested = false;
    const assertSameOwner = () => {
      if (activeOwnerScopeKey() !== ownerScope || isAppSessionBoundaryPending()) throw new Error('Standby owner changed');
    };
    const abandonPreparedAdmission = async (placement: AgentNetStandbyPlacement) => {
      if (!sessionId || activeOwnerScopeKey() !== ownerScope || isAppSessionBoundaryPending()) return;
      forgetSharedTaskAuthorization(input.deviceId, sessionId, placement.admissionId);
      void remoteAgentInvoker(placement.target, deps.remoteInvoke)([{
        op: 'direct-release', sessionId, generation: placement.admissionId,
      }], { beforeDispatch: assertSameOwner }).catch(() => undefined);
      await clearAgentNetStandbyPlacement(placement, sessionId, assertSameOwner)
        .catch(error => log.warn('could not clear unused standby task location', { error: String(error) }));
    };
    const releaseFailedDirectAllocation = async (generation: string | undefined, keepGrant = false): Promise<void> => {
      if (!sessionId || !generation) return;
      forgetSharedTaskAuthorization(input.deviceId, sessionId, generation);
      if (selectedDirectRoute?.standby) return;
      if (shareId && (selectedDirectRoute?.availability || cloudAllocation)) {
        await reportShareAvailabilityStatus(shareId, sessionId, generation, false).catch(() => undefined);
        return;
      }
      if (keepGrant) return;
      try {
        await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
          op: 'direct-release', sessionId, generation,
        }]);
      } catch (error) {
        log.warn('shared provider failed direct allocation release will expire', { error: String(error) });
      }
    };
    const handoffPlacement = switchToken ? standbyPlacement : undefined;
    const registerHistoricalRestoreSwitchRecovery = (error: unknown): void => {
      if (!opts.resumeSessionId || standbyPlacement || !shareId || !sessionId || !groupSwitch
        || initialAccessEpoch === undefined || attempt.signal.aborted
        || !canSwitchSharedHistoryOnRestoreFailure(error)) return;
      try { requireCurrent(); } catch { return; }
      const initialShare = findReceivedShare(shareId);
      if (initialShare?.status !== 'active'
        || providerShareAccessEpoch(shareId) !== initialAccessEpoch
        || getClientEndpoint('deviceLinkApiBaseUrl') !== initialEndpoint
        || getRemoteLinkCloseEpoch(input.deviceId) !== initialRouteCloseEpoch
        || (initialOwnerPeer && initialOwnerCloseEpoch !== undefined
          && getRemoteLinkCloseEpoch(initialOwnerPeer) !== initialOwnerCloseEpoch)) return;
      const shareIdentity = JSON.stringify([initialShare.memberId, initialShare.hostDeviceId, initialShare.providerId]);
      const recoveryIdentity = {};
      const pending = registerPendingRemoteStart(sessionId);
      let active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const dispose = () => {
        if (!active) return;
        active = false;
        if (timer) clearTimeout(timer);
        pending.signal.removeEventListener('abort', dispose);
        pending.dispose();
        if (liveDirectGuestSessions.get(sessionId)?.identity === recoveryIdentity) {
          liveDirectGuestSessions.delete(sessionId);
        }
      };
      const isCurrent = () => {
        const nowShare = findReceivedShare(shareId);
        if (active && !pending.signal.aborted && !isAppSessionBoundaryPending()
          && activeOwnerScopeKey() === ownerScope
          && getClientEndpoint('deviceLinkApiBaseUrl') === initialEndpoint
          && nowShare?.status === 'active'
          && JSON.stringify([nowShare.memberId, nowShare.hostDeviceId, nowShare.providerId]) === shareIdentity
          && providerShareAccessEpoch(shareId) === initialAccessEpoch
          && getRemoteLinkCloseEpoch(input.deviceId) === initialRouteCloseEpoch
          && (!initialOwnerPeer || initialOwnerCloseEpoch === undefined
            || getRemoteLinkCloseEpoch(initialOwnerPeer) === initialOwnerCloseEpoch)) {
          return true;
        }
        dispose();
        return false;
      };
      const recovery: DirectGuestRecovery = {
        ownerRoute: input.deviceId, isCurrent, dispose,
        async requestSwitch() {
          if (!isCurrent()) return undefined;
          const result = await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
            op: 'direct-switch', sessionId,
          }]);
          if (!isCurrent()) return undefined;
          const reply = result && typeof result === 'object'
            ? result as { token?: unknown } : null;
          return typeof reply?.token === 'string' ? reply.token : undefined;
        },
      };
      liveDirectGuestSessions.set(sessionId, { identity: recoveryIdentity,
        ...recovery, captureRecovery: () => isCurrent() ? recovery : null, failedStartCleanup: dispose });
      pending.signal.addEventListener('abort', dispose, { once: true });
      timer = setTimeout(dispose, 30_000);
      (timer as { unref?: () => void }).unref?.();
    };
    requireCurrent();
    if (input.agentKind === 'acp' && shareId) {
      if (initialOwnerPeer && (initialOwner?.hostDeviceOnline ?? initialOwner?.hostOnline)) {
        const closeEpoch = getRemoteLinkCloseEpoch(initialOwnerPeer);
        startupOwnerPeer = initialOwnerPeer;
        assertOwnerLinkCurrent = () => {
          if (getRemoteLinkCloseEpoch(initialOwnerPeer) !== closeEpoch) {
            throw new Error('[LINK_NOT_OPEN] shared owner link closed during startup');
          }
        };
        await renewSharedLink(initialOwnerPeer);
        requireCurrent();
      }
    } else if (poolPeer && initialOwner) {
      target = poolPeer;
      startupOwnerPeer = target;
      assertOwnerLinkCurrent = () => {
        if (poolUnavailable()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Shared pool executor is unavailable');
        if (!poolCurrent() || getRemoteLinkCloseEpoch(poolPeer) !== initialPoolCloseEpoch)
          throw new Error('[ACCESS_REVOKED] Shared pool route changed during startup');
      };
      requireCurrent();
      await renewSharedLink(poolPeer);
      requireCurrent();
    } else if (shareId && (opts.resumeSessionId || (standbyPlacement && !switchToken))) {
      if (!sessionId) throw new Error('[REMOTE_AGENT_INVALID] shared history requires its task identity');
      const allocationStartedAt = Date.now();
      const allocationStartedMonotonic = performance.now();
      const parentRemainingMs = readStartupRecoveryRemainingMs(input.options);
      const parentDeadlineAt = parentRemainingMs !== undefined
        ? allocationStartedMonotonic + parentRemainingMs
        : undefined;
      requireCurrent();
      let history: Awaited<ReturnType<typeof authorizeSharedTaskHistory>>;
      try {
        history = await authorizeSharedTaskHistory(input.deviceId, sessionId, agentKind, opts.model,
          attempt.signal, standbyPlacement ?? null, parentDeadlineAt);
      } catch (error) {
        registerHistoricalRestoreSwitchRecovery(error);
        throw error;
      }
      if (attempt.signal.aborted) void releaseFailedDirectAllocation(history.generation);
      requireCurrent();
      const authorization = reissuedHistory ? { ...history, reused: false } : history;
      target = authorization.target;
      const taskKey = `${shareId}:${sessionId}`;
      directTasks.delete(taskKey);
      if (authorization.direct) directTasks.set(taskKey, { target, availability: authorization.availability, standby: authorization.standby, agentKind: agentKind, model: opts.model,
        directStatusBatch: authorization.directStatusBatch,
        ...(authorization.reused ? { reused: true } : {}),
        accessEpoch: providerShareAccessEpoch(shareId),
        until: Math.min(allocationStartedAt + 25 * 60_000, authorization.authorizedUntil ?? Infinity),
        authorizedUntil: authorization.authorizedUntil ?? allocationStartedAt + 29 * 60_000,
        leaseDeadline: authorization.leaseDeadline ?? allocationStartedMonotonic + 30 * 60_000,
        wallDeadline: authorization.wallDeadline ?? allocationStartedAt + 30 * 60_000,
        renewAt: authorization.renewAt ?? allocationStartedAt + 20 * 60_000,
        ...(authorization.generation ? { generation: authorization.generation } : {}) });
      selectedDirectRoute = directTasks.get(taskKey);
      if (authorization.standby) {
        const authorized = captureSharedTaskAuthorizationCheck(input.deviceId, sessionId, agentKind, opts.model, target);
        startupOwnerPeer = target;
        assertOwnerLinkCurrent = () => {
          if (!authorized?.()) throw new Error('[ACCESS_REVOKED] Shared standby permission changed during startup');
        };
      }
    } else if (!skipDirect && shareId && sessionId && !deps.isGroupAssigned?.(sessionId) && !switchToken
      && findReceivedShareForExecution(shareId)?.status === 'active') {
      const taskKey = `${shareId}:${sessionId}`;
      const cached = directTasks.get(taskKey);
      const cachedOwner = cached && !cached.linkedShareExecutor && !cached.linkedShareExecutorRequested && !cached.availability
        && hasLinkedProviderShareGuest(shareId) ? findReceivedShare(shareId) : null;
      const shouldUpgradeCached = Boolean(cachedOwner?.status === 'active' && (cachedOwner.hostDeviceOnline ?? cachedOwner.hostOnline));
      if (cached && !shouldUpgradeCached && cached.accessEpoch === providerShareAccessEpoch(shareId) && cached.until > Date.now()
        && cached.wallDeadline > Date.now() && cached.leaseDeadline > performance.now() && cached.agentKind === agentKind && cached.model === opts.model) {
        try {
          await RemoteAgentRunClient.caps(remoteAgentInvoker(cached.target, deps.remoteInvoke));
          requireCurrent();
          if (cached.leaseDeadline <= performance.now()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has expired');
          selectedDirectRoute = cached;
          target = cached.target;
        } catch {
          requireCurrent();
          directTasks.delete(taskKey);
        }
      }
      if (target === input.deviceId) {
        directTasks.delete(taskKey);
        const pinned = await lookupShareAvailability(shareId, sessionId);
        requireCurrent();
        const liveOwner = findReceivedShare(shareId);
        const owner = liveOwner ?? findReceivedShareForExecution(shareId);
        cloudAllocation = !!pinned || !liveOwner || (liveOwner.hostDeviceOnline ?? liveOwner.hostOnline) === false;
        const usePreparedExecutor = async (): Promise<boolean> => {
          if (pinned || !owner || owner.status !== 'active' || !initialOwnerPeer) return false;
          const epoch = providerShareAccessEpoch(shareId);
          const candidates = [...standbySources].reverse();
          let full: unknown;
          for (const [key, source] of candidates) {
            if (source.scope !== ownerScope || source.wallDeadline <= Date.now() || source.leaseDeadline <= performance.now()
              || getRemoteLinkCloseEpoch(source.target) !== source.closeEpoch) { standbySources.delete(key); continue; }
            if (source.shareId !== shareId || source.memberId !== owner.memberId || source.ownerDeviceId !== owner.hostDeviceId
              || source.accessEpoch !== epoch || source.model !== opts.model || source.agentKind !== agentKind
              || source.ownerCloseEpoch !== initialOwnerCloseEpoch || source.sourceSessionId === sessionId) continue;
            const current = () => {
              requireCurrent();
              if (getRemoteLinkCloseEpoch(initialOwnerPeer) !== initialOwnerCloseEpoch
                || getRemoteLinkCloseEpoch(source.target) !== source.closeEpoch) {
                throw new Error('[ACCESS_REVOKED] Shared standby connection changed');
              }
            };
            current();
            const wall = Date.now(), mono = performance.now();
            const admissionId = randomUUID();
            let value: unknown;
            try {
              value = await remoteAgentInvoker(source.target, deps.remoteInvoke)([{
                op: 'standby-admit', sourceSessionId: source.sourceSessionId, sessionId, admissionId, agentKind: agentKind, model: opts.model,
              }], { beforeDispatch: current });
            } catch (error) {
              current();
              const { code } = remoteAgentErrorFrom(error, 'UNKNOWN');
              if (code === 'REMOTE_AGENT_BUSY') full = error;
              if (code === 'ACCESS_REVOKED' || code === 'FORBIDDEN') {
                standbySources.delete(key);
                continue;
              }
              if (['REMOTE_AGENT_BUSY', 'REMOTE_AGENT_UNAVAILABLE', 'REMOTE_AGENT_UNSUPPORTED', 'DEVICE_OFFLINE', 'NOT_CONNECTED']
                .includes(code ?? '')) continue;
              throw error;
            }
            const placement = { shareId, memberId: source.memberId, ownerDeviceId: source.ownerDeviceId,
              target: source.target, admissionId };
            let leaseDeadline: number, wallDeadline: number;
            try {
              current();
              const generation = (value as { generation?: unknown } | null)?.generation;
              leaseDeadline = Math.min(source.leaseDeadline, sharedTaskLeaseDeadline(value, mono) ?? mono);
              wallDeadline = Math.min(source.wallDeadline, wall + leaseDeadline - mono);
              if (generation !== admissionId || leaseDeadline <= performance.now() || wallDeadline <= Date.now()) {
                throw new Error('[REMOTE_AGENT_UNAVAILABLE] Shared standby authorization is unavailable');
              }
              await rememberAgentNetStandbyPlacement(placement, sessionId, current);
              current();
            } catch (error) {
              await abandonPreparedAdmission(placement);
              throw error;
            }
            preparedAdmission = placement;
            target = source.target;
            startupOwnerPeer = source.target;
            assertOwnerLinkCurrent = () => {
              if (getRemoteLinkCloseEpoch(source.target) !== source.closeEpoch
                || getRemoteLinkCloseEpoch(initialOwnerPeer) !== initialOwnerCloseEpoch) {
                throw new Error('[ACCESS_REVOKED] Shared standby connection changed');
              }
            };
            cloudAllocation = false;
            selectedDirectRoute = { target, agentKind: agentKind, model: opts.model, reused: true, standby: true,
              until: wallDeadline, authorizedUntil: wallDeadline, leaseDeadline, wallDeadline,
              renewAt: wall + (leaseDeadline - mono) * 2 / 3,
              accessEpoch: epoch, generation: admissionId };
            directTasks.set(taskKey, selectedDirectRoute);
            rememberSharedTaskAuthorization(input.deviceId, sessionId, agentKind, opts.model,
              { ...selectedDirectRoute, direct: true });
            return true;
          }
          if (full) throw full;
          return false;
        };
        if (cloudAllocation && owner?.standbyOnline === undefined && !pinned) {
          if (!await usePreparedExecutor()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] No prepared shared executor is reachable');
        }
        if (target === input.deviceId && !cloudAllocation && owner?.hostDeviceId && (owner.hostDeviceOnline ?? owner.hostOnline)) {
          const ownerPeer = receivedHostPeer(owner);
          const closeEpoch = getRemoteLinkCloseEpoch(ownerPeer);
          startupOwnerPeer = ownerPeer;
          assertOwnerLinkCurrent = () => {
            if (getRemoteLinkCloseEpoch(ownerPeer) !== closeEpoch) {
              throw new Error('[LINK_NOT_OPEN] shared owner link closed during startup');
            }
          };
          try { await renewSharedLink(ownerPeer); }
          catch (error) {
            requireCurrent();
            if (!isTemporaryProviderMetadataFailure(error)) throw error;
            if (owner.standbyOnline !== undefined) cloudAllocation = true;
            else {
              assertOwnerLinkCurrent = undefined;
              startupOwnerPeer = undefined;
              if (!await usePreparedExecutor()) throw error;
            }
          }
          requireCurrent();
        }
        let authorizingPrepared = false;
        if (target === input.deviceId) try {
          const allocationStartedAt = Date.now();
          const allocationStartedMonotonic = performance.now();
          const availability = cloudAllocation;
          const requestedLinkedExecutor = !availability && hasLinkedProviderShareGuest(shareId);
          const allocation = availability
            ? await allocateShareAvailability(shareId, sessionId, agentKind, opts.model)
            : await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
              op: 'allocate', agentKind: agentKind, model: opts.model, sessionId, prepareStandby: true,
              ...(requestedLinkedExecutor ? { linkedShareExecutor: true as const } : {}),
            }]);
          let row = allocation && typeof allocation === 'object'
            ? allocation as { deviceId?: unknown; generation?: unknown; directStatusBatch?: unknown; standby?: unknown;
              standbyRetry?: unknown; canPrepareStandby?: unknown; linkedShareExecutor?: unknown } : null;
          if (attempt.signal.aborted) {
            const generation = typeof row?.generation === 'string' && DIRECT_GRANT_ID.test(row.generation) ? row.generation : undefined;
            void releaseFailedDirectAllocation(generation);
            requireCurrent();
          }
          if (row?.standbyRetry === true && !availability) {
            requireCurrent();
            assertOwnerLinkCurrent = undefined;
            startupOwnerPeer = undefined;
            authorizingPrepared = true;
            if (!await usePreparedExecutor()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] No prepared shared executor is reachable');
            row = null;
          }
          if (row?.canPrepareStandby === true && owner && initialOwnerPeer && initialOwnerCloseEpoch !== undefined) {
            const excludeExecutorDeviceId = typeof row.deviceId === 'string' ? row.deviceId : undefined;
            const accessEpoch = providerShareAccessEpoch(shareId);
            prepareStandby = async () => {
              const key = JSON.stringify([ownerScope, shareId, agentKind, opts.model]);
              if ((standbyPreparationAt.get(key) ?? 0) > performance.now()) return;
              const current = () => {
                requireCurrent();
                if (providerShareAccessEpoch(shareId) !== accessEpoch
                  || getRemoteLinkCloseEpoch(initialOwnerPeer) !== initialOwnerCloseEpoch) {
                  throw new Error('[ACCESS_REVOKED] Shared standby preparation is no longer current');
                }
              };
              current();
              if (standbyPreparationAt.size >= 512) standbyPreparationAt.delete(standbyPreparationAt.keys().next().value!);
              standbyPreparationAt.set(key, performance.now() + 5 * 60_000);
              const sourceSessionId = randomUUID(), mono = performance.now(), wall = Date.now();
              const value = await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
                op: 'standby-prepare', agentKind: agentKind, model: opts.model, sessionId: sourceSessionId, excludeExecutorDeviceId,
                ...(hasLinkedProviderShareGuest(shareId) ? { linkedShareExecutor: true as const } : {}),
              }], { beforeDispatch: current });
              current();
              const prepared = value as { deviceId?: unknown; standby?: unknown; linkedShareExecutor?: unknown } | null;
              if (prepared?.standby !== true || typeof prepared.deviceId !== 'string'
                || prepared.deviceId === owner.hostDeviceId || prepared.deviceId === excludeExecutorDeviceId) return;
              const leaseDeadline = sharedTaskLeaseDeadline(value, mono) ?? mono;
              if (leaseDeadline <= performance.now()) return;
              if (prepared.linkedShareExecutor === true) {
                noteLinkedProviderShareExecutor(shareId, prepared.deviceId, wall + leaseDeadline - mono);
              }
              const executor = providerShareHostPeer(shareId, prepared.deviceId);
              standbyPreparationAt.set(key, Math.max(performance.now() + 60_000, leaseDeadline - 5 * 60_000));
              rememberStandbySource({ scope: ownerScope, shareId, memberId: owner.memberId, ownerDeviceId: owner.hostDeviceId,
                accessEpoch, target: executor, closeEpoch: getRemoteLinkCloseEpoch(executor), ownerCloseEpoch: initialOwnerCloseEpoch,
                sourceSessionId, agentKind: agentKind, model: opts.model, leaseDeadline, wallDeadline: wall + leaseDeadline - mono });
            };
            if (row.deviceId === undefined) row = null;
          }
          if (row) {
            let proposed: string;
            const generation = typeof row.generation === 'string' && DIRECT_GRANT_ID.test(row.generation)
              ? row.generation : undefined;
            let leaseDeadline: number;
            try {
              if (typeof row.deviceId !== 'string') throw new Error('[REMOTE_AGENT_INVALID] invalid shared executor');
              proposed = providerShareHostPeer(shareId, row.deviceId);
              leaseDeadline = sharedTaskLeaseDeadline(allocation, allocationStartedMonotonic) ?? allocationStartedMonotonic + 30 * 60_000;
              if (row.linkedShareExecutor === true) {
                noteLinkedProviderShareExecutor(shareId, row.deviceId,
                  allocationStartedAt + Math.max(0, leaseDeadline - allocationStartedMonotonic));
              }
              const releaseProbe = trackActiveSharedTaskProbe(proposed);
              let caps: Awaited<ReturnType<typeof RemoteAgentRunClient.caps>>;
              try {
                await renewSharedLink(proposed);
                requireCurrent();
                caps = await RemoteAgentRunClient.caps(remoteAgentInvoker(proposed, deps.remoteInvoke));
              } finally {
                releaseProbe();
              }
              requireCurrent();
              if (!caps.directGuestExecution || !caps.agents.some(agent => agent.kind === agentKind && agent.available)) {
                throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] shared executor cannot accept this task');
              }
              if (leaseDeadline <= performance.now()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has expired');
            }
            catch (error) {
              void releaseFailedDirectAllocation(generation);
              throw error;
            }
            target = proposed;
            for (const [key, route] of directTasks) if (route.until <= Date.now()) directTasks.delete(key);
            if (directTasks.size >= 512) directTasks.delete(directTasks.keys().next().value!);
            directTasks.set(taskKey, { target, agentKind: agentKind, model: opts.model, availability,
              directStatusBatch: row?.directStatusBatch === true,
              ...(row.linkedShareExecutor === true ? { linkedShareExecutor: true } : {}),
              ...(requestedLinkedExecutor ? { linkedShareExecutorRequested: true } : {}),
              accessEpoch: providerShareAccessEpoch(shareId),
              until: allocationStartedAt + 25 * 60_000,
              authorizedUntil: allocationStartedAt + 29 * 60_000,
              leaseDeadline,
              wallDeadline: allocationStartedAt + leaseDeadline - allocationStartedMonotonic,
              renewAt: allocationStartedAt + Math.min(20 * 60_000, (leaseDeadline - allocationStartedMonotonic) * 2 / 3),
              ...(generation ? { generation } : {}) });
            selectedDirectRoute = directTasks.get(taskKey);
            if (row.standby === true && owner && !availability && selectedDirectRoute && initialOwnerCloseEpoch !== undefined) {
              rememberStandbySource({
                scope: ownerScope, shareId, memberId: owner.memberId, ownerDeviceId: owner.hostDeviceId,
                accessEpoch: providerShareAccessEpoch(shareId), target, closeEpoch: getRemoteLinkCloseEpoch(target),
                ownerCloseEpoch: initialOwnerCloseEpoch, sourceSessionId: sessionId, agentKind: agentKind, model: opts.model,
                leaseDeadline, wallDeadline: selectedDirectRoute.wallDeadline,
              });
            }
          }
        } catch (error) {
          requireCurrent();
          if (cloudAllocation || authorizingPrepared) throw error;
          log.warn('shared provider direct executor unavailable; using group owner', { error: String(error) });
        }
      }
    }
    requireCurrent();
    const poller = pollerFor(target);
    const directIdentity = {};
    let reconnectAuthorization: ((isCurrent: () => boolean, options?: { force?: boolean }) => Promise<void>) | undefined;
    let canRecoverAuthorization: (() => boolean) | undefined;
    if (shareId && sessionId && target !== input.deviceId) {
      liveDirectGuestSessions.set(sessionId, {
        identity: directIdentity,
        ownerRoute: input.deviceId,
        target,
        usesGrant: (ownerRoute, executor, model) => ownerRoute === input.deviceId && executor === target && model === opts.model
          && Date.now() < wallDeadline && performance.now() < leaseDeadline
          && activeOwnerScopeKey() === ownerScope && !isAppSessionBoundaryPending()
          && findReceivedShareForExecution(shareId, { existingLease: true })?.status === 'active'
          && providerShareAccessEpoch(shareId) === initialAccessEpoch,
        async requestSwitch() {
          const result = await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{ op: 'direct-switch', sessionId }]);
          const token = result && typeof result === 'object' ? (result as { token?: unknown }).token : undefined;
          return typeof token === 'string' ? token : undefined;
        },
      });
    }
    const clearDirectIdentity = () => {
      if (sessionId && liveDirectGuestSessions.get(sessionId)?.identity === directIdentity) {
        liveDirectGuestSessions.delete(sessionId);
      }
    };
    const openingDirectGeneration = selectedDirectRoute?.generation;
    const openingDirectRoute = selectedDirectRoute;
    const startupAuthorization = opts.resumeSessionId && sessionId && openingDirectRoute
      ? captureSharedTaskAuthorizationCheck(input.deviceId, sessionId, agentKind, opts.model, target) : null;
    let reusedHistory = openingDirectRoute?.reused === true;
    let leaseDeadline = openingDirectRoute?.leaseDeadline ?? performance.now();
    let wallDeadline = openingDirectRoute?.wallDeadline ?? Date.now();
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    const startupAbort = attempt;
    let expireLive: ((reason: SharedAccessTeardown['sharedAccessEnd']) => void) | undefined;
    function armLeaseExpiry(): void {
      if (expiryTimer) clearTimeout(expiryTimer);
      const expire = () => {
        if (Date.now() < wallDeadline && performance.now() < leaseDeadline) { armLeaseExpiry(); return; }
        startupAbort.abort(new Error('[REMOTE_AGENT_EXPIRED] shared task authorization has expired'));
        expireLive?.('shared-grant-expired');
      };
      const remaining = Math.min(wallDeadline - Date.now(), leaseDeadline - performance.now());
      if (remaining <= 0) { expire(); return; }
      expiryTimer = setTimeout(expire, remaining);
      (expiryTimer as { unref?: () => void }).unref?.();
    }
    if (openingDirectRoute) armLeaseExpiry();
    const assertLeaseAlive = () => {
      if (Date.now() >= wallDeadline || performance.now() >= leaseDeadline) {
        armLeaseExpiry();
        throw new Error('[REMOTE_AGENT_EXPIRED] shared task authorization has expired');
      }
    };
    const webFetch = deps.webFetch && shared ? deps.webFetch : undefined;
    const collect = { skipCredentials: shared };
    let cancelPreparedHandle: (() => void) | undefined;
    let preparedCleanup: Promise<void> | undefined;
    let restartedHistory = false;
    const recheckStartup = () => {
      try { requireCurrent(); }
      catch (error) { attempt.abort(error instanceof Error ? error : new Error(String(error))); }
    };
    const offStartupPermission = initialShareId ? onProviderShareReceivedChanged(recheckStartup) : undefined;
    const offStartupLink = startupOwnerPeer ? onRemoteLinkClosed(startupOwnerPeer, recheckStartup) : undefined;
    const offStandbyOwner = openingDirectRoute?.standby && initialOwnerPeer && initialOwnerPeer !== startupOwnerPeer
      ? onRemoteLinkClosed(initialOwnerPeer, recheckStartup) : undefined;
    const runTarget = target === input.deviceId && initialOwnerPeer ? initialOwnerPeer : target;
    if (pinned && runTarget !== pinned.target) {
      throw new Error('[REMOTE_AGENT_HISTORY_UNAVAILABLE] The original remote conversation moved to another device.');
    }
    const handle = await startRemoteAgentSession(input.agentKind, opts, {
      readProviderGroupBinding: id => readProviderGroupBinding(id),
      ...(!shared ? { runtimeSelectionDeviceId: input.deviceId } : {}),
      startupSignal: attempt.signal,
      ...(pinned ? { requiredNativeSessionId: pinned.nativeId } : {}),
      assertStartupCurrent: requireCurrent,
      ...(preparedAdmission ? { onStartupOpenRequest: () => { standbyOpenRequested = true; } } : {}),
      nativeHistoryBackup: !shared && !isProviderSharePeer(target) && !opts[LOCAL_AGENT_CLIENT],
      ...(opts[LOCAL_AGENT_CLIENT] || !sessionId ? {} : {
        remoteRunRecovery: deps.onRemoteRunEnded !== undefined,
        onReadInterrupted: (runId, position, nativeId, projection) => {
          const reason = shared && (!shareId || !shareIdentity || runTarget === input.deviceId)
            ? 'unverified-share-route' : !deps.onRemoteReadInterrupted ? 'unwired-recovery' : undefined;
          if (reason) {
            log.info('remote read recovery declined', {
              sessionRef: sessionId.slice(0, 8), runRef: runId.slice(0, 8), reason,
            });
            return false;
          }
          return deps.onRemoteReadInterrupted?.(sessionId, {
            ...position, runId, nativeId, target: runTarget, deviceId: input.deviceId, shareIdentity,
          }, projection) === true;
        },
        onRunEnded: (runId: string, nativeId: string) => {
          if (shared) {
            const sameOwner = activeOwnerScopeKey() === ownerScope && !isAppSessionBoundaryPending();
            const currentShare = shareId && sameOwner ? findReceivedShare(shareId, { retainUnavailable: true }) : null;
            const currentPoolTarget = poolIdentity ? poolTargetByResourceId(poolIdentity.resourceId) : undefined;
            const poolIdentityCurrent = !!currentPoolTarget && !!currentShare && !!initialOwner
              && currentPoolTarget.hostDeviceId === poolIdentity!.hostDeviceId && currentPoolTarget.memberId === poolIdentity!.memberId
              && currentShare.status === 'active' && currentShare.memberId === initialOwner.memberId
              && (poolTargetFor(currentShare)?.shareHostDeviceId ?? currentShare.hostDeviceId) === currentPoolTarget.shareHostDeviceId
              && (poolTargetFor(currentShare)?.shareProviderId ?? currentShare.providerId) === currentPoolTarget.shareProviderId;
            const currentIdentity = currentShare ? remoteReadShareIdentity(poolIdentity && poolIdentityCurrent
              ? { ...currentShare, hostDeviceId: poolIdentity.hostDeviceId, providerId: poolIdentity.providerId, status: 'active' }
              : currentShare) : undefined;
            const currentAccessEpoch = shareId && sameOwner ? providerShareAccessEpoch(shareId) : undefined;
            const executor = parseProviderSharePeer(runTarget);
            let removed = false;
            if (shareId && sameOwner) {
              try { assertReceivedShareNotRemoved(shareId); } catch { removed = true; }
              removed ||= isReceivedShareExplicitlyLeft(shareId)
                || (currentShare === null && getConfirmedReceivedShareIds()?.has(shareId) === false);
            }
            let reason: string | undefined;
            if (!shareId || !initialOwner || !shareIdentity || executor?.role !== 'host' || logicalPoolShare(executor.shareId) !== shareId) {
              reason = 'unverified-share-route';
            } else if (!sameOwner) {
              reason = 'account-changed';
            } else if (removed) {
              reason = 'share-removed';
            } else if (currentShare && currentShare.status !== 'active') {
              reason = 'share-inactive';
            } else if (currentShare && currentIdentity !== shareIdentity) {
              if (currentShare.memberId !== initialOwner.memberId) reason = 'share-member-changed';
              else if (currentShare.hostDeviceId !== initialOwner.hostDeviceId) reason = 'share-host-changed';
              else if (currentShare.providerId !== initialOwner.providerId) reason = 'share-provider-changed';
              else reason = 'share-identity-changed';
            }
            if (reason || currentAccessEpoch !== initialAccessEpoch) {
              log.info(reason ? 'remote run recovery declined' : 'remote run recovery checking share after access epoch changed', {
                sessionRef: sessionId.slice(0, 8),
                runRef: runId.slice(0, 8),
                reason,
                sameOwner,
                originalEpoch: initialAccessEpoch,
                currentEpoch: currentAccessEpoch,
                originalIdentity: shareIdentity?.slice(0, 12),
                currentIdentity: currentIdentity?.slice(0, 12),
                originalShareStatus: initialOwner?.status,
                currentShareStatus: currentShare?.status,
                executorRef: executor?.deviceId.slice(0, 8),
                originalShareHostRef: initialOwner?.hostDeviceId.slice(0, 8),
                currentShareHostRef: currentShare?.hostDeviceId.slice(0, 8),
                originalMemberRef: initialOwner?.memberId?.slice(0, 8),
                currentMemberRef: currentShare?.memberId?.slice(0, 8),
              });
            }
            if (reason) return false;
          }
          return deps.onRemoteRunEnded?.(sessionId, {
            runId, cursor: 0, nativeId, target: runTarget, deviceId: input.deviceId, shareIdentity,
          }) ?? false;
        },
        onReadRestored: (runId: string) => deps.onRemoteReadRestored?.(sessionId, runId),
      }),
      recoverSharedReconnect: shared && target === input.deviceId,
      ...(shared ? { commandShareId: input.deviceId } : {}),
      sendDiagnosticHop: shared
        ? (selectedDirectRoute ? 'local-to-executor' : 'local-to-host')
        : undefined,
      canRecoverAuthorization: () => canRecoverAuthorization?.() ?? false,
      reconnectAuthorization: (isCurrent, options) => reconnectAuthorization?.(isCurrent, options) ?? Promise.resolve(),
      onTaskGrantRenewable: (renewable) => { grantRenewable = renewable; },
      registerActiveTurnCheck: (check) => { hasActiveTurn = check; },
      readImageDeliveryEpoch: deps.readImageDeliveryEpoch,
      attachmentPreservation: deps.attachmentPreservation,
      attachmentStorageRoots: deps.attachmentStorageRoots,
      ...(deps.ensureWorktreeReady ? { ensureWorktreeReady: deps.ensureWorktreeReady } : {}),
      ...(deps.backgroundContinuation
        ? {
            backgroundContinuation: {
              dispatch: async (req) => {
                const targetContinuation = deps.backgroundContinuation?.();
                if (!targetContinuation) return { ok: false };
                return targetContinuation.dispatch(req);
              },
              cancelQueued: (sid, cid) => deps.backgroundContinuation?.()?.cancelQueued?.(sid, cid) ?? false,
              isDelivering: (sid, cid) => deps.backgroundContinuation?.()?.isDelivering?.(sid, cid) ?? false,
            },
            ...(deps.backgroundCommandWork
              ? {
                  backgroundCommandWork: (sid: string, reporterId: string, working: boolean) =>
                    deps.backgroundCommandWork?.(sid, reporterId, working),
                }
              : {}),
          }
        : {}),
      ...(deps.onRemotePluginEngineReset
        ? { onRemotePluginEngineReset: (sid: string) => deps.onRemotePluginEngineReset?.(sid) }
        : {}),
      ...(deps.listPluginEngineSkills ? { listPluginEngineSkills: deps.listPluginEngineSkills } : {}),
      invoke: poller.invoke,
      poller,
      pool: poolFor(target),
      rgPath: deps.rgPath(),
      codexPath: () => deps.codexPath?.(),
      ...(pluginGroupAssigned && target === input.deviceId && !handoffPlacement ? { groupAssigned: true } : {}),
      ...(target !== input.deviceId
        || (!handoffPlacement && (opts[LOCAL_AGENT_CLIENT]?.groupAssigned
          || (!pluginEngine && sessionId && deps.isGroupAssigned?.(sessionId))))
        ? { groupAssigned: true } : {}),
      ...(groupSwitch && sessionId
        ? {
            groupSwitch: {
              ...(switchToken ? { token: switchToken, trace: groupSwitch.traceForOpen?.(sessionId, switchToken) } : {}),
              ...(handoffPlacement ? { requireToken: true as const } : {}),
              offer: (token, trace) => groupSwitch.offer(sessionId, token, trace),
              takeNewRound: () => groupSwitch.takeNewRound?.(sessionId) ?? false,
            },
          }
        : {}),
      ...(webFetch ? { webFetch } : {}),
      ...(shared
        ? {
            credentialConsent: {
              description: (ownerName?: string) =>
                deps.sharedProviderCredentialNotice?.(ownerName) ?? sharedProviderCredentialFallbackNotice(ownerName),
              skip: () => deps.skipSharedProviderCredentialConsent?.(input.deviceId) === true,
              ...(deps.sharedProviderCredentialTrustInfo
                ? { trustInfo: () => deps.sharedProviderCredentialTrustInfo?.(input.deviceId) ?? null }
                : {}),
              ...(deps.trustSharedProviderCredentialConsent
                ? { trust: () => deps.trustSharedProviderCredentialConsent!(input.deviceId) }
                : {}),
              ...(sessionId ? { grant: credentialGrantFor(sessionId, input.deviceId) } : {}),
            },
          }
        : {}),
      prepareMcp: async ({ kind, opts: startOpts, vendorOptions }): Promise<PreparedRemoteMcp> => {
        const client = startOpts[LOCAL_AGENT_CLIENT];
        if (client) return {
          servers: new Map([[client.mcpName ?? 'client', { url: client.url, headers: { authorization: `Bearer ${client.token}` } }]]),
          dispose() {},
        };
        const providers = deps.mcpProviders();
        const extra = await deps.prepareMcpBridge(providers, deps.logger, {
          agentKind: kind,
          sessionId: startOpts.sessionId,
          ...(startOpts.sessionInstanceId ? { sessionInstanceId: startOpts.sessionInstanceId } : {}),
          workingDir: startOpts.workingDir,
          ...(startOpts.makerMemoryScopeKey ? { memoryScopeKey: startOpts.makerMemoryScopeKey } : {}),
          memoryEnabled: startOpts.makerMemoryEnabled === true,
          ...(shared ? { memoryProjectOnly: true, isMemoryAccessAllowed: sharedTrusted } : {}),
          ...(isolatedBotProfile(startOpts.botRuntimeProfile)?.mcpPolicy ? { botMcpPolicy: isolatedBotProfile(startOpts.botRuntimeProfile)!.mcpPolicy } : {}),
          vendorOptions,
          mcpCallerKind: 'root',
          mcpCallerAttested: true,
          ...(input.agentKind === 'acp' ? { recordMcpToolResults: true } : {}),
        });
        const customMcpServerNames = new Set(
          providers
            .filter(p => p.remoteCustomMcp === true && !['cindy', 'cindy_memory', 'cindy_group_history', 'cindy_project'].includes(p.name))
            .map(p => p.name),
        );
        return {
          servers: mcpTargets(extra),
          ...(customMcpServerNames.size ? { customMcpServerNames } : {}),
          dispose: () => extra?.disposeSessionCtx?.(),
          closeSessionInstance: () => extra?.closeSessionInstance?.(),
          ...(extra?.takeMcpToolResult ? { takeMcpToolResult: extra.takeMcpToolResult } : {}),
        };
      },
      capture: ({ kind, opts: startOpts }): ExecutorCaptureHooks | undefined => {
        if (startOpts[LOCAL_AGENT_CLIENT]) return undefined;
        if (kind === 'codex' || !startOpts.sessionId) return undefined;
        const sessionId = startOpts.sessionId;
        const provider = kind;
        return {
          beforeWrite: (targetPath) => deps.captureKnownFileBefore({ sessionId, provider, cwd: startOpts.workingDir, targetPath }),
          noteOpaqueWrite: () => deps.noteOpaqueTurnChange({ sessionId, provider, cwd: startOpts.workingDir }),
        };
      },
      collectProjectFiles: async (workingDir) => {
        const disabledSkillPaths = isolatedBot
          ? undefined
          : [...(await deps.disabledSkillPaths?.(agentKind) ?? [])];
        return collectProjectInstructionFiles(workingDir, {
          ...collect,
          ...(disabledSkillPaths?.length ? { disabledSkillPaths } : {}),
        });
      },
      collectAncestorFiles: agentKind === 'codex'
        ? undefined
        : (workingDir) => collectAncestorInstructionFiles(workingDir, collect),
      ...(agentKind === 'codex' ? { collectAncestorMarkers } : {}),
      collectPersonal: async (kind, projectFiles, agent) => {
        const disabledSkillPaths = [...(await deps.disabledSkillPaths?.(kind) ?? [])];
        let managedSkills: LocalManagedSkill[] | undefined;
        if (deps.managedSkills) {
          try {
            const taskId = opts.botRuntimeProfile || opts.remoteHostId || opts.reviewMode || opts[LOCAL_AGENT_CLIENT] ? undefined : sessionId;
            managedSkills = resolveAllowedManagedSkills(
              await deps.managedSkills(taskId),
              snapshotManagedSkillGrants(isolatedBot?.skillPolicy),
              disabledSkillPaths,
            ).flatMap((skill) => skill.path ? [{ command: skill.claudeCommandName, dir: path.dirname(skill.path) }] : []);
          } catch (error) {
            log.warn('remote agent: managed skills unavailable; the agent computer keeps its own', { error: String(error) });
          }
        }
        return collectPersonalConfig(kind, projectFiles, {
          ...collect,
          workingDir: opts.workingDir,
          ...(isolatedBot ? {} : { disabledSkillPaths }),
          ...(managedSkills ? { managedSkills } : {}),
          ...(managedSkills && agent?.managedSkillDigests ? { agentDigests: agent.managedSkillDigests } : {}),
        });
      },
      collectImports: (imports) => collectInstructionImports(imports, collect),
      isGitRepo,
      ...(deps.extractPdfText ? { extractPdfText: deps.extractPdfText } : {}),
      ...(deps.readTaskMedia ? { readTaskMedia: deps.readTaskMedia } : {}),
      mapEvent: kind => {
        const map = (deps.mapEvent ?? remoteAgentEventMapper)(kind);
        if (kind !== 'codex' || !sessionId || !initialShareId || initialAccessEpoch === undefined) return map;
        return event => {
          const mapped = map?.(event) ?? event;
          return mapped.type === 'done' && activeOwnerScopeKey() === ownerScope && !isAppSessionBoundaryPending()
            && providerShareAccessEpoch(initialShareId) === initialAccessEpoch
            ? acceptSharedTurnValue(mapped, sessionId, input.deviceId) : mapped;
        };
      },
      newId: randomUUID,
      log: {
        debug: (message, fields) => startupLog.debug(message, fields),
        info: (message, fields) => log.info(message, fields),
        warn: (message, fields) => log.warn(message, fields),
      },
    }).finally(() => {
      offStartupPermission?.();
      offStartupLink?.();
      offStandbyOwner?.();
    }).then(async handle => {
      const closePrepared = () => preparedCleanup ??= handle.close({ reason: 'account-boundary' });
      cancelPreparedHandle = () => { void closePrepared().catch(() => undefined); };
      attempt.signal.addEventListener('abort', cancelPreparedHandle, { once: true });
      if (startupAbort.signal.aborted) {
        await closePrepared();
        throw startupAbort.signal.reason;
      }
      return handle;
    }).catch(async (error: unknown) => {
      if (cancelPreparedHandle) attempt.signal.removeEventListener('abort', cancelPreparedHandle);
      if (expiryTimer) clearTimeout(expiryTimer);
      const ownsDirectIdentity = !!sessionId
        && liveDirectGuestSessions.get(sessionId)?.identity === directIdentity;
      if (pinned) throw error;
      if (target !== input.deviceId && shareId && sessionId && !poolPeer) {
        if ((opts.resumeSessionId || standbyPlacement) && recoverLostHistoryGrant && !startupAbort.signal.aborted
          && isSharedTaskAuthorizationDenied(error)) {
          const original = parseProviderSharePeer(target);
          if (original?.role === 'host') {
            requireCurrent();
            clearDirectIdentity();
            let reauthorized: Awaited<ReturnType<typeof authorizeSharedTaskExecutor>>;
            try {
              reauthorized = await authorizeSharedTaskExecutor(input.deviceId, sessionId,
                agentKind, opts.model, original.deviceId, false, attempt.signal,
                openingDirectRoute?.reused ? { ...openingDirectRoute, direct: true } : undefined);
            } catch (reauthError) {
              const taskKey = `${shareId}:${sessionId}`;
              if (directTasks.get(taskKey) === openingDirectRoute) directTasks.delete(taskKey);
              registerHistoricalRestoreSwitchRecovery(reauthError);
              throw reauthError;
            }
            if (!reauthorized.direct || reauthorized.target !== target) throw error;
            requireCurrent();
            restartedHistory = true;
            return startAttempt(input, false, attempt, false, !reauthorized.reused);
          }
        }
        const taskKey = `${shareId}:${sessionId}`;
        const failed = directTasks.get(taskKey);
        if (opts.resumeSessionId && groupSwitch && ownsDirectIdentity && openingDirectRoute && openingDirectGeneration
          && !openingDirectRoute.availability && !cloudAllocation && !startupAbort.signal.aborted
          && confirmedStoppedStartup(error)
          && decideProviderGroupFailure({ ...error.info, message: error.message }, 'start').action === 'switch') {
          requireCurrent();
          const authorized = startupAuthorization;
          if (authorized?.()) {
            const pending = registerPendingRemoteStart(sessionId);
            let active = true;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const dispose = () => {
              if (!active) return;
              active = false;
              if (timer) clearTimeout(timer);
              pending.signal.removeEventListener('abort', dispose);
              pending.dispose();
              clearDirectIdentity();
              if (directTasks.get(taskKey) === openingDirectRoute) directTasks.delete(taskKey);
              void releaseFailedDirectAllocation(openingDirectGeneration);
            };
            const isCurrent = () => {
              if (active && !pending.signal.aborted && authorized()) return true;
              dispose();
              return false;
            };
            const recovery: DirectGuestRecovery = {
              ownerRoute: input.deviceId, isCurrent, dispose,
              async requestSwitch() {
                if (!isCurrent()) return undefined;
                const result = await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
                  op: 'direct-switch', sessionId, generation: openingDirectGeneration,
                }]);
                if (!isCurrent()) return undefined;
                const reply = result && typeof result === 'object'
                  ? result as { token?: unknown; generation?: unknown } : null;
                return reply?.generation === openingDirectGeneration && typeof reply.token === 'string' ? reply.token : undefined;
              },
            };
            liveDirectGuestSessions.set(sessionId, { identity: directIdentity,
              ...recovery, captureRecovery: () => isCurrent() ? recovery : null, failedStartCleanup: dispose });
            pending.signal.addEventListener('abort', dispose, { once: true });
            timer = setTimeout(dispose, Math.max(0, Math.min(openingDirectRoute.authorizedUntil - Date.now(),
              wallDeadline - Date.now(), leaseDeadline - performance.now())));
            (timer as { unref?: () => void }).unref?.();
            throw error;
          }
        }
        const retainStandby = openingDirectRoute?.standby
          && (!preparedAdmission || (standbyOpenRequested && !confirmedStoppedStartup(error)));
        clearDirectIdentity();
        if (ownsDirectIdentity && failed?.target === target && failed.generation === openingDirectGeneration) {
          directTasks.delete(taskKey);
          if (!retainStandby) {
            if (startupAbort.signal.aborted) void releaseFailedDirectAllocation(openingDirectGeneration);
            else await releaseFailedDirectAllocation(openingDirectGeneration);
          }
        }
        if (preparedAdmission && !retainStandby) {
          await abandonPreparedAdmission(preparedAdmission);
        }
        if (opts.resumeSessionId || startupAbort.signal.aborted
          || (error instanceof Error && error.message.startsWith('[REMOTE_AGENT_EXPIRED]'))) throw error;
        requireCurrent();
        if (selectedDirectRoute?.availability || selectedDirectRoute?.standby || cloudAllocation) throw error;
        const fallback = await startAttempt(input, true, attempt);
        target = input.deviceId;
        return fallback;
      }
      clearDirectIdentity();
      throw error;
    });
    if (attempt.signal.aborted) {
      if (expiryTimer) clearTimeout(expiryTimer);
      if (cancelPreparedHandle) attempt.signal.removeEventListener('abort', cancelPreparedHandle);
      const ownsIdentity = !!sessionId && liveDirectGuestSessions.get(sessionId)?.identity === directIdentity;
      clearDirectIdentity();
      if (ownsIdentity && shareId && sessionId && directTasks.get(shareId + ':' + sessionId) === openingDirectRoute) {
        directTasks.delete(shareId + ':' + sessionId);
        void releaseFailedDirectAllocation(openingDirectGeneration);
      }
      await (preparedCleanup ?? handle.close({ reason: 'account-boundary' }));
      throw attempt.signal.reason;
    }
    if (restartedHistory) return handle;
    if (shareId && sessionId && target !== input.deviceId && !poolPeer) {
      const taskKey = `${shareId}:${sessionId}`;
      const targetDeviceId = parseProviderSharePeer(target)?.deviceId;
      const reportOwner = activeOwnerScopeKey();
      const reportEpoch = providerShareAccessEpoch(shareId);
      const reportCloseEpoch = getRemoteLinkCloseEpoch(input.deviceId);
      const reportPeerCloseEpoch = initialOwnerPeer ? getRemoteLinkCloseEpoch(initialOwnerPeer) : undefined;
      let statusGeneration = openingDirectGeneration;
      const makeStatusBatch = () => registerStatusBatch(input.deviceId, JSON.stringify([reportOwner, reportEpoch]), sessionId, {
          read: () => handle.isTurnRunning?.() === true,
          generation: () => statusGeneration,
          current: () => activeOwnerScopeKey() === reportOwner && providerShareAccessEpoch(shareId) === reportEpoch
            && getRemoteLinkCloseEpoch(input.deviceId) === reportCloseEpoch
            && (!initialOwnerPeer || getRemoteLinkCloseEpoch(initialOwnerPeer) === reportPeerCloseEpoch),
        });
      let statusBatch = openingDirectRoute?.directStatusBatch && !openingDirectRoute.availability ? makeStatusBatch() : undefined;
      const report = (running: boolean) => {
        if (openingDirectRoute?.standby && directTasks.get(taskKey)?.standby !== false) return;
        if (statusBatch) { statusBatch.report(running); return; }
        if (openingDirectRoute?.availability && statusGeneration) {
          void reportShareAvailabilityStatus(shareId, sessionId, statusGeneration, running).catch(() => undefined);
          return;
        }
        void remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
          op: 'direct-status', sessionId, running,
        }]).catch(() => undefined);
      };
      const statusTimer = statusBatch ? undefined : setInterval(() => report(handle.isTurnRunning?.() === true), 30_000);
      statusTimer?.unref?.();
      const updateStatusGrant = (generation: string | undefined, canBatch: boolean) => {
        statusGeneration = generation;
        if (!statusBatch && canBatch && !openingDirectRoute?.availability) {
          statusBatch = makeStatusBatch();
          if (statusTimer) clearInterval(statusTimer);
        }
      };
      let authorizedUntil = openingDirectRoute?.authorizedUntil ?? Date.now();
      let authorizedAccessEpoch = initialAccessEpoch ?? providerShareAccessEpoch(shareId);
      const permissionCurrent = () => (openingDirectRoute?.standby
        ? findReceivedShareForExecution(shareId, { existingLease: true })
        : findReceivedShare(shareId, { existingLease: true }))?.status === 'active'
        && providerShareAccessEpoch(shareId) === authorizedAccessEpoch && activeOwnerScopeKey() === ownerScope && !isAppSessionBoundaryPending();
      let offPermissionChange = () => {};
      const renewalPhaseMs = createHash('sha256').update(sessionId).digest().readUInt32BE(0) % RENEWAL_TICK_MS;
      const staggeredRenewAt = (renewAt: number) => {
        if ((!statusBatch && !openingDirectRoute?.standby) || renewAt <= Date.now()) return renewAt;
        const spreadMs = Math.min(RENEWAL_TICK_MS, Math.max(0, wallDeadline - renewAt) / 2);
        return renewAt + spreadMs * renewalPhaseMs / RENEWAL_TICK_MS;
      };
      let nextRenewAt = staggeredRenewAt(openingDirectRoute?.renewAt ?? Date.now());
      let authorizedModel = handle.model;
      let changingModel = false;
      let renewing = false;
      let stopped = false;
      let closedForNavigation = false;
      const reopenedTaskNeedsGrant = (model: string): boolean => closedForNavigation
        && (captureSharedTaskAuthorizationCheck(input.deviceId, sessionId, agentKind, model, target) !== null
          || liveDirectGuestSessions.get(sessionId)?.usesGrant?.(input.deviceId, target, model) === true);
      let rescheduleRenewal: () => void = () => {};
      const clearLiveTarget = trackLiveSharedTaskTarget(sessionId, input.deviceId, target,
        () => !stopped && permissionCurrent() && Date.now() < Math.min(authorizedUntil, wallDeadline) && performance.now() < leaseDeadline);
      let awaitingTurnEnd = false;
      let authorizationTurn = Promise.resolve();
      const serializeAuthorization = <T>(work: () => Promise<T>): Promise<T> => {
        const result = authorizationTurn.then(work);
        authorizationTurn = result.then(() => undefined, () => undefined);
        return result;
      };
      const applyAuthorization = async (model: string, isCurrent: () => boolean = () => true, beforeWrite?: () => void): Promise<void> => {
        assertLeaseAlive();
        if (stopped || !isCurrent() || performance.now() >= leaseDeadline || !targetDeviceId || !deps.renewSharedProviderLink) {
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared executor authorization cannot be renewed');
        }
        const allocationStartedAt = Date.now();
        const allocationStartedMonotonic = performance.now();
        const allocationAccessEpoch = providerShareAccessEpoch(shareId);
        const requestedLinkedExecutor = !selectedDirectRoute?.availability && hasLinkedProviderShareGuest(shareId);
        let written = false;
        const writeCheck = beforeWrite && deps.canCheckBeforeSend?.() === true ? {
          preSend: () => { if (!written) beforeWrite(); },
          onRequestWritten: () => { written = true; },
        } : undefined;
        const value = selectedDirectRoute?.availability
          ? await (beforeWrite
            ? allocateShareAvailability(shareId, sessionId, agentKind, model, { beforeWrite })
            : allocateShareAvailability(shareId, sessionId, agentKind, model))
          : await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
            op: 'allocate', agentKind: agentKind, model, sessionId,
            preferredExecutorDeviceId: targetDeviceId,
            ...(requestedLinkedExecutor ? { linkedShareExecutor: true as const } : {}),
          }], writeCheck);
        const row = value && typeof value === 'object'
          ? value as { deviceId?: unknown; generation?: unknown; standby?: unknown; directStatusBatch?: unknown; linkedShareExecutor?: unknown } : null;
        if (row?.deviceId !== targetDeviceId) {
          directTasks.delete(taskKey);
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] current shared executor cannot accept this model');
        }
        const releaseStoppedGrant = async (): Promise<never> => {
          const generation = typeof row.generation === 'string' && DIRECT_GRANT_ID.test(row.generation) ? row.generation : undefined;
          await releaseFailedDirectAllocation(generation, reopenedTaskNeedsGrant(model));
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task has closed');
        };
        if (stopped || !isCurrent() || performance.now() >= leaseDeadline
          || providerShareAccessEpoch(shareId) !== allocationAccessEpoch) return releaseStoppedGrant();
        const nextLeaseDeadline = sharedTaskLeaseDeadline(value, allocationStartedMonotonic) ?? allocationStartedMonotonic + 30 * 60_000;
        if (row.linkedShareExecutor === true) {
          noteLinkedProviderShareExecutor(shareId, targetDeviceId,
            allocationStartedAt + Math.max(0, nextLeaseDeadline - allocationStartedMonotonic));
        }
        try { await renewSharedLink(target); }
        catch (error) {
          if (stopped || !isCurrent() || performance.now() >= leaseDeadline) return releaseStoppedGrant();
          throw error;
        }
        if (stopped || !isCurrent() || performance.now() >= leaseDeadline
          || providerShareAccessEpoch(shareId) !== allocationAccessEpoch) return releaseStoppedGrant();
        const generation = typeof row.generation === 'string' && DIRECT_GRANT_ID.test(row.generation) ? row.generation : undefined;
        updateStatusGrant(generation, row.directStatusBatch === true);
        directTasks.set(taskKey, { target, agentKind: agentKind, model, availability: selectedDirectRoute?.availability, standby: false,
          directStatusBatch: row.directStatusBatch === true,
          ...(row.linkedShareExecutor === true ? { linkedShareExecutor: true } : {}),
          ...(requestedLinkedExecutor ? { linkedShareExecutorRequested: true } : {}),
          accessEpoch: allocationAccessEpoch,
          until: allocationStartedAt + 25 * 60_000,
          authorizedUntil: allocationStartedAt + 29 * 60_000,
          leaseDeadline: nextLeaseDeadline,
          wallDeadline: allocationStartedAt + nextLeaseDeadline - allocationStartedMonotonic,
          renewAt: allocationStartedAt + Math.min(20 * 60_000, (nextLeaseDeadline - allocationStartedMonotonic) * 2 / 3),
          ...(generation ? { generation } : {}) });
        authorizedUntil = allocationStartedAt + 29 * 60_000;
        authorizedAccessEpoch = allocationAccessEpoch;
        leaseDeadline = nextLeaseDeadline;
        wallDeadline = allocationStartedAt + nextLeaseDeadline - allocationStartedMonotonic;
        const share = findReceivedShare(shareId);
        if (row.standby === true && share?.status === 'active' && initialOwnerCloseEpoch !== undefined) {
          rememberStandbySource({ scope: ownerScope, shareId, memberId: share.memberId, ownerDeviceId: share.hostDeviceId,
            accessEpoch: allocationAccessEpoch, target, closeEpoch: getRemoteLinkCloseEpoch(target), ownerCloseEpoch: initialOwnerCloseEpoch,
            sourceSessionId: sessionId, agentKind: agentKind, model, leaseDeadline, wallDeadline });
        }
        rememberSharedTaskAuthorization(input.deviceId, sessionId, agentKind, model,
          { ...directTasks.get(taskKey)!, direct: true });
        armLeaseExpiry();
        nextRenewAt = staggeredRenewAt(directTasks.get(taskKey)!.renewAt);
        rescheduleRenewal();
        if (permissionCurrent()) reusedHistory = false;
      };
      let grantTurn = Promise.resolve();
      const serializeGrant = (work: () => Promise<void>): Promise<void> => {
        const result = grantTurn.then(work);
        grantTurn = result.catch(() => undefined);
        return result;
      };
      const authorizeCurrentExecutor = (model: string, isCurrent?: () => boolean): Promise<void> =>
        serializeGrant(() => applyAuthorization(model, isCurrent));
      const restoreHistoricalExecutor = (isCurrent: () => boolean): Promise<void> => serializeGrant(async () => {
        assertLeaseAlive();
        const previous = directTasks.get(taskKey);
        if (stopped || !isCurrent() || !previous || previous.target !== target || !targetDeviceId
          || liveDirectGuestSessions.get(sessionId)?.identity !== directIdentity) {
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] original shared executor authorization is no longer retained');
        }
        const restored = await authorizeSharedTaskExecutor(input.deviceId, sessionId,
          agentKind, authorizedModel, targetDeviceId, false, attempt.signal, { ...previous, direct: true });
        if (stopped || !isCurrent() || directTasks.get(taskKey) !== previous
          || liveDirectGuestSessions.get(sessionId)?.identity !== directIdentity) {
          await releaseFailedDirectAllocation(restored.generation);
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task has closed');
        }
        directTasks.set(taskKey, { ...previous, ...restored, standby: false, generation: restored.generation });
        updateStatusGrant(restored.generation, restored.directStatusBatch === true);
        authorizedUntil = Math.min(authorizedUntil, restored.authorizedUntil ?? authorizedUntil);
        leaseDeadline = Math.min(leaseDeadline, restored.leaseDeadline ?? leaseDeadline);
        wallDeadline = Math.min(wallDeadline, restored.wallDeadline ?? wallDeadline);
        if (restored.renewAt !== undefined) {
          nextRenewAt = Math.min(nextRenewAt, staggeredRenewAt(restored.renewAt));
          rescheduleRenewal();
        }
        armLeaseExpiry();
      });
      const confirmExistingExecutor = async (isCurrent: () => boolean, force = false): Promise<void> => {
        assertLeaseAlive();
        if (stopped || !isCurrent() || Date.now() >= authorizedUntil || performance.now() >= leaseDeadline) {
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has expired');
        }
        if (force) {
          if (reusedHistory) await restoreHistoricalExecutor(isCurrent);
          else await authorizeCurrentExecutor(authorizedModel, isCurrent);
        }
        else await RemoteAgentRunClient.caps(remoteAgentInvoker(target, deps.remoteInvoke));
        if (stopped || !isCurrent() || Date.now() >= authorizedUntil || performance.now() >= leaseDeadline) {
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has expired');
        }
      };
      reconnectAuthorization = (isCurrent, options) => changingModel ? Promise.resolve()
        : confirmExistingExecutor(() => !changingModel && isCurrent(), options?.force === true);
      canRecoverAuthorization = () => !stopped && !changingModel
        && Date.now() < authorizedUntil && performance.now() < leaseDeadline
        && findReceivedShareForExecution(shareId, { existingLease: true })?.status === 'active';
      const direct = liveDirectGuestSessions.get(sessionId);
      if (direct?.identity === directIdentity) direct.captureRecovery = () => {
        const isCurrent = captureSharedTaskAuthorizationCheck(input.deviceId, sessionId,
          agentKind, authorizedModel, target);
        return isCurrent ? { ownerRoute: direct.ownerRoute, isCurrent, requestSwitch: async () => {
          if (!isCurrent()) return undefined;
          const token = await direct.requestSwitch();
          return isCurrent() ? token : undefined;
        } } : null;
      };
      if (direct?.identity === directIdentity) direct.probeReconnect = (isCurrent = () => true) => serializeAuthorization(async () => {
        const isRetryableProbeError = (err: unknown): boolean => {
          const message = err instanceof Error ? err.message : String(err);
          return !stopped && (
            isRetryableLinkError(err)
            || remoteAgentErrorFrom(err).code === 'REMOTE_AGENT_UNAVAILABLE'
            || /\[SHARED_TASK_RECOVERY_(?:offline|timeout|relay)\]/.test(message)
          );
        };
        try {
          await confirmExistingExecutor(isCurrent);
          return stopped || !isCurrent() ? 'unavailable' : 'ok';
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          const reportedCode = remoteAgentErrorFrom(error).code;
          const accessRevoked = code === 'ACCESS_REVOKED' || reportedCode === 'ACCESS_REVOKED';
          if (accessRevoked && canRecoverAuthorization?.() && wasPeerRecentlyRestarted(target)) {
            try {
              await confirmExistingExecutor(isCurrent, true);
              return stopped || !isCurrent() ? 'unavailable' : 'ok';
            } catch (reauthError) {
              if (isRetryableProbeError(reauthError)) return 'offline';
              notePeerRestartAuthorized(target);
              return 'unavailable';
            }
          }
          return isRetryableProbeError(error) ? 'offline' : 'unavailable';
        }
      });
      const canRenew = () => {
        if (!reusedHistory) return true;
        if (!openingDirectRoute?.standby && !hasActiveTurn?.()) return false;
        const owner = findReceivedShare(shareId);
        return owner?.status === 'active' && (owner.hostDeviceOnline ?? owner.hostOnline);
      };
      let renewTimer: ReturnType<typeof setTimeout> | undefined;
      let renewTimerAt = Number.POSITIVE_INFINITY;
      const renewalWait = (delay?: number) => {
        const remaining = nextRenewAt - Date.now();
        return delay ?? (remaining > 0 ? Math.min(RENEWAL_TICK_MS, remaining) : 1_000);
      };
      const scheduleRenewal = (delay?: number) => {
        if (stopped) return;
        if (renewTimer) clearTimeout(renewTimer);
        const wait = Math.max(1, Math.ceil(renewalWait(delay)));
        renewTimerAt = Date.now() + wait;
        renewTimer = setTimeout(() => {
          renewTimer = undefined;
          renewTimerAt = Number.POSITIVE_INFINITY;
          void renew().finally(() => scheduleRenewal());
        }, wait);
        renewTimer.unref?.();
      };
      rescheduleRenewal = () => {
        if (stopped || !deps.renewSharedProviderLink) return;
        const wait = Math.max(1, Math.ceil(renewalWait()));
        if (renewTimer && renewTimerAt <= Date.now() + wait) return;
        scheduleRenewal(wait);
      };
      const renew = async (): Promise<void> => {
        if (stopped || !grantRenewable || changingModel || renewing || Date.now() < nextRenewAt || !canRenew()) return;
        renewing = true;
        let attempted = false;
        let withdrawn = false;
        await serializeGrant(async () => {
          if (stopped || changingModel || !grantRenewable || !canRenew() || Date.now() < nextRenewAt) return;
          if (reusedHistory && !openingDirectRoute?.standby) {
            const authorized = captureSharedTaskAuthorizationCheck(input.deviceId, sessionId, agentKind, authorizedModel, target);
            if (!authorized) return;
            attempted = true;
            await applyAuthorization(authorizedModel, () => authorized() && permissionCurrent() && grantRenewable
              && liveDirectGuestSessions.get(sessionId)?.identity === directIdentity && Date.now() < wallDeadline, () => {
              withdrawn = hasActiveTurn?.() !== true;
              if (withdrawn) throw new DOMException('The turn ended before the renewal was sent.', 'AbortError');
            });
          } else {
            attempted = true;
            await applyAuthorization(authorizedModel);
          }
        }).catch((error: unknown) => {
          if (withdrawn) { attempted = false; return; }
          log.warn('shared provider direct authorization renewal failed', { error: String(error) });
        }).finally(() => {
          renewing = false;
          if (attempted && nextRenewAt <= Date.now()) nextRenewAt = Date.now() + RENEWAL_TICK_MS;
        });
      };
      if (deps.renewSharedProviderLink) {
        const phase = statusBatch || openingDirectRoute?.standby
          ? Math.min(nextRenewAt - Date.now(), renewalPhaseMs)
          : undefined;
        scheduleRenewal(phase);
      }
      if (handle.requiresModelSwitchRebuild) {
        const requiresModelSwitchRebuild = handle.requiresModelSwitchRebuild.bind(handle);
        handle.requiresModelSwitchRebuild = (model, options) => serializeAuthorization(async () => {
          assertLeaseAlive();
          if (stopped || !permissionCurrent()) {
            throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has ended');
          }
          if (model !== authorizedModel) return true;
          return requiresModelSwitchRebuild(model, options);
        });
      }
      if (handle.setModel) {
        const setModel = handle.setModel.bind(handle);
        handle.setModel = (model, options) => serializeAuthorization(async () => {
          assertLeaseAlive();
          const previousModel = authorizedModel;
          if (model === previousModel) return setModel(model, options);
          if (awaitingTurnEnd || handle.isTurnRunning?.() === true || handle.isPreparingUserTurn?.() === true) {
            throw new Error('[REMOTE_AGENT_UNAVAILABLE] wait for the shared task turn to finish before changing models');
          }
          changingModel = true;
          try {
            await authorizeCurrentExecutor(model);
            await setModel(model, options);
            authorizedModel = model;
          } catch (error) {
            if (stopped) throw error;
            try {
              await withoutScheduledModelDispatch(async () => {
                await authorizeCurrentExecutor(previousModel);
                await setModel(previousModel, { providerId: null });
              });
            } catch (restoreError) {
              directTasks.delete(taskKey);
              log.warn('shared provider previous model could not be restored', { error: String(restoreError) });
              throw new Error('[REMOTE_AGENT_UNAVAILABLE] previous shared model authorization could not be confirmed');
            }
            throw error;
          } finally {
            changingModel = false;
          }
        });
      }
      const events = handle.events.bind(handle);
      handle.events = () => ({
        async *[Symbol.asyncIterator]() {
          for await (const event of events()) {
            if (event.type === 'done' || (event.type === 'error' && event.data
              && typeof event.data === 'object' && 'isTerminal' in event.data && event.data.isTerminal === true)) {
              awaitingTurnEnd = false;
            }
            yield event;
          }
        },
      });
      const send = handle.send.bind(handle);
      handle.send = (message, options) => serializeAuthorization(async () => {
        if (stopped) throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has ended');
        assertLeaseAlive();
        if (!reusedHistory && Date.now() >= authorizedUntil) await authorizeCurrentExecutor(authorizedModel);
        report(true);
        awaitingTurnEnd = true;
        try {
          await send(message, options);
          if (reusedHistory && deps.renewSharedProviderLink) renew();
        } catch (error) {
          awaitingTurnEnd = false;
          throw error;
        } finally {
          report(handle.isTurnRunning?.() === true);
        }
      });
      const close = handle.close.bind(handle);
      const stop = () => {
        stopped = true;
        offPermissionChange();
        if (cancelPreparedHandle) attempt.signal.removeEventListener('abort', cancelPreparedHandle);
        clearLiveTarget();
        clearDirectIdentity();
        if (statusTimer) clearInterval(statusTimer);
        if (renewTimer) {
          clearTimeout(renewTimer);
          renewTimer = undefined;
          renewTimerAt = Number.POSITIVE_INFINITY;
        }
        if (expiryTimer) clearTimeout(expiryTimer);
        if (statusBatch) statusBatch.close();
        else report(false);
      };
      expireLive = (sharedAccessEnd) => {
        if (stopped) return;
        if (liveDirectGuestSessions.get(sessionId)?.identity === directIdentity) {
          directTasks.delete(taskKey); forgetSharedTaskAuthorization(input.deviceId, sessionId);
        }
        stop();
        const teardown: SharedAccessTeardown = { reason: 'account-boundary', sharedAccessEnd };
        void close(teardown).catch((error: unknown) => {
          log.warn('shared provider task close notification failed', { sharedAccessEnd, error: String(error) });
        });
      };
      handle.close = async (options) => {
        if (options?.reason !== 'navigation' && liveDirectGuestSessions.get(sessionId)?.identity === directIdentity) {
          directTasks.delete(taskKey); forgetSharedTaskAuthorization(input.deviceId, sessionId);
        }
        if (options?.reason === 'navigation') closedForNavigation = true;
        stop(); await close(options);
      };
      if (permissionCurrent() && (!preparedAdmission || authorizedModel !== opts.model)) rememberSharedTaskAuthorization(input.deviceId, sessionId, agentKind, authorizedModel,
        { ...directTasks.get(taskKey)!, direct: true });
      offPermissionChange = onProviderShareReceivedChanged(() => { if (!permissionCurrent()) expireLive?.('shared-permission-changed'); });
      if (!permissionCurrent()) {
        expireLive('shared-permission-changed');
        throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared provider permission changed during startup');
      }
      if (handle.detach) {
        const detach = handle.detach.bind(handle);
        handle.detach = async (options) => { stop(); await detach(options); };
      }
      if (!reusedHistory && nextRenewAt <= Date.now()) {
        try { await serializeAuthorization(() => authorizeCurrentExecutor(authorizedModel)); }
        catch (error) {
          if (!stopped && Date.now() < authorizedUntil && performance.now() < leaseDeadline && isRetryableLinkError(error)) {
            nextRenewAt = Date.now() + 60_000;
          } else {
            stop();
            if (attempt.signal.aborted && preparedCleanup) {
              await preparedCleanup;
              throw new AgentStartupResourcesReleasedError(attempt.signal.reason);
            }
            await close().catch(() => undefined);
            throw error;
          }
        }
      }
    } else if (poolPeer && sessionId && shareId && initialOwner && poolIdentity) {
      const identity = liveDirectGuestSessions.get(sessionId)?.identity;
      const close = handle.close.bind(handle);
      let closed = false;
      let stopPoolWatch = () => {};
      const clearLiveTarget = trackLiveSharedTaskTarget(sessionId, input.deviceId, poolPeer, () => !closed && poolCurrent());
      const cleanup = () => {
        closed = true;
        stopPoolWatch();
        clearLiveTarget();
        if (identity && liveDirectGuestSessions.get(sessionId)?.identity === identity) liveDirectGuestSessions.delete(sessionId);
      };
      stopPoolWatch = onProviderShareReceivedChanged(() => {
        if (closed) return;
        if (poolCurrent()) return;
        cleanup();
        const teardown: SharedAccessTeardown = { reason: 'account-boundary', sharedAccessEnd: 'shared-permission-changed' };
        void close(teardown).catch((error: unknown) => {
          log.warn('shared pool task close notification failed', { error: String(error) });
        });
      });
      try {
        await rememberAgentNetPoolPlacement({ shareId, memberId: initialOwner.memberId, resourceId: poolIdentity.resourceId,
          hostDeviceId: poolIdentity.hostDeviceId, providerId: poolIdentity.providerId,
          shareHostDeviceId: originalShareHost ?? initialOwner.hostDeviceId,
          shareProviderId: originalShareProvider ?? initialOwner.providerId, target: poolPeer }, sessionId, () => {
            if (closed || !poolCurrent()) throw new Error('AGENT_NET_OWNER_CHANGED');
          });
      } catch (error) {
        log.warn('shared pool placement could not be saved', { error: String(error) });
      }
      handle.close = async (options) => { cleanup(); await close(options); };
      if (handle.detach) {
        const detach = handle.detach.bind(handle);
        handle.detach = async (options) => { cleanup(); await detach(options); };
      }
    }
    try {
      if (switchToken && sessionId) {
        if (handoffPlacement) {
          try {
            assertSameOwner();
            await clearAgentNetStandbyPlacement(handoffPlacement, sessionId, assertSameOwner);
          } catch (error) {
            await handle.close({ reason: 'navigation' }).catch(() => undefined);
            throw new Error('[REMOTE_AGENT_UNAVAILABLE] Could not update the shared task location after handoff', { cause: error });
          }
          forgetSharedTaskAuthorization(input.deviceId, sessionId);
        }
        if (groupSwitch?.takeForOpen(sessionId) === switchToken) groupSwitch.release?.(sessionId);
      }
    } finally {
      if (cancelPreparedHandle) attempt.signal.removeEventListener('abort', cancelPreparedHandle);
    }
    if (prepareStandby) void prepareStandby().catch(() => undefined);
    if (preparedCleanup) await preparedCleanup;
    return handle;
  };
  return async (input: StartInput): Promise<AgentSessionHandle> => {
    if (!input.options.sessionId) throw new Error('remote agent sessions require a session id');
    liveDirectGuestSessions.get(input.options.sessionId)?.failedStartCleanup?.();
    const attempt = registerPendingRemoteStart(input.options.sessionId);
    let startup!: Promise<AgentSessionHandle>;
    let rejectCancelled!: (error: unknown) => void;
    const cancelled = new Promise<never>((_, reject) => { rejectCancelled = reject; });
    const onCancel = () => { rejectCancelled(attempt.cancellationError(Promise.resolve().then(() => startup))); };
    attempt.signal.addEventListener('abort', onCancel, { once: true });
    try {
      startup = startAttempt(input, false, attempt).then(async handle => {
        if (attempt.signal.aborted) {
          await handle.close({ reason: 'account-boundary' });
          throw new AgentStartupResourcesReleasedError(attempt.signal.reason);
        }
        return handle;
      }, error => {
        if (attempt.signal.aborted && error === attempt.signal.reason) throw new AgentStartupResourcesReleasedError(error);
        throw error;
      });
      return await Promise.race([startup, cancelled]);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'CHANNEL_NOT_ALLOWED'
        && !isLegacyRemoteChannelDenial(error.code, error.message)) {
        error.message = error.message.replace(/^\[REMOTE_AGENT_UNAVAILABLE\]/, '[REMOTE_AGENT_ACCESS_DENIED]');
      }
      if (input.agentKind !== 'acp' && input.options.vendorOptions?.orcaRole === 'worker' && isRemoteCapacityRejection(error)) {
        throw new AgentStartupResourcesReleasedError(error);
      }
      if (confirmedStoppedStartup(error) || error instanceof ProviderGroupUsageLimitError) {
        throw new AgentStartupStoppedError(error);
      }
      throw error;
    } finally {
      attempt.signal.removeEventListener('abort', onCancel);
      attempt.dispose();
    }
  };
}
