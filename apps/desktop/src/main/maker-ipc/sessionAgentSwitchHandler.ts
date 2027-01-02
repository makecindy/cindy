import { randomUUID } from 'node:crypto';
import type { AgentSwitchWriteAdmission } from '../localDb/agentSwitchRows.js';
import { parseSessionModelChoice, type createSessionModelChoiceStore, type SessionModelChoiceCommit } from '../localDb/sessionModelChoice.js';
import { clearCodexSourceReselection } from '../subscription-accounts/codexSourceReselection.js';
import { parseScheduledModelBaseline, type ScheduledBaselinePermissionMode } from '../../shared/scheduledModelBaseline.js';
import type { AgentInputProjection } from '../../shared/agentInputQueue.js';

import { CredentialModeSwitchBusyError } from '../maker-host/credentialSwitchError.js';
import { PROVIDER_GROUP_SUPERSEDED_ERROR } from '../provider-group/failurePolicy.js';
import { lookupContextCapability, type AgentKind, type ContextSessionType, type EngineKind } from '@cindy/maker-core';
import {
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  isSharedTaskPeer,
  parseProviderSharePeer,
} from '@cindy/device-link';
import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { modelSwitchNamesSuffix, readModelSwitchNames } from '../../shared/modelSwitchNames.js';
import { modelGroupCandidateAccountId, modelGroupCandidateKey } from '../../shared/modelGroups.js';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { deviceLinkInvokeControllerSupports, getDeviceLinkInvokeContext, isDeviceLinkInvoke, readDeviceLinkModelSelectionOrigin, runOutsideDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { isContextUsageUnknownError } from './contextUsageUnknownError.js';
import { parseOrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import type { BatchPermissionExpectation } from '../../shared/batchPermission.js';
import { parseBatchPermissionExpectation, type BatchPermissionGuard } from './sessionBatchPermissionCore.js';
import { createSharedTaskPendingSelectionGuard, createSharedTaskSettingGuard } from './sharedTaskSetting.js';

import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import {
  buildHandoff,
  buildUserReplayHandoff,
  findTrailingRefusedUserClientId,
  hasTrailingSafetyRefusal,
  resolvePluginHandoffMaxUtf8Bytes,
  shouldDowngradeParkedToFresh,
  type BuildHandoffOptions,
  type UserReplayHandoff,
  type UserReplayTarget,
  type HandoffCoverage,
  type DbAgentKind,
  type HandoffSourceMessage,
} from './agentHandoff.js';
import {
  bindModelGroupSession, cancelPendingModelGroupAlignment, linkModelGroupManualChoice, matchingModelGroupBinding, readModelGroupSessionBinding,
  targetMatchesPickedKey, unbindModelGroupSession, type PendingModelGroupTarget,
} from '../model-groups/sessionBindings.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { redactLocalPathText } from './coldPiRehydrationFailure.js';
import { shouldApplyExclusiveProviderRerouteLive } from '../maker-host/model-route-guard-catalog.js';
import {
  dbToMakerAgentKind,
  dbToMakerEngineKind,
  isPluginEngineKind,
  makerToDbAgentKind,
  makerToDbEngineKind,
  normalizeDbAgentKind,
  normalizeDbEngineKind,
  type DbEngineKind,
} from '../../shared/agentKindConversion.js';
import {
  cancelPendingSessionRuntimeMutation,
  captureSessionRuntimeOverrideCleanup,
  getPendingSessionRuntimeMutation,
  recordSessionRuntimeRouteChange,
  sanitizeRouteChangeReason,
  type SessionRuntimeRouteChangeActor,
  type SessionRuntimeRouteChangeAttribution,
} from './sessionRuntimeControl.js';
import { isPluginEngineSwitchSourceAllowed, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { decideProviderGroupFailure, providerGroupFailureSignals } from '../provider-group/failurePolicy.js';
import {
  assertWorkingDirReadyForSwitch,
  isWorkingDirectoryNotReadyError,
  type SwitchWorkingDirPreflight,
} from './workingDirectoryPreflight.js';

function throwIfAgentSwitchAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('agent switch aborted');
  }
}

async function readBeforeAgentSwitch<T>(value: T | PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return value;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([value, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

function isSwitchTargetUnavailable(error: unknown): boolean {
  const decision = decideProviderGroupFailure(providerGroupFailureSignals(error), 'target');
  return decision.action === 'switch' && decision.cause === 'unavailable';
}

const AGENT_SWITCH_LINK_CLOSE_CODES = new Set([
  'DEVICE_OFFLINE',
  'INVOKE_TIMEOUT',
  'DEVICE_UNRESPONSIVE',
  'NOT_CONNECTED',
  'LINK_NOT_OPEN',
  'PEER_RESET',
  'BACKPRESSURE',
  'DEVICE_LINK_DEVICE_OFFLINE',
  'DEVICE_LINK_TIMEOUT',
  'DEVICE_LINK_DEVICE_UNRESPONSIVE',
  'DEVICE_LINK_NOT_CONNECTED',
  'DEVICE_LINK_BUSY',
]);

function agentSwitchLinkCloseErrorCode(error: unknown): string | null {
  const tokens = new Set<string>();
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code) tokens.add(code);
  const message = error instanceof Error ? error.message : String(error ?? '');
  for (const match of message.matchAll(/\[([A-Z_]+)\]/g)) tokens.add(match[1]!);
  for (const token of tokens) {
    if (AGENT_SWITCH_LINK_CLOSE_CODES.has(token)) return token;
  }
  return null;
}

export interface ParkedEngineSessionRef {
  sdkSessionId: string;
  watermarkCreatedAt: number;
  watermarkRowid: number;
  parkedContextTokens?: number | null;
  parkedProviderId?: string | null;
  parkedNativeResumeSupported?: boolean;
}

interface HandoffHistoryPage {
  messages: HandoffSourceMessage[];
  truncated: boolean;
  overflowCursor?: { createdAt: number; rowid: number };
}

export type HandoffHistoryPageResult = HandoffSourceMessage[] | HandoffHistoryPage;

function normalizeHandoffHistoryResult(
  result: HandoffHistoryPageResult,
): HandoffHistoryPage {
  return Array.isArray(result)
    ? { messages: result, truncated: false }
    : result;
}

function resolveHandoffSessionType(row: Pick<AgentSwitchSessionRow, 'source' | 'remoteHostId' | 'orcaRole'>): ContextSessionType {
  if (row.source === 'review') return 'review';
  if (row.remoteHostId) return 'remote-ssh';
  if (row.orcaRole === 'worker') return 'orca-worker';
  if (row.orcaRole === 'lead') return 'orca-lead';
  return 'ordinary';
}

function resolveTargetHasCindyHelper(
  deps: Pick<MakerSessionAgentSwitchHandlerDeps, 'hasCindyHelper'>,
  row: Pick<AgentSwitchSessionRow, 'id' | 'source' | 'remoteHostId' | 'orcaRole'>,
  targetAgentKind: EngineKind,
  providerId: string | null,
): boolean {
  const capability = lookupContextCapability(targetAgentKind, resolveHandoffSessionType(row));
  if (capability.hasCindyHelper === 'no') return false;
  if (capability.hasCindyHelper === 'yes') return true;
  const runtimeAnswer = deps.hasCindyHelper?.(row.id, { agentKind: targetAgentKind, providerId });
  return runtimeAnswer !== false;
}

export const GROUP_RELOCATION_COMMIT_NOTES = Object.freeze({
  port: 'Only provider-group relocations use groupRelocationCommit; without it the row and boundary keep their separate desktop writes.',
  atomic: 'The route row and the agent_switch boundary commit together, so a failed boundary write fails the move and leaves the source member in place.',
  reload: 'The pending handoff cache is reloaded right after the commit attempt, even when it throws, so an earlier empty peek cannot hide the committed handoff.',
  probe: 'The quota native-resume probe writes the row before the boundary and restores it later, so the atomic path does not use it.',
  modelChoice: 'Provider group relocation with an atomic boundary does not take a model choice commit',
  generationReader: 'Provider group relocation with an atomic boundary needs the pending handoff generation reader',
  history: 'Session history changed during agent relocation',
  clear: 'The commit checks the history generation before the transaction and inside it, and reloads the handoff cache only while that generation still holds, so a clear during the move keeps its seal and the old summary does not come back.',
});

export function toDbAgentKind(kind: AgentKind): DbAgentKind {
  return makerToDbAgentKind(kind);
}

export function toMakerAgentKind(dbKind: string): AgentKind {
  return dbToMakerAgentKind(dbKind);
}

const PLUGIN_ENGINE_FALLBACK_LABEL = 'plugin';

export function agentEngineLabel(dbKind: DbEngineKind): string {
  if (dbKind === 'codex') return 'Codex';
  if (dbKind === 'pi') return 'Pi';
  if (dbKind === 'acp') return PLUGIN_ENGINE_FALLBACK_LABEL;
  return 'Claude Code';
}

export interface AgentSwitchBoundaryContent {
  fromAgentKind: DbEngineKind;
  toAgentKind: DbEngineKind;
  fromModel: string | null;
  toModel: string | null;
  fromProviderId?: string | null;
  toProviderId?: string | null;
  fromSdkSessionId: string | null;
  toSdkSessionId?: string;
  fromContextTokens?: number | null;
  fromNativeResumeSupported?: boolean;
  parkedReplayWatermark?: { sdkSessionId: string; createdAt: number; rowid: number; contextTokens?: number | null };
  handoff: string;
  accountReplay?: UserReplayHandoff;
  handoffCoverage?: HandoffCoverage;
  handoffChars?: number;
  handoffTokens?: number;
  handoffWorkLedgerCount?: number;
  parkedDowngradedToFresh?: boolean;
  resumed?: boolean;
  consumed?: boolean;
  fromAgentDeviceId?: string | null;
  toAgentDeviceId?: string | null;
  fromAgentDeviceName?: string | null;
  toAgentDeviceName?: string | null;
  switchReason?: 'quota-rebalance';
  nativeHistory?: 'restored' | 'fallback';
  fromEngineName?: string;
  toEngineName?: string;
  refusedTurnClientId?: string;
  attribution?: {
    at: string;
    by: SessionRuntimeRouteChangeActor;
    reason: string | null;
  };
}

const NATIVE_RELOCATION_NOTE = '[Session location changed] Your native conversation history was restored on another computer. '
  + 'Continue the current task. Use the current environment and tools for file paths and running processes; '
  + 'historical machine-local paths and process handles may no longer apply.';

function nativeRelocationHandoff(pending: string | null | undefined): string {
  if (!pending) return NATIVE_RELOCATION_NOTE;
  return pending.startsWith(NATIVE_RELOCATION_NOTE) ? pending : `${NATIVE_RELOCATION_NOTE}\n\n${pending}`;
}

export interface AgentSwitchSessionRow {
  id: string;
  agentKind: string;
  model: string | null;
  providerId: string | null;
  effort?: string | null;
  status: string;
  remoteHostId: string | null;
  orcaRole: string | null;
  orcaRemoteLead?: string | null;
  sdkSessionId: string | null;
  contextTokens?: number | null;
  planModeEnabled?: boolean | null;
  workingDir?: string | null;
  source?: string | null;
  agentDeviceId?: string | null;
  permissionMode?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  scheduledModelBaseline?: string | null;
}

const AGENT_DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

interface AdmittedPluginEngineTarget {
  model: string;
  effort: string;
  fastMode: boolean | 'ultrafast';
  permissionMode: string;
  engineName: string;
}

export interface MakerSessionAgentSwitchHandlerDeps {
  createBatchGuard?(event: unknown, sessionId: string, expected: BatchPermissionExpectation): BatchPermissionGuard;
  enableFailedSwitchWithdrawal?: boolean;
  resolveBuiltinPermissionMode?(agent: AgentKind, mode: ScheduledBaselinePermissionMode): ScheduledBaselinePermissionMode;
  resolveProviderGroupTarget?(
    sessionId: string,
    target: {
      agentKind: 'claude-code' | 'codex' | 'pi';
      model: string;
      providerId: string | null;
      agentDeviceId: string | null;
      current: { agentDeviceId: string | null; providerId: string | null };
    },
  ): Promise<{
    agentDeviceId: string | null;
    providerId: string | null;
    commitBinding?: () => Promise<void>;
  } | null>;
  clearProviderGroupBinding?(
    sessionId: string,
    options?: { keepLocalBinding?: { agentDeviceId: string | null; providerId: string } },
  ): Promise<void>;
  selectSameAgentModel?(
    sessionId: string,
    intent: PendingAgentSwitchIntent,
    applyNow: boolean,
    assertSelectionCurrent?: () => void,
    beforeMutation?: () => Promise<void>,
    pendingSelectionAccess?: ReturnType<typeof createSharedTaskPendingSelectionGuard>,
    nextInputChars?: number,
  ): Promise<{ deferred: boolean; superseded?: boolean; deferForAccountHandoff?: true; commitSubscriptionHandoff?: () => boolean }>;
  withSessionLock?<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
  cancelPendingRemoteStart?(sessionId: string, reason?: Error): void;
  canSwitchCompletedAutomationSession?(sessionId: string, returningToBuiltin: boolean): Promise<boolean>;
  assertModelRouteUsable?(
    agent: 'claude-code' | 'codex' | 'pi',
    model: string,
    providerId: string | null,
    sessionId?: string,
    targetAgentDeviceId?: string | null,
    remoteHostId?: string | null,
  ): Promise<string | undefined>;
  assertStoredLocalModelAvailable?(agent: AgentKind, model: string, providerId: string | null | undefined): Promise<void>;
  assertAgentDeviceRouteUsable?(
    deviceId: string,
    agent: 'claude-code' | 'codex' | 'pi',
    model: string,
    providerId: string | null,
    options?: { live: true },
  ): Promise<number | null | void>;
  describeAgentDevice?(deviceId: string | null): string | null;
  admitPluginEngineTarget?(target: {
    providerId: string;
    model: string;
    effort?: unknown;
    fastMode?: unknown;
    carriedFastMode?: unknown;
    permissionMode?: string | null;
  }): AdmittedPluginEngineTarget | Promise<AdmittedPluginEngineTarget>;
  admitRemotePluginEngineTarget?(
    deviceId: string,
    target: {
      providerId: string;
      model: string;
      effort?: unknown;
      fastMode?: unknown;
      carriedFastMode?: unknown;
      permissionMode?: string | null;
    },
  ): Promise<AdmittedPluginEngineTarget>;
  describePluginEngine?(providerId: string | null): string | null;
  getSessionRow(sessionId: string): Promise<AgentSwitchSessionRow | null>;
  getLiveSession(sessionId: string): {
    isTurnRunning(): boolean;
    sdkSessionId?: string;
    hasStartedClosing?(): boolean;
    canResumeAfterClose?(): boolean;
    getUsageSnapshot?(): { contextTokens: number; contextWindow: number };
  } | null | undefined;
  hasCindyHelper?(sessionId: string, target: { agentKind: EngineKind; providerId: string | null }): boolean | undefined;
  readOwnerGeneration?(): number;
  resolveHandoffWindow?(input: {
    sessionId: string; agent: 'claude-code' | 'codex' | 'pi'; model: string;
    providerId: string | null; agentDeviceId: string | null;
  }): Promise<number | null>;
  resolveLocalPluginHandoffWindow?(providerId: string, modelId: string): number | null;
  resolveLocalPluginResumeSupport?(providerId: string): boolean | null;
  listCompanionSessionIds?(sessionId: string): Promise<{ sessionIds: string[]; chatsTruncated: boolean } | undefined>;
  relocateNativeHistory?(input: {
    sessionId: string; kind: 'claude-code' | 'codex' | 'pi'; nativeId: string; workingDir: string;
    providerId?: string | null;
    fromDevice: string | null; toDevice: string | null; assertCurrent(): void;
    onProgress?: () => void;
  }): Promise<string | null>;
  closeSession(sessionId: string): Promise<void>;
  listMessagesForHandoff(
    sessionId: string,
    after?: { createdAt: number; rowid: number },
  ): Promise<HandoffHistoryPageResult>;
  findParkedEngineSession?(
    sessionId: string,
    targetDbKind: DbEngineKind,
    fromAgentDeviceId: string | null,
    targetProviderId?: string | null,
  ): Promise<ParkedEngineSessionRef | null>;
  applyAgentSwitchToDb(
    sessionId: string,
    patch: {
      agentKind: DbEngineKind;
      model: string;
      providerId: string | null | undefined;
      sdkSessionId?: string | null;
      contextTokens?: number;
      effort?: string;
      fastMode?: boolean | 'ultrafast';
      agentDeviceId?: string | null;
      permissionMode?: string;
    },
    modelChoiceCommit?: SessionModelChoiceCommit,
    admission?: AgentSwitchWriteAdmission,
  ): Promise<void>;
  setSessionProvider(sessionId: string, providerId: string | null): void;
  supersedePendingCredentialSwitch?(sessionId: string): void;
  projectDeferredCredentialSwitchIntent?(sessionId: string): PublicAgentSwitchIntent | null;
  insertBoundaryMessage(sessionId: string, content: AgentSwitchBoundaryContent, publication?: {
    beforePublish(): void;
    onPublished(): void;
  }, admission?: AgentSwitchWriteAdmission): Promise<string>;
  applyResumeFallbackAtomically(
    sessionId: string,
    clientId: string,
    content: AgentSwitchBoundaryContent,
    admission?: AgentSwitchWriteAdmission,
  ): Promise<void>;
  groupRelocationCommit?: {
    apply(
      sessionId: string,
      patch: Parameters<MakerSessionAgentSwitchHandlerDeps['applyAgentSwitchToDb']>[1],
      content: AgentSwitchBoundaryContent,
      admission?: AgentSwitchWriteAdmission,
    ): Promise<string>;
    reloadPendingHandoff(sessionId: string): void;
  };
  setPendingHandoff(
    sessionId: string,
    handoff: string,
    expectedGeneration?: number,
    replay?: UserReplayHandoff,
    opts?: { cleanSafetyRebuild?: boolean },
  ): void;
  readPendingHandoffGeneration?(sessionId: string): number;
  peekPendingHandoff?(sessionId: string): Promise<string | null>;
  hasCleanSafetyRebuild?(sessionId: string): boolean;
  rememberThinkingIntent?(input: {
    agentKind: AgentKind;
    providerId: string | null;
    model: string;
    thinking: boolean;
  }): void;
  prepareWorkingDirForStart?: SwitchWorkingDirPreflight;
  bootstrapSwitchedSession(sessionId: string, opts?: { thinkingEnabled?: boolean; nativeHistoryResume?: boolean; assertCurrent?: () => void; preferFallbackOnMissing?: boolean }): Promise<void>;
  withCloseSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  pendingSwitches?: PendingAgentSwitchRegistry;
  onPendingSwitchChanged?(
    sessionId: string,
    intent: PublicAgentSwitchIntent | null,
    runtimeOptions?: { preserveEffective?: boolean },
  ): void;
  onUserRouteSelectionLanded?(sessionId: string): void | Promise<void>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

export interface SessionAgentSwitchResult {
  switched: boolean;
  agentKind: EngineKind;
  model: string;
  engineReady: boolean;
  bootstrapError?: string;
  deferred?: boolean;
  retryPending?: boolean;
  sameEngineRevision?: number;
  pendingSwitchRevision?: number;
  sameEngineSuperseded?: boolean;
}

export interface PendingAgentSwitchIntent {
  preparation?: 'preparing' | 'failed';
  preparationError?: string;
  runtimeSource?: 'agent';
  configStaged?: boolean;
  cindyAutoRelocation?: { fromProviderId: string; targetProviderId: string };
  persistedModelChoice?: string;
  modelChoiceCommit?: SessionModelChoiceCommit;
  rememberRemoteSelection?: true;
  rememberLocalSelection?: true;
  rememberAgentSelection?: { targetAgentDeviceId: string | null };
  blockedLocalInputClientId?: string;
  sameAgentSelection?: boolean;
  reselectBuiltinCodexSource?: true;
  requiresModelReselection?: true;
  reselectionModelNames?: ReturnType<typeof readModelSwitchNames>;
  reselectionFailureCode?: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' | 'MODEL_CONTEXT_USAGE_UNKNOWN' | 'MODEL_SELECTION_UNAVAILABLE';
  credentialSelectionAxes?: { effort: boolean; fastMode: boolean };
  localAutomationSwitch?: true;
  deviceLinkModelSelectionOrigin?: 'owner' | 'scoped';
  preserveModelGroupBinding?: boolean;
  modelGroupPickedKey?: string;
  routeChangeAttribution?: SessionRuntimeRouteChangeAttribution;
  targetAgentKind: EngineKind;
  model: string;
  providerId: string | null | undefined;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  fastModeCarried?: true;
  confirmedContextWindow?: number;
  targetAgentDeviceId?: string | null;
  thinking?: boolean;
  resumeFallbackRecovery?: {
    boundaryClientId: string | null;
    boundaryContent: AgentSwitchBoundaryContent;
    handoff: string;
    handoffClearEpoch?: number;
  };
}

export function isUserPendingAgentSwitchIntent(
  intent: PendingAgentSwitchIntent | undefined,
): intent is PendingAgentSwitchIntent {
  return !!intent && intent.configStaged !== true && intent.runtimeSource !== 'agent';
}

export function isExplicitAgentSwitchIntent(
  intent: Pick<PendingAgentSwitchIntent, 'configStaged' | 'runtimeSource' | 'routeChangeAttribution'> | undefined,
): boolean {
  return !!intent && intent.configStaged !== true && intent.runtimeSource === 'agent'
    && intent.routeChangeAttribution?.by === 'agent' && intent.routeChangeAttribution.reason === 'explicit';
}

export function rememberExplicitAgentSelection(
  pending: Pick<PendingAgentSwitchRegistry, 'canRememberRemoteSelection'>,
  intent: PendingAgentSwitchIntent,
  targetAgentDeviceId: string | null,
): void {
  if (!pending.canRememberRemoteSelection?.() || !isExplicitAgentSwitchIntent(intent)
    || (intent.preserveModelGroupBinding && !intent.modelGroupPickedKey)
    || (targetAgentDeviceId === null && !intent.providerId)
    || (isDeviceLinkInvoke() && readDeviceLinkModelSelectionOrigin() !== 'owner')) return;
  intent.rememberAgentSelection = { targetAgentDeviceId };
}

export interface PublicAgentSwitchIntent {
  withdrawalToken?: string;
  preparation?: 'preparing' | 'failed';
  preparationError?: string;
  targetAgentKind: EngineKind;
  model: string;
  providerId: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  agentDeviceId?: string | null;
}

type SelectionWriteGuard = {
  beforeMutation?: () => Promise<void>;
  assertSelectionCurrent?: () => void;
};

export interface PendingAgentSwitchRegistry {
  set(sessionId: string, intent: PendingAgentSwitchIntent, guard?: SelectionWriteGuard): void | Promise<void>;
  get(sessionId: string): PendingAgentSwitchIntent | undefined;
  clear(sessionId: string): void | Promise<void>;
  clearDeferredRoute?(sessionId: string): Promise<boolean>;
  forget?(sessionId: string): void;
  restore?(sessionId: string): Promise<void>;
  canRememberLocalModel?(task: Pick<AgentSwitchSessionRow, 'source' | 'orcaRole' | 'scheduledModelBaseline'>): boolean;
  canRememberRemoteSelection?(): boolean;
  revision?(sessionId: string): number;
  clearIfRevision?(sessionId: string, expectedRevision: number): number | null | Promise<number | null>;
  rememberBlockedLocalInput?(sessionId: string, intent: PendingAgentSwitchIntent, clientId: string): Promise<void>;
}

export function prepareFailedLocalModelChoiceWithdrawal(
  pending: PendingAgentSwitchRegistry,
  sessionId: string,
  clientId: string,
  queue: Pick<AgentInputProjection, 'recovery' | 'error'> & { pendingQueue: readonly { clientId: string }[] },
): (() => Promise<boolean>) | undefined {
  const intent = pending.get(sessionId);
  const revision = pending.revision?.(sessionId);
  if (!intent?.rememberLocalSelection || !intent.persistedModelChoice || revision === undefined
    || queue.pendingQueue.length !== 1 || queue.pendingQueue[0]?.clientId !== clientId) return undefined;
  const matchesFailure = intent.blockedLocalInputClientId !== undefined
    ? intent.blockedLocalInputClientId === clientId
    : intent.preparation === 'failed' && queue.error?.startsWith('[MODEL_SELECTION_UNAVAILABLE]')
      && queue.error === intent.preparationError && queue.recovery?.kind === 'queue-head'
      && queue.recovery.clientId === clientId;
  if (!matchesFailure) return undefined;

  return async () => {
    if (pending.get(sessionId) !== intent) return false;
    return typeof await pending.clearIfRevision?.(sessionId, revision) === 'number';
  };
}

export async function capturePendingAgentSwitchForClear(
  pending: Pick<PendingAgentSwitchRegistry, 'restore' | 'get' | 'revision'>,
  sessionId: string,
): Promise<{ intent: PendingAgentSwitchIntent; revision: number } | undefined> {
  await pending.restore?.(sessionId);
  const intent = pending.get(sessionId);
  const revision = pending.revision?.(sessionId);
  return intent && revision !== undefined ? { intent, revision } : undefined;
}

export async function clearPendingAgentSwitchIfUnchanged(
  pending: Pick<PendingAgentSwitchRegistry, 'get' | 'clearIfRevision'>,
  sessionId: string,
  captured: { intent: PendingAgentSwitchIntent; revision: number } | undefined,
): Promise<boolean> {
  if (!captured || pending.get(sessionId) !== captured.intent || !pending.clearIfRevision) return false;
  const cleared = await pending.clearIfRevision(sessionId, captured.revision);
  return typeof cleared === 'number' && !pending.get(sessionId);
}

const agentSwitchWithdrawals = new WeakMap<PendingAgentSwitchIntent, {
  token: string;
  revision: number;
  preparation?: 'failed';
}>();

export async function withdrawFailedAgentSwitch(
  pending: PendingAgentSwitchRegistry,
  sessionId: string,
  token: string,
  publish: (sessionId: string) => void,
): Promise<boolean> {
  const intent = pending.get(sessionId);
  const withdrawal = intent && agentSwitchWithdrawals.get(intent);
  if (!withdrawal || withdrawal.token !== token || intent?.preparation !== withdrawal.preparation
    || pendingAgentSwitchApplyInFlight.has(sessionId) || pending.revision?.(sessionId) !== withdrawal.revision) return false;
  const cleared = await pending.clearIfRevision?.(sessionId, withdrawal.revision);
  if (typeof cleared !== 'number') return false;
  if (pending.revision?.(sessionId) === cleared && !pending.get(sessionId)) publish(sessionId);
  return true;
}

export function projectPendingAgentSwitchIntent(
  intent: PendingAgentSwitchIntent | undefined,
  includeRestoredWithdrawal = false,
): PublicAgentSwitchIntent | null {
  if (!intent) return null;
  const withdrawal = agentSwitchWithdrawals.get(intent);
  const canWithdraw = withdrawal && withdrawal.preparation === intent.preparation
    && (withdrawal.preparation === 'failed' || includeRestoredWithdrawal);
  return {
    ...(canWithdraw ? { withdrawalToken: withdrawal.token } : {}),
    targetAgentKind: intent.targetAgentKind,
    ...(intent.preparation ? { preparation: intent.preparation } : {}),
    ...(intent.preparationError ? { preparationError: intent.preparationError } : {}),
    model: intent.model,
    providerId: intent.providerId ?? null,
    ...(intent.effort ? { effort: intent.effort } : {}),
    ...((typeof intent.fastMode === 'boolean' || intent.fastMode === 'ultrafast') ? { fastMode: intent.fastMode } : {}),
    ...(intent.targetAgentDeviceId !== undefined ? { agentDeviceId: intent.targetAgentDeviceId } : {}),
  };
}

export function projectPendingModelGroupTarget(intent?: PendingAgentSwitchIntent): PendingModelGroupTarget | null {
  if (!intent) return null;
  return {
    agentKind: makerToDbEngineKind(intent.targetAgentKind),
    providerId: intent.providerId ?? null,
    model: intent.model,
    agentDeviceId: intent.targetAgentDeviceId,
    pickedKey: intent.modelGroupPickedKey ?? (intent.configStaged ? undefined : null),
    ...(intent.persistedModelChoice ? { manualChoiceRevision: parseSessionModelChoice(intent.persistedModelChoice)?.revision } : {}),
  };
}

export function pendingModelGroupChoiceRevision(
  intent: PendingAgentSwitchIntent | undefined,
  pickedKey: string,
): string | undefined {
  return intent?.modelGroupPickedKey === pickedKey
    ? projectPendingModelGroupTarget(intent)?.manualChoiceRevision : undefined;
}

function linkPendingModelGroupPick(sessionId: string, intent: PendingAgentSwitchIntent): void {
  if (!intent.modelGroupPickedKey) return;
  const revision = pendingModelGroupChoiceRevision(intent, intent.modelGroupPickedKey);
  if (revision) linkModelGroupManualChoice(sessionId, intent.modelGroupPickedKey, revision);
}

export function createPendingAgentSwitchRegistry(
  persistence?: Pick<ReturnType<typeof createSessionModelChoiceStore>, 'read' | 'write' | 'clear'> & {
    scopeKey(): string | null;
    limitToLocalModels?: PendingAgentSwitchRegistry['canRememberLocalModel'];
    onDeferredRouteCleared?(sessionId: string): void;
  },
): PendingAgentSwitchRegistry & {
  markModelGroupPick(sessionId: string, pickedKey: string): void;
  forget(sessionId: string): void;
} {
  const supportsRemotePersistence = !!persistence && !persistence.limitToLocalModels;
  const newState = (scope: string | null) => ({
    scope,
    pending: new Map<string, PendingAgentSwitchIntent>(),
    revisions: new Map<string, number>(),
    writes: new Map<string, Promise<unknown>>(),
  });
  let active = newState(null);
  const state = () => {
    const scope = persistence?.scopeKey() ?? null;
    if (active.scope !== scope) active = newState(scope);
    return active;
  };
  const forget = (sessionId: string) => {
    const snapshot = state();
    clearCodexSourceReselection(sessionId);
    snapshot.pending.delete(sessionId);
    snapshot.revisions.set(sessionId, (snapshot.revisions.get(sessionId) ?? 0) + 1);
  };
  const restore = async (sessionId: string) => {
    const snapshot = state();
    if (!persistence || !snapshot.scope) return;
    const revision = snapshot.revisions.get(sessionId);
    const stored = await persistence.read(sessionId);
    if (state() !== snapshot || snapshot.revisions.get(sessionId) !== revision) return;
    const current = snapshot.pending.get(sessionId);
    if (stored?.choice.kind === 'manual') {
      if (current?.persistedModelChoice !== stored.raw) {
        const storedIntent = stored.choice.intent;
        const binding = readModelGroupSessionBinding(sessionId, { repair: false });
        const intent: PendingAgentSwitchIntent = { ...storedIntent, persistedModelChoice: stored.raw,
          ...(binding?.manualChoiceRevision === stored.revision && targetMatchesPickedKey(binding.pickedKey, projectPendingModelGroupTarget(storedIntent))
            ? { modelGroupPickedKey: binding.pickedKey } : {}),
          ...(isExplicitAgentSwitchIntent(storedIntent)
            ? { rememberAgentSelection: { targetAgentDeviceId: storedIntent.targetAgentDeviceId ?? null } }
            : storedIntent.targetAgentDeviceId === null ? { rememberLocalSelection: true } : { rememberRemoteSelection: true }) };
        const restoredRevision = (revision ?? 0) + 1;
        snapshot.pending.set(sessionId, intent);
        snapshot.revisions.set(sessionId, restoredRevision);
        if (supportsRemotePersistence && intent.rememberLocalSelection && !intent.sameAgentSelection
          && !intent.blockedLocalInputClientId && isUserPendingAgentSwitchIntent(intent)) {
          agentSwitchWithdrawals.set(intent, { token: randomUUID(), revision: restoredRevision });
        }
      }
    } else if (current?.persistedModelChoice) {
      if (stored?.choice.kind === 'applied' && current.preparation === 'preparing' &&
          stored.revision === parseSessionModelChoice(current.persistedModelChoice)?.revision) return;
      forget(sessionId);
    }
  };
  function change(sessionId: string, intent?: PendingAgentSwitchIntent, expectedRevision?: number, guard?: SelectionWriteGuard) {
    const snapshot = state();
    const apply = () => {
      const revision = snapshot.revisions.get(sessionId) ?? 0;
      if (expectedRevision !== undefined && revision !== expectedRevision) return null;
      if (intent) {
        if (isUserPendingAgentSwitchIntent(intent) && !intent.preserveModelGroupBinding && !intent.modelGroupPickedKey) {
          cancelPendingModelGroupAlignment(sessionId);
          clearCodexSourceReselection(sessionId);
        }
        snapshot.pending.set(sessionId, intent);
      } else {
        clearCodexSourceReselection(sessionId);
        snapshot.pending.delete(sessionId);
      }
      snapshot.revisions.set(sessionId, revision + 1);
      return revision + 1;
    };
    if (!persistence || !snapshot.scope) return apply();
    const write = (snapshot.writes.get(sessionId) ?? Promise.resolve()).then(async () => {
      const assertCurrent = () => {
        if (state() !== snapshot) throwIpcError('PRECONDITION_FAILED', 'Account changed while saving the model choice');
      };
      assertCurrent();
      if (expectedRevision !== undefined && (snapshot.revisions.get(sessionId) ?? 0) !== expectedRevision) return null;
      const current = snapshot.pending.get(sessionId);
      let clearedDeferredRoute = false;
      if (intent?.rememberLocalSelection ||
          (supportsRemotePersistence && (intent?.rememberRemoteSelection || intent?.rememberAgentSelection))) {
        const previous = !intent.persistedModelChoice ? await persistence.read(sessionId) : null;
        if (intent.rememberAgentSelection && guard?.beforeMutation) await guard.beforeMutation();
        guard?.assertSelectionCurrent?.();
        assertCurrent();
        clearedDeferredRoute = previous?.choice.kind === 'route';
        intent.persistedModelChoice = await persistence.write(
          sessionId,
          { kind: 'manual', intent: intent.rememberAgentSelection ? { ...intent, ...intent.rememberAgentSelection } : intent },
          intent.persistedModelChoice ?? previous?.raw ?? null,
        );
        assertCurrent();
        linkPendingModelGroupPick(sessionId, intent);
      } else if (current?.persistedModelChoice) {
        let cleared = await persistence.clear(sessionId, current.persistedModelChoice);
        if (!cleared && !intent) {
          const saved = await persistence.read(sessionId);
          assertCurrent();
          if (saved?.choice.kind === 'applied' && saved.choice.codexSourceReselection
            && saved.revision === parseSessionModelChoice(current.persistedModelChoice)?.revision) {
            cleared = await persistence.clear(sessionId, saved.raw);
          }
        }
        if (!cleared && expectedRevision !== undefined) return null;
      } else if (!intent && expectedRevision === undefined) {
        const saved = await persistence.read(sessionId);
        assertCurrent();
        if (saved && (saved.choice.kind === 'manual' || (saved.choice.kind === 'applied' && saved.choice.codexSourceReselection))
          && !await persistence.clear(sessionId, saved.raw)) {
          throwIpcError('PRECONDITION_FAILED', 'Model selection changed while canceling');
        }
      } else if (intent && !intent.preserveModelGroupBinding && !intent.configStaged &&
          (intent.runtimeSource !== 'agent' || isExplicitAgentSwitchIntent(intent))) {
        const saved = await persistence.read(sessionId);
        if (intent.runtimeSource === 'agent') {
          if (guard?.beforeMutation) await guard.beforeMutation();
          guard?.assertSelectionCurrent?.();
        }
        assertCurrent();
        if (saved && (saved.choice.kind === 'route' || isUserPendingAgentSwitchIntent(intent))) {
          if (!await persistence.clear(sessionId, saved.raw)) {
            throwIpcError('PRECONDITION_FAILED', 'Model selection changed while staging the next send');
          }
          clearedDeferredRoute = saved.choice.kind === 'route';
        }
      }
      assertCurrent();
      const nextRevision = apply();
      if (clearedDeferredRoute) persistence.onDeferredRouteCleared?.(sessionId);
      return nextRevision;
    });
    const settled = write.then(() => {}, () => {});
    snapshot.writes.set(sessionId, settled);
    void settled.then(() => {
      if (snapshot.writes.get(sessionId) === settled) snapshot.writes.delete(sessionId);
    });
    return write;
  }
  const clearDeferredRoute = (sessionId: string): Promise<boolean> => {
    const snapshot = state();
    if (!persistence || !snapshot.scope) return Promise.resolve(false);
    const write = (snapshot.writes.get(sessionId) ?? Promise.resolve()).then(async () => {
      if (state() !== snapshot) throwIpcError('PRECONDITION_FAILED', 'Account changed while clearing the route');
      const saved = await persistence.read(sessionId);
      if (state() !== snapshot) throwIpcError('PRECONDITION_FAILED', 'Account changed while clearing the route');
      if (saved?.choice.kind !== 'route') return false;
      return persistence.clear(sessionId, saved.raw);
    });
    const settled = write.then(() => {}, () => {});
    snapshot.writes.set(sessionId, settled);
    void settled.then(() => {
      if (snapshot.writes.get(sessionId) === settled) snapshot.writes.delete(sessionId);
    });
    return write;
  };
  return {
    restore: persistence ? restore : undefined,
    canRememberLocalModel: persistence ? task => !!state().scope && (persistence.limitToLocalModels?.(task) ?? true) : undefined,
    canRememberRemoteSelection: supportsRemotePersistence ? () => !!state().scope : undefined,
    set: (sessionId, intent, guard) => { const result = change(sessionId, intent, undefined, guard); if (result instanceof Promise) return result.then(() => undefined); },
    get: (sessionId) => state().pending.get(sessionId),
    forget,
    markModelGroupPick: (sessionId, pickedKey) => {
      const intent = state().pending.get(sessionId);
      if (!intent) return;
      intent.modelGroupPickedKey = pickedKey;
      linkPendingModelGroupPick(sessionId, intent);
    },
    clear: (sessionId) => { const result = change(sessionId); if (result instanceof Promise) return result.then(() => undefined); },
    clearDeferredRoute: persistence ? clearDeferredRoute : undefined,
    revision: (sessionId) => state().revisions.get(sessionId) ?? 0,
    clearIfRevision: (sessionId, expectedRevision) => change(sessionId, undefined, expectedRevision),
    rememberBlockedLocalInput: async (sessionId, intent, clientId) => {
      const snapshot = state();
      if (snapshot.pending.get(sessionId) !== intent || !intent.rememberLocalSelection
        || !intent.persistedModelChoice || intent.blockedLocalInputClientId === clientId) return;
      await change(sessionId, { ...intent, blockedLocalInputClientId: clientId }, snapshot.revisions.get(sessionId) ?? 0);
    },
  };
}

export async function applySetModelThenCancelAgentSwitchIntent<T>(
  pendingSwitches: PendingAgentSwitchRegistry,
  sessionId: string,
  applySetModel: () => Promise<T>,
  broadcastCanceled: (sessionId: string) => void,
): Promise<T> {
  const result = await applySetModel();
  await pendingSwitches.clear(sessionId);
  broadcastCanceled(sessionId);
  return result;
}

export async function relocateForFreshStart(
  deps: Pick<
    MakerSessionAgentSwitchHandlerDeps,
    | 'getSessionRow'
    | 'listMessagesForHandoff'
    | 'resolveHandoffWindow'
    | 'listCompanionSessionIds'
    | 'applyAgentSwitchToDb'
    | 'setSessionProvider'
    | 'insertBoundaryMessage'
    | 'setPendingHandoff'
    | 'readPendingHandoffGeneration'
    | 'peekPendingHandoff'
    | 'relocateNativeHistory'
    | 'readOwnerGeneration'
    | 'applyResumeFallbackAtomically'
    | 'describeAgentDevice'
    | 'describePluginEngine'
    | 'hasCindyHelper'
    | 'log'
  >,
  params: {
    sessionId: string;
    agentDeviceId: string | null;
    providerId: string | null;
    from?: { agentDeviceId: string | null; providerId: string | null };
    sharedRelocation?: boolean;
    retryClientId?: string;
    deferSharedCommit?: true;
    assertCurrent?: () => void;
    routeChangeAttribution?: SessionRuntimeRouteChangeAttribution;
  },
): Promise<{ nativeId: string | null; fallback?: () => Promise<void>; commit?: () => Promise<void> }> {
  const ownerGeneration = deps.readOwnerGeneration?.();
  const { sessionId, agentDeviceId, providerId } = params;
  const row = await deps.getSessionRow(sessionId);
  if (!row || row.status === 'deleted') throwIpcError('NOT_FOUND', `Session ${sessionId} not found`);
  const pluginEngine = isPluginEngineKind(row.agentKind);
  if (pluginEngine && !params.sharedRelocation) {
    throwIpcError('PRECONDITION_FAILED', 'tasks running on a plugin engine run on this computer only');
  }
  if (!row.model && !pluginEngine) throwIpcError('PRECONDITION_FAILED', `Session ${sessionId} has no model to relocate`);
  const model = row.model ?? '';
  const dbKind: DbEngineKind = normalizeDbEngineKind(row.agentKind);
  const pluginEngineName = dbKind === 'acp' ? deps.describePluginEngine?.(providerId ?? row.providerId) ?? undefined : undefined;
  const engineLabel = pluginEngineName ?? agentEngineLabel(dbKind);
  const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
  const historyPage = normalizeHandoffHistoryResult(await deps.listMessagesForHandoff(sessionId));
  const source = historyPage.messages;
  const targetEngineKind = dbToMakerEngineKind(dbKind);
  const fromAgentDeviceId = params.from ? params.from.agentDeviceId : row.agentDeviceId ?? null;
  const fromProviderId = params.from ? params.from.providerId : row.providerId;
  const handoffOptions: BuildHandoffOptions = {
    fromLabel: fromAgentDeviceId === agentDeviceId && !params.sharedRelocation
      ? engineLabel
      : `${engineLabel} (on a different computer)`,
    toLabel: engineLabel,
    fromAgentKind: targetEngineKind,
    toAgentKind: targetEngineKind,
    sessionId,
    reason: 'agent-switch',
    sqlTruncated: historyPage.truncated,
    hasCindyHelper: resolveTargetHasCindyHelper(deps, row, targetEngineKind, providerId ?? row.providerId),
    targetContextWindow: dbKind === 'acp'
      ? null
      : await deps.resolveHandoffWindow?.({
          sessionId, agent: dbToMakerAgentKind(dbKind), model, providerId, agentDeviceId,
        }),
    ...(dbKind === 'acp'
      ? (() => {
          const maxUtf8Bytes = resolvePluginHandoffMaxUtf8Bytes(providerId ?? row.providerId);
          return maxUtf8Bytes !== undefined ? { maxUtf8Bytes } : {};
        })()
      : {}),
    ...(await switchCompanionRecall(deps, sessionId)),
  };
  const full = buildHandoff(source, handoffOptions);
  const assertCurrent = () => {
    params.assertCurrent?.();
    if (deps.readOwnerGeneration?.() !== ownerGeneration) throw new Error('REMOTE_AGENT_ACCOUNT_CHANGED');
    if (handoffGeneration !== undefined && deps.readPendingHandoffGeneration?.(sessionId) !== handoffGeneration) {
      throw new Error('Session history changed during agent relocation');
    }
  };
  let nativeId: string | null = null;
  if (dbKind !== 'acp' && !params.sharedRelocation && fromAgentDeviceId !== agentDeviceId && row.sdkSessionId && row.workingDir && deps.relocateNativeHistory) {
    try {
      nativeId = await deps.relocateNativeHistory({ sessionId, kind: dbToMakerAgentKind(dbKind),
        nativeId: row.sdkSessionId, workingDir: row.workingDir, providerId, fromDevice: fromAgentDeviceId, toDevice: agentDeviceId, assertCurrent });
    } catch (error) {
      assertCurrent();
      deps.log.warn('agent-switch: native history unavailable on startup relocation', { sessionId, error: String(error) });
    }
  }
  assertCurrent();
  const handoff = nativeId ? nativeRelocationHandoff(await deps.peekPendingHandoff?.(sessionId)) : full.handoff;
  assertCurrent();
  const relocationAttribution = {
    at: new Date().toISOString(),
    by: params.routeChangeAttribution?.by ?? ('provider-group' as SessionRuntimeRouteChangeActor),
    reason: sanitizeRouteChangeReason(params.routeChangeAttribution?.reason ?? 'unavailable'),
  };
  const boundaryContent: AgentSwitchBoundaryContent = {
    fromAgentKind: dbKind,
    toAgentKind: dbKind,
    fromModel: model,
    toModel: model,
    fromProviderId,
    toProviderId: providerId,
    fromSdkSessionId: row.sdkSessionId,
    ...(typeof row.contextTokens === 'number' && Number.isFinite(row.contextTokens) ? { fromContextTokens: row.contextTokens } : {}),
    handoff,
    ...(!nativeId ? {
      handoffCoverage: full.handoffCoverage,
      handoffChars: full.handoff.length,
      handoffTokens: full.handoffTokens,
      handoffWorkLedgerCount: full.workLedgerCount,
    } : {}),
    resumed: !!nativeId,
    nativeHistory: nativeId ? 'restored' : 'fallback',
    ...(nativeId ? { toSdkSessionId: nativeId } : {}),
    consumed: handoff.length === 0,
    fromAgentDeviceId,
    toAgentDeviceId: agentDeviceId,
    fromAgentDeviceName: params.sharedRelocation ? null : deps.describeAgentDevice?.(fromAgentDeviceId) ?? null,
    toAgentDeviceName: params.sharedRelocation ? null : deps.describeAgentDevice?.(agentDeviceId) ?? null,
    ...(pluginEngineName ? { fromEngineName: pluginEngineName, toEngineName: pluginEngineName } : {}),
    attribution: relocationAttribution,
  };
  const deferred = params.sharedRelocation === true && params.deferSharedCommit === true;
  const publish = async () => {
    assertCurrent();
    if (!deferred) await deps.applyAgentSwitchToDb(sessionId, {
      agentKind: dbKind,
      model,
      providerId,
      sdkSessionId: nativeId,
      agentDeviceId,
    });
    if (!deferred) deps.setSessionProvider(sessionId, providerId);
    recordSessionRuntimeRouteChange(
      sessionId,
      {
        at: relocationAttribution.at,
        by: relocationAttribution.by,
        reason: relocationAttribution.reason,
        from: {
          agentKind: dbToMakerEngineKind(dbKind),
          model,
          providerId: fromProviderId,
          agentDeviceId: fromAgentDeviceId,
        },
        to: {
          agentKind: dbToMakerEngineKind(dbKind),
          model,
          providerId,
          agentDeviceId,
        },
      },
      { force: params.sharedRelocation === true },
    );
    const setPending = () => {
      const retry = nativeId ? undefined : buildUserReplayHandoff(source, handoffOptions, params.retryClientId);
      deps.setPendingHandoff(sessionId, handoff, handoffGeneration, retry);
    };
    let boundaryId: string | null = null;
    try {
      boundaryId = deferred
        ? await deps.insertBoundaryMessage(sessionId, boundaryContent, { beforePublish: assertCurrent, onPublished: setPending })
        : await deps.insertBoundaryMessage(sessionId, boundaryContent);
    } catch (err) {
      if (deferred) throw err;
      if (nativeId) {
        assertCurrent();
        await deps.applyAgentSwitchToDb(sessionId, {
          agentKind: dbKind, model, providerId: fromProviderId,
          sdkSessionId: row.sdkSessionId, agentDeviceId: fromAgentDeviceId,
        });
        assertCurrent();
        deps.setSessionProvider(sessionId, fromProviderId);
        throw err;
      }
      deps.log.warn('agent-switch: boundary message insert failed on fresh-start relocation (degraded)', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    if (!deferred) setPending();
    deps.log.info('agent-switch: relocated for a fresh start', {
      sessionId,
      handoffChars: handoff.length,
      agentDeviceChange: params.sharedRelocation ? 'reassigned-by-provider-group' : agentDeviceId ? 'other-device' : 'task-device',
    });
    return boundaryId;
  };
  if (deferred) {
    return { nativeId, commit: async () => { await publish(); } };
  }
  const boundaryId = await publish();
  return { nativeId, ...(nativeId ? { fallback: async () => {
    assertCurrent();
    if (!boundaryId) throw new Error('Cannot replace native relocation without its boundary record');
    await deps.applyResumeFallbackAtomically(sessionId, boundaryId, {
      ...boundaryContent,
      handoff: full.handoff,
      handoffCoverage: full.handoffCoverage,
      handoffChars: full.handoff.length,
      handoffTokens: full.handoffTokens,
      handoffWorkLedgerCount: full.workLedgerCount,
      consumed: full.handoff.length === 0,
      resumed: false,
      nativeHistory: 'fallback',
      toSdkSessionId: undefined,
    });
    deps.setPendingHandoff(sessionId, full.handoff, handoffGeneration);
  } } : {}) };
}

async function switchCompanionRecall(
  deps: Pick<MakerSessionAgentSwitchHandlerDeps, 'listCompanionSessionIds'>,
  sessionId: string,
) {
  const recall = await deps.listCompanionSessionIds?.(sessionId);
  return recall ? {
    companion: true,
    companionSessionIds: recall.sessionIds,
    companionSessionIdsTruncated: recall.chatsTruncated,
  } : {};
}

function bootstrapSwitchedSessionWithThinking(
  deps: MakerSessionAgentSwitchHandlerDeps,
  sessionId: string,
  thinkingEnabled: boolean | undefined,
  nativeHistoryResume = false,
  assertCurrent?: () => void,
  preferFallbackOnMissing = false,
): Promise<void> {
  if (nativeHistoryResume) {
    return deps.bootstrapSwitchedSession(sessionId, {
      thinkingEnabled,
      nativeHistoryResume: true,
      ...(assertCurrent ? { assertCurrent } : {}),
      ...(preferFallbackOnMissing ? { preferFallbackOnMissing: true } : {}),
    });
  }
  if (thinkingEnabled === undefined && !assertCurrent && !preferFallbackOnMissing) {
    return deps.bootstrapSwitchedSession(sessionId);
  }
  return deps.bootstrapSwitchedSession(sessionId, {
    ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}),
    ...(assertCurrent ? { assertCurrent } : {}),
    ...(preferFallbackOnMissing ? { preferFallbackOnMissing: true } : {}),
  });
}

function validateAgentSwitchRequest(params: {
  sessionId: unknown;
  targetAgentKind: unknown;
  model: unknown;
  providerId?: unknown;
  confirmedContextWindow?: unknown;
  agentDeviceId?: unknown;
}) {
  const { sessionId, targetAgentKind, model, providerId, confirmedContextWindow, agentDeviceId } = params;
  if (confirmedContextWindow !== undefined &&
      (typeof confirmedContextWindow !== 'number' || !Number.isSafeInteger(confirmedContextWindow) || confirmedContextWindow <= 0)) {
    throwIpcError('INVALID_PARAMS', 'confirmedContextWindow must be a positive integer');
  }
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throwIpcError('INVALID_PARAMS', 'sessionId required');
  }
  if (targetAgentKind !== 'claude-code' && targetAgentKind !== 'codex' && targetAgentKind !== 'pi' && targetAgentKind !== 'acp') {
    throwIpcError('INVALID_PARAMS', 'targetAgentKind must be claude-code | codex | pi | acp');
  }
  if (typeof model !== 'string' || model.length === 0) {
    throwIpcError('INVALID_PARAMS', 'model required');
  }
  if (providerId !== undefined && providerId !== null && typeof providerId !== 'string') {
    throwIpcError('INVALID_PARAMS', 'providerId must be string | null');
  }
  const builtinTarget: AgentKind | null = targetAgentKind === 'acp' ? null : targetAgentKind;
  if (!builtinTarget && !pluginEngineKeyFromProviderId(typeof providerId === 'string' ? providerId.trim() : null)) {
    throwIpcError('INVALID_PARAMS', 'a plugin engine target needs providerId acp-plugin:<plugin>:<harness>');
  }
  if (
    agentDeviceId !== undefined &&
    agentDeviceId !== null &&
    (typeof agentDeviceId !== 'string' || !AGENT_DEVICE_ID_PATTERN.test(agentDeviceId))
  ) {
    throwIpcError('INVALID_PARAMS', 'agentDeviceId must be a device id or null');
  }
  return {
    sessionId, targetAgentKind: targetAgentKind as SessionAgentSwitchResult['agentKind'],
    model, providerId, confirmedContextWindow, builtinTarget, agentDeviceId,
  };
}

export async function performSessionAgentSwitch(
  deps: MakerSessionAgentSwitchHandlerDeps,
  params: {
    sessionId: unknown;
    targetAgentKind: unknown;
    model: unknown;
    providerId?: unknown;
    effort?: unknown;
    fastMode?: unknown;
    fastModeCarried?: true;
    confirmedContextWindow?: unknown;
    agentDeviceId?: unknown;
    thinking?: unknown;
    skipBootstrap?: boolean;
    applyNow?: boolean;
    signal?: AbortSignal;
    onNativeHistoryProgress?: () => void;
    runtimeSource?: 'agent';
    configStaged?: boolean;
    assertSelectionCurrent?: () => void;
    switchOfferAdmission?: AgentSwitchWriteAdmission;
    localWindowRequest?: boolean;
    requireLiveRemoteAdmission?: true;
    requireStoredLocalModel?: true;
    modelChoiceCommit?: SessionModelChoiceCommit;
    supersedePendingSelection?: true;
    beforeMutation?: () => Promise<void>;
    onRelocationMutationStart?: () => void;
    forceRelocation?: boolean;
    cleanSafetyRebuild?: boolean;
    fallbackHandoffRebuild?: boolean;
    accountReplay?: UserReplayTarget;
    retryClientId?: string;
    refusedTurnClientId?: string;
    nextInputChars?: number;
    providerGroupRelocation?: boolean;
    providerGroupSwitchReason?: 'quota-rebalance';
    permissionMode?: string;
    batchExpected?: BatchPermissionExpectation;
    beforePendingSwitch?: () => Promise<void>;
    scheduledModelSwitch?: boolean;
    preferFallbackOnMissing?: boolean;
    preserveModelGroupBinding?: boolean;
    modelGroupPickedKey?: string;
    routeChangeAttribution?: SessionRuntimeRouteChangeAttribution;
    localSubscriptionAccount?: { changes: boolean; validate?(): void; prepare?(): Promise<() => Promise<void>>; commit(): Promise<void> };
  },
): Promise<SessionAgentSwitchResult> {
  const ownerGeneration = deps.readOwnerGeneration?.();
  const { signal } = params;
  const thinkingEnabled = typeof params.thinking === 'boolean' ? params.thinking : undefined;
  const preferFallbackOnMissing = params.preferFallbackOnMissing === true || params.scheduledModelSwitch === true;
  throwIfAgentSwitchAborted(signal);
  const { sessionId, targetAgentKind, model, providerId, confirmedContextWindow, builtinTarget, agentDeviceId } =
    validateAgentSwitchRequest(params);
  const clearPreviousOverride = params.modelChoiceCommit?.binding || params.routeChangeAttribution?.by === 'model-group'
    ? captureSessionRuntimeOverrideCleanup(sessionId) : undefined;
  if (!params.applyNow || params.supersedePendingSelection) await deps.pendingSwitches?.restore?.(sessionId);
  const supersededSelection = params.supersedePendingSelection ? deps.pendingSwitches?.get(sessionId) : undefined;
  let requestedAgentDeviceId = agentDeviceId;
  const pendingRevisionAtStart = deps.pendingSwitches?.revision?.(sessionId);
  if (deps.readOwnerGeneration?.() !== ownerGeneration) throwIpcError('PRECONDITION_FAILED', 'Account changed while choosing a model');
  let normalizedProviderId =
    typeof providerId === 'string' ? providerId.trim() || null : providerId;

  const row = await readBeforeAgentSwitch(deps.getSessionRow(sessionId), signal);
  throwIfAgentSwitchAborted(signal);
  if (!row || row.status === 'deleted') {
    throwIpcError('NOT_FOUND', `Session ${sessionId} not found`);
  }
  if (row.source === 'review') {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Review task settings are fixed to the source task');
  }
  const sourceIsPluginEngine = isPluginEngineKind(row.agentKind);
  const fromDbKind: DbEngineKind = sourceIsPluginEngine ? 'acp' : normalizeDbAgentKind(row.agentKind);
  const toDbKind: DbEngineKind = builtinTarget ? makerToDbAgentKind(builtinTarget) : 'acp';
  const sshSameEngineSafetyRebuild =
    Boolean(row.remoteHostId) &&
    params.cleanSafetyRebuild === true &&
    params.applyNow === true &&
    builtinTarget !== null &&
    !sourceIsPluginEngine &&
    fromDbKind === toDbKind &&
    (requestedAgentDeviceId === undefined || requestedAgentDeviceId === (row.agentDeviceId ?? null));
  if (row.remoteHostId && !sshSameEngineSafetyRebuild) {
    throwIpcError('SSH_HARNESS_SWITCH_UNSUPPORTED', 'agent switch is not supported for remote sessions');
  }
  const scheduledBaseline = parseScheduledModelBaseline(row.scheduledModelBaseline);
  const currentAgentDeviceId = row.agentDeviceId ?? null;
  const projectedAgentDeviceId = scheduledBaseline?.agentDeviceId === undefined
    ? currentAgentDeviceId
    : scheduledBaseline.agentDeviceId;
  const activeScheduledBaseline = scheduledBaseline && !scheduledBaseline.pendingBotProfileVersion
    && !params.applyNow
    && !params.scheduledModelSwitch
    && !params.configStaged
    && !params.runtimeSource
    && !params.modelChoiceCommit
    ? scheduledBaseline : null;

  if (params.requireStoredLocalModel && builtinTarget) {
    if (!deps.assertStoredLocalModelAvailable) {
      throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected model cannot be verified; select a model again before sending');
    }
    await readBeforeAgentSwitch(deps.assertStoredLocalModelAvailable(builtinTarget, model, normalizedProviderId), signal);
    throwIfAgentSwitchAborted(signal);
  } else if (deps.assertModelRouteUsable && builtinTarget) {
    const routeCheckAgentDeviceId = requestedAgentDeviceId === undefined
      ? (activeScheduledBaseline ? projectedAgentDeviceId : undefined)
      : requestedAgentDeviceId;
    const reroute = await readBeforeAgentSwitch(deps.assertModelRouteUsable(
      builtinTarget,
      model,
      typeof normalizedProviderId === 'string' ? normalizedProviderId : null,
      sessionId,
      routeCheckAgentDeviceId,
      ...(row.remoteHostId ? [row.remoteHostId] as const : []),
    ), signal);
    throwIfAgentSwitchAborted(signal);
    if (reroute && shouldApplyExclusiveProviderRerouteLive(normalizedProviderId)) {
      normalizedProviderId = reroute;
    }
  }
  const returningToScheduledBaseline = activeScheduledBaseline !== null
    && (builtinTarget
      ? activeScheduledBaseline.agentKind === builtinTarget
      : activeScheduledBaseline.agentKind === 'acp'
        && (activeScheduledBaseline.providerId ?? null) === (normalizedProviderId ?? null))
    && (requestedAgentDeviceId === undefined || requestedAgentDeviceId === projectedAgentDeviceId);
  const modelChoiceCommit = params.modelChoiceCommit && {
    ...params.modelChoiceCommit,
    scheduledBaseline: params.modelChoiceCommit.scheduledBaseline !== undefined
      ? params.modelChoiceCommit.scheduledBaseline : row.scheduledModelBaseline,
  };
  const baselineMode = parseScheduledModelBaseline(modelChoiceCommit?.scheduledBaseline)?.permissionMode;
  const permissionMode = params.permissionMode || (builtinTarget && baselineMode
    ? deps.resolveBuiltinPermissionMode?.(builtinTarget, baselineMode) ?? baselineMode : baselineMode);
  let pluginTarget: AdmittedPluginEngineTarget | null = null;
  const stayingOnRemotePluginEngine = (!builtinTarget && sourceIsPluginEngine && !!row.agentDeviceId
    && (requestedAgentDeviceId === undefined || requestedAgentDeviceId === row.agentDeviceId)
    && (row.providerId ?? null) === (normalizedProviderId ?? null)
    && !(
      params.scheduledModelSwitch !== true
      && scheduledBaseline !== null
      && (scheduledBaseline.agentKind !== 'acp'
        || (scheduledBaseline.providerId ?? null) !== (normalizedProviderId ?? null)
        || (requestedAgentDeviceId ?? row.agentDeviceId) !== projectedAgentDeviceId)
    )) || (returningToScheduledBaseline && !builtinTarget && !!projectedAgentDeviceId);
  const pluginTargetDeviceId = builtinTarget ? null : requestedAgentDeviceId ?? null;
  if (!builtinTarget || (sourceIsPluginEngine && !returningToScheduledBaseline)) {
    if (getDeviceLinkInvokeContext()?.sharedTask || !isPluginEngineSwitchSourceAllowed(row.source)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'this task cannot switch to or from a plugin engine yet');
    }
    if (!builtinTarget) {
      if (pluginTargetDeviceId && (isSharedTaskPeer(pluginTargetDeviceId) || parseProviderSharePeer(pluginTargetDeviceId))) {
        throwIpcError('PRECONDITION_FAILED', 'invalid plugin engine target device');
      }
      if (!stayingOnRemotePluginEngine && !pluginTargetDeviceId) requestedAgentDeviceId = null;
    }
    if (sourceIsPluginEngine && builtinTarget && normalizedProviderId === undefined) {
      normalizedProviderId = null;
    }
  }
  const invokeContext = getDeviceLinkInvokeContext();
  const admitBoundByok = () => !builtinTarget && invokeContext?.channel === MAKER_INVOKE.SWITCH_SESSION_AGENT
    ? invokeContext.admitMobileBoundByokSelection?.({
        providerId: normalizedProviderId, model, effort: params.effort,
        agentDeviceId: row.agentDeviceId || pluginTargetDeviceId, remoteHostId: row.remoteHostId,
      })
    : undefined;
  if (stayingOnRemotePluginEngine) admitBoundByok();
  const admitPluginTarget = async () => {
    const target = {
      providerId: normalizedProviderId as string,
      model,
      effort: admitBoundByok() ?? params.effort,
      ...(params.fastMode === undefined || params.fastModeCarried || params.configStaged === true
        ? { carriedFastMode: params.fastMode ?? (isPluginEngineKind(row.agentKind) ? row.fastMode ?? false : false) }
        : { fastMode: params.fastMode }),
      permissionMode: permissionMode ?? row.permissionMode ?? null,
    };
    const admission = pluginTargetDeviceId
      ? deps.admitRemotePluginEngineTarget
        ? deps.admitRemotePluginEngineTarget(pluginTargetDeviceId, target)
        : throwIpcError('PRECONDITION_FAILED', 'switching to a plugin engine on another computer is not available here')
      : deps.admitPluginEngineTarget
        ? deps.admitPluginEngineTarget(target)
        : throwIpcError('UNSUPPORTED_CAPABILITY', 'plugin engines are not available here');
    const admitted = await readBeforeAgentSwitch(admission, signal);
    throwIfAgentSwitchAborted(signal);
    if (deps.readOwnerGeneration?.() !== ownerGeneration) {
      throwIpcError('PRECONDITION_FAILED', 'the signed-in account changed while choosing a plugin engine');
    }
    return admitted;
  };
  if (!builtinTarget && !stayingOnRemotePluginEngine) {
    pluginTarget = await admitPluginTarget();
  }
  if (params.beforeMutation) await params.beforeMutation();
  params.assertSelectionCurrent?.();
  const currentBoundEffort = admitBoundByok();
  if (pluginTarget && currentBoundEffort !== undefined) pluginTarget.effort = currentBoundEffort;

  const sameEngine = fromDbKind === toDbKind
    && (toDbKind !== 'acp' || (row.providerId ?? null) === (normalizedProviderId ?? null));
  let targetAgentDeviceId =
    requestedAgentDeviceId === undefined
      ? (activeScheduledBaseline ? projectedAgentDeviceId : currentAgentDeviceId)
      : requestedAgentDeviceId;
  let groupResolvedToCurrentPosition = false;
  let commitProviderGroupBinding: (() => Promise<void>) | undefined;
  const switchWriteAdmission = params.switchOfferAdmission;
  const groupRelocationCommit = params.providerGroupRelocation === true ? deps.groupRelocationCommit : undefined;
  if (groupRelocationCommit && modelChoiceCommit) {
    throw new Error(GROUP_RELOCATION_COMMIT_NOTES.modelChoice);
  }
  if (groupRelocationCommit && !deps.readPendingHandoffGeneration) {
    throw new Error(GROUP_RELOCATION_COMMIT_NOTES.generationReader);
  }
  const assertSwitchCurrent = () => {
    params.assertSelectionCurrent?.();
    switchWriteAdmission?.assertCurrent?.();
  };
  async function commitBindingAfterSwitch(): Promise<void> {
    assertSwitchCurrent();
    try {
      await commitProviderGroupBinding?.();
    } catch (error) {
      assertSwitchCurrent();
      deps.log.warn('agent-switch: provider group binding save failed after switch committed', {
        sessionId,
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }
  async function clearBindingAfterSwitch(
    options?: { keepLocalBinding?: { agentDeviceId: string | null; providerId: string } },
  ): Promise<void> {
    assertSwitchCurrent();
    try {
      if (options) await deps.clearProviderGroupBinding?.(sessionId, options);
      else await deps.clearProviderGroupBinding?.(sessionId);
    } catch (error) {
      assertSwitchCurrent();
      deps.log.warn('agent-switch: provider group binding clear failed after switch committed', {
        sessionId,
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const userChoseSource = params.configStaged !== true && params.scheduledModelSwitch !== true &&
    params.preserveModelGroupBinding !== true && !params.localSubscriptionAccount;
  if (
    !row.remoteHostId &&
    builtinTarget &&
    params.applyNow === true &&
    !params.requireStoredLocalModel &&
    params.providerGroupRelocation !== true &&
    (targetAgentDeviceId !== currentAgentDeviceId ||
      (userChoseSource && typeof normalizedProviderId === 'string' && normalizedProviderId !== row.providerId)) &&
    deps.resolveProviderGroupTarget
  ) {
    const chosen = await readBeforeAgentSwitch(deps.resolveProviderGroupTarget(sessionId, {
      agentKind: builtinTarget,
      model,
      providerId: typeof normalizedProviderId === 'string' ? normalizedProviderId : null,
      agentDeviceId: targetAgentDeviceId,
      current: { agentDeviceId: currentAgentDeviceId, providerId: row.providerId ?? null },
    }), signal);
    throwIfAgentSwitchAborted(signal);
    if (chosen) {
      targetAgentDeviceId = chosen.agentDeviceId;
      requestedAgentDeviceId = chosen.agentDeviceId;
      normalizedProviderId = chosen.providerId;
      groupResolvedToCurrentPosition = true;
      commitProviderGroupBinding = chosen.commitBinding;
    }
  }
  const agentDeviceChanges = targetAgentDeviceId !== currentAgentDeviceId;
  const projectedAgentDeviceChanges = targetAgentDeviceId !== projectedAgentDeviceId;
  const scheduledBaselineHidesAcpTarget =
    toDbKind === 'acp'
    && params.scheduledModelSwitch !== true
    && scheduledBaseline !== null
    && (scheduledBaseline.agentKind !== 'acp'
      || (scheduledBaseline.providerId ?? null) !== (normalizedProviderId ?? null)
      || projectedAgentDeviceChanges);
  const providerConnectionChanges =
    (params.providerGroupRelocation === true || groupResolvedToCurrentPosition) && params.applyNow === true
    && !agentDeviceChanges && normalizedProviderId !== undefined && normalizedProviderId !== row.providerId;
  const forcedRelocation =
    !agentDeviceChanges && params.forceRelocation === true && params.applyNow === true && targetAgentDeviceId !== null;
  const relocating = agentDeviceChanges || forcedRelocation;
  const subscriptionAccountChanges = params.applyNow === true && (params.localSubscriptionAccount?.changes === true
    || (agentDeviceChanges && targetAgentDeviceId === null && !!params.modelGroupPickedKey
      && !!modelGroupCandidateAccountId(params.modelGroupPickedKey)));
  if (params.applyNow === true) params.localSubscriptionAccount?.validate?.();
  const cleanSafetyRebuild = params.cleanSafetyRebuild === true && params.applyNow === true;
  const fallbackHandoffRebuild = params.fallbackHandoffRebuild === true && params.applyNow === true && !row.remoteHostId;
  const rebuildingRoute = relocating || providerConnectionChanges || subscriptionAccountChanges || cleanSafetyRebuild || fallbackHandoffRebuild;
  const orcaGroupReturnRebuild = groupResolvedToCurrentPosition && (!!row.orcaRole || !!parseOrcaRemoteLead(row.orcaRemoteLead)) && fromDbKind === toDbKind;
  let remoteHandoffWindow: number | null | void = undefined;
  if (builtinTarget && targetAgentDeviceId && (rebuildingRoute || orcaGroupReturnRebuild || fromDbKind !== toDbKind)) {
    remoteHandoffWindow = await readBeforeAgentSwitch(deps.assertAgentDeviceRouteUsable?.(
      targetAgentDeviceId,
      builtinTarget,
      model,
      typeof normalizedProviderId === 'string' ? normalizedProviderId : null,
      ...(params.requireLiveRemoteAdmission ? [{ live: true as const }] as const : []),
    ), signal);
    if (params.beforeMutation) await params.beforeMutation();
    throwIfAgentSwitchAborted(signal);
    params.assertSelectionCurrent?.();
  }
  if (returningToScheduledBaseline) {
    let sameEngineRevision: number | undefined;
    if (deps.pendingSwitches?.clearIfRevision && pendingRevisionAtStart !== undefined) {
      const clearedRevision = await deps.pendingSwitches.clearIfRevision(
        sessionId,
        pendingRevisionAtStart,
      );
      if (clearedRevision === null) {
        return {
          switched: false,
          agentKind: targetAgentKind,
          model,
          engineReady: true,
          sameEngineSuperseded: true,
        };
      }
      sameEngineRevision = clearedRevision;
    } else {
      await deps.pendingSwitches?.clear(sessionId);
    }
    deps.onPendingSwitchChanged?.(sessionId, null);
    return {
      switched: false,
      agentKind: targetAgentKind,
      model,
      engineReady: true,
      ...(sameEngineRevision !== undefined ? { sameEngineRevision } : {}),
    };
  }
  if (sameEngine && !rebuildingRoute && !orcaGroupReturnRebuild && !scheduledBaselineHidesAcpTarget) {
    if (deps.selectSameAgentModel && toDbKind !== 'acp' && (!params.applyNow || groupResolvedToCurrentPosition)) {
      const existingIntent = deps.pendingSwitches?.get?.(sessionId);
      const sameTarget =
        existingIntent !== undefined &&
        existingIntent.model === model &&
        (existingIntent.providerId ?? null) === (normalizedProviderId ?? null);
      const thinking =
        typeof params.thinking === 'boolean'
          ? params.thinking
          : sameTarget
            ? existingIntent?.thinking
            : undefined;
      const beforePendingSwitch = params.beforePendingSwitch
        ? async () => {
            await params.beforeMutation?.();
            await params.beforePendingSwitch?.();
          }
        : params.beforeMutation;
      const result = await deps.selectSameAgentModel(sessionId, {
        targetAgentKind,
        model,
        providerId: normalizedProviderId,
        ...(typeof params.effort === 'string' ? { effort: params.effort } : {}),
        ...((typeof params.fastMode === 'boolean' || params.fastMode === 'ultrafast') ? { fastMode: params.fastMode } : {}),
        ...(typeof thinking === 'boolean' ? { thinking } : {}),
        sameAgentSelection: true,
        ...(params.localWindowRequest && targetAgentKind === 'codex' && params.providerId === 'openai'
          && normalizedProviderId === 'openai' && targetAgentDeviceId === null && !row.remoteHostId
          ? { reselectBuiltinCodexSource: true as const } : {}),
        ...(confirmedContextWindow !== undefined ? { confirmedContextWindow } : {}),
        ...(params.runtimeSource ? { runtimeSource: params.runtimeSource } : {}),
        ...(params.configStaged === true ? { configStaged: true } : {}),
        ...(params.preserveModelGroupBinding === true ? { preserveModelGroupBinding: true } : {}),
        ...(params.modelGroupPickedKey ? { modelGroupPickedKey: params.modelGroupPickedKey } : {}),
        ...(params.routeChangeAttribution ? { routeChangeAttribution: params.routeChangeAttribution } : {}),
        ...(modelChoiceCommit ? { modelChoiceCommit } : {}),
      }, params.applyNow === true, params.assertSelectionCurrent, beforePendingSwitch);
      const providerChanged =
        normalizedProviderId !== undefined && (normalizedProviderId ?? null) !== (row.providerId ?? null);
      if (!result.deferred && !result.superseded) {
        if (groupResolvedToCurrentPosition) {
          await commitBindingAfterSwitch();
        } else if (params.providerGroupRelocation !== true && providerChanged) {
          const keepLocalBinding =
            row.providerId === null && typeof normalizedProviderId === 'string'
              ? { agentDeviceId: targetAgentDeviceId, providerId: normalizedProviderId }
              : undefined;
          await clearBindingAfterSwitch(keepLocalBinding ? { keepLocalBinding } : undefined);
        }
      }
      return {
        switched: false,
        agentKind: targetAgentKind,
        model,
        engineReady: true,
        deferred: result.deferred,
        ...(result.deferred && deps.pendingSwitches?.revision
          ? { pendingSwitchRevision: deps.pendingSwitches.revision(sessionId) }
          : {}),
        ...(result.superseded ? { sameEngineSuperseded: true } : {}),
      };
    }
    if (toDbKind === 'acp' && !params.applyNow && params.runtimeSource === 'agent' && deps.pendingSwitches) {
      const stagedEffort = pluginTarget?.effort ?? params.effort;
      const intent: PendingAgentSwitchIntent = {
        runtimeSource: 'agent',
        sameAgentSelection: true,
        ...(params.preserveModelGroupBinding === true ? { preserveModelGroupBinding: true } : {}),
        ...(params.modelGroupPickedKey ? { modelGroupPickedKey: params.modelGroupPickedKey } : {}),
        ...(params.routeChangeAttribution ? { routeChangeAttribution: params.routeChangeAttribution } : {}),
        targetAgentKind: 'acp',
        model: pluginTarget?.model ?? model,
        providerId: normalizedProviderId,
        ...(typeof stagedEffort === 'string' && stagedEffort ? { effort: stagedEffort } : {}),
        fastMode: pluginTarget?.fastMode ?? (params.fastMode === 'ultrafast' ? 'ultrafast' : params.fastMode === true),
        ...(targetAgentDeviceId !== null ? { targetAgentDeviceId } : {}),
      };
      rememberExplicitAgentSelection(deps.pendingSwitches, intent, targetAgentDeviceId);
      await params.beforePendingSwitch?.();
      await deps.pendingSwitches.set(sessionId, intent, params);
      if (!params.configStaged && !params.providerGroupRelocation && !params.scheduledModelSwitch && !params.preserveModelGroupBinding) {
        unbindModelGroupSession(sessionId);
      }
      deps.onPendingSwitchChanged?.(sessionId, projectPendingAgentSwitchIntent(intent));
      return {
        switched: false,
        agentKind: targetAgentKind,
        model: intent.model,
        engineReady: true,
        deferred: true,
        pendingSwitchRevision: deps.pendingSwitches.revision?.(sessionId),
      };
    }
    let sameEngineRevision: number | undefined;
    if (deps.pendingSwitches?.clearIfRevision && pendingRevisionAtStart !== undefined) {
      const clearedRevision = await deps.pendingSwitches.clearIfRevision(
        sessionId,
        pendingRevisionAtStart,
      );
      if (clearedRevision === null) {
        return {
          switched: false,
          agentKind: targetAgentKind,
          model,
          engineReady: true,
          sameEngineSuperseded: true,
        };
      }
      sameEngineRevision = clearedRevision;
    } else {
      await deps.pendingSwitches?.clear(sessionId);
    }
    deps.onPendingSwitchChanged?.(sessionId, null);
    return {
      switched: false,
      agentKind: targetAgentKind,
      model,
      engineReady: true,
      ...(sameEngineRevision !== undefined ? { sameEngineRevision } : {}),
    };
  }

  if (params.onRelocationMutationStart) params.assertSelectionCurrent?.();
  deps.supersedePendingCredentialSwitch?.(sessionId);

  if (!params.applyNow && deps.pendingSwitches) {
    const existingIntent = deps.pendingSwitches.get?.(sessionId);
    const sameTarget =
      existingIntent !== undefined &&
      existingIntent.targetAgentKind === targetAgentKind &&
      existingIntent.model === model &&
      (existingIntent.providerId ?? null) === (normalizedProviderId ?? null);
    const thinking =
      typeof params.thinking === 'boolean'
        ? params.thinking
        : sameTarget
          ? existingIntent?.thinking
          : undefined;
    const intent: PendingAgentSwitchIntent = {
      ...(row.source === 'scheduler' && params.localWindowRequest && (sourceIsPluginEngine || !builtinTarget)
        ? { localAutomationSwitch: true } : {}),
      ...(params.runtimeSource ? { runtimeSource: params.runtimeSource } : {}),
      ...(params.configStaged === true ? { configStaged: true } : {}),
      ...(params.preserveModelGroupBinding === true ? { preserveModelGroupBinding: true } : {}),
      ...(params.modelGroupPickedKey ? { modelGroupPickedKey: params.modelGroupPickedKey } : {}),
      ...(params.routeChangeAttribution ? { routeChangeAttribution: params.routeChangeAttribution } : {}),
      targetAgentKind,
      model,
      providerId: normalizedProviderId,
      ...(typeof params.effort === 'string' && params.effort ? { effort: params.effort } : {}),
      ...((typeof params.fastMode === 'boolean' || params.fastMode === 'ultrafast') ? { fastMode: params.fastMode } : {}),
      ...(typeof thinking === 'boolean' ? { thinking } : {}),
      ...((agentDeviceChanges || projectedAgentDeviceChanges || (!builtinTarget && targetAgentDeviceId !== null))
        ? { targetAgentDeviceId }
        : {}),
    };
    if (deps.pendingSwitches.canRememberRemoteSelection?.() && targetAgentDeviceId && isUserPendingAgentSwitchIntent(intent) &&
        (!isDeviceLinkInvoke() || readDeviceLinkModelSelectionOrigin() === 'owner') && !intent.localAutomationSwitch) {
      intent.targetAgentDeviceId = targetAgentDeviceId;
      intent.rememberRemoteSelection = true;
    }
    if (deps.pendingSwitches.canRememberRemoteSelection?.() && targetAgentDeviceId === null && normalizedProviderId
      && isUserPendingAgentSwitchIntent(intent) && !params.scheduledModelSwitch && !params.providerGroupRelocation
      && !params.preserveModelGroupBinding && !params.modelGroupPickedKey
      && (!params.routeChangeAttribution || params.routeChangeAttribution.by === 'user')
      && (!isDeviceLinkInvoke() || readDeviceLinkModelSelectionOrigin() === 'owner') && !intent.localAutomationSwitch) {
      intent.targetAgentDeviceId = null;
      intent.rememberLocalSelection = true;
    }
    rememberExplicitAgentSelection(deps.pendingSwitches, intent, targetAgentDeviceId);
    await params.beforePendingSwitch?.();
    await deps.pendingSwitches.set(sessionId, intent, params);
    if (!intent.rememberRemoteSelection && !intent.rememberLocalSelection && !params.configStaged && !params.providerGroupRelocation && !params.scheduledModelSwitch && !params.preserveModelGroupBinding) {
      unbindModelGroupSession(sessionId);
    }
    deps.onPendingSwitchChanged?.(sessionId, projectPendingAgentSwitchIntent(intent));
    deps.log.info('agent-switch: intent registered (applies on next send)', {
      sessionId,
      targetAgentKind,
      model,
      ...(agentDeviceChanges ? { agentDeviceChange: targetAgentDeviceId ? 'other-device' : 'task-device' } : {}),
    });
    return {
      switched: false, agentKind: targetAgentKind, model, engineReady: true, deferred: true,
      pendingSwitchRevision: deps.pendingSwitches.revision?.(sessionId),
    };
  }

  const live = deps.getLiveSession(sessionId);
  if (live?.isTurnRunning()) {
    throwIpcError('SESSION_RUNNING', `Session ${sessionId} is running a turn`);
  }
  const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
  const canLookupParked =
    Boolean(deps.findParkedEngineSession) &&
    !rebuildingRoute &&
    !orcaGroupReturnRebuild &&
    !(toDbKind === 'acp' && (isProviderShareAgentDeviceId(targetAgentDeviceId) || typeof normalizedProviderId !== 'string'));
  let parked = canLookupParked
    ? await readBeforeAgentSwitch(
        toDbKind === 'acp'
          ? deps.findParkedEngineSession!(sessionId, toDbKind, currentAgentDeviceId, normalizedProviderId as string)
          : deps.findParkedEngineSession!(sessionId, toDbKind, currentAgentDeviceId),
        signal,
      )
    : null;
  const fullHistoryPage = normalizeHandoffHistoryResult(
    await readBeforeAgentSwitch(deps.listMessagesForHandoff(sessionId), signal),
  );
  const fullSourceMessages = fullHistoryPage.messages;
  throwIfAgentSwitchAborted(signal);
  const effectiveReplayClientId = params.retryClientId ?? findTrailingRefusedUserClientId(fullSourceMessages);
  const replayTarget = (subscriptionAccountChanges && params.accountReplay) || effectiveReplayClientId;
  const fromEngineName = fromDbKind === 'acp'
    ? deps.describePluginEngine?.(row.providerId) ?? PLUGIN_ENGINE_FALLBACK_LABEL
    : null;
  const toEngineName = pluginTarget?.engineName ?? null;
  const targetContextWindow = !builtinTarget
    ? (!targetAgentDeviceId && pluginTarget && typeof normalizedProviderId === 'string'
      ? deps.resolveLocalPluginHandoffWindow?.(normalizedProviderId, pluginTarget.model) ?? null
      : null)
    : targetAgentDeviceId
      ? remoteHandoffWindow ?? null
      : await readBeforeAgentSwitch(deps.resolveHandoffWindow?.({
          sessionId, agent: builtinTarget, model,
          providerId: normalizedProviderId === undefined ? row.providerId : normalizedProviderId,
          agentDeviceId: null,
        }), signal);
  const effectiveProviderId = normalizedProviderId === undefined ? row.providerId : normalizedProviderId;
  const localPluginResumeSupport =
    toDbKind === 'acp' && !targetAgentDeviceId && typeof normalizedProviderId === 'string'
      ? deps.resolveLocalPluginResumeSupport?.(normalizedProviderId) ?? null
      : null;
  let parkedDowngradedToFresh = false;
  if (parked) {
    const providerMismatch =
      parked.parkedProviderId !== undefined &&
      normalizedProviderId !== undefined &&
      (parked.parkedProviderId ?? null) !== (normalizedProviderId ?? null);
    const resumeUnsupported =
      toDbKind === 'acp' &&
      (parked.parkedNativeResumeSupported === false || localPluginResumeSupport === false);
    const overfullWindow = shouldDowngradeParkedToFresh(targetContextWindow, parked.parkedContextTokens);
    if (resumeUnsupported) {
      parked = null;
    } else if (providerMismatch || overfullWindow) {
      parked = null;
      parkedDowngradedToFresh = true;
    }
  }
  const maxUtf8Bytes = !builtinTarget
    ? resolvePluginHandoffMaxUtf8Bytes(normalizedProviderId ?? row.providerId)
    : undefined;
  const compactMode = params.scheduledModelSwitch === true || params.routeChangeAttribution?.by === 'scheduler';
  const stripAfterRefusedUserClientId =
    cleanSafetyRebuild || params.routeChangeAttribution?.reason === 'provider_safety_refusal'
      ? [params.refusedTurnClientId ?? effectiveReplayClientId].filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        )
      : [];
  const handoffOptsBase: BuildHandoffOptions = {
    fromLabel: relocating
      ? `${fromEngineName ?? agentEngineLabel(fromDbKind)} (on a different computer)`
      : fromEngineName ?? agentEngineLabel(fromDbKind),
    toLabel: toEngineName ?? agentEngineLabel(toDbKind),
    fromAgentKind: dbToMakerEngineKind(fromDbKind),
    toAgentKind: targetAgentKind,
    sessionId,
    reason: 'agent-switch',
    sqlTruncated: fullHistoryPage.truncated,
    hasCindyHelper: resolveTargetHasCindyHelper(deps, row, targetAgentKind, effectiveProviderId ?? null),
    targetContextWindow,
    ...(params.nextInputChars !== undefined ? { nextInputChars: params.nextInputChars } : {}),
    ...(maxUtf8Bytes !== undefined ? { maxUtf8Bytes } : {}),
    ...(compactMode ? { compactMode: true } : {}),
    ...(stripAfterRefusedUserClientId.length > 0 ? { stripAfterRefusedUserClientId } : {}),
    ...(await readBeforeAgentSwitch(switchCompanionRecall(deps, sessionId), signal)),
  };
  let full: ReturnType<typeof buildHandoff> | undefined;
  const buildFullHandoff = () => full ??= buildHandoff(fullSourceMessages, handoffOptsBase);
  let replay: ReturnType<typeof buildHandoff>;
  let parkedDeltaReplay: UserReplayHandoff | undefined;
  if (parked) {
    const watermark = parked;
    const isAfterWatermark = ({ createdAt, rowid }: { createdAt: number; rowid?: number }) =>
      createdAt > watermark.watermarkCreatedAt ||
      (createdAt === watermark.watermarkCreatedAt && (rowid ?? 0) > watermark.watermarkRowid);
    const deltaMessages = fullSourceMessages.filter(isAfterWatermark);
    const overflow = fullHistoryPage.overflowCursor;
    const deltaTruncated = fullHistoryPage.truncated && (!overflow || isAfterWatermark(overflow));
    const deltaOpts: BuildHandoffOptions = {
      ...handoffOptsBase,
      mode: 'delta',
      sqlTruncated: deltaTruncated,
      deltaWatermarkCreatedAt: watermark.watermarkCreatedAt,
      parkedContextTokens: watermark.parkedContextTokens ?? null,
      workStateMessages: fullSourceMessages,
    };
    replay = buildHandoff(deltaMessages, deltaOpts);
    if (replay.parkedDowngradedToFresh) {
      parked = null;
      parkedDowngradedToFresh = true;
    } else if (replayTarget) {
      parkedDeltaReplay = buildUserReplayHandoff(deltaMessages, deltaOpts, replayTarget);
    }
  } else {
    replay = buildFullHandoff();
  }

  let handoff = replay.handoff;
  const liveUsageTokens = live?.getUsageSnapshot?.().contextTokens;
  const fromContextTokens =
    typeof liveUsageTokens === 'number' && Number.isFinite(liveUsageTokens) && liveUsageTokens >= 0
      ? liveUsageTokens
      : typeof row.contextTokens === 'number' && Number.isFinite(row.contextTokens) && row.contextTokens >= 0
        ? row.contextTokens
        : null;

  const fromLiveResumeSupported =
    fromDbKind === 'acp' && !currentAgentDeviceId ? live?.canResumeAfterClose?.() : undefined;
  const fromNativeResumeSupported =
    fromDbKind !== 'acp' || currentAgentDeviceId
      ? undefined
      : typeof fromLiveResumeSupported === 'boolean'
        ? fromLiveResumeSupported
        : typeof row.providerId === 'string'
          ? deps.resolveLocalPluginResumeSupport?.(row.providerId) ?? undefined
          : undefined;

  const orcaLeadOrManagedLeavingRemote =
    (row.orcaRole === 'lead' || params.preserveModelGroupBinding === true)
    && currentAgentDeviceId !== null
    && targetAgentDeviceId !== currentAgentDeviceId;

  return deps.withCloseSuppressed(sessionId, async () => {
    const revalidateRoute = async () => {
      if (!builtinTarget) {
        pluginTarget = await admitPluginTarget();
        return;
      }
      if (!deps.assertModelRouteUsable) return;
      const rerouteAtCommit = await readBeforeAgentSwitch(deps.assertModelRouteUsable(
        builtinTarget, model, typeof normalizedProviderId === 'string' ? normalizedProviderId : null,
        sessionId, requestedAgentDeviceId,
        ...(row.remoteHostId ? [row.remoteHostId] as const : []),
      ), signal);
      if (rerouteAtCommit && typeof normalizedProviderId !== 'string') normalizedProviderId = rerouteAtCommit;
    };
    if (sshSameEngineSafetyRebuild) {
      await revalidateRoute();
    }
    if (subscriptionAccountChanges || (params.providerGroupRelocation && row.source === 'bot')) {
      await params.beforeMutation?.();
    }
    throwIfAgentSwitchAborted(signal);
    params.assertSelectionCurrent?.();
    const mayResumeNative = Boolean(parked) || Boolean(
      builtinTarget && relocating && !forcedRelocation && !cleanSafetyRebuild && !subscriptionAccountChanges
      && fromDbKind === toDbKind && deps.relocateNativeHistory && row.workingDir && (row.sdkSessionId || live),
    );
    if (mayResumeNative && !row.remoteHostId && deps.prepareWorkingDirForStart) {
      const prepareWorkingDir = deps.prepareWorkingDirForStart;
      await assertWorkingDirReadyForSwitch({
        sessionId,
        workingDir: row.workingDir ?? undefined,
        agentKind: targetAgentKind,
        remoteHostId: row.remoteHostId ?? undefined,
        preferFallbackOnMissing,
        prepareWorkingDirForStart: (id, workingDir, agentKind, remoteHostId, preflightOpts) =>
          readBeforeAgentSwitch(prepareWorkingDir(id, workingDir, agentKind, remoteHostId, preflightOpts), signal),
        assertCurrent: () => {
          if (deps.readOwnerGeneration?.() !== ownerGeneration) throw new Error('REMOTE_AGENT_ACCOUNT_CHANGED');
          throwIfAgentSwitchAborted(signal);
          params.assertSelectionCurrent?.();
        },
        log: deps.log,
        logMessage: 'agent-switch: working directory check failed before switch',
      });
    }
    if (live) {
      if (params.onRelocationMutationStart) {
        params.assertSelectionCurrent?.();
        const currentLive = deps.getLiveSession(sessionId);
        if (currentLive && currentLive !== live) throw new Error('Session runtime changed during agent relocation');
        if (currentLive && !currentLive.hasStartedClosing?.()) params.onRelocationMutationStart();
      }
      try {
        await deps.closeSession(sessionId);
      } catch (error) {
        const linkCode = orcaLeadOrManagedLeavingRemote ? agentSwitchLinkCloseErrorCode(error) : null;
        if (!linkCode) throw error;
        deps.log.warn('agent-switch: close failed while leaving a remote computer; continuing', {
          sessionId,
          code: linkCode,
        });
      }
    }

    let relocatedNativeId: string | null = null;
    let sourceNativeId = row.sdkSessionId;
    let nativeBootstrapReady = false;
    const probeQuotaNativeResume = params.providerGroupSwitchReason === 'quota-rebalance'
      && rebuildingRoute && fromDbKind === toDbKind && !forcedRelocation && !cleanSafetyRebuild
      && !isProviderShareAgentDeviceId(currentAgentDeviceId)
      && !isProviderShareAgentDeviceId(targetAgentDeviceId)
      && !groupRelocationCommit;
    const assertTransferCurrent = () => {
      if (deps.readOwnerGeneration?.() !== ownerGeneration) throw new Error('REMOTE_AGENT_ACCOUNT_CHANGED');
      throwIfAgentSwitchAborted(signal);
      params.assertSelectionCurrent?.();
      if (handoffGeneration !== undefined && deps.readPendingHandoffGeneration?.(sessionId) !== handoffGeneration) {
        throw new Error('Session history changed during agent relocation');
      }
    };
    const closeFailedNativeSession = async () => {
      if (!deps.getLiveSession(sessionId)) return;
      try {
        await deps.closeSession(sessionId);
      } catch (error) {
        deps.log.warn('agent-switch: failed native session cleanup failed; continuing fallback', {
          sessionId, error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    const restoreNativeProbeSource = async (error: unknown) => {
      const assertProbeOwner = () => {
        if (deps.readOwnerGeneration?.() !== ownerGeneration
          || (handoffGeneration !== undefined && deps.readPendingHandoffGeneration?.(sessionId) !== handoffGeneration)) {
          throw error;
        }
      };
      assertProbeOwner();
      await closeFailedNativeSession();
      assertProbeOwner();
      const restorePatch = {
        agentKind: fromDbKind, model: row.model ?? model, providerId: row.providerId,
        sdkSessionId: sourceNativeId, agentDeviceId: currentAgentDeviceId,
      };
      if (switchWriteAdmission) await deps.applyAgentSwitchToDb(sessionId, restorePatch, undefined, switchWriteAdmission);
      else await deps.applyAgentSwitchToDb(sessionId, restorePatch);
      assertProbeOwner();
      deps.setSessionProvider(sessionId, row.providerId);
      assertTransferCurrent();
    };
    if (builtinTarget && relocating && !forcedRelocation && !cleanSafetyRebuild && !subscriptionAccountChanges && fromDbKind === toDbKind && deps.relocateNativeHistory) {
      const fresh = await deps.getSessionRow(sessionId);
      assertTransferCurrent();
      if (!fresh) throw new Error('Session no longer exists');
      sourceNativeId = fresh.sdkSessionId;
      if (fresh.sdkSessionId && fresh.workingDir) {
        try {
          relocatedNativeId = await readBeforeAgentSwitch(deps.relocateNativeHistory({
            sessionId, kind: builtinTarget, nativeId: fresh.sdkSessionId, workingDir: fresh.workingDir,
            providerId: effectiveProviderId,
            fromDevice: currentAgentDeviceId, toDevice: targetAgentDeviceId, assertCurrent: assertTransferCurrent,
            onProgress: params.onNativeHistoryProgress,
          }), signal);
        } catch (error) {
          assertTransferCurrent();
          deps.log.warn('agent-switch: native history unavailable; using handoff replay', {
            sessionId, error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (relocatedNativeId) {
        handoff = nativeRelocationHandoff(await deps.peekPendingHandoff?.(sessionId));
      }
    }
    if (rebuildingRoute) assertTransferCurrent();

    if (!sshSameEngineSafetyRebuild) {
      await revalidateRoute();
      if (rebuildingRoute) assertTransferCurrent();
    }

    if (probeQuotaNativeResume && relocatedNativeId) {
      const probePatch = {
        agentKind: toDbKind, model, providerId: normalizedProviderId,
        sdkSessionId: relocatedNativeId, agentDeviceId: targetAgentDeviceId,
      };
      if (switchWriteAdmission) await deps.applyAgentSwitchToDb(sessionId, probePatch, undefined, switchWriteAdmission);
      else await deps.applyAgentSwitchToDb(sessionId, probePatch);
      if (normalizedProviderId !== undefined) deps.setSessionProvider(sessionId, normalizedProviderId);
      try {
        assertTransferCurrent();
        await bootstrapSwitchedSessionWithThinking(
          deps,
          sessionId,
          thinkingEnabled,
          true,
          switchWriteAdmission?.assertCurrent,
          preferFallbackOnMissing,
        );
        assertTransferCurrent();
        if (deps.getLiveSession(sessionId)?.sdkSessionId !== relocatedNativeId) {
          throw new Error('Native history resume did not restore the transferred session');
        }
        nativeBootstrapReady = true;
      } catch (error) {
        await restoreNativeProbeSource(error);
        if (isSwitchTargetUnavailable(error) || isWorkingDirectoryNotReadyError(error)) {
          deps.log.warn(
            isWorkingDirectoryNotReadyError(error)
              ? 'agent-switch: working directory is not ready for quota relocation; staying on the source'
              : 'agent-switch: quota relocation target cannot take the task; staying on the source',
            {
              sessionId, error: error instanceof Error ? error.message : String(error),
            },
          );
          throw error;
        }
        relocatedNativeId = null;
        replay = buildFullHandoff();
        handoff = replay.handoff;
        deps.log.warn('agent-switch: native quota relocation failed; restored source before replay fallback', {
          sessionId, error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (subscriptionAccountChanges || (params.providerGroupRelocation && row.source === 'bot')) {
      await params.beforeMutation?.();
    }
    if (rebuildingRoute) assertTransferCurrent();
    const switchAttributionFor = () => {
      const committedProviderId =
        normalizedProviderId === undefined ? row.providerId : normalizedProviderId;
      const switchActor: SessionRuntimeRouteChangeActor =
        params.routeChangeAttribution?.by ??
        (params.providerGroupRelocation
          ? 'provider-group'
          : params.scheduledModelSwitch
            ? 'scheduler'
            : params.runtimeSource === 'agent'
              ? 'agent'
              : params.configStaged
                ? 'config-sync'
                : 'user');
      const switchReason = sanitizeRouteChangeReason(
        params.routeChangeAttribution?.reason ??
          (params.providerGroupSwitchReason ??
            (params.providerGroupRelocation
              ? 'unavailable'
              : params.scheduledModelSwitch
                ? 'scheduled'
                : params.configStaged
                  ? 'config-sync'
                  : 'explicit')),
      );
      const switchAttribution = {
        at: new Date().toISOString(),
        by: switchActor,
        reason: switchReason,
      };
      return { committedProviderId, switchAttribution };
    };
    const boundaryFor = ({ committedProviderId, switchAttribution }: ReturnType<typeof switchAttributionFor>) => {
      const retry = !relocatedNativeId
        ? (parked
          ? parkedDeltaReplay
          : buildUserReplayHandoff(fullSourceMessages, handoffOptsBase, replayTarget))
        : undefined;
      const boundaryContent: AgentSwitchBoundaryContent = {
        fromAgentKind: fromDbKind,
        toAgentKind: toDbKind,
        fromModel: row.model,
        toModel: model,
        fromProviderId: row.providerId,
        toProviderId: committedProviderId,
        fromSdkSessionId: row.sdkSessionId,
        ...(fromContextTokens !== null ? { fromContextTokens } : {}),
        ...(typeof fromNativeResumeSupported === 'boolean' ? { fromNativeResumeSupported } : {}),
        ...(parked && !relocatedNativeId && handoff.length > 0 ? {
          parkedReplayWatermark: {
            sdkSessionId: parked.sdkSessionId,
            createdAt: parked.watermarkCreatedAt,
            rowid: parked.watermarkRowid,
            contextTokens: parked.parkedContextTokens,
          },
        } : {}),
        handoff,
        ...(retry && typeof replayTarget === 'object' ? { accountReplay: retry } : {}),
        ...(!relocatedNativeId ? {
          handoffCoverage: replay.handoffCoverage,
          handoffChars: replay.handoff.length,
          handoffTokens: replay.handoffTokens,
          handoffWorkLedgerCount: replay.workLedgerCount,
        } : {}),
        ...(parkedDowngradedToFresh ? { parkedDowngradedToFresh: true } : {}),
        resumed: !!(relocatedNativeId || parked),
        ...(relocating && fromDbKind === toDbKind ? { nativeHistory: relocatedNativeId ? 'restored' as const : 'fallback' as const } : {}),
        ...(relocatedNativeId ? { toSdkSessionId: relocatedNativeId } : {}),
        consumed: handoff.length === 0,
        fromAgentDeviceId: currentAgentDeviceId,
        ...(relocating
          ? {
              toAgentDeviceId: targetAgentDeviceId,
              fromAgentDeviceName: forcedRelocation ? null : deps.describeAgentDevice?.(currentAgentDeviceId) ?? null,
              toAgentDeviceName: forcedRelocation ? null : deps.describeAgentDevice?.(targetAgentDeviceId) ?? null,
              ...(params.providerGroupSwitchReason ? { switchReason: params.providerGroupSwitchReason } : {}),
            }
          : {}),
        ...(fromDbKind === 'acp' ? { fromEngineName: deps.describePluginEngine?.(row.providerId) ?? undefined } : {}),
        ...(pluginTarget ? { toEngineName: pluginTarget.engineName } : {}),
        ...(stripAfterRefusedUserClientId[0] ? { refusedTurnClientId: stripAfterRefusedUserClientId[0] } : {}),
        attribution: switchAttribution,
      };
      return { retry, boundaryContent };
    };
    let preparedAttribution: ReturnType<typeof switchAttributionFor> | undefined;
    let preparedBoundary: ReturnType<typeof boundaryFor> | undefined;
    let boundaryClientId: string | null = null;
    assertSwitchCurrent();
    params.onRelocationMutationStart?.();
    const rollbackAccount = await params.localSubscriptionAccount?.prepare?.();
    try {
      if (rollbackAccount) {
        throwIfAgentSwitchAborted(signal);
        assertSwitchCurrent();
      }
      const switchPatch: Parameters<MakerSessionAgentSwitchHandlerDeps['applyAgentSwitchToDb']>[1] = pluginTarget
        ? {
            agentKind: toDbKind,
            model,
            providerId: normalizedProviderId,
            sdkSessionId: parked?.sdkSessionId ?? null,
            effort: pluginTarget.effort,
            fastMode: pluginTarget.fastMode,
            permissionMode: pluginTarget.permissionMode,
            ...(agentDeviceChanges ? { agentDeviceId: targetAgentDeviceId } : {}),
          }
        : {
            agentKind: toDbKind,
            model,
            providerId: normalizedProviderId,
            sdkSessionId: relocatedNativeId ?? parked?.sdkSessionId ?? null,
            ...(typeof params.effort === 'string' && params.effort ? { effort: params.effort } : {}),
            ...((typeof params.fastMode === 'boolean' || params.fastMode === 'ultrafast')
              ? { fastMode: params.fastMode } : isPluginEngineKind(row.agentKind) ? { fastMode: false } : {}),
            ...(permissionMode ? { permissionMode } : {}),
            ...(agentDeviceChanges || ((orcaGroupReturnRebuild || providerConnectionChanges) && targetAgentDeviceId)
              ? { agentDeviceId: targetAgentDeviceId }
              : {}),
          };
      if (parked && !relocatedNativeId) {
        const parkedTokens = parked.parkedContextTokens ?? 0;
        switchPatch.contextTokens = Number.isFinite(parkedTokens) && parkedTokens > 0 ? parkedTokens : 0;
      }
      if (groupRelocationCommit) {
        preparedAttribution = switchAttributionFor();
        preparedBoundary = boundaryFor(preparedAttribution);
        const historyUnchanged = () => deps.readPendingHandoffGeneration?.(sessionId) === handoffGeneration;
        const groupAdmission: AgentSwitchWriteAdmission = {
          assertCurrent: () => {
            switchWriteAdmission?.assertCurrent?.();
            if (!historyUnchanged()) throw new Error(GROUP_RELOCATION_COMMIT_NOTES.history);
          },
          assertDeliveryCurrent: switchWriteAdmission?.assertDeliveryCurrent ?? switchWriteAdmission?.assertCurrent ?? (() => {}),
        };
        try {
          boundaryClientId = await groupRelocationCommit.apply(
            sessionId, switchPatch, preparedBoundary.boundaryContent, groupAdmission,
          );
        } finally {
          if (historyUnchanged()) groupRelocationCommit.reloadPendingHandoff(sessionId);
        }
      } else if (switchWriteAdmission) {
        await deps.applyAgentSwitchToDb(sessionId, switchPatch, modelChoiceCommit, switchWriteAdmission);
      } else if (modelChoiceCommit) {
        await deps.applyAgentSwitchToDb(sessionId, switchPatch, modelChoiceCommit);
      } else {
        await deps.applyAgentSwitchToDb(sessionId, switchPatch);
      }
    } catch (error) {
      await rollbackAccount?.().catch(() => {
        deps.log.warn('agent-switch: subscription binding rollback failed', { sessionId });
      });
      if (nativeBootstrapReady) await restoreNativeProbeSource(error);
      throw error;
    }
    assertSwitchCurrent();
    if (clearPreviousOverride && deps.readOwnerGeneration?.() === ownerGeneration) clearPreviousOverride();
    if (params.supersedePendingSelection && deps.pendingSwitches) {
      if (deps.pendingSwitches.get(sessionId) === supersededSelection) {
        deps.pendingSwitches.forget?.(sessionId);
      }
      if (!deps.pendingSwitches.get(sessionId)) deps.onPendingSwitchChanged?.(sessionId, null);
    }
    if (normalizedProviderId !== undefined) {
      deps.setSessionProvider(sessionId, normalizedProviderId);
    }
    if (typeof thinkingEnabled === 'boolean' && builtinTarget) {
      deps.rememberThinkingIntent?.({
        agentKind: builtinTarget,
        providerId: normalizedProviderId ?? row.providerId ?? null,
        model,
        thinking: thinkingEnabled,
      });
    }
    const providerChanged =
      normalizedProviderId !== undefined && (normalizedProviderId ?? null) !== (row.providerId ?? null);
    if (commitProviderGroupBinding) {
      await commitBindingAfterSwitch();
    } else if ((toDbKind === 'acp' || sourceIsPluginEngine) && !params.providerGroupRelocation && !(cleanSafetyRebuild && sameEngine)) {
      await clearBindingAfterSwitch();
    } else if (
      params.providerGroupRelocation !== true &&
      !groupResolvedToCurrentPosition &&
      (agentDeviceChanges || providerChanged)
    ) {
      const keepLocalBinding =
        !agentDeviceChanges && row.providerId === null && typeof normalizedProviderId === 'string'
          ? { agentDeviceId: targetAgentDeviceId, providerId: normalizedProviderId }
          : undefined;
      await clearBindingAfterSwitch(keepLocalBinding ? { keepLocalBinding } : undefined);
    }
    if (params.applyNow === true && params.localSubscriptionAccount) {
      assertSwitchCurrent();
      try {
        await params.localSubscriptionAccount.commit();
      } catch (error) {
        assertSwitchCurrent();
        deps.log.warn('agent-switch: subscription account binding failed after switch committed', {
          sessionId,
          err: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const { committedProviderId, switchAttribution } = preparedAttribution ?? switchAttributionFor();
    if (!params.configStaged && !params.providerGroupRelocation && !params.scheduledModelSwitch && !params.preserveModelGroupBinding) {
      unbindModelGroupSession(sessionId);
    } else if (params.providerGroupRelocation && committedProviderId) {
      const existingBinding = readModelGroupSessionBinding(sessionId, { repair: false });
      if (existingBinding) {
        bindModelGroupSession(
          sessionId,
          existingBinding.selection,
          modelGroupCandidateKey({
            agentKind: toDbKind,
            model,
            providerId: committedProviderId,
            agentDeviceId: targetAgentDeviceId ?? undefined,
          }),
        );
      }
    }
    recordSessionRuntimeRouteChange(
      sessionId,
      {
        at: switchAttribution.at,
        by: switchAttribution.by,
        reason: switchAttribution.reason,
        from: {
          agentKind: dbToMakerEngineKind(fromDbKind),
          model: row.model,
          providerId: row.providerId,
          agentDeviceId: currentAgentDeviceId,
        },
        to: {
          agentKind: targetAgentKind,
          model,
          providerId: committedProviderId,
          agentDeviceId: targetAgentDeviceId,
        },
      },
      { force: forcedRelocation },
    );

    const { retry, boundaryContent } = preparedBoundary ?? boundaryFor({ committedProviderId, switchAttribution });
    assertSwitchCurrent();
    if (!groupRelocationCommit) {
      try {
        boundaryClientId = switchWriteAdmission
          ? await deps.insertBoundaryMessage(sessionId, boundaryContent, undefined, switchWriteAdmission)
          : await deps.insertBoundaryMessage(sessionId, boundaryContent);
      } catch (err) {
        assertSwitchCurrent();
        deps.log.warn('agent-switch: boundary message insert failed (degraded)', {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    assertSwitchCurrent();
    if (cleanSafetyRebuild) {
      deps.setPendingHandoff(sessionId, handoff, handoffGeneration, retry, { cleanSafetyRebuild: true });
    } else if (retry) {
      deps.setPendingHandoff(sessionId, handoff, handoffGeneration, retry);
    } else {
      deps.setPendingHandoff(sessionId, handoff, handoffGeneration);
    }

    let engineReady = true;
    let bootstrapError: string | undefined;
    let resumed = !!(relocatedNativeId || parked);
    let retryPending = false;
    if ((toDbKind !== 'acp' || parked) && !nativeBootstrapReady && (relocatedNativeId || parked || !params.skipBootstrap)) {
      assertSwitchCurrent();
      try {
        await bootstrapSwitchedSessionWithThinking(
          deps,
          sessionId,
          thinkingEnabled,
          !!relocatedNativeId,
          switchWriteAdmission?.assertCurrent,
          preferFallbackOnMissing,
        );
        if (rebuildingRoute) assertTransferCurrent();
        if (relocatedNativeId && deps.getLiveSession(sessionId)?.sdkSessionId !== relocatedNativeId) {
          throw new Error('Native history resume did not restore the transferred session');
        }
      } catch (err) {
        assertSwitchCurrent();
        if (rebuildingRoute) assertTransferCurrent();
        if (parked && !relocatedNativeId && isWorkingDirectoryNotReadyError(err)) {
          engineReady = false;
          bootstrapError = err.message;
          deps.log.warn('agent-switch: working directory became unavailable before parked resume; next send will lazy-create', {
            sessionId,
            targetAgentKind,
            err: err.message,
          });
        } else if (relocatedNativeId || parked) {
          if (relocatedNativeId) {
            await closeFailedNativeSession();
            assertTransferCurrent();
          }
          deps.log.warn('agent-switch: resume parked session failed; fallback to fresh + full handoff', {
            sessionId,
            targetAgentKind,
            parkedSdkSessionId: relocatedNativeId ?? parked?.sdkSessionId,
            err: err instanceof Error ? err.message : String(err),
          });
          resumed = false;
          const full = buildFullHandoff();
          const fullHandoff = full.handoff;
          handoff = fullHandoff;
          replay = full;
          const fallbackBoundaryContent: AgentSwitchBoundaryContent = {
            ...boundaryContent,
            handoff: full.handoff,
            handoffCoverage: full.handoffCoverage,
            handoffChars: full.handoff.length,
            handoffTokens: full.handoffTokens,
            handoffWorkLedgerCount: full.workLedgerCount,
            consumed: full.handoff.length === 0,
            resumed: false,
            parkedReplayWatermark: undefined,
            ...(relocatedNativeId ? { nativeHistory: 'fallback' as const, toSdkSessionId: undefined } : {}),
          };
          let fallbackCommitted = false;
          if (boundaryClientId) {
            assertSwitchCurrent();
            try {
              if (switchWriteAdmission) {
                await deps.applyResumeFallbackAtomically(
                  sessionId,
                  boundaryClientId,
                  fallbackBoundaryContent,
                  switchWriteAdmission,
                );
              } else {
                await deps.applyResumeFallbackAtomically(
                  sessionId,
                  boundaryClientId,
                  fallbackBoundaryContent,
                );
              }
              fallbackCommitted = true;
            } catch (err2) {
              assertSwitchCurrent();
              const pendingIntent: PendingAgentSwitchIntent = {
                ...(params.runtimeSource ? { runtimeSource: params.runtimeSource } : {}),
                ...(params.configStaged === true ? { configStaged: true } : {}),
                targetAgentKind,
                model,
                providerId: normalizedProviderId,
                ...(typeof params.effort === 'string' && params.effort ? { effort: params.effort } : {}),
                ...((typeof params.fastMode === 'boolean' || params.fastMode === 'ultrafast') ? { fastMode: params.fastMode } : {}),
                resumeFallbackRecovery: {
                  boundaryClientId,
                  boundaryContent: fallbackBoundaryContent,
                  handoff: fullHandoff,
                  handoffClearEpoch: handoffGeneration,
                },
              };
              if (switchWriteAdmission?.assertCurrent) {
                await deps.pendingSwitches?.set(sessionId, pendingIntent, { assertSelectionCurrent: switchWriteAdmission.assertCurrent });
              } else {
                await deps.pendingSwitches?.set(sessionId, pendingIntent);
              }
              engineReady = false;
              retryPending = true;
              deps.log.warn('agent-switch: atomic resume fallback failed; intent retained for retry', {
                sessionId,
                err: err2 instanceof Error ? err2.message : String(err2),
              });
            }
          } else {
            assertSwitchCurrent();
            const pendingIntent: PendingAgentSwitchIntent = {
              ...(params.runtimeSource ? { runtimeSource: params.runtimeSource } : {}),
              ...(params.configStaged === true ? { configStaged: true } : {}),
              targetAgentKind,
              model,
              providerId: normalizedProviderId,
              ...(typeof params.effort === 'string' && params.effort ? { effort: params.effort } : {}),
              ...((typeof params.fastMode === 'boolean' || params.fastMode === 'ultrafast') ? { fastMode: params.fastMode } : {}),
              resumeFallbackRecovery: {
                boundaryClientId: null,
                boundaryContent: fallbackBoundaryContent,
                handoff: fullHandoff,
                handoffClearEpoch: handoffGeneration,
              },
            };
            if (switchWriteAdmission?.assertCurrent) {
              await deps.pendingSwitches?.set(sessionId, pendingIntent, { assertSelectionCurrent: switchWriteAdmission.assertCurrent });
            } else {
              await deps.pendingSwitches?.set(sessionId, pendingIntent);
            }
            engineReady = false;
            retryPending = true;
            deps.log.warn('agent-switch: resume fallback has no boundary row; intent retained for retry', {
              sessionId,
            });
          }
          const fallbackRetry = buildUserReplayHandoff(fullSourceMessages, handoffOptsBase, replayTarget);
          if (cleanSafetyRebuild) {
            deps.setPendingHandoff(sessionId, fullHandoff, handoffGeneration, fallbackRetry, { cleanSafetyRebuild: true });
          } else if (fallbackRetry) {
            deps.setPendingHandoff(sessionId, fullHandoff, handoffGeneration, fallbackRetry);
          } else {
            deps.setPendingHandoff(sessionId, fullHandoff, handoffGeneration);
          }
          if (fallbackCommitted && toDbKind !== 'acp' && !isWorkingDirectoryNotReadyError(err)) {
            assertSwitchCurrent();
            try {
              await bootstrapSwitchedSessionWithThinking(
                deps,
                sessionId,
                thinkingEnabled,
                false,
                switchWriteAdmission?.assertCurrent,
                preferFallbackOnMissing,
              );
            } catch (err2) {
              assertSwitchCurrent();
              engineReady = false;
              bootstrapError = err2 instanceof Error ? err2.message : String(err2);
              deps.log.warn('agent-switch: fresh bootstrap after resume fallback failed', {
                sessionId,
                targetAgentKind,
                err: err2 instanceof Error ? err2.message : String(err2),
              });
            }
          } else if (isWorkingDirectoryNotReadyError(err)) {
            engineReady = false;
            bootstrapError = err.message;
          }
        } else {
          engineReady = false;
          bootstrapError = err instanceof Error ? err.message : String(err);
          deps.log.warn('agent-switch: bootstrap new engine failed; next send will lazy-create', {
            sessionId,
            targetAgentKind,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    deps.log.info('agent-switch: switched', {
      sessionId,
      from: fromDbKind,
      to: toDbKind,
      model,
      engineReady,
      resumed,
      handoffMode: handoff.length === 0 ? 'empty' : replay.effectiveMode,
      handoffCoverage: replay.handoffCoverage,
      handoffChars: handoff.length,
      handoffTokens: replay.handoffTokens,
      handoffBytes: replay.handoffBytes,
      workLedgerCount: replay.workLedgerCount,
      ...(parkedDowngradedToFresh ? { parkedDowngradedToFresh: true } : {}),
      ...(compactMode ? { compactMode: true } : {}),
      ...(agentDeviceChanges ? { agentDeviceChange: targetAgentDeviceId ? 'other-device' : 'task-device' } : {}),
      ...(forcedRelocation ? { agentDeviceChange: 'reassigned-by-provider-group' } : {}),
    });
    return {
      switched: true,
      agentKind: targetAgentKind,
      model,
      engineReady,
      ...(bootstrapError !== undefined ? { bootstrapError } : {}),
      ...(retryPending ? { retryPending: true } : {}),
    };
  });
}

export class UserRouteSelectionMarkerError extends Error {
  readonly cause: unknown;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'UserRouteSelectionMarkerError';
    this.cause = cause;
  }
}

async function noteLandedUserRouteSelection(
  deps: MakerSessionAgentSwitchHandlerDeps,
  sessionId: string,
  intent: PendingAgentSwitchIntent,
): Promise<void> {
  if (!isUserPendingAgentSwitchIntent(intent)) return;
  try {
    await deps.onUserRouteSelectionLanded?.(sessionId);
  } catch (err) {
    deps.log.warn('failed to record landed user route selection', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    if (!deps.pendingSwitches?.get(sessionId)) await deps.pendingSwitches?.set(sessionId, intent);
    throw new UserRouteSelectionMarkerError(err);
  }
}

const pendingAgentSwitchApplyInFlight = new Map<string, Promise<void>>();

export function settleSystemRouteSwitchIntent(input: {
  stagedIntent: unknown;
  remainingIntent: unknown;
  sessionIdle: boolean;
}): 'applied' | 'staged' | 'failed' {
  const { stagedIntent, remainingIntent, sessionIdle } = input;
  if (!remainingIntent) return 'applied';
  if ((remainingIntent as { resumeFallbackRecovery?: unknown } | null)?.resumeFallbackRecovery) {
    return 'staged';
  }
  if (remainingIntent !== stagedIntent || !sessionIdle) return 'staged';
  return 'failed';
}

export function applyPendingAgentSwitchIfIdle(
  deps: MakerSessionAgentSwitchHandlerDeps,
  sessionId: string,
  opts?: {
    bootstrapAfterSwitch?: boolean;
    signal?: AbortSignal;
    expectedRevision?: number;
    nextInputChars?: number;
    inputClientId?: string;
    scheduled?: boolean;
    retryClientId?: string;
    accountReplay?: UserReplayTarget;
    cleanSafetyRebuild?: {
      retryClientId?: string;
      refusedTurnClientId?: string;
      onlyIfTrailingRefusal?: boolean;
    };
  },
): Promise<void> {
  if (opts?.scheduled && deps.pendingSwitches?.get(sessionId)?.localAutomationSwitch) return Promise.resolve();
  if (opts?.expectedRevision !== undefined && (!deps.pendingSwitches?.get(sessionId)
    || deps.pendingSwitches.revision?.(sessionId) !== opts.expectedRevision)) {
    throwIpcError('HARNESS_SWITCH_NOT_READY', 'The selected computer changed before retry; confirm the new selection and retry');
  }
  const existing = pendingAgentSwitchApplyInFlight.get(sessionId);
  if (existing) return existing;

  let run: Promise<void>;
  // eslint-disable-next-line prefer-const
  run = (async () => {
    if (deps.pendingSwitches?.restore) {
      const owner = deps.readOwnerGeneration?.();
      await deps.pendingSwitches.restore(sessionId);
      if (deps.readOwnerGeneration?.() !== owner) throwIpcError('PRECONDITION_FAILED', 'Account changed before applying the model choice');
      if (opts?.expectedRevision !== undefined && deps.pendingSwitches.revision?.(sessionId) !== opts.expectedRevision) {
        throwIpcError('HARNESS_SWITCH_NOT_READY', 'The selected computer changed before retry; confirm the new selection and retry');
      }
    }
    throwIfAgentSwitchAborted(opts?.signal);
    const intent = deps.pendingSwitches?.get(sessionId);
    if (!intent) return;
    const intentRevision = deps.pendingSwitches?.revision?.(sessionId);
    const runtimePending = intent.rememberAgentSelection ? getPendingSessionRuntimeMutation(sessionId) : null;
    const cancelRejectedRuntimePending = () => {
      if (runtimePending?.source === 'agent' && runtimePending.profile.agentKind === intent.targetAgentKind
        && runtimePending.profile.model === intent.model
        && (runtimePending.profile.providerId ?? null) === (intent.providerId ?? null)
        && getPendingSessionRuntimeMutation(sessionId) === runtimePending) {
        cancelPendingSessionRuntimeMutation(sessionId, runtimePending.generation);
      }
    };
    const live = deps.getLiveSession(sessionId);
    if (live?.isTurnRunning()) return;
    const preparation = new AbortController();
    const preparationTimer = setTimeout(() => preparation.abort(createIpcError('HARNESS_SWITCH_NOT_READY',
      'Model switch preparation timed out after 120 seconds without progress')), 120_000);
    const signal = opts?.signal ? AbortSignal.any([opts.signal, preparation.signal]) : preparation.signal;
    const publishPreparation = (preparation: PendingAgentSwitchIntent['preparation'], error?: unknown) => {
      if (deps.pendingSwitches?.get(sessionId) !== intent) return;
      intent.preparation = preparation;
      intent.preparationError = error === undefined ? undefined
        : redactLocalPathText(redactSensitiveText(error instanceof Error ? error.message : String(error))).slice(0, 4000);
      deps.onPendingSwitchChanged?.(sessionId, projectPendingAgentSwitchIntent(intent));
    };
    const assertSelectionCurrent = () => {
      if (deps.pendingSwitches?.get(sessionId) !== intent) {
        throwIpcError('HARNESS_SWITCH_NOT_READY', 'Model selection changed during preparation; retry with the latest selection');
      }
    };
    try {
      publishPreparation('preparing');
      let preserveModelGroupBinding = intent.preserveModelGroupBinding === true;
      let binding: SessionModelChoiceCommit['binding'] = null;
      if (intent.modelGroupPickedKey) {
        const current = intent.targetAgentDeviceId === undefined ? await deps.getSessionRow(sessionId) : undefined;
        assertSelectionCurrent();
        throwIfAgentSwitchAborted(signal);
        if (current !== null) binding = matchingModelGroupBinding(sessionId, {
          ...projectPendingModelGroupTarget(intent),
          agentDeviceId: intent.targetAgentDeviceId === undefined ? current?.agentDeviceId : intent.targetAgentDeviceId,
        }, intent.modelGroupPickedKey);
        preserveModelGroupBinding = !!binding;
      }
      const modelChoiceCommit = intent.persistedModelChoice ? { expected: intent.persistedModelChoice, binding } : undefined;
      if (intent.sameAgentSelection) {
        if (intent.rememberRemoteSelection || intent.rememberLocalSelection) {
          const row = await deps.getSessionRow(sessionId);
          assertSelectionCurrent();
          if (!row || row.status === 'deleted' || (row.agentDeviceId ?? null) !== intent.targetAgentDeviceId ||
              (intent.rememberLocalSelection && !!row.remoteHostId) ||
              normalizeDbEngineKind(row.agentKind) !== makerToDbEngineKind(intent.targetAgentKind)) {
            throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The task location changed; select a model again');
          }
          if (row.agentDeviceId && intent.targetAgentKind !== 'acp') {
            await readBeforeAgentSwitch(deps.assertAgentDeviceRouteUsable?.(
              row.agentDeviceId, intent.targetAgentKind, intent.model, intent.providerId ?? null, { live: true },
            ), signal);
          }
          assertSelectionCurrent();
        }
        if (!deps.selectSameAgentModel) throw new Error('model selection apply is unavailable');
        const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
        const access = sharedTask ? createSharedTaskPendingSelectionGuard(sharedTask, sessionId) : undefined;
        access?.();
        if (intent.requiresModelReselection) {
          const reselectionCode = intent.reselectionFailureCode ?? 'MODEL_SELECTION_UNAVAILABLE';
          if (reselectionCode === 'MODEL_CONTEXT_USAGE_UNKNOWN') {
            const names = intent.reselectionModelNames;
            throwIpcError(reselectionCode, 'Current context usage cannot be verified; choose the model again'
              + modelSwitchNamesSuffix(names?.current ?? undefined, names?.target ?? undefined));
          }
          throwIpcError(reselectionCode, reselectionCode === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'
            ? 'The target context window cannot be verified; choose the model again'
            : 'Select an available model before sending');
        }
        const applyIntent = { ...intent, preserveModelGroupBinding, modelChoiceCommit: intent.modelChoiceCommit ?? modelChoiceCommit };
        const applySelection = () => deps.selectSameAgentModel!(
          sessionId, applyIntent, true, assertSelectionCurrent, undefined, access, opts?.nextInputChars,
        );
        const result = await (sharedTask ? runOutsideDeviceLinkInvokeContext(applySelection) : applySelection());
        if (result.deferred && deps.projectDeferredCredentialSwitchIntent?.(sessionId)) {
          throw new CredentialModeSwitchBusyError([sessionId]);
        }
        if (result.deferred || result.superseded) {
          throw new Error('model selection could not be applied before send');
        }
        await noteLandedUserRouteSelection(deps, sessionId, intent);
        if (result.commitSubscriptionHandoff) assertSelectionCurrent();
        if (deps.pendingSwitches?.get(sessionId) === intent) {
          if (result.commitSubscriptionHandoff && deps.pendingSwitches.forget) deps.pendingSwitches.forget(sessionId);
          else await deps.pendingSwitches.clear(sessionId);
          deps.onPendingSwitchChanged?.(sessionId, null);
        }
        if (result.commitSubscriptionHandoff &&
          (deps.pendingSwitches?.get(sessionId) || !result.commitSubscriptionHandoff())) {
          throw new Error('The task subscription account changed');
        }
        throwIfAgentSwitchAborted(opts?.signal);
        if (opts?.bootstrapAfterSwitch && !result.commitSubscriptionHandoff &&
            !result.deferForAccountHandoff && !deps.getLiveSession(sessionId)) {
          try {
            await bootstrapSwitchedSessionWithThinking(
              deps,
              sessionId,
              intent.thinking,
              false,
              undefined,
              opts?.scheduled === true,
            );
          } catch (err) {
            if (!isWorkingDirectoryNotReadyError(err)) throw err;
            deps.log.warn('agent-switch: same-agent bootstrap skipped while working directory is not ready', {
              sessionId,
              err: err.message,
            });
          }
        }
        return;
      }
      if (intent.resumeFallbackRecovery) {
        const recovery = intent.resumeFallbackRecovery;
        throwIfAgentSwitchAborted(opts?.signal);
        const recoveryHandoffGeneration = recovery.handoffClearEpoch;
        const boundaryClientId = recovery.boundaryClientId ??
          await deps.insertBoundaryMessage(sessionId, recovery.boundaryContent);
        recovery.boundaryClientId = boundaryClientId;
        await deps.applyResumeFallbackAtomically(
          sessionId,
          boundaryClientId,
          recovery.boundaryContent,
        );
        deps.setPendingHandoff(sessionId, recovery.handoff, recoveryHandoffGeneration);
        await noteLandedUserRouteSelection(deps, sessionId, intent);
        if (deps.pendingSwitches?.get(sessionId) === intent) {
          await deps.pendingSwitches.clear(sessionId);
          deps.onPendingSwitchChanged?.(sessionId, null);
        }
        return;
      }
      let applyCleanSafetyRebuild = false;
      if (opts?.cleanSafetyRebuild) {
        if (opts.cleanSafetyRebuild.onlyIfTrailingRefusal) {
          const historyPage = normalizeHandoffHistoryResult(
            await readBeforeAgentSwitch(deps.listMessagesForHandoff(sessionId), signal),
          );
          throwIfAgentSwitchAborted(signal);
          assertSelectionCurrent();
          applyCleanSafetyRebuild = hasTrailingSafetyRefusal(historyPage.messages);
        } else {
          applyCleanSafetyRebuild = true;
        }
      }
      const result = await performSessionAgentSwitch(deps, {
        sessionId,
        targetAgentKind: intent.targetAgentKind,
        runtimeSource: intent.runtimeSource,
        configStaged: intent.configStaged,
        localWindowRequest: intent.localAutomationSwitch,
        ...(intent.rememberRemoteSelection ? { requireLiveRemoteAdmission: true as const } : {}),
        ...(intent.rememberLocalSelection ? { requireStoredLocalModel: true as const } : {}),
        ...(modelChoiceCommit ? { modelChoiceCommit } : {}),
        model: intent.model,
        providerId: intent.providerId,
        effort: intent.effort,
        fastMode: intent.fastMode,
        thinking: intent.thinking,
        agentDeviceId: intent.targetAgentDeviceId,
        nextInputChars: opts?.nextInputChars,
        skipBootstrap: opts?.bootstrapAfterSwitch !== true,
        ...(opts?.scheduled === true ? { preferFallbackOnMissing: true } : {}),
        accountReplay: opts?.accountReplay,
        ...(opts?.retryClientId ? { retryClientId: opts.retryClientId } : {}),
        ...(preserveModelGroupBinding ? { preserveModelGroupBinding: true, modelGroupPickedKey: intent.modelGroupPickedKey } : {}),
        ...(intent.routeChangeAttribution ? { routeChangeAttribution: intent.routeChangeAttribution } : {}),
        ...(applyCleanSafetyRebuild ? {
          cleanSafetyRebuild: true,
          ...(opts?.cleanSafetyRebuild?.retryClientId ? { retryClientId: opts.cleanSafetyRebuild.retryClientId } : {}),
          ...(opts?.cleanSafetyRebuild?.refusedTurnClientId ? { refusedTurnClientId: opts.cleanSafetyRebuild.refusedTurnClientId } : {}),
        } : {}),
        applyNow: true,
        signal,
        onNativeHistoryProgress: () => preparationTimer.refresh(),
        assertSelectionCurrent,
      });
      if (result.retryPending && intent.runtimeSource === 'agent') {
        throwIpcError('HARNESS_SWITCH_NOT_READY', 'Harness switch recovery is pending; retry the send after recovery');
      }
      if (!result.retryPending) {
        if (result.sameEngineSuperseded !== true) {
          await noteLandedUserRouteSelection(deps, sessionId, intent);
        }
        if (deps.pendingSwitches?.get(sessionId) === intent) {
          await deps.pendingSwitches.clear(sessionId);
          deps.onPendingSwitchChanged?.(sessionId, null);
        }
      }
      throwIfAgentSwitchAborted(opts?.signal);
    } catch (err) {
      const applyFailureCode = isIpcError(err) ? err.code : undefined;
      const rejectedToolSelection = intent.sameAgentSelection && isExplicitAgentSwitchIntent(intent)
        && !isDeviceLinkInvoke() && !opts?.signal?.aborted && applyFailureCode === 'MODEL_CONTEXT_USAGE_UNKNOWN';
      const clearRejectedSelection = rejectedToolSelection || (intent.configStaged === true
        && (applyFailureCode === 'MODEL_CONTEXT_USAGE_UNKNOWN' || isContextUsageUnknownError(err)));
      const withdrawableContextFailure = deps.enableFailedSwitchWithdrawal && !opts?.signal?.aborted
        && applyFailureCode === 'MODEL_CONTEXT_USAGE_UNKNOWN' && isUserPendingAgentSwitchIntent(intent);
      if (withdrawableContextFailure && intentRevision !== undefined
        && deps.pendingSwitches?.get(sessionId) === intent
        && deps.pendingSwitches.revision?.(sessionId) === intentRevision) {
        agentSwitchWithdrawals.set(intent, { token: randomUUID(), revision: intentRevision, preparation: 'failed' });
      } else {
        agentSwitchWithdrawals.delete(intent);
      }
      publishPreparation(opts?.signal?.aborted ? undefined : 'failed', opts?.signal?.aborted ? undefined : err);
      const requiresReselection = applyFailureCode === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'
        || applyFailureCode === 'MODEL_SELECTION_UNAVAILABLE'
        || (applyFailureCode === 'MODEL_CONTEXT_USAGE_UNKNOWN' && isUserPendingAgentSwitchIntent(intent));
      if (intent.sameAgentSelection && isUserPendingAgentSwitchIntent(intent) && requiresReselection) {
        intent.requiresModelReselection = true;
        intent.reselectionFailureCode = applyFailureCode;
        if (applyFailureCode === 'MODEL_CONTEXT_USAGE_UNKNOWN' && err instanceof Error) {
          intent.reselectionModelNames = readModelSwitchNames(err.message);
        }
      }
      if (isUserPendingAgentSwitchIntent(intent) && intent.rememberLocalSelection && !opts?.scheduled
        && !opts?.signal?.aborted && opts?.inputClientId && applyFailureCode === 'MODEL_SELECTION_UNAVAILABLE') {
        try {
          await deps.pendingSwitches?.rememberBlockedLocalInput?.(sessionId, intent, opts.inputClientId);
        } catch {
          deps.log.warn('agent-switch: could not save the blocked queued input', { sessionId });
        }
      }
      if (clearRejectedSelection || (intent.sameAgentSelection && requiresReselection)) {
        if (!isUserPendingAgentSwitchIntent(intent) && deps.pendingSwitches?.get(sessionId) === intent) {
          if (clearRejectedSelection && deps.pendingSwitches.clearIfRevision && intentRevision !== undefined) {
            try {
              if (await clearPendingAgentSwitchIfUnchanged(deps.pendingSwitches, sessionId, { intent, revision: intentRevision })) {
                cancelRejectedRuntimePending();
                deps.onPendingSwitchChanged?.(sessionId, null);
              }
            } catch {
              deps.log.warn('agent-switch: could not clear the rejected model selection', { sessionId });
            }
          } else {
            try {
              await deps.pendingSwitches.clear(sessionId);
              cancelRejectedRuntimePending();
              deps.onPendingSwitchChanged?.(sessionId, null);
            } catch {
              deps.log.warn('agent-switch: could not clear the unavailable selection', { sessionId });
            }
          }
        }
        deps.log.warn('agent-switch: deterministic apply failure; intent not retried', {
          sessionId,
          targetAgentKind: intent.targetAgentKind,
          code: applyFailureCode,
        });
        throw err;
      }
      deps.log.warn('agent-switch: pending apply failed; intent retained for next send', {
        sessionId,
        targetAgentKind: intent.targetAgentKind,
        err: err instanceof Error ? err.message : String(err),
      });
      if (
        opts?.signal?.aborted ||
        err instanceof UserRouteSelectionMarkerError ||
        isWorkingDirectoryNotReadyError(err) ||
        withdrawableContextFailure ||
        intent.sameAgentSelection ||
        intent.runtimeSource === 'agent' ||
        intent.targetAgentDeviceId !== undefined ||
        intent.localAutomationSwitch ||
        intent.targetAgentKind === 'acp' ||
        (isUserPendingAgentSwitchIntent(intent) && (await deps.getSessionRow(sessionId))?.source === 'bot')
      ) {
        throw err;
      }
    } finally {
      clearTimeout(preparationTimer);
    }
  })().finally(() => {
    if (pendingAgentSwitchApplyInFlight.get(sessionId) === run) {
      pendingAgentSwitchApplyInFlight.delete(sessionId);
    }
  });
  pendingAgentSwitchApplyInFlight.set(sessionId, run);
  return run;
}

export async function prepareCleanSafetyRebuildForSession(
  deps: MakerSessionAgentSwitchHandlerDeps,
  sessionId: string,
  options?: {
    retryClientId?: string;
    refusedTurnClientId?: string;
    onlyIfTrailingRefusal?: boolean;
    signal?: AbortSignal;
  },
): Promise<boolean> {
  throwIfAgentSwitchAborted(options?.signal);
  if (deps.hasCleanSafetyRebuild?.(sessionId)) return false;
  const live = deps.getLiveSession(sessionId);
  if (live?.isTurnRunning()) return false;
  const row = await readBeforeAgentSwitch(deps.getSessionRow(sessionId), options?.signal);
  throwIfAgentSwitchAborted(options?.signal);
  const hasPendingNonCleanHandoff = Boolean(
    !deps.hasCleanSafetyRebuild?.(sessionId) && (await deps.peekPendingHandoff?.(sessionId)),
  );
  if (
    !row
    || row.status === 'deleted'
    || row.source === 'review'
    || !row.model
    || (!live && !row.sdkSessionId && !hasPendingNonCleanHandoff)
  ) {
    return false;
  }
  const pluginEngine = isPluginEngineKind(row.agentKind);
  if (
    pluginEngine
    && (row.remoteHostId || !row.providerId || getDeviceLinkInvokeContext()?.sharedTask || !isPluginEngineSwitchSourceAllowed(row.source))
  ) {
    return false;
  }
  if (options?.onlyIfTrailingRefusal) {
    const historyPage = normalizeHandoffHistoryResult(
      await readBeforeAgentSwitch(deps.listMessagesForHandoff(sessionId), options?.signal),
    );
    throwIfAgentSwitchAborted(options?.signal);
    if (!hasTrailingSafetyRefusal(historyPage.messages)) return false;
  }
  const targetAgentKind: EngineKind = pluginEngine ? 'acp' : dbToMakerAgentKind(row.agentKind);
  const result = await performSessionAgentSwitch(deps, {
    sessionId,
    targetAgentKind,
    model: row.model,
    providerId: row.providerId,
    ...(typeof row.effort === 'string' && row.effort.length > 0 ? { effort: row.effort } : {}),
    agentDeviceId: row.agentDeviceId ?? null,
    applyNow: true,
    cleanSafetyRebuild: true,
    preserveModelGroupBinding: true,
    skipBootstrap: true,
    ...(options?.retryClientId ? { retryClientId: options.retryClientId } : {}),
    ...(options?.refusedTurnClientId ? { refusedTurnClientId: options.refusedTurnClientId } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
    routeChangeAttribution: { by: 'user', reason: 'provider_safety_refusal' },
  });
  return result.switched;
}

export function readSwitchOptionsConfirmedContextWindow(options: unknown): unknown {
  return options && typeof options === 'object' && !Array.isArray(options)
    ? (options as { confirmedContextWindow?: unknown }).confirmedContextWindow : undefined;
}

export function readSwitchOptionsAgentDeviceId(options: unknown): unknown {
  return options && typeof options === 'object' && !Array.isArray(options) && 'agentDeviceId' in options
    ? (options as { agentDeviceId?: unknown }).agentDeviceId
    : undefined;
}

export function readSwitchOptionsBatchExpected(options: unknown): BatchPermissionExpectation | undefined {
  if (!options || typeof options !== 'object' || Array.isArray(options) || !('batchExpected' in options)) return undefined;
  return parseBatchPermissionExpectation((options as { batchExpected?: unknown }).batchExpected);
}

export function registerMakerSessionAgentSwitchHandler(
  registry: IpcHandlerRegistry,
  deps: MakerSessionAgentSwitchHandlerDeps,
  onUserSwitchRequested?: (event: unknown, sessionId: string) => void,
): void {
  registry.handle(
    MAKER_INVOKE.SWITCH_SESSION_AGENT,
    async (
      event,
      sessionId: unknown,
      targetAgentKind: unknown,
      model: unknown,
      providerId: unknown,
      effort: unknown,
      fastMode: unknown,
      options?: unknown,
      thinking?: unknown,
    ) => {
      const context = getDeviceLinkInvokeContext();
      const confirmedContextWindow = readSwitchOptionsConfirmedContextWindow(options);
      if (isDeviceLinkInvoke() && confirmedContextWindow !== undefined) {
        throwIpcError('PRECONDITION_FAILED', 'remote model-window confirmation is unsupported');
      }
      const agentDeviceId = readSwitchOptionsAgentDeviceId(options);
      const batchExpected = readSwitchOptionsBatchExpected(options);
      if (agentDeviceId !== undefined && context?.sharedTask) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'shared task guests cannot move the agent to another computer');
      }
      const guard = createSharedTaskSettingGuard(context?.sharedTask, String(sessionId), context?.sharedTaskSetting ?? { admitted: false });
      const request = {
        sessionId,
        targetAgentKind,
        model,
        providerId,
        effort,
        fastMode,
        ...(confirmedContextWindow !== undefined ? { confirmedContextWindow } : {}),
        ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
        thinking,
        assertSelectionCurrent: guard.admit,
      };
      const notifySwitch = (id: string) => {
        if (!onUserSwitchRequested) return;
        guard();
        onUserSwitchRequested(event, id);
        deps.cancelPendingRemoteStart?.(id, new Error(PROVIDER_GROUP_SUPERSEDED_ERROR));
      };
      const localWindowRequest = !!onUserSwitchRequested && !isDeviceLinkInvoke();
      try {
        const { sessionId: id } = validateAgentSwitchRequest(request);
        if (batchExpected) {
          if (isDeviceLinkInvoke() || !deps.createBatchGuard) {
            throwIpcError('UNSUPPORTED_CAPABILITY', 'Local batch switch guard required');
          }
          const batch = deps.createBatchGuard(event, id, batchExpected);
          return await batch.run(() => {
            notifySwitch(id);
            return performSessionAgentSwitch(deps, {
              ...request, localWindowRequest, beforePendingSwitch: batch.assertCurrent,
              assertSelectionCurrent: () => { batch.assertIdle(); guard.admit(); },
            });
          });
        }
        notifySwitch(id);
        const run = () => performSessionAgentSwitch(deps, { ...request, localWindowRequest });
        return await (deps.withSessionLock ? deps.withSessionLock(id, run) : run());
      } catch (err) {
        deps.log.warn('agent-switch: switch request failed', {
          sessionId: typeof sessionId === 'string' ? sessionId : undefined,
          code: isIpcError(err) ? err.code : undefined,
        });
        throw err;
      }
    },
  );
  registry.handle(
    MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT,
    async (_e, sessionId: unknown) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      await deps.pendingSwitches?.restore?.(sessionId);
      const includeRestoredWithdrawal = deps.enableFailedSwitchWithdrawal === true
        && !isDeviceLinkInvoke() && !pendingAgentSwitchApplyInFlight.has(sessionId);
      const intent = projectPendingAgentSwitchIntent(deps.pendingSwitches?.get(sessionId), includeRestoredWithdrawal)
        ?? deps.projectDeferredCredentialSwitchIntent?.(sessionId) ?? null;
      if (intent?.targetAgentKind === 'acp' && isDeviceLinkInvoke()
        && !deviceLinkInvokeControllerSupports(CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1)) {
        return null;
      }
      return intent;
    },
  );
}
