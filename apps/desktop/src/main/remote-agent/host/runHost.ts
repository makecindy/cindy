import { ACP_ACTION_REQUIRED_REASON, ACP_SPEED_UNAVAILABLE_CODE, formatUnavailableModelGroup } from '@cindy/maker-shared/error-redaction';
import { acpCompanyTokens, parseAcpTurnUsage } from '../../usage/acpPromptUsage.js';
import { recordCompanyPiRoots } from '../../usage/companyPiReceipts.js';
import { companyExecutionReporting, companyModelTokens, type CaptureCompanyUsage } from '../../usage/companyTokenFacts.js';
import { bindHostedAttachmentPreservation } from '../../maker-host/attachmentPreservation.js';
import { remoteAgentErrorInfo } from '../remoteError.js';
import { remoteAttachmentPreservation, ATTACHMENT_PRESERVATION_PATH } from '../attachmentPreservation.js';
import type { GeneratedImageUpstream } from '../../cindy-media/generatedImageJournal';
import { createRemoteTextJobs, type GenerateRemoteText } from '../../utility-model/remoteTextJobs.js';
import { createSharedImageJobs } from '../../cindy-media/sharedImageJobs.js';
import { generateSharedImage, type SharedImageStart } from '../../cindy-media/sharedImageClient.js';
import { runLocalSharedImage, SharedImageFailure, sharedImageFailure } from '../../cindy-media/sharedImageFailure.js';
import {
  createRemoteDecisionJobs, createRemoteHostedJobs,
  type RemoteDecisionOutcome, type RemoteDecisionUsage, type RemoteHostedJobs, type RemoteHostedOutcome,
} from '../../cindy-evaluate/remoteDecisionJobs.js';
import { listRemoteHostedDecisions, runRemoteHostedDecision, type RemoteHostedDecisionModel } from '../../cindy-evaluate/remoteDecisionClient.js';
import { unprefixDecisionModelId } from '../../cindy-evaluate/decisionModelExecution.js';
import {
  listRemoteHostedUtilityModels, pickHostedUtilityModel, runRemoteHostedUtilityText,
  type RemoteHostedUtilityModel, type RemoteUtilityTextOutput,
} from '../../utility-model/remoteUtilityTextClient.js';
import { isMemberBudgetPaused } from '../../../shared/providerShareBudget.js';
import { remoteAgentStartupTiming } from '../startupTiming';
import { RelaySwitchTrace, relaySwitchReason, type RelaySwitchLog, type RelaySwitchOpenTiming } from '../relaySwitchLogging';
import { RemoteTurnTerminalOwnership, startsRemoteProductTurn } from '../turnLifecycle';
import {
  SHARED_TURN_STILL_ADMITTING,
  SHARED_TURN_STILL_RUNNING,
  SHARED_TURN_STOPPED_BEFORE_DISPATCH,
} from '../sharedTurnRejection';
import { NATIVE_HISTORY_CHECKPOINT, parseNativeHistoryCommand, type NativeHistoryCheckpointSnapshot, type NativeHistoryTransferContext } from '../nativeHistoryTransfer';
import { isProductTurnDoneEvent, isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import {
  adaptProviderShareToExecutionSubject,
  deriveExecutionActor,
} from '@cindy/maker-shared/execution-policy';
import { parseProviderSharePeer, providerShareGuestPeer } from '@cindy/device-link';
import { isAgentNetPoolGuest } from '../../device-link/agentNetPoolGuest.js';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../../shared/pluginEngines.js';
import { pluginEngineFailureCause } from '../../plugin-engine-accounts/runtime.js';
import { DEFAULT_REMOTE_AGENT_LIMITS, type RemoteAgentLimits, type RemoteAgentLimitUsage } from '../../../shared/remoteAgentLimits.js';
import { createHash, randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';

import { cleanupStaleTmpFiles, writeAtomicJsonFile } from './atomicJsonFile.js';
import { isRecoveryArchiveRunId, newRecoveryArchiveRunId } from '../archiveIdentity.js';

import {
  REMOTE_AGENT_MAX_PAYLOAD_BYTES,
  REMOTE_AGENT_METHODS,
  REMOTE_AGENT_POLL_MAX_BYTES,
  REMOTE_AGENT_READ_MAX_BYTES,
  REMOTE_AGENT_READ_WAIT_MS,
  REMOTE_AGENT_UPLOAD_CHUNK_BYTES,
  REMOTE_AGENT_VERSION,
  REMOTE_AGENT_PLUGIN_ENGINE_KIND,
  parseRemoteAgentReply,
  parseRemoteAgentRequest,
  parseRemoteAgentForkResult,
  remoteAgentErrorCode,
  type RemoteAgentForkResult,
  type RemoteAgentCaps,
  type RemoteAgentErrorInfo,
  type RemoteAgentEngineKind,
  type RemoteAgentKind,
  type RemoteAgentMethod,
  type RemoteAgentPayload,
  type RemoteAgentPollResult,
  type RemoteAgentReply,
  type RemoteAgentWalkApproval,
  type RemoteAgentRequest,
  type RemoteAgentReshareBatch,
  type RemoteAgentReshareEntry,
  type RemoteAgentReshareResult,
  type RemoteAgentReverseRequest,
  type RemoteAgentTeardownReason,
  type RemoteUtilityTextRequest,
} from '@cindy/device-link';
import { acpHostProviderIdFromProviderId, ASYNC_QUESTION_ANSWER, AgentNotAuthenticatedError, AgentStartupCleanupPendingError, AgentStartupResourcesReleasedError, AgentStartupStoppedError, TurnDispatchRejectedError, type AgentEvent, type AppliedRemoteRuntimeSelection, type AgentSessionHandle, type ManualCompactReading, type ModelCompactionPolicy, type SendOptions, type DeviceHostedLinkActivity, type InteractionRequest, type ForkSdkSessionOptions, type ForkSdkSessionResult } from '@cindy/maker-core';
import { isSupportedRuntimeEffort } from '../../maker-ipc/runtimeSelectionAxes.js';
import { normalizeContextWindowBudget } from '../../../shared/sessionContextWindowBudget.js';

import { CINDY_EXEC_MCP_SERVER } from '../executor/ccMcp';
import { EXEC_SERVER_WS_PATH } from '../controller/execServerRelay';
import { RemoteAgentRemoteError, RemoteAgentRunClient, type RemoteAgentInvoke, type RemoteAgentPoller } from '../controller/runClient';
import { EventLog, waitForAny } from '../eventLog';
import { createExecServerShortcut, type ExecServerShortcutLayout } from './execServerShortcut';
import { importTokens, replaceImportTokens } from '../instructionImports';
import { LEGACY_WORKSPACE_SEGMENTS, newWorkspaceSegments, twinWorkspaceDir, type WorkspaceSegments } from '../workspaceNames';
import { createWorkspaceLayoutStore } from './workspaceLayout';
import { createExecServerStartupBatch } from './execServerStartupBatch';
import { createGroupRelayLimits, type RelayMeter } from './groupRelayLimits.js';
import { createGuestUsageMeter, type GuestUsageSample } from './guestUsage';
import { hostedContextWindowBudget, type HostedContextWindowBudgetResolver } from './hostedStartOptions.js';
import {
  GROUP_SWITCH_STATE_KEY,
  newGroupSwitchToken,
  RELAY_UNAVAILABLE_ERROR,
  redactGuestReserveError,
  relayConnId,
  relayDecisionRequestIdFor,
  relayErrorForGuest,
  relayErrorInfoFrom,
  relayKeyFor,
  relayMemberConnId,
  relayRunFailureOf,
  isUnexpectedRelayClose,
  relaySessionIdFor,
  isRelaySessionId,
  reshareKeyForGuest,
  type RelayRunFailure,
} from './groupRelay';
import { PROVIDER_GROUP_LOCAL_MEMBER_KEY, type ProviderGroupCoolingInfo, type ProviderGroupUsageLimit } from '../../../shared/providerGroup';
import { planGroupReplacement, sameRelayMember } from '../../provider-group/guestRelay';
import { isClaudeSubscriptionStartupRejection, isKnownSubscriptionAccountError, isRemovedClaudeSubscriptionStartupRejection } from '../subscriptionAccountRejection';
import { decideProviderGroupFailure, describeProviderGroupFailure, providerGroupFailureSignals, providerGroupUnavailableError, REMOTE_AGENT_CLOSED_REASON } from '../../provider-group/failurePolicy';
import { poolFailuresAfterOutput } from '../../subscription-accounts/session.js';
import { isAccountUsageLimitError } from '../../maker-ipc/usageLimitAutoResume';
import { projectPathText, type ExecutorPathAlias } from '../executor/workspace';
import { listManagedSkillFiles, managedSkillDigest } from '../managedSkillDigest';
import { createRemoteSkillCache } from '../personalFileCache';
import {
  MAX_ANCESTOR_LEVELS,
  PROJECT_INSTRUCTION_FILES,
  decodeOpenPayload,
  decodeSendOptions,
  decodeUserMessage,
  MAX_MANAGED_SKILL_BYTES,
  MAX_MANAGED_SKILL_FILES,
  REMOTE_AGENT_MAX_PERSONAL_FILES,
  REMOTE_AGENT_SYNC_FILE_BYTES,
  REMOTE_AGENT_SYNC_TOTAL_BYTES,
  managedSkillPluginLayout,
  normalizeWireCompactionPolicy,
  parseManagedSkillCommand,
  type RemoteAgentOpenPayload,
  type RemoteAgentWireFile,
  type RemoteAgentWireManagedSkill,
  type RemoteAgentWirePersonal,
  type RemoteAgentWireStartOptions,
  type RemoteAgentWireWorkspace,
} from '../wire';
import {
  GUEST_SUPPORTED_AGENTS,
  confineGuestDirs,
  guestInstructionAsset,
  neutralizeExternalImports,
  sanitizeGuestOpenPayload,
  sanitizeGuestVendorOptions,
  type RemoteAgentControllerTrust,
} from './guestIsolation';
import {
  isRemoteExecMcpUnreadyError,
  startupMcpErrorMessage,
  startupMcpFailureFields,
  skippedStartupMcpServerCount,
  unreadyStartupMcpServers,
} from '../execMcpHandshake';
import { createMcpPrewarmReplay, decodeMcpPrewarm, MCP_PREWARM_PATH, MCP_PREWARM_TIMEOUT_MS } from '../mcpStartupPrewarm';
import { createRunTunnel, type RunTunnel, type TunnelHttpRequest, type TunnelHttpResponse } from './tunnel';
import { createProviderToolResultsInterceptor } from './providerToolResults';
import {
  createHostMemorySampler,
  evaluateMemoryPressure,
  evaluateV8HeapPressure,
  pressureLogFields,
  readValidProcessV8Pressure,
  resolveIdleResidentReclaimPolicy,
  type HostMemoryReader,
  type IdleResidentReclaimPolicy,
} from './idleReclaimPolicy.js';
export {
  DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY,
  type HostMemoryPressureLevel,
  type HostMemoryReader,
  type HostMemorySnapshot,
  type IdleResidentReclaimPolicy,
} from './idleReclaimPolicy.js';
import { hostSessionIdFor } from './sessionIdentity.js';
export { hostSessionIdFor } from './sessionIdentity.js';

const gunzipAsync = promisify(gunzip);

export const REMOTE_AGENT_HOST_UNREAD_BYTES = 64 * 1024 * 1024;
export const REMOTE_AGENT_HOST_IDLE_MS = 3 * 60_000;
const REMOTE_HOLD_FRESH_MS = REMOTE_AGENT_HOST_IDLE_MS;
export const REMOTE_AGENT_HOST_RETAIN_MS = 60_000;
export const GROUP_SWITCH_TOKEN_TTL_MS = 10 * 60_000;
const RELAY_RESUME_SWITCH_PREFIX = 'relay-resume_';
const GROUP_SWITCH_ROUND_MS = 30 * 60_000;
const RELAY_CLOSE_WAIT_MS = 5_000;
const RELAY_SLOW_PUSH_MS = 2_000;
const FORGET_RETRY_MS = 10 * 60_000;
const UPLOAD_IDLE_MS = 2 * 60_000;
const MAX_STAGED_BYTES_PER_CONTROLLER = REMOTE_AGENT_MAX_PAYLOAD_BYTES * 2;
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const SWEEP_INTERVAL_MS = 5_000;
const STATE_INTERVAL_MS = 2_000;
const MAX_REMEMBERED_CALLS = 256;
const MCP_SESSION_PATH_RE = /^\/mcp\/([A-Za-z0-9_-]{1,64})$/;
const MCP_WELL_KNOWN_PATH_RE = /^\/mcp\/([A-Za-z0-9_-]{1,64})\/\.well-known\/.+/;

function isMcpSessionDeleteRequest(request: TunnelHttpRequest): boolean {
  if (request.method.toUpperCase() !== 'DELETE') return false;
  return MCP_SESSION_PATH_RE.test(request.path.split('?')[0]);
}

function localMcpGetResponse(
  request: TunnelHttpRequest,
  configuredServers: ReadonlySet<string>,
  hostToolsOnly: boolean,
): TunnelHttpResponse | null {
  if (request.method.toUpperCase() !== 'GET') return null;
  const pathname = request.path.split('?')[0];
  const sessionMatch = MCP_SESSION_PATH_RE.exec(pathname);
  if (sessionMatch) {
    const serverName = sessionMatch[1];
    if (serverName === CINDY_EXEC_MCP_SERVER) {
      return hostToolsOnly ? null : { status: 405, headers: [['allow', 'POST']] };
    }
    if (configuredServers.has(serverName)) {
      return { status: 405, headers: [['allow', 'POST, DELETE']] };
    }
    return null;
  }
  if (hostToolsOnly) return null;
  const wellKnownMatch = MCP_WELL_KNOWN_PATH_RE.exec(pathname);
  if (
    pathname.startsWith('/.well-known/')
    || (wellKnownMatch && (wellKnownMatch[1] === CINDY_EXEC_MCP_SERVER || configuredServers.has(wellKnownMatch[1])))
  ) {
    return {
      status: 404,
      headers: [['content-type', 'application/json']],
      body: Buffer.from(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'unknown path' } })),
    };
  }
  return null;
}

function isClosingRun(run: Pick<Run, 'closing' | 'closedAt'>): boolean {
  return run.closing || run.closedAt !== undefined;
}

export type PluginEngineHostedStartInput = Omit<HostedStartInput, 'kind'>;

export interface HostedStartInput {
  assertStartupCurrent?: () => void;
  startupSignal?: AbortSignal;
  confirmRuntimeSelection?: true;
  localApplicationStorage?: string;
  groupProviderId?: string;
  groupRouted?: boolean;
  requireGroupFastPolicy?: boolean;
  kind: RemoteAgentKind;
  hostSessionId: string;
  shadowDir: string;
  mirrorRoot: string;
  extraDirs?: string[];
  writableDirs?: string[];
  virtualWorkspace?: boolean;
  personalInstructions?: string;
  options: RemoteAgentWireStartOptions;
  workspace: RemoteAgentWireWorkspace;
  tunnel: { url: string; token: string; linkActivity?: () => DeviceHostedLinkActivity };
  mcpServers: string[];
  onInvalidResumeSession?: (expectedSdkSessionId: string) => Promise<boolean>;
  guest?: boolean;
  guestHome?: string;
  guestProvider?: { providerId: string; modelIds: string[]; routeToken: string };
  controllerManagedSkills?: { claudePluginRoots: string[]; hostedManagedSkillDirs?: string[] };
  onClaudeConfigDir?: (configDir: string) => void;
}

export interface GuestProviderRouteBinding {
  estimateTurn?(event: AgentEvent): import('../sharedTurnValue.js').SharedTurnValue | undefined;
  receiptMetering?: boolean;
  modelDenial?(model: string): { code: string; message: string } | null;
  routeToken: string;
  modelIds: string[];
  allowsModel?(model: string): Promise<boolean>;
  release(): void;
}

export interface OwnerProviderRouteBinding {
  setProvider(providerId: string): void;
  currentProvider(): string | null;
  release(): void;
}

type HostedModelList<Model> = (controller: string, isGuest: boolean,
  isAllowed: (providerId: string, model: string) => boolean,
  options?: { relay?: string; reshareKey?: string }) => Promise<Model[]> | Model[];

export interface RemoteAgentHostDeps {
  textReservePercent?(providerId: string): number | undefined;
  getTextGenerator?(): GenerateRemoteText | undefined;
  textAdmission?: { holdGeneration(): number; assertAccepting(): void; assertWritable(): void };
  runtimeSelectionDeviceId?(): string | null | undefined;
  managedSkills?(): Promise<Array<{ command: string; dir: string }>>;
  nativeHistory?(scope: string, command: unknown, workingDir: string, assertCurrent: () => void,
    checkpoint?: NativeHistoryCheckpointSnapshot, assertReleaseAllowed?: () => void,
    context?: NativeHistoryTransferContext): Promise<unknown>;
  fastPolicy?(controller: string, command: import('@cindy/device-link').RemoteAgentFastPolicy): Promise<unknown>;
  prepareImageEvent?(hostSessionId: string, event: AgentEvent, upstream: GeneratedImageUpstream | undefined, retainForRecovery: boolean): Promise<AgentEvent>;
  imageArtifacts?(hostSessionId: string, request: Extract<RemoteAgentRequest, { op: 'images' }>): Promise<unknown>;
  generateSharedImage?(request: SharedImageStart, assertAllowed: () => void, signal: AbortSignal): Promise<{ buffer: Buffer; mimeType: string }>;
  sharedImageMemberAllowed?(providerId: string, member: GroupRelayMember, reshareKey?: string): boolean;
  decisions?: {
    list: HostedModelList<RemoteHostedDecisionModel>;
    supportsLocalModel?(providerId: string, model: string, executionMode?: 'native'): boolean;
    run(request: { providerId: string; model: string; questions: Record<string, unknown>; state: unknown; executionMode?: 'native' },
      assertAllowed: () => void, signal: AbortSignal,
      onUsage: (usage: RemoteDecisionUsage) => void, ownComputer: boolean): Promise<RemoteDecisionOutcome>;
  };
  utilityText?: {
    list: HostedModelList<RemoteHostedUtilityModel>;
    supportsLocalModel(providerId: string, model: string, agentKind: RemoteAgentKind): boolean;
    run(request: RemoteUtilityTextRequest, assertAllowed: () => void, signal: AbortSignal,
      onUsage: (usage: RemoteDecisionUsage) => void, ownComputer: boolean): Promise<RemoteHostedOutcome<RemoteUtilityTextOutput>>;
  };
  decisionMemberAllowed?(providerId: string, member: GroupRelayMember, reshareKey?: string): boolean;
  readLimits?(): RemoteAgentLimits;
  isAgentAvailable(kind: RemoteAgentKind): boolean;
  pluginEngines?: {
    canUse?(controller: string): boolean;
    supportsHostToolsOnly?(providerId: string): boolean;
    isOffered(providerId: string, controller: string, model?: string): boolean;
    assertBudget?(providerId: string, controller: string): void;
    start(input: PluginEngineHostedStartInput): Promise<AgentSessionHandle>;
  };
  startHosted(input: HostedStartInput): Promise<AgentSessionHandle>;
  settleContextWindowBudget?: HostedContextWindowBudgetResolver;
  readHostedSessionProvider?(hostSessionId: string): string | null;
  forkHosted?(kind: RemoteAgentKind, options: ForkSdkSessionOptions): Promise<ForkSdkSessionResult>;
  withPollAuthorizationSnapshot?<T>(read: () => T): T;
  isControllerAuthorized(controller: string): boolean;
  controllerTrust?(controller: string): RemoteAgentControllerTrust;
  purgeHostedTranscripts?(hostSessionIds: readonly string[], nativeIds: readonly string[]): Promise<void>;
  captureGuestExecution?(controller: string): {
    current(): boolean;
    recordGuestUsage: NonNullable<RemoteAgentHostDeps['recordGuestUsage']>;
  };
  capturePoolGuestExecution?(controller: string): {
    current(): boolean;
    recordGuestUsage: NonNullable<RemoteAgentHostDeps['recordGuestUsage']>;
  } | undefined;
  recordGuestUsage?(controller: string, usage: RunUsageRecord, sessionId?: string): void;
  recordOwnerUsage?(controller: string, usage: RunUsageRecord): void;
  providerAccess?: {
    resolve(kind: RemoteAgentKind, model: string, providerId: string | null | undefined, controller: string,
      sessionId?: string, context?: { groupRouting?: boolean; actualModel?: string; runtimeAxes?: {
        effort: Parameters<NonNullable<AgentSessionHandle['setEffort']>>[0] | null;
        fastMode: boolean | 'ultrafast';
      } }): Promise<string | null>;
    isAllowed(providerId: string, controller: string, model?: string, sessionId?: string, purpose?: 'text-result'): boolean;
    models?(kind: RemoteAgentKind, providerId: string, controller: string, sessionId?: string): Promise<string[]>;
    restricted?(providerId: string, controller: string, sessionId?: string): boolean;
  };
  bindOwnerProviderRoute?(hostSessionId: string, providerId: string, allowsModel?: (providerId: string, model: string) => boolean): OwnerProviderRouteBinding;
  ownerModelAllowed?(hostSessionId: string, providerId: string, kind: RemoteAgentKind, model: string): boolean;
  bindGuestProviderRoute?(input: {
    kind: RemoteAgentKind;
    hostSessionId: string;
    providerId: string;
    controller: string;
    sessionId: string;
    isCurrent(): boolean;
    relayModelAccess?: { models: string[]; allows(model: string): Promise<boolean> };
  }): Promise<GuestProviderRouteBinding | null>;
  groupRelay?: RemoteAgentGroupRelayDeps;
  canSwitchLocalAccount?(input: {
    providerId: string;
    hostSessionId: string;
    model: string;
    nativeSessionId?: string;
    trust?: RemoteAgentControllerTrust;
    controllerReservePercent?: number;
  }): Promise<boolean>;
  checkHostedReserve(input: {
    controller: string;
    trust: RemoteAgentControllerTrust;
    kind: Run['kind'];
    providerId: string;
    hostSessionId: string;
    model: string;
    nativeSessionId?: string | null;
    controllerReservePercent?: number;
  }): Promise<'ok' | 'below-reserve' | 'quota-unreadable' | 'check-failed'>;
  groupContinuity?(): boolean;
  directGuestExecution?: {
    ownerScope(): string;
    locate?(controller: string, request: Extract<RemoteAgentRequest, { op: 'direct-locate' }>): Promise<{ deviceId: string } | null>;
    prepareDelegatedOpen?(controller: string, sessionId: string): Promise<void>;
    acceptDelegated?(controller: string, sessionId: string): Promise<void>;
    beginDelegatedTurn?(controller: string, sessionId: string, executionId: string,
      captureCompletion: (complete: () => Promise<void>, countsLocally?: true) => void): Promise<void>;
    acceptRelay?(controller: string, sessionId: string, hasNativeHistory: boolean): Promise<void>;
    allocate(controller: string, request: Extract<RemoteAgentRequest, { op: 'allocate' | 'standby-prepare' }>,
      onPolicy?: (delegable: boolean) => void): Promise<
      { deviceId: string; generation: string; leaseDurationMs?: number; standby?: true; canPrepareStandby?: true }
      | { deviceId?: never; generation?: never; standbyRetry: true }
      | { deviceId?: never; generation?: never; canPrepareStandby: true } | null>;
    admitStandby?(controller: string, request: Extract<RemoteAgentRequest, { op: 'standby-admit' }>): Promise<{ generation: string; leaseDurationMs: number }>;
    status(controller: string, request: Extract<RemoteAgentRequest, { op: 'direct-status' }>): void;
    release(controller: string, request: Extract<RemoteAgentRequest, { op: 'direct-release' }>): Promise<void>;
    releaseStandby?(controller: string, request: Extract<RemoteAgentRequest, { op: 'direct-release' }>): boolean;
    switch(controller: string, request: Extract<RemoteAgentRequest, { op: 'direct-switch' }>): Promise<{ token?: string; generation?: string }>;
    switched?(controller: string, sessionId: string, token: string): Promise<boolean | void>;
    sessionAllowed(controller: string, sessionId: string, agentKind?: RemoteAgentKind): boolean;
    sessionDelegated(controller: string, sessionId: string): boolean;
    usage(controller: string, request: Extract<RemoteAgentRequest, { op: 'direct-usage' }>): Promise<void> | void;
    delegate(controller: string, request: Extract<RemoteAgentRequest, { op: 'delegate' }>): Promise<boolean>;
    forget(ownerDeviceId: string, guestPeer: string, cleanupEpoch: number,
      confirmedOwnership?: boolean): boolean;
  };
  reshare?: {
    canUse?(controller: string): boolean;
    sync(controller: string, entries: readonly RemoteAgentReshareEntry[], batch?: RemoteAgentReshareBatch): Promise<RemoteAgentReshareResult>;
    allows(controller: string, reshareKey: string | undefined): boolean;
  };
  captureOwner(): unknown;
  isOwnerCurrent(owner: unknown): boolean;
  runsRoot: string;
  archiveStartupId?: string;
  archiveGenerationLimit?: number;
  readMemory?: HostMemoryReader;
  idleResidentReclaim?: Partial<IdleResidentReclaimPolicy> | false;
  now?: () => number;
  relaySwitchLog?: RelaySwitchLog;
  log?: {
    debug?(message: string, meta?: Record<string, unknown>): void;
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export const MAX_DIRECT_GUEST_OPERATIONS = 1024;
const DIRECT_GUEST_QUEUE_WARN_INTERVAL_MS = 30_000;

export interface RunUsageRecord {
  kind: RemoteAgentEngineKind;
  providerId: string | null;
  memberKey: string;
  samples: GuestUsageSample[];
}

export interface GroupRelayMember {
  memberKey: string;
  agentDeviceId: string;
  providerId: string;
  sameAccount: boolean;
}

function localGroupMember(providerId: string): GroupRelayMember {
  return { memberKey: PROVIDER_GROUP_LOCAL_MEMBER_KEY, agentDeviceId: '', providerId, sameAccount: false };
}

export interface GroupRelayLoad {
  assertOpen?(providerId: string, member: GroupRelayMember, reshareKey?: string): void;
  setRunning(running: boolean): void;
  release(): void;
}

export type GroupRelayPlan =
  | { kind: 'local'; load?: GroupRelayLoad }
  | ({ kind: 'member'; load?: GroupRelayLoad; imageModelId?: string } & GroupRelayMember)
  | { kind: 'unavailable'; full?: true; usageLimit?: ProviderGroupUsageLimit; cooling?: ProviderGroupCoolingInfo };

function groupUnavailableAfterStartup(
  plan: Extract<GroupRelayPlan, { kind: 'unavailable' }>,
  failure: unknown,
): Error {
  if (plan.cooling && failure instanceof Error) {
    const { code } = remoteAgentErrorInfo(failure);
    if (code === 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED' || code === 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED'
      || code === 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED') return failure;
  }
  const error = providerGroupUnavailableError(plan);
  return failure instanceof Error && (failure.name === 'AgentStartupStoppedError' || failure.name === 'AgentNotAuthenticatedError')
    ? new AgentStartupStoppedError(error)
    : error;
}

interface RelayResumeSwitch {
  member: GroupRelayMember;
  nativeId: string;
  providerId: string;
  model: string;
  owner: unknown;
  failure: RemoteAgentErrorInfo;
  superseded?: true;
}

interface GroupSwitchRound {
  tried: Set<string>;
  at: number;
  relayResumeSwitch?: RelayResumeSwitch;
  pendingLocalQuota?: { token: string; providerId: string; model: string; nativeSessionId: string; kind: Run['kind'] };
}

interface GroupSwitchOffer {
  controller: string;
  hostSessionId: string;
  exclude: string[];
  expiresAt: number;
  relayResumeSwitch?: RelayResumeSwitch;
  trace?: { offer: RelaySwitchTrace; sourceDeviceId: string };
}

export interface RemoteAgentGroupRelayDeps {
  bindFastPolicy?(input: { group: string; deviceId?: string | null; sessionId: string; relay?: string }): Promise<void>;
  plan(input: {
    kind: RemoteAgentKind;
    model: string;
    providerId: string;
    capability?: 'image.generate';
    exclude: ReadonlySet<string>;
    reserve?: boolean;
    direct?: true;
    onlyMember?: string;
    reshareKey?: string;
  }): Promise<GroupRelayPlan | null>;
  noteReshareDenied?(agentDeviceId: string, reshareKey: string): void;
  connect(agentDeviceId: string): { invoke: RemoteAgentInvoke; poller: RemoteAgentPoller };
  isMemberAllowed?(providerId: string, memberKey: string): boolean;
  isSwitchMemberCurrent?(providerId: string, member: GroupRelayMember, reshareKey?: string): boolean;
  canSwitchMemberAccount?(input: { member: GroupRelayMember; relay: string; sessionId: string; model: string }): Promise<boolean>;
  noteStartFailure(providerId: string, member: GroupRelayMember, error: unknown, model?: string): boolean;
  noteRunFailure(providerId: string, member: GroupRelayMember, failure: RelayRunFailure, model?: string): boolean;
  trackRun(providerId: string, memberKey: string): GroupRelayLoad;
  forget(agentDeviceId: string, relay: string): Promise<void>;
}

interface RelayBackend {
  modelAccess?: boolean;
  client: RemoteAgentRunClient;
  member: GroupRelayMember;
  attempt: number;
  started: boolean;
  turnRunning: boolean;
  activity: Record<string, unknown>;
  pushChain: Promise<void>;
  slowPushLogged?: boolean;
  model?: string;
  load: GroupRelayLoad;
}

interface Upload {
  controller: string;
  chunks: Array<Buffer | undefined>;
  bytes: number;
  touchedAt: number;
  firstChunkAt: number;
  lastChunkAt: number;
}

interface PendingReverse {
  resolve(reply: RemoteAgentReply): void;
  reject(error: Error): void;
}

interface CompanyTurn {
  handle: AgentSessionHandle;
  providerId: string;
  invalidated?: true;
  recovery?: {
    meter: ReturnType<typeof createGuestUsageMeter>;
    baselined: boolean;
    piSettlement?: string;
    piReceipts: Set<string>;
  };
}

interface Run {
  switchOfferTrace?: RelaySwitchTrace;
  switchTrace?: RelaySwitchTrace;
  switchTraceSourceDeviceId?: string;
  reportingReceipt?: string;
  reportingRouteGeneration?: number;
  authorizedUsage?: CaptureCompanyUsage;
  turnUsage?: CaptureCompanyUsage;
  companyTurn?: CompanyTurn;
  groupProviderId?: string;
  groupRouted?: boolean;
  id: string;
  sessionId?: string;
  resumeSessionId?: string;
  controller: string;
  trust: RemoteAgentControllerTrust;
  hostSessionId?: string;
  forkWorkspaceIds?: string[];
  workspaceSegments?: WorkspaceSegments;
  imageDeliveryEpoch?: number;
  acceptsImageDeliveryReceipts?: boolean;
  acceptsNativeHistoryBackup?: boolean;
  nativeHistoryCheckpoint?: { token: string; nativeId: string; assistantSha256: string };
  owner: unknown;
  kind: RemoteAgentEngineKind;
  log: EventLog;
  lastReadAt: number;
  activeAt: number;
  heldAt?: number;
  relayWalkApproval?: { approval: RemoteAgentWalkApproval; receivedAt: number };
  asyncQuestionsPending?: number;
  rewindPending?: boolean;
  idleReclaimed?: boolean;
  closedAt?: number;
  archiveMarker?: string;
  closing: boolean;
  startupAbort?: AbortController;
  handle?: AgentSessionHandle;
  tunnel?: RunTunnel;
  releaseAttachmentPreservation?: () => void;
  execStartupBatches?: Map<string, ReturnType<typeof createExecServerStartupBatch>>;
  execBatchWindowDepth?: number;
  execStartupHandoffPending?: boolean;
  turn1OutputSeen?: boolean;
  postStartupMcpReplayUntil?: number;
  attachmentsDir: string;
  workspaceDir?: string;
  virtualRoot?: string;
  pending: Map<string, PendingReverse>;
  calls: Map<string, 'running' | 'done'>;
  pushSeq: Set<number>;
  pushParts: Map<string, string>;
  providerId?: string;
  authorizedModel?: string;
  controllerReservePercent?: number;
  reserveCheckFailing?: boolean;
  guestRoute?: GuestProviderRouteBinding;
  ownerRoute?: OwnerProviderRouteBinding;
  contextWindowBudget?: { requested: number | null; applied: number | null };
  compactionPolicy?: ModelCompactionPolicy | null;
  modelChange?: Promise<void>;
  runtimeSelectionPending?: boolean;
  standbyTurn?: { complete(): Promise<void>; pending: boolean; countsLocally?: true; stopped?: boolean; completing?: Promise<void> };
  standbyAdmission?: { cancelled: boolean };
  guestExecution?: ReturnType<NonNullable<RemoteAgentHostDeps['captureGuestExecution']>>;
  usageMeter?: ReturnType<typeof createGuestUsageMeter>;
  lastState?: string;
  stateTimer?: ReturnType<typeof setInterval>;
  unsubscribeCapabilities?: () => void;
  relayKey?: string;
  reshareKey?: string;
  relay?: RelayBackend;
  acceptsGroupSwitch?: boolean;
  localAccountSwitchOnly?: boolean;
  groupLoad?: GroupRelayLoad;
  relayMeter?: RelayMeter;
  groupFreshStart?: { avoid: readonly string[] };
  groupResumed?: boolean;
  localWs?: Set<string>;
  activeTurn?: boolean;
  terminalOwnership?: RemoteTurnTerminalOwnership;
  abortRequested?: boolean;
  turnRunning?: boolean;
  accountFailure?: { delivery: Promise<void>; deliver?: () => void };
  lastSendCallId?: string;
}

export function mirrorSegments(realPath: string): string[] {
  const parts = realPath.split(/[\\/]+/).filter(Boolean);
  return parts.slice(-(MAX_ANCESTOR_LEVELS + 1)).map((part) => {
    const cleaned = part
      .replace(/^([A-Za-z]):$/, '$1')
      // eslint-disable-next-line no-control-regex -- 控制字符是显式清洗目标
      .replace(/[<>:"|?*\u0000-\u001f]/g, '_')
      .replace(/[. ]+$/, '')
      .slice(0, 64);
    return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : '_';
  });
}

async function mergeLocalPermissions(
  file: string,
  personal: { allow?: string[]; deny?: string[]; ask?: string[] },
): Promise<void> {
  let current: { permissions?: Record<string, unknown> } = {};
  try {
    current = JSON.parse(await fsp.readFile(file, 'utf8')) as typeof current;
  } catch {
    current = {};
  }
  const merged: Record<string, string[]> = {};
  for (const key of ['allow', 'deny', 'ask'] as const) {
    const existing = Array.isArray(current.permissions?.[key])
      ? (current.permissions![key] as unknown[]).filter((item): item is string => typeof item === 'string')
      : [];
    const rules = [...new Set([...existing, ...(personal[key] ?? [])])];
    if (rules.length) merged[key] = rules;
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify({ permissions: merged }, null, 2));
}

function isStoppedAgentStartup(error: unknown): error is AgentStartupStoppedError | AgentNotAuthenticatedError {
  return error instanceof AgentStartupStoppedError || error instanceof AgentNotAuthenticatedError;
}

function fail(code: string, message: string): never {
  throw new Error(`[${code}] ${message}`);
}

function builtinKindOf(kind: RemoteAgentEngineKind): RemoteAgentKind {
  if (kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND) {
    fail('REMOTE_AGENT_UNSUPPORTED', 'plugin engines do not take part in sharing or provider groups');
  }
  return kind;
}

function failProviderNotAllowed(): never {
  fail('REMOTE_AGENT_PROVIDER_NOT_ALLOWED', 'this provider is not allowed for remote use on this computer');
}

function isModelSwitchProbe(method: RemoteAgentMethod): boolean {
  return method === 'requiresModelSwitchRebuild' || method === 'previewModelSwitch';
}

function readRemoteRuntimeAxes(value: unknown): {
  effort: Parameters<NonNullable<AgentSessionHandle['setEffort']>>[0] | null;
  fastMode: boolean | 'ultrafast';
} | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object') fail('REMOTE_AGENT_INVALID', 'invalid runtime settings');
  const { effort, fastMode } = value as { effort?: unknown; fastMode?: unknown };
  if ((effort !== null && !isSupportedRuntimeEffort(effort)) ||
      (typeof fastMode !== 'boolean' && fastMode !== 'ultrafast')) {
    fail('REMOTE_AGENT_INVALID', 'invalid effort or Fast setting');
  }
  return { effort, fastMode };
}

export { remoteAgentErrorInfo };

function isAccountFailure(failure: RelayRunFailure): boolean {
  const decision = decideProviderGroupFailure(failure, 'run');
  return isAccountUsageLimitError(failure) || (decision.action === 'switch' && decision.cause === 'auth');
}

function isAccountSendFailure(failure: RemoteAgentErrorInfo): boolean {
  return isAccountUsageLimitError(failure)
    || failure.code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED'
    || failure.message.startsWith('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED]')
    || failure.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE'
    || failure.message.startsWith('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
}

function isPluginAccountFailure(failure: RelayRunFailure): boolean {
  if (failure.reason === ACP_ACTION_REQUIRED_REASON) return false;
  return isAccountFailure(failure) || failure.message?.startsWith('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]') === true;
}

function pluginAccountSendFailureOf(error: unknown, info: RemoteAgentErrorInfo): RelayRunFailure | null {
  if (isAccountSendFailure(info)
    || info.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE'
    || info.message.startsWith('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]')) {
    return info;
  }
  const cause = pluginEngineFailureCause(error);
  if (cause === error) return null;
  const signals = providerGroupFailureSignals(cause);
  return isAccountFailure(signals) ? signals : null;
}

function safeCall<T>(fn: (() => T) | undefined): T | undefined {
  if (!fn) return undefined;
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export function snapshotHandleState(handle: AgentSessionHandle): Record<string, unknown> {
  const planMode = safeCall(handle.getPlanMode?.bind(handle));
  const executionPlanMode = handle.getExecutionPlanMode
    ? (safeCall(handle.getExecutionPlanMode.bind(handle)) ?? null)
    : planMode;
  const state: Record<string, unknown> = {
    id: handle.id,
    model: handle.model,
    usage: safeCall(() => handle.getUsageSnapshot()),
    turnRunning: safeCall(handle.isTurnRunning?.bind(handle)),
    preparing: safeCall(handle.isPreparingUserTurn?.bind(handle)),
    currentTurnId: safeCall(handle.getCurrentTurnId?.bind(handle)),
    planMode,
    executionPlanMode,
    fastMode: safeCall(handle.getFastMode?.bind(handle)),
    effort: safeCall(handle.getEffort?.bind(handle)),
    backgroundTasks: safeCall(handle.listBackgroundTasks?.bind(handle)),
    pendingWake: safeCall(handle.countPendingWakeContinuations?.bind(handle)),
    requestSessionId: handle.requestSessionId,
    codexThreadModelProviderId: handle.codexThreadModelProviderId,
    codexThreadMayHaveRollout: handle.codexThreadMayHaveRollout,
    disabledSkillPaths: handle.disabledSkillPaths,
    negotiatedCapabilities: handle.negotiatedCapabilities,
    requiresRuntimeRecycleForExtraDirs: safeCall(handle.requiresRuntimeRecycleForExtraDirs?.bind(handle)),
  };
  for (const key of Object.keys(state)) if (state[key] === undefined) delete state[key];
  return JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
}

function activityBusy(state: Record<string, unknown>): boolean {
  return state.turnRunning === true
    || state.preparing === true
    || (Array.isArray(state.backgroundTasks) && state.backgroundTasks.length > 0)
    || (typeof state.pendingWake === 'number' && state.pendingWake > 0);
}

function handleActivity(handle: AgentSessionHandle): Record<string, unknown> {
  return {
    turnRunning: safeCall(handle.isTurnRunning?.bind(handle)),
    preparing: safeCall(handle.isPreparingUserTurn?.bind(handle)),
    backgroundTasks: safeCall(handle.listBackgroundTasks?.bind(handle)),
    pendingWake: safeCall(handle.countPendingWakeContinuations?.bind(handle)),
  };
}

function describeHandle(handle: AgentSessionHandle, shadowDir: string, mirrorRoot: string, extraDirs: readonly string[], writableDirs: readonly string[], virtualWorkspace: boolean, previousMirrorRoots: readonly string[] = []): Record<string, unknown> {
  const methods = REMOTE_AGENT_METHODS.filter((method) => typeof (handle as unknown as Record<string, unknown>)[method] === 'function');
  return {
    id: handle.id,
    agentKind: handle.agentKind,
    model: handle.model,
    shadowDir,
    mirrorRoot,
    extraDirs,
    writableDirs,
    virtualWorkspace,
    imessageSendContext: true,
    cindySendContext: true,
    ...(previousMirrorRoots.length ? { previousMirrorRoots } : {}),
    methods,
    ...(handle.requestSessionId ? { requestSessionId: handle.requestSessionId } : {}),
    ...(handle.codexProxyActive !== undefined ? { codexProxyActive: handle.codexProxyActive } : {}),
    ...(handle.codexHostKey ? { codexHostKey: handle.codexHostKey } : {}),
    ...(handle.codexCindyRemoteCompactionCompatible !== undefined
      ? { codexCindyRemoteCompactionCompatible: handle.codexCindyRemoteCompactionCompatible }
      : {}),
    ...(handle.codexProductPromptDelivery ? { codexProductPromptDelivery: handle.codexProductPromptDelivery } : {}),
    state: snapshotHandleState(handle),
  };
}

const archiveProcessEpoch = randomUUID();
const archiveMarkerId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function createRemoteAgentHost(deps: RemoteAgentHostDeps) {
  const archiveEpoch = deps.archiveStartupId ?? archiveProcessEpoch;
  const archiveGenerationLimit = deps.archiveGenerationLimit ?? 4096;
  const now = deps.now ?? Date.now;
  function boundProvider(run: Run): string | null {
    return (run.hostSessionId ? deps.readHostedSessionProvider?.(run.hostSessionId) : null)
      ?? run.ownerRoute?.currentProvider() ?? run.providerId ?? null;
  }
  function settleRunWindow(run: Run, model: string, providerId: string | null, requested: number | null) {
    const resolve = deps.settleContextWindowBudget;
    return resolve ? hostedContextWindowBudget(
      { model, contextWindowBudget: requested ?? undefined },
      builtinKindOf(run.kind),
      providerId,
      resolve,
      run.trust === 'guest' ? { guest: true } : undefined,
    ).contextWindowBudget ?? null : null;
  }
  function snapshotAppliedSelection(handle: AgentSessionHandle): AppliedRemoteRuntimeSelection {
    return { model: handle.model, effort: handle.getEffort?.() || null, fastMode: handle.getFastMode?.() ?? false };
  }
  async function applyNativeRuntimeSelection(handle: AgentSessionHandle, model: string, providerId: string,
    axes: NonNullable<ReturnType<typeof readRemoteRuntimeAxes>>) {
    try {
      return await handle.applyHostedRuntimeSelection?.(model, { ...axes, providerId });
    } catch {
      fail('REMOTE_AGENT_RUNTIME_UNCONFIRMED', 'The execution computer could not apply the requested runtime settings.');
    }
  }
  async function confirmRuntimeSelection(run: Run, handle: AgentSessionHandle,
    applied: AppliedRemoteRuntimeSelection | undefined, requestedModel: string,
    providerId: string | undefined, runtimeAxes: NonNullable<ReturnType<typeof readRemoteRuntimeAxes>>,
    deviceId: string | null | undefined) {
    const { model, effort, fastMode } = applied ?? {};
    if (!model || !providerId || !deviceId || effort !== runtimeAxes.effort || fastMode !== runtimeAxes.fastMode) {
      fail('REMOTE_AGENT_PROVIDER_NOT_ALLOWED', 'The execution computer did not apply the requested runtime settings.');
    }
    const state = snapshotAppliedSelection(handle);
    const selected = await deps.providerAccess?.resolve(builtinKindOf(run.kind), requestedModel,
      providerId, run.controller, run.sessionId, { runtimeAxes: { effort, fastMode }, actualModel: model });
    if (selected !== providerId || run.ownerRoute?.currentProvider() !== providerId || run.closing || run.handle !== handle ||
        handle.model !== model || (handle.getEffort?.() || null) !== state.effort ||
        (effort !== null && state.effort !== effort) || (handle.getFastMode?.() ?? false) !== fastMode ||
        deps.runtimeSelectionDeviceId?.() !== deviceId || !deps.isOwnerCurrent(run.owner) ||
        !deps.isControllerAuthorized(run.controller) || !deps.providerAccess?.isAllowed(providerId, run.controller, requestedModel, run.sessionId)) {
      fail('REMOTE_AGENT_PROVIDER_NOT_ALLOWED', 'The execution computer could not confirm the requested model and source.');
    }
    return { deviceId, providerId, requestedModel, model, effort, fastMode };
  }
  const textJobs = createRemoteTextJobs(deps);
  const sharedImageJobs = createSharedImageJobs(({ reason, notSent }) =>
    deps.log?.warn('shared image generation failed', { reason, notSent }));
  const remoteDecisionJobs = createRemoteDecisionJobs();
  const utilityTextJobs = createRemoteHostedJobs<RemoteUtilityTextOutput>({ perController: 4 });

  function releaseHostedModelJob<Output extends object>(
    jobs: RemoteHostedJobs<Output>, controller: string, request: { requestId: string; relay?: string },
  ): { usage?: RemoteDecisionUsage } {
    const deliver = !request.relay || (!deps.captureGuestExecution && !deps.capturePoolGuestExecution) || trustOf(controller) !== 'guest'
      || !!safeCall(() => jobs.read(controller, request.requestId, request.relay));
    const usage = jobs.release(controller, request.requestId, request.relay);
    return deliver && usage ? { usage } : {};
  }

  async function listHostedModels<Model>(
    controller: string, request: { relay?: string; reshareKey?: string }, list: HostedModelList<Model>,
  ): Promise<Model[]> {
    const owner = deps.captureOwner();
    const isGuest = trustOf(controller) === 'guest';
    const guestExecution = isGuest ? deps.captureGuestExecution?.(controller) ?? deps.capturePoolGuestExecution?.(controller) : undefined;
    const isCurrent = () => deps.isOwnerCurrent(owner) && deps.isControllerAuthorized(controller);
    const assertCurrent = () => {
      if (!isCurrent() || (guestExecution && !guestExecution.current())
        || (isGuest && request.relay && !deps.reshare?.allows(controller, request.reshareKey))) failProviderNotAllowed();
    };
    assertCurrent();
    const isAllowed = (providerId: string, model: string) =>
      isCurrent() && safeCall(() => deps.providerAccess?.isAllowed(providerId, controller, model)) === true;
    const models = await list(controller, isGuest, isAllowed, {
      ...(request.relay ? { relay: request.relay } : {}),
      ...(request.reshareKey ? { reshareKey: request.reshareKey } : {}),
    });
    assertCurrent();
    return models;
  }

  function startHostedModelJob<Command extends { action: string }, Model extends { providerId: string }, Output extends { providerId: string }>(
    controller: string,
    request: { requestId: string; providerId: string; model: string; relay?: string; reshareKey?: string },
    driver: {
      jobs: RemoteHostedJobs<Output>;
      kinds?: readonly RemoteAgentKind[];
      supportsLocal(): boolean;
      runLocal(assertRoute: () => void, signal: AbortSignal, onUsage: (usage: RemoteDecisionUsage) => void,
        ownComputer: boolean): Promise<RemoteHostedOutcome<Output>>;
      supportsMember(caps: RemoteAgentCaps): boolean;
      listMember(invoke: (command: Command) => Promise<unknown>, options: { relay?: string; reshareKey?: string }): Promise<Model[]>;
      pick(models: readonly Model[]): Model | undefined;
      runMember(invoke: (command: Command) => Promise<unknown>, model: Model,
        route: { requestId: string; providerId: string; relay: string; reshareKey?: string },
        signal: AbortSignal, onUsage: (usage: RemoteDecisionUsage) => void): Promise<RemoteHostedOutcome<Output>>;
    },
  ): void {
    const owner = deps.captureOwner();
    const trust = trustOf(controller);
    const isGuest = trust === 'guest';
    const guestExecution = isGuest ? deps.captureGuestExecution?.(controller) ?? deps.capturePoolGuestExecution?.(controller) : undefined;
    const effectiveTrust: RemoteAgentControllerTrust = request.relay ? 'guest' : trust;
    const recordUsage = (memberKey: string, usage: RemoteDecisionUsage | undefined) => {
      if (!usage || !usage.samples.length || !deps.isOwnerCurrent(owner)) return;
      const record = effectiveTrust === 'guest' ? guestExecution?.recordGuestUsage ?? deps.recordGuestUsage : deps.recordOwnerUsage;
      if (!record) return;
      try {
        record(controller, { kind: usage.kind, providerId: request.providerId, memberKey, samples: usage.samples });
      } catch (error) {
        deps.log?.warn('remote model usage record failed', { requestId: request.requestId, error: String(error) });
      }
    };
    const assertAllowed = () => {
      if (!deps.isOwnerCurrent(owner) || !deps.isControllerAuthorized(controller) || (guestExecution && !guestExecution.current())
        || (isGuest && request.relay && !deps.reshare?.allows(controller, request.reshareKey))
        || !deps.providerAccess?.isAllowed(request.providerId, controller, request.model)) {
        failProviderNotAllowed();
      }
    };
    let assertResultRoute = assertAllowed;
    driver.jobs.start(controller, request.requestId, () => assertResultRoute(), async (signal, reportUsage) => {
      const runLocal = async (assertRoute: () => void) => {
        let observedUsage = false;
        const outcome = await driver.runLocal(assertRoute, signal, usage => {
          observedUsage = true;
          recordUsage(PROVIDER_GROUP_LOCAL_MEMBER_KEY, usage);
          reportUsage(usage);
        }, effectiveTrust !== 'guest');
        if (!observedUsage && outcome.usage) {
          recordUsage(PROVIDER_GROUP_LOCAL_MEMBER_KEY, outcome.usage);
          reportUsage(outcome.usage);
        }
        return outcome;
      };
      const reshareKey = reshareKeyForGuest(controller);
      const groupRelay = isGuest && !request.relay ? deps.groupRelay : undefined;
      if (!groupRelay) return runLocal(assertAllowed);
      const exclude = new Set<string>();
      const skipMember = (memberKey: string) => {
        if (exclude.has(memberKey)) fail('REMOTE_AGENT_UNAVAILABLE', 'no computer can run this model request');
        exclude.add(memberKey);
      };
      const kinds: readonly RemoteAgentKind[] = driver.kinds ?? ['codex', 'claude-code', 'pi'];
      while (!signal.aborted) {
        assertAllowed();
        let plan: GroupRelayPlan | null = null;
        for (const kind of kinds) {
          const candidate = await groupRelay.plan({
            kind, model: request.model, providerId: request.providerId, exclude, reserve: true, reshareKey,
          });
          if (candidate === null) { plan = null; break; }
          if (candidate.kind !== 'unavailable') { plan = candidate; break; }
          if (!plan || candidate.full || (!plan.full && (candidate.usageLimit || (!plan.usageLimit && candidate.cooling)))) {
            plan = candidate;
          }
        }
        if (plan?.kind === 'unavailable') throw providerGroupUnavailableError(plan);
        const member = plan?.kind === 'member' ? plan : plan?.kind === 'local' ? localGroupMember(request.providerId) : null;
        const assertRoute = () => {
          assertAllowed();
          if (member && !deps.decisionMemberAllowed?.(request.providerId, member, reshareKey)) failProviderNotAllowed();
        };
        const assertReadRoute = () => {
          try {
            assertRoute();
          } catch (error) {
            if (!isMemberBudgetPaused(error)) throw error;
          }
        };
        try {
          assertRoute();
          if (plan?.kind !== 'member') {
            if (plan?.kind === 'local' && !driver.supportsLocal()) {
              skipMember(PROVIDER_GROUP_LOCAL_MEMBER_KEY);
              continue;
            }
            assertResultRoute = assertRoute;
            plan?.load?.setRunning(true);
            return await runLocal(assertRoute);
          }
          const { invoke } = groupRelay.connect(plan.agentDeviceId);
          const preSend = plan.load?.assertOpen && (() => {
            assertRoute();
            plan.load?.assertOpen?.(request.providerId, plan, reshareKey);
          });
          const route = { relay: relayKeyFor(controller), ...(plan.sameAccount ? {} : { reshareKey }) };
          const supported = await RemoteAgentRunClient.caps(invoke).then(driver.supportsMember, () => false);
          const memberModels = supported
            ? await driver.listMember(command => {
              assertRoute();
              return invoke([command]);
            }, route).catch(() => null)
            : null;
          signal.throwIfAborted();
          assertRoute();
          const offered = memberModels && driver.pick(memberModels.filter(item => item.providerId === plan.providerId));
          if (!offered) {
            skipMember(plan.memberKey);
            continue;
          }
          plan.load?.setRunning(true);
          assertResultRoute = assertRoute;
          const outcome = await driver.runMember(command => {
            if (command.action === 'release') {
              if (!deps.isOwnerCurrent(owner)) failProviderNotAllowed();
            } else if (command.action === 'read') {
              assertReadRoute();
            } else {
              assertRoute();
            }
            if (command.action === 'start' && preSend) return invoke([command], { preSend });
            return invoke([command]);
          }, offered, {
            ...route,
            requestId: relayDecisionRequestIdFor(controller, request.requestId),
            providerId: plan.providerId,
          }, signal, usage => {
            recordUsage(plan.memberKey, usage);
            reportUsage(usage);
          });
          return outcome.ok ? { ...outcome, providerId: request.providerId } : outcome;
        } finally {
          plan?.load?.release();
        }
      }
      throw signal.reason;
    }, request.relay);
  }

  const runs = new Map<string, Run>();
  const relayLimits = createGroupRelayLimits(now, runs, (message, meta) => deps.log?.warn(message, meta));
  const unconfirmedNativeStops = new Map<string, Pick<Run,
    'id' | 'controller' | 'hostSessionId' | 'kind' | 'resumeSessionId' | 'archiveMarker' | 'sessionId'> & {
    nativeId: string;
    handle: AgentSessionHandle;
    retry?: Promise<boolean>;
  }>();
  type ArchiveGeneration = { owner: unknown; runId: string; marker: string; recovery?: true; restored?: true; outcome?: 'closed' | 'startup-ended' | 'denied' };
  const workerArchiveRuns = new Map<string, ArchiveGeneration>();
  function registerArchiveGeneration(scope: string, generation?: ArchiveGeneration): void {
    workerArchiveRuns.delete(scope);
    if (!generation) return;
    workerArchiveRuns.set(scope, generation);
    if (workerArchiveRuns.size > archiveGenerationLimit) workerArchiveRuns.delete(workerArchiveRuns.keys().next().value!);
  }
  type OpenAdmission = { controller: string; owner: unknown; sessionId?: string };
  const admitting = new Set<OpenAdmission>();
  const reportingHandshakes = new Map<string, { nonce?: string; expires: number; owner: unknown;
    route?: { run: Run; provider: string | null; generation?: number; model?: string };
    authorization?: { receipt: string; record: CaptureCompanyUsage } }>();
  const startingRuns = new WeakSet<Run>();
  const pendingStandbyCompletions = new Set<Run>();
  const uploads = new Map<string, Upload>();
  const groupSwitchTokens = new Map<string, GroupSwitchOffer>();
  const groupSwitchRounds = new Map<string, GroupSwitchRound>();
  const shadowLocks = new Map<string, Promise<unknown>>();
  const guestHomeLocks = new Map<string, Promise<unknown>>();
  const idleReclaimPolicy = resolveIdleResidentReclaimPolicy(deps.idleResidentReclaim);
  const memorySampler = createHostMemorySampler(deps.readMemory, {
    now,
    sampleIntervalMs: idleReclaimPolicy.memorySampleIntervalMs,
    maxAgeMs: idleReclaimPolicy.memorySampleMaxAgeMs,
  });
  const probingReclaimRuns = new WeakSet<Run>();
  const memoryReclaimInFlight = new Set<Run>();
  let lruPressureActive = false;
  let memoryPressureActive = false;
  let processV8PressureActive = false;
  let lastMemoryReclaimAt = -Infinity;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  const key = (controller: string, id: string) => `${controller}\0${id}`;
  function archiveScopePath(scope: string): string {
    return path.join(deps.runsRoot, 'worker-archive', createHash('sha256').update(scope).digest('hex'));
  }
  function archiveMarkerPath(scope: string): string {
    return path.join(archiveScopePath(scope), `${archiveEpoch}.${randomUUID()}`);
  }
  const limitDeviceOf = (controller: string) => parseProviderSharePeer(controller)?.deviceId ?? controller;
  function usageByDevice(limits: RemoteAgentLimits, trust: RemoteAgentControllerTrust, exclude?: Run): Map<string, number> {
    const separateOwner = limits.ownerPerDevice !== undefined || limits.ownerTotal !== undefined;
    const counts = new Map<string, number>();
    for (const run of runs.values()) {
      if (run === exclude || (separateOwner && run.trust !== trust)) continue;
      if (run.closedAt !== undefined && !startingRuns.has(run)) continue;
      const device = limitDeviceOf(run.controller);
      counts.set(device, (counts.get(device) ?? 0) + 1);
    }
    return counts;
  }
  function runCapacityLimit(controller: string, trust: RemoteAgentControllerTrust, exclude?: Run,
    limits = deps.readLimits?.() ?? DEFAULT_REMOTE_AGENT_LIMITS): 'DEVICE_LIMIT' | 'TOTAL_LIMIT' | undefined {
    const counts = usageByDevice(limits, trust, exclude);
    const perDevice = trust === 'owner' ? (limits.ownerPerDevice ?? limits.perDevice) : limits.perDevice;
    const total = trust === 'owner' ? (limits.ownerTotal ?? limits.total) : limits.total;
    if ((counts.get(limitDeviceOf(controller)) ?? 0) >= perDevice) {
      return 'DEVICE_LIMIT';
    }
    if ([...counts.values()].reduce((sum, count) => sum + count, 0) >= total) {
      return 'TOTAL_LIMIT';
    }
  }
  function assertRunCapacity(controller: string, trust: RemoteAgentControllerTrust, onDenied: () => void): void {
    const limit = runCapacityLimit(controller, trust);
    if (!limit) return;
    onDenied();
    fail('REMOTE_AGENT_BUSY', limit === 'DEVICE_LIMIT'
      ? '[DEVICE_LIMIT] remote task limit for this device reached'
      : '[TOTAL_LIMIT] remote task limit for the provider computer reached');
  }
  function idleForCapacity(run: Run): boolean {
    const handle = run.handle;
    if (!handle || !handle.id || handle.id === '<pending>' || handle.id === '<failed>'
      || run.relay || run.closedAt !== undefined || run.closing || startingRuns.has(run)
      || run.activeTurn !== false || run.abortRequested || run.standbyAdmission || run.standbyTurn?.pending
      || run.runtimeSelectionPending || workerHasActivity(run)
      || !deps.isOwnerCurrent(run.owner) || !delegatedRunAllowed(run)) return false;
    return handle.canResumeAfterClose
      ? safeCall(handle.canResumeAfterClose.bind(handle)) === true
      : run.kind !== REMOTE_AGENT_PLUGIN_ENGINE_KIND;
  }

  async function reclaimForCapacity(controller: string, payload: RemoteAgentOpenPayload, assertAllowed: () => void,
    stillNeeded: () => boolean, trust: RemoteAgentControllerTrust): Promise<void> {
    if (!stillNeeded() || idleReclaimMinutes() <= 0) return;
    const candidates = [...runs.values()].filter(run => run.controller === controller && run.relayKey === payload.relay
      && run.reshareKey === payload.reshareKey && run.sessionId !== payload.sessionId && !run.closing)
      .map(run => ({ run, activeAt: run.activeAt }))
      .sort((a, b) => a.activeAt - b.activeAt || a.run.id.localeCompare(b.run.id));
    const timeout = new AbortController();
    const deadline = delay(2_000, 'timeout' as const, { signal: timeout.signal, ref: false }).catch(() => 'timeout' as const);
    try {
      for (const { run, activeAt } of candidates) {
        if (run.activeAt !== activeAt || probingReclaimRuns.has(run) || !idleForCapacity(run)) continue;
        if (runCapacityLimit(controller, trust, run)) return;
        const { handle } = run;
        if (handle?.hasLiveBackgroundWork) {
          probingReclaimRuns.add(run);
          const probe = Promise.resolve().then(() => handle.hasLiveBackgroundWork!())
            .catch(() => true).finally(() => probingReclaimRuns.delete(run));
          const busy = await Promise.race([probe, deadline]);
          if (busy === 'timeout') return;
          if (busy !== false || run.handle !== handle || run.activeAt !== activeAt || !idleForCapacity(run)) continue;
        }
        assertAllowed();
        if (!stillNeeded() || idleReclaimMinutes() <= 0 || runCapacityLimit(controller, trust, run)) return;
        run.idleReclaimed = true;
        await finishRun(run, 'ended', 'navigation');
        return;
      }
    } finally {
      timeout.abort();
    }
  }

  async function prepareRunCapacity(controller: string, trust: RemoteAgentControllerTrust, runId: string, payload: RemoteAgentOpenPayload,
    assertAllowed: () => void, onDenied: () => void, signal?: AbortSignal): Promise<void> {
    if (!runCapacityLimit(controller, trust)) return;
    const hostSessionId = hostSessionIdFor(guestScopeOf(controller, payload.relay), payload.sessionId);
    const stillNeeded = () => !signal?.aborted && !runs.has(key(controller, runId))
      && !!runCapacityLimit(controller, trust);
    await withShadowLock(hostSessionId, async () => {
      if (!stillNeeded()) return;
      for (const other of runs.values()) {
        assertAllowed();
        if (other.controller !== controller || other.closedAt !== undefined) continue;
        if (other.sessionId !== payload.sessionId || other.relayKey !== payload.relay) {
          const resumeId = payload.options.resumeSessionId;
          if (resumeId && (other.handle?.id === resumeId || other.resumeSessionId === resumeId)) return;
          continue;
        }
        if (other.closing || startingRuns.has(other) || busyForReclaim(other)) return;
        if (runCapacityLimit(controller, trust, other)) return;
        await finishRun(other, 'superseded', 'navigation');
        return;
      }
      await reclaimForCapacity(controller, payload, assertAllowed, stillNeeded, trust);
    });
    if (runs.has(key(controller, runId))) return;
    assertRunCapacity(controller, trust, onDenied);
  }
  const trustOf = (controller: string): RemoteAgentControllerTrust => deps.controllerTrust?.(controller) ?? 'owner';
  const controllerDir = (controller: string) => createHash('sha256').update(controller).digest('hex').slice(0, 16);
  const guestScopeOf = (controller: string, relay: string | undefined) =>
    (relay ? `${controller}\0relay:${relay}` : controller);
  const guestHomeFor = (scope: string) => path.join(deps.runsRoot, 'guest-homes', controllerDir(scope));
  const workspaceLayouts = createWorkspaceLayoutStore(path.join(deps.runsRoot, 'workspace-layouts'),
    (message, details) => deps.log?.warn(message, details));
  const skillCache = createRemoteSkillCache(path.join(deps.runsRoot, 'skill-cache'), now);

  interface GuestSessionRecord {
    controller: string;
    relay?: string;
    hostSessionIds: string[];
    nativeIds: string[];
    attachmentRunIds?: string[];
    forkWorkspaces?: Record<string, string[]>;
    members?: Record<string, GroupRelayMember>;
    relayDevices?: string[];
    forgetPending?: string[];
    directOwnerDeviceId?: string;
    directOwnerScopeKey?: string;
    cleanupEpoch?: number;
    lastDirectForgetId?: string;
  }
  const guestIndexFile = path.join(deps.runsRoot, 'guest-sessions.json');
  const guestDigest = (scope: string) => createHash('sha256').update(scope).digest('hex').slice(0, 32);
  let guestIndex: Promise<Map<string, GuestSessionRecord>> | null = null;
  let guestIndexWrite: Promise<void> = Promise.resolve();
  const runStarts = new WeakMap<Run, Promise<void>>();
  const runDisposals = new Map<Run, Promise<void>>();
  type DirectGuestOutcome = { ok: true; value: unknown } | { ok: false; error: unknown };
  interface DirectGuestOperation {
    ready: boolean;
    run(): Promise<unknown>;
    settle(outcome: DirectGuestOutcome): void;
  }
  interface DirectGuestFlight {
    owner: unknown;
    work: Promise<unknown>;
  }
  interface DirectGuestQueue {
    waiting: DirectGuestOperation[];
    running?: DirectGuestOperation;
    pending: Map<string, DirectGuestFlight>;
    mutationEpoch: number;
    allocation?: DirectGuestFlight & { key: string };
  }
  const directGuestLocks = new Map<string, DirectGuestQueue>();
  let directGuestOperations = 0;
  let directGuestQueueWarnAt: number | undefined;
  let directGuestQueueWarnSuppressed = 0;

  function drainDirectGuestQueue(queue: DirectGuestQueue): void {
    if (queue.running || !queue.waiting[0]?.ready) return;
    const operation = queue.waiting.shift()!;
    queue.running = operation;
    void Promise.resolve().then(() => operation.run()).then(
      value => operation.settle({ ok: true, value }),
      error => operation.settle({ ok: false, error }),
    );
  }

  function withDirectGuestLock(peer: string, fn: () => Promise<unknown>,
    dedupe?: { kind: 'forget' | 'revoke' | 'allocate'; key: string },
    preparation?: Promise<boolean>): Promise<unknown> {
    void preparation?.catch(() => undefined);
    const ownerScope = deps.directGuestExecution?.ownerScope();
    if (!ownerScope) fail('REMOTE_AGENT_INVALID', 'direct guest account is unavailable');
    const scope = JSON.stringify([ownerScope, peer]);
    const previous = directGuestLocks.get(scope);
    const queue: DirectGuestQueue = previous
      ?? { waiting: [], pending: new Map<string, DirectGuestFlight>(), mutationEpoch: 0 };
    const allocationKey = dedupe?.kind === 'allocate' ? dedupe.key : undefined;
    const dedupeKey = dedupe && dedupe.kind !== 'allocate'
      && JSON.stringify([dedupe.kind, dedupe.kind === 'revoke' ? queue.mutationEpoch : null, dedupe.key]);
    const duplicate = allocationKey ? queue.allocation?.key === allocationKey ? queue.allocation : undefined
      : dedupeKey ? queue.pending.get(dedupeKey) : undefined;
    if (duplicate && deps.isOwnerCurrent(duplicate.owner)) return duplicate.work;
    queue.allocation = undefined;
    if (dedupe?.kind !== 'revoke') queue.mutationEpoch += 1;
    if (directGuestOperations >= MAX_DIRECT_GUEST_OPERATIONS) {
      const at = now();
      if (directGuestQueueWarnAt !== undefined && at >= directGuestQueueWarnAt
        && at - directGuestQueueWarnAt < DIRECT_GUEST_QUEUE_WARN_INTERVAL_MS) {
        directGuestQueueWarnSuppressed += 1;
      } else {
        const suppressed = directGuestQueueWarnSuppressed;
        directGuestQueueWarnAt = at;
        directGuestQueueWarnSuppressed = 0;
        deps.log?.warn('remote agent direct guest operation queue is full', {
          stage: 'queue',
          reason: 'capacity',
          activeCount: directGuestOperations,
          queueCount: directGuestLocks.size,
          limit: MAX_DIRECT_GUEST_OPERATIONS,
          suppressed,
        });
      }
      fail('REMOTE_AGENT_BUSY', 'too many pending shared task operations');
    }
    const owner = deps.captureOwner();
    directGuestOperations += 1;
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    const work = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
    let settled = false;
    const operation: DirectGuestOperation = {
      ready: preparation === undefined,
      run: async () => {
        if (disposed || !deps.isOwnerCurrent(owner) || deps.directGuestExecution?.ownerScope() !== ownerScope) {
          fail('REMOTE_AGENT_UNAVAILABLE', 'direct guest account changed');
        }
        return fn();
      },
      settle: outcome => {
        if (settled) return;
        settled = true;
        const index = queue.waiting.indexOf(operation);
        if (index >= 0) queue.waiting.splice(index, 1);
        if (queue.running === operation) queue.running = undefined;
        directGuestOperations -= 1;
        if (dedupeKey && queue.pending.get(dedupeKey)?.work === work) queue.pending.delete(dedupeKey);
        if (queue.allocation?.work === work) queue.allocation = undefined;
        if (!queue.running && queue.waiting.length === 0) directGuestLocks.delete(scope);
        if (outcome.ok) resolve(outcome.value);
        else reject(outcome.error);
        drainDirectGuestQueue(queue);
      },
    };
    queue.waiting.push(operation);
    if (dedupeKey) queue.pending.set(dedupeKey, { owner, work });
    if (allocationKey) queue.allocation = { key: allocationKey, owner, work };
    directGuestLocks.set(scope, queue);
    if (preparation) {
      void preparation.then(needed => {
        if (!needed) operation.settle({ ok: true, value: undefined });
        else { operation.ready = true; drainDirectGuestQueue(queue); }
      }, error => operation.settle({ ok: false, error }));
    }
    drainDirectGuestQueue(queue);
    return work;
  }

  function parseGuestIndex(raw: string): Map<string, GuestSessionRecord> {
    const invalid = (): never => { throw new Error('Remote agent guest session index is invalid'); };
    const object = (value: unknown): value is Record<string, unknown> =>
      !!value && typeof value === 'object' && !Array.isArray(value);
    const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
    const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value);
    const list = (value: unknown, valid: (item: unknown) => boolean = nonempty): string[] => {
      if (value === undefined) return [];
      if (!Array.isArray(value) || !value.every(valid)) invalid();
      return value as string[];
    };
    const parsed: unknown = JSON.parse(raw);
    if (!object(parsed)) invalid();
    const map = new Map<string, GuestSessionRecord>();
    for (const [digest, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!object(value)) invalid();
      const record = value as Record<string, unknown>;
      if (!nonempty(record.controller) || (record.relay !== undefined && !nonempty(record.relay))) invalid();
      if (digest !== guestDigest(guestScopeOf(record.controller as string, record.relay as string | undefined))) invalid();
      list(record.hostSessionIds, uuid);
      list(record.nativeIds);
      list(record.attachmentRunIds, uuid);
      list(record.relayDevices);
      list(record.forgetPending);
      if (record.forkWorkspaces !== undefined) {
        if (!object(record.forkWorkspaces)) invalid();
        for (const [nativeId, ids] of Object.entries(record.forkWorkspaces as Record<string, unknown>)) {
          if (!nativeId || ids === undefined) invalid();
          list(ids, uuid);
        }
      }
      if (record.members !== undefined) {
        if (!object(record.members)) invalid();
        for (const [nativeId, member] of Object.entries(record.members as Record<string, unknown>)) {
          if (!nativeId || !object(member)) return invalid();
          if (!nonempty(member.memberKey)
            || (!nonempty(member.agentDeviceId) && !(member.agentDeviceId === ''
              && member.memberKey === PROVIDER_GROUP_LOCAL_MEMBER_KEY)) || !nonempty(member.providerId)
            || (member.sameAccount !== undefined && typeof member.sameAccount !== 'boolean')) invalid();
          member.sameAccount ??= false;
        }
      }
      if (record.directOwnerDeviceId !== undefined
        && (!nonempty(record.directOwnerDeviceId) || record.directOwnerDeviceId.length > 128)) invalid();
      if (record.directOwnerScopeKey !== undefined
        && (!nonempty(record.directOwnerScopeKey) || record.directOwnerScopeKey.length > 512)) invalid();
      if (record.cleanupEpoch !== undefined
        && (!Number.isSafeInteger(record.cleanupEpoch) || (record.cleanupEpoch as number) < 0)) invalid();
      if (record.lastDirectForgetId !== undefined && !uuid(record.lastDirectForgetId)) invalid();
      if (record.directOwnerDeviceId !== undefined || record.directOwnerScopeKey !== undefined
        || record.cleanupEpoch !== undefined || record.lastDirectForgetId !== undefined) {
        if (record.relay !== undefined || parseProviderSharePeer(record.controller as string)?.role !== 'guest') invalid();
      }
      map.set(digest, { ...record, hostSessionIds: list(record.hostSessionIds),
        nativeIds: list(record.nativeIds) } as unknown as GuestSessionRecord);
    }
    return map;
  }

  function loadGuestIndex(): Promise<Map<string, GuestSessionRecord>> {
    guestIndex ??= fsp.readFile(guestIndexFile, 'utf8').then(parseGuestIndex, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return new Map<string, GuestSessionRecord>();
      throw error;
    }).catch((error) => {
      guestIndex = null;
      throw error;
    });
    return guestIndex;
  }

  function applyGuestIndexUpdates(map: Map<string, GuestSessionRecord>,
    updates: ReadonlyMap<string, GuestSessionRecord | undefined>): void {
    for (const [digest, record] of updates) {
      if (record) map.set(digest, record);
      else map.delete(digest);
    }
  }

  interface PendingNonStrictGuestWrite {
    map: Map<string, GuestSessionRecord>;
    promise: Promise<void>;
    resolve: () => void;
  }
  const activeGuestIndexTmpFiles = new Set<string>();
  let guestIndexStaleTmpCleanup: Promise<number> | null = null;
  let pendingNonStrictGuestWrite: PendingNonStrictGuestWrite | null = null;
  let nonStrictGuestDrainScheduled = false;

  function ensureGuestIndexStaleTmpCleaned(): Promise<number> {
    guestIndexStaleTmpCleanup ??= cleanupStaleTmpFiles(guestIndexFile, {
      activeTmpFiles: activeGuestIndexTmpFiles,
    }).catch(() => 0);
    return guestIndexStaleTmpCleanup;
  }

  async function writeGuestIndexSnapshot(snapshot: Map<string, GuestSessionRecord>, guard?: () => void): Promise<void> {
    await writeAtomicJsonFile(guestIndexFile, JSON.stringify(Object.fromEntries(snapshot)), {
      activeTmpFiles: activeGuestIndexTmpFiles,
      ...(guard ? { assertWritable: guard } : {}),
    });
    void ensureGuestIndexStaleTmpCleaned();
  }

  function createDeferredNonStrictGuestWrite(map: Map<string, GuestSessionRecord>): PendingNonStrictGuestWrite {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => { resolve = res; });
    return { map, promise, resolve };
  }

  function scheduleNonStrictGuestDrain(): void {
    if (nonStrictGuestDrainScheduled) return;
    nonStrictGuestDrainScheduled = true;
    guestIndexWrite = guestIndexWrite
      .then(() => Promise.resolve())
      .then(async () => {
        nonStrictGuestDrainScheduled = false;
        const batch = pendingNonStrictGuestWrite;
        if (!batch) return;
        pendingNonStrictGuestWrite = null;
        try {
          await writeGuestIndexSnapshot(batch.map);
        } catch (error) {
          deps.log?.warn('remote agent guest session index write failed', { error: String(error) });
        } finally {
          batch.resolve();
        }
      });
  }

  function requeueNonStrictGuestWrite(batch: PendingNonStrictGuestWrite): void {
    if (!pendingNonStrictGuestWrite) {
      pendingNonStrictGuestWrite = batch;
      scheduleNonStrictGuestDrain();
      return;
    }
    void pendingNonStrictGuestWrite.promise.then(() => batch.resolve());
  }

  function persistGuestIndex(map: Map<string, GuestSessionRecord>, strict = false,
    updates?: ReadonlyMap<string, GuestSessionRecord | undefined>
      | ((current: Map<string, GuestSessionRecord>) => ReadonlyMap<string, GuestSessionRecord | undefined>),
    guard?: () => void): Promise<void> {
    if (!strict && !guard && updates === undefined) {
      if (pendingNonStrictGuestWrite?.map === map) return pendingNonStrictGuestWrite.promise;
      const batch = createDeferredNonStrictGuestWrite(map);
      pendingNonStrictGuestWrite = batch;
      scheduleNonStrictGuestDrain();
      return batch.promise;
    }

    let guardRejected = false;
    const guarded = guard
      ? () => {
        try {
          guard();
        } catch (error) {
          guardRejected = true;
          throw error;
        }
      }
      : undefined;

    const commit = guestIndexWrite.then(async () => {
      const absorbed = pendingNonStrictGuestWrite?.map === map ? pendingNonStrictGuestWrite : null;
      if (absorbed) pendingNonStrictGuestWrite = null;
      try {
        guarded?.();
        const pending = typeof updates === 'function' ? updates(map) : updates;
        if (pending?.size === 0) {
          if (absorbed) requeueNonStrictGuestWrite(absorbed);
          return;
        }
        const next = pending ? new Map(map) : map;
        if (pending) applyGuestIndexUpdates(next, pending);
        await writeGuestIndexSnapshot(next, guarded);
        if (pending) applyGuestIndexUpdates(map, pending);
        absorbed?.resolve();
      } catch (error) {
        if (guardRejected) {
          absorbed?.resolve();
          if (pendingNonStrictGuestWrite?.map === map) {
            const deferred = pendingNonStrictGuestWrite;
            pendingNonStrictGuestWrite = null;
            deferred.resolve();
          }
        } else if (absorbed) {
          requeueNonStrictGuestWrite(absorbed);
        }
        throw error;
      }
    });
    guestIndexWrite = commit.catch((error) => {
      deps.log?.warn('remote agent guest session index write failed', { error: String(error) });
    });
    if (strict) return commit;
    if (guard) return commit.catch((error) => { if (guardRejected) throw error; });
    return guestIndexWrite;
  }

  async function recordDirectGuestOwner(ownerDeviceId: string,
    guest: { shareId: string; memberId: string; guestDeviceId: string; cleanupEpoch?: number }): Promise<void> {
    const peer = providerShareGuestPeer(guest.shareId, guest.memberId, guest.guestDeviceId);
    const map = await loadGuestIndex();
    const digest = guestDigest(peer);
    await persistGuestIndex(map, true, (current) => {
      const existing = current.get(digest);
      const ownerScopeKey = deps.directGuestExecution?.ownerScope();
      if (!ownerScopeKey) fail('REMOTE_AGENT_INVALID', 'direct guest account is unavailable');
      if (existing?.relay || (existing?.directOwnerDeviceId && existing.directOwnerDeviceId !== ownerDeviceId)
        || (existing?.directOwnerScopeKey && existing.directOwnerScopeKey !== ownerScopeKey)) {
        fail('REMOTE_AGENT_INVALID', 'direct guest ownership does not match this computer');
      }
      return new Map([[digest, {
        ...(existing ?? { controller: peer, hostSessionIds: [], nativeIds: [] }),
        directOwnerDeviceId: ownerDeviceId,
        directOwnerScopeKey: ownerScopeKey,
        cleanupEpoch: Math.max(existing?.cleanupEpoch ?? 0, guest.cleanupEpoch ?? 0),
      }]]);
    });
  }

  async function recordGuestSession(
    controller: string,
    relay: string | undefined,
    hostSessionId: string,
    nativeIds: ReadonlyArray<string | undefined>,
    member?: GroupRelayMember,
    forkWorkspaceIds?: readonly string[],
    attachmentRunId?: string,
  ): Promise<void> {
    const map = await loadGuestIndex();
    const digest = guestDigest(guestScopeOf(controller, relay));
    const update = (current: Map<string, GuestSessionRecord>) => {
      const existing = current.get(digest);
      const record = existing ? { ...existing, hostSessionIds: [...existing.hostSessionIds],
        nativeIds: [...existing.nativeIds] }
        : { controller, ...(relay ? { relay } : {}), hostSessionIds: [], nativeIds: [] };
      let changed = !current.has(digest) || reviveForgottenRecord(record);
      if (!record.hostSessionIds.includes(hostSessionId)) {
        record.hostSessionIds.push(hostSessionId);
        changed = true;
      }
      if (attachmentRunId && !record.attachmentRunIds?.includes(attachmentRunId)) {
        record.attachmentRunIds = [...(record.attachmentRunIds ?? []), attachmentRunId];
        changed = true;
      }
      for (const id of nativeIds) {
        if (id && !record.nativeIds.includes(id)) {
          record.nativeIds.push(id);
          changed = true;
        }
        if (id && forkWorkspaceIds?.length) {
          const ancestors = [...new Set([...(record.forkWorkspaces?.[id] ?? []), ...forkWorkspaceIds])];
          if (ancestors.length !== record.forkWorkspaces?.[id]?.length) {
            record.forkWorkspaces = { ...record.forkWorkspaces, [id]: ancestors };
            changed = true;
          }
        }
        if (id && member && record.members?.[id]?.memberKey !== member.memberKey) {
          record.members = { ...record.members, [id]: { ...member } };
          changed = true;
        }
      }
      return changed ? new Map([[digest, record]]) : new Map<string, GuestSessionRecord>();
    };
    if (!relay && map.get(digest)?.directOwnerDeviceId) {
      await persistGuestIndex(map, true, update);
    } else {
      const pending = update(map);
      if (!pending.size) return;
      applyGuestIndexUpdates(map, pending);
      await persistGuestIndex(map);
    }
  }

  async function forkWorkspacesFor(scope: string, nativeId: string | undefined): Promise<string[]> {
    if (!nativeId) return [];
    return (await loadGuestIndex()).get(guestDigest(scope))?.forkWorkspaces?.[nativeId] ?? [];
  }

  function reviveForgottenRecord(record: GuestSessionRecord): boolean {
    if (!record.forgetPending?.length) return false;
    record.relayDevices = [...new Set([...(record.relayDevices ?? []), ...record.forgetPending])];
    delete record.forgetPending;
    return true;
  }

  async function recordRelayDevice(controller: string, hostSessionId: string, agentDeviceId: string): Promise<void> {
    const map = await loadGuestIndex();
    const digest = guestDigest(controller);
    const record = map.get(digest) ?? { controller, hostSessionIds: [], nativeIds: [] };
    let changed = !map.has(digest) || reviveForgottenRecord(record);
    if (!record.hostSessionIds.includes(hostSessionId)) {
      record.hostSessionIds.push(hostSessionId);
      changed = true;
    }
    if (!record.relayDevices?.includes(agentDeviceId)) {
      record.relayDevices = [...(record.relayDevices ?? []), agentDeviceId];
      changed = true;
    }
    if (!changed) return;
    map.set(digest, record);
    await persistGuestIndex(map);
  }

  async function guestOwnsSession(controller: string, relay: string | undefined, nativeId: string): Promise<boolean> {
    const map = await loadGuestIndex();
    return map.get(guestDigest(guestScopeOf(controller, relay)))?.nativeIds.includes(nativeId) ?? false;
  }

  async function relayMemberOf(controller: string, nativeId: string): Promise<GroupRelayMember | null> {
    const map = await loadGuestIndex();
    return map.get(guestDigest(controller))?.members?.[nativeId] ?? null;
  }

  function withShadowLock<T>(hostSessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = shadowLocks.get(hostSessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
    shadowLocks.set(hostSessionId, tail);
    void tail.finally(() => {
      if (shadowLocks.get(hostSessionId) === tail) shadowLocks.delete(hostSessionId);
    });
    return next;
  }

  function withGuestHomeLock<T>(guestDirName: string, fn: () => Promise<T>): Promise<T> {
    const prev = guestHomeLocks.get(guestDirName) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
    guestHomeLocks.set(guestDirName, tail);
    void tail.finally(() => {
      if (guestHomeLocks.get(guestDirName) === tail) guestHomeLocks.delete(guestDirName);
    });
    return next;
  }

  function ensureSweep(): void {
    if (sweepTimer) return;
    sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS);
    (sweepTimer as { unref?: () => void }).unref?.();
  }

  function stopSweepIfIdle(): void {
    if (runs.size === 0) {
      lruPressureActive = false;
      memoryPressureActive = false;
      processV8PressureActive = false;
      memoryReclaimInFlight.clear();
    }
    if (sweepTimer && runs.size === 0 && uploads.size === 0 && pendingStandbyCompletions.size === 0) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  function idleReclaimMinutes(): number {
    return (deps.readLimits?.() ?? DEFAULT_REMOTE_AGENT_LIMITS).idleMinutes ?? 0;
  }

  function busyForReclaim(run: Run): boolean {
    if (run.heldAt !== undefined && now() - run.heldAt < REMOTE_HOLD_FRESH_MS) return true;
    if (run.pending.size > 0 || run.rewindPending) return true;
    for (const status of run.calls.values()) if (status === 'running') return true;
    if (run.relay) return !run.relay.started || activityBusy(run.relay.activity);
    if (!run.handle) return true;
    if (activityBusy(handleActivity(run.handle))) return true;
    if (safeCall(run.handle.hasPendingHostOperation?.bind(run.handle)) === true) return true;
    if (safeCall(run.handle.hasActiveBackgroundWork?.bind(run.handle)) === true) return true;
    if (safeCall(run.handle.isCompactingDeliveredReply?.bind(run.handle)) === true) return true;
    return false;
  }

  function workerHasActivity(run: Run): boolean {
    return !!(run.activeTurn || run.turnRunning || run.handle?.isTurnRunning?.()
      || busyForReclaim(run) || (run.asyncQuestionsPending ?? 0) > 0);
  }

  async function workerIsIdle(run: Run): Promise<boolean> {
    return !workerHasActivity(run) && !(await run.handle?.hasLiveBackgroundWork?.());
  }

  function canResumeRunAfterReclaim(run: Run): boolean {
    if (run.relay) return true;
    return safeCall(run.handle?.canResumeAfterClose?.bind(run.handle)) !== false;
  }

  function reclaimColdRun(
    run: Run,
    trigger: 'lru' | 'memory-pressure',
    minIdleMs: number,
    t: number,
    meta: Record<string, unknown>,
    onSettled?: (reclaimed: boolean) => void,
  ): boolean {
    if (probingReclaimRuns.has(run)) return false;
    const finishGentle = (checkAt: number) => {
      deps.log?.info('remote agent: gently reclaiming cold idle run', {
        runId: run.id,
        trigger,
        idleSeconds: Math.floor((checkAt - run.activeAt) / 1000),
        ...meta,
      });
      run.idleReclaimed = true;
      void finishRun(run, 'ended', 'navigation').finally(() => onSettled?.(true));
    };
    if (typeof run.handle?.hasLiveBackgroundWork === 'function') {
      const handle = run.handle;
      probingReclaimRuns.add(run);
      void Promise.resolve()
        .then(() => handle.hasLiveBackgroundWork!())
        .catch(() => true)
        .then((liveWork) => {
          probingReclaimRuns.delete(run);
          if (disposed || run.closedAt !== undefined || run.closing || run.handle !== handle) {
            onSettled?.(false);
            return;
          }
          const checkAt = now();
          if (liveWork) {
            run.activeAt = checkAt;
            onSettled?.(false);
            return;
          }
          let currentReclaimMs = 0;
          try {
            currentReclaimMs = idleReclaimMinutes() * 60_000;
          } catch {
            onSettled?.(false);
            return;
          }
          if (currentReclaimMs <= 0) {
            onSettled?.(false);
            return;
          }
          if (busyForReclaim(run) || (run.asyncQuestionsPending ?? 0) > 0 || !canResumeRunAfterReclaim(run)) {
            onSettled?.(false);
            return;
          }
          if (checkAt - run.activeAt < minIdleMs) {
            onSettled?.(false);
            return;
          }
          finishGentle(checkAt);
        });
      return true;
    }
    finishGentle(t);
    return true;
  }

  function sweep(): void {
    const t = now();
    for (const run of pendingStandbyCompletions) {
      if (!deps.isOwnerCurrent(run.owner)) {
        pendingStandbyCompletions.delete(run);
        continue;
      }
      void completeStandbyTurn(run).catch(error => {
        deps.log?.warn('standby completion retry deferred', { runId: run.id, error: String(error) });
      });
    }
    for (const [uploadKey, upload] of uploads) {
      if (t - upload.touchedAt > UPLOAD_IDLE_MS) uploads.delete(uploadKey);
    }
    let reclaimMs = 0;
    try {
      reclaimMs = idleReclaimMinutes() * 60_000;
    } catch (error) {
      deps.log?.warn('remote agent: idle reclaim setting unavailable', { error: String(error) });
    }
    let idleLocalCount = 0;
    const earlyCandidates: Run[] = [];
    for (const run of runs.values()) {
      if (run.closedAt !== undefined) {
        const retainMs = run.idleReclaimed ? REMOTE_AGENT_HOST_IDLE_MS : REMOTE_AGENT_HOST_RETAIN_MS;
        if (t - run.closedAt > retainMs) void disposeRun(run);
        continue;
      }
      if (!deps.isControllerAuthorized(run.controller) || !delegatedRunAllowed(run)) {
        void finishRun(run, 'access-revoked', 'navigation');
      } else if (!deps.isOwnerCurrent(run.owner)) {
        void finishRun(run, 'account-changed', 'account-boundary');
      } else if (t - run.lastReadAt > REMOTE_AGENT_HOST_IDLE_MS) {
        void finishRun(run, 'controller-gone', 'navigation');
      } else if (run.closing) {
        continue;
      } else if (busyForReclaim(run)) {
        run.activeAt = t;
      } else if (reclaimMs > 0 && canResumeRunAfterReclaim(run) && t - run.activeAt >= reclaimMs) {
        deps.log?.info('remote agent: reclaiming an idle run', { runId: run.id, idleMinutes: reclaimMs / 60_000 });
        run.idleReclaimed = true;
        void finishRun(run, 'ended', 'navigation');
      } else if (!run.relay && !startingRuns.has(run) && !probingReclaimRuns.has(run)) {
        idleLocalCount += 1;
        if ((run.asyncQuestionsPending ?? 0) === 0 && canResumeRunAfterReclaim(run)) {
          earlyCandidates.push(run);
        }
      }
    }
    if (reclaimMs <= 0) {
      lruPressureActive = false;
      memoryPressureActive = false;
      processV8PressureActive = false;
    } else if (idleLocalCount > 0 || memoryPressureActive || processV8PressureActive) {
      earlyCandidates.sort((a, b) => (a.activeAt - b.activeAt) || a.id.localeCompare(b.id));
      const evicted = new Set<Run>();

      const lruHigh = idleReclaimPolicy.maxIdleResident;
      if (lruHigh > 0) {
        const lruLow = idleReclaimPolicy.targetIdleResident;
        const lruEligible = earlyCandidates.filter(run => t - run.activeAt >= idleReclaimPolicy.lruMinIdleMs);
        if (idleLocalCount > lruHigh && lruEligible.length > 0) lruPressureActive = true;
        else if (idleLocalCount <= lruLow || (idleLocalCount <= lruHigh && lruEligible.length === 0)) lruPressureActive = false;
        if (lruPressureActive && lruEligible.length > 0) {
          const budget = Math.min(Math.max(0, idleLocalCount - lruLow), idleReclaimPolicy.lruMaxEvictPerSweep);
          let taken = 0;
          for (const run of lruEligible) {
            if (taken >= budget) break;
            if (!reclaimColdRun(run, 'lru', idleReclaimPolicy.lruMinIdleMs, t, {
              idleLocalCount,
              maxIdleResident: lruHigh,
              targetIdleResident: lruLow,
            })) continue;
            evicted.add(run);
            idleLocalCount -= 1;
            taken += 1;
          }
          if (idleLocalCount <= lruLow) lruPressureActive = false;
        }
      } else {
        lruPressureActive = false;
      }

      if (idleReclaimPolicy.memoryPressureEnabled) {
        const pressureEligible = earlyCandidates.filter(
          run => !evicted.has(run) && t - run.activeAt >= idleReclaimPolicy.memoryPressureMinIdleMs,
        );
        const cooldownElapsed = memoryReclaimInFlight.size === 0
          && t - lastMemoryReclaimAt >= idleReclaimPolicy.memoryPressureCooldownMs;
        const usesProcessV8Fallback = () => !deps.readMemory && process.platform === 'darwin';
        if (cooldownElapsed && (pressureEligible.length > 0 || memoryPressureActive || processV8PressureActive)) {
          const snapshot = memorySampler.sample(t);
          let active = false;
          let meta: Record<string, unknown> = {};
          if (snapshot) {
            const evaluation = evaluateMemoryPressure(snapshot, memoryPressureActive, idleReclaimPolicy);
            memoryPressureActive = evaluation.active;
            if (usesProcessV8Fallback()) {
              processV8PressureActive = memoryPressureActive
                && evaluateV8HeapPressure(snapshot, processV8PressureActive, idleReclaimPolicy);
            }
            active = memoryPressureActive;
            meta = {
              ...(active ? pressureLogFields(snapshot, idleReclaimPolicy, evaluation.systemSources) : {}),
              availableMiB: Math.round(snapshot.availableBytes / (1024 * 1024)),
              totalMiB: Math.round(snapshot.totalBytes / (1024 * 1024)),
              enterMiB: Math.round(evaluation.enterBytes / (1024 * 1024)),
              exitMiB: Math.round(evaluation.exitBytes / (1024 * 1024)),
              ...(snapshot.pressureLevel ? { pressureLevel: snapshot.pressureLevel } : {}),
              ...(snapshot.compressedBytes !== undefined
                ? { compressedMiB: Math.round(snapshot.compressedBytes / (1024 * 1024)) }
                : {}),
            };
          } else if (usesProcessV8Fallback()) {
            const v8Sample = readValidProcessV8Pressure();
            processV8PressureActive = v8Sample
              ? evaluateV8HeapPressure(v8Sample, processV8PressureActive, idleReclaimPolicy)
              : false;
            active = processV8PressureActive;
            if (active && v8Sample) meta = pressureLogFields(v8Sample, idleReclaimPolicy);
          }
          if (active && pressureEligible.length > 0) {
            let taken = 0;
            for (const run of pressureEligible) {
              if (taken >= idleReclaimPolicy.memoryPressureEvictBatch) break;
              memoryReclaimInFlight.add(run);
              if (!reclaimColdRun(run, 'memory-pressure', idleReclaimPolicy.memoryPressureMinIdleMs, t, meta, (reclaimed) => {
                memoryReclaimInFlight.delete(run);
                if (reclaimed) {
                  lastMemoryReclaimAt = Math.max(lastMemoryReclaimAt, now());
                  memorySampler.invalidate();
                }
              })) {
                memoryReclaimInFlight.delete(run);
                continue;
              }
              evicted.add(run);
              idleLocalCount -= 1;
              taken += 1;
            }
          }
        }
      } else {
        memoryPressureActive = false;
        processV8PressureActive = false;
      }
    }
    stopSweepIfIdle();
  }

  function stagedBytes(controller: string): number {
    let total = 0;
    for (const upload of uploads.values()) if (upload.controller === controller) total += upload.bytes;
    return total;
  }

  function openTimingOf(controller: string, payload: RemoteAgentPayload): RelaySwitchOpenTiming {
    const receivedAt = performance.now();
    const upload = 'json' in payload ? undefined : uploads.get(key(controller, payload.uploadId));
    return upload ? { receivedAt, upload: {
      firstChunkAt: upload.firstChunkAt, lastChunkAt: upload.lastChunkAt, bytes: upload.bytes, chunks: upload.chunks.length,
    } } : { receivedAt };
  }

  async function resolvePayload(controller: string, payload: RemoteAgentPayload): Promise<unknown> {
    if ('json' in payload) return payload.json;
    const uploadKey = key(controller, payload.uploadId);
    const upload = uploads.get(uploadKey);
    if (!upload || upload.chunks.length !== payload.chunks) fail('REMOTE_AGENT_EXPIRED', 'upload is missing or expired');
    for (let index = 0; index < payload.chunks; index += 1) {
      if (!upload.chunks[index]) fail('REMOTE_AGENT_EXPIRED', 'upload is incomplete');
    }
    const gz = Buffer.concat(upload.chunks as Buffer[]);
    if (gz.length !== payload.bytes) fail('REMOTE_AGENT_INVALID', 'upload size mismatch');
    uploads.delete(uploadKey);
    const raw = await gunzipAsync(gz, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    return JSON.parse(raw.toString('utf8')) as unknown;
  }

  function discardPayload(controller: string, payload: RemoteAgentPayload): void {
    if ('json' in payload) return;
    uploads.delete(key(controller, payload.uploadId));
    stopSweepIfIdle();
  }

  const imagePreparation = new WeakMap<Run, Promise<void>>();

  function stripRemoteImagePath(stream: { t?: string; event?: AgentEvent }): { t?: string; event?: AgentEvent } {
    const data = stream.event?.data as Record<string, unknown> | null;
    if (data?.kind !== 'generation') return stream;
    const metadata = { ...data };
    delete metadata.path;
    return { ...stream, event: { ...stream.event!, data: { ...metadata, pathOrigin: 'remote-agent' } } };
  }

  function append(run: Run, item: unknown, upstream?: GeneratedImageUpstream): void {
    let stream = item as { t?: string; event?: AgentEvent };
    const isCodexImage = stream.t === 'event' && stream.event?.type === 'image' && stream.event.source === 'codex';
    if (isCodexImage) {
      const data = stream.event!.data as Record<string, unknown> | null;
      if (data?.kind === 'generation') {
        stream = { ...stream, event: { ...stream.event!, data: { ...data, deliveryEpoch: run.imageDeliveryEpoch } } };
        item = stream;
      }
    }
    const prepare = isCodexImage && Boolean(deps.prepareImageEvent && run.hostSessionId);
    if (isCodexImage && !prepare) {
      stream = stripRemoteImagePath(stream);
      item = stream;
    }
    const previous = imagePreparation.get(run);
    if (prepare || previous) {
      const pending = (previous ?? Promise.resolve()).then(async () => {
        let next = item;
        if (prepare) {
          try {
            next = { ...stream, event: await deps.prepareImageEvent!(run.hostSessionId!, stream.event!, upstream, run.acceptsImageDeliveryReceipts === true) };
          } catch {
            next = stripRemoteImagePath(stream);
          }
        }
        if (deps.isOwnerCurrent(run.owner) && deps.isControllerAuthorized(run.controller)) appendPrepared(run, next);
      });
      imagePreparation.set(run, pending);
      const settled = () => { if (imagePreparation.get(run) === pending) imagePreparation.delete(run); };
      void pending.then(settled, settled);
      return;
    }
    appendPrepared(run, item);
  }

  function appendPrepared(run: Run, item: unknown): void {
    const line = item as { t?: unknown; event?: { type?: unknown } };
    if (line.t !== 'state') run.activeAt = now();
    if (line.t === 'event' && line.event?.type === 'done') run.rewindPending = false;
    if (run.log.append(item)) return;
    if (!run.closing) {
      deps.log?.warn('remote agent event log overflow; ending run', { runId: run.id });
      void finishRun(run, 'overflow', 'navigation');
    }
  }

  function emitState(run: Run): void {
    if (!run.handle || run.closing) return;
    const state = snapshotHandleState(run.handle);
    void completeStandbyTurn(run).catch(error => {
      deps.log?.warn('standby completion deferred', { runId: run.id, error: String(error) });
    });
    if (typeof state.turnRunning === 'boolean') {
      run.turnRunning = state.turnRunning;
      if (run.activeTurn === undefined && state.turnRunning) {
        confirmCompanyTurn(run, true);
        run.activeTurn = true;
      }
      run.groupLoad?.setRunning(state.turnRunning);
    }
    const serialized = JSON.stringify(state);
    if (serialized === run.lastState) return;
    run.lastState = serialized;
    append(run, { t: 'state', state });
    if (run.workspaceSegments) {
      void workspaceLayouts.record(controllerDir(guestScopeOf(run.controller, run.relayKey)), [
        typeof state.id === 'string' ? state.id : undefined,
        typeof state.requestSessionId === 'string' ? state.requestSessionId : undefined,
      ], run.workspaceSegments);
    }
    if ((run.trust === 'guest' || run.forkWorkspaceIds?.length) && run.hostSessionId) {
      void recordGuestSession(run.controller, run.relayKey, run.hostSessionId, [
        typeof state.id === 'string' ? state.id : undefined,
        typeof state.requestSessionId === 'string' ? state.requestSessionId : undefined,
      ], undefined, run.forkWorkspaceIds).catch((error) => {
        deps.log?.warn('remote agent guest session index update failed', { error: String(error) });
      });
    }
  }

  function reverse(run: Run, request: RemoteAgentReverseRequest, signal?: AbortSignal): Promise<RemoteAgentReply> {
    if (run.closing) return Promise.reject(new Error('[REMOTE_AGENT_EXPIRED] task has ended'));
    if (signal?.aborted) return Promise.reject(new Error('aborted'));
    const requestId = randomUUID();
    return new Promise<RemoteAgentReply>((resolve, reject) => {
      const onAbort = () => {
        if (!run.pending.delete(requestId)) return;
        append(run, { t: 'cancel', requestId });
        reject(new Error('aborted'));
      };
      run.pending.set(requestId, {
        resolve: (reply) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(reply);
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      append(run, { t: 'request', requestId, request });
    });
  }

  async function reverseHttp(run: Run, request: TunnelHttpRequest, signal: AbortSignal): Promise<TunnelHttpResponse> {
    const mcpSessionDelete = isMcpSessionDeleteRequest(request);
    if (mcpSessionDelete && isClosingRun(run) && !signal.aborted) {
      return { status: 204, headers: [] };
    }
    let reply: RemoteAgentReply;
    try {
      reply = await reverse(run, {
        type: 'http',
        method: request.method,
        path: request.path,
        headers: request.headers,
        ...(request.body ? { body: request.body.toString('base64') } : {}),
      }, signal);
    } catch (error) {
      if (mcpSessionDelete && isClosingRun(run) && !signal.aborted) {
        return { status: 204, headers: [] };
      }
      throw error;
    }
    if (reply.type === 'http') {
      return {
        status: reply.status,
        headers: reply.headers,
        ...(reply.body ? { body: Buffer.from(reply.body, 'base64') } : {}),
      };
    }
    if (mcpSessionDelete && isClosingRun(run) && !signal.aborted) {
      return { status: 204, headers: [] };
    }
    if (reply.type === 'error') {
      return {
        status: 502,
        headers: [['content-type', 'application/json']],
        body: Buffer.from(JSON.stringify({ error: reply.error })),
      };
    }
    return { status: 502, headers: [] };
  }

  async function writeAttachment(run: Run, data: Buffer, ext: string): Promise<string> {
    await fsp.mkdir(run.attachmentsDir, { recursive: true });
    const file = path.join(run.attachmentsDir, `${createHash('sha256').update(data).digest('hex').slice(0, 24)}.${ext}`);
    await fsp.writeFile(file, data);
    return file;
  }

  function shadowSessionRoot(controller: string, hostSessionId: string): string {
    return path.join(deps.runsRoot, 'workspaces', controllerDir(controller), hostSessionId);
  }

  function shadowWorkspaceDir(controller: string, hostSessionId: string, segments: WorkspaceSegments): string {
    return path.join(shadowSessionRoot(controller, hostSessionId), 'fs', 'workspace', ...segments);
  }

  async function prepareShadow(
    controller: string,
    payload: RemoteAgentOpenPayload,
    hostSessionId: string,
    trust: RemoteAgentControllerTrust,
    kind: RemoteAgentEngineKind,
    workspaceSegments: WorkspaceSegments,
  ): Promise<{ shadowDir: string; mirrorRoot: string; shortcutLayout: ExecServerShortcutLayout; sessionRoot: string; extraDirs: string[]; writableDirs: string[]; projectText(text: string): string; controllerManagedSkills?: { claudePluginRoots: string[]; hostedManagedSkillDirs?: string[] } }> {
    const sessionRoot = shadowSessionRoot(controller, hostSessionId);
    const instructionBytes = (data: Buffer, fileDir: string): Buffer => (
      trust === 'guest'
        ? Buffer.from(neutralizeExternalImports(data.toString('utf8'), fileDir, sessionRoot), 'utf8')
        : data
    );
    const markdownBytes = (data: Buffer, file: string): Buffer => (
      /\.(?:md|markdown|txt)$/i.test(file) ? instructionBytes(data, path.dirname(file)) : data
    );
    const mirrorRoot = path.join(sessionRoot, 'fs');
    const segments = payload.virtualWorkspace
      ? ['workspace', ...workspaceSegments]
      : mirrorSegments(payload.workspace.workingDir);
    const shadowDir = path.join(mirrorRoot, ...segments);
    await fsp.rm(sessionRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await fsp.mkdir(shadowDir, { recursive: true });
    if (payload.virtualWorkspace) await Promise.all(['home', 'tmp'].map((name) => fsp.mkdir(path.join(mirrorRoot, name), { recursive: true })));
    const foreignPath = payload.workspace.platform === 'win32' ? path.win32 : path.posix;
    const realWorkspace = foreignPath.resolve(payload.workspace.workingDir);
    const virtualByReal = new Map<string, string>();
    const virtualFor = (raw: string): string => {
      const resolved = foreignPath.resolve(raw);
      const key = payload.workspace.platform === 'win32' ? resolved.toLowerCase() : resolved;
      const existing = virtualByReal.get(key);
      if (existing) return existing;
      const relative = foreignPath.relative(realWorkspace, resolved);
      const insideWorkspace = relative === '' || (!relative.startsWith('..') && !foreignPath.isAbsolute(relative));
      const virtual = insideWorkspace
        ? path.join(shadowDir, ...relative.split(/[\\/]+/).filter(Boolean))
        : path.join(mirrorRoot, 'additional', 'dir-v2-' + createHash('sha256').update(key).digest('hex').slice(0, 24));
      virtualByReal.set(key, virtual);
      return virtual;
    };
    const virtualAll = [...payload.workspace.extraDirs, ...payload.workspace.writableDirs]
      .map((dir) => payload.virtualWorkspace ? virtualFor(dir) : dir);
    if (payload.virtualWorkspace) await Promise.all([...new Set(virtualAll)].map((dir) => fsp.mkdir(dir, { recursive: true })));
    const extraCount = payload.workspace.extraDirs.length;
    const pathAliases: ExecutorPathAlias[] = [{ from: payload.workspace.workingDir, to: shadowDir }];
    if (payload.virtualWorkspace && payload.workspace.homeDir) {
      const homeRoot = path.join(mirrorRoot, 'home');
      pathAliases.push({ from: payload.workspace.homeDir, to: homeRoot });
      if (payload.workspace.homeDirRealPath) {
        pathAliases.push({ from: payload.workspace.homeDir, to: path.join(mirrorRoot, 'additional', 'home-entry'), exact: true });
        pathAliases.push({ from: payload.workspace.homeDirRealPath, to: path.join(mirrorRoot, 'additional', 'home-real'), exact: true });
        pathAliases.push({ from: payload.workspace.homeDirRealPath, to: homeRoot });
      }
    }
    let realParent = payload.workspace.workingDir;
    let virtualParent = shadowDir;
    const mappedAncestors: string[] = [];
    const taskAncestors: string[] = [payload.workspace.workingDir];
    const workspaceRoot = path.join(mirrorRoot, 'workspace');
    const resolvedWorkspaceRoot = path.resolve(workspaceRoot);
    const mappedLevels = payload.virtualWorkspace ? workspaceSegments.length : MAX_ANCESTOR_LEVELS;
    for (let up = 1; up <= mappedLevels; up += 1) {
      const nextReal = foreignPath.dirname(realParent);
      if (nextReal === realParent) break;
      realParent = nextReal;
      taskAncestors[up] = realParent;
      const nextVirtual = path.dirname(virtualParent);
      if (payload.virtualWorkspace && path.resolve(nextVirtual) === resolvedWorkspaceRoot) continue;
      virtualParent = nextVirtual;
      mappedAncestors[up] = virtualParent;
      pathAliases.push({ from: realParent, to: virtualParent });
    }
    const twinDir = payload.virtualWorkspace ? twinWorkspaceDir(shadowDir, mirrorRoot) : null;
    let twinMappedRoot: string | undefined;
    if (twinDir) {
      const resolvedMirrorRoot = path.resolve(mirrorRoot);
      let twinReal = realWorkspace;
      let twinParent = path.resolve(twinDir);
      for (;;) {
        const nextTwin = path.dirname(twinParent);
        const nextReal = foreignPath.dirname(twinReal);
        if (nextTwin === twinParent || nextTwin === resolvedMirrorRoot || nextTwin === resolvedWorkspaceRoot
          || nextReal === twinReal || foreignPath.dirname(nextReal) === nextReal) break;
        twinParent = nextTwin;
        twinReal = nextReal;
      }
      twinMappedRoot = twinParent;
    }
    const twinTopSegment = twinDir ? path.relative(workspaceRoot, path.resolve(twinDir)).split(path.sep)[0] : '';
    const ancestorAbsence = payload.virtualWorkspace && payload.ancestorMarkers
      ? payload.ancestorMarkers.levels.flatMap(({ up, present }) => {
          const dir = mappedAncestors[up];
          const towardWorkspace = path.basename(up === 1 ? shadowDir : mappedAncestors[up - 1] ?? '');
          const absent = payload.ancestorMarkers!.names.filter((name) =>
            !present.includes(name) && name !== towardWorkspace && (dir !== workspaceRoot || name !== twinTopSegment),
          );
          return dir && absent.length ? [{ dir, absent: new Set(absent) }] : [];
        })
      : [];
    const samePathFormat = (payload.workspace.platform === 'win32') === (process.platform === 'win32');
    const taskAncestorAbsence = payload.virtualWorkspace && payload.ancestorMarkers && samePathFormat
      ? payload.ancestorMarkers.levels.flatMap(({ up, present }) => {
          const dir = taskAncestors[up];
          const towardWorkspace = foreignPath.basename(taskAncestors[up - 1] ?? '');
          const absent = payload.ancestorMarkers!.names.filter((name) => !present.includes(name) && name !== towardWorkspace);
          return dir && absent.length ? [{ dir, absent: new Set(absent) }] : [];
        })
      : [];
    [...payload.workspace.extraDirs, ...payload.workspace.writableDirs].forEach((from, index) => {
      pathAliases.push({ from, to: virtualAll[index] });
    });
    const projectText = (text: string) => payload.virtualWorkspace ? projectPathText(text, pathAliases) : text;
    const inside = (target: string, root: string) => target.startsWith(`${root}${path.sep}`);
    const placements = new Map<string, string>();
    const relocated = new Set<string>();
    let privateImportDir: string | undefined;
    const imports = [];
    for (const file of payload.importFiles ?? []) {
      if (file.base === 'session') {
        const target = path.resolve(sessionRoot, ...file.path.split('/'));
        if (inside(target, sessionRoot) && target !== mirrorRoot && !inside(target, mirrorRoot)) {
          imports.push({ file, target });
        }
        continue;
      }
      if (placements.has(file.path)) continue;
      let target = path.resolve(shadowDir, ...file.path.split('/'));
      if (!inside(target, payload.virtualWorkspace ? virtualParent : mirrorRoot)) {
        if (!payload.virtualWorkspace || trust !== 'owner' || kind !== 'claude-code') continue;
        const ext = path.posix.extname(file.path);
        if (!/^\.[a-z0-9_-]{1,64}$/i.test(ext) && ext !== '') continue;
        if (!privateImportDir) {
          const reserved = new Set<string>();
          for (const entry of payload.importFiles ?? []) {
            if (entry.base !== 'session') continue;
            const resolved = path.resolve(sessionRoot, ...entry.path.split('/'));
            const top = path.relative(sessionRoot, resolved).split(path.sep)[0];
            reserved.add(top.toLowerCase().replace(/[. ]+$/, ''));
          }
          let name = 'imports';
          for (let index = 1; reserved.has(name); index++) name = `imports-${index}`;
          privateImportDir = path.join(sessionRoot, name);
        }
        const id = createHash('sha256').update(file.path).digest('hex').slice(0, 32);
        target = path.join(privateImportDir, id + ext);
        if (!inside(target, privateImportDir)) continue;
        relocated.add(file.path);
      }
      placements.set(file.path, target);
      imports.push({ file, target });
    }
    if (relocated.size) {
      for (const file of payload.projectFiles) {
        const target = path.join(shadowDir, ...file.path.split('/'));
        if (inside(target, shadowDir)) placements.set(file.path, target);
      }
    }
    const projectWithImports = (text: string, source: string): string => {
      const moved = relocated.has(source);
      const from = moved ? placements.get(source)! : path.resolve(shadowDir, ...source.split('/'));
      const sourceDir = foreignPath.resolve(realWorkspace, path.posix.dirname(source));
      const placeholders = new Map<string, string>();
      const references: string[] = [];
      const marker = randomUUID();
      for (const token of new Set(importTokens(text))) {
        if (path.win32.isAbsolute(token) || token.startsWith('~')) continue;
        for (const candidate of [token, token.replace(/[.,;:!?]+$/, '')]) {
          const original = foreignPath.resolve(sourceDir, candidate);
          const resolved = foreignPath.relative(realWorkspace, original).split(foreignPath.sep).join('/');
          const target = placements.get(resolved);
          if (!target) continue;
          if (moved || relocated.has(resolved)) {
            const relative = path.relative(path.dirname(from), target).split(path.sep).join('/');
            placeholders.set(token, `${marker}-${references.length}`);
            references.push(relative + token.slice(candidate.length));
          }
          break;
        }
      }
      if (!placeholders.size) return projectText(text);
      const projected = projectText(replaceImportTokens(text, placeholders));
      return projected.replace(new RegExp(`${marker}-(\\d+)`, 'g'), (_, index: string) => references[Number(index)]);
    };
    const projectBytes = (data: Buffer, source?: string): Buffer => {
      if (!payload.virtualWorkspace || data.includes(0)) return data;
      const text = data.toString('utf8');
      if (!Buffer.from(text, 'utf8').equals(data)) return data;
      const projected = source && relocated.size && /\.md$/i.test(source) ? projectWithImports(text, source) : projectText(text);
      return projected === text ? data : Buffer.from(projected, 'utf8');
    };
    const writeNew = async (target: string, data: Buffer) => {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, data, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    };
    for (const file of payload.projectFiles) {
      const target = path.join(shadowDir, ...file.path.split('/'));
      if (!inside(target, shadowDir)) continue;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const data = projectBytes(Buffer.from(file.data, 'base64'), file.path);
      const isInstruction = (PROJECT_INSTRUCTION_FILES as readonly string[]).includes(file.path);
      await fsp.writeFile(target, isInstruction ? instructionBytes(data, path.dirname(target)) : markdownBytes(data, target));
    }
    for (const file of payload.ancestorFiles) {
      if (file.up > segments.length - 1) continue;
      let dir = shadowDir;
      for (let level = 0; level < file.up; level += 1) dir = path.dirname(dir);
      if (payload.virtualWorkspace && path.resolve(dir) === resolvedWorkspaceRoot) {
        if (workspaceSegments !== LEGACY_WORKSPACE_SEGMENTS || kind !== 'claude-code') continue;
        if (file.name !== 'CLAUDE.md' && file.name !== 'CLAUDE.local.md') continue;
      }
      if (!inside(dir, mirrorRoot)) continue;
      const data = projectBytes(Buffer.from(file.data, 'base64'), '../'.repeat(file.up) + file.name);
      await writeNew(path.join(dir, file.name), instructionBytes(data, dir));
    }
    const { personal } = payload;
    if (personal.memory) {
      await writeNew(path.join(sessionRoot, 'CLAUDE.md'), instructionBytes(Buffer.from(projectText(personal.memory), 'utf8'), sessionRoot));
    }
    for (const file of [...personal.files, ...(personal.managedFiles ?? [])]) {
      const target = path.join(shadowDir, ...file.path.split('/'));
      if (!inside(target, shadowDir)) continue;
      const source = file.path.startsWith('.claude/rules/') ? file.path : undefined;
      await writeNew(target, markdownBytes(projectBytes(Buffer.from(file.data, 'base64'), source), target));
    }
    const reused = personal.managedSkills?.filter((skill) => skill.reuse) ?? [];
    if (reused.length) {
      const own = await ownManagedSkills(trust === 'guest');
      for (const skill of reused) {
        const source = own.get(skill.command);
        const files = source ? await listManagedSkillFiles(source) : null;
        if (!source || !files || (await managedSkillDigest(source, files)) !== skill.digest) {
          deps.log?.warn('remote agent: reused managed skill no longer matches; skipping it', { skill: skill.command });
          continue;
        }
        for (const file of files) {
          const relative = `${skill.dir}/${file.relative}`;
          const target = path.join(shadowDir, ...relative.split('/'));
          if (!inside(target, shadowDir)) continue;
          const own = { path: relative, data: (await fsp.readFile(file.local)).toString('base64') };
          for (const asset of trust === 'guest' ? guestInstructionAsset(own) : [own]) {
            await writeNew(target, markdownBytes(projectBytes(Buffer.from(asset.data, 'base64')), target));
          }
        }
      }
    }
    for (const { file, target } of imports) {
      const data = projectBytes(Buffer.from(file.data, 'base64'), file.base === 'workspace' ? file.path : undefined);
      await writeNew(target, markdownBytes(data, target));
    }
    let controllerManagedSkills: { claudePluginRoots: string[]; hostedManagedSkillDirs?: string[] } | undefined;
    if (personal.managedSkills) {
      const pluginRoots = new Set<string>();
      const hostedManagedSkillDirs = kind === 'acp'
        ? personal.managedSkills.map((skill) => skill.dir).filter(Boolean)
        : undefined;
      for (const skill of kind === 'claude-code' ? personal.managedSkills : []) {
        const parts = parseManagedSkillCommand(skill.command);
        const layout = managedSkillPluginLayout(skill.command);
        if (!parts || !layout || !skill.dir.startsWith('.claude/skills/')) continue;
        const from = path.join(shadowDir, ...skill.dir.split('/'));
        try {
          await fsp.access(path.join(from, 'SKILL.md'));
        } catch {
          continue;
        }
        const root = path.join(shadowDir, ...layout.root.split('/'));
        if (!pluginRoots.has(root)) {
          await fsp.mkdir(path.join(root, '.claude-plugin'), { recursive: true });
          await fsp.writeFile(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: parts.plugin, version: '1.0.0' }));
          await fsp.mkdir(path.join(root, 'skills'), { recursive: true });
          pluginRoots.add(root);
        }
        await fsp.rename(from, path.join(shadowDir, ...layout.dir.split('/')));
      }
      controllerManagedSkills = {
        claudePluginRoots: [...pluginRoots],
        ...(hostedManagedSkillDirs?.length ? { hostedManagedSkillDirs } : {}),
      };
    }
    if (personal.permissions) await mergeLocalPermissions(path.join(shadowDir, '.claude', 'settings.local.json'), Object.fromEntries(Object.entries(personal.permissions).map(([key, rules]) => [key, rules?.map(projectText)])));
    const shortcutLayout: ExecServerShortcutLayout = {
      mirrorRoot,
      mappedRoot: virtualParent,
      ...(twinMappedRoot ? { alternateMappedRoots: [twinMappedRoot] } : {}),
      ancestorAbsence,
      taskAncestorAbsence,
    };
    return {
      shadowDir, mirrorRoot, shortcutLayout, sessionRoot, extraDirs: virtualAll.slice(0, extraCount), writableDirs: virtualAll.slice(extraCount), projectText,
      ...(controllerManagedSkills ? { controllerManagedSkills } : {}),
    };
  }

  async function startHostedRun(run: Run, input: PluginEngineHostedStartInput): Promise<AgentSessionHandle> {
    try {
      if (run.kind !== REMOTE_AGENT_PLUGIN_ENGINE_KIND) {
        const options = { ...input.options };
        if (deps.settleContextWindowBudget) {
          const requested = normalizeContextWindowBudget(options.contextWindowBudget);
          const applied = settleRunWindow(run, options.model,
            boundProvider(run) ?? input.guestProvider?.providerId ?? options.providerId ?? null, requested);
          run.contextWindowBudget = { requested, applied };
          if (applied === null) delete options.contextWindowBudget;
          else options.contextWindowBudget = applied;
        }
        const startCompactionPolicy = normalizeWireCompactionPolicy(options.compactionPolicy) ?? null;
        run.compactionPolicy = startCompactionPolicy;
        if (startCompactionPolicy === null) delete options.compactionPolicy;
        else options.compactionPolicy = startCompactionPolicy;
        return await deps.startHosted({ ...input, kind: run.kind, options });
      }
      if (!deps.pluginEngines || (run.trust !== 'owner' && (!!run.relayKey || deps.pluginEngines.canUse?.(run.controller) !== true))) {
        await settleArchiveMarker(run, 'startup-ended');
        failProviderNotAllowed();
      }
      return await deps.pluginEngines.start(input);
    } catch (error) {
      if (error instanceof AgentStartupStoppedError || error instanceof AgentStartupResourcesReleasedError
        || error instanceof AgentNotAuthenticatedError) {
        await settleArchiveMarker(run, 'startup-ended');
      } else if (run.archiveMarker && error instanceof AgentStartupCleanupPendingError) {
        void error.whenStopped.then(() => settleArchiveMarker(run, 'startup-ended')).catch(() => undefined);
      }
      throw error;
    }
  }

  const EXEC_STARTUP_CACHE_HANDOFF_MS = 10_000;
  const POST_STARTUP_MCP_REPLAY_MS = 30_000;

  async function prewarmRunMcp(run: Run, signal?: AbortSignal): Promise<ReturnType<typeof createMcpPrewarmReplay> | null> {
    for (let attempt = 1; attempt <= 2 && !run.closing && !signal?.aborted; attempt += 1) {
      const deadline = AbortSignal.timeout(MCP_PREWARM_TIMEOUT_MS);
      const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      try {
        const response = await reverseHttp(run, {
          method: 'POST', path: MCP_PREWARM_PATH, headers: [['content-type', 'application/json']], body: Buffer.from('{}'),
        }, requestSignal);
        if (response.status === 404) return null;
        if (response.status === 200) {
          const prewarm = decodeMcpPrewarm(response.body);
          deps.log?.info('remote agent: MCP handshakes prepared by the task computer', {
            runId: run.id, kind: run.kind, servers: Object.keys(prewarm).length, attempt,
          });
          return Object.keys(prewarm).length ? createMcpPrewarmReplay(prewarm) : null;
        }
      } catch {
        if (deadline.aborted || signal?.aborted || run.closing) break;
        continue;
      }
      if (deadline.aborted || signal?.aborted || run.closing) break;
    }
    if (!run.closing && !signal?.aborted) {
      deps.log?.warn('remote agent: MCP handshakes could not be prepared; forwarding them', { runId: run.id, kind: run.kind });
    }
    return null;
  }

  async function startRun(run: Run, payload: RemoteAgentOpenPayload, assertRelayResumeAuthority?: () => void): Promise<void> {
    const startupAbort = new AbortController();
    run.startupAbort = startupAbort;
    const drainingCancelledStartup = () => run.closing && !run.handle;
    const assertStartupCurrent = (assertRelayResumeAuthority || run.guestExecution) && (() => {
      if (run.closing) fail('REMOTE_AGENT_EXPIRED', 'the task has ended');
      if (run.guestExecution && !run.guestExecution.current()) failProviderNotAllowed();
      assertRelayResumeAuthority?.();
    });
    run.switchTrace?.selectTarget('host-local');
    run.switchTrace?.record('handoff', 'accepted');
    const applicationMcp = run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND ? payload.options.localApplication?.mcpName : undefined;
    run.imageDeliveryEpoch = payload.imageDeliveryEpoch;
    const timing = remoteAgentStartupTiming(deps.log, {
      side: 'host',
      kind: run.kind,
      sessionId: payload.sessionId,
      runId: run.id,
    });
    let status: 'ok' | 'failed' = 'failed';
    let startupComplete = false;
    let startupBatchWindowOpened = false;
    let nativeStartRequested = false;
    let mcpReplay: ReturnType<typeof createMcpPrewarmReplay> | null = null;
    const execServerStats = {
      shortcutEnabled: false,
      ancestorLevels: payload.ancestorMarkers?.levels.length ?? 0,
      connections: 0,
      answered: 0,
      forwarded: 0,
    };
    try {
      if (run.trust === 'guest' && run.kind !== REMOTE_AGENT_PLUGIN_ENGINE_KIND && run.groupProviderId && deps.providerAccess) {
        const provider = await deps.providerAccess.resolve(builtinKindOf(run.kind), payload.options.model,
          run.providerId, run.controller, payload.sessionId);
        if (provider !== run.providerId) failProviderNotAllowed();
      }
      const hostSessionId = hostSessionIdFor(guestScopeOf(run.controller, run.relayKey), payload.sessionId);
      run.hostSessionId = hostSessionId;
      run.forkWorkspaceIds = await timing.measure('resume-workspaces', () =>
        forkWorkspacesFor(guestScopeOf(run.controller, run.relayKey), payload.options.resumeSessionId),
      );
      const workspaceScope = controllerDir(guestScopeOf(run.controller, run.relayKey));
      const preferredSegments = payload.options.resumeSessionId
        ? await workspaceLayouts.read(workspaceScope, payload.options.resumeSessionId)
        : payload.acceptsWorkspaceNames
          ? newWorkspaceSegments(controllerDir(run.controller), payload.workspace.workingDir, payload.workspace.platform)
          : LEGACY_WORKSPACE_SEGMENTS;
      const needsDeeperLayout = payload.virtualWorkspace && payload.options.resumeSessionId && run.kind === 'claude-code'
        && payload.ancestorFiles.some((file) => (file.name === 'CLAUDE.md' || file.name === 'CLAUDE.local.md')
          && file.up >= preferredSegments.length && file.up < LEGACY_WORKSPACE_SEGMENTS.length);
      const workspaceSegments = needsDeeperLayout ? LEGACY_WORKSPACE_SEGMENTS : preferredSegments;
      run.workspaceSegments = payload.virtualWorkspace ? workspaceSegments : undefined;
      const previousMirrorRoots = run.forkWorkspaceIds.map((id) => path.join(shadowSessionRoot(run.controller, id), 'fs'));
      let guestHome: string | undefined;
      if (run.trust === 'guest') {
        if (run.guestExecution && !run.guestExecution.current()) failProviderNotAllowed();
        await timing.measure('guest-registration', () =>
          recordGuestSession(run.controller, run.relayKey, hostSessionId, [], undefined, undefined, run.id),
        );
        const guestScope = guestScopeOf(run.controller, run.relayKey);
        const targetGuestHome = guestHomeFor(guestScope);
        await withGuestHomeLock(controllerDir(guestScope), async () => {
          await fsp.mkdir(targetGuestHome, { recursive: true, mode: 0o700 });
        });
        guestHome = targetGuestHome;
      }
      const shouldPrewarmMcp = !applicationMcp
        && (run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND || payload.acceptsMcpPrewarm === true);
      const prewarmTask = shouldPrewarmMcp ? prewarmRunMcp(run, startupAbort.signal) : null;
      const { shadowDir, mirrorRoot, shortcutLayout, sessionRoot, extraDirs, writableDirs, projectText, controllerManagedSkills } = await timing.measure('shadow-workspace', () =>
        withShadowLock(hostSessionId, async () => {
          const resumingNativeSession = !!run.resumeSessionId;
          const matchesSession = (other: Run) => other.controller === run.controller
            && (other.hostSessionId === hostSessionId || (resumingNativeSession && other.kind === run.kind
              && (other.resumeSessionId === run.resumeSessionId || other.handle?.id === run.resumeSessionId)));
          for (const other of runs.values()) {
            if (other === run) {
              if (resumingNativeSession) break;
              continue;
            }
            if (!matchesSession(other)) continue;
            if (resumingNativeSession && startingRuns.has(other)) {
              fail('REMOTE_AGENT_BUSY', 'The previous session is still starting');
            }
            if (!other.closing || (resumingNativeSession && other.closedAt === undefined)) {
              await finishRun(other, 'superseded', 'navigation');
            }
          }
          if (resumingNativeSession) {
            for (const [stopKey, other] of unconfirmedNativeStops) {
              if (other.controller === run.controller && (other.hostSessionId === hostSessionId
                || other.kind === run.kind && (other.nativeId === run.resumeSessionId || other.resumeSessionId === run.resumeSessionId))
                && !await retryUnconfirmedNativeStop(stopKey, other)) {
                fail('REMOTE_AGENT_BUSY', 'The previous native session could not be confirmed stopped');
              }
            }
          }
          const workspacePayload = applicationMcp
            ? { ...payload, projectFiles: [], ancestorFiles: [], importFiles: [], personal: { files: [] } }
            : payload;
          return prepareShadow(run.controller, workspacePayload, hostSessionId, run.trust, run.kind, workspaceSegments);
        }),
      );
      run.workspaceDir = sessionRoot;
      run.virtualRoot = payload.virtualWorkspace ? mirrorRoot : undefined;
      const shortcut = payload.virtualWorkspace && !applicationMcp ? createExecServerShortcut(shortcutLayout) : null;
      execServerStats.shortcutEnabled = shortcut !== null;
      startupBatchWindowOpened = true;
      run.execBatchWindowDepth = (run.execBatchWindowDepth ?? 0) + 1;
      const claudeConfigDirs = new Set<string>();
      if (guestHome) claudeConfigDirs.add(guestHome);
      const toolResultsInterceptor = run.kind === 'claude-code'
        ? createProviderToolResultsInterceptor({
            shadowDir,
            mirrorRoot,
            getClaudeConfigDirs: () => [...claudeConfigDirs],
            isAuthorized: () => !run.closing && deps.isOwnerCurrent(run.owner)
              && deps.isControllerAuthorized(run.controller) && delegatedRunAllowed(run),
          })
        : null;
      const execConns = new Set<string>();
      const configuredMcpServers = new Set(payload.mcpServers);
      const hostToolsOnly = payload.options.localApplication?.hostToolsOnly === true;
      const tunnel = await timing.measure('tunnel-prepare', () =>
        createRunTunnel({
          trackStartupMcp: run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND,
          ...(applicationMcp ? { allowWebSockets: false } : {}),
          ...(deps.now ? { now: deps.now } : {}),
          http: async (request, signal) => {
            if (applicationMcp && request.path.split('?')[0] !== `/mcp/${applicationMcp}`) {
              return { status: 403, headers: [] };
            }
            if (request.path === '/cindy/model-access') {
              const { model, providerId } = safeCall(() =>
                JSON.parse(request.body?.toString('utf8') ?? '{}') as { model?: unknown; providerId?: unknown }) ?? {};
              const current = () => !run.closing && !signal.aborted && deps.isOwnerCurrent(run.owner)
                && deps.isControllerAuthorized(run.controller);
              let allowed = false;
              try {
                if (request.method === 'POST' && current() && typeof model === 'string' && model && model.length <= 512) {
                  allowed = run.trust === 'guest'
                    ? (providerId === undefined || providerId === run.providerId) && await run.guestRoute?.allowsModel?.(model) === true
                    : typeof providerId === 'string' && !!providerId && providerId.length <= 512 && !!run.ownerRoute
                      && run.kind !== REMOTE_AGENT_PLUGIN_ENGINE_KIND
                      && deps.ownerModelAllowed?.(hostSessionId, providerId, run.kind, model) === true;
                  allowed = allowed && current();
                }
              } catch {
                allowed = false;
              }
              const denial = !allowed && typeof model === 'string' ? run.guestRoute?.modelDenial?.(model) : null;
              return { status: 200, headers: [['content-type', 'application/json']], body: Buffer.from(JSON.stringify({ allowed, ...(denial ? { code: denial.code } : {}) })) };
            }
            if (toolResultsInterceptor && !signal.aborted) {
              const localToolResult = await toolResultsInterceptor(request);
              if (localToolResult) return localToolResult;
            }
            const allowPostStartup = run.postStartupMcpReplayUntil !== undefined && now() <= run.postStartupMcpReplayUntil;
            const replayed = drainingCancelledStartup() ? null : mcpReplay?.(request, !startupComplete, allowPostStartup);
            if (replayed) return replayed;
            if (!isClosingRun(run) && !signal.aborted) {
              const localGet = localMcpGetResponse(request, configuredMcpServers, hostToolsOnly);
              if (localGet) return localGet;
            }
            return reverseHttp(run, request, signal);
          },
          wsOpen: (connId, wsPath) => {
            if (drainingCancelledStartup()) {
              run.tunnel?.closeWs(connId);
              return;
            }
            (run.localWs ??= new Set()).add(connId);
            if (wsPath.split('?')[0] === EXEC_SERVER_WS_PATH) {
              execConns.add(connId);
              if (!startupComplete) execServerStats.connections += 1;
              if (shortcut) {
                (run.execStartupBatches ??= new Map()).set(connId, createExecServerStartupBatch({
                  shortcut,
                  initialActive: (run.execBatchWindowDepth ?? 0) > 0,
                  cacheReadOnly: run.kind === 'codex',
                  now,
                  forward: data => {
                    if (!startupComplete) execServerStats.forwarded += 1;
                    append(run, { t: 'ws', connId, kind: 'message', data });
                  },
                  answer: data => {
                    if (!startupComplete) execServerStats.answered += 1;
                    run.tunnel?.sendWs(connId, data);
                  },
                  onProgress: () => run.tunnel?.recordExecProgress?.(),
                }));
              }
            }
            append(run, { t: 'ws', connId, kind: 'open', path: wsPath });
          },
          wsMessage: (connId, data) => {
            if (drainingCancelledStartup()) return;
            const local = shortcut && execConns.has(connId) ? shortcut(data) : null;
            if (local !== null) {
              if (!startupComplete) execServerStats.answered += 1;
              run.tunnel?.sendWs(connId, local);
              return;
            }
            if (run.execStartupBatches?.get(connId)?.request(data)) return;
            if (!startupComplete && execConns.has(connId)) execServerStats.forwarded += 1;
            append(run, { t: 'ws', connId, kind: 'message', data });
          },
          wsClose: (connId) => {
            run.localWs?.delete(connId);
            execConns.delete(connId);
            run.execStartupBatches?.delete(connId);
            append(run, { t: 'ws', connId, kind: 'close' });
          },
        }),
      );
      if (run.closing) {
        await tunnel.close();
        return;
      }
      run.tunnel = tunnel;
      if (payload.acceptsAttachmentPreservation && payload.virtualWorkspace && !payload.options.localApplication?.hostToolsOnly) {
        const assertCurrent = () => {
          if (run.closing || !deps.isOwnerCurrent(run.owner) || !deps.isControllerAuthorized(run.controller)
            || !delegatedRunAllowed(run)) throw new Error('Attachment recovery owner changed');
        };
        run.releaseAttachmentPreservation = bindHostedAttachmentPreservation(hostSessionId,
          remoteAttachmentPreservation(async (request, signal) => {
            assertCurrent();
            const response = await reverseHttp(run, { method: 'POST', path: ATTACHMENT_PRESERVATION_PATH,
              headers: [['content-type', 'application/json']], body: Buffer.from(JSON.stringify(request)) }, signal);
            assertCurrent();
            if (response.status !== 200 || !response.body) throw new Error('Attachment preservation unavailable');
            return JSON.parse(response.body.toString('utf8'));
          }, assertCurrent));
      }
      if (payload.virtualWorkspace) append(run, { t: 'state', state: {
        workspaceProjection: { shadowDir, mirrorRoot, extraDirs, writableDirs, virtualWorkspace: true, ...(previousMirrorRoots.length ? { previousMirrorRoots } : {}) },
      } });
      let guestProvider: HostedStartInput['guestProvider'];
      if (run.trust === 'guest' && run.kind !== REMOTE_AGENT_PLUGIN_ENGINE_KIND) {
        if (!deps.bindGuestProviderRoute || !run.providerId) failProviderNotAllowed();
        const checkRelayModel = async (model?: string): Promise<unknown> => {
          const reply = await reverse(run, { type: 'model-access', ...(model ? { model } : {}) }, AbortSignal.timeout(10_000));
          if (model && reply.type !== 'callback') throw new Error('relay model access check failed');
          const value = reply.type === 'callback' ? reply.value : undefined;
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            const code = (value as { code?: unknown }).code;
            if (code === 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED') {
              throw new Error('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] This shared provider has reached the 30-day token usage limit set by the owner.');
            }
            if (code === 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED') {
              throw new Error('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] This model has reached your shared-provider model limit.');
            }
          }
          return value;
        };
        let relayModelAccess: { models: string[]; allows(model: string): Promise<boolean> } | undefined;
        if (run.relayKey && payload.relayModelAccess) {
          const models = await checkRelayModel();
          if (!Array.isArray(models) || !models.every(model => typeof model === 'string')) failProviderNotAllowed();
          relayModelAccess = { models, allows: async model => await checkRelayModel(model) === true };
        }
        const binding = await timing.measure('provider-route', () =>
          deps.bindGuestProviderRoute!({
            kind: builtinKindOf(run.kind),
            hostSessionId,
            providerId: run.providerId!,
            controller: run.controller,
            sessionId: payload.sessionId,
            isCurrent: () => !run.closing && deps.isOwnerCurrent(run.owner) && (run.guestExecution?.current() ?? true),
            ...(relayModelAccess ? { relayModelAccess } : {}),
          }),
        );
        if (!binding) {
          if (!run.closing) failProviderNotAllowed();
          return;
        }
        run.guestRoute = binding;
        if (run.closing) {
          binding.release();
          return;
        }
        guestProvider = { providerId: run.providerId, modelIds: [...binding.modelIds], routeToken: binding.routeToken };
      } else if (run.providerId && run.kind !== REMOTE_AGENT_PLUGIN_ENGINE_KIND) {
        run.ownerRoute = deps.bindOwnerProviderRoute?.(hostSessionId, run.providerId, deps.providerAccess
          ? (providerId, model) => !run.closing && deps.isControllerAuthorized(run.controller)
            && deps.providerAccess!.isAllowed(providerId, run.controller, model, run.sessionId)
          : undefined);
      }
      const runtimeAxes = payload.requireRuntimeSelection && run.trust === 'owner' && run.kind !== REMOTE_AGENT_PLUGIN_ENGINE_KIND
        ? readRemoteRuntimeAxes({ effort: payload.options.effort ?? null, fastMode: payload.options.fastMode ?? false })
        : undefined;
      const runtimeDeviceId = runtimeAxes ? deps.runtimeSelectionDeviceId?.() : undefined;
      if (runtimeAxes) {
        const provider = await deps.providerAccess?.resolve(builtinKindOf(run.kind), payload.options.model,
          run.providerId, run.controller, payload.sessionId, { runtimeAxes });
        if (!provider || provider !== run.providerId || run.closing ||
          !deps.isOwnerCurrent(run.owner) || !deps.isControllerAuthorized(run.controller)) failProviderNotAllowed();
      }
      if (prewarmTask) {
        mcpReplay = await timing.measure('mcp-prewarm', () => prewarmTask);
        if (run.closing) return;
      }
      const localApplicationStorage = payload.options.localApplication
        ? path.join(guestHomeFor(guestScopeOf(run.controller, run.relayKey)),
          'local-applications', payload.options.localApplication.storageKey, run.kind,
          ...(applicationMcp ? [createHash('sha256').update(run.providerId!).digest('hex')] : []))
        : undefined;
      assertStartupCurrent?.();
      nativeStartRequested = true;
      const handle = await timing.measure('agent-session', () =>
        startHostedRun(run, {
          ...(runtimeAxes ? { confirmRuntimeSelection: true } : {}),
          ...(run.groupProviderId ? { groupProviderId: run.groupProviderId } : {}),
          ...(assertStartupCurrent ? { assertStartupCurrent } : {}),
          startupSignal: startupAbort.signal,
          requireGroupFastPolicy: payload.groupAssigned === true || !!payload.relay
            || !!deps.directGuestExecution?.sessionDelegated(run.controller, payload.sessionId),
          hostSessionId,
          shadowDir,
          mirrorRoot,
          extraDirs,
          writableDirs,
          virtualWorkspace: payload.virtualWorkspace === true,
          ...(!applicationMcp && payload.personal.instructions ? { personalInstructions: projectText(payload.personal.instructions) } : {}),
          options: Object.fromEntries(Object.entries(payload.options).map(([key, value]) => [
            key,
            typeof value === 'string' && key !== 'resumeSessionId' ? projectText(value) : value,
          ])) as unknown as RemoteAgentWireStartOptions,
          workspace: payload.workspace,
          tunnel: { url: tunnel.url, token: tunnel.token, linkActivity: () => tunnel.linkActivity() },
          mcpServers: payload.mcpServers,
          ...(controllerManagedSkills ? { controllerManagedSkills } : {}),
          ...(run.kind === 'claude-code'
            ? {
                onClaudeConfigDir: (configDir: string) => {
                  if (configDir) claudeConfigDirs.add(configDir);
                },
              }
            : {}),
          ...(localApplicationStorage ? { localApplicationStorage } : {}),
          ...(run.trust === 'guest' ? { guest: true, ...(guestHome ? { guestHome } : {}), ...(guestProvider ? { guestProvider } : {}) } : {}),
          ...(payload.options.invalidResumeCallback
            ? {
                onInvalidResumeSession: async (expected: string) => {
                  const reply = await reverse(run, { type: 'callback', name: 'onInvalidResumeSession', args: [expected] });
                  return reply.type === 'callback' && reply.value === true;
                },
              }
            : {}),
        }),
      );
      if (run.closing) {
        await closeStartupHandle(run, handle);
        return;
      }
      try { assertStartupCurrent?.(); }
      catch (error) {
        await closeStartupHandle(run, handle);
        throw error;
      }
      if (payload.options.requireNativeResume && handle.id !== payload.options.resumeSessionId) {
        await closeStartupHandle(run, handle);
        throw new Error('[REMOTE_AGENT_HISTORY_UNAVAILABLE] The original conversation could not be resumed.');
      }
      if (run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND) {
        const handshakes = tunnel.mcpHandshakes();
        const unready = unreadyStartupMcpServers(handshakes, applicationMcp);
        if (unready.length) {
          deps.log?.warn('remote agent: plugin engine started without its MCP tools connected; rejecting run', {
            runId: run.id,
            side: 'host',
            resumeRequested: !!payload.options.resumeSessionId,
            ...startupMcpFailureFields(handshakes, unready, applicationMcp),
          });
          await closeStartupHandle(run, handle);
          throw new Error(startupMcpErrorMessage(unready, applicationMcp));
        }
        const skippedServers = skippedStartupMcpServerCount(handshakes);
        if (skippedServers) {
          deps.log?.info('remote agent: plugin engine started; MCP servers that answered with errors are skipped', {
            runId: run.id,
            skippedServers,
            attemptedServers: Object.keys(handshakes).length,
          });
        }
        const activeModel = currentPluginEngineModel(run, handle) ?? PLUGIN_ENGINE_DEFAULT_MODEL;
        if (!run.providerId || !deps.pluginEngines?.isOffered(run.providerId, run.controller, activeModel)) {
          await closeStartupHandle(run, handle);
          failProviderNotAllowed();
        }
        run.authorizedModel = activeModel;
      }
      run.runtimeSelectionPending = runtimeAxes !== undefined;
      run.handle = handle;
      let runtimeSelectionReceipt;
      if (runtimeAxes && run.providerId) {
        const applied = run.kind === 'codex'
          ? handle.appliedHostedStartupSelection
          : run.kind === 'claude-code'
            ? await applyNativeRuntimeSelection(handle, payload.options.model, run.providerId, runtimeAxes)
            : snapshotAppliedSelection(handle);
        runtimeSelectionReceipt = await confirmRuntimeSelection(
          run, handle, applied, payload.options.model, run.providerId, runtimeAxes, runtimeDeviceId,
        );
      }
      run.terminalOwnership = new RemoteTurnTerminalOwnership();
      if (needsDeeperLayout && payload.options.resumeSessionId) {
        await workspaceLayouts.expand(workspaceScope, payload.options.resumeSessionId);
      }
      const layoutSaved = run.workspaceSegments
        && workspaceLayouts.record(workspaceScope, [handle.id, handle.requestSessionId], run.workspaceSegments);
      if (run.trust === 'guest' || run.forkWorkspaceIds.length) {
        await timing.measure('session-registration', () =>
          recordGuestSession(run.controller, run.relayKey, hostSessionId, [handle.id, handle.requestSessionId], undefined, run.forkWorkspaceIds),
        );
      }
      await layoutSaved;
      if (run.closing) return;
      handle.setInteractionResolver(async (request: InteractionRequest) => {
        const reply = await reverse(run, { type: 'interaction', request });
        if (reply.type === 'interaction') {
          if (request.kind === 'ask_user_question' && request.delivery === 'async') {
            run.asyncQuestionsPending = (run.asyncQuestionsPending ?? 0) + Math.max(1, request.questions.length);
          }
          return reply.result as Awaited<ReturnType<Parameters<AgentSessionHandle['setInteractionResolver']>[0]>>;
        }
        throw new Error(reply.type === 'error' ? reply.error.message : 'interaction failed');
      });
      assertStartupCurrent?.();
      append(run, { t: 'started', handle: {
        ...describeHandle(handle, shadowDir, mirrorRoot, extraDirs, writableDirs, payload.virtualWorkspace === true, previousMirrorRoots),
        ...(payload.options.requireNativeResume ? { nativeResumeConfirmed: true } : {}),
        ...(runtimeSelectionReceipt ? { runtimeSelectionReceipt } : {}),
      } });
      run.runtimeSelectionPending = false;
      const initialState = snapshotHandleState(handle);
      if (initialState.turnRunning === true) confirmCompanyTurn(run, true);
      run.lastState = JSON.stringify(initialState);
      run.unsubscribeCapabilities = handle.onCapabilitiesChange?.(() => emitState(run));
      run.stateTimer = setInterval(() => emitState(run), STATE_INTERVAL_MS);
      (run.stateTimer as { unref?: () => void }).unref?.();
      run.relayMeter = undefined;
      void pumpEvents(run, handle);
      status = 'ok';
      run.switchTrace?.record('startup', 'started');
    } catch (error) {
      if (assertRelayResumeAuthority && run.providerId && !run.closing && isStoppedAgentStartup(error)) {
        noteRelayResumeTargetFailure(assertStartupCurrent!, run.providerId, localGroupMember(run.providerId), error, payload.options.model);
      }
      if (!isRemoteExecMcpUnreadyError(error)) {
        if (await relayAfterLocalStartFailure(run, payload, error)) return;
        const localRecovery = run.localAccountSwitchOnly && (run.kind === 'claude-code' || !!run.resumeSessionId);
        if ((run.groupResumed || localRecovery) && run.providerId) {
          await offerSwitchAfterStartFailure(run, localGroupMember(run.providerId), error, payload.options.model);
        }
      }
      run.switchTrace?.record('startup', 'failed');
      run.switchTrace?.record('terminal', 'failed');
      const startError = run.trust === 'guest'
        ? redactGuestReserveError(remoteAgentErrorInfo(error))
        : remoteAgentErrorInfo(error);
      append(run, { t: 'start-failed', error: startError });
      await finishRun(run, 'start-failed', 'navigation', !!run.handle);
    } finally {
      if (status !== 'ok') startupAbort.abort();
      if (run.startupAbort === startupAbort) run.startupAbort = undefined;
      if (drainingCancelledStartup()) await run.tunnel?.close().catch(() => undefined);
      if (!nativeStartRequested) await settleArchiveMarker(run, 'startup-ended');
      startupComplete = true;
      if (status === 'ok' && run.kind === 'codex' && !run.closing && mcpReplay) {
        run.postStartupMcpReplayUntil = now() + POST_STARTUP_MCP_REPLAY_MS;
      }
      if (startupBatchWindowOpened) {
        run.execBatchWindowDepth = Math.max(0, (run.execBatchWindowDepth ?? 1) - 1);
        if (run.execBatchWindowDepth === 0) {
          if (status === 'ok' && run.kind === 'codex' && !run.closing) {
            run.execStartupHandoffPending = true;
            for (const batch of run.execStartupBatches?.values() ?? []) {
              if (batch.armHandoff) batch.armHandoff(EXEC_STARTUP_CACHE_HANDOFF_MS);
              else batch.finish();
            }
          } else {
            run.execStartupHandoffPending = false;
            for (const batch of run.execStartupBatches?.values() ?? []) batch.finish();
          }
        }
      }
      timing.finish(status, execServerStats);
    }
  }

  function noteRelayResumeTargetFailure(
    assertCurrent: () => void, providerId: string, member: GroupRelayMember, error: Error, model: string,
  ): void {
    try { assertCurrent(); } catch { return; }
    deps.groupRelay?.noteStartFailure(providerId, member, error, model);
  }

  async function offerSwitchAfterStartFailure(
    run: Run, member: GroupRelayMember, error: unknown, model: string, downstreamRunId?: string,
  ): Promise<void> {
    if ((!run.acceptsGroupSwitch && !run.localAccountSwitchOnly) || run.closing) return;
    const stopped = isStoppedAgentStartup(error);
    const failureInput = run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND ? pluginEngineFailureCause(error) : error;
    const relayedAccountError = run.groupResumed && run.kind === 'claude-code' && member.sameAccount
      && deps.groupRelay?.canSwitchMemberAccount && run.resumeSessionId && run.providerId && run.hostSessionId
      && model === run.authorizedModel && error instanceof RemoteAgentRemoteError && error.phase === 'start'
      && isClaudeSubscriptionStartupRejection(error.info);
    if (run.groupResumed && run.kind === 'claude-code') {
      const info = error instanceof RemoteAgentRemoteError ? error.info : remoteAgentErrorInfo(error);
      run.switchOfferTrace = new RelaySwitchTrace('host', run.id, relaySwitchReason(info, 'start'), deps.relaySwitchLog);
      if (downstreamRunId) run.switchOfferTrace.downstream(downstreamRunId);
      run.switchOfferTrace.record('rejection', isClaudeSubscriptionStartupRejection(info) ? 'classified' : 'ignored');
    }
    const trace = run.switchOfferTrace;
    const token = await (relayedAccountError
      ? offerRelayResumeSwitch(run, member, model, error.info)
      : groupSwitchOfferFor(run, member, providerGroupFailureSignals(failureInput), model, 'start', stopped)).catch(() => null);
    trace?.record('credential', token ? 'issued' : 'abandoned');
    if (token && !run.closing) append(run, { t: 'state', state: { [GROUP_SWITCH_STATE_KEY]: token } });
  }

  async function relayAfterLocalStartFailure(run: Run, payload: RemoteAgentOpenPayload, error: unknown): Promise<boolean> {
    const relayDeps = deps.groupRelay;
    const start = run.groupFreshStart;
    if (!relayDeps || !start || !run.providerId || run.closing || run.handle) return false;
    run.groupFreshStart = undefined;
    const local = localGroupMember(run.providerId);
    if (!relayDeps.noteStartFailure(run.providerId, local, error, payload.options.model)) return false;
    const tried = new Set<string>([...start.avoid, local.memberKey]);
    const next = await relayDeps.plan({
      kind: builtinKindOf(run.kind),
      model: payload.options.model,
      providerId: run.providerId,
      exclude: tried,
      reserve: true,
      reshareKey: reshareKeyForGuest(run.controller),
    }).catch(() => null);
    if (next?.kind === 'unavailable' && (next.full || next.usageLimit || next.cooling) && !run.closing) {
      run.switchTrace?.record('startup', 'failed');
      run.switchTrace?.record('terminal', 'failed');
      append(run, { t: 'start-failed', error: remoteAgentErrorInfo(groupUnavailableAfterStartup(next, error)) });
      await finishRun(run, 'start-failed', 'navigation', false);
      return true;
    }
    if (next?.kind !== 'member' || run.closing) {
      if (next && next.kind !== 'unavailable') next.load?.release();
      return false;
    }
    deps.log?.warn('remote agent: this computer did not start the shared task; trying the next computer in the provider group', {
      runId: run.id,
      to: next.memberKey,
      error: String(error),
    });
    run.groupLoad?.release();
    run.groupLoad = undefined;
    run.guestRoute?.release();
    run.guestRoute = undefined;
    run.ownerRoute?.release();
    run.ownerRoute = undefined;
    run.releaseAttachmentPreservation?.();
    run.releaseAttachmentPreservation = undefined;
    await run.tunnel?.close().catch(() => undefined);
    run.execStartupBatches?.clear();
    run.execBatchWindowDepth = 0;
    await imagePreparation.get(run);
    run.tunnel = undefined;
    for (const connId of run.localWs ?? []) append(run, { t: 'ws', connId, kind: 'close' });
    run.localWs = undefined;
    const { memberKey, agentDeviceId, providerId, sameAccount } = next;
    await startRelay(run, payload, { memberKey, agentDeviceId, providerId, sameAccount }, {
      fresh: true,
      avoid: [...tried],
      ...(next.load ? { load: next.load } : {}),
    }).catch(async failure => {
      if (run.closing) return;
      append(run, { t: 'start-failed', error: relayErrorInfoFrom(failure) });
      await finishRun(run, 'start-failed', 'navigation', false);
    });
    return true;
  }

  async function pumpEvents(run: Run, handle: AgentSessionHandle): Promise<void> {
    let groupTurnFailed = false;
    let streamError: unknown;
    let streamFailed = false;
    const pricedNativeTurns = new Set<string>();
    try {
      for await (const nativeEvent of handle.events()) {
        if (run.closing || run.handle !== handle) break;
        let event = nativeEvent;
        if (event.type === 'done' && event.source === 'codex' && event.data && typeof event.data === 'object'
          && 'sharedTurnValue' in event.data) {
          const data: Record<string, unknown> = { ...event.data };
          delete data.sharedTurnValue;
          event = { ...event, data };
        }
        if (event.type === 'text' || event.type === 'thinking' || event.type === 'tool_use'
          || event.type === 'tool_result' || event.type === 'tool_result_full'
          || event.type === 'turn_diff' || event.type === 'interaction_request'
          || event.type === 'done' || event.type === 'error') {
          run.turn1OutputSeen = true;
          run.execStartupHandoffPending = false;
          run.postStartupMcpReplayUntil = undefined;
          if ((run.execBatchWindowDepth ?? 0) === 0) {
            for (const batch of run.execStartupBatches?.values() ?? []) batch.finish();
          }
        }
        if (startsRemoteProductTurn(event)) {
          run.nativeHistoryCheckpoint = undefined;
          if (!run.abortRequested) {
            confirmCompanyTurn(run);
            run.activeTurn = true;
          }
        }
        const currentTerminal = (run.terminalOwnership ??= new RemoteTurnTerminalOwnership()).observe(event);
        if (currentTerminal) {
          run.activeTurn = false;
          run.abortRequested = false;
          run.switchTrace?.record('terminal', event.type === 'done' ? 'completed' : 'failed');
        }
        if (currentTerminal && run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND) meterCompanyAcpUsage(run, event);
        if (run.kind === 'pi') meterRecoveredCompanyPi(run, event);
        meterRunUsage(run, handle.model, event);
        if (currentTerminal) clearCompanyTurn(run);
        const failure = currentTerminal ? relayRunFailureOf(event) : null;
        if (failure && poolFailuresAfterOutput.has(event)) {
          groupTurnFailed = true;
          append(run, { t: 'event', event });
          continue;
        }
        if (failure && (isAccountFailure(failure) || (run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND
          && run.localAccountSwitchOnly && isPluginAccountFailure(failure)))) {
          groupTurnFailed = true;
          await deliverAccountFailure(run, localGroupMember(run.providerId ?? ''), failure, handle.model, () => {
            append(run, { t: 'event', event });
          });
          continue;
        }
        if (run.acceptsGroupSwitch || run.groupLoad) {
          if (failure) {
            groupTurnFailed = true;
            const token = await groupSwitchOfferFor(run, localGroupMember(run.providerId!), failure, handle.model)
              .catch(() => null);
            if (run.closing) break;
            if (token) append(run, { t: 'state', state: { [GROUP_SWITCH_STATE_KEY]: token } });
          } else if (isProductTurnDoneEvent(event)) {
            noteGroupSwitchTurnEnded(run, groupTurnFailed || !!run.accountFailure);
            groupTurnFailed = false;
          }
        } else if (run.localAccountSwitchOnly) {
          if (failure) {
            groupTurnFailed = true;
          } else if (isProductTurnDoneEvent(event)) {
            noteGroupSwitchTurnEnded(run, groupTurnFailed || !!run.accountFailure);
            groupTurnFailed = false;
          }
        }
        const data = event.data as Record<string, unknown> | null;
        if (run.acceptsNativeHistoryBackup && currentTerminal && event.source === 'pi'
          && isProductTurnDoneEvent(event) && data?.type === 'pi/agent_settled'
          && data.status === 'completed' && data.silentStop !== true && typeof data.result === 'string'
          && !handle.isTurnRunning?.()) {
          const checkpoint = { token: randomUUID(), nativeId: handle.id,
            assistantSha256: createHash('sha256').update(data.result).digest('hex') };
          run.nativeHistoryCheckpoint = checkpoint;
          append(run, { t: 'event', event: { ...event, data: { ...data,
            [NATIVE_HISTORY_CHECKPOINT]: { token: checkpoint.token, runId: run.id },
          } } });
        } else {
          let outgoing = event;
          if (run.trust === 'guest' && run.kind === 'codex' && event.source === 'codex' && event.type === 'done'
            && event.turnScope !== 'background' && !event.agentMeta?.parentUuid && run.guestRoute?.estimateTurn
            && (currentTerminal || isTurnContinuationBoundaryEvent(event)) && delegatedRunAllowed(run)) {
            try {
              const turnId = (data?.raw as { id?: unknown } | undefined)?.id;
              if (typeof turnId === 'string' && turnId && !pricedNativeTurns.has(turnId)) {
                const sharedTurnValue = run.guestRoute.estimateTurn(event);
                if (sharedTurnValue) {
                  pricedNativeTurns.add(turnId);
                  outgoing = { ...event, data: { ...data, sharedTurnValue } };
                }
              }
            } catch {
              outgoing = event;
            }
          }
          append(run, { t: 'event', event: outgoing });
        }
        emitState(run);
      }
    } catch (error) {
      streamFailed = true;
      streamError = error;
    }
    if (run.closing) return;
    await waitForAccountFailureDelivery(run).catch(error => {
      if (!streamFailed) streamError = error;
      streamFailed = true;
    });
    const midTurn = run.activeTurn === true;
    if (run.acceptsGroupSwitch && !run.closing && midTurn && !groupTurnFailed && !run.accountFailure) {
      const info = streamFailed ? remoteAgentErrorInfo(streamError) : RELAY_UNAVAILABLE_ERROR;
      const token = await groupSwitchOfferFor(run, localGroupMember(run.providerId!), {
        reason: REMOTE_AGENT_CLOSED_REASON,
        message: info.message,
      }, handle.model).catch(() => null);
      if (!run.closing) {
        if (token) append(run, { t: 'state', state: { [GROUP_SWITCH_STATE_KEY]: token } });
        append(run, { t: 'closed', reason: 'error', error: info });
        await finishRun(run, 'error', 'navigation', false, true);
        return;
      }
    }
    const closeIdle = run.trust === 'owner' && !!run.archiveMarker && await workerIsIdle(run).catch(() => false)
      && !workerHasActivity(run);
    if (run.closing) return;
    if (streamFailed) append(run, { t: 'closed', reason: 'error', error: remoteAgentErrorInfo(streamError) });
    void finishRun(run, streamFailed ? 'error' : 'ended', 'navigation', closeIdle, streamFailed);
  }

  function companyProvider(run: Run) {
    if (run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND) return run.providerId ?? null;
    return run.ownerRoute ? run.ownerRoute.currentProvider() : boundProvider(run);
  }

  function companyAcpRouteAllowed(run: Run) {
    if (!run.providerId || acpHostProviderIdFromProviderId(run.providerId) ||
        !deps.pluginEngines || run.modelChange) return false;
    return run.trust === 'guest'
      ? delegatedRunAllowed(run)
      : deps.isControllerAuthorized(run.controller) &&
        deps.pluginEngines.isOffered(run.providerId, run.controller, currentPluginEngineModel(run));
  }

  function companyRouteChanging(run: Run) {
    return (run.runtimeSelectionPending && !startingRuns.has(run)) ||
      (run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND && !companyAcpRouteAllowed(run)) ||
      (run.providerId !== undefined && companyProvider(run) !== run.providerId);
  }

  function companyReportingRoute(run: Run) {
    return {
      run, provider: companyProvider(run), generation: run.reportingRouteGeneration,
      model: run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND ? currentPluginEngineModel(run) : undefined,
    };
  }

  function clearCompanyTurn(run: Run) {
    run.companyTurn = undefined;
    run.turnUsage = undefined;
  }

  function bindCompanyUsage(run: Run) {
    const turn = run.companyTurn;
    run.turnUsage = turn && !turn.invalidated && !run.closing && !run.relay && !run.runtimeSelectionPending &&
      deps.isOwnerCurrent(run.owner) && delegatedRunAllowed(run) && run.handle === turn.handle && run.providerId === turn.providerId &&
      companyProvider(run) === turn.providerId &&
      (run.kind !== REMOTE_AGENT_PLUGIN_ENGINE_KIND || companyAcpRouteAllowed(run)) &&
      companyExecutionReporting()?.direct(turn.providerId, run.kind) === true
      ? run.authorizedUsage : undefined;
  }

  function confirmCompanyTurn(run: Run, recovering = false) {
    if (run.companyTurn || run.closing || run.relay || !run.handle || !run.providerId) return;
    const pluginEngine = run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND;
    if (!pluginEngine && !(run.guestRoute || run.ownerRoute)) return;
    const direct = companyProvider(run) === run.providerId &&
      (!pluginEngine || (!run.runtimeSelectionPending && deps.isOwnerCurrent(run.owner) && companyAcpRouteAllowed(run))) &&
      companyExecutionReporting()?.direct(run.providerId, run.kind) === true;
    run.companyTurn = {
      handle: run.handle,
      providerId: run.providerId,
      ...(!direct ? { invalidated: true as const } : {}),
      ...(recovering && !pluginEngine ? { recovery: { meter: createGuestUsageMeter(run.kind), baselined: false, piReceipts: new Set<string>() } } : {}),
    };
    bindCompanyUsage(run);
  }

  function meterCompanyAcpUsage(run: Run, event: AgentEvent) {
    if (!run.companyTurn) return;
    try {
      bindCompanyUsage(run);
      if (!run.turnUsage) return;
      const usage = parseAcpTurnUsage(event);
      if (usage?.isPromptEnd) {
        const samples = acpCompanyTokens(usage.usageDeltas);
        if (samples.length) run.turnUsage(samples);
      }
    } catch {
      deps.log?.warn('remote agent usage record failed', { runId: run.id, code: 'ACP_COMPANY_USAGE_RECORD_FAILED' });
    }
  }

  function meterRecoveredCompanyPi(run: Run, event: AgentEvent) {
    const recovery = run.companyTurn?.recovery;
    if (!recovery || event.source !== 'pi' || event.turnScope === 'background') return;
    const data = event.data as { type?: string; usage?: { settlementId?: unknown; receipts?: unknown } } | undefined;
    if (event.type !== 'account_usage' || data?.type !== 'pi/request_usage') return;
    const settlement = data?.usage?.settlementId;
    const receipts = data?.usage?.receipts;
    if (typeof settlement !== 'string' || !Array.isArray(receipts) || !receipts.length) return;
    const trusted = recovery.piSettlement === settlement;
    if (!trusted) {
      recovery.piReceipts.clear();
      recovery.piSettlement = settlement;
    }
    const fresh = receipts.filter((row: { id?: unknown } | null) => {
      const id = row?.id;
      if (typeof id !== 'string' || recovery.piReceipts.has(id)) return false;
      recovery.piReceipts.add(id);
      return true;
    });
    bindCompanyUsage(run);
    if (trusted && run.turnUsage) recordCompanyPiRoots(run.turnUsage, fresh);
  }

  function meterRunUsage(run: Run, model: string | undefined, event: AgentEvent): void {
    const record = run.trust === 'guest' ? run.guestExecution?.recordGuestUsage ?? deps.recordGuestUsage : deps.recordOwnerUsage;
    const companyTurn = run.kind !== REMOTE_AGENT_PLUGIN_ENGINE_KIND ? run.companyTurn : undefined;
    if ((!record && !companyTurn) || (event.type !== 'done' && event.type !== 'status') || !deps.isOwnerCurrent(run.owner)) return;
    run.usageMeter ??= createGuestUsageMeter(run.kind);
    try {
      const observed = run.usageMeter.observe(event, model ?? '');
      const recovery = companyTurn?.recovery;
      let companySamples = observed;
      if (recovery && run.kind !== 'pi') {
        const data = event.data as { requestUsage?: { models?: unknown[] }; modelUsage?: unknown } | undefined;
        const deltas = recovery.meter.observe(event.type === 'done'
          ? { ...event, data: { ...data, modelUsageCumulativeStartsAtZero: false } } : event, model ?? '');
        companySamples = recovery.baselined ? deltas : [];
        if (data?.requestUsage?.models?.length || event.type === 'done') recovery.baselined = true;
      }
      if (companyTurn) bindCompanyUsage(run);
      if (companyTurn && run.turnUsage) {
        if (run.kind === 'pi') {
          if (!recovery && event.type === 'done' && event.source === 'pi') {
            const usage = (event.data as { usage?: { receipts?: unknown; segments?: unknown; segmentsComplete?: boolean } } | undefined)?.usage;
            recordCompanyPiRoots(run.turnUsage, usage?.receipts ?? (usage?.segmentsComplete ? usage.segments : undefined));
          }
        } else if (companySamples.length) {
          run.turnUsage(companySamples.map(sample => companyModelTokens(sample.model, sample)));
        }
      }
      const samples = run.guestRoute?.receiptMetering ? observed.filter(sample => sample.turns > 0).map(sample => ({
        ...sample, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0,
      })) : observed;
      if (samples.length === 0) return;
      const memberKey = run.relay?.member.memberKey ?? PROVIDER_GROUP_LOCAL_MEMBER_KEY;
      record?.(run.controller, { kind: run.kind, providerId: run.providerId ?? null, memberKey, samples }, run.sessionId);
    } catch (error) {
      deps.log?.warn('remote agent usage record failed', { runId: run.id, error: String(error) });
    }
  }

  async function ownManagedSkills(guest: boolean): Promise<Map<string, string>> {
    try {
      return new Map((await deps.managedSkills?.() ?? [])
        .filter((skill) => !guest || skill.command.startsWith('cindy:'))
        .map((skill) => [skill.command, skill.dir]));
    } catch (error) {
      deps.log?.warn('remote agent: managed skills unavailable', { error: String(error) });
      return new Map();
    }
  }

  async function ownManagedSkillDigests(guest: boolean): Promise<Record<string, string>> {
    const digests: Record<string, string> = {};
    for (const [command, dir] of await ownManagedSkills(guest)) {
      const digest = await managedSkillDigest(dir);
      if (digest) digests[command] = digest;
    }
    return digests;
  }

  async function adaptManagedSkillsForMember(
    personal: RemoteAgentWirePersonal,
    memberDigests: Readonly<Record<string, string>> | undefined,
    guest: boolean,
  ): Promise<RemoteAgentWirePersonal> {
    if (!personal.managedSkills) return personal;
    const own = await ownManagedSkills(guest);
    const byteLimit = memberDigests ? MAX_MANAGED_SKILL_BYTES : REMOTE_AGENT_SYNC_TOTAL_BYTES;
    const sizeOf = (list: readonly RemoteAgentWireFile[]) => list.reduce((sum, file) => sum + Buffer.byteLength(file.data, 'base64'), 0);
    const skills: RemoteAgentWireManagedSkill[] = [];
    const filesBySkill = new Map<string, RemoteAgentWireFile[]>();
    for (const file of personal.managedFiles ?? []) {
      const skill = personal.managedSkills.find((item) => file.path.startsWith(`${item.dir}/`));
      if (skill) filesBySkill.set(skill.dir, [...(filesBySkill.get(skill.dir) ?? []), file]);
    }
    for (const skill of personal.managedSkills) {
      if (!skill.reuse) {
        skills.push(skill);
        continue;
      }
      if (memberDigests && skill.digest && memberDigests[skill.command] === skill.digest) {
        skills.push(skill);
        continue;
      }
      const source = own.get(skill.command);
      const list = source ? await listManagedSkillFiles(source) : null;
      if (!source || !list || (await managedSkillDigest(source, list)) !== skill.digest) continue;
      if (list.some((file) => file.size > REMOTE_AGENT_SYNC_FILE_BYTES)
        || list.reduce((sum, file) => sum + file.size, 0) > byteLimit) continue;
      const files: RemoteAgentWireFile[] = [];
      for (const file of list) {
        files.push({ path: `${skill.dir}/${file.relative}`, data: (await fsp.readFile(file.local)).toString('base64') });
      }
      skills.push({ command: skill.command, dir: skill.dir, ...(skill.digest ? { digest: skill.digest } : {}) });
      filesBySkill.set(skill.dir, files);
    }
    const kept: RemoteAgentWireManagedSkill[] = [];
    const managedFiles: RemoteAgentWireFile[] = [];
    const files = [...personal.files];
    const limit = memberDigests ? MAX_MANAGED_SKILL_FILES : REMOTE_AGENT_MAX_PERSONAL_FILES;
    const target = memberDigests ? managedFiles : files;
    let bytes = memberDigests ? 0 : sizeOf(files);
    for (const skill of skills) {
      const skillFiles = filesBySkill.get(skill.dir) ?? [];
      const skillBytes = sizeOf(skillFiles);
      if (target.length + skillFiles.length > limit || bytes + skillBytes > byteLimit) continue;
      target.push(...skillFiles);
      bytes += skillBytes;
      kept.push(skill);
    }
    const next: RemoteAgentWirePersonal = { ...personal, files, managedSkills: kept };
    delete next.managedFiles;
    if (managedFiles.length) next.managedFiles = managedFiles;
    return next;
  }

  async function hydrateSkillCache(
    controller: string,
    payload: RemoteAgentOpenPayload,
  ): Promise<{
    payload: RemoteAgentOpenPayload;
    usedPersonalKeys: string[];
    usedManagedCommands: string[];
  }> {
    const scopeDir = controllerDir(controller);
    const files = [...payload.personal.files];
    let totalFileBytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.data, 'base64'), 0);
    const usedPersonalKeys: string[] = [];
    const usedManagedCommands: string[] = [];
    if (payload.personal.cachedBundles?.length) {
      for (const bundle of payload.personal.cachedBundles) {
        const cached = await skillCache.readPersonalBundle(scopeDir, bundle.key, bundle.digest);
        if (!cached) {
          fail('REMOTE_AGENT_CACHE_MISS', 'cached personal files are no longer available');
        }
        usedPersonalKeys.push(bundle.key);
        const addBytes = cached.reduce((sum, file) => sum + Buffer.byteLength(file.data, 'base64'), 0);
        if (files.length + cached.length > REMOTE_AGENT_MAX_PERSONAL_FILES
          || totalFileBytes + addBytes > REMOTE_AGENT_SYNC_TOTAL_BYTES) {
          if (payload.acceptsCacheMiss === true) {
            fail('REMOTE_AGENT_CACHE_MISS', 'cached personal files exceed sync budget');
          }
          continue;
        }
        files.push(...cached);
        totalFileBytes += addBytes;
      }
    }
    let managedSkills = payload.personal.managedSkills;
    const managedFiles = payload.personal.managedFiles ? [...payload.personal.managedFiles] : [];
    if (managedSkills?.some((skill) => skill.reuse)) {
      const own = await ownManagedSkills(false);
      let managedBytes = managedFiles.reduce((sum, file) => sum + Buffer.byteLength(file.data, 'base64'), 0);
      const nextManagedSkills: RemoteAgentWireManagedSkill[] = [];
      for (const skill of managedSkills) {
        if (!skill.reuse) {
          nextManagedSkills.push(skill);
          continue;
        }
        const ownDir = own.get(skill.command);
        const ownMatches = ownDir && skill.digest ? (await managedSkillDigest(ownDir)) === skill.digest : false;
        if (ownMatches) {
          nextManagedSkills.push(skill);
          continue;
        }
        const cachedManaged = skill.digest ? await skillCache.readManagedSkill(scopeDir, skill.command, skill.digest) : null;
        if (!cachedManaged) {
          if (payload.acceptsCacheMiss === true) {
            fail('REMOTE_AGENT_CACHE_MISS', 'cached managed skill is no longer available');
          }
          nextManagedSkills.push(skill);
          continue;
        }
        usedManagedCommands.push(skill.command);
        const expanded: RemoteAgentWireFile[] = cachedManaged.map((entry) => ({
          path: `${skill.dir}/${entry.relative}`,
          data: entry.data,
        }));
        const addBytes = expanded.reduce((sum, file) => sum + Buffer.byteLength(file.data, 'base64'), 0);
        if (managedFiles.length + expanded.length <= MAX_MANAGED_SKILL_FILES
          && managedBytes + addBytes <= MAX_MANAGED_SKILL_BYTES) {
          managedFiles.push(...expanded);
          managedBytes += addBytes;
          nextManagedSkills.push({ command: skill.command, dir: skill.dir, ...(skill.digest ? { digest: skill.digest } : {}) });
        } else if (payload.acceptsCacheMiss === true) {
          fail('REMOTE_AGENT_CACHE_MISS', 'cached managed skills exceed sync budget');
        }
      }
      managedSkills = nextManagedSkills;
    }
    const nextPersonal: RemoteAgentWirePersonal = { ...payload.personal, files };
    delete nextPersonal.cachedBundles;
    if (managedSkills !== undefined) nextPersonal.managedSkills = managedSkills;
    delete nextPersonal.managedFiles;
    if (managedFiles.length) nextPersonal.managedFiles = managedFiles;
    return {
      payload: { ...payload, personal: nextPersonal },
      usedPersonalKeys,
      usedManagedCommands,
    };
  }

  function relayedOpenPayload(run: Run, payload: RemoteAgentOpenPayload, member: GroupRelayMember): RemoteAgentOpenPayload {
    const rest = { ...payload };
    delete rest.acceptsGroupSwitch;
    delete rest.groupSwitchToken;
    delete rest.requireGroupSwitchToken;
    delete rest.acceptsCacheMiss;
    delete rest.reshareKey;
    delete rest.relayModelAccess;
    const reshareKey = member.sameAccount ? undefined : reshareKeyForGuest(run.controller);
    return {
      ...rest,
      sessionId: relaySessionIdFor(run.controller, payload.sessionId),
      groupAssigned: true,
      relay: relayKeyFor(run.controller),
      ...(run.relay?.modelAccess ? { relayModelAccess: true } : {}),
      ...(reshareKey ? { reshareKey } : {}),
      options: { ...payload.options, providerId: member.providerId },
    };
  }

  function noteGroupSwitchTried(run: Run, failed: GroupRelayMember): Set<string> {
    const at = now();
    for (const [roundKey, round] of groupSwitchRounds) {
      if (at - round.at > GROUP_SWITCH_ROUND_MS) groupSwitchRounds.delete(roundKey);
    }
    const roundKey = key(run.controller, run.hostSessionId!);
    const round = groupSwitchRounds.get(roundKey) ?? { tried: new Set<string>(), at };
    round.tried.add(failed.memberKey);
    round.at = at;
    groupSwitchRounds.set(roundKey, round);
    return new Set(round.tried);
  }

  function relayedAccountReplacement(controller: string, sessionId: string,
    { member, model, failure }: Pick<RelayResumeSwitch, 'member' | 'model' | 'failure'>) {
    if (member.providerId !== 'anthropic' && isRemovedClaudeSubscriptionStartupRejection(failure)) return;
    return {
      member,
      canSwitchAccount: () => deps.groupRelay?.canSwitchMemberAccount?.({
        member, relay: relayKeyFor(controller), sessionId: relaySessionIdFor(controller, sessionId), model,
      }) ?? Promise.resolve(false),
    };
  }

  function relayResumeSwitchAllowed(controller: string, sessionId: string, replacement: RelayResumeSwitch): boolean {
    return !replacement.superseded && !disposed && deps.isOwnerCurrent(replacement.owner) && deps.isControllerAuthorized(controller)
      && !deps.directGuestExecution?.sessionDelegated(controller, sessionId)
      && deps.groupRelay?.isSwitchMemberCurrent?.(replacement.providerId, replacement.member) === true
      && deps.providerAccess?.isAllowed(replacement.providerId, controller, replacement.model, sessionId) === true;
  }

  async function offerRelayResumeSwitch(
    run: Run, member: GroupRelayMember, model: string, failure: RemoteAgentErrorInfo,
  ): Promise<string | null> {
    const { providerId, hostSessionId, resumeSessionId: nativeId, sessionId, controller } = run;
    const relayDeps = deps.groupRelay;
    if (!relayDeps || !providerId || !hostSessionId || !nativeId || !sessionId || !run.acceptsGroupSwitch) return null;
    const trace = run.switchOfferTrace;
    const replacement: RelayResumeSwitch = { providerId, member, nativeId, model, owner: run.owner, failure };
    const roundKey = key(controller, hostSessionId);
    const isCurrent = () => !run.closing && !run.abortRequested
      && run.providerId === providerId && run.authorizedModel === model
      && Array.from(runs.values()).findLast(active => active.controller === controller && active.sessionId === sessionId) === run
      && relayResumeSwitchAllowed(controller, sessionId, replacement);
    if (!isCurrent()) return null;
    const quotaFailure = failure.code === 'SUBSCRIPTION_ACCOUNT_LIMITED';
    if (quotaFailure && !relayDeps.noteStartFailure(providerId, member, failure.message, model)) return null;
    const activeRound = groupSwitchRounds.get(roundKey);
    if (activeRound?.relayResumeSwitch && now() - activeRound.at <= GROUP_SWITCH_ROUND_MS) return null;
    const exclude = noteGroupSwitchTried(run, member);
    const round = groupSwitchRounds.get(roundKey)!;
    const candidate = await planGroupReplacement(relayDeps, { kind: 'claude-code', model, providerId, exclude }, {
      controller, isCurrent, sameDevice: relayedAccountReplacement(controller, sessionId, replacement),
      beforeOtherMembers: () => quotaFailure || relayDeps.noteStartFailure(providerId, member, failure, model),
    });
    const candidateCurrent = isCurrent() && groupSwitchRounds.get(roundKey) === round && !round.relayResumeSwitch;
    if (!candidateCurrent || !(candidate?.kind === 'member' || (candidate?.kind === 'local' && deps.isAgentAvailable('claude-code')))) {
      if (trace) {
        trace.target = 'none';
        trace.record('candidate', 'unavailable', candidateCurrent ? 'no-candidate' : 'cancelled');
        trace.record('credential', 'abandoned', candidateCurrent ? 'no-candidate' : 'cancelled');
      }
      return null;
    }
    if (trace) {
      trace.target = candidate.kind === 'local' ? 'host-local'
        : sameRelayMember(candidate, member) ? 'same-device' : 'other-device';
      trace.record('candidate', 'selected');
    }
    round.relayResumeSwitch = replacement;
    deps.log?.info('remote agent relay resume switch offered', {
      runRef: run.id.slice(0, 8),
      choice: candidate.kind === 'member' && sameRelayMember(candidate, member) ? 'same-device-account' : 'other-member',
    });
    return issueGroupSwitchTokenFor(controller, hostSessionId, exclude, replacement,
      trace && { offer: trace, sourceDeviceId: member.agentDeviceId });
  }

  async function groupSwitchOfferFor(
    run: Run,
    member: GroupRelayMember,
    failure: RelayRunFailure,
    model: string,
    phase: 'start' | 'run' = 'run',
    localAccountRecovery = true,
  ): Promise<string | null> {
    const relayDeps = deps.groupRelay;
    const decision = decideProviderGroupFailure(failure, phase);
    const failureDescription = describeProviderGroupFailure(failure, decision);
    const failureDetails = {
      ...(failureDescription.action ? { action: failureDescription.action } : {}),
      ...(failureDescription.cause ? { cause: failureDescription.cause } : {}),
      ...(failureDescription.why ? { why: failureDescription.why } : {}),
      ...(failureDescription.code ? { code: failureDescription.code } : {}),
      ...(failureDescription.errorStatus !== undefined ? { errorStatus: failureDescription.errorStatus } : {}),
    };
    if (run.groupRouted && run.kind === 'claude-code' && !run.switchOfferTrace) {
      const reason = relaySwitchReason(failure, phase);
      run.switchOfferTrace = new RelaySwitchTrace('host', run.id, reason, deps.relaySwitchLog);
      if (run.relay) run.switchOfferTrace.downstream(run.relay.client.runId);
      run.switchOfferTrace.record('rejection', reason === 'member-unavailable'
        || (reason === 'other' && decision.action !== 'switch') ? 'ignored' : 'classified');
    }
    const trace = run.switchOfferTrace;
    const logDecision = (outcome: 'issued' | 'not-issued', reason: string, localSwitch?: string): void => {
      const details = { runId: run.id, phase, outcome, reason, ...failureDetails,
        ...(localSwitch ? { localSwitch } : {}) };
      if (outcome === 'issued') deps.log?.info('remote agent group switch decision', details);
      else deps.log?.warn('remote agent group switch decision', details);
      if (trace) {
        trace.target = outcome === 'issued' ? (reason === 'switchAvailable' ? 'host-local' : trace.target) : 'none';
        const failureReason = reason === 'no-replacement' ? 'no-candidate'
          : reason === 'run-closing' || reason === 'probe-invalidated' ? 'cancelled' : trace.reason;
        trace.record('candidate', outcome === 'issued' ? 'selected' : 'unavailable', failureReason);
        trace.record('credential', outcome === 'issued' ? 'issued' : 'abandoned', failureReason);
      }
    };
    const isPlugin = run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND;
    const acceptsSwitch = run.localAccountSwitchOnly === true || (!isPlugin && run.acceptsGroupSwitch === true);
    if ((!run.localAccountSwitchOnly && !relayDeps) || !run.providerId || !run.hostSessionId) {
      logDecision('not-issued', 'not-group-routed');
      return null;
    }
    const round = groupSwitchRounds.get(key(run.controller, run.hostSessionId));
    let unavailableReason: string | undefined;
    if (!acceptsSwitch) unavailableReason = 'not-accepted';
    else if (member.memberKey === PROVIDER_GROUP_LOCAL_MEMBER_KEY && !deps.canSwitchLocalAccount) unavailableReason = 'blocked';
    else if (round && now() - round.at <= GROUP_SWITCH_ROUND_MS && round.tried.has(member.memberKey)) unavailableReason = 'already-tried';
    const localAccountFailureCause = decision.action === 'switch'
      && (decision.cause === 'usage-limit'
        || decision.cause === 'auth'
        || failureDescription.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    const localMemberActive = relayDeps?.isMemberAllowed?.(run.providerId, PROVIDER_GROUP_LOCAL_MEMBER_KEY) !== false;
    const pending = round?.pendingLocalQuota;
    const retry = run.localAccountSwitchOnly && phase === 'start' && decision.action === 'switch' && decision.cause === 'usage-limit'
      && pending && pending.kind === run.kind && pending.providerId === run.providerId && pending.model === model
      && pending.nativeSessionId === run.resumeSessionId
      && takeGroupSwitchToken(run.controller, run.hostSessionId, pending.token) ? pending : undefined;
    if (localAccountRecovery && localMemberActive && member.memberKey === PROVIDER_GROUP_LOCAL_MEMBER_KEY && acceptsSwitch
      && deps.canSwitchLocalAccount && localAccountFailureCause
      && (retry || !round || now() - round.at > GROUP_SWITCH_ROUND_MS || !round.tried.has(member.memberKey))) {
      const sendCallId = run.lastSendCallId;
      const authorizedModel = run.authorizedModel;
      const providerId = run.providerId;
      const nativeSessionId = run.resumeSessionId
        ?? (run.handle?.id && run.handle.id !== '<pending>' && run.handle.id !== '<failed>' ? run.handle.id : undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let probeTimedOut = false;
      let available = false;
      try {
        available = await Promise.race([
          deps.canSwitchLocalAccount({
            providerId: run.providerId,
            hostSessionId: run.hostSessionId,
            model,
            ...(run.localAccountSwitchOnly && !isPlugin ? { trust: run.trust } : {}),
            ...(run.trust === 'owner' && run.controllerReservePercent ? { controllerReservePercent: run.controllerReservePercent } : {}),
            ...((isPlugin || run.kind === 'claude-code') && nativeSessionId ? { nativeSessionId } : {}),
          }),
          new Promise<false>(resolve => {
            timer = setTimeout(() => { probeTimedOut = true; resolve(false); }, 2_000);
          }),
        ]);
      } catch { available = false; }
      finally { if (timer) clearTimeout(timer); }
      const routeStillAllowed = isPlugin
        ? deps.pluginEngines?.isOffered(run.providerId, run.controller, model) === true
        : deps.providerAccess?.isAllowed(run.providerId, run.controller, model, run.sessionId) === true;
      if (run.closing || run.abortRequested || run.lastSendCallId !== sendCallId
        || run.authorizedModel !== authorizedModel || run.providerId !== providerId
        || !deps.isOwnerCurrent(run.owner) || !deps.isControllerAuthorized(run.controller)
        || !routeStillAllowed) {
        logDecision('not-issued', 'probe-invalidated');
        return null;
      }
      if (available) {
        if (retry) {
          if (!round || groupSwitchRounds.get(key(run.controller, run.hostSessionId)) !== round
            || round.pendingLocalQuota !== retry || !takeGroupSwitchToken(run.controller, run.hostSessionId, retry.token)) {
            logDecision('not-issued', 'probe-invalidated');
            return null;
          }
          delete round.pendingLocalQuota;
          logDecision('issued', 'switchAvailable');
          return retry.token;
        }
        const exclude = noteGroupSwitchTried(run, member);
        exclude.delete(member.memberKey);
        logDecision('issued', 'switchAvailable');
        const token = issueGroupSwitchToken(run, exclude, member, trace);
        if (run.localAccountSwitchOnly && (isPlugin || phase === 'run') && nativeSessionId && decision.cause === 'usage-limit') {
          const issued = groupSwitchRounds.get(key(run.controller, run.hostSessionId))!;
          issued.pendingLocalQuota = { token, providerId, model, nativeSessionId, kind: run.kind };
        }
        return token;
      }
      unavailableReason = probeTimedOut ? 'probe-timeout' : 'blocked';
    }
    if (isPlugin || run.localAccountSwitchOnly || !relayDeps) {
      logDecision('not-issued', !acceptsSwitch ? 'not-accepted'
        : decision.action === 'switch' ? (unavailableReason ?? 'blocked') : 'failure-not-switchable', unavailableReason);
      return null;
    }
    const canSwitch = phase === 'start'
      ? relayDeps.noteStartFailure(run.providerId, member, failure.message ?? '', model)
      : relayDeps.noteRunFailure(run.providerId, member, failure, model);
    if (!canSwitch) {
      logDecision('not-issued', !run.acceptsGroupSwitch ? 'not-accepted'
        : decision.action === 'switch' ? 'group-declined' : 'failure-not-switchable', unavailableReason);
      return null;
    }
    if (!run.acceptsGroupSwitch) {
      logDecision('not-issued', 'not-accepted', unavailableReason);
      return null;
    }
    const exclude = noteGroupSwitchTried(run, member);
    const next = await relayDeps.plan({
      kind: builtinKindOf(run.kind),
      model,
      providerId: run.providerId,
      exclude,
      reshareKey: reshareKeyForGuest(run.controller),
    }).catch(() => null);
    const canMove = next?.kind === 'member' || (next?.kind === 'local' && deps.isAgentAvailable(builtinKindOf(run.kind)));
    if (!canMove || run.closing) {
      logDecision('not-issued', run.closing ? 'run-closing' : 'no-replacement', unavailableReason);
      return null;
    }
    deps.log?.info('remote agent: offered the shared user another computer in the provider group', {
      runId: run.id,
      from: member.memberKey,
      tried: exclude.size,
    });
    if (trace) trace.target = next?.kind === 'local' ? 'host-local' : 'other-device';
    logDecision('issued', 'replacement-available', unavailableReason);
    return issueGroupSwitchToken(run, exclude, member, trace);
  }

  function deliverAccountFailure(
    run: Run,
    member: GroupRelayMember,
    failure: RelayRunFailure,
    model: string,
    deliver?: () => void,
  ): Promise<void> {
    if (run.accountFailure) {
      if (deliver) run.accountFailure.deliver = deliver;
      return run.accountFailure.delivery;
    }
    const pending = { delivery: Promise.resolve(), deliver };
    run.accountFailure = pending;
    pending.delivery = Promise.resolve().then(async () => {
      const token = run.relay || run.acceptsGroupSwitch || run.groupLoad || run.localAccountSwitchOnly
        ? await groupSwitchOfferFor(run, member, failure, model).catch(() => null)
        : null;
      if (run.closing || run.accountFailure !== pending) return;
      if (token) append(run, { t: 'state', state: { [GROUP_SWITCH_STATE_KEY]: token } });
      if (pending.deliver) pending.deliver();
      else append(run, {
        t: 'event',
        event: { type: 'error', source: run.kind, data: { ...failure, isTerminal: true, ...(isAccountUsageLimitError(failure) ? { usageLimit: true } : {}) } },
      });
      emitState(run);
    });
    return pending.delivery;
  }

  async function waitForAccountFailureDelivery(run: Run): Promise<void> {
    let pending = run.accountFailure;
    while (!run.closing && pending) {
      await pending.delivery;
      if (run.accountFailure === pending) return;
      pending = run.accountFailure;
    }
  }

  function takeGroupNewRound(run: Run, callId: string, method: RemoteAgentMethod, args: unknown[]): unknown[] {
    if (method === 'abort') {
      run.terminalOwnership?.abort();
      run.abortRequested = true;
      run.activeTurn = false;
    }
    if (method === 'send') {
      (run.terminalOwnership ??= new RemoteTurnTerminalOwnership()).beginSend(
        run.activeTurn === true || run.abortRequested === true, callId,
        run.activeTurn === true, run.abortRequested === true);
      run.abortRequested = false;
      run.activeTurn = true;
      run.accountFailure = undefined;
      run.switchOfferTrace = undefined;
      run.lastSendCallId = callId;
    }
    const opts = args[1];
    if (method !== 'send' || !opts || typeof opts !== 'object' || Array.isArray(opts) || !('groupNewRound' in opts)) return args;
    const { groupNewRound, ...rest } = opts as Record<string, unknown>;
    if (groupNewRound === true && run.hostSessionId) groupSwitchRounds.delete(key(run.controller, run.hostSessionId));
    return [args[0], rest, ...args.slice(2)];
  }

  function noteGroupSwitchTurnEnded(run: Run, failed: boolean): void {
    if (!failed && run.hostSessionId) groupSwitchRounds.delete(key(run.controller, run.hostSessionId));
  }

  function issueGroupSwitchTokenFor(
    controller: string, hostSessionId: string, exclude: ReadonlySet<string>, relayResumeSwitch?: RelayResumeSwitch, trace?: GroupSwitchOffer['trace'],
  ): string {
    const at = now();
    for (const [token, entry] of groupSwitchTokens) {
      if (entry.expiresAt <= at) groupSwitchTokens.delete(token);
    }
    const token = relayResumeSwitch ? RELAY_RESUME_SWITCH_PREFIX + newGroupSwitchToken() : newGroupSwitchToken();
    groupSwitchTokens.set(token, {
      controller,
      hostSessionId,
      exclude: [...exclude],
      expiresAt: at + GROUP_SWITCH_TOKEN_TTL_MS,
      ...(trace ? { trace } : {}),
      ...(relayResumeSwitch ? { relayResumeSwitch } : {}),
    });
    return token;
  }

  function issueGroupSwitchToken(run: Run, exclude: ReadonlySet<string>, member: GroupRelayMember, trace?: RelaySwitchTrace): string {
    return issueGroupSwitchTokenFor(run.controller, run.hostSessionId!, exclude, undefined,
      trace && { offer: trace, sourceDeviceId: member.agentDeviceId });
  }

  function takeGroupSwitchToken(controller: string, hostSessionId: string, token: string | undefined): string[] | undefined {
    if (!token) return undefined;
    const entry = groupSwitchTokens.get(token);
    if (!entry || entry.controller !== controller || entry.hostSessionId !== hostSessionId) return undefined;
    if (entry.expiresAt > now()) return entry.exclude;
    groupSwitchTokens.delete(token);
    return undefined;
  }

  async function redeemRelayResumeSwitch(
    controller: string, sessionId: string, token: string, providerId: string, model: string, signal?: AbortSignal,
  ): Promise<{ plan: GroupRelayPlan; assertCurrent: () => void }> {
    const hostSessionId = hostSessionIdFor(controller, sessionId);
    const roundKey = key(controller, hostSessionId);
    const offer = groupSwitchTokens.get(token);
    const replacement = offer?.relayResumeSwitch;
    if (!offer || !replacement || offer.controller !== controller || offer.hostSessionId !== hostSessionId
      || offer.expiresAt <= now() || replacement.providerId !== providerId || replacement.model !== model) {
      fail('REMOTE_AGENT_INVALID', 'the shared task handoff is no longer available');
    }
    groupSwitchTokens.delete(token);
    const isCurrent = () => !signal?.aborted && offer.expiresAt > now()
      && groupSwitchRounds.get(roundKey)?.relayResumeSwitch === replacement
      && relayResumeSwitchAllowed(controller, sessionId, replacement);
    const assertCurrent = () => {
      if (!isCurrent()) fail('REMOTE_AGENT_INVALID', 'the shared task handoff is no longer authorized');
    };
    assertCurrent();
    if (!sameRelayMember(await relayMemberOf(controller, replacement.nativeId), replacement.member)) {
      fail('REMOTE_AGENT_INVALID', 'the shared task handoff is no longer authorized');
    }
    const exclude = new Set(groupSwitchRounds.get(roundKey)?.tried ?? offer.exclude);
    const candidate = await planGroupReplacement(deps.groupRelay, { kind: 'claude-code', model, providerId, exclude, reserve: true },
      { controller, isCurrent, sameDevice: relayedAccountReplacement(controller, sessionId, replacement) });
    if (!candidate || candidate.kind === 'unavailable') {
      assertCurrent();
      throw new RemoteAgentRemoteError(replacement.failure, 'start');
    }
    const target = candidate.kind === 'member' ? { ...candidate } : localGroupMember(providerId);
    const reshareKey = reshareKeyForGuest(controller);
    const assertTargetCurrent = () => {
      assertCurrent();
      if (!deps.groupRelay?.isSwitchMemberCurrent?.(providerId, target, reshareKey)) {
        fail('REMOTE_AGENT_INVALID', 'the selected provider group member is no longer available');
      }
    };
    try { assertTargetCurrent(); }
    catch (error) { candidate.load?.release(); throw error; }
    return { plan: candidate, assertCurrent: assertTargetCurrent };
  }

  async function startRelay(
    run: Run,
    payload: RemoteAgentOpenPayload,
    first: GroupRelayMember,
    options: { fresh: boolean; assertRelayResumeCurrent?: () => void; avoid?: readonly string[]; load?: GroupRelayLoad },
  ): Promise<void> {
    const relayDeps = deps.groupRelay!;
    const groupProviderId = run.providerId!;
    const tried = new Set<string>(options.avoid ?? []);
    let member: GroupRelayMember | null = first;
    let reserved: GroupRelayLoad | undefined = options.load;
    let lastError: unknown = null;
    let startupObserved = false;
    for (let attempt = 1; member && !run.closing; attempt += 1) {
      const current: GroupRelayMember = member;
      run.relayMeter?.select(current.sameAccount);
      member = null;
      const trace = run.switchTrace;
      trace?.selectTarget(current.agentDeviceId === run.switchTraceSourceDeviceId ? 'same-device' : 'other-device');
      let connection: ReturnType<RemoteAgentGroupRelayDeps['connect']>;
      try {
        connection = relayDeps.connect(current.agentDeviceId);
      } catch (error) {
        reserved?.release();
        throw error;
      }
      const load = reserved ?? relayDeps.trackRun(groupProviderId, current.memberKey);
      reserved = undefined;
      const backend: RelayBackend = {
        client: undefined as unknown as RemoteAgentRunClient,
        member: current,
        attempt,
        started: false,
        turnRunning: false,
        activity: {},
        pushChain: Promise.resolve(),
        load,
      };
      const wsOpened = new Set<string>();
      let held: Array<() => void> | null = null;
      const emit = (deliver: () => void) => {
        if (held) held.push(deliver);
        else deliver();
      };
      let turnFailed = false;
      const holdForGroupSwitch = (failure: RelayRunFailure, deliver: () => void): void => {
        const accountFailure = isAccountFailure(failure);
        if (accountFailure && held) {
          void deliverAccountFailure(run, current, failure, backend.model ?? payload.options.model, deliver);
          return;
        }
        const queue: Array<() => void> = accountFailure ? [] : [deliver];
        held = queue;
        const delivery = accountFailure
          ? deliverAccountFailure(run, current, failure, backend.model ?? payload.options.model, deliver)
          : groupSwitchOfferFor(run, current, failure, backend.model ?? payload.options.model);
        void delivery
          .catch(() => null)
          .then((token) => {
            if (token && !run.closing && run.relay === backend) {
              append(run, { t: 'state', state: { [GROUP_SWITCH_STATE_KEY]: token } });
            }
          })
          .finally(() => {
            held = null;
            for (const fn of queue) fn();
          });
      };
      let reportedCloseOutcome: 'failed' | 'closed' | undefined;
      const relayClosed = (reason: string, error?: RemoteAgentErrorInfo, idleReclaimed = false) => {
        trace?.record('terminal', reportedCloseOutcome ?? 'unconfirmed');
        const finish = () => {
          if (run.closing) return;
          if (idleReclaimed) run.idleReclaimed = true;
          append(run, {
            t: 'closed',
            reason,
            ...(error ? { error: relayErrorForGuest(error) } : {}),
            ...(idleReclaimed ? { idleReclaimed: true } : {}),
          });
          void finishRun(run, reason, 'navigation', false, true);
        };
        if (run.accountFailure) {
          void waitForAccountFailureDelivery(run).then(() => emit(finish), finish);
          return;
        }
        const unexpected = run.activeTurn === true
          && isUnexpectedRelayClose(reason);
        if (unexpected && !held) {
          holdForGroupSwitch({ reason: REMOTE_AGENT_CLOSED_REASON, ...(error?.message ? { message: error.message } : {}) }, finish);
          return;
        }
        emit(finish);
      };
      let closedEarly: { reason: string; error?: RemoteAgentErrorInfo } | null = null;
      let openSent = false;
      backend.client = new RemoteAgentRunClient(randomUUID(), connection.poller, {
        onEvent: (event) => {
          if (run.closing || run.relay !== backend) return;
          meterRunUsage(run, backend.model, event as AgentEvent);
          const deliver = () => {
            if (!run.closing) append(run, { t: 'event', event }, {
              agentDeviceId: current.agentDeviceId,
              sessionId: relaySessionIdFor(run.controller, payload.sessionId),
              relay: relayKeyFor(run.controller),
            });
          };
          const typed = event as AgentEvent;
          if (!run.abortRequested && startsRemoteProductTurn(typed)) run.activeTurn = true;
          const currentTerminal = (run.terminalOwnership ??= new RemoteTurnTerminalOwnership()).observe(typed);
          const failure = currentTerminal ? relayRunFailureOf(event) : null;
          if (currentTerminal) {
            run.activeTurn = false;
            run.abortRequested = false;
            run.switchTrace?.record('terminal', typed.type === 'done' ? 'completed' : 'failed');
          }
          if (failure) {
            turnFailed = true;
            if (!held || isAccountFailure(failure)) {
              holdForGroupSwitch(failure, deliver);
              return;
            }
          }
          if (isProductTurnDoneEvent(typed)) {
            noteGroupSwitchTurnEnded(run, turnFailed || !!run.accountFailure);
            turnFailed = false;
          }
          emit(deliver);
        },
        onState: (state) => {
          if (run.closing || run.relay !== backend) return;
          const projection = state.workspaceProjection as { mirrorRoot?: unknown } | undefined;
          if (typeof projection?.mirrorRoot === 'string') run.virtualRoot = projection.mirrorRoot;
          if (typeof state.model === 'string') backend.model = state.model;
          if (typeof state.turnRunning === 'boolean') {
            backend.turnRunning = state.turnRunning;
            if (run.activeTurn === undefined && state.turnRunning) run.activeTurn = true;
            backend.load.setRunning(state.turnRunning);
          }
          for (const field of ['turnRunning', 'preparing', 'backgroundTasks', 'pendingWake'] as const) {
            if (field in state) backend.activity[field] = state[field];
          }
          if (run.hostSessionId) {
            void recordGuestSession(run.controller, undefined, run.hostSessionId, [
              typeof state.id === 'string' ? state.id : undefined,
              typeof state.requestSessionId === 'string' ? state.requestSessionId : undefined,
            ], current).catch((error) => {
              deps.log?.warn('remote agent guest session index update failed', { error: String(error) });
            });
          }
          const forwarded = { ...state };
          delete forwarded[GROUP_SWITCH_STATE_KEY];
          emit(() => {
            if (!run.closing) append(run, { t: 'state', state: forwarded });
          });
        },
        onRequest: async (request, signal) => {
          if (request.type !== 'model-access') return reverse(run, request, signal);
          const current = () => !run.closing && run.relay === backend && !signal.aborted
            && deps.isOwnerCurrent(run.owner) && deps.isControllerAuthorized(run.controller);
          const providerId = run.providerId;
          if (!current() || !providerId || !deps.providerAccess) return { type: 'callback', value: false };
          if (request.model) {
            try { return { type: 'callback', value: deps.providerAccess.isAllowed(providerId, run.controller, request.model, run.sessionId) }; }
            catch (error) {
              if (error instanceof Error && error.message.includes('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]'))
                return { type: 'callback', value: { allowed: false, code: 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED' } };
              if (error instanceof Error && error.message.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]'))
                return { type: 'callback', value: { allowed: false, code: 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED' } };
              throw error;
            }
          }
          const models = await deps.providerAccess.models?.(builtinKindOf(run.kind), providerId, run.controller, run.sessionId);
          return { type: 'callback', value: current() && models ? models : [] };
        },
        onWs: (item) => {
          if (run.closing || run.relay !== backend) return;
          const connId = relayConnId(attempt, item.connId);
          if (item.kind === 'open') wsOpened.add(connId);
          emit(() => {
            if (!run.closing) append(run, { ...item, connId });
          });
        },
        onRemoteClosed: ({ error }) => {
          reportedCloseOutcome = error ? 'failed' : 'closed';
        },
        onClosed: (reason, error, idleReclaimed) => {
          if (run.relay !== backend || run.closing) return;
          if (!backend.started) {
            closedEarly = { reason, ...(error ? { error } : {}) };
            return;
          }
          relayClosed(reason, error, idleReclaimed);
        },
        walkApproval: () => {
          const waiting = run.relayWalkApproval;
          if (!waiting || now() - waiting.receivedAt >= REMOTE_AGENT_READ_WAIT_MS * 3) return undefined;
          const connId = relayMemberConnId(attempt, waiting.approval.connId);
          return connId ? { ...waiting.approval, connId } : undefined;
        },
        holdsRemote: () => run.heldAt !== undefined && now() - run.heldAt < REMOTE_HOLD_FRESH_MS,
      }, randomUUID, deps.log, 'host-to-executor');
      run.relay = backend;
      run.terminalOwnership = new RemoteTurnTerminalOwnership();
      try {
        options.assertRelayResumeCurrent?.();
        const caps = await RemoteAgentRunClient.caps(connection.invoke);
        backend.modelAccess = caps.relayModelAccess === true && !!deps.providerAccess?.models;
        if (caps.virtualWorkspace !== true
          || (payload.options.localApplication !== undefined && caps.localApplication !== true)
          || (!backend.modelAccess && deps.providerAccess?.restricted?.(groupProviderId, run.controller, run.sessionId))
          || (current.sameAccount ? caps.guestRelay !== true : caps.reshareConsent !== true)) {
          throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] the computer in the provider group cannot take shared tasks yet');
        }
        if (run.closing) return;
        options.assertRelayResumeCurrent?.();
        if (run.hostSessionId) await recordRelayDevice(run.controller, run.hostSessionId, current.agentDeviceId);
        if (run.closing) return;
        options.assertRelayResumeCurrent?.();
        load.assertOpen?.(groupProviderId, current, reshareKeyForGuest(run.controller));
        openSent = true;
        await deps.groupRelay?.bindFastPolicy?.({ group: groupProviderId, deviceId: current.agentDeviceId,
          sessionId: relaySessionIdFor(run.controller, payload.sessionId), relay: relayKeyFor(run.controller) });
        if (run.closing) return;
        const relayed = relayedOpenPayload(run, payload, current);
        relayed.personal = await adaptManagedSkillsForMember(relayed.personal, caps.managedSkills?.digests, run.trust === 'guest');
        if (run.closing) return;
        const assertRelayResumeCurrent = options.assertRelayResumeCurrent;
        const requireActive = (assertRelayResumeCurrent || load.assertOpen) && (() => {
          if (run.closing) fail('REMOTE_AGENT_EXPIRED', 'the task has ended');
          assertRelayResumeCurrent?.();
          load.assertOpen?.(groupProviderId, current, reshareKeyForGuest(run.controller));
        });
        const started = await backend.client.open(run.kind, relayed, requireActive, trace && (() => {
          trace.downstream(backend.client.runId);
          trace.record('handoff', 'attempted');
        }), !!requireActive);
        run.switchTrace?.record('startup', 'started');
        options.assertRelayResumeCurrent?.();
        if (run.closing) {
          await backend.client.close('close', 'navigation').catch(() => undefined);
          return;
        }
        backend.started = true;
        append(run, { t: 'started', handle: started });
        const nativeIds = [started.id, started.requestSessionId].map((id) => (typeof id === 'string' ? id : undefined));
        if (run.hostSessionId) await recordGuestSession(run.controller, undefined, run.hostSessionId, nativeIds, current);
        deps.log?.info('remote agent run relayed to the provider group', { runId: run.id, member: current.memberKey });
        const early = closedEarly as { reason: string; error?: RemoteAgentErrorInfo } | null;
        if (early && run.relay === backend) relayClosed(early.reason, early.error);
        return;
      } catch (error) {
        lastError = error;
        startupObserved = error instanceof RemoteAgentRemoteError && error.phase === 'start';
        run.relay = undefined;
        if (openSent && !backend.client.isClosed) {
          await Promise.race([
            backend.client.close('close', 'navigation').catch(() => undefined),
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, RELAY_CLOSE_WAIT_MS);
              (timer as { unref?: () => void }).unref?.();
            }),
          ]);
        }
        backend.client.abandon('start-failed');
        load.release();
        for (const connId of wsOpened) append(run, { t: 'ws', connId, kind: 'close' });
        if (run.closing) break;
        const reshareKey = reshareKeyForGuest(run.controller);
        if (!current.sameAccount && reshareKey && /\[REMOTE_AGENT_RESHARE_NOT_ALLOWED\]/.test(String(error))) {
          relayDeps.noteReshareDenied?.(current.agentDeviceId, reshareKey);
        }
        if (options.assertRelayResumeCurrent) {
          if (error instanceof RemoteAgentRemoteError && error.phase === 'start') {
            noteRelayResumeTargetFailure(options.assertRelayResumeCurrent, groupProviderId, current, error, backend.model ?? payload.options.model);
          }
          break;
        }
        if (!options.fresh) {
          await offerSwitchAfterStartFailure(run, current, error, backend.model ?? payload.options.model, backend.client.runId);
          break;
        }
        tried.add(current.memberKey);
        if (!relayDeps.noteStartFailure(groupProviderId, current, error, backend.model ?? payload.options.model)) break;
        deps.log?.warn('remote agent: provider group computer did not take the shared task; trying the next one', {
          runId: run.id,
          member: current.memberKey,
          error: String(error),
        });
        const next = await relayDeps.plan({
          kind: builtinKindOf(run.kind),
          model: payload.options.model,
          providerId: groupProviderId,
          exclude: tried,
          reserve: true,
          reshareKey,
        }).catch(() => null);
        if (next?.kind === 'local' && deps.isAgentAvailable(builtinKindOf(run.kind)) && !run.closing) {
          run.relayMeter?.select(false);
          if (next.load) run.groupLoad = next.load;
          run.groupFreshStart = { avoid: [...tried] };
          await startRun(run, payload);
          return;
        }
        if (next?.kind === 'member') {
          const { memberKey, agentDeviceId, providerId, sameAccount } = next;
          member = { memberKey, agentDeviceId, providerId, sameAccount };
          reserved = next.load;
        } else if (next?.kind === 'local') {
          next.load?.release();
        } else if (next?.kind === 'unavailable' && (next.full || next.usageLimit || next.cooling)) {
          lastError = groupUnavailableAfterStartup(next, lastError);
        }
      }
    }
    reserved?.release();
    if (run.closing) return;
    run.switchTrace?.record('startup', startupObserved ? 'failed' : 'unconfirmed');
    if (startupObserved) run.switchTrace?.record('terminal', 'failed');
    append(run, { t: 'start-failed', error: relayErrorInfoFrom(lastError ?? new Error('[REMOTE_AGENT_UNAVAILABLE] no computer can run this task right now')) });
    await finishRun(run, 'start-failed', 'navigation', false);
  }

  async function relayCall(run: Run, relay: RelayBackend, callId: string, method: RemoteAgentMethod, payload: RemoteAgentPayload): Promise<void> {
    let sendInvoked = false;
    let steerHandedOff = false;
    try {
      const raw = await resolvePayload(run.controller, payload);
      const args = takeGroupNewRound(run, callId, method, Array.isArray(raw) ? raw : []);
      let callArgs: unknown[] = args;
      if (method === 'setVendorOptions') callArgs = [sanitizeGuestVendorOptions(args[0])];
      if (method === 'setExtraDirs') {
        const library = confineGuestDirs([args[1]], run.virtualRoot)[0] ?? null;
        callArgs = [confineGuestDirs(args[0], run.virtualRoot), library];
      }
      if (method === 'setWritableDirs') callArgs = [confineGuestDirs(args[0], run.virtualRoot)];
      const access = deps.providerAccess;
      if (access && (method === 'send' || method === 'steer') && run.providerId
        && !access.isAllowed(run.providerId, run.controller, run.authorizedModel, run.sessionId)) {
        failProviderNotAllowed();
      }
      if (run.groupRouted && (method === 'send' || method === 'steer') && run.providerId
        && deps.groupRelay?.isMemberAllowed?.(run.providerId, relay.member.memberKey) === false) {
        fail('SUBSCRIPTION_ACCOUNT_UNAVAILABLE', 'the assigned provider group member is paused or no longer available');
      }
      if (method === 'setModel' || isModelSwitchProbe(method)) {
        const opts = args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] as Record<string, unknown> : {};
        if (access) {
          const resolved = await access.resolve(builtinKindOf(run.kind), typeof args[0] === 'string' ? args[0] : '',
            run.providerId ?? null, run.controller, run.sessionId, { groupRouting: true });
          if (!resolved) failProviderNotAllowed();
        }
        callArgs = [args[0], { ...opts, providerId: relay.member.providerId }, ...args.slice(2)];
      }
      if (run.trust === 'guest' && (method === 'send' || method === 'steer')) {
        const rawOpts = args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] as Record<string, unknown> : {};
        const rawCindy = rawOpts.cindy && typeof rawOpts.cindy === 'object' && !Array.isArray(rawOpts.cindy)
          ? rawOpts.cindy as Record<string, unknown>
          : {};
        const guestActor = deriveExecutionActor(
          adaptProviderShareToExecutionSubject({ isGuest: true, sessionId: run.sessionId }),
        );
        callArgs = [args[0], { ...rawOpts, cindy: { ...rawCindy, executionActor: guestActor } }, ...args.slice(2)];
      }
      if (method === 'send') sendInvoked = true;
      steerHandedOff = method === 'steer';
      const value = await relay.client.callWithId(callId, method, callArgs);
      if (method === 'send') run.terminalOwnership?.acceptSend(callId);
      if (method === 'setModel' && typeof args[0] === 'string') run.authorizedModel = args[0];
      if (method === 'commitRewindFiles' && run.kind === 'claude-code') run.rewindPending = true;
      append(run, { t: 'result', callId, ok: true, ...(value !== undefined ? { value: JSON.parse(JSON.stringify(value)) } : {}) });
    } catch (error) {
      const info = relayErrorInfoFrom(error);
      const dispatchRejected = (method === 'steer' && !steerHandedOff) || (error instanceof RemoteAgentRemoteError
        ? error.info.code === 'TURN_DISPATCH_REJECTED' : info.code === 'TURN_DISPATCH_REJECTED');
      if (dispatchRejected) info.code = 'TURN_DISPATCH_REJECTED';
      const unconfirmedAccountFailure = method === 'send' && sendInvoked && run.kind === 'claude-code'
        && info.code !== 'SUBSCRIPTION_ACCOUNT_LIMITED' && isKnownSubscriptionAccountError(info)
        && !(error instanceof RemoteAgentRemoteError && error.info.code === info.code);
      if (unconfirmedAccountFailure) info.code = 'AGENT_ERROR';
      const accountSendFailure = !unconfirmedAccountFailure && isAccountSendFailure(info);
      if (method === 'send' && run.lastSendCallId === callId && run.relay === relay) {
        const accountFailure = run.accountFailure !== undefined || accountSendFailure;
        const previous = dispatchRejected && !accountFailure && !run.closing ? run.terminalOwnership?.rejectSend(callId) : undefined;
        if (previous) {
          run.abortRequested = run.abortRequested === true || previous.aborted;
          run.activeTurn = !run.abortRequested && previous.active;
        } else if (!sendInvoked || dispatchRejected || accountFailure) {
          run.activeTurn = false;
        }
        if (run.accountFailure) await run.accountFailure.delivery;
        else if (accountSendFailure) {
          await deliverAccountFailure(run, relay.member, info, relay.model ?? run.authorizedModel ?? '');
        }
      }
      append(run, { t: 'result', callId, ok: false, error: info });
    } finally {
      run.calls.set(callId, 'done');
      if (run.calls.size > MAX_REMEMBERED_CALLS) {
        for (const [id, status] of run.calls) {
          if (run.calls.size <= MAX_REMEMBERED_CALLS) break;
          if (status === 'done') run.calls.delete(id);
        }
      }
    }
  }

  const runFinishes = new WeakMap<Run, Promise<void>>();
  function finishRun(
    run: Run,
    reason: string,
    teardown: RemoteAgentTeardownReason,
    closeHandle = true,
    skipClosedEvent = false,
    mode: 'close' | 'detach' = 'close',
  ): Promise<void> {
    const pending = runFinishes.get(run);
    if (pending) return pending;
    run.switchTrace?.record('terminal', run.relay || reason === 'start-failed' ? 'unconfirmed' : 'closed');
    run.closing = true;
    reportingHandshakes.delete(key(run.controller, run.id));
    clearCompanyTurn(run);
    run.startupAbort?.abort(new Error('[REMOTE_AGENT_EXPIRED] the task has ended'));
    const finishing = Promise.resolve().then(() => finishRunOnce(run, reason, teardown, closeHandle, skipClosedEvent, mode));
    runFinishes.set(run, finishing);
    return finishing;
  }

  function rememberUnconfirmedNativeStop(run: Run, handle: AgentSessionHandle): void {
    const { id, controller, hostSessionId, kind, resumeSessionId, archiveMarker, sessionId } = run;
    unconfirmedNativeStops.set(key(controller, id), {
      id, controller, hostSessionId, kind, resumeSessionId, archiveMarker, sessionId, nativeId: handle.id, handle,
    });
  }

  async function retryUnconfirmedNativeStop(
    stopKey: string,
    stop: NonNullable<ReturnType<typeof unconfirmedNativeStops.get>>,
  ): Promise<boolean> {
    const retry = stop.retry ??= Promise.resolve().then(() => stop.handle.close({ reason: 'navigation' })).then(
      () => {
        unconfirmedNativeStops.delete(stopKey);
        void settleArchiveMarker(stop, 'closed');
        return true;
      },
      () => false,
    ).finally(() => { stop.retry = undefined; });
    const timeout = new AbortController();
    try {
      return await Promise.race([retry, delay(2_000, false, { ref: false, signal: timeout.signal })]);
    } finally {
      timeout.abort();
    }
  }

  async function closeStartupHandle(run: Run, handle: AgentSessionHandle): Promise<void> {
    try {
      await handle.close({ reason: 'navigation' });
      await settleArchiveMarker(run, 'closed');
    } catch (error) {
      rememberUnconfirmedNativeStop(run, handle);
      deps.log?.warn('remote agent startup handle close failed', { runId: run.id, error: String(error) });
    }
  }

  async function clearArchiveMarker(marker: string): Promise<void> {
    await fsp.rmdir(marker);
    await fsp.rmdir(path.dirname(marker)).catch(() => undefined);
  }

  async function settleArchiveMarker(
    run: Pick<Run, 'id' | 'controller' | 'archiveMarker' | 'sessionId'>,
    outcome: 'closed' | 'startup-ended',
  ): Promise<void> {
    if (!run.archiveMarker) return;
    try {
      await clearArchiveMarker(run.archiveMarker);
    } catch (error) {
      deps.log?.warn('remote agent stop marker cleanup failed', { runId: run.id, error: String(error) });
      return;
    }
    const generation = run.sessionId && workerArchiveRuns.get(key(run.controller, run.sessionId));
    if (generation && generation.marker === run.archiveMarker) generation.outcome = outcome;
  }

  async function finishRunOnce(
    run: Run,
    reason: string,
    teardown: RemoteAgentTeardownReason,
    closeHandle: boolean,
    skipClosedEvent: boolean,
    mode: 'close' | 'detach',
  ): Promise<void> {
    if (run.stateTimer) clearInterval(run.stateTimer);
    run.unsubscribeCapabilities?.();
    run.unsubscribeCapabilities = undefined;
    for (const pending of run.pending.values()) pending.reject(new Error('[REMOTE_AGENT_EXPIRED] task has ended'));
    run.pending.clear();
    let stopped = false;
    if (closeHandle && run.handle) {
      try {
        if (mode === 'detach' && run.handle.detach) await run.handle.detach({ reason: teardown });
        else {
          await run.handle.close({ reason: teardown });
          stopped = true;
        }
      } catch (error) {
        rememberUnconfirmedNativeStop(run, run.handle);
        deps.log?.warn('remote agent close failed', { runId: run.id, error: String(error) });
      }
    }
    await completeStandbyTurn(run, stopped).catch(error => {
      deps.log?.warn('standby completion deferred after close', { runId: run.id, error: String(error) });
    });
    const relay = run.relay;
    if (relay) {
      if (closeHandle && !relay.client.isClosed) {
        await relay.client.close(mode, teardown).catch((error) => {
          deps.log?.warn('remote agent relay close failed', { runId: run.id, error: String(error) });
        });
      } else {
        relay.client.abandon(reason);
      }
      relay.load.release();
    }
    run.groupLoad?.release();
    run.guestRoute?.release();
    run.guestRoute = undefined;
    run.ownerRoute?.release();
    run.ownerRoute = undefined;
    run.releaseAttachmentPreservation?.();
    run.releaseAttachmentPreservation = undefined;
    if (!run.startupAbort || run.handle) await run.tunnel?.close().catch(() => undefined);
    for (const batch of run.execStartupBatches?.values() ?? []) batch.finish();
    run.execStartupBatches?.clear();
    run.execBatchWindowDepth = 0;
    run.execStartupHandoffPending = false;
    run.postStartupMcpReplayUntil = undefined;
    await imagePreparation.get(run);
    if (!skipClosedEvent) run.log.append({ t: 'closed', reason, ...(run.idleReclaimed ? { idleReclaimed: true } : {}) });
    run.log.end();
    run.closedAt = now();
    if (stopped) await settleArchiveMarker(run, 'closed');
    deps.log?.info('remote agent run finished', { runId: run.id, reason, ...(run.idleReclaimed ? { idleReclaimed: true } : {}) });
  }

  function finishForHostStop(run: Run, teardown: RemoteAgentTeardownReason): Promise<void> {
    if (teardown === 'app-quit' && !run.closing && !busyForReclaim(run)) run.idleReclaimed = true;
    const reason = teardown === 'app-quit'
      ? run.idleReclaimed ? 'ended' : 'provider-restarting'
      : 'controller-disconnected';
    return finishRun(run, reason, teardown);
  }

  function disposeRun(run: Run): Promise<void> {
    const pending = runDisposals.get(run);
    if (pending) return pending;
    const work = (runStarts.get(run) ?? Promise.resolve()).then(() => disposeRunFiles(run));
    runDisposals.set(run, work);
    void work.then(() => runDisposals.delete(run), () => runDisposals.delete(run));
    return work;
  }

  async function disposeRunFiles(run: Run): Promise<void> {
    runs.delete(key(run.controller, run.id));
    await fsp.rm(run.attachmentsDir, { recursive: true, force: true }).catch(() => undefined);
    await cleanupShadow(run);
    stopSweepIfIdle();
  }

  async function cleanupShadow(run: Run): Promise<void> {
    const hostSessionId = run.hostSessionId;
    if (!hostSessionId) return;
    const workspaceDir = run.workspaceDir ?? shadowSessionRoot(run.controller, hostSessionId);
    await withShadowLock(hostSessionId, async () => {
      for (const other of runs.values()) {
        if (other !== run && other.controller === run.controller && other.hostSessionId === hostSessionId) return;
      }
      await fsp.rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    });
  }

  function requireRun(controller: string, runId: string): Run {
    const run = runs.get(key(controller, runId));
    if (!run) fail('REMOTE_AGENT_NOT_FOUND', 'task is not running on this computer');
    if (!delegatedRunAllowed(run)) fail('REMOTE_AGENT_UNAVAILABLE', 'this shared task is no longer authorized');
    return run;
  }

  function currentPluginEngineModel(run: Run, handle = run.handle): string | undefined {
    const live = typeof handle?.model === 'string' && handle.model.trim() ? handle.model : undefined;
    return live ?? run.authorizedModel;
  }

  function delegatedRunAllowed(run: Run): boolean {
    if (run.trust !== 'guest') return true;
    if (run.guestExecution && !run.guestExecution.current()) return false;
    if (!deps.isControllerAuthorized(run.controller)) return false;
    if (run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND) {
      return !run.relayKey
        && deps.pluginEngines?.canUse?.(run.controller) === true
        && (!deps.directGuestExecution || (
          run.sessionId !== undefined
          && !deps.directGuestExecution.sessionDelegated(run.controller, run.sessionId)
          && deps.directGuestExecution.sessionAllowed(run.controller, run.sessionId)
        ))
        && !!run.providerId
        && deps.pluginEngines.isOffered(run.providerId, run.controller, currentPluginEngineModel(run));
    }
    return !!run.relayKey || !deps.directGuestExecution
      || (run.sessionId !== undefined && deps.directGuestExecution.sessionAllowed(run.controller, run.sessionId, builtinKindOf(run.kind)));
  }

  async function call(run: Run, callId: string, method: RemoteAgentMethod, payload: RemoteAgentPayload): Promise<void> {
    if (method !== 'setModel') return callOnHandle(run, callId, method, payload);
    const change = (run.modelChange ?? Promise.resolve()).then(() => callOnHandle(run, callId, method, payload));
    const pending = change.catch(() => undefined);
    run.modelChange = pending;
    try {
      await change;
    } finally {
      if (run.modelChange === pending) run.modelChange = undefined;
    }
  }

  async function completeStandbyTurn(run: Run, stopped = false): Promise<void> {
    const turn = run.standbyTurn;
    if (!turn) return;
    if (stopped) turn.stopped = true;
    if (!turn.stopped && (turn.pending || (run.handle && activityBusy(handleActivity(run.handle))))) return;
    if (!turn.completing) {
      turn.completing = turn.complete().then(() => {
        if (run.standbyTurn === turn) run.standbyTurn = undefined;
        pendingStandbyCompletions.delete(run);
        stopSweepIfIdle();
      }).catch(error => {
        if (!disposed && deps.isOwnerCurrent(run.owner)) {
          pendingStandbyCompletions.add(run);
          ensureSweep();
        }
        throw error;
      }).finally(() => { turn.completing = undefined; });
    }
    await turn.completing;
  }

  async function callOnHandle(run: Run, callId: string, method: RemoteAgentMethod, payload: RemoteAgentPayload): Promise<void> {
    if (run.relay?.started) return relayCall(run, run.relay, callId, method, payload);
    const handle = run.handle;
    let rollbackProvider: (() => void) | undefined;
    let admission: Run['standbyAdmission'];
    let standbyTurn: Run['standbyTurn'];
    let sendInvoked = false;
    let steerHandedOff = false;
    let previousCompanyTurn: Run['companyTurn'];
    let dispatchedCompanyTurn: Run['companyTurn'];
    let runtimeSelectionMutated = false;
    let reserveReplacementOffered = false;
    let heldByFailedReserveCheck = false;
    try {
      if (run.closing) fail('REMOTE_AGENT_EXPIRED', 'task has ended');
      if (!delegatedRunAllowed(run)) fail('REMOTE_AGENT_UNAVAILABLE', 'this shared task is no longer authorized');
      if (!handle) fail('REMOTE_AGENT_UNAVAILABLE', 'agent has not started');
      if (method === 'send' && run.trust === 'guest' && run.sessionId
        && deps.directGuestExecution?.beginDelegatedTurn && deps.directGuestExecution.sessionDelegated(run.controller, run.sessionId)) {
        if (run.standbyAdmission) throw new TurnDispatchRejectedError(SHARED_TURN_STILL_ADMITTING);
        run.standbyAdmission = admission = { cancelled: false };
      }
      const raw = await resolvePayload(run.controller, payload);
      const rawArgs = Array.isArray(raw) ? raw : [];
      const args = method === 'send' ? rawArgs : takeGroupNewRound(run, callId, method, rawArgs);
      const target = (handle as unknown as Record<string, unknown>)[method];
      if (typeof target !== 'function') {
        fail(method === 'compactSession' ? 'UNSUPPORTED_CAPABILITY' : 'REMOTE_AGENT_UNSUPPORTED',
          `${method} is not supported by this agent`);
      }
      let callArgs: unknown[] = args;
      if (run.trust === 'guest') {
        if (method === 'setVendorOptions') callArgs = [sanitizeGuestVendorOptions(args[0])];
        if (method === 'setExtraDirs') {
          const library = confineGuestDirs([args[1]], run.virtualRoot)[0] ?? null;
          callArgs = [confineGuestDirs(args[0], run.virtualRoot), library];
        }
        if (method === 'setWritableDirs') callArgs = [confineGuestDirs(args[0], run.virtualRoot)];
      }
      if (run.virtualRoot && (method === 'setExtraDirs' || method === 'setWritableDirs')) {
        const dirs = Array.isArray(callArgs[0]) ? callArgs[0] : [];
        await Promise.all(dirs.filter((dir): dir is string => typeof dir === 'string').map(async (dir) => {
          const relative = path.relative(run.virtualRoot!, dir);
          if (!relative.startsWith('..') && !path.isAbsolute(relative)) await fsp.mkdir(dir, { recursive: true });
        }));
      }
      let targetProviderId: string | undefined;
      let runtimeAxes: ReturnType<typeof readRemoteRuntimeAxes>;
      const pluginEngineRun = run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND;
      if (pluginEngineRun && (method === 'send' || method === 'steer' || method === 'setModel' || method === 'compactSession')) {
        const opts = method === 'setModel' ? args[1] : undefined;
        const requested = opts && typeof opts === 'object' && !Array.isArray(opts) && 'providerId' in opts
          ? (opts as { providerId?: unknown }).providerId : run.providerId;
        const targetModel = method === 'setModel'
          ? (typeof args[0] === 'string' ? args[0] : '')
          : currentPluginEngineModel(run);
        if (!run.providerId || requested !== run.providerId
          || !deps.pluginEngines?.isOffered(run.providerId, run.controller, targetModel)) failProviderNotAllowed();
        deps.pluginEngines?.assertBudget?.(run.providerId, run.controller);
      }
      if (pluginEngineRun && run.trust === 'guest' && method === 'setFastMode' && args[0] !== false) {
        fail('UNSUPPORTED_CAPABILITY', `${ACP_SPEED_UNAVAILABLE_CODE} Shared plugin engines run at Standard speed.`);
      }
      const access = pluginEngineRun ? undefined : deps.providerAccess;
      if (access && (method === 'send' || method === 'steer') && run.providerId
        && !access.isAllowed(run.providerId, run.controller, run.authorizedModel, run.sessionId)) {
        failProviderNotAllowed();
      }
      const enforceHostedReserve = async (allowReplacement: boolean): Promise<void> => {
        if (!run.providerId || !run.hostSessionId) return;
        const wasAborted = run.abortRequested === true;
        const assertCallStillActive = () => {
          if (admission?.cancelled) throw new TurnDispatchRejectedError(SHARED_TURN_STOPPED_BEFORE_DISPATCH);
          if (run.closing || run.handle !== handle || !deps.isOwnerCurrent(run.owner)) {
            fail('REMOTE_AGENT_EXPIRED', 'task has ended');
          }
          if (!deps.isControllerAuthorized(run.controller) || !delegatedRunAllowed(run)) {
            fail('REMOTE_AGENT_UNAVAILABLE', 'this shared task is no longer authorized');
          }
          const aborted = method === 'compactSession' ? (!wasAborted && run.abortRequested) : run.abortRequested;
          if (aborted || (method === 'send' && run.lastSendCallId !== callId)) {
            throw new TurnDispatchRejectedError(SHARED_TURN_STOPPED_BEFORE_DISPATCH);
          }
        };
        const refuseForReserve = (reason: 'belowReserve' | 'quotaUnreadable'): never => {
          const message = formatUnavailableModelGroup('', [reason]);
          if (method === 'steer') throw new TurnDispatchRejectedError(`[MODEL_SELECTION_UNAVAILABLE] ${message}`);
          return fail('MODEL_SELECTION_UNAVAILABLE', message);
        };
        const currentReserveModel = () => pluginEngineRun
          ? (currentPluginEngineModel(run, handle) ?? run.authorizedModel ?? '')
          : (run.authorizedModel ?? '');
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const providerId: string | undefined = run.providerId;
          const hostSessionId: string | undefined = run.hostSessionId;
          if (!providerId || !hostSessionId) return;
          const reserveModel = currentReserveModel();
          let checkFailure: { code: string } | undefined;
          const reserveStatus = await deps.checkHostedReserve({
            controller: run.controller,
            trust: run.trust,
            kind: run.kind,
            providerId,
            hostSessionId,
            model: reserveModel,
            nativeSessionId: run.resumeSessionId ?? handle.id,
            controllerReservePercent: run.controllerReservePercent,
          }).catch((error: unknown) => {
            checkFailure = { code: remoteAgentErrorInfo(error).code };
            return 'check-failed' as const;
          });
          assertCallStillActive();
          if (checkFailure && !run.reserveCheckFailing) {
            deps.log?.warn('remote agent reserve check failed; holding the message', { runId: run.id, code: checkFailure.code });
          }
          run.reserveCheckFailing = checkFailure !== undefined;
          if (run.providerId !== providerId || run.hostSessionId !== hostSessionId || currentReserveModel() !== reserveModel) {
            continue;
          }
          if (reserveStatus === 'ok') return;
          if (allowReplacement && reserveStatus !== 'check-failed' && run.lastSendCallId === callId
            && (run.relay || run.acceptsGroupSwitch || run.groupLoad || run.localAccountSwitchOnly)) {
            const replacementFailure: RelayRunFailure = {
              message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Account reached quota reserve',
            };
            const replacementToken = await groupSwitchOfferFor(
              run, localGroupMember(providerId), replacementFailure, reserveModel, 'run',
            ).catch(() => null);
            assertCallStillActive();
            if (replacementToken && !run.closing) {
              reserveReplacementOffered = true;
              append(run, { t: 'state', state: { [GROUP_SWITCH_STATE_KEY]: replacementToken } });
              append(run, {
                t: 'event',
                event: { type: 'error', source: run.kind, data: { ...replacementFailure, isTerminal: true } },
              });
              emitState(run);
              fail('SUBSCRIPTION_ACCOUNT_UNAVAILABLE', 'Account reached quota reserve');
            }
          }
          heldByFailedReserveCheck = reserveStatus === 'check-failed';
          refuseForReserve(reserveStatus === 'below-reserve' ? 'belowReserve' : 'quotaUnreadable');
        }
        refuseForReserve('belowReserve');
      };
      const modelProbe = isModelSwitchProbe(method);
      const targetOptions = args[1] && typeof args[1] === 'object' && !Array.isArray(args[1])
        ? args[1] as Record<string, unknown> : undefined;
      if (access && (method === 'setModel' || modelProbe)) {
        const explicitProvider = targetOptions !== undefined && 'providerId' in targetOptions;
        const requested = explicitProvider ? targetOptions.providerId : run.providerId;
        const model = typeof args[0] === 'string' ? args[0] : '';
        runtimeAxes = run.trust === 'owner' && method !== 'previewModelSwitch'
          ? readRemoteRuntimeAxes(targetOptions?.remoteRuntimeAxes)
          : undefined;
        if (method === 'setModel' || runtimeAxes || explicitProvider || run.trust === 'guest') {
          const resolved = await access.resolve(
            builtinKindOf(run.kind), model, typeof requested === 'string' ? requested : null,
            run.controller, run.sessionId, runtimeAxes ? { runtimeAxes } : undefined,
          );
          if (!resolved) failProviderNotAllowed();
          if (explicitProvider || run.trust === 'guest') targetProviderId = resolved;
        }
      }
      const nextProviderId = method === 'setModel' ? targetProviderId : undefined;
      const currentWindow = run.contextWindowBudget;
      const currentCompaction = run.compactionPolicy ?? null;
      let nextWindow: Run['contextWindowBudget'];
      let nextCompaction: ModelCompactionPolicy | null | undefined;
      if ((method === 'setModel' || modelProbe) && typeof args[0] === 'string') {
        let budgetOptions: { contextWindowBudget?: number | null; compactionPolicy?: ModelCompactionPolicy | null } | undefined;
        if (currentWindow) {
          const supplied = targetOptions?.contextWindowBudget;
          const requested = supplied === null ? null : normalizeContextWindowBudget(supplied) ?? currentWindow.requested;
          const provider = targetProviderId ?? (typeof targetOptions?.providerId === 'string'
            ? targetOptions.providerId : boundProvider(run));
          const applied = settleRunWindow(run, args[0], provider, requested);
          nextWindow = { requested, applied };
          if (requested !== null || currentWindow.applied !== null || supplied !== undefined) {
            budgetOptions = { contextWindowBudget: applied };
          }
        }
        if (targetOptions && Object.hasOwn(targetOptions, 'compactionPolicy')) {
          const suppliedPolicy = (targetOptions as { compactionPolicy?: unknown }).compactionPolicy;
          nextCompaction = suppliedPolicy === null ? null : (normalizeWireCompactionPolicy(suppliedPolicy) ?? currentCompaction);
          budgetOptions = { ...budgetOptions, compactionPolicy: nextCompaction };
        }
        if (targetProviderId || budgetOptions) {
          callArgs = [args[0], { ...targetOptions, ...budgetOptions,
            ...(targetProviderId ? { providerId: targetProviderId } : {}),
          }, ...args.slice(2)];
        }
      }
      const compactionChanged = nextCompaction !== undefined
        && JSON.stringify(nextCompaction) !== JSON.stringify(currentCompaction);
      const windowRequiresRebuild = (nextWindow !== undefined && nextWindow.applied !== currentWindow?.applied)
        || compactionChanged;
      let isAsyncQuestionAnswer = false;
      if (method === 'send' || method === 'steer') {
        const message = await decodeUserMessage(args[0], (data, ext) => writeAttachment(run, data, ext));
        const opts = await decodeSendOptions(args[1], {
          onTranscriptUserEntry: async (entryId) => {
            await reverse(run, { type: 'callback', name: 'onTranscriptUserEntry', args: [callId, entryId] }).catch(() => undefined);
          },
          onInteractionStateChange: (state) => {
            void reverse(run, { type: 'callback', name: 'onInteractionStateChange', args: [callId, state] }).catch(() => undefined);
          },
          writeAttachment: (data, ext) => writeAttachment(run, data, ext),
        });
        isAsyncQuestionAnswer = opts[ASYNC_QUESTION_ANSWER] === true;
        const effectiveOpts = run.trust === 'guest'
          ? {
              ...opts,
              executionActor: deriveExecutionActor(
                adaptProviderShareToExecutionSubject({ isGuest: true, sessionId: run.sessionId }),
              ),
            }
          : opts;
        callArgs = [message, effectiveOpts];
      }
      if (run.closing) fail('REMOTE_AGENT_EXPIRED', 'task has ended');
      if (!delegatedRunAllowed(run)) fail('REMOTE_AGENT_UNAVAILABLE', 'this shared task is no longer authorized');
      if (runtimeAxes && (!deps.isOwnerCurrent(run.owner) || !deps.isControllerAuthorized(run.controller))) {
        fail('REMOTE_AGENT_UNAVAILABLE', 'remote control is not allowed');
      }
      if (method === 'setModel' && windowRequiresRebuild && (run.kind === 'claude-code' || run.kind === 'codex')) {
        fail(run.kind === 'claude-code' ? 'CLAUDE_MODEL_SWITCH_REQUIRES_REBUILD' : 'CODEX_MODEL_SWITCH_REQUIRES_REBUILD',
          'The target context window requires restarting the remote session.');
      }
      if (method === 'setModel' && runtimeAxes &&
          ((runtimeAxes.effort !== null && !handle.setEffort) || (runtimeAxes.fastMode && !handle.setFastMode))) {
        failProviderNotAllowed();
      }
      if ((method === 'send' || method === 'steer') && run.runtimeSelectionPending) {
        throw new TurnDispatchRejectedError('The execution computer has not confirmed this task’s runtime settings.');
      }
      const pluginModelChanging = pluginEngineRun && method === 'setModel' && args[0] !== currentPluginEngineModel(run);
      if (pluginModelChanging || (nextProviderId && nextProviderId !== run.providerId)) {
        run.reportingRouteGeneration = (run.reportingRouteGeneration ?? 0) + 1;
        reportingHandshakes.delete(key(run.controller, run.id));
      }
      if (nextProviderId && run.ownerRoute && run.providerId) {
        const binding = run.ownerRoute;
        const previousProviderId = run.providerId;
        binding.setProvider(nextProviderId);
        rollbackProvider = () => binding.setProvider(previousProviderId);
      }
      let value: unknown;
      if (admission && run.sessionId) {
        await completeStandbyTurn(run);
        if (admission.cancelled) throw new TurnDispatchRejectedError(SHARED_TURN_STOPPED_BEFORE_DISPATCH);
        if (run.standbyTurn) throw new TurnDispatchRejectedError(SHARED_TURN_STILL_RUNNING);
        await deps.directGuestExecution?.beginDelegatedTurn?.(run.controller, run.sessionId, `${run.id}:${callId}`, (complete, countsLocally) => {
          run.standbyTurn = standbyTurn = { complete, pending: true, countsLocally };
        });
        if (admission.cancelled) throw new TurnDispatchRejectedError(SHARED_TURN_STOPPED_BEFORE_DISPATCH);
        if (run.closing) fail('REMOTE_AGENT_EXPIRED', 'task has ended');
        if (!delegatedRunAllowed(run)) fail('REMOTE_AGENT_UNAVAILABLE', 'this shared task is no longer authorized');
      }
      let execBatchWindowOpened = false;
      let startupHandoffReused = false;
      let sendSucceeded = false;
      try {
        if (method === 'steer' || method === 'compactSession') {
          await enforceHostedReserve(false);
        }
        if (run.groupRouted && method === 'steer' && run.providerId
          && deps.groupRelay?.isMemberAllowed?.(run.providerId, PROVIDER_GROUP_LOCAL_MEMBER_KEY) === false) {
          fail('SUBSCRIPTION_ACCOUNT_UNAVAILABLE', 'the assigned provider group member is paused or no longer available');
        }
        if (method === 'send') {
          try {
            handle.validateSendOptions?.(callArgs[1] as SendOptions);
          } catch (error) {
            if (error instanceof TurnDispatchRejectedError) throw error;
            throw new TurnDispatchRejectedError(error instanceof Error ? error.message : String(error), { cause: error });
          }
          previousCompanyTurn = run.companyTurn;
          takeGroupNewRound(run, callId, method, rawArgs);
          await enforceHostedReserve(true);
          if (run.groupRouted && run.providerId
            && deps.groupRelay?.isMemberAllowed?.(run.providerId, PROVIDER_GROUP_LOCAL_MEMBER_KEY) === false) {
            fail('SUBSCRIPTION_ACCOUNT_UNAVAILABLE', 'the assigned provider group member is paused or no longer available');
          }
          clearCompanyTurn(run);
          confirmCompanyTurn(run);
          dispatchedCompanyTurn = run.companyTurn;
          sendInvoked = true;
          execBatchWindowOpened = true;
          const prevDepth = run.execBatchWindowDepth ?? 0;
          run.execBatchWindowDepth = prevDepth + 1;
          if (prevDepth === 0) {
            startupHandoffReused = run.execStartupHandoffPending === true;
            run.execStartupHandoffPending = false;
            if (!startupHandoffReused) run.postStartupMcpReplayUntil = undefined;
            for (const batch of run.execStartupBatches?.values() ?? []) batch.beginWindow?.({ reuseHandoff: startupHandoffReused });
          }
        }
        const runtimeDeviceId = runtimeAxes ? deps.runtimeSelectionDeviceId?.() : undefined;
        runtimeSelectionMutated = method === 'setModel' && runtimeAxes !== undefined;
        if (runtimeSelectionMutated) run.runtimeSelectionPending = true;
        if (method === 'setModel' && runtimeAxes) {
          if (!nextProviderId) failProviderNotAllowed();
          const model = String(args[0]);
          let applied;
          if (run.kind === 'claude-code' || run.kind === 'codex') {
            applied = await applyNativeRuntimeSelection(handle, model, nextProviderId, runtimeAxes);
          } else {
            await (target as (...a: unknown[]) => unknown).apply(handle, callArgs);
            if (runtimeAxes.effort !== null) await handle.setEffort?.(runtimeAxes.effort);
            await handle.setFastMode?.(runtimeAxes.fastMode);
            applied = snapshotAppliedSelection(handle);
          }
          value = await confirmRuntimeSelection(run, handle, applied, model, nextProviderId, runtimeAxes, runtimeDeviceId);
        } else if (method === 'compactSession' && run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND) {
          const assertCurrent = () => {
            if (run.closing || run.handle !== handle || !deps.isOwnerCurrent(run.owner)) {
              fail('REMOTE_AGENT_EXPIRED', 'task has ended');
            }
            if (!deps.isControllerAuthorized(run.controller) || !delegatedRunAllowed(run)) fail('REMOTE_AGENT_UNAVAILABLE', 'this shared task is no longer authorized');
          };
          const beforeDispatch = Object.assign(async () => assertCurrent(), { assertCurrent });
          assertCurrent();
          const savedReading = callArgs[1];
          value = await handle.compactSession!(callArgs[0] as string | undefined, beforeDispatch,
            savedReading && typeof savedReading === 'object' && !Array.isArray(savedReading)
              ? savedReading as ManualCompactReading : undefined);
        } else if (method === 'requiresModelSwitchRebuild' && windowRequiresRebuild) {
          value = true;
        } else {
          steerHandedOff = method === 'steer';
          value = await (target as (...a: unknown[]) => unknown).apply(handle, callArgs);
        }
        if (method === 'send') {
          sendSucceeded = true;
          run.terminalOwnership?.acceptSend(callId);
        }
        if (isAsyncQuestionAnswer && run.asyncQuestionsPending) {
          run.asyncQuestionsPending = Math.max(0, run.asyncQuestionsPending - 1);
        }
      } catch (error) {
        rollbackProvider?.();
        throw error;
      } finally {
        if (execBatchWindowOpened) {
          run.execBatchWindowDepth = Math.max(0, (run.execBatchWindowDepth ?? 1) - 1);
          if (run.execBatchWindowDepth === 0) {
            if (startupHandoffReused && sendSucceeded && run.kind === 'codex' && !run.closing && !run.turn1OutputSeen) {
              for (const batch of run.execStartupBatches?.values() ?? []) {
                if (batch.armHandoff) batch.armHandoff(EXEC_STARTUP_CACHE_HANDOFF_MS);
                else batch.finish();
              }
            } else {
              run.postStartupMcpReplayUntil = undefined;
              for (const batch of run.execStartupBatches?.values() ?? []) batch.finish();
            }
          }
        }
      }
      if (nextProviderId && !run.closing && nextProviderId !== run.providerId) {
        if (run.companyTurn) run.companyTurn.invalidated = true;
        run.turnUsage = undefined;
        run.providerId = nextProviderId;
      }
      if (method === 'setModel' && typeof args[0] === 'string' && !run.closing) {
        if (nextWindow) run.contextWindowBudget = nextWindow;
        if (nextCompaction !== undefined) run.compactionPolicy = nextCompaction;
        const effectiveModel = pluginEngineRun ? (currentPluginEngineModel(run, handle) ?? args[0]) : args[0];
        if (pluginEngineRun && (!run.providerId
          || !deps.pluginEngines?.isOffered(run.providerId, run.controller, effectiveModel))) {
          failProviderNotAllowed();
        }
        if (pluginModelChanging && run.companyTurn) {
          run.companyTurn.invalidated = true;
          run.turnUsage = undefined;
        }
        run.authorizedModel = effectiveModel;
      }
      if (method === 'commitRewindFiles') {
        if (run.kind === 'claude-code') run.rewindPending = true;
        run.asyncQuestionsPending = 0;
      }
      append(run, { t: 'result', callId, ok: true, ...(value !== undefined ? { value: JSON.parse(JSON.stringify(value)) } : {}) });
      if (runtimeSelectionMutated) run.runtimeSelectionPending = false;
    } catch (error) {
      const rawInfo = remoteAgentErrorInfo(error);
      const info = run.trust === 'guest' ? redactGuestReserveError(rawInfo) : rawInfo;
      if (error instanceof TurnDispatchRejectedError) {
        info.code = error.code;
        if ((method === 'send' || method === 'steer') && error.diagnostic === 'acp-image-prompt-too-large') {
          info.dispatchDiagnostic = error.diagnostic;
        }
      }
      if (method === 'steer' && !steerHandedOff) info.code = 'TURN_DISPATCH_REJECTED';
      if (method === 'send' && run.lastSendCallId === callId) {
        const pluginSendFailure = run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND && run.localAccountSwitchOnly
          ? pluginAccountSendFailureOf(error, info) : null;
        const assignedQuota = run.kind === 'claude-code' && run.localAccountSwitchOnly && info.code === 'SUBSCRIPTION_ACCOUNT_LIMITED';
        const sendFailure = heldByFailedReserveCheck ? null
          : assignedQuota || isAccountSendFailure(info) ? info : pluginSendFailure;
        const accountFailure = run.accountFailure !== undefined || sendFailure !== null;
        const previous = info.code === 'TURN_DISPATCH_REJECTED' && !accountFailure && !run.closing
          ? run.terminalOwnership?.rejectSend(callId) : undefined;
        if (previous) {
          run.abortRequested = run.abortRequested === true || previous.aborted;
          run.activeTurn = !run.abortRequested && previous.active;
        } else if (!sendInvoked || info.code === 'TURN_DISPATCH_REJECTED' || accountFailure) {
          run.activeTurn = false;
        }
        if (run.companyTurn === dispatchedCompanyTurn && (!sendInvoked || info.code === 'TURN_DISPATCH_REJECTED' || accountFailure)) {
          clearCompanyTurn(run);
          if (previousCompanyTurn && !previousCompanyTurn.invalidated && !run.closing && !run.abortRequested &&
              !accountFailure && run.handle === previousCompanyTurn.handle &&
              run.providerId === previousCompanyTurn.providerId && companyProvider(run) === previousCompanyTurn.providerId) {
            run.companyTurn = previousCompanyTurn;
            bindCompanyUsage(run);
          }
        }
        if (run.accountFailure) await run.accountFailure.delivery;
        else if (sendFailure && !reserveReplacementOffered) {
          await deliverAccountFailure(run, localGroupMember(run.providerId ?? ''), sendFailure, handle?.model ?? run.authorizedModel ?? '',
            assignedQuota ? () => {} : undefined);
        }
      }
      append(run, { t: 'result', callId, ok: false, error: info });
      if (runtimeSelectionMutated) await finishRun(run, 'runtime-selection-rejected', 'navigation');
    } finally {
      if (standbyTurn) {
        standbyTurn.pending = false;
        await completeStandbyTurn(run).catch(error => {
          deps.log?.warn('standby completion deferred', { runId: run.id, error: String(error) });
        });
      }
      if (admission) run.standbyAdmission = undefined;
      run.calls.set(callId, 'done');
      if (run.calls.size > MAX_REMEMBERED_CALLS) {
        for (const [id, status] of run.calls) {
          if (run.calls.size <= MAX_REMEMBERED_CALLS) break;
          if (status === 'done') run.calls.delete(id);
        }
      }
      emitState(run);
    }
  }

  let pollRotation = 0;

  async function poll(
    controller: string,
    wanted: Extract<RemoteAgentRequest, { op: 'poll' }>['runs'],
    waitMs: number,
    signal?: AbortSignal,
    maxBytes: number = REMOTE_AGENT_POLL_MAX_BYTES,
  ): Promise<RemoteAgentPollResult> {
    const touch = (updateHold: boolean) => {
      const t = now();
      for (const { runId, hold, walkApproval } of wanted) {
        const run = runs.get(key(controller, runId));
        if (!run || !delegatedRunAllowed(run)) continue;
        run.lastReadAt = t;
        if (!updateHold) continue;
        if (run.relay) run.relayWalkApproval = walkApproval ? { approval: walkApproval, receivedAt: t } : undefined;
        else if (walkApproval) run.tunnel?.walkApproval?.(walkApproval);
        if (hold) run.activeAt = run.heldAt = t;
        else run.heldAt = undefined;
      }
    };
    const live = () => wanted.flatMap(({ runId, cursor }) => {
      const run = runs.get(key(controller, runId));
      return run && delegatedRunAllowed(run) && run.log.isValidCursor(cursor) ? [{ run, cursor }] : [];
    });
    const phase = <T>(read: () => T): T => deps.withPollAuthorizationSnapshot
      ? deps.withPollAuthorizationSnapshot(read) : read();
    const initial = phase(() => { touch(true); return live(); });
    const anyReady = initial.length < wanted.length || initial.some(({ run, cursor }) => run.log.isReady(cursor));
    if (!anyReady && waitMs > 0) await waitForAny(initial.map(({ run }) => run.log), waitMs, signal);
    return phase(() => {
      touch(false);
      const out: RemoteAgentPollResult = { runs: [] };
      let budget = Math.min(REMOTE_AGENT_POLL_MAX_BYTES, maxBytes);
      const start = wanted.length ? pollRotation++ % wanted.length : 0;
      for (let index = 0; index < wanted.length; index += 1) {
        const { runId, cursor } = wanted[(start + index) % wanted.length];
        const run = runs.get(key(controller, runId));
        if (run && !delegatedRunAllowed(run)) {
          void finishRun(run, 'access-revoked', 'navigation');
          const data = Buffer.from(JSON.stringify({ t: 'closed', reason: 'access-revoked' }) + '\n');
          out.runs.push({ runId, cursor: cursor + data.length, data: data.toString('base64'), done: true });
          continue;
        }
        if (!run || !run.log.isValidCursor(cursor)) {
          out.runs.push({ runId, cursor, missing: true });
          continue;
        }
        const result = run.log.readNow(cursor, Math.min(REMOTE_AGENT_READ_MAX_BYTES, budget));
        if (!result.data?.length && !result.done) continue;
        budget -= result.data?.length ?? 0;
        out.runs.push({
          runId,
          ...(result.from !== cursor ? { from: result.from } : {}),
          cursor: result.cursor,
          ...(result.data?.length ? { data: result.data.toString('base64') } : {}),
          ...(result.done ? { done: true as const } : {}),
        });
      }
      return out;
    });
  }

  async function purgeGuests(
    runMatch: (run: Run) => boolean,
    recordMatch: (record: GuestSessionRecord) => boolean,
    wholeController: boolean,
    directForgetId?: string,
    directCleanupEpoch?: number,
    requireComplete = false,
    guard?: () => void,
  ): Promise<void> {
    const strict = requireComplete || directForgetId !== undefined;
    guard?.();
    const owned = [...runs.values()].filter(runMatch);
    await Promise.all(owned.map((run) => finishRun(run, 'access-revoked', 'navigation')));
    guard?.();
    await Promise.all(owned.map((run) => disposeRun(run)));
    const map = await loadGuestIndex();
    const records = [...map.entries()].filter(([, record]) => recordMatch(record));
    const scopes = new Set([
      ...owned.map((run) => guestScopeOf(run.controller, run.relayKey)),
      ...records.map(([, record]) => guestScopeOf(record.controller, record.relay)),
    ]);
    const controllers = wholeController
      ? new Set([...owned.map((run) => run.controller), ...records.map(([, record]) => record.controller)])
      : new Set<string>();
    const directControllers = directForgetId
      ? new Set([...owned.map((run) => run.controller), ...records.map(([, record]) => record.controller)])
      : new Set<string>();
    const directPaths: string[] = [];
    for (const controller of directControllers) {
      const otherRelay = [...map.values()].some((record) => record.controller === controller && !!record.relay)
        || [...runs.values()].some((run) => run.controller === controller && !!run.relayKey);
      const prefix = controllerDir(controller);
      if (!otherRelay) {
        directPaths.push(path.join(deps.runsRoot, 'workspaces', prefix),
          path.join(deps.runsRoot, 'attachments', prefix));
        continue;
      }
      const workspaceIds = new Set([
        ...owned.map((run) => run.hostSessionId).filter((id): id is string => !!id),
        ...records.flatMap(([, record]) => [...record.hostSessionIds,
          ...Object.values(record.forkWorkspaces ?? {}).flat()]),
      ]);
      const attachmentIds = new Set([
        ...owned.map((run) => run.id),
        ...records.flatMap(([, record]) => record.attachmentRunIds ?? []),
      ]);
      if ([...workspaceIds, ...attachmentIds].some((id) => !/^[0-9a-f-]{36}$/.test(id))) {
        fail('REMOTE_AGENT_INVALID', 'direct guest cleanup contains an invalid local directory id');
      }
      directPaths.push(...[...workspaceIds].map((id) => path.join(deps.runsRoot, 'workspaces', prefix, id)),
        ...[...attachmentIds].map((id) => path.join(deps.runsRoot, 'attachments', prefix, id)));
    }
    const targets = [
      ...[...controllers].flatMap((controller) => ['workspaces', 'attachments'].map((dir) => path.join(deps.runsRoot, dir, controllerDir(controller)))),
      ...directPaths,
      ...[...scopes].map((scope) => guestHomeFor(scope)),
      ...[...scopes].map((scope) => workspaceLayouts.forget(controllerDir(scope))),
    ];
    guard?.();
    const removals = targets.map((target) => {
      const removal = fsp.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      return strict ? removal : removal.catch(() => undefined);
    });
    if (guard) {
      const failed = (await Promise.allSettled(removals)).find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    } else {
      await Promise.all(removals);
    }
    guard?.();
    if (!records.length) return;
    const forgetDevices = new Map<string, string[]>();
    for (const [digest, record] of records) {
      const devices = new Set([
        ...Object.values(record.members ?? {}).map((member) => member.agentDeviceId),
        ...(record.relayDevices ?? []),
        ...(record.forgetPending ?? []),
      ]);
      if (!devices.size || !deps.groupRelay) continue;
      forgetDevices.set(digest, [...devices]);
    }
    const forgets = forgetDevices.size > 0;
    if (strict && !deps.purgeHostedTranscripts) {
      fail('REMOTE_AGENT_INVALID', 'direct guest transcript cleanup is unavailable');
    }
    try {
      await deps.purgeHostedTranscripts?.(
        records.flatMap(([, record]) => record.hostSessionIds),
        records.flatMap(([, record]) => record.nativeIds),
      );
    } catch (error) {
      deps.log?.warn('remote agent transcript purge failed', { error: String(error) });
      if (strict) throw error;
      guard?.();
      if (forgets) {
        if (guard) {
          const forgetUpdates = new Map<string, GuestSessionRecord>();
          for (const [digest, record] of records) {
            const devices = forgetDevices.get(digest);
            if (devices) forgetUpdates.set(digest, { ...record, forgetPending: devices });
          }
          await persistGuestIndex(map, false, forgetUpdates, guard);
        } else {
          for (const [digest, record] of records) {
            const devices = forgetDevices.get(digest);
            if (devices) record.forgetPending = devices;
          }
          await persistGuestIndex(map);
        }
        void retryPendingForgets();
      }
      return;
    }
    const updates = new Map<string, GuestSessionRecord | undefined>();
    for (const [digest, record] of records) {
      const pendingDevices = forgetDevices.get(digest);
      if (pendingDevices?.length) {
        updates.set(digest, {
          controller: record.controller,
          ...(record.relay ? { relay: record.relay } : {}),
          hostSessionIds: [],
          nativeIds: [],
          forgetPending: pendingDevices,
        });
      } else if (directForgetId && record.directOwnerDeviceId && !record.relay) {
        updates.set(digest, { controller: record.controller, hostSessionIds: [], nativeIds: [],
          directOwnerDeviceId: record.directOwnerDeviceId,
          ...(record.directOwnerScopeKey ? { directOwnerScopeKey: record.directOwnerScopeKey } : {}),
          cleanupEpoch: Math.max(map.get(digest)?.cleanupEpoch ?? 0, record.cleanupEpoch ?? 0, directCleanupEpoch ?? 0),
          lastDirectForgetId: directForgetId });
      } else {
        updates.set(digest, undefined);
      }
    }
    guard?.();
    const useCopy = strict || Boolean(guard);
    if (!useCopy) applyGuestIndexUpdates(map, updates);
    await persistGuestIndex(map, strict, useCopy ? updates : undefined, guard);
    if (requireComplete && forgets) {
      void retryPendingForgets();
      throw new Error('Provider share relay cleanup is still pending');
    }
    if (forgets) void retryPendingForgets();
  }

  let forgetRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let forgetRetrying: Promise<void> | null = null;
  let forgetRetryAgain = false;
  let disposed = false;
  let disposal: Promise<void> | undefined;

  function retryPendingForgets(): Promise<void> {
    if (forgetRetrying) {
      forgetRetryAgain = true;
      return forgetRetrying;
    }
    if (forgetRetryTimer) {
      clearTimeout(forgetRetryTimer);
      forgetRetryTimer = null;
    }
    forgetRetrying = (async () => {
      const relayDeps = deps.groupRelay;
      const map = await loadGuestIndex();
      if (!relayDeps) return;
      let changed = false;
      for (const [digest, record] of [...map]) {
        for (const agentDeviceId of [...(record.forgetPending ?? [])]) {
          if (disposed || map.get(digest) !== record || !record.forgetPending?.includes(agentDeviceId)) continue;
          try {
            await relayDeps.forget(agentDeviceId, relayKeyFor(record.controller));
          } catch (error) {
            deps.log?.warn('remote agent: asking a provider group computer to forget a shared user failed', { error: String(error) });
            continue;
          }
          if (map.get(digest) !== record || !record.forgetPending?.includes(agentDeviceId)) continue;
          record.forgetPending = record.forgetPending.filter((id) => id !== agentDeviceId);
          changed = true;
        }
        if (map.get(digest) === record && record.forgetPending && !record.forgetPending.length) {
          delete record.forgetPending;
          const empty = !record.hostSessionIds.length && !record.nativeIds.length && !record.members && !record.relayDevices?.length;
          if (empty) map.delete(digest);
        }
      }
      if (changed) await persistGuestIndex(map);
    })().catch((error) => {
      deps.log?.warn('remote agent: retrying provider group forget failed', { error: String(error) });
    }).finally(() => {
      forgetRetrying = null;
      if (disposed) return;
      if (forgetRetryAgain) {
        forgetRetryAgain = false;
        void retryPendingForgets();
        return;
      }
      void scheduleForgetRetry();
    });
    return forgetRetrying;
  }

  async function scheduleForgetRetry(): Promise<void> {
    if (disposed || forgetRetryTimer || forgetRetrying || !deps.groupRelay) return;
    const map = await loadGuestIndex();
    if (disposed || forgetRetryTimer || forgetRetrying) return;
    if (![...map.values()].some((record) => record.forgetPending?.length)) return;
    forgetRetryTimer = setTimeout(() => {
      forgetRetryTimer = null;
      void retryPendingForgets();
    }, FORGET_RETRY_MS);
    (forgetRetryTimer as { unref?: () => void }).unref?.();
  }

  function forgetRelay(controller: string, relay: string): Promise<void> {
    return purgeGuests(
      (run) => run.controller === controller && run.relayKey === relay,
      (record) => record.controller === controller && record.relay === relay,
      false,
    );
  }

  async function handle(controller: string, raw: unknown, signal?: AbortSignal): Promise<unknown> {
    const request = parseRemoteAgentRequest(raw);
    if (request.op === 'open' && isRecoveryArchiveRunId(request.runId)) {
      fail('REMOTE_AGENT_INVALID', 'Worker archive recovery ID cannot open a run');
    }
    if (request.op !== 'open' || !deps.isControllerAuthorized(controller) || trustOf(controller) !== 'owner'
      || runs.has(key(controller, request.runId))) return handleRequest(controller, request, signal);
    const admission: OpenAdmission = { controller, owner: deps.captureOwner() };
    admitting.add(admission);
    try {
      return await handleRequest(controller, request, signal, false, admission);
    } finally {
      admitting.delete(admission);
    }
  }

  async function handleRequest(controller: string, request: RemoteAgentRequest,
    signal?: AbortSignal, directLocked = false, admission?: OpenAdmission, receivedOpen?: RelaySwitchOpenTiming): Promise<unknown> {
    if (!deps.isControllerAuthorized(controller)) fail('REMOTE_AGENT_UNAVAILABLE', 'remote control is not allowed');
    if (request.op === 'direct-release' || request.op === 'direct-switch' || request.op === 'standby-prepare') {
      const ownerScope = deps.directGuestExecution?.ownerScope();
      const queue = ownerScope && directGuestLocks.get(JSON.stringify([ownerScope, controller]));
      if (queue) queue.allocation = undefined;
    }
    switch (request.op) {
      case 'worker-archive': {
        const scope = key(controller, request.sessionId);
        const unclosed = request.acceptsArchiveReasons ? 'REMOTE_AGENT_WORKER_UNCLOSED' : 'REMOTE_AGENT_UNAVAILABLE';
        const assertNoAdmissions = () => {
          for (const pending of admitting) {
            if (pending.controller === controller && deps.isOwnerCurrent(pending.owner)
              && (pending.sessionId === undefined || pending.sessionId === request.sessionId)) {
              fail('REMOTE_AGENT_BUSY', 'Worker provider run is starting');
            }
          }
        };
        const liveRuns = () => [...runs.values()].filter(run => run.controller === controller
          && run.sessionId === request.sessionId && (run.closedAt === undefined || startingRuns.has(run)));
        if (disposed || trustOf(controller) !== 'owner' || !deps.isControllerAuthorized(controller)) {
          fail('REMOTE_AGENT_UNAVAILABLE', 'Worker provider run cannot be confirmed');
        }
        assertNoAdmissions();
        let generation = workerArchiveRuns.get(scope);
        if (!generation) {
          const live = liveRuns();
          if (live.length) {
            const run = live[0]!;
            if (request.runId && request.runId !== run.id) fail('REMOTE_AGENT_UNAVAILABLE', 'Worker provider run cannot be confirmed');
            if (live.length !== 1 || !run.archiveMarker || run.trust !== 'owner' || run.relay || run.relayKey
              || !deps.isOwnerCurrent(run.owner)) {
              fail(unclosed, 'Worker provider run cannot be confirmed');
            }
            if (startingRuns.has(run)) fail('REMOTE_AGENT_BUSY', 'Worker provider run is starting');
            generation = { owner: run.owner, runId: run.id, marker: run.archiveMarker, restored: true };
          } else {
            if (request.runId || isRelaySessionId(request.sessionId)) {
              fail('REMOTE_AGENT_UNAVAILABLE', 'Worker provider run cannot be confirmed');
            }
            generation = { owner: deps.captureOwner(), runId: newRecoveryArchiveRunId(),
              marker: archiveMarkerPath(scope), recovery: true, outcome: 'closed' };
          }
          registerArchiveGeneration(scope, generation);
        }
        const pinned = generation;
        const assertGeneration = () => {
          if (disposed || trustOf(controller) !== 'owner' || !deps.isControllerAuthorized(controller)
            || !deps.isOwnerCurrent(pinned.owner) || workerArchiveRuns.get(scope) !== pinned
            || (request.runId && pinned.runId !== request.runId)) {
            fail('REMOTE_AGENT_UNAVAILABLE', 'Worker provider run cannot be confirmed');
          }
          assertNoAdmissions();
          if (pinned.recovery && liveRuns().length) fail('REMOTE_AGENT_BUSY', 'Worker provider run is busy');
        };
        assertGeneration();
        const runId = generation.runId;
        const assertOnlyGeneration = async () => {
          const entries = await fsp.readdir(archiveScopePath(scope), { withFileTypes: true }).catch((error): import('node:fs').Dirent[] => {
            if (error.code === 'ENOENT') return [];
            fail('REMOTE_AGENT_UNAVAILABLE', 'Worker provider stop is unconfirmed');
          });
          const markers: string[] = [];
          const blockedMarkers: string[] = [];
          const oldMarkers: string[] = [];
          for (const entry of entries) {
            const parts = entry.name.split('.');
            const blocked = parts.length === 3 && parts[2] === 'blocked';
            if (blocked) parts.pop();
            if (!entry.isDirectory() || (parts.length !== 1 && parts.length !== 2)
              || parts.some(part => !archiveMarkerId.test(part))) {
              fail('REMOTE_AGENT_UNAVAILABLE', 'Worker provider stop is unconfirmed');
            }
            if (parts.length === 2 && parts[0] === archiveEpoch) {
              (blocked ? blockedMarkers : markers).push(entry.name);
            } else oldMarkers.push(entry.name);
          }
          if (blockedMarkers.length && (pinned.recovery || pinned.restored || pinned.outcome === 'denied'
            || liveRuns().some(run => run.id !== pinned.runId))) {
            fail(unclosed, 'Worker provider run cannot be confirmed');
          }
          const ownMarker = path.basename(pinned.marker);
          if (markers.some(marker => marker !== ownMarker)) {
            fail(unclosed, 'Earlier Worker provider run is unconfirmed');
          }
          if (pinned.outcome && markers.length !== 0) fail(unclosed, 'Worker provider stop is unconfirmed');
          if (!pinned.outcome && !markers.includes(ownMarker)) {
            fail('REMOTE_AGENT_UNAVAILABLE', 'Worker provider stop is unconfirmed');
          }
          assertGeneration();
          return [...oldMarkers, ...blockedMarkers];
        };
        const clearEarlierMarkers = async (oldMarkers: readonly string[]) => {
          if (!request.runId) return;
          for (const marker of oldMarkers) {
            assertGeneration();
            await fsp.rmdir(path.join(archiveScopePath(scope), marker)).catch(error => {
              if (error.code !== 'ENOENT') fail('REMOTE_AGENT_UNAVAILABLE', 'Worker provider stop is unconfirmed');
            });
            assertGeneration();
          }
        };
        const oldMarkers = await assertOnlyGeneration();
        assertGeneration();
        if (generation.recovery) {
          await clearEarlierMarkers(oldMarkers);
          assertGeneration();
          return { sessionId: request.sessionId, runId, runtimeClosed: true };
        }
        const registered = runs.get(key(controller, runId));
        if (registered && startingRuns.has(registered)) fail('REMOTE_AGENT_BUSY', 'Worker provider run is starting');
        if (generation.outcome === 'startup-ended' || generation.outcome === 'denied') {
          if (request.runId) generation.outcome = 'startup-ended';
          await clearEarlierMarkers(oldMarkers);
          assertGeneration();
          return { sessionId: request.sessionId, runId, startupEnded: true };
        }
        if (generation.outcome === 'closed') {
          await clearEarlierMarkers(oldMarkers);
          assertGeneration();
          return { sessionId: request.sessionId, runId, runtimeClosed: true };
        }
        const run = requireRun(controller, runId);
        if (run.sessionId !== request.sessionId || run.trust !== 'owner' || run.relay || run.relayKey) {
          fail('REMOTE_AGENT_UNAVAILABLE', 'Worker provider run cannot be confirmed');
        }
        if (!request.runId) {
          if (!run.closing && workerHasActivity(run)) fail('REMOTE_AGENT_BUSY', 'Worker provider run is busy');
          return { sessionId: run.sessionId, runId };
        }
        if (!run.closing) {
          if (!await workerIsIdle(run)) {
            fail('REMOTE_AGENT_BUSY', 'Worker provider run is busy');
          }
          assertGeneration();
          if (workerHasActivity(run)) fail('REMOTE_AGENT_BUSY', 'Worker provider run is busy');
          await finishRun(run, 'closed', 'navigation');
        } else {
          await runFinishes.get(run);
        }
        assertGeneration();
        if (workerArchiveRuns.get(scope)?.outcome !== 'closed') {
          fail(unclosed, 'Worker provider stop is unconfirmed');
        }
        await clearEarlierMarkers(await assertOnlyGeneration());
        assertGeneration();
        return { sessionId: run.sessionId, runId: run.id, runtimeClosed: true };
      }
      case 'native-history': {
        if (trustOf(controller) !== 'owner' || !deps.nativeHistory) fail('REMOTE_AGENT_UNSUPPORTED', 'native history transfer is unavailable');
        const owner = deps.captureOwner();
        const assertCurrent = () => {
          if (!deps.isOwnerCurrent(owner) || !deps.isControllerAuthorized(controller) || trustOf(controller) !== 'owner') {
            fail('REMOTE_AGENT_UNAVAILABLE', 'remote control is not allowed');
          }
        };
        const hostSessionId = hostSessionIdFor(controller, request.sessionId);
        const command = parseNativeHistoryCommand(request.command);
        const workingDir = shadowWorkspaceDir(controller, hostSessionId, LEGACY_WORKSPACE_SEGMENTS);
        const backupScope = JSON.stringify(['backup', controller, request.sessionId]);
        if (command.action === 'checkpoint-export') {
          const run = requireRun(controller, command.runId);
          const checkpoint = run.nativeHistoryCheckpoint;
          const assertUnchanged = () => {
            assertCurrent();
            if (!run.acceptsNativeHistoryBackup || run.trust !== 'owner' || !deps.isOwnerCurrent(run.owner)
              || run.sessionId !== request.sessionId || run.hostSessionId !== hostSessionId
              || run.kind !== 'pi' || run.closing || run.activeTurn || run.handle?.isTurnRunning?.()
              || !checkpoint || checkpoint.token !== command.checkpoint
              || run.nativeHistoryCheckpoint !== checkpoint || run.handle?.id !== checkpoint.nativeId) {
              fail('REMOTE_AGENT_BUSY', 'native history checkpoint is no longer current');
            }
          };
          assertUnchanged();
          return deps.nativeHistory!(backupScope, { action: 'export', kind: 'pi', nativeId: checkpoint!.nativeId },
            workingDir, assertCurrent, { prefix: command.prefix, assistantSha256: checkpoint!.assistantSha256, assertUnchanged });
        }
        if ((command.action === 'read' || command.action === 'release') && command.backup) {
          return deps.nativeHistory!(backupScope, command, workingDir, assertCurrent);
        }
        for (const run of runs.values()) {
          if (run.controller === controller && run.hostSessionId === hostSessionId && run.closedAt === undefined) fail('REMOTE_AGENT_BUSY', 'close the running session before transferring its history');
        }
        const result = await deps.nativeHistory!(`${controller}:${request.sessionId}`, request.command, workingDir, assertCurrent,
          undefined, undefined, { taskSessionId: hostSessionId });
        assertCurrent();
        return result;
      }
      case 'direct-locate':
        if (trustOf(controller) !== 'guest' || !deps.directGuestExecution?.locate) fail('REMOTE_AGENT_INVALID', 'location is only for shared users');
        return deps.directGuestExecution.locate(controller, request);
      case 'allocate':
      case 'standby-prepare': {
        if (trustOf(controller) !== 'guest' || !deps.directGuestExecution) fail('REMOTE_AGENT_INVALID', 'allocation is only for shared users');
        if (request.op === 'allocate' && !directLocked) return withDirectGuestLock(controller,
          () => handleRequest(controller, request, signal, true), { kind: 'allocate', key: JSON.stringify(request) });
        const scope = request.op === 'allocate' && deps.groupRelay ? deps.directGuestExecution.ownerScope() : undefined;
        let result: { leaseDurationMs?: number } | null | 'fallback' | undefined;
        try {
          if (request.op === 'allocate' && deps.directGuestExecution.locate
            && !await deps.directGuestExecution.locate(controller, { op: 'direct-locate', sessionId: request.sessionId })) {
            const record = (await loadGuestIndex()).get(guestDigest(controller));
            if (record?.hostSessionIds.includes(hostSessionIdFor(controller, request.sessionId))
              || [...runs.values()].some((run) => run.controller === controller && !run.relayKey
                && run.sessionId === request.sessionId)) {
              result = 'fallback';
              return null;
            }
          }
          const allocation = await deps.directGuestExecution.allocate(controller, request, delegable => {
            result = delegable ? null : 'fallback';
          });
          if (allocation?.deviceId) result = allocation;
          return allocation && { ...allocation, directStatusBatch: true };
        } finally {
          if (scope && request.op === 'allocate' && result !== undefined) relayLimits.allocated(scope, controller, request, result);
        }
      }
      case 'direct-status':
        if (trustOf(controller) !== 'guest' || !deps.directGuestExecution) fail('REMOTE_AGENT_INVALID', 'status is only for shared users');
        deps.directGuestExecution.status(controller, request);
        return {};
      case 'direct-status-batch':
        if (trustOf(controller) !== 'guest' || !deps.directGuestExecution) fail('REMOTE_AGENT_INVALID', 'status is only for shared users');
        for (const status of request.statuses) deps.directGuestExecution.status(controller, { op: 'direct-status', ...status });
        return {};
      case 'standby-admit': {
        if (trustOf(controller) !== 'guest' || !deps.directGuestExecution?.admitStandby) {
          fail('REMOTE_AGENT_INVALID', 'standby is only for shared users');
        }
        if (!deps.isAgentAvailable(request.agentKind) || !GUEST_SUPPORTED_AGENTS.has(request.agentKind)) {
          fail('REMOTE_AGENT_UNSUPPORTED', 'the shared executor does not offer this agent');
        }
        return withDirectGuestLock(controller, () => deps.directGuestExecution!.admitStandby!(controller, request));
      }
      case 'direct-release':
        if (trustOf(controller) !== 'guest' || !deps.directGuestExecution) fail('REMOTE_AGENT_INVALID', 'release is only for shared users');
        if (deps.directGuestExecution.releaseStandby && deps.directGuestExecution.sessionDelegated(controller, request.sessionId)) {
          if (!directLocked) return withDirectGuestLock(controller, () => handleRequest(controller, request, signal, true));
          const active = [...runs.values()].some(run => run.controller === controller && run.sessionId === request.sessionId
            && run.closedAt === undefined && !run.relayKey);
          if (!active && deps.directGuestExecution.releaseStandby(controller, request)) return {};
        }
        await deps.directGuestExecution.release(controller, request);
        return {};
      case 'direct-switch':
        if (trustOf(controller) !== 'guest' || !deps.directGuestExecution) fail('REMOTE_AGENT_INVALID', 'switch is only for shared users');
        return deps.directGuestExecution.switch(controller, request);
      case 'direct-usage':
        if (trustOf(controller) !== 'owner' || !deps.directGuestExecution) fail('REMOTE_AGENT_INVALID', 'usage requires the owner account');
        await deps.directGuestExecution.usage(controller, request);
        return {};
      case 'delegate': {
        if (trustOf(controller) !== 'owner' || !deps.directGuestExecution) fail('REMOTE_AGENT_INVALID', 'delegation requires the owner account');
        if (!directLocked) return withDirectGuestLock(
          providerShareGuestPeer(request.shareId, request.memberId, request.guestDeviceId),
          () => handleRequest(controller, request, signal, true), request.action === 'revoke'
            ? { kind: 'revoke', key: JSON.stringify([controller, request]) } : undefined);
        const revoked = await deps.directGuestExecution.delegate(controller, request);
        if (request.action === 'grant') {
          try {
            await recordDirectGuestOwner(controller, request);
          } catch (error) {
            await deps.directGuestExecution.delegate(controller, { ...request, action: 'revoke' }).catch(() => undefined);
            throw error;
          }
        }
        if (revoked) {
          await Promise.all([...runs.values()].filter((run) => {
            const peer = parseProviderSharePeer(run.controller);
            return peer?.role === 'guest' && peer.shareId === request.shareId
              && peer.memberId === request.memberId && peer.deviceId === request.guestDeviceId
              && (request.action === 'revoke' && run.sessionId === request.sessionId || !delegatedRunAllowed(run));
          }).map((run) => finishRun(run, 'access-revoked', 'navigation')));
        }
        return {};
      }
      case 'fast-policy':
        if (!deps.fastPolicy) fail('REMOTE_AGENT_UNSUPPORTED', 'subscription Fast policy is not supported');
        return deps.fastPolicy!(controller, request);
      case 'fork': {
        const owner = deps.captureOwner();
        const controllerTrust = trustOf(controller);
        if (!directLocked && controllerTrust === 'guest' && !request.relay && deps.directGuestExecution) {
          return withDirectGuestLock(controller, () => handleRequest(controller, request, signal, true));
        }
        const guest = controllerTrust === 'guest' || !!request.relay;
        if (controllerTrust === 'guest' && !request.relay
          && deps.directGuestExecution && !deps.directGuestExecution.sessionAllowed(controller, request.sourceSessionId, request.agentKind)) {
          fail('REMOTE_AGENT_INVALID', 'this shared task is not authorized on this computer');
        }
        const scope = guestScopeOf(controller, request.relay);
        const assertAccess = () => {
          if (!deps.isOwnerCurrent(owner) || !deps.isControllerAuthorized(controller)) {
            fail('REMOTE_AGENT_UNAVAILABLE', 'remote control is not allowed');
          }
          if (controllerTrust === 'guest' && !request.relay && deps.directGuestExecution
            && !deps.directGuestExecution.sessionAllowed(controller, request.sourceSessionId, request.agentKind)) {
            fail('REMOTE_AGENT_UNAVAILABLE', 'this shared task is no longer authorized');
          }
          if (controllerTrust === 'guest' && request.relay && deps.reshare
            && !deps.reshare.allows(controller, request.reshareKey)) failProviderNotAllowed();
        };
        assertAccess();
        if (guest && (!GUEST_SUPPORTED_AGENTS.has(request.agentKind) || !deps.providerAccess || !deps.bindGuestProviderRoute)) {
          fail('REMOTE_AGENT_PEER_TOO_OLD', 'update Cindy on the computer running this task to fork it');
        }
        if (guest && !(await guestOwnsSession(controller, request.relay, request.sourceSdkSessionId))) {
          fail('REMOTE_AGENT_INVALID', 'this conversation cannot be forked on this computer');
        }
        const member = guest && !request.relay ? await relayMemberOf(controller, request.sourceSdkSessionId) : null;
        const providerId = await deps.providerAccess?.resolve(
          request.agentKind, request.model, request.providerId, controller, request.sourceSessionId,
          { groupRouting: member !== null },
        );
        if (deps.providerAccess && !providerId) failProviderNotAllowed();
        const assertProvider = () => {
          assertAccess();
          if (providerId && !deps.providerAccess?.isAllowed(providerId, controller, request.model, request.sourceSessionId)) failProviderNotAllowed();
        };
        assertProvider();
        const hostSessionId = hostSessionIdFor(scope, request.sourceSessionId);
        const forkWorkspaceIds = [...new Set([...(await forkWorkspacesFor(scope, request.sourceSdkSessionId)), hostSessionId])];
        let result: RemoteAgentForkResult;
        if (member) {
          if (!deps.groupRelay) fail('REMOTE_AGENT_UNAVAILABLE', 'the computer running this task is unavailable');
          try {
            const { invoke } = deps.groupRelay.connect(member.agentDeviceId);
            const caps = await RemoteAgentRunClient.caps(invoke);
            if (!caps.nativeFork) fail('REMOTE_AGENT_PEER_TOO_OLD', 'update Cindy on the computer running this task to fork it');
            assertProvider();
            result = parseRemoteAgentForkResult(await invoke([{
              ...request,
              sourceSessionId: relaySessionIdFor(controller, request.sourceSessionId),
              newSessionId: relaySessionIdFor(controller, request.newSessionId),
              providerId: member.providerId,
              relay: relayKeyFor(controller),
              reshareKey: reshareKeyForGuest(controller),
            }]));
          } catch (error) {
            deps.log?.warn('remote agent: a computer in the provider group could not fork the shared task', {
              to: member.agentDeviceId,
              error: remoteAgentErrorInfo(error),
            });
            const safe = relayErrorForGuest(relayErrorInfoFrom(error)) ?? RELAY_UNAVAILABLE_ERROR;
            fail(safe.code, safe.message);
          }
        } else {
          if (!deps.forkHosted) {
            fail('REMOTE_AGENT_PEER_TOO_OLD', 'update Cindy on the computer running this task to fork it');
          }
          if (!deps.isAgentAvailable(request.agentKind)) {
            if (request.relay) fail('REMOTE_AGENT_UNAVAILABLE', 'the computer running this task is not available right now');
            fail('REMOTE_AGENT_UNSUPPORTED', 'this agent is not available on the computer running this task');
          }
          const sourceSegments = await workspaceLayouts.read(controllerDir(scope), request.sourceSdkSessionId);
          const workingDir = shadowWorkspaceDir(controller, hostSessionId, sourceSegments);
          const native = await withShadowLock(hostSessionId, async () => {
            await fsp.mkdir(workingDir, { recursive: true });
            assertProvider();
            try {
              return await deps.forkHosted!(request.agentKind, {
                sourceSdkSessionId: request.sourceSdkSessionId,
                model: request.model,
                providerId: providerId ?? request.providerId,
                upToMessageId: request.upToMessageId,
                lastTurnId: request.lastTurnId,
                tailTurnsToDrop: request.tailTurnsToDrop,
                forkAtTimestampMs: request.forkAtTimestampMs,
                workingDir,
                hostedForkAccess: { ownComputer: !guest, assertCurrent: assertProvider },
                ...(guest ? { hostedGuestHome: guestHomeFor(scope) } : {}),
              });
            } catch (error) {
              if (error instanceof Error && /^\[REMOTE_AGENT_[A-Z_]+\]/.test(error.message)) throw error;
              deps.log?.warn('remote agent: native fork failed', {
                agentKind: request.agentKind,
                error: remoteAgentErrorInfo(error),
              });
              const nested = error instanceof Error ? remoteAgentErrorCode(error.message) : null;
              fail(nested ?? (request.acceptsForkFailed ? 'REMOTE_AGENT_FORK_FAILED' : 'REMOTE_AGENT_UNAVAILABLE'),
                'the conversation could not be forked on the computer running this task');
            }
          });
          await workspaceLayouts.record(controllerDir(scope), [native.newSdkSessionId], sourceSegments);
          result = {
            newSdkSessionId: native.newSdkSessionId,
            uuidMap: [...native.uuidMap],
            ...(native.initialContextTokens ? { initialContextTokens: native.initialContextTokens } : {}),
            ...(native.usedNativeForkAnchor ? { usedNativeForkAnchor: true } : {}),
          };
        }
        assertProvider();
        await recordGuestSession(controller, request.relay, hostSessionId, [result.newSdkSessionId], member ?? undefined,
          member ? undefined : forkWorkspaceIds);
        assertProvider();
        return result;
      }
      case 'text':
        if (disposed) fail('REMOTE_AGENT_UNAVAILABLE', 'remote agent disposed');
        return textJobs.handle(controller, request);
      case 'shared-image': {
        const generate = deps.generateSharedImage;
        if (!generate) fail('REMOTE_AGENT_UNSUPPORTED', 'shared image generation is unavailable');
        if (request.action === 'read') return sharedImageJobs.read(controller, request.requestId, request.offset);
        if (request.action === 'release') {
          sharedImageJobs.release(controller, request.requestId);
          return {};
        }
        const owner = deps.captureOwner();
        const trust = trustOf(controller);
        const assertAllowed = () => {
          if (!deps.isOwnerCurrent(owner) || !deps.isControllerAuthorized(controller)
            || (trust === 'owner' && !request.relay)
            || (trust === 'guest' && request.relay && !deps.reshare?.allows(controller, request.reshareKey))
            || !deps.providerAccess?.isAllowed(request.providerId, controller, request.model)) failProviderNotAllowed();
        };
        let assertResultRoute = assertAllowed;
        sharedImageJobs.start(controller, request.requestId, () => assertResultRoute(), async signal => {
          const reshareKey = reshareKeyForGuest(controller);
          const groupRelay = trust === 'guest' && !request.relay ? deps.groupRelay : undefined;
          if (!groupRelay) return runLocalSharedImage(() => generate(request, assertAllowed, signal));
          const exclude = new Set<string>();
          while (!signal.aborted) {
            assertAllowed();
            const plan = await groupRelay.plan({
              kind: 'codex', capability: 'image.generate', model: request.model,
              providerId: request.providerId, exclude, reserve: true, reshareKey,
            }).catch((error: unknown) => { throw sharedImageFailure(error, true); });
            if (plan?.kind === 'unavailable') throw sharedImageFailure(providerGroupUnavailableError(plan), true);
            const member = plan?.kind === 'member' ? plan : plan?.kind === 'local' ? localGroupMember(request.providerId) : null;
            const assertRoute = () => {
              assertAllowed();
              if (member && !deps.sharedImageMemberAllowed?.(request.providerId, member, reshareKey)) failProviderNotAllowed();
            };
            try {
              assertRoute();
              if (plan?.kind !== 'member') {
                assertResultRoute = assertRoute;
                plan?.load?.setRunning(true);
                return await runLocalSharedImage(() => generate(request, assertRoute, signal));
              }
              const { invoke } = groupRelay.connect(plan.agentDeviceId);
              const preSend = plan.load?.assertOpen && (() => {
                assertRoute();
                plan.load?.assertOpen?.(request.providerId, plan, reshareKey);
              });
              const supportsImage = await RemoteAgentRunClient.caps(invoke).then(caps =>
                caps.sharedImageGeneration && (plan.providerId !== 'openai' || caps.sharedBuiltinOpenAiImage), () => false);
              if (!supportsImage) {
                if (exclude.has(plan.memberKey)) throw new SharedImageFailure('source-unavailable', true);
                exclude.add(plan.memberKey);
                continue;
              }
              plan.load?.setRunning(true);
              assertResultRoute = assertRoute;
              return await generateSharedImage(command => {
                assertRoute();
                if (command.action === 'start' && preSend) return invoke([command], { preSend });
                return invoke([command]);
              }, {
                ...request, providerId: plan.providerId, model: plan.imageModelId ?? request.model, relay: relayKeyFor(controller),
                ...(plan.sameAccount ? {} : { reshareKey }),
              }, signal);
            } finally {
              plan?.load?.release();
            }
          }
          throw signal.reason;
        }, request.relay);
        return { accepted: true };
      }
      case 'decisions': {
        const decisions = deps.decisions;
        if (!decisions) fail('REMOTE_AGENT_UNSUPPORTED', 'remote decisions are unavailable');
        if (request.action === 'read') return remoteDecisionJobs.read(controller, request.requestId, request.relay);
        if (request.action === 'release') return releaseHostedModelJob(remoteDecisionJobs, controller, request);
        if (request.action === 'list') return { models: await listHostedModels(controller, request, decisions.list) };
        startHostedModelJob(controller, request, {
          jobs: remoteDecisionJobs,
          supportsLocal: () => decisions.supportsLocalModel?.(request.providerId, request.model, request.executionMode) ?? true,
          runLocal: (assertRoute, signal, onUsage, ownComputer) => decisions.run(request, assertRoute, signal, onUsage, ownComputer),
          supportsMember: caps => caps.decisions === true,
          listMember: listRemoteHostedDecisions,
          pick: models => models.find(item => unprefixDecisionModelId(item.id) === unprefixDecisionModelId(request.model)
            && (!request.executionMode || item.execution_mode === request.executionMode)),
          runMember: (invoke, model, route, signal, onUsage) =>
            runRemoteHostedDecision(invoke, { ...request, ...route, model: model.id }, signal, onUsage),
        });
        return { accepted: true };
      }
      case 'utility-text': {
        const utilityText = deps.utilityText;
        if (!utilityText) fail('REMOTE_AGENT_UNSUPPORTED', 'remote utility text is unavailable');
        if (request.action === 'read') return utilityTextJobs.read(controller, request.requestId, request.relay);
        if (request.action === 'release') return releaseHostedModelJob(utilityTextJobs, controller, request);
        if (request.action === 'list') return { models: await listHostedModels(controller, request, utilityText.list) };
        startHostedModelJob(controller, request, {
          jobs: utilityTextJobs,
          kinds: [request.agentKind],
          supportsLocal: () => utilityText.supportsLocalModel(request.providerId, request.model, request.agentKind),
          runLocal: (assertRoute, signal, onUsage, ownComputer) => utilityText.run(request, assertRoute, signal, onUsage, ownComputer),
          supportsMember: caps => caps.utilityText === true,
          listMember: listRemoteHostedUtilityModels,
          pick: models => pickHostedUtilityModel(models, request),
          runMember: (invoke, model, route, signal, onUsage) =>
            runRemoteHostedUtilityText(invoke, { ...request, ...route, model: model.id, agentKind: model.agentKind }, signal, onUsage),
        });
        return { accepted: true };
      }
      case 'images': {
        if (trustOf(controller) === 'guest' && !request.relay && deps.directGuestExecution
          && !deps.directGuestExecution.sessionAllowed(controller, request.sessionId)) {
          fail('REMOTE_AGENT_INVALID', 'this shared task is not authorized on this computer');
        }
        if (!deps.imageArtifacts) fail('REMOTE_AGENT_INVALID', 'image recovery is unavailable');
        const owner = deps.captureOwner();
        const result = await deps.imageArtifacts!(hostSessionIdFor(guestScopeOf(controller, request.relay), request.sessionId), request);
        if (!deps.isOwnerCurrent(owner) || !deps.isControllerAuthorized(controller)
          || (trustOf(controller) === 'guest' && !request.relay && deps.directGuestExecution
            && !deps.directGuestExecution.sessionAllowed(controller, request.sessionId))) {
          fail('REMOTE_AGENT_UNAVAILABLE', 'remote control is not allowed');
        }
        return result;
      }
      case 'company-reporting-challenge': {
        const k = key(controller, request.runId);
        const run = runs.get(k);
        const service = companyExecutionReporting();
        if (!service?.available() || (run && (run.closing || run.relay || !delegatedRunAllowed(run) || companyRouteChanging(run)))) return null;
        for (const [id, value] of reportingHandshakes) {
          if (value.expires <= now() || !deps.isOwnerCurrent(value.owner)) reportingHandshakes.delete(id);
        }
        if (reportingHandshakes.size >= 128) return null;
        const nonce = randomUUID();
        reportingHandshakes.set(k, {
          nonce, expires: now() + 60000, owner: deps.captureOwner(),
          ...(run ? { route: companyReportingRoute(run) } : {}),
        });
        return service.challenge(nonce);
      }
      case 'company-reporting-grant': {
        const k = key(controller, request.runId);
        const pending = reportingHandshakes.get(k);
        const nonce = pending?.nonce;
        if (!pending || !nonce || pending.expires <= now() || !deps.isOwnerCurrent(pending.owner)) return {};
        pending.nonce = undefined;
        const before = runs.get(k);
        const route = pending.route ?? (before ? companyReportingRoute(before) : undefined);
        const matchesRoute = (run: Run | undefined) => !route || (run === route.run &&
          route.generation === run.reportingRouteGeneration && route.provider === companyProvider(run) &&
          route.model === (run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND ? currentPluginEngineModel(run) : undefined));
        if (!matchesRoute(before) || (before && (before.closing || before.relay || !delegatedRunAllowed(before) || companyRouteChanging(before)))) {
          reportingHandshakes.delete(k);
          return {};
        }
        const record = await companyExecutionReporting()?.redeem(nonce, request.grant);
        if (!record || reportingHandshakes.get(k) !== pending || pending.expires <= now() ||
            !deps.isOwnerCurrent(pending.owner) || !deps.isControllerAuthorized(controller)) return {};
        const run = runs.get(k);
        if (!run && !before) { pending.authorization = record; return { authorized: true }; }
        reportingHandshakes.delete(k);
        if (!run) return {};
        if (!run.closing && !run.relay && !companyRouteChanging(run) && deps.isOwnerCurrent(run.owner) &&
            delegatedRunAllowed(run) && matchesRoute(run)) {
          run.authorizedUsage = record.record;
          run.reportingReceipt = record.receipt;
          bindCompanyUsage(run);
          return { authorized: true };
        }
        return {};
      }
      case 'caps': {
        const guest = trustOf(controller) === 'guest';
        const poolGuest = isAgentNetPoolGuest(controller);
        const managedSkillDigests = await ownManagedSkillDigests(guest);
        const cachedSkillDigests = guest ? null : await skillCache.listDigests(controllerDir(controller));
        const limits = deps.readLimits?.() ?? DEFAULT_REMOTE_AGENT_LIMITS;
        const caps: RemoteAgentCaps = {
          ...(companyExecutionReporting()?.available() && { companyTokenReporting: true as const }),
          ...(deps.fastPolicy ? { subscriptionFastPolicy: true as const, subscriptionFastPolicyCache: true as const } : {}),
          version: REMOTE_AGENT_VERSION,
          agents: (['claude-code', 'codex', 'pi'] as const).map((kind) => ({
            kind,
            available: deps.isAgentAvailable(kind) && (!guest || GUEST_SUPPORTED_AGENTS.has(kind)),
          })),
          maxRuns: limits.perDevice,
          runCapacityAvailable: runCapacityLimit(controller, trustOf(controller), undefined, limits) === undefined,
          idleReclaimMinutes: limits.idleMinutes ?? 0,
          uploadChunkBytes: REMOTE_AGENT_UPLOAD_CHUNK_BYTES,
          maxPayloadBytes: REMOTE_AGENT_MAX_PAYLOAD_BYTES,
          virtualWorkspace: true,
          ...(!guest && !poolGuest ? { deviceShareWorkspace: true as const } : {}),
          ...(!guest && deps.providerAccess && deps.bindOwnerProviderRoute && deps.runtimeSelectionDeviceId?.()
            ? { runtimeSelectionReceipt: true as const } : {}),
          localApplication: true,
          ...(deps.forkHosted && !poolGuest ? { nativeFork: true } : {}),
          ...(!guest && deps.nativeHistory ? { nativeHistoryTransfer: true, nativeHistoryBackup: true, nativeHistoryClaudeAccountCheck: true as const } : {}),
          ...(deps.imageArtifacts ? { imageRecovery: true, imageRecoveryRelay: true } : {}),
          ...(deps.generateSharedImage ? { sharedImageGeneration: true, sharedBuiltinOpenAiImage: true as const } : {}),
          ...(!disposed && textJobs.available(controller) ? { text: true } : {}),
          ...(deps.decisions && !poolGuest ? { decisions: true } : {}),
          ...(deps.utilityText && !poolGuest ? { utilityText: true as const } : {}),
          ...(deps.pluginEngines && (!guest || deps.pluginEngines.canUse?.(controller) === true)
            ? { pluginEngines: true as const, pluginEngineHostedSkills: true as const, pluginEngineSkillPolicy: true as const } : {}),
          ...(!guest && deps.pluginEngines?.supportsHostToolsOnly ? { pluginEngineLocalApplication: true as const } : {}),
          ...(!guest && deps.pluginEngines ? { pluginEngineGroupAssigned: true as const } : {}),
          ...(deps.providerAccess && deps.bindGuestProviderRoute ? { guestRelay: true } : {}),
          ...(deps.directGuestExecution && deps.providerAccess && deps.bindGuestProviderRoute
            ? { directGuestExecution: true, linkedShareExecutor: true as const } : {}),
          ...(deps.directGuestExecution?.admitStandby ? { directGuestStandby: true as const } : {}),
          ...(!guest && deps.groupContinuity?.() ? { groupContinuity: true as const } : {}),
          ...(deps.providerAccess && deps.bindGuestProviderRoute ? { relayModelAccess: true } : {}),
          ...(guest && deps.reshare && (deps.reshare.canUse?.(controller) ?? true) ? { reshareConsent: true } : {}),
          ...(guest && deps.reshare && (deps.reshare.canUse?.(controller) ?? true) ? { reshareBatch: true } : {}),
          managedSkills: { digests: managedSkillDigests },
          ...(cachedSkillDigests ? {
            personalFileCache: {
              digests: cachedSkillDigests.personal,
              ...(Object.keys(cachedSkillDigests.managed).length ? { managedDigests: cachedSkillDigests.managed } : {}),
            },
          } : {}),
        };
        return caps;
      }
      case 'forget':
        if ('directGuest' in request) {
          if (trustOf(controller) !== 'owner') fail('REMOTE_AGENT_INVALID', 'direct guest cleanup requires the owner computer');
          if (!deps.directGuestExecution?.forget) fail('REMOTE_AGENT_INVALID', 'direct guest cleanup is unavailable');
          const peer = providerShareGuestPeer(request.directGuest.shareId, request.directGuest.memberId,
            request.directGuest.guestDeviceId);
          if (!directLocked) return withDirectGuestLock(peer,
            () => handleRequest(controller, request, signal, true), { kind: 'forget',
              key: JSON.stringify([controller, request.directGuest.forgetId, request.directGuest.cleanupEpoch]) });
          const record = (await loadGuestIndex()).get(guestDigest(peer));
          const ownerScopeKey = deps.directGuestExecution.ownerScope();
          if (!ownerScopeKey) fail('REMOTE_AGENT_INVALID', 'direct guest account is unavailable');
          if (!record) {
            if ([...runs.values()].some((run) => run.controller === peer && !run.relayKey)) {
              fail('REMOTE_AGENT_INVALID', 'direct guest cleanup is missing its run index');
            }
            try {
              await fsp.stat(guestHomeFor(guestScopeOf(peer, undefined)));
              fail('REMOTE_AGENT_INVALID', 'direct guest cleanup is missing its home index');
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
            deps.directGuestExecution.forget(controller, peer, request.directGuest.cleanupEpoch);
            return {};
          }
          if (record.controller !== peer || record.relay || record.directOwnerDeviceId !== controller
            || record.directOwnerScopeKey !== ownerScopeKey) {
            fail('REMOTE_AGENT_INVALID', 'direct guest cleanup is not owned by this computer');
          }
          if ((record.cleanupEpoch ?? 0) > request.directGuest.cleanupEpoch) return {};
          if (record.lastDirectForgetId === request.directGuest.forgetId) return {};
          if (!deps.directGuestExecution.forget(controller, peer, request.directGuest.cleanupEpoch, true)) return {};
          await purgeGuests((run) => run.controller === peer && !run.relayKey,
            (item) => item.controller === peer && !item.relay && item.directOwnerDeviceId === controller,
            false, request.directGuest.forgetId, request.directGuest.cleanupEpoch);
        } else {
          await forgetRelay(controller, request.relay);
        }
        return {};
      case 'reshare':
        if (!deps.reshare || trustOf(controller) !== 'guest' || deps.reshare.canUse?.(controller) === false) {
          fail('REMOTE_AGENT_INVALID', 'reshare is only for shared users');
        }
        return deps.reshare.sync(controller, request.entries, request.batch);
      case 'upload': {
        const uploadKey = key(controller, request.uploadId);
        let upload = uploads.get(uploadKey);
        const chunk = Buffer.from(request.data, 'base64');
        if (!upload?.chunks[request.index] && stagedBytes(controller) + chunk.length > MAX_STAGED_BYTES_PER_CONTROLLER) {
          fail('REMOTE_AGENT_BUSY', 'too much staged data');
        }
        if (!upload) {
          const receivedAt = performance.now();
          upload = { controller, chunks: [], bytes: 0, touchedAt: now(), firstChunkAt: receivedAt, lastChunkAt: receivedAt };
          uploads.set(uploadKey, upload);
          ensureSweep();
        }
        if (!upload.chunks[request.index]) {
          upload.chunks[request.index] = chunk;
          upload.bytes += chunk.length;
          upload.lastChunkAt = performance.now();
        }
        upload.touchedAt = now();
        return {};
      }
      case 'open': {
        const openOwner = admission ? admission.owner : deps.captureOwner();
        const existing = runs.get(key(controller, request.runId));
        if (existing) {
          discardPayload(controller, request.payload);
          return {};
        }
        const openTiming = receivedOpen ?? openTimingOf(controller, request.payload);
        const controllerTrust = trustOf(controller);
        const pluginEngine = request.agentKind === REMOTE_AGENT_PLUGIN_ENGINE_KIND;
        if (pluginEngine && !deps.pluginEngines) {
          discardPayload(controller, request.payload);
          fail('REMOTE_AGENT_UNSUPPORTED', 'plugin engines are not available on this computer');
        }
        const guestPluginAllowed = pluginEngine && controllerTrust === 'guest' && deps.pluginEngines?.canUse?.(controller) === true;
        const guestUnsupported = pluginEngine
          ? !guestPluginAllowed
          : (!GUEST_SUPPORTED_AGENTS.has(request.agentKind as RemoteAgentKind)
            || !deps.providerAccess || !deps.bindGuestProviderRoute);
        if (controllerTrust === 'guest' && guestUnsupported) {
          discardPayload(controller, request.payload);
          fail('REMOTE_AGENT_UNSUPPORTED', `${request.agentKind} is not available to shared users on this computer`);
        }
        let guestExecution: Run['guestExecution'];
        try {
          if (controllerTrust === 'guest') guestExecution = deps.captureGuestExecution?.(controller) ?? deps.capturePoolGuestExecution?.(controller);
        } catch (error) {
          discardPayload(controller, request.payload);
          throw error;
        }
        if (!directLocked && controllerTrust === 'guest' && deps.directGuestExecution) {
          const prepared = resolvePayload(controller, request.payload).then(decodeOpenPayload);
          const opening = (async () => withDirectGuestLock(controller, async () => {
            const decoded = await prepared;
            if (!deps.isOwnerCurrent(openOwner) || (guestExecution && !guestExecution.current())) fail('REMOTE_AGENT_UNAVAILABLE', 'direct guest account changed');
            return handleRequest(controller, { ...request, payload: { json: decoded } }, signal, true, undefined, openTiming);
          }, undefined, prepared.then(decoded => !decoded.relay)))();
          void opening.catch(() => undefined);
          try {
            const decoded = await prepared;
            if (!decoded.relay) return await opening;
            if (!deps.isOwnerCurrent(openOwner) || (guestExecution && !guestExecution.current())) fail('REMOTE_AGENT_UNAVAILABLE', 'direct guest account changed');
            return handleRequest(controller, { ...request, payload: { json: decoded } }, signal, true, undefined, openTiming);
          } catch (error) {
            discardPayload(controller, request.payload);
            throw error;
          }
        }
        let payload = decodeOpenPayload('json' in request.payload ? request.payload.json : await resolvePayload(controller, request.payload));
        if (guestExecution && !guestExecution.current()) failProviderNotAllowed();
        const scope = key(controller, payload.sessionId);
        const latest = workerArchiveRuns.get(scope);
        const marker = archiveMarkerPath(scope);
        const onDenied = () => {
          if (!admission || payload.relay || disposed || !deps.isOwnerCurrent(openOwner)
            || !deps.isControllerAuthorized(controller) || trustOf(controller) !== 'owner'
            || workerArchiveRuns.get(scope) !== latest || (latest && !latest.outcome)) return;
          registerArchiveGeneration(scope, { owner: openOwner, runId: request.runId, marker, outcome: 'denied' });
        };
        if (admission) {
          admission.sessionId = payload.sessionId;
          if (latest?.runId === request.runId && latest.outcome !== 'denied' && deps.isOwnerCurrent(latest.owner)) return {};
        }
        if (controllerTrust === 'owner' && payload.relay && !isRelaySessionId(payload.sessionId)) {
          if (!deps.isOwnerCurrent(openOwner) || !deps.isControllerAuthorized(controller)) {
            fail('REMOTE_AGENT_UNAVAILABLE', 'remote control is not allowed');
          }
          await fsp.mkdir(`${marker}.blocked`, { recursive: true, mode: 0o700 });
        }
        const relayKey = payload.relay;
        if (controllerTrust === 'guest' && !relayKey && deps.directGuestExecution?.prepareDelegatedOpen) {
          await safeCall(() => deps.directGuestExecution?.prepareDelegatedOpen?.(controller, payload.sessionId))?.catch(() => undefined);
          if (!deps.isOwnerCurrent(openOwner) || (guestExecution && !guestExecution.current())) fail('REMOTE_AGENT_UNAVAILABLE', 'direct guest account changed');
        }
        const trust: RemoteAgentControllerTrust = relayKey ? 'guest' : controllerTrust;
        if (controllerTrust === 'guest' && !relayKey && deps.directGuestExecution
          && (pluginEngine
            ? deps.directGuestExecution.sessionDelegated(controller, payload.sessionId)
              || !deps.directGuestExecution.sessionAllowed(controller, payload.sessionId)
            : !deps.directGuestExecution.sessionAllowed(controller, payload.sessionId, builtinKindOf(request.agentKind)))) {
          fail('REMOTE_AGENT_INVALID', 'this shared task is not authorized on this computer');
        }
        if (relayKey && (pluginEngine || guestUnsupported)) {
          fail('REMOTE_AGENT_UNSUPPORTED', `${request.agentKind} is not available to shared users on this computer`);
        }
        if (pluginEngine && (payload.virtualWorkspace !== true || !payload.options.providerId
          || (payload.groupAssigned && (controllerTrust !== 'owner' || !!relayKey || !!payload.options.localApplication)))) {
          fail('REMOTE_AGENT_UNSUPPORTED', 'plugin engines only run ordinary tasks of your own computers or direct shares');
        }
        if (pluginEngine && payload.options.localApplication) {
          const { mcpName, hostToolsOnly } = payload.options.localApplication;
          if (trust !== 'owner' || hostToolsOnly !== true
            || deps.pluginEngines?.supportsHostToolsOnly?.(payload.options.providerId!) !== true) {
            fail('REMOTE_AGENT_UNSUPPORTED', 'this plugin engine does not support application tools only for this controller');
          }
          if (payload.mcpServers.length !== 1 || payload.mcpServers[0] !== mcpName) {
            fail('REMOTE_AGENT_INVALID', 'the application must provide exactly its own MCP server');
          }
        }
        const reshareKey = controllerTrust === 'guest' && relayKey ? payload.reshareKey : undefined;
        if (controllerTrust === 'guest' && relayKey && deps.reshare && !deps.reshare.allows(controller, reshareKey)) {
          if (reshareKey) fail('REMOTE_AGENT_RESHARE_NOT_ALLOWED', 'the owner of this computer has not agreed to this user');
          failProviderNotAllowed();
        }
        const rawPersonalForCache = trust === 'owner' && !relayKey ? payload.personal : null;
        if (trust === 'guest') {
          if (payload.virtualWorkspace !== true) {
            fail('REMOTE_AGENT_UNSUPPORTED', 'shared users need the virtual workspace; update Cindy on the other computer');
          }
          payload = sanitizeGuestOpenPayload(payload);
          if (pluginEngine) payload = { ...payload, options: { ...payload.options, fastMode: false } };
          const resumeId = payload.options.resumeSessionId;
          if (resumeId && !(await guestOwnsSession(controller, relayKey, resumeId))) {
            fail('REMOTE_AGENT_INVALID', 'this conversation cannot be resumed on this computer');
          }
        }
        const groupRouted = !pluginEngine && controllerTrust === 'guest' && !relayKey && !payload.groupAssigned
          && !deps.directGuestExecution?.sessionDelegated(controller, payload.sessionId)
          && !!deps.groupRelay;
        const localAccountSwitchOnly = controllerTrust === 'guest' && !relayKey
          && ((pluginEngine && !payload.groupAssigned)
            || (request.agentKind === 'claude-code' && payload.groupAssigned === true && !!deps.canSwitchLocalAccount))
          && !deps.directGuestExecution?.sessionDelegated(controller, payload.sessionId);
        if (payload.requireGroupSwitchToken && (!groupRouted || payload.options.resumeSessionId)) {
          fail('REMOTE_AGENT_INVALID', 'this standby task cannot be handed off on this computer');
        }
        let providerId: string | undefined;
        if (pluginEngine) {
          const engineId = payload.options.providerId;
          if (!engineId || !deps.pluginEngines!.isOffered(engineId, controller, payload.options.model)) {
            onDenied();
            failProviderNotAllowed();
          }
          deps.pluginEngines!.assertBudget?.(engineId, controller);
          providerId = engineId;
        } else if (deps.providerAccess) {
          const runtimeAxes = payload.requireRuntimeSelection && controllerTrust === 'owner'
            ? readRemoteRuntimeAxes({ effort: payload.options.effort ?? null, fastMode: payload.options.fastMode ?? false })
            : undefined;
          const resolved = await deps.providerAccess.resolve(
            builtinKindOf(request.agentKind),
            payload.options.model,
            payload.options.providerId,
            controller,
            payload.sessionId,
            { groupRouting: groupRouted, runtimeAxes },
          );
          if (!resolved) {
            onDenied();
            failProviderNotAllowed();
          }
          providerId = resolved;
          payload = { ...payload, options: { ...payload.options, providerId: resolved } };
        }
        let skillCachePersist: {
          personalFiles: readonly RemoteAgentWireFile[];
          usedPersonalKeys: readonly string[];
          managedSkills?: readonly RemoteAgentWireManagedSkill[];
          managedFiles?: readonly RemoteAgentWireFile[];
          usedManagedCommands: readonly string[];
        } | null = null;
        if (trust !== 'owner' || relayKey) {
          if (payload.personal.cachedBundles?.length) {
            fail('REMOTE_AGENT_INVALID', 'cached personal bundles are only supported for direct owner sessions');
          }
        } else if (rawPersonalForCache) {
          const hydrated = await hydrateSkillCache(controller, payload);
          payload = hydrated.payload;
          skillCachePersist = {
            personalFiles: rawPersonalForCache.files,
            usedPersonalKeys: hydrated.usedPersonalKeys,
            managedSkills: rawPersonalForCache.managedSkills,
            managedFiles: rawPersonalForCache.managedFiles,
            usedManagedCommands: hydrated.usedManagedCommands,
          };
        }
        let relayTo: GroupRelayMember | null = null;
        let groupOpen: 'new' | 'continuation' | undefined;
        let blockedResumeMember: GroupRelayMember | null = null;
        let avoid: string[] = [];
        let reserved: GroupRelayLoad | undefined;
        let assertRelayResumeCurrent: (() => void) | undefined;
        let switchTrace: RelaySwitchTrace | undefined;
        let switchTraceSourceDeviceId: string | undefined;
        const relayResumeToken = payload.groupSwitchToken?.startsWith(RELAY_RESUME_SWITCH_PREFIX) ? payload.groupSwitchToken : undefined;
        if (relayResumeToken && (!groupRouted || !providerId || payload.options.resumeSessionId
          || request.agentKind !== 'claude-code' || payload.requireGroupSwitchToken)) {
          fail('REMOTE_AGENT_INVALID', 'the shared task handoff is no longer available');
        }
        if (groupRouted && deps.groupRelay && providerId) {
          const resumeId = payload.options.resumeSessionId;
          if (resumeId) {
            relayTo = await relayMemberOf(controller, resumeId);
            if (relayTo) groupOpen = 'continuation';
            const targetMember = relayTo ?? localGroupMember(providerId);
            if (deps.groupRelay.isMemberAllowed?.(providerId, targetMember.memberKey) === false) {
              blockedResumeMember = targetMember;
              relayTo = null;
            } else if (!relayTo) {
              reserved = deps.groupRelay.trackRun(providerId, PROVIDER_GROUP_LOCAL_MEMBER_KEY);
            }
          } else {
            const switchExclusion = relayResumeToken ? undefined : takeGroupSwitchToken(
              controller,
              hostSessionIdFor(controller, payload.sessionId),
              payload.groupSwitchToken,
            );
            if (payload.requireGroupSwitchToken && !switchExclusion) {
              fail('REMOTE_AGENT_INVALID', 'the standby task handoff has expired or is no longer authorized');
            }
            avoid = switchExclusion ?? [];
            if (switchExclusion && payload.groupSwitchToken) {
              const confirmed = await deps.directGuestExecution?.switched?.(controller, payload.sessionId,
                payload.groupSwitchToken);
              if (payload.requireGroupSwitchToken && confirmed !== true) {
                fail('REMOTE_AGENT_INVALID', 'the standby task handoff could not be confirmed');
              }
            }
            const credential = payload.groupSwitchToken ? groupSwitchTokens.get(payload.groupSwitchToken) : undefined;
            if (credential && (switchExclusion || relayResumeToken)
              && credential.controller === controller && credential.hostSessionId === hostSessionIdFor(controller, payload.sessionId)) {
              switchTrace = credential.trace?.offer.forOpen(request.runId);
              switchTraceSourceDeviceId = credential.trace?.sourceDeviceId;
            }
            const relayResume = relayResumeToken
              ? await redeemRelayResumeSwitch(controller, payload.sessionId, relayResumeToken, providerId, payload.options.model, signal)
                .catch(error => {
                  switchTrace?.record('redemption', 'rejected', 'invalid-offer', openTiming);
                  throw error;
                })
              : undefined;
            assertRelayResumeCurrent = relayResume?.assertCurrent;
            const plan = relayResume?.plan ?? await deps.groupRelay.plan({
              kind: builtinKindOf(request.agentKind),
              model: payload.options.model,
              providerId,
              exclude: new Set(avoid),
              reserve: true,
              reshareKey: reshareKeyForGuest(controller),
            });
            if (switchTrace) {
              switchTrace.target = plan?.kind === 'member'
                ? plan.agentDeviceId === switchTraceSourceDeviceId ? 'same-device' : 'other-device'
                : plan?.kind === 'unavailable' ? 'none' : 'host-local';
              switchTrace.record('redemption', 'accepted', undefined, openTiming);
            }
            if (plan?.kind === 'unavailable') {
              if (plan.full || plan.usageLimit || plan.cooling) throw providerGroupUnavailableError(plan);
              fail('REMOTE_AGENT_UNAVAILABLE', 'no computer can run this task right now');
            }
            if (plan?.kind === 'member' || plan?.kind === 'local') reserved = plan.load;
            if (plan?.kind === 'member') {
              const { memberKey, agentDeviceId, providerId: memberProviderId, sameAccount } = plan;
              relayTo = { memberKey, agentDeviceId, providerId: memberProviderId, sameAccount };
            }
            if (plan) groupOpen = switchExclusion || relayResume ? 'continuation' : 'new';
          }
        } else if (localAccountSwitchOnly && !payload.options.resumeSessionId && payload.groupSwitchToken) {
          const hostSessionId = hostSessionIdFor(controller, payload.sessionId);
          const entry = groupSwitchTokens.get(payload.groupSwitchToken);
          if (entry && entry.controller === controller && entry.hostSessionId === hostSessionId) {
            groupSwitchTokens.delete(payload.groupSwitchToken);
          }
        }
        if (!relayTo && !blockedResumeMember && !pluginEngine && !deps.isAgentAvailable(builtinKindOf(request.agentKind))) {
          reserved?.release();
          onDenied();
          fail('REMOTE_AGENT_UNSUPPORTED', `${request.agentKind} is not available on this computer`);
        }
        if (guestExecution && !guestExecution.current()) {
          reserved?.release();
          failProviderNotAllowed();
        }
        if (controllerTrust === 'guest' && deps.directGuestExecution?.sessionDelegated(controller, payload.sessionId)) {
          try { await deps.directGuestExecution.acceptDelegated?.(controller, payload.sessionId); }
          catch (error) { reserved?.release(); throw error; }
        }
        if (runs.has(key(controller, request.runId))) {
          reserved?.release();
          return {};
        }
        const assertOpenAllowed = () => {
          assertRelayResumeCurrent?.();
          if (disposed || !deps.isOwnerCurrent(openOwner) || !deps.isControllerAuthorized(controller)
            || (guestExecution && !guestExecution.current()) || trustOf(controller) !== controllerTrust) {
            fail('REMOTE_AGENT_UNAVAILABLE', 'remote agent host is no longer authorized');
          }
          if (controllerTrust === 'guest' && relayKey && deps.reshare && !deps.reshare.allows(controller, reshareKey)) {
            if (reshareKey) fail('REMOTE_AGENT_RESHARE_NOT_ALLOWED', 'the owner of this computer has not agreed to this user');
            failProviderNotAllowed();
          }
          if (controllerTrust === 'guest' && !relayKey && deps.directGuestExecution
            && (pluginEngine
              ? deps.directGuestExecution.sessionDelegated(controller, payload.sessionId)
                || !deps.directGuestExecution.sessionAllowed(controller, payload.sessionId)
              : !deps.directGuestExecution.sessionAllowed(controller, payload.sessionId, builtinKindOf(request.agentKind)))) {
            fail('REMOTE_AGENT_UNAVAILABLE', 'this shared task is no longer authorized');
          }
          if (pluginEngine) {
            if (!providerId || !deps.pluginEngines!.isOffered(providerId, controller, payload.options.model)) {
              failProviderNotAllowed();
            }
            deps.pluginEngines!.assertBudget?.(providerId, controller);
          } else if (providerId && deps.providerAccess && !deps.providerAccess.isAllowed(providerId, controller, payload.options.model, payload.sessionId)) {
            failProviderNotAllowed();
          }
        };
        const archiveMarker = controllerTrust === 'owner' && trust === 'owner' && !groupRouted && !relayTo && !blockedResumeMember
          ? marker
          : undefined;
        let reservation: ReturnType<typeof relayLimits.reserve>;
        let relayMeter: RelayMeter | undefined;
        try {
          if (!pluginEngine && controllerTrust === 'guest' && !relayKey && deps.directGuestExecution
            && !deps.directGuestExecution.sessionDelegated(controller, payload.sessionId)) {
            if (groupOpen) {
              reservation = relayLimits.reserve(deps.directGuestExecution.ownerScope(), controller,
                payload.sessionId, request.agentKind, payload.options.model, relayTo?.sameAccount === true, groupOpen);
            }
            await deps.directGuestExecution.acceptRelay?.(controller, payload.sessionId, !!payload.options.resumeSessionId);
            if (runs.has(key(controller, request.runId))) { reserved?.release(); return {}; }
          }
          assertOpenAllowed();
          await prepareRunCapacity(controller, trust, request.runId, payload, assertOpenAllowed, onDenied, signal);
          if (runs.has(key(controller, request.runId))) { reserved?.release(); return {}; }
          if (archiveMarker) {
            await fsp.mkdir(archiveMarker, { recursive: true, mode: 0o700 }).catch(error => {
              if (error.code !== 'ENOENT') throw error;
              return fsp.mkdir(archiveMarker, { recursive: true, mode: 0o700 });
            });
            if (runs.has(key(controller, request.runId))) {
              await clearArchiveMarker(archiveMarker);
              reserved?.release();
              return {};
            }
          }
          if (skillCachePersist) {
            assertOpenAllowed();
            const isCachePersistAllowed = () => {
              try {
                assertOpenAllowed();
                return true;
              } catch {
                return false;
              }
            };
            await skillCache.store(controllerDir(controller), controller, {
              ...skillCachePersist,
              shouldPersist: isCachePersistAllowed,
            }).catch((error) => {
              deps.log?.warn('remote agent: failed to persist skill cache', { error: String(error) });
            });
            if (runs.has(key(controller, request.runId))) {
              if (archiveMarker) await clearArchiveMarker(archiveMarker);
              reserved?.release();
              return {};
            }
          }
          assertOpenAllowed();
          assertRunCapacity(controller, trust, onDenied);
          relayMeter = reservation?.commit();
        } catch (error) {
          if (archiveMarker) await clearArchiveMarker(archiveMarker).catch(() => undefined);
          reserved?.release();
          throw error;
        } finally {
          reservation?.release();
        }
        const pending = reportingHandshakes.get(key(controller, request.runId));
        const reporting = pending && now() < pending.expires && deps.isOwnerCurrent(pending.owner) ? pending.authorization : undefined;
        if (reporting) reportingHandshakes.delete(key(controller, request.runId));
        const run: Run = {
          archiveMarker, guestExecution, relayMeter,
          reportingReceipt: reporting?.receipt, authorizedUsage: reporting?.record,
          ...(!pluginEngine && trust === 'guest' && deps.groupRelay && providerId ? { groupProviderId: providerId } : {}),
          ...(groupRouted ? { groupRouted: true } : {}),
          id: request.runId,
          ...(switchTrace ? { switchTrace, switchTraceSourceDeviceId } : {}),
          sessionId: payload.sessionId,
          ...(payload.options.resumeSessionId ? { resumeSessionId: payload.options.resumeSessionId } : {}),
          authorizedModel: payload.options.model,
          ...(trust === 'owner' && payload.options.subscriptionReservePercent
            ? { controllerReservePercent: payload.options.subscriptionReservePercent }
            : {}),
          acceptsImageDeliveryReceipts: payload.acceptsImageDeliveryReceipts === true,
          acceptsNativeHistoryBackup: payload.acceptsNativeHistoryBackup === true && trust === 'owner'
            && request.agentKind === 'pi' && !relayKey && !payload.options.localApplication && !!deps.nativeHistory,
          controller,
          trust,
          ...(relayKey ? { relayKey } : {}),
          ...(reshareKey ? { reshareKey } : {}),
          owner: deps.captureOwner(),
          kind: request.agentKind,
          log: new EventLog(REMOTE_AGENT_HOST_UNREAD_BYTES),
          lastReadAt: now(),
          activeAt: now(),
          closing: false,
          attachmentsDir: path.join(deps.runsRoot, 'attachments', controllerDir(controller), request.runId),
          pending: new Map(),
          calls: new Map(),
          pushSeq: new Set(),
          pushParts: new Map(),
          ...(providerId ? { providerId } : {}),
          ...(groupRouted && payload.acceptsGroupSwitch === true ? { acceptsGroupSwitch: true } : {}),
          ...(localAccountSwitchOnly && payload.acceptsGroupSwitch === true ? { localAccountSwitchOnly: true } : {}),
          ...(reserved && !relayTo ? { groupLoad: reserved } : {}),
        };
        registerArchiveGeneration(scope, archiveMarker && run.trust === 'owner' && !run.relayKey
          ? { owner: run.owner, runId: run.id, marker: archiveMarker } : undefined);
        if (groupRouted && !relayResumeToken) {
          const round = groupSwitchRounds.get(key(controller, hostSessionIdFor(controller, payload.sessionId)));
          if (round?.relayResumeSwitch) round.relayResumeSwitch.superseded = true;
        }
        runs.set(key(controller, request.runId), run);
        startingRuns.add(run);
        ensureSweep();
        deps.log?.info('remote agent run opened', { runId: run.id, agent: run.kind, ...(relayTo ? { relayed: true } : {}) });
        if (groupRouted && payload.options.resumeSessionId) run.groupResumed = true;
        if (blockedResumeMember) {
          const member = blockedResumeMember;
          run.hostSessionId = hostSessionIdFor(controller, payload.sessionId);
          const blockedError = new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] the assigned provider group member is paused or no longer available');
          const starting = (async () => {
            await offerSwitchAfterStartFailure(run, member, blockedError, payload.options.model);
            if (run.closing) return;
            append(run, { t: 'start-failed', error: relayErrorInfoFrom(blockedError) });
            await finishRun(run, 'start-failed', 'navigation', false);
          })().finally(() => { startingRuns.delete(run); });
          runStarts.set(run, starting);
          void starting;
        } else if (relayTo) {
          const member = relayTo;
          run.hostSessionId = hostSessionIdFor(controller, payload.sessionId);
          run.imageDeliveryEpoch = payload.imageDeliveryEpoch;
          const load = reserved;
          const starting = recordGuestSession(controller, undefined, run.hostSessionId, [])
            .then(() => startRelay(run, payload, member, {
              fresh: !payload.options.resumeSessionId, assertRelayResumeCurrent, avoid, ...(load ? { load } : {}),
            }))
            .catch(async (error) => {
              load?.release();
              append(run, { t: 'start-failed', error: relayErrorInfoFrom(error) });
              await finishRun(run, 'start-failed', 'navigation', false);
            }).finally(() => { startingRuns.delete(run); });
          runStarts.set(run, starting);
          void starting;
        } else {
          if (groupRouted && !payload.options.resumeSessionId && !relayResumeToken) run.groupFreshStart = { avoid };
          const starting = startRun(run, payload, assertRelayResumeCurrent).finally(() => { startingRuns.delete(run); });
          runStarts.set(run, starting);
          void starting;
        }
        return {};
      }
      case 'call': {
        const run = requireRun(controller, request.runId);
        if (run.closing) fail('REMOTE_AGENT_EXPIRED', 'task has ended');
        if (run.calls.has(request.callId)) {
          discardPayload(controller, request.payload);
          return {};
        }
        run.calls.set(request.callId, 'running');
        if (request.method === 'abort' && run.standbyAdmission) run.standbyAdmission.cancelled = true;
        if (request.method === 'send' || request.method === 'abort' || request.method === 'compactSession'
          || request.method === 'commitRewindFiles' || request.method === 'setModel') {
          run.nativeHistoryCheckpoint = undefined;
        }
        run.activeAt = now();
        void call(run, request.callId, request.method, request.payload);
        return {};
      }
      case 'poll':
        return poll(controller, request.runs, request.waitMs ?? REMOTE_AGENT_READ_WAIT_MS, signal, request.maxBytes);
      case 'reply': {
        const run = requireRun(controller, request.runId);
        const pending = run.pending.get(request.requestId);
        if (!pending) {
          discardPayload(controller, request.payload);
          return {};
        }
        const reply = parseRemoteAgentReply(await resolvePayload(controller, request.payload));
        run.pending.delete(request.requestId);
        run.activeAt = now();
        pending.resolve(reply);
        return {};
      }
      case 'push': {
        const run = requireRun(controller, request.runId);
        if (request.hold) run.activeAt = run.heldAt = now();
        if (run.pushSeq.has(request.seq)) return {};
        run.pushSeq.add(request.seq);
        run.activeAt = now();
        if (run.pushSeq.size > 1024) run.pushSeq.delete(run.pushSeq.values().next().value as number);
        const relay = run.relay;
        if (relay) {
          const frames = request.frames.flatMap((frame) => {
            const connId = relayMemberConnId(relay.attempt, frame.connId);
            return connId ? [{ ...frame, connId }] : [];
          });
          if (frames.length) {
            const queuedAt = now();
            relay.pushChain = relay.pushChain
              .then(async () => {
                const startedAt = now();
                await relay.client.push(frames);
                const waitMs = startedAt - queuedAt;
                const pushMs = now() - startedAt;
                if (waitMs + pushMs >= RELAY_SLOW_PUSH_MS && !relay.slowPushLogged) {
                  relay.slowPushLogged = true;
                  deps.log?.warn('remote agent relay push slow', { runId: run.id, waitMs, pushMs, frames: frames.length });
                }
              })
              .catch((error) => {
                deps.log?.warn('remote agent relay push failed', { runId: run.id, error: String(error) });
                for (const frame of frames) append(run, { t: 'ws', connId: relayConnId(relay.attempt, frame.connId), kind: 'close' });
                void relay.client.push(frames.map((frame) => ({ connId: frame.connId, kind: 'close' as const }))).catch(() => undefined);
              });
          }
          return {};
        }
        for (const frame of request.frames) {
          if (frame.kind === 'message' && frame.data !== undefined) {
            const joined = (run.pushParts.get(frame.connId) ?? '') + frame.data;
            if (frame.more) {
              if (joined.length > REMOTE_AGENT_MAX_PAYLOAD_BYTES) {
                run.pushParts.delete(frame.connId);
                run.execStartupBatches?.delete(frame.connId);
                run.tunnel?.closeWs(frame.connId);
              } else run.pushParts.set(frame.connId, joined);
              continue;
            }
            run.pushParts.delete(frame.connId);
            if (!run.execStartupBatches?.get(frame.connId)?.response(joined)) run.tunnel?.sendWs(frame.connId, joined);
          } else {
            run.pushParts.delete(frame.connId);
            run.execStartupBatches?.delete(frame.connId);
            run.tunnel?.closeWs(frame.connId);
          }
        }
        return {};
      }
      case 'close': {
        const run = runs.get(key(controller, request.runId));
        if (!run) return {};
        await finishRun(run, request.mode === 'detach' ? 'detached' : 'closed', request.reason, true, false, request.mode);
        return {};
      }
    }
  }

  void scheduleForgetRetry();

  return {
    handle,
    issueDirectGroupSwitchToken(controller: string, sessionId: string, exclude: ReadonlySet<string>, retryAccount = false): string | null {
      const peer = parseProviderSharePeer(controller);
      if (disposed || peer?.role !== 'guest' || !deps.isControllerAuthorized(controller)
        || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) || exclude.size === 0 || exclude.size > 32) return null;
      const hostSessionId = hostSessionIdFor(controller, sessionId);
      const roundKey = key(controller, hostSessionId);
      const previous = groupSwitchRounds.get(roundKey);
      const activeRound = previous && now() - previous.at <= GROUP_SWITCH_ROUND_MS ? previous : undefined;
      const earlier = new Set(activeRound?.tried);
      if (retryAccount && [...exclude].some(member => earlier.has(member))) return null;
      const tried = new Set([...earlier, ...exclude]);
      if (tried.size > 32) return null;
      groupSwitchRounds.set(roundKey, { tried, at: now(), relayResumeSwitch: activeRound?.relayResumeSwitch });
      return issueGroupSwitchTokenFor(controller, hostSessionId, retryAccount ? earlier : tried);
    },
    limitUsage(): RemoteAgentLimitUsage {
      const counts = [...usageByDevice(deps.readLimits?.() ?? DEFAULT_REMOTE_AGENT_LIMITS, 'guest').values()];
      return { total: counts.reduce((sum, count) => sum + count, 0), devices: counts.length, largestDevice: Math.max(0, ...counts) };
    },
    resolveClaudeSessionId(sdkSessionId: string): string | null {
      if (disposed || !sdkSessionId || sdkSessionId === '<pending>') return null;
      for (const run of runs.values()) {
        if (
          run.kind !== 'claude-code'
          || run.trust !== 'owner'
          || run.closing
          || run.closedAt !== undefined
          || run.relay
          || run.handle?.requestSessionId !== sdkSessionId
        ) continue;
        if (!deps.isOwnerCurrent(run.owner)) return null;
        return run.hostSessionId ?? null;
      }
      return null;
    },
    async abortAll(reason: RemoteAgentTeardownReason = 'navigation'): Promise<void> {
      textJobs.cancel(() => true);
      await Promise.all([...runs.values()].map((run) => finishForHostStop(run, reason)));
    },
    async revalidateModelAccess(): Promise<void> {
      textJobs.revalidate();
      await Promise.all([...runs.values()]
        .filter(run => (run.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND
          ? !run.providerId || !deps.pluginEngines?.isOffered(run.providerId, run.controller, currentPluginEngineModel(run))
          : run.relay && !run.relay.modelAccess && run.providerId
            && deps.providerAccess?.restricted?.(run.providerId, run.controller, run.sessionId)))
        .map(run => finishRun(run, 'access-revoked', 'navigation')));
    },
    async abortControllers(match: (controller: string) => boolean): Promise<void> {
      textJobs.cancel(match);
      await Promise.all([...runs.values()]
        .filter((run) => match(run.controller))
        .map((run) => finishRun(run, 'access-revoked', 'navigation')));
    },
    async abortSessions(sessions: ReadonlyMap<string, ReadonlySet<string>>): Promise<void> {
      await Promise.all([...runs.values()]
        .filter(run => run.trust === 'guest' && run.sessionId !== undefined && sessions.get(run.controller)?.has(run.sessionId))
        .map((run) => finishRun(run, 'access-revoked', 'navigation')));
    },
    async abortReshare(match: (controller: string) => boolean, reshareKey: string): Promise<void> {
      await Promise.all([...runs.values()]
        .filter((run) => run.reshareKey === reshareKey && match(run.controller))
        .map((run) => finishRun(run, 'access-revoked', 'navigation')));
    },
    async purgeControllers(match: (controller: string) => boolean, requireComplete = false, guard?: () => void): Promise<void> {
      textJobs.cancel(match);
      await purgeGuests((run) => match(run.controller), (record) => match(record.controller), true,
        undefined, undefined, requireComplete, guard);
    },
    activeControllers(): string[] {
      return [...runs.values()].filter((run) => run.closedAt === undefined && !run.closing).map((run) => run.controller);
    },
    activeGuestScopes(): { guestDirs: Set<string>; nativeIds: Set<string> } {
      const guestDirs = new Set<string>();
      const nativeIds = new Set<string>();
      for (const run of runs.values()) {
        if (run.closedAt !== undefined && !startingRuns.has(run)) continue;
        guestDirs.add(controllerDir(guestScopeOf(run.controller, run.relayKey)));
        if (typeof run.resumeSessionId === 'string' && run.resumeSessionId) nativeIds.add(run.resumeSessionId);
        if (typeof run.handle?.id === 'string' && run.handle.id) nativeIds.add(run.handle.id);
        if (typeof run.handle?.requestSessionId === 'string' && run.handle.requestSessionId) {
          nativeIds.add(run.handle.requestSessionId);
        }
        if (typeof run.sessionId === 'string' && run.sessionId) nativeIds.add(run.sessionId);
        if (typeof run.hostSessionId === 'string' && run.hostSessionId) nativeIds.add(run.hostSessionId);
      }
      return { guestDirs, nativeIds };
    },
    withGuestHomeLock,
    turnRunningControllers(): string[] {
      return [...runs.values()]
        .filter((run) => run.closedAt === undefined && !run.closing)
        .filter((run) => (run.relay
          ? run.relay.turnRunning
          : (safeCall(run.handle?.isTurnRunning?.bind(run.handle)) ?? run.turnRunning) === true))
        .map((run) => run.controller);
    },
    turnRunningProviders(): string[] {
      return [...runs.values()]
        .filter((run) => run.closedAt === undefined && !run.relay && run.providerId)
        .filter((run) => run.standbyTurn?.countsLocally
          || (!run.closing && (safeCall(run.handle?.isTurnRunning?.bind(run.handle)) ?? run.turnRunning) === true))
        .map((run) => run.providerId!);
    },
    runCount(): number {
      return [...runs.values()].filter((run) => run.closedAt === undefined).length;
    },
    maintenanceActiveCount(): number {
      return [...runs.values()].filter((run) => run.closedAt === undefined).length
        + runDisposals.size
        + pendingStandbyCompletions.size
        + textJobs.activeCount()
        + sharedImageJobs.activeCount()
        + remoteDecisionJobs.activeCount()
        + utilityTextJobs.activeCount();
    },
    dispose(): Promise<void> {
      if (disposal) return disposal;
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
      disposed = true;
      memoryReclaimInFlight.clear();
      memorySampler.dispose();
      textJobs.cancel(() => true);
      sharedImageJobs.dispose();
      remoteDecisionJobs.dispose();
      utilityTextJobs.dispose();
      pendingStandbyCompletions.clear();
      if (forgetRetryTimer) clearTimeout(forgetRetryTimer);
      forgetRetryTimer = null;
      const stopping = [...runs.values()].map(run =>
        finishForHostStop(run, 'app-quit').then(() => disposeRun(run)),
      );
      disposal = Promise.allSettled([...stopping, ...runDisposals.values()]).then(async results => {
        unconfirmedNativeStops.clear();
        await guestIndexWrite;
        await workspaceLayouts.flush();
        if (guestIndexStaleTmpCleanup) await guestIndexStaleTmpCleanup;
        for (const result of results) {
          if (result.status === 'rejected') deps.log?.warn('remote agent disposal failed', { error: String(result.reason) });
        }
      });
      return disposal;
    },
  };
}

export type RemoteAgentHost = ReturnType<typeof createRemoteAgentHost>;
