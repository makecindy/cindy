import { resolveWorkerCreationDefaults, type OrcaWorkerCreateRequest, type WorkerDefaultsResolution } from './orcaWorkerDefaults';
import type { OrcaCollaborationSettings } from '@cindy/maker-shared/orca-team';
import type { OrcaRemoteWorkerCompanionSummary } from '@cindy/device-link';
import type { WorkerCreationSelection } from '../../shared/workerCreationSelection';
import { ORCA_WORKER_PROJECT_REJECTION_MESSAGES, type WorkerWorktreeRequest, type WorkerOwnedWorktree, type WorkerWorktreeSourceSelection } from '../../shared/orca-worker-project';
import type { AgentKind, EngineKind } from '@cindy/maker-core';
import { isCodexGatewayWireModel, type AuthStrategy, type CatalogModel, type ProviderAccess } from '@cindy/model-providers';
import { normalizeOrcaWorkerLabel, normalizeOrcaWorkerRole, orcaWorkerSessionTitle } from '@cindy/maker-shared/orca-team';
import path from 'node:path';
import { isWindowsPathLike, stripWindowsLongPathPrefix } from '../../shared/workingDir.js';
import { revokedWorkerModelAccess } from './orcaServiceFailure.js';

import { isCredentialModeSwitchBusyError } from '../maker-host/credentialSwitchError.js';
import { isSubscriptionDirectModel } from '../../shared/subscriptionModels.js';
import { isDisallowedPluginEngineDeviceId } from './pluginEngineSessionAdmission.js';
import type { PluginEngineHostCatalog } from './pluginEngineHostCatalog.js';
import type { PluginEngineCatalogCandidate, PluginEngineView } from '../../shared/pluginEngines.js';
import type { DispatchWorkerTaskResult, OrcaWorkerEffort, OrcaWorkerStatus } from './orcaTeamService.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';
import { createLogger } from '../logger.js';
import { isModelGroupTaskEffort } from '../../shared/modelGroups.js';
import { isRemoteCapacityRejection } from '../remote-agent/controller/connectionPool.js';
import type { ModelGroupSessionStart, ModelGroupStartRoute } from '../model-groups/sessionStart.js';
import type { OrcaRemoteWorkerProxySessionSeed } from '../localDb/client/tx/types.js';
import {
  resolveDefaultOrcaWorkerPermissionMode,
  resolveOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';

export interface OrcaTeamSnapshot {
  id: string;
  leadSessionId: string;
  workerPermissionMode?: OrcaWorkerPermissionMode | null;
}

export interface OrcaLeadSessionSnapshot {
  id: string;
  agentKind: EngineKind;
  workspaceKind: 'project' | 'dialogue';
  workingDir: string | null;
  projectDir?: string | null;
  hiddenAt?: number | null;
  model: string;
  effort: string | null;
  pluginEffort?: string | null;
  permissionMode: string;
  fastMode: boolean | 'ultrafast';
  providerId: string | null;
  remoteHostId: string | null;
  agentDeviceId?: string | null;
  providerGroupEntry?: { agentDeviceId: string | null; providerId: string } | null;
}

export interface OrcaLeadSessionRowInput {
  id: string;
  agentKind: EngineKind;
  workspaceKind: 'project' | 'dialogue';
  workingDir: string | null;
  projectDir?: string | null;
  hiddenAt?: number | null;
  model: string;
  effort: string | null;
  pluginEffort?: string | null;
  permissionMode: string;
  fastMode?: boolean | 'ultrafast' | null;
  providerId?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
}

function normalizeContainmentPath(dir: string): string {
  const stripped = stripWindowsLongPathPrefix(dir);
  const isWin = isWindowsPathLike(dir) || isWindowsPathLike(stripped);
  const slashes = isWin ? stripped.replace(/\\/g, '/') : stripped;
  if (slashes.startsWith('//')) {
    const normalizedTail = path.posix.normalize(slashes.slice(2)).replace(/^\/+/, '').replace(/\/+$/, '');
    const unc = normalizedTail ? `//${normalizedTail}` : '//';
    return isWin ? unc.toLowerCase() : unc;
  }
  const normalized = path.posix.normalize(slashes);
  const trimmed = normalized.replace(/\/+$/, '');
  if (!trimmed) return normalized.startsWith('/') ? '/' : '';
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed.toLowerCase()}/`;
  return isWin ? trimmed.toLowerCase() : trimmed;
}

async function canonicalizeDirectoryForContainment(
  dir: string | null | undefined,
  remoteHostId: string | null | undefined,
  canonicalizeDirectory?: (dir: string) => Promise<string>,
): Promise<string | null> {
  if (!dir) return null;
  if (remoteHostId || !canonicalizeDirectory) return dir;
  try {
    return await canonicalizeDirectory(dir);
  } catch {
    return dir;
  }
}

function isPathEqualOrWithin(targetDir: string, parentDir: string | null | undefined): boolean {
  if (!parentDir) return false;
  const target = normalizeContainmentPath(targetDir);
  const parent = normalizeContainmentPath(parentDir);
  if (!target || !parent) return false;
  if (target === parent) return true;
  if (parent === '/' || /^[a-z]:\/$/.test(parent)) return target.startsWith(parent);
  return target.startsWith(`${parent}/`);
}

async function resolveWorkerWorkspacePlacement(
  params: Pick<OrcaWorkerCreateInTeamParams, 'workerDialogue' | 'workingDir'>,
  lead: Pick<OrcaLeadSessionSnapshot, 'workspaceKind' | 'workingDir' | 'projectDir' | 'remoteHostId'>,
  resolvedBaseDir: string,
  canonicalizeDirectory?: (dir: string) => Promise<string>,
): Promise<{ workspaceKind: 'project' | 'dialogue'; projectDir?: string }> {
  if (params.workerDialogue === true) return { workspaceKind: 'dialogue' };
  if (params.workingDir === undefined) {
    return {
      workspaceKind: lead.workspaceKind,
      ...(lead.workspaceKind === 'project' && lead.projectDir ? { projectDir: lead.projectDir } : {}),
    };
  }
  if (lead.workspaceKind === 'dialogue') {
    const canonicalLeadDir = await canonicalizeDirectoryForContainment(
      lead.workingDir,
      lead.remoteHostId,
      canonicalizeDirectory,
    );
    if (isPathEqualOrWithin(resolvedBaseDir, canonicalLeadDir)) {
      return { workspaceKind: 'dialogue' };
    }
    return { workspaceKind: 'project' };
  }
  const leadProjectDir = lead.projectDir ?? lead.workingDir;
  const canonicalLeadProjectDir = await canonicalizeDirectoryForContainment(
    leadProjectDir,
    lead.remoteHostId,
    canonicalizeDirectory,
  );
  if (leadProjectDir && isPathEqualOrWithin(resolvedBaseDir, canonicalLeadProjectDir)) {
    return { workspaceKind: 'project', projectDir: leadProjectDir };
  }
  return { workspaceKind: 'project' };
}

export function buildOrcaLeadSessionSnapshot(
  leadRow: OrcaLeadSessionRowInput,
  providerGroupEntry?: Pick<OrcaLeadSessionSnapshot, 'providerGroupEntry'>,
): OrcaLeadSessionSnapshot {
  const isAcpLead = leadRow.agentKind === 'acp';
  return {
    ...(isAcpLead ? {} : providerGroupEntry),
    id: leadRow.id,
    agentKind: leadRow.agentKind,
    workspaceKind: leadRow.workspaceKind,
    workingDir: leadRow.workingDir,
    ...(leadRow.projectDir ? { projectDir: leadRow.projectDir } : {}),
    ...(leadRow.hiddenAt != null ? { hiddenAt: leadRow.hiddenAt } : {}),
    model: leadRow.model,
    effort: isAcpLead ? '' : leadRow.effort,
    ...(isAcpLead && leadRow.effort ? { pluginEffort: leadRow.effort } : {}),
    permissionMode: leadRow.permissionMode,
    fastMode: isAcpLead ? false : (leadRow.fastMode ?? false),
    providerId: leadRow.providerId ?? null,
    remoteHostId: leadRow.remoteHostId ?? null,
    ...(leadRow.agentDeviceId && !leadRow.remoteHostId ? { agentDeviceId: leadRow.agentDeviceId } : {}),
  };
}

export interface OrcaWorkerListSnapshot {
  id: string;
  label: string | null;
  status: OrcaWorkerStatus;
}

export interface OrcaWorkerDefaultsSnapshot {
  model?: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  providerId?: string | null;
}

export interface OrcaWorkerProviderSnapshot {
  id: string;
  name: string;
  models: readonly string[];
  access?: ProviderAccess;
  modelDetailsByModel?: Readonly<Record<string, Pick<CatalogModel,
    'description' | 'contextWindow' | 'efforts' | 'defaultEffort' | 'effortsUnknown' | 'supportsFastMode'
    | 'supportsUltrafastMode' | 'supportsToolCalls' | 'cost' | 'currency' | 'costDiscount' | 'displayPricing'
    | 'membershipSource'
  >>>;
  registryIdentityByModel?: Readonly<Record<string, string>>;
  fastModels?: readonly string[];
  ultrafastModels?: readonly string[];
  effortMetaByModel?: Readonly<
    Record<
      string,
      { efforts: readonly string[]; defaultEffort: string | null; effortsUnknown?: boolean }
    >
  >;
  requiresExplicitRoute?: boolean;
  localOnlyForSsh?: boolean;
}

export function providerRouteRequiresExplicitSelection(
  authStrategy: AuthStrategy | undefined,
): boolean {
  return authStrategy === 'api-key-header'
    || authStrategy === 'oauth-token'
    || authStrategy === 'none';
}

export interface OrcaWorkerProviderRoutingContext {
  remoteCodexModels?: OrcaWorkerModelCapabilities[];
  remoteWorkerDefaults?: (lead: OrcaLeadSessionSnapshot, agent: AgentKind) => OrcaWorkerDefaultsSnapshot;
  availability: Record<AgentKind, OrcaWorkerProviderSnapshot[]>;
  resolveDefaultProviderIdForModel(agent: AgentKind, model: string): string | null;
  getVisibleProviderResolver?(agent: AgentKind): Promise<(model: string) => string | null>;
}

export interface OrcaWorkerModelCapabilities {
  id: string;
  efforts?: readonly string[];
  defaultEffort?: string | null;
  effortsUnknown?: boolean;
  supportsFastMode?: boolean;
}

export interface OrcaWorkerRecordInput {
  id: string;
  teamId: string;
  sessionId: string;
  status: OrcaWorkerStatus;
  label: string;
  role: string;
  focused: boolean;
}

export interface OrcaWorkerLimitSnapshot {
  workerHardLimit: number;
  occupiedSlots: number;
  remainingSlots: number;
}

export function workerCapacitySnapshot(
  settings: { workerHardLimit: number },
  occupiedSlots: number,
): { hardLimit: number; occupiedSlots: number; remainingSlots: number } {
  return {
    hardLimit: settings.workerHardLimit,
    occupiedSlots,
    remainingSlots: Math.max(0, settings.workerHardLimit - occupiedSlots),
  };
}

export type OrcaWorkerCreationErrorCode =
  | 'INVALID_PARAMS'
  | 'NOT_FOUND'
  | 'DUPLICATE_LABEL'
  | 'WORKER_CREATION_IN_PROGRESS'
  | 'WORKTREE_CREATION_FAILED'
  | 'WORKER_LIMIT_HARD_EXCEEDED'
  | 'BUDGET_MODEL_REQUIRES_API_MODE'
  | 'NO_PROVIDER_FOR_AGENT'
  | 'PROVIDER_ROUTE_UNAVAILABLE'
  | 'DEVICE_LINK_ACCESS_REVOKED'
  | 'BUSY'
  | 'REMOTE_AGENT_DEVICE_UNREACHABLE'
  | 'REMOTE_AGENT_SHARE_PAUSED'
  | 'REMOTE_AGENT_SHARE_REMOVED'
  | 'REMOTE_AGENT_SHARE_UNAVAILABLE'
  | 'REMOTE_AGENT_SHARE_LEGACY_DISABLED'
  | 'UNSUPPORTED_CAPABILITY'
  | 'REMOTE_WORKDIR_NOT_FOUND'
  | 'REMOTE_WORKDIR_NOT_DIRECTORY'
  | 'REMOTE_WORKDIR_INVALID'
  | 'REMOTE_WORKDIR_UNAVAILABLE'
  | 'DELIVERY_UNKNOWN'
  | 'INTERNAL';

export type OrcaWorkerCreationResult =
  | {
      ok: true;
      teamId: string;
      workerId: string;
      workerSessionId: string;
      workingDir: string;
      hidden?: boolean;
      recovered?: boolean;
      worktree?: WorkerOwnedWorktree;
      worktreeSource?: WorkerWorktreeSourceSelection;
      softLimitExceeded?: boolean;
      dispatched?: boolean;
      dispatchOutcome?: DispatchWorkerTaskResult['dispatchOutcome'];
      queuedMessageId?: string;
      limit?: OrcaWorkerLimitSnapshot;
      executionDeviceId?: string;
      defaults?: WorkerDefaultsResolution;
      resolved: {
        agent: EngineKind;
        model: string;
        effort: string | null;
        fastMode: boolean | 'ultrafast';
        providerId: string | null;
        modelGroup?: string;
        role: string;
        label: string;
        agentDeviceId?: string | null;
        remoteHostId?: string | null;
      };
    }
  | {
      ok: false;
      errorCode: OrcaWorkerCreationErrorCode;
      message: string;
      limit?: OrcaWorkerLimitSnapshot;
    };

const routeEffortLog = createLogger('orca-worker-route-effort');

type WorkerRouteResolutionReason =
  | 'route-missing-fallback'
  | 'route-missing-failed'
  | 'route-resolve-failed-fallback'
  | 'route-resolve-failed-failed'
  | 'route-unavailable-fallback'
  | 'route-unavailable-failed'
  | 'route-routed-explicit-effort'
  | 'route-routed-without-effort'
  | 'route-routed-effort-low'
  | 'route-routed-effort-medium'
  | 'route-routed-effort-high'
  | 'route-routed-effort-other';

function workerRouteResolutionReason(params: {
  modelGroup: Awaited<ReturnType<ModelGroupSessionStart['prepare']>>;
  resolveFailed: boolean;
  effort: string | undefined;
  hasExplicitFallbackAgent: boolean;
  explicitTaskEffort: boolean;
}): WorkerRouteResolutionReason {
  if (params.modelGroup?.route) {
    if (params.explicitTaskEffort) return 'route-routed-explicit-effort';
    if (!params.effort) return 'route-routed-without-effort';
    if (params.effort === 'low') return 'route-routed-effort-low';
    if (params.effort === 'medium') return 'route-routed-effort-medium';
    if (params.effort === 'high') return 'route-routed-effort-high';
    return 'route-routed-effort-other';
  }
  if (params.resolveFailed) {
    return params.hasExplicitFallbackAgent ? 'route-resolve-failed-fallback' : 'route-resolve-failed-failed';
  }
  if (params.modelGroup === null) {
    return params.hasExplicitFallbackAgent ? 'route-missing-fallback' : 'route-missing-failed';
  }
  return params.hasExplicitFallbackAgent ? 'route-unavailable-fallback' : 'route-unavailable-failed';
}

export interface OrcaWorkerCreateParams {
  leadSessionId: string;
  role: string;
  agent: EngineKind;
  label: string;
  model?: string;
  effort?: OrcaWorkerEffort;
  fast?: boolean | 'ultrafast';
  carriedFast?: boolean | 'ultrafast';
  providerId?: string | null;
  initialTask?: string;
  modelGroup?: string;
  routeTaskEffort?: string | null;
  initialTaskImages?: string[];
  retryRejectedInitialTask?: boolean;
  workingDir?: string;
  workerDialogue?: true;
  worktree?: Partial<WorkerWorktreeRequest>;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  followsWorkerPermissionDefault?: true;
  executionDeviceId?: string;
  botId?: string;
  agentDeviceId?: string | null;
}

export type OrcaRemoteWorkerOpenResult =
  | {
      ok: true;
      proxySessionId: string;
      proxySession: OrcaRemoteWorkerProxySessionSeed;
      remoteSessionId: string;
      agent: EngineKind;
      model: string;
      workingDir: string;
      worktree?: WorkerOwnedWorktree;
      recovered?: boolean;
      agentDeviceId?: string | null;
      providerId?: string | null;
      companion?: OrcaRemoteWorkerCompanionSummary;
    }
  | {
      ok: false;
      errorCode: Extract<OrcaWorkerCreationErrorCode,
        `REMOTE_AGENT_${string}` | 'DEVICE_LINK_ACCESS_REVOKED' | 'PROVIDER_ROUTE_UNAVAILABLE' | 'UNSUPPORTED_CAPABILITY' | 'INVALID_PARAMS' | 'NOT_FOUND' | 'DELIVERY_UNKNOWN' | 'INTERNAL' | 'WORKTREE_CREATION_FAILED' |
        'REMOTE_WORKDIR_NOT_FOUND' | 'REMOTE_WORKDIR_NOT_DIRECTORY' | 'REMOTE_WORKDIR_INVALID' | 'REMOTE_WORKDIR_UNAVAILABLE'>;
      message: string;
    };

export interface OrcaWorkerCreateInTeamParams extends OrcaWorkerCreateParams {
  assertLease?: () => void;
  teamId: string;
  workerPermissionMode?: OrcaWorkerPermissionMode;
}

interface WorkerRoute {
  workingDir: string;
  worktreeSource?: string;
  worktreeSourceSelection?: WorkerWorktreeSourceSelection;
  workerAgentDeviceId: string | null | undefined;
  resolved: { model: string; providerId: string | null; effort: string | null; fastMode: boolean | 'ultrafast' };
  permissionMode?: OrcaWorkerPermissionMode;
}

type WorkerLimits = Pick<OrcaCollaborationSettings, 'workerSoftLimit' | 'workerHardLimit' | 'remoteWorkerModel'>;

export interface OrcaWorkerCreationDeps {
  getActiveTeamByLead(leadSessionId: string): Promise<OrcaTeamSnapshot | null>;
  listWorkersByLead(leadSessionId: string): Promise<OrcaWorkerListSnapshot[]>;
  isActiveWorkerStatus(status: OrcaWorkerStatus): boolean;
  withLeadSendLock?<T>(leadSessionId: string, operation: () => Promise<T>): Promise<T>;
  readCollaborationSettings(): WorkerLimits | Promise<WorkerLimits>;
  getLeadSessionRow(leadSessionId: string): Promise<OrcaLeadSessionSnapshot | null>;
  getWorkerDefaults(agent: AgentKind): OrcaWorkerDefaultsSnapshot;
  modelGroupStart?: Pick<ModelGroupSessionStart, 'prepare'>
    & Partial<Pick<ModelGroupSessionStart, 'retryNext' | 'discardRejectedStart'>>;
  getCreationSelection?(): WorkerCreationSelection | null;
  getWorkerPermissionMode(): OrcaWorkerPermissionMode;
  resolveWorkerWorkingDir(dir: string, lead: OrcaLeadSessionSnapshot): Promise<string>;
  canonicalizeDirectory?(dir: string): Promise<string>;
  resolveWorkerWorktreeSource?(directory: string, sourceBranch?: string, leadDirectory?: string | null): Promise<string | WorkerWorktreeSourceSelection>;
  getWorkerWorktree?(sessionId: string): WorkerOwnedWorktree | undefined;
  createWorkerWorktree?(sessionId: string, directory: string, sourceBranch: string): Promise<string>;
  discardWorkerWorktree?(sessionId: string, assertLease?: () => void): Promise<void>;
  getAvailableModels(agent: AgentKind): OrcaWorkerModelCapabilities[];
  getProviderRoutingContext(
    agent?: AgentKind,
    remoteHostId?: string | null,
    agentDeviceId?: string | null,
  ): Promise<OrcaWorkerProviderRoutingContext>;
  isSelfDeviceId?(deviceId: string): boolean;
  readClaudeApiKey(): string | null;
  reserveWorkerCreation(input: {
    reservationId: string;
    teamId: string;
    label: string;
    hardLimit: number;
    leaseMs: number;
  }): Promise<
    | { ok: true; occupiedSlotsBefore: number }
    | { ok: false; errorCode: 'DUPLICATE_LABEL' | 'WORKER_CREATION_IN_PROGRESS' | 'WORKER_LIMIT_HARD_EXCEEDED' }
  >;
  renewWorkerCreationReservation(reservationId: string, leaseMs: number): Promise<boolean>;
  releaseWorkerCreationReservation(reservationId: string): Promise<void>;
  createId(): string;
  createSessionId(): string;
  buildCreateOptsWithStderr(opts: MakerSessionCreateOpts): MakerSessionCreateOpts;
  ensureRemoteReadyForSessionStart?: (params: {
    createOpts: MakerSessionCreateOpts;
  }) => Promise<void>;
  allocateDialogueWorkspace?(sessionId: string, nowMs: number): string;
  bootstrapSession(opts: MakerSessionCreateOpts, assertLease?: () => void): Promise<{
    session: { id: string; agentKind: EngineKind };
    didInjectOrcaInstructions: boolean;
    didInjectProjectContext: boolean;
    releaseIfCurrent?: () => Promise<void>;
  }>;
  admitPluginEngineWorker?(target: {
    providerId: string | null;
    model: string;
    effort?: unknown;
    fastMode?: boolean | 'ultrafast';
    carriedFastMode?: boolean | 'ultrafast';
    permissionMode?: string | null;
    agentDeviceId?: string | null;
  }):
    | { model: string; effort: string; fastMode: boolean | 'ultrafast'; permissionMode: string }
    | Promise<{ model: string; effort: string; fastMode: boolean | 'ultrafast'; permissionMode: string }>;
  readLocalPluginEngines?(
    providerId?: string | null,
    model?: string | null,
  ): readonly PluginEngineView[] | Promise<readonly PluginEngineView[]>;
  readLocalPluginHostCatalog?(): Promise<PluginEngineHostCatalog>;
  readRemotePluginEngineSupport?(deviceId: string): Promise<{
    supportsPluginEngines: boolean;
    pluginEngines?: readonly PluginEngineCatalogCandidate[];
  } | null>;
  addOrUpdateWorker(worker: OrcaWorkerRecordInput, assertLease?: () => void): Promise<void>;
  markOrcaRoleIfNeeded(sessionId: string, role: 'worker', assertLease?: () => void): Promise<void>;
  resolveBotWorkerSpec?(botId: string): Promise<
    | {
        ok: true;
        botId: string;
        displayName: string;
        agent?: EngineKind;
        model?: string;
        providerId?: string | null;
        effort?: OrcaWorkerEffort;
        fast?: boolean | 'ultrafast';
        agentDeviceId?: string | null;
        modelGroup?: string;
      }
    | { ok: false; errorCode: 'NOT_FOUND' | 'INVALID_PARAMS'; message: string }
  >;
  linkBotToCollabSession?(botId: string, sessionId: string, assertLease?: () => void): Promise<boolean>;
  unlinkBotCollabSession?(sessionId: string): Promise<void>;
  closeWorkerSession(sessionId: string): Promise<void>;
  archiveWorkerSession(sessionId: string, beforeMutation?: () => Promise<void>): Promise<void>;
  forgetWorkerSession(sessionId: string): void;
  removeWorker(workerId: string): Promise<void>;
  dispatchWorkerTask(params: {
    targetSessionId: string;
    message: string;
    imagePaths?: string[];
    dispatchMeta: {
      source: string;
      context: string;
    };
  }): Promise<DispatchWorkerTaskResult>;
  broadcastSessionCreated(sessionId: string): void;
  broadcastOrcaWorkerChanged(leadSessionId: string): void;
  admitRemoteWorktreeCreation?(): () => void;
  findPendingOwnedWorker?(input: { teamId: string; label: string; required?: boolean }): Promise<{ workerId: string; attached: boolean } | undefined>;
  openRemoteWorker?(input: {
    deviceId: string;
    workerId: string;
    teamId: string;
    leadSessionId: string;
    label: string;
    role: string;
    agent: EngineKind;
    botId?: string;
    useCompanionModelDefaults?: boolean;
    model?: string;
    modelGroup?: string;
    routeTaskEffort?: string | null;
    providerId?: string;
    agentDeviceId?: string | null;
    effort?: string;
    fast?: boolean | 'ultrafast';
    carriedFast?: boolean | 'ultrafast';
    permissionMode: OrcaWorkerPermissionMode;
    workingDir?: string;
    worktree?: Partial<WorkerWorktreeRequest>;
    assertLease?: () => void;
    title: string;
    hidden?: boolean;
  }): Promise<OrcaRemoteWorkerOpenResult>;
  recordRemoteWorker?(input: {
    workerId: string;
    teamId: string;
    leadSessionId: string;
    proxySessionId: string;
    proxySession: OrcaRemoteWorkerProxySessionSeed;
    deviceId: string;
    remoteSessionId: string;
    label: string;
    role: string;
    workingDir?: string;
    worktree?: WorkerOwnedWorktree;
    recovered?: boolean;
    assertLease?: () => void;
    companion?: OrcaRemoteWorkerCompanionSummary;
  }): Promise<void | { recovered: true }>;
  discardRemoteWorker?(input: { proxySessionId: string; deviceId: string; remoteSessionId: string }): Promise<void>;
}

export type OrcaWorkerCreatedCallback = (
  assertCreatedCurrent: () => Promise<void>,
  releaseCreatedSession?: () => Promise<void>,
) => void;

export interface OrcaWorkerCreationService {
  createWorker(params: OrcaWorkerCreateRequest, assertCurrent?: () => Promise<void>): Promise<OrcaWorkerCreationResult>;
  createWorkerInTeam(params: Omit<OrcaWorkerCreateInTeamParams, 'agent'> & OrcaWorkerCreateRequest, assertCurrent?: () => Promise<void>,
    onCreated?: OrcaWorkerCreatedCallback): Promise<OrcaWorkerCreationResult>;
}

function workerCreationLeaseRejection(assertLease?: () => void): { leaseError: unknown } | null {
  try {
    assertLease?.();
    return null;
  } catch (leaseError) {
    return { leaseError };
  }
}

function toInternalFailure(err: unknown): Extract<OrcaWorkerCreationResult, { ok: false }> {
  if (isCredentialModeSwitchBusyError(err)) {
    return {
      ok: false,
      errorCode: 'BUSY',
      message: err.message,
    };
  }
  return {
    ok: false,
    errorCode: 'INTERNAL',
    message: err instanceof Error ? err.message : String(err),
  };
}

const ORCA_WORKER_CREATION_RESERVATION_LEASE_MS = 5 * 60 * 1000;

export function orcaWorkerTitle(role: string, label: string): string {
  return orcaWorkerSessionTitle(role, label);
}

function isWorkerLabelConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes("uniq_orca_workers_team_label");
}

type ResolveWorkerConfigResult =
  | {
      ok: true;
      model: string;
      effort: string | null;
      fastMode: boolean | 'ultrafast';
      providerId: string | null;
      pendingEffortError?: string;
    }
  | {
      ok: false;
      message: string;
    };

type ResolveWorkerModelIdResult =
  | { ok: true; model: string }
  | { ok: false; message: string };

const ORCA_MANAGED_GATEWAY_PROVIDER_ID = 'xd';

function resolveWorkerModelId(params: {
  agent: AgentKind;
  model: string;
  providerId: string | null;
  allowProviderFallback?: boolean;
  availableModels: OrcaWorkerModelCapabilities[];
  providers: OrcaWorkerProviderSnapshot[];
}): ResolveWorkerModelIdResult {
  const {
    agent,
    model,
    providerId,
    allowProviderFallback = false,
    availableModels,
    providers,
  } = params;
  const listedModelIds = new Set(availableModels.map((candidate) => candidate.id));
  const scopedRouteProviders = providerId === null
    ? providers
    : providers.filter((provider) => provider.id === providerId);
  const providerCanResolveInput = (provider: OrcaWorkerProviderSnapshot): boolean => {
    if (listedModelIds.has(model) && provider.models.includes(model)) return true;
    if (model.includes('/') || provider.id !== ORCA_MANAGED_GATEWAY_PROVIDER_ID) return false;
    return provider.models.some(
      (candidate) => candidate.endsWith(`/${model}`)
        && listedModelIds.has(candidate)
        && provider.registryIdentityByModel?.[candidate] === candidate,
    );
  };
  const routeProviders = providerId !== null
    && allowProviderFallback
    && !scopedRouteProviders.some(providerCanResolveInput)
    ? providers
    : scopedRouteProviders;

  if (
    listedModelIds.has(model)
    && routeProviders.some((provider) => provider.models.includes(model))
  ) {
    return { ok: true, model };
  }

  const canonicalCandidates = new Set<string>();
  if (!model.includes('/')) {
    for (const provider of routeProviders) {
      if (provider.id !== ORCA_MANAGED_GATEWAY_PROVIDER_ID) continue;
      for (const candidate of provider.models) {
        if (
          candidate.endsWith(`/${model}`)
          && listedModelIds.has(candidate)
          && provider.registryIdentityByModel?.[candidate] === candidate
        ) {
          canonicalCandidates.add(candidate);
        }
      }
    }
  }
  if (canonicalCandidates.size === 1) {
    return { ok: true, model: [...canonicalCandidates][0] };
  }
  if (canonicalCandidates.size > 1) {
    return {
      ok: false,
      message:
        `model alias "${model}" is ambiguous for ${agent} on a managed Gateway provider. `
        + `candidates: ${[...canonicalCandidates].join(', ')}. `
        + 'Use an exact model ID returned by list_available_models.',
    };
  }
  return { ok: true, model };
}

function modelValidEfforts(model: OrcaWorkerModelCapabilities): readonly string[] {
  return model.efforts ?? [];
}

function normalizeResolvedEffort(params: {
  model: OrcaWorkerModelCapabilities;
  effort: string | null | undefined;
  explicit: boolean;
}): { ok: true; effort: string | null } | { ok: false; message: string } {
  const { model, effort, explicit } = params;
  const validEfforts = modelValidEfforts(model);
  const defaultEffort = model.defaultEffort ?? null;
  if (effort == null) return { ok: true, effort: defaultEffort };
  if (validEfforts.includes(effort)) return { ok: true, effort };
  if (explicit && model.effortsUnknown === true) return { ok: true, effort };
  if (effort === 'minimal' && !explicit && validEfforts.includes('low')) {
    return { ok: true, effort: 'low' };
  }
  if (effort === 'persistent' && !explicit && validEfforts.includes('ultra')) {
    return { ok: true, effort: 'ultra' };
  }
  if ((effort === 'ultra' || effort === 'persistent') && !explicit && validEfforts.includes('max')) {
    return { ok: true, effort: 'max' };
  }
  if ((effort === 'ultra' || effort === 'persistent') && !explicit && validEfforts.includes('xhigh')) {
    return { ok: true, effort: 'xhigh' };
  }
  if (effort === 'max' && !explicit && validEfforts.includes('xhigh')) {
    return { ok: true, effort: 'xhigh' };
  }
  if (effort === 'xhigh' && !explicit && validEfforts.includes('max')) {
    return { ok: true, effort: 'max' };
  }
  if (!explicit) return { ok: true, effort: defaultEffort };
  return {
    ok: false,
    message: `effort "${effort}" not supported by model "${model.id}". valid: ${validEfforts.join(', ') || 'none'}`,
  };
}

function resolveWorkerConfig(params: {
  input: OrcaWorkerCreateParams;
  lead: OrcaLeadSessionSnapshot;
  defaults: OrcaWorkerDefaultsSnapshot;
  availableModels: OrcaWorkerModelCapabilities[];
  model: string;
  providerId: string | null;
  useModelDefaultEffort?: boolean;
}): ResolveWorkerConfigResult {
  const { input, lead, defaults, availableModels, model, providerId } = params;
  const modelCapabilities = availableModels.find((candidate) => candidate.id === model);
  if (!modelCapabilities) {
    return {
      ok: false,
      message: `model "${model}" not available for ${input.agent}. valid: ${availableModels.map((candidate) => candidate.id).join(', ')}`,
    };
  }
  const leadFallbackEffort = lead.agentKind === 'acp' ? undefined : lead.effort;
  const leadFallbackFast = lead.agentKind === 'acp' ? false : (lead.fastMode ?? false);
  const normalizedEffort = normalizeResolvedEffort({
    model: modelCapabilities,
    effort: input.effort ?? (params.useModelDefaultEffort ? undefined : defaults.effort ?? leadFallbackEffort),
    explicit: input.effort !== undefined,
  });
  return {
    ok: true,
    model,
    effort: normalizedEffort.ok ? normalizedEffort.effort : null,
    ...(normalizedEffort.ok ? {} : { pendingEffortError: normalizedEffort.message }),
    providerId,
    fastMode: modelCapabilities.supportsFastMode === false
      ? false
      : ((agentConsumesExplicitFast(input.agent) && input.fast !== undefined)
          ? input.fast
          : (defaults.fastMode ?? leadFallbackFast)),
  };
}

export function budgetModelRequiresApiKey(agent: AgentKind, model: string, hasApiKey: boolean): boolean {
  return agent === 'codex' && isCodexGatewayWireModel(model) && !hasApiKey;
}

export function budgetModelRequiresApiKeyMessage(model: string): string {
  return `模型 "${model}"（openai-codex/ 或 codex/ 路由）需要先在设置里连接 Cindy AI 才能使用。`;
}

function agentDisplayName(agent: AgentKind): string {
  return agent === 'codex' ? 'Codex' : agent === 'pi' ? 'Pi' : 'Claude Code';
}

function agentConsumesExplicitFast(agent: EngineKind): boolean {
  return agent === 'codex' || agent === 'pi';
}

export function buildNoProviderMessage(
  agent: AgentKind,
  availability: Record<AgentKind, OrcaWorkerProviderSnapshot[]>,
): string {
  const base = `${agentDisplayName(agent)} 当前没有可用的模型供应商(provider)。请在「设置 → 模型供应商」连接一个支持 ${agentDisplayName(agent)} 的供应商后重试`;
  const others = (['claude-code', 'codex', 'pi'] as AgentKind[]).filter(
    (a) => a !== agent && (availability[a]?.length ?? 0) > 0,
  );
  if (others.length === 0) return `${base}。`;
  const suggestion = others
    .map((a) => `${agentDisplayName(a)}(已连接:${availability[a].map((provider) => provider.name).join(' / ')})`)
    .join('、');
  return `${base},或改用已连接供应商的 agent 创建 worker(可用:${suggestion})。`;
}

function buildProviderRouteUnavailableMessage(
  agent: AgentKind,
  providerId: string | null,
  model: string,
  provider: OrcaWorkerProviderSnapshot | undefined,
): string {
  if (providerId === null) {
    return `${agentDisplayName(agent)} 当前没有已连接的供应商提供模型 "${model}",请调整模型或在「设置 → 模型供应商」连接对应供应商后重试。`;
  }
  if (!provider) {
    return `${agentDisplayName(agent)} Worker 选择的供应商 "${providerId}" 当前未连接或不支持该 agent,请在「设置 → 模型供应商」检查后重试。`;
  }
  return `${agentDisplayName(agent)} Worker 选择的供应商 "${provider.name}" 不提供模型 "${model}",请调整供应商或模型后重试。`;
}

const AGENT_DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export function pickWorkerAgentDeviceId(value: unknown): { agentDeviceId?: string | null } {
  if (value === null) return { agentDeviceId: null };
  if (typeof value === 'string' && value.trim()) return { agentDeviceId: value.trim() };
  return {};
}

function leadAgentDeviceId(lead: OrcaLeadSessionSnapshot): string | null {
  return lead.remoteHostId ? null : (lead.agentDeviceId ?? null);
}

export function resolveRequestedAgentDeviceId(params: {
  requested: string | null | undefined;
  inherited: string | null;
  sourceIsSsh: boolean;
  isSelfDeviceId?: (deviceId: string) => boolean;
}): { ok: true; agentDeviceId: string | null } | { ok: false; reason: 'invalid_format' | 'ssh_source' } {
  const { requested } = params;
  if (requested === undefined) return { ok: true, agentDeviceId: params.inherited };
  if (requested === null) return { ok: true, agentDeviceId: null };
  const deviceId = typeof requested === 'string' ? requested.trim() : '';
  if (!AGENT_DEVICE_ID_PATTERN.test(deviceId)) return { ok: false, reason: 'invalid_format' };
  if (params.isSelfDeviceId?.(deviceId)) return { ok: true, agentDeviceId: null };
  if (params.sourceIsSsh) return { ok: false, reason: 'ssh_source' };
  return { ok: true, agentDeviceId: deviceId };
}

function resolveWorkerAgentDeviceId(
  params: OrcaWorkerCreateParams,
  lead: OrcaLeadSessionSnapshot,
  isSelfDeviceId: ((deviceId: string) => boolean) | undefined,
): { ok: true; agentDeviceId: string | null } | { ok: false; message: string } {
  const resolved = resolveRequestedAgentDeviceId({
    requested: params.agentDeviceId,
    inherited: leadAgentDeviceId(lead),
    sourceIsSsh: Boolean(lead.remoteHostId),
    ...(params.executionDeviceId === undefined && isSelfDeviceId ? { isSelfDeviceId } : {}),
  });
  if (resolved.ok) return resolved;
  return {
    ok: false,
    message: resolved.reason === 'invalid_format'
      ? 'agent_device_id must be a device id or a shared provider id'
      : 'Workers of an SSH Lead run their Agent on the SSH host; agent_device_id is not supported',
  };
}

function leadProviderGroupFollowCandidate(
  params: OrcaWorkerCreateParams,
  lead: OrcaLeadSessionSnapshot,
  requestedAgentDeviceId: string | null,
  explicitSourceId: string | null,
): { agentDeviceId: string | null; providerId: string } | null {
  const entry = lead.providerGroupEntry;
  if (!entry || lead.remoteHostId || params.agent !== lead.agentKind) return null;
  if (requestedAgentDeviceId !== leadAgentDeviceId(lead)) return null;
  if (explicitSourceId !== null && explicitSourceId !== lead.providerId && explicitSourceId !== entry.providerId) {
    return null;
  }
  if (entry.agentDeviceId === leadAgentDeviceId(lead) && entry.providerId === lead.providerId) return null;
  return entry;
}

const SHARE_ROUTE_REJECTION = /\[(REMOTE_AGENT_SHARE_(?:PAUSED|REMOVED|UNAVAILABLE|LEGACY_DISABLED))\]/;

export function agentDeviceCatalogFailure(err: unknown): {
  ok: false;
  errorCode: Extract<OrcaWorkerCreationErrorCode, `REMOTE_AGENT_${string}` | 'DEVICE_LINK_ACCESS_REVOKED' | 'PROVIDER_ROUTE_UNAVAILABLE'>;
  message: string;
} {
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith('[PROVIDER_ROUTE_UNAVAILABLE]')) {
    return { ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE', message };
  }
  const share = SHARE_ROUTE_REJECTION.exec(message)?.[1] as
    | 'REMOTE_AGENT_SHARE_PAUSED'
    | 'REMOTE_AGENT_SHARE_REMOVED'
    | 'REMOTE_AGENT_SHARE_UNAVAILABLE'
    | 'REMOTE_AGENT_SHARE_LEGACY_DISABLED'
    | undefined;
  if (share) return { ok: false, errorCode: share, message: `the shared provider for this Worker is not available: ${message}` };
  return revokedWorkerModelAccess(err) ?? {
    ok: false,
    errorCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
    message: `the computer that would run this Worker's Agent is not reachable: ${message}`,
  };
}

export function createOrcaWorkerCreationService(deps: OrcaWorkerCreationDeps): OrcaWorkerCreationService {
  function limitSnapshot(workerHardLimit: number, occupiedSlots: number): OrcaWorkerLimitSnapshot {
    return {
      workerHardLimit,
      occupiedSlots,
      remainingSlots: Math.max(0, workerHardLimit - occupiedSlots),
    };
  }

  async function cleanupBootstrappedWorkerSession(input: {
    sessionId: string;
    releaseCreatedSession?: () => Promise<void>;
    recordedWorkerId?: string;
    assertLease?: () => void;
  }): Promise<{ leaseError: unknown } | null> {
    const { sessionId, releaseCreatedSession, recordedWorkerId, assertLease } = input;
    const leaseLost = workerCreationLeaseRejection(assertLease);
    if (leaseLost) {
      await releaseCreatedSession?.().catch(() => undefined);
      return leaseLost;
    }
    await (releaseCreatedSession ? releaseCreatedSession() : deps.closeWorkerSession(sessionId)).catch(() => undefined);
    const archiveArgs: [beforeMutation?: () => Promise<void>] = assertLease ? [async () => { assertLease(); }] : [];
    const steps: Array<() => Promise<void> | void> = [
      () => deps.forgetWorkerSession(sessionId),
      async () => { await deps.unlinkBotCollabSession?.(sessionId); },
      () => deps.archiveWorkerSession(sessionId, ...archiveArgs),
      ...(recordedWorkerId ? [() => deps.removeWorker(recordedWorkerId)] : []),
    ];
    for (const step of steps) {
      const lost = workerCreationLeaseRejection(assertLease);
      if (lost) return lost;
      try {
        await step();
      } catch {
      }
    }
    return workerCreationLeaseRejection(assertLease);
  }

  async function createRemoteWorkerInTeam(input: {
    params: OrcaWorkerCreateInTeamParams;
    role: string;
    label: string;
    lead: OrcaLeadSessionSnapshot;
    settings: { workerSoftLimit: number; workerHardLimit: number };
    assertCurrent?: () => Promise<void>;
    onCreated?: OrcaWorkerCreatedCallback;
    pending?: { workerId: string; attached: boolean };
  }): Promise<OrcaWorkerCreationResult> {
    const { params, role, label, lead, settings, assertCurrent, onCreated } = input;
    const deviceId = typeof params.executionDeviceId === 'string' ? params.executionDeviceId.trim() : '';
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(deviceId)) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'execution_device_id must be a device id' };
    }
    if (!deps.openRemoteWorker || !deps.recordRemoteWorker || !deps.discardRemoteWorker) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'this computer cannot run Workers on other devices' };
    }
    if (lead.remoteHostId) {
      return {
        ok: false,
        errorCode: 'INVALID_PARAMS',
        message: 'a Lead on an SSH host cannot place Workers on other devices',
      };
    }
    let requestedDir: string | undefined;
    if (params.workingDir !== undefined) {
      const dir = typeof params.workingDir === 'string' ? params.workingDir : '';
      if (
        !dir ||
        dir.length > 4096 ||
        /[\0\r\n]/.test(dir) ||
        !(path.posix.isAbsolute(dir) || path.win32.isAbsolute(dir))
      ) {
        return {
          ok: false,
          errorCode: 'INVALID_PARAMS',
          message: 'working_dir must be an absolute directory on the execution device',
        };
      }
      requestedDir = dir;
    }
    const permissionMode = resolveOrcaWorkerPermissionMode(params.workerPermissionMode);
    const explicitSourceId =
      typeof params.providerId === 'string' && params.providerId.trim() ? params.providerId.trim() : undefined;

    const workerId = input.pending?.workerId ?? deps.createId();
    let reservation:
      | { ok: true; occupiedSlotsBefore: number }
      | { ok: false; errorCode: 'DUPLICATE_LABEL' | 'WORKER_CREATION_IN_PROGRESS' | 'WORKER_LIMIT_HARD_EXCEEDED' };
    try {
      const admit = async () => {
        const limits = await deps.readCollaborationSettings();
        await assertCurrent?.();
        settings.workerHardLimit = limits.workerHardLimit;
        settings.workerSoftLimit = limits.workerSoftLimit;
        return deps.reserveWorkerCreation({
          reservationId: workerId,
          teamId: params.teamId,
          label,
          hardLimit: settings.workerHardLimit,
          leaseMs: ORCA_WORKER_CREATION_RESERVATION_LEASE_MS,
        });
      };
      reservation = input.pending?.attached ? { ok: true, occupiedSlotsBefore: 0 }
        : deps.withLeadSendLock
        ? await deps.withLeadSendLock(params.leadSessionId, admit)
        : await admit();
    } catch (err) {
      return toInternalFailure(err);
    }
    if (!reservation.ok) {
      if (reservation.errorCode === 'DUPLICATE_LABEL') {
        return { ok: false, errorCode: 'DUPLICATE_LABEL', message: `label "${label}" already used in this team` };
      }
      if (reservation.errorCode === 'WORKER_CREATION_IN_PROGRESS') {
        return { ok: false, errorCode: 'WORKER_CREATION_IN_PROGRESS', message: `label "${label}" is currently being created` };
      }
      return {
        ok: false,
        errorCode: 'WORKER_LIMIT_HARD_EXCEEDED',
        message: `hard limit ${settings.workerHardLimit} reached`,
        limit: limitSnapshot(settings.workerHardLimit, settings.workerHardLimit),
      };
    }
    const softLimitExceeded = reservation.occupiedSlotsBefore >= settings.workerSoftLimit;
    let reservationValid = true;
    const renewalTimer = input.pending?.attached ? undefined : setInterval(() => {
      void deps.renewWorkerCreationReservation(workerId, ORCA_WORKER_CREATION_RESERVATION_LEASE_MS)
        .then((renewed) => { if (!renewed) reservationValid = false; })
        .catch(() => { reservationValid = false; });
    }, Math.floor(ORCA_WORKER_CREATION_RESERVATION_LEASE_MS / 3));
    renewalTimer?.unref?.();

    try {
      await assertCurrent?.();
      let opened: Extract<OrcaRemoteWorkerOpenResult, { ok: true }>;
      try {
        const trimmedModel = typeof params.model === 'string' && params.model.trim().length > 0
          ? params.model.trim()
          : undefined;
        const useCompanionModelDefaults = Boolean(
          params.botId && !trimmedModel && !params.modelGroup && !explicitSourceId,
        );
        const result = await deps.openRemoteWorker({
          deviceId,
          workerId,
          teamId: params.teamId,
          leadSessionId: params.leadSessionId,
          label,
          role,
          agent: params.agent,
          ...(params.botId ? { botId: params.botId } : {}),
          ...(useCompanionModelDefaults ? { useCompanionModelDefaults: true } : {}),
          ...(params.modelGroup ? { modelGroup: params.modelGroup } : {}),
          ...(params.modelGroup && params.routeTaskEffort !== undefined
            ? { routeTaskEffort: params.routeTaskEffort } : {}),
          ...(trimmedModel !== undefined ? { model: trimmedModel } : {}),
          ...(explicitSourceId ? { providerId: explicitSourceId } : {}),
          ...(params.agentDeviceId !== undefined ? { agentDeviceId: params.agentDeviceId } : {}),
          ...(params.effort !== undefined ? { effort: params.effort } : {}),
          ...(params.fast !== undefined ? { fast: params.fast } : {}),
          ...(params.carriedFast ? { carriedFast: params.carriedFast } : {}),
          permissionMode,
          ...(requestedDir ? { workingDir: requestedDir } : {}),
          ...(params.worktree ? { worktree: params.worktree, assertLease: () => {
            params.assertLease?.();
            if (!reservationValid) throw new Error('[PRECONDITION_FAILED] Worker creation reservation expired');
          } } : {}),
          title: orcaWorkerTitle(role, label),
          ...(lead.hiddenAt != null ? { hidden: true } : {}),
        });
        if (!result.ok) return { ok: false, errorCode: result.errorCode, message: result.message };
        opened = result;
      } catch (err) {
        return toInternalFailure(err);
      }
      const discard = () =>
        deps.discardRemoteWorker!({
          proxySessionId: opened.proxySessionId,
          deviceId,
          remoteSessionId: opened.remoteSessionId,
        }).catch(() => undefined);

      const renewed = input.pending?.attached || (reservationValid
        ? await deps.renewWorkerCreationReservation(workerId, ORCA_WORKER_CREATION_RESERVATION_LEASE_MS).catch(() => false)
        : false);
      if (!renewed) {
        if (!params.worktree) await discard();
        return { ok: false, errorCode: 'INTERNAL', message: `Worker creation reservation expired before persistence for ${workerId}` };
      }
      let recovered = opened.recovered;
      try {
        await assertCurrent?.();
        const registration = await deps.recordRemoteWorker({
          workerId,
          teamId: params.teamId,
          leadSessionId: params.leadSessionId,
          proxySessionId: opened.proxySessionId,
          proxySession: lead.hiddenAt != null ? { ...opened.proxySession, hiddenAt: Date.now() } : opened.proxySession,
          deviceId,
          remoteSessionId: opened.remoteSessionId,
          label,
          role,
          ...(opened.workingDir ? { workingDir: opened.workingDir } : {}),
          ...(opened.worktree ? { worktree: opened.worktree, recovered: opened.recovered, assertLease: params.assertLease } : {}),
          ...(opened.companion ? { companion: opened.companion } : {}),
        });
        if (registration?.recovered) recovered = true;
      } catch (err) {
        if (params.worktree) {
          return { ok: false, errorCode: 'DELIVERY_UNKNOWN',
            message: `Worker worktree registration is unconfirmed. Check original Worker ${workerId}. ${err instanceof Error ? err.message : ''}` };
        }
        await discard();
        if (isWorkerLabelConstraintError(err)) {
          return { ok: false, errorCode: 'DUPLICATE_LABEL', message: `label "${label}" already used in this team` };
        }
        return toInternalFailure(err);
      }

      onCreated?.(async () => { await assertCurrent?.(); });
      return {
        ok: true,
        teamId: params.teamId,
        workerId,
        workerSessionId: opened.proxySessionId,
        workingDir: opened.workingDir,
        ...(lead.hiddenAt != null ? { hidden: true } : {}),
        executionDeviceId: deviceId,
        ...(opened.worktree ? { worktree: opened.worktree, recovered } : {}),
        softLimitExceeded,
        limit: limitSnapshot(settings.workerHardLimit, reservation.occupiedSlotsBefore + 1),
        resolved: {
          agent: opened.agent,
          model: opened.model,
          effort: opened.proxySession.effort || null,
          fastMode: opened.proxySession.fastMode,
          providerId: opened.providerId ?? explicitSourceId ?? null,
          ...(opened.agentDeviceId !== undefined ? { agentDeviceId: opened.agentDeviceId } : {}),
          role,
          label,
        },
      };
    } finally {
      clearInterval(renewalTimer);
      if (!input.pending?.attached) await deps.releaseWorkerCreationReservation(workerId).catch(() => undefined);
    }
  }

  async function createWorker(params: OrcaWorkerCreateRequest, assertCurrent?: () => Promise<void>): Promise<OrcaWorkerCreationResult> {
    const team = await deps.getActiveTeamByLead(params.leadSessionId);
    if (!team) {
      return { ok: false, errorCode: 'NOT_FOUND', message: 'no active team for this lead' };
    }
    return createWorkerInTeam({
      ...params,
      assertLease: undefined,
      teamId: team.id,
      ...(params.workerPermissionMode !== undefined
        ? { workerPermissionMode: resolveOrcaWorkerPermissionMode(params.workerPermissionMode) }
        : {}),
    }, assertCurrent);
  }

  async function checkWorkerCreationAdmission(leadSessionId: string, label: string,
    assertCurrent?: () => Promise<void>): Promise<
      | { ok: true; settings: WorkerLimits }
      | Extract<OrcaWorkerCreationResult, { ok: false }>
    > {
    const existing = await deps.listWorkersByLead(leadSessionId);
    if (existing.some((worker) => worker.label?.toLowerCase() === label)) {
      return { ok: false, errorCode: 'DUPLICATE_LABEL', message: `label "${label}" already used in this team` };
    }

    const settings = { ...(await deps.readCollaborationSettings()) };
    await assertCurrent?.();
    const activeCount = existing.filter((worker) => deps.isActiveWorkerStatus(worker.status)).length;
    if (activeCount >= settings.workerHardLimit) {
      return {
        ok: false,
        errorCode: 'WORKER_LIMIT_HARD_EXCEEDED',
        message: `hard limit ${settings.workerHardLimit} reached`,
        limit: limitSnapshot(settings.workerHardLimit, activeCount),
      };
    }
    return { ok: true, settings };
  }

  async function createWorkerInTeam(request: Omit<OrcaWorkerCreateInTeamParams, 'agent'> & OrcaWorkerCreateRequest,
    assertCurrent?: () => Promise<void>, onCreated?: OrcaWorkerCreatedCallback): Promise<OrcaWorkerCreationResult> {
    if (request.botId !== undefined) {
      const botId = request.botId.trim();
      if (!botId) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'botId must be a non-empty companion id' };
      }
      if (request.executionDeviceId !== undefined) {
        request = {
          ...request,
          botId,
          useCreationPrefs: false,
          ...(!request.agent && !request.modelGroup ? { agent: 'claude-code' as EngineKind } : {}),
        };
      } else if (deps.resolveBotWorkerSpec && deps.linkBotToCollabSession) {
        const botSpec = await deps.resolveBotWorkerSpec(botId);
        if (!botSpec.ok) return botSpec;
        await assertCurrent?.();
        request = {
          ...request,
          botId: botSpec.botId,
          useCreationPrefs: false,
          ...((!request.agent || (!request.model && !request.providerId)) && !request.modelGroup && botSpec.agent
            ? {
                agent: botSpec.agent,
                ...(!request.model?.trim() && botSpec.model ? { model: botSpec.model } : {}),
                ...(request.providerId === undefined && botSpec.providerId !== undefined ? { providerId: botSpec.providerId } : {}),
                ...(request.effort === undefined && botSpec.effort ? { effort: botSpec.effort } : {}),
                ...(request.fast === undefined && botSpec.fast !== undefined
                  ? (botSpec.agent === 'acp' ? { carriedFast: botSpec.fast } : { fast: botSpec.fast }) : {}),
                ...(request.agentDeviceId === undefined && botSpec.agentDeviceId !== undefined ? { agentDeviceId: botSpec.agentDeviceId } : {}),
                ...(!request.model && !request.providerId && botSpec.modelGroup ? { modelGroup: botSpec.modelGroup } : {}),
              }
            : {}),
        };
      } else {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'Companion Workers are unavailable on this host' };
      }
    }
    if ((!request.useCreationPrefs || request.agent === 'acp') && request.agent) {
      return createResolvedWorkerInTeam({ ...request, agent: request.agent }, assertCurrent, onCreated);
    }
    if (request.modelGroup && !request.agent) {
      return createResolvedWorkerInTeam(request, assertCurrent, onCreated, undefined, false);
    }
    const role = normalizeOrcaWorkerRole(request.role);
    if (!role.ok) return { ok: false, errorCode: 'INVALID_PARAMS', message: role.message };
    const label = normalizeOrcaWorkerLabel(request.label);
    if (!label.ok) return { ok: false, errorCode: 'INVALID_PARAMS', message: label.message };
    request = { ...request, role: role.value, label: label.value };
    await assertCurrent?.();
    const admission = request.executionDeviceId !== undefined && request.worktree !== undefined
      ? { ok: true as const, settings: await deps.readCollaborationSettings() }
      : await checkWorkerCreationAdmission(request.leadSessionId, label.value, assertCurrent);
    if (!admission.ok) return admission;
    await assertCurrent?.();
    const lead = await deps.getLeadSessionRow(request.leadSessionId);
    if (!lead) return { ok: false, errorCode: 'NOT_FOUND', message: 'Lead session not found' };
    const selection = await resolveWorkerCreationDefaults(request, lead, deps, admission.settings.remoteWorkerModel);
    if (!selection.ok) return selection;
    await assertCurrent?.();
    const result = await createResolvedWorkerInTeam({ ...request, ...selection.params }, assertCurrent, onCreated,
      selection.defaults.source === 'memory' ? selection.routing : undefined);
    return result.ok ? { ...result, defaults: selection.defaults }
      : selection.defaults.fallbackReason ? { ...result, message: `${selection.defaults.fallbackReason} ${result.message}` } : result;
  }

  async function createResolvedWorkerInTeam(
    rawParams: Omit<OrcaWorkerCreateInTeamParams, 'agent'> & { agent?: EngineKind },
    assertCurrent?: () => Promise<void>,
    onCreated?: OrcaWorkerCreatedCallback,
    rememberedRouting?: OrcaWorkerProviderRoutingContext,
    hasExplicitFallbackAgent = true,
  ): Promise<OrcaWorkerCreationResult> {
    const role = normalizeOrcaWorkerRole(rawParams.role);
    if (!role.ok) return { ok: false, errorCode: 'INVALID_PARAMS', message: role.message };
    const label = normalizeOrcaWorkerLabel(rawParams.label);
    if (!label.ok) return { ok: false, errorCode: 'INVALID_PARAMS', message: label.message };
    let workingParams = { ...rawParams, label: label.value };
    const roleValue = role.value;
    const labelValue = label.value;

    const remoteWorktree = workingParams.worktree !== undefined && workingParams.executionDeviceId !== undefined;
    if (remoteWorktree && (!workingParams.workingDir || !workingParams.worktree
      || typeof workingParams.worktree !== 'object' || Array.isArray(workingParams.worktree)
      || (workingParams.agentDeviceId && workingParams.agentDeviceId !== workingParams.executionDeviceId && workingParams.agentDeviceId !== 'local'))) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'Select a project and Agent on the execution computer for this Worker worktree' };
    }
    if (remoteWorktree && (!deps.findPendingOwnedWorker || !deps.admitRemoteWorktreeCreation || workingParams.executionDeviceId === 'local'
      || deps.isSelfDeviceId?.(workingParams.executionDeviceId!))) {
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Remote Worker worktrees require a supported execution computer' };
    }
    let pending: Awaited<ReturnType<NonNullable<OrcaWorkerCreationDeps['findPendingOwnedWorker']>>>;
    try {
      pending = workingParams.executionDeviceId !== undefined
        ? await deps.findPendingOwnedWorker?.({ teamId: workingParams.teamId, label: labelValue, required: remoteWorktree })
        : undefined;
      await assertCurrent?.();
    } catch (error) {
      return { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: error instanceof Error ? error.message : String(error) };
    }
    const admission = pending?.attached
      ? { ok: true as const, settings: { ...(await deps.readCollaborationSettings()) } }
      : await checkWorkerCreationAdmission(workingParams.leadSessionId, label.value, assertCurrent);
    if (!admission.ok) return admission;
    const { settings } = admission;
    const lead = await deps.getLeadSessionRow(workingParams.leadSessionId);
    if (!lead) {
      return { ok: false, errorCode: 'NOT_FOUND', message: `lead session ${workingParams.leadSessionId} not found` };
    }
    const workerLead: OrcaLeadSessionSnapshot = lead;
    if (lead.remoteHostId && workingParams.botId !== undefined) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'Companion Workers are not supported for SSH Lead Workers' };
    }
    if (lead.remoteHostId && workingParams.modelGroup !== undefined) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'Model groups are not supported for SSH Lead Workers' };
    }
    if (workingParams.workerPermissionMode === undefined) {
      workingParams = {
        ...workingParams,
        workerPermissionMode: resolveDefaultOrcaWorkerPermissionMode(
          deps.getWorkerPermissionMode(),
          lead.permissionMode,
        ),
      };
    }
    if (workingParams.workerDialogue !== undefined && (
      workingParams.workerDialogue !== true || workingParams.workingDir !== undefined
      || workingParams.worktree !== undefined || workingParams.executionDeviceId !== undefined
      || lead.remoteHostId || !deps.allocateDialogueWorkspace
    )) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'Worker dialogue requires local execution without project or worktree options' };
    }
    if (workingParams.worktree !== undefined && (!workingParams.worktree || typeof workingParams.worktree !== 'object'
      || Array.isArray(workingParams.worktree) || lead.remoteHostId
      || (!remoteWorktree && ((lead.workspaceKind === 'dialogue' && workingParams.workingDir === undefined)
        || !deps.resolveWorkerWorktreeSource || !deps.getWorkerWorktree
        || !deps.createWorkerWorktree || !deps.discardWorkerWorktree)))) {
      return {ok: false, errorCode: 'INVALID_PARAMS', message: 'Worker worktree requires a local project'};
    }
    if (workingParams.modelGroup && workingParams.executionDeviceId === undefined && !deps.modelGroupStart) {
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Model groups are unavailable for this Worker location' };
    }
    const requestedRouteEffort = workingParams.routeTaskEffort;
    const routeTaskEffort = requestedRouteEffort === null || isModelGroupTaskEffort(requestedRouteEffort)
      ? requestedRouteEffort : undefined;
    if (workingParams.modelGroup && requestedRouteEffort !== undefined && routeTaskEffort === undefined) {
      routeEffortLog.debug('Ignoring unknown Worker route task effort');
    }
    const legacyModelGroupEffort = workingParams.modelGroup && workingParams.executionDeviceId === undefined
      && workingParams.effort !== undefined && (!hasExplicitFallbackAgent || (!workingParams.model && !workingParams.providerId))
      ? workingParams.effort : undefined;
    const callerExplicitModelGroupEffort = routeTaskEffort === null ? undefined : routeTaskEffort ?? legacyModelGroupEffort;
    const routeFast = (workingParams.agent === 'acp' && (workingParams.fast ?? workingParams.carriedFast)) || undefined;
    let routeResolveFailed = false;
    const modelGroup = workingParams.modelGroup && workingParams.executionDeviceId === undefined ? await deps.modelGroupStart!.prepare(workingParams.modelGroup, {
      keptModelName: workingParams.model || (lead.agentKind === 'acp' ? '' : lead.model),
      ...(callerExplicitModelGroupEffort || routeFast ? { context: {
        ...(callerExplicitModelGroupEffort ? { effort: callerExplicitModelGroupEffort, taskEffort: true as const } : {}),
        ...(routeFast ? { fastMode: routeFast } : {}),
      } } : {}),
      ...(lead.remoteHostId ? { sshHostId: lead.remoteHostId } : {}),
      onResolveError: () => { routeResolveFailed = true; },
    }) : null;
    const groupRoute = modelGroup?.route;
    if (workingParams.modelGroup && workingParams.executionDeviceId === undefined) {
      routeEffortLog.info('Worker route resolution', {
        stage: 'worker-create-route',
        reason: workerRouteResolutionReason({
          modelGroup,
          resolveFailed: routeResolveFailed,
          effort: groupRoute?.effort,
          hasExplicitFallbackAgent,
          explicitTaskEffort: callerExplicitModelGroupEffort !== undefined,
        }),
      });
    }
    if (workingParams.modelGroup && workingParams.executionDeviceId === undefined && !groupRoute && !hasExplicitFallbackAgent) {
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: `Model group "${workingParams.modelGroup}" has no available route right now.`,
      };
    }
    const initialParams = workingParams;
    function applyGroupRoute(groupRoute: ModelGroupStartRoute): OrcaWorkerCreateInTeamParams {
      return {
        ...initialParams,
        agent: groupRoute.agentKind === 'cc' ? 'claude-code' : groupRoute.agentKind,
        providerId: groupRoute.providerId,
        model: groupRoute.model,
        effort: groupRoute.effort as OrcaWorkerEffort | undefined,
        ...(groupRoute.agentKind === 'acp'
          ? { fast: undefined, carriedFast: initialParams.fast ?? initialParams.carriedFast ?? groupRoute.fastMode }
          : { fast: !hasExplicitFallbackAgent && initialParams.fast !== undefined
              ? initialParams.fast
              : (groupRoute.fastMode ?? false) }),
        agentDeviceId: groupRoute.agentDeviceId,
      };
    }
    if (groupRoute) {
      workingParams = applyGroupRoute(groupRoute);
      rememberedRouting = undefined;
    }
    let resolvedAgent = workingParams.agent;
    if (!resolvedAgent) {
      if (workingParams.executionDeviceId !== undefined && workingParams.modelGroup) {
        resolvedAgent = lead.agentKind === 'codex' || lead.agentKind === 'pi' ? lead.agentKind : 'claude-code';
      } else {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'Worker agent is required' };
      }
    }
    const params: OrcaWorkerCreateInTeamParams = { ...workingParams, agent: resolvedAgent };
    const workerLocation = resolveWorkerAgentDeviceId(params, lead, deps.isSelfDeviceId);
    if (!workerLocation.ok) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: workerLocation.message };
    }
    if (params.executionDeviceId !== undefined) {
      let releaseOwnedCreation: (() => void) | undefined;
      try {
        if (remoteWorktree) releaseOwnedCreation = deps.admitRemoteWorktreeCreation!();
        return await createRemoteWorkerInTeam({
          params,
          role: role.value,
          label: label.value,
          lead,
          settings,
          assertCurrent,
          onCreated,
          pending,
        });
      } catch (error) {
        return toInternalFailure(error);
      } finally {
        releaseOwnedCreation?.();
      }
    }
    if (params.agent === 'acp') {
      if (lead.remoteHostId) {
        return { ok: false, errorCode: 'INVALID_PARAMS',
          message: 'plugin engines are not supported for SSH Lead Workers' };
      }
      if (isDisallowedPluginEngineDeviceId(workerLocation.agentDeviceId)) {
        return { ok: false, errorCode: 'INVALID_PARAMS',
          message: 'this plugin engine location cannot be used for Workers' };
      }
      if (!deps.admitPluginEngineWorker) {
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'plugin engine Workers are not available here' };
      }
      const pluginProviderId =
        (typeof params.providerId === 'string' && params.providerId.trim())
        || (lead.agentKind === 'acp' && typeof lead.providerId === 'string' && lead.providerId.trim()
          ? lead.providerId.trim()
          : null);
      const pluginModel =
        params.model?.trim()
        || (lead.agentKind === 'acp'
          && pluginProviderId
          && pluginProviderId === lead.providerId?.trim()
          && lead.model?.trim()
          ? lead.model.trim()
          : 'default');
      let admitted: Awaited<ReturnType<NonNullable<typeof deps.admitPluginEngineWorker>>>;
      try {
        admitted = await deps.admitPluginEngineWorker({
          providerId: pluginProviderId,
          model: pluginModel,
          effort: params.effort,
          fastMode: params.fast ?? undefined,
          ...(params.carriedFast ? { carriedFastMode: params.carriedFast } : {}),
          permissionMode: resolveOrcaWorkerPermissionMode(params.workerPermissionMode),
          ...(workerLocation.agentDeviceId ? { agentDeviceId: workerLocation.agentDeviceId } : {}),
        });
      } catch (err) {
        const revoked = workerLocation.agentDeviceId && revokedWorkerModelAccess(err);
        if (revoked) return revoked;
        return { ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE', message: err instanceof Error ? err.message : String(err) };
      }
      let pluginWorkingDir = lead.workingDir ?? '';
      if (params.workingDir !== undefined) {
        const requested = typeof params.workingDir === 'string' ? params.workingDir : '';
        if (!requested || requested.length > 4096 || requested.includes('\0') || !path.isAbsolute(requested)) {
          return { ok: false, errorCode: 'INVALID_PARAMS', message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirInvalid };
        }
        try {
          pluginWorkingDir = await deps.resolveWorkerWorkingDir(requested, lead);
        } catch {
          return { ok: false, errorCode: 'INVALID_PARAMS', message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable };
        }
      }
      let pluginWorktreeSource: string | undefined;
      let pluginWorktreeSelection: WorkerWorktreeSourceSelection | undefined;
      if (params.worktree) {
        try {
          const source = await deps.resolveWorkerWorktreeSource!(pluginWorkingDir, params.worktree.sourceBranch, lead.workingDir);
          pluginWorktreeSelection = typeof source === 'string'
            ? { sourceBranch: source, source: params.worktree.sourceBranch ? 'explicit' : 'current' } : source;
          pluginWorktreeSource = pluginWorktreeSelection.sourceBranch;
        } catch (error) {
          return { ok: false, errorCode: 'INVALID_PARAMS', message: error instanceof Error ? error.message : 'Worker worktree target is unavailable' };
        }
      }
      return finishWorkerCreation({
        workingDir: pluginWorkingDir,
        ...(pluginWorktreeSource ? { worktreeSource: pluginWorktreeSource, worktreeSourceSelection: pluginWorktreeSelection } : {}),
        workerAgentDeviceId: workerLocation.agentDeviceId,
        resolved: {
          model: admitted.model,
          providerId: pluginProviderId,
          effort: admitted.effort || null,
          fastMode: admitted.fastMode,
        },
        permissionMode: admitted.permissionMode as OrcaWorkerPermissionMode,
      });
    }
    const selected = await resolveBuiltinRoute({ ...params, agent: params.agent }, workerLead, workerLocation, !!groupRoute, rememberedRouting);
    if (!selected.ok) return selected;
    return finishWorkerCreation(selected.route);

    async function finishWorkerCreation(route: WorkerRoute): Promise<OrcaWorkerCreationResult> {
      let workingDir = route.workingDir;
      const { worktreeSource, worktreeSourceSelection } = route;
      let { workerAgentDeviceId, resolved } = route;
      let agent = params.agent;
      const rejectedDevices = new Set<string>();
      const workerId = deps.createId();
      let reservation:
        | { ok: true; occupiedSlotsBefore: number }
        | { ok: false; errorCode: 'DUPLICATE_LABEL' | 'WORKER_CREATION_IN_PROGRESS' | 'WORKER_LIMIT_HARD_EXCEEDED' };
      try {
        const admit = async () => {
          const limits = await deps.readCollaborationSettings();
          await assertCurrent?.();
          settings.workerHardLimit = limits.workerHardLimit;
          settings.workerSoftLimit = limits.workerSoftLimit;
          return deps.reserveWorkerCreation({
            reservationId: workerId,
            teamId: params.teamId,
            label: labelValue,
            hardLimit: settings.workerHardLimit,
            leaseMs: ORCA_WORKER_CREATION_RESERVATION_LEASE_MS,
          });
        };
        reservation = deps.withLeadSendLock
          ? await deps.withLeadSendLock(params.leadSessionId, admit)
          : await admit();
      } catch (err) {
        return toInternalFailure(err);
      }
      if (!reservation.ok) {
        if (reservation.errorCode === 'DUPLICATE_LABEL') {
          return { ok: false, errorCode: 'DUPLICATE_LABEL', message: `label "${labelValue}" already used in this team` };
        }
        if (reservation.errorCode === 'WORKER_CREATION_IN_PROGRESS') {
          return { ok: false, errorCode: 'WORKER_CREATION_IN_PROGRESS', message: `label "${labelValue}" is currently being created` };
        }
        return {
          ok: false,
          errorCode: 'WORKER_LIMIT_HARD_EXCEEDED',
          message: `hard limit ${settings.workerHardLimit} reached`,
          limit: limitSnapshot(settings.workerHardLimit, settings.workerHardLimit),
        };
      }
      const softLimitExceeded = reservation.occupiedSlotsBefore >= settings.workerSoftLimit;
      let reservationValid = true;
      const renewalTimer = setInterval(() => {
        void deps.renewWorkerCreationReservation(workerId, ORCA_WORKER_CREATION_RESERVATION_LEASE_MS)
          .then((renewed) => { if (!renewed) reservationValid = false; })
          .catch(() => { reservationValid = false; });
      }, Math.floor(ORCA_WORKER_CREATION_RESERVATION_LEASE_MS / 3));
      renewalTimer.unref?.();

      let createdWorktreeSessionId: string | undefined;
      let ownedWorktree: WorkerOwnedWorktree | undefined;
      let creationSucceeded = false;
      let rejectedSessionId: string | undefined;
      try {
        await assertCurrent?.();
        const workerSessionId = deps.createSessionId();
        if (params.workerDialogue === true) {
          workingDir = deps.allocateDialogueWorkspace!(workerSessionId, Date.now());
        }
        if (params.worktree) {
          createdWorktreeSessionId = workerSessionId;
          workingDir = await deps.createWorkerWorktree!(workerSessionId, workingDir, worktreeSource!);
          try {
            workingDir = await deps.resolveWorkerWorkingDir(workingDir, workerLead);
          } catch {
            return { ok: false, errorCode: 'INVALID_PARAMS', message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable };
          }
          ownedWorktree = deps.getWorkerWorktree!(workerSessionId);
          if (!ownedWorktree) throw new Error('Worker worktree ownership metadata is unavailable');
          await assertCurrent?.();
        }
        const workerVendorOptions = {
          orcaRole: 'worker' as const,
          orcaWorkflowId: params.teamId,
          orcaLeadSessionId: params.leadSessionId,
          orcaWorkerId: workerId,
          orcaWorkerSessionId: workerSessionId,
          ...(params.botId ? { collabBotId: params.botId } : {}),
        };

        const workspacePlacement = await resolveWorkerWorkspacePlacement(
          params,
          workerLead,
          route.workingDir,
          deps.canonicalizeDirectory,
        );
        const leaseArgs: [check?: () => void] = params.assertLease ? [params.assertLease] : [];
        let workerSession: { id: string; agentKind: EngineKind };
        let releaseCreatedSession: (() => Promise<void>) | undefined;
        try {
          for (;;) {
            const workerOpts = deps.buildCreateOptsWithStderr({
              id: workerSessionId,
              ...(modelGroup ? { modelGroupStart: modelGroup.token } : {}),
              agentKind: agent,
              ...workspacePlacement,
              workingDir,
              ...(workerLead.hiddenAt != null ? { hiddenAt: Date.now() } : {}),
              ...(workerLead.remoteHostId ? { remoteHostId: workerLead.remoteHostId } : {}),
              ...(workerAgentDeviceId ? { agentDeviceId: workerAgentDeviceId } : {}),
              model: resolved.model,
              providerId: resolved.providerId,
              effort: resolved.effort as MakerSessionCreateOpts['effort'],
              fastMode: resolved.fastMode,
              permissionMode: route.permissionMode ?? resolveOrcaWorkerPermissionMode(params.workerPermissionMode),
              title: orcaWorkerTitle(roleValue, labelValue),
              orcaRole: 'worker',
              vendorOptions: workerVendorOptions,
            });

            if (workerLead.remoteHostId && deps.ensureRemoteReadyForSessionStart) {
              await deps.ensureRemoteReadyForSessionStart({ createOpts: workerOpts });
            }
            await assertCurrent?.();
            if (rejectedSessionId) {
              params.assertLease?.();
              if (!reservationValid) throw new Error('worker creation reservation expired before retry');
            }
            try {
              rejectedSessionId = undefined;
              const bootstrapped = await deps.bootstrapSession(workerOpts, ...leaseArgs);
              workerSession = bootstrapped.session;
              releaseCreatedSession = bootstrapped.releaseIfCurrent;
              break;
            } catch (error) {
              if (!isRemoteCapacityRejection(error) || !workerAgentDeviceId || agent === 'acp'
                  || !modelGroup?.route || !deps.modelGroupStart?.retryNext) throw error;
              rejectedSessionId = workerSessionId;
              rejectedDevices.add(workerAgentDeviceId);
              await assertCurrent?.();
              params.assertLease?.();
              const next = await deps.modelGroupStart.retryNext(modelGroup.token, new Set(), {
                capacityRejectedDevices: rejectedDevices,
              });
              await assertCurrent?.();
              params.assertLease?.();
              if (!next || (next.route.agentDeviceId && rejectedDevices.has(next.route.agentDeviceId))) {
                return { ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
                  message: 'Remote Worker capacity is full. No other eligible model source is available.' };
              }
              const retry = applyGroupRoute(next.route);
              if (retry.agent === 'acp') throw error;
              const location = resolveWorkerAgentDeviceId(retry, workerLead, deps.isSelfDeviceId);
              if (!location.ok) return { ok: false, errorCode: 'INVALID_PARAMS', message: location.message };
              const selected = await resolveBuiltinRoute({ ...retry, agent: retry.agent }, workerLead, location, true);
              if (!selected.ok) return selected;
              agent = retry.agent;
              ({ workerAgentDeviceId, resolved } = selected.route);
            }
          }
        } catch (err) {
          const lost = createdWorktreeSessionId
            ? await cleanupBootstrappedWorkerSession({ sessionId: createdWorktreeSessionId, assertLease: params.assertLease })
            : workerCreationLeaseRejection(params.assertLease);
          return toInternalFailure(lost ? lost.leaseError : err);
        }

        const renewed = reservationValid
          ? await deps.renewWorkerCreationReservation(workerId, ORCA_WORKER_CREATION_RESERVATION_LEASE_MS).catch(() => false)
          : false;
        const abandonCreatedSession = (recordedWorkerId?: string) => cleanupBootstrappedWorkerSession({
          sessionId: workerSession.id,
          releaseCreatedSession,
          recordedWorkerId,
          assertLease: params.assertLease,
        });
        if (!renewed) {
          const lost = await abandonCreatedSession();
          if (lost) return toInternalFailure(lost.leaseError);
          return { ok: false, errorCode: 'INTERNAL', message: 'worker creation reservation expired before persistence' };
        }

        try {
          await assertCurrent?.();
          params.assertLease?.();
          await deps.addOrUpdateWorker({
            id: workerId,
            teamId: params.teamId,
            sessionId: workerSession.id,
            status: 'idle',
            label: labelValue,
            role: roleValue,
            focused: false,
          }, ...leaseArgs);
        } catch (err) {
          const lost = await abandonCreatedSession();
          if (lost) return toInternalFailure(lost.leaseError);
          if (isWorkerLabelConstraintError(err)) {
            return { ok: false, errorCode: 'DUPLICATE_LABEL', message: `label "${labelValue}" already used in this team` };
          }
          return toInternalFailure(err);
        }

        try {
          await assertCurrent?.();
          params.assertLease?.();
          await deps.markOrcaRoleIfNeeded(workerSession.id, 'worker', ...leaseArgs);
          if (params.botId && deps.linkBotToCollabSession) {
            params.assertLease?.();
            const linked = await deps.linkBotToCollabSession(params.botId, workerSession.id, ...leaseArgs);
            if (!linked) {
              throw new Error(`companion ${params.botId} is no longer active`);
            }
          }
          await assertCurrent?.();
        } catch (err) {
          const lost = await abandonCreatedSession(workerId);
          return toInternalFailure(lost ? lost.leaseError : err);
        }

        onCreated?.(async () => { await assertCurrent?.(); }, releaseCreatedSession);
        creationSucceeded = true;
        return {
          ok: true,
          teamId: params.teamId,
          workerId,
          workerSessionId: workerSession.id,
          workingDir,
          ...(workerLead.hiddenAt != null ? { hidden: true } : {}),
          ...(ownedWorktree ? { worktree: ownedWorktree, worktreeSource: worktreeSourceSelection } : {}),
          softLimitExceeded,
          limit: limitSnapshot(settings.workerHardLimit, reservation.occupiedSlotsBefore + 1),
          resolved: {
            agent,
            model: resolved.model,
            effort: resolved.effort,
            fastMode: resolved.fastMode,
            providerId: resolved.providerId,
            ...(params.modelGroup && groupRoute ? { modelGroup: params.modelGroup } : {}),
            role: roleValue,
            label: labelValue,
            agentDeviceId: workerAgentDeviceId,
            remoteHostId: workerLead.remoteHostId,
          },
        };
      } catch (err) {
        if (!params.worktree) throw err;
        return toInternalFailure(err);
      } finally {
        try {
          if (rejectedSessionId && modelGroup) deps.modelGroupStart?.discardRejectedStart?.(modelGroup.token, rejectedSessionId);
          if (createdWorktreeSessionId && !creationSucceeded && !workerCreationLeaseRejection(params.assertLease)) {
            await deps.discardWorkerWorktree!(createdWorktreeSessionId, ...(params.assertLease ? [params.assertLease] : []));
          }
        } finally {
          clearInterval(renewalTimer);
          await deps.releaseWorkerCreationReservation(workerId).catch(() => undefined);
        }
      }
    }
  }

  async function resolveBuiltinRoute(
    params: OrcaWorkerCreateInTeamParams & { agent: AgentKind },
    lead: OrcaLeadSessionSnapshot,
    workerLocation: { agentDeviceId: string | null },
    groupRoute: boolean,
    rememberedRouting?: OrcaWorkerProviderRoutingContext,
  ): Promise<{ ok: true; route: WorkerRoute } | Extract<OrcaWorkerCreationResult, { ok: false }>> {
    const requestedSourceId =
      typeof params.providerId === 'string' && params.providerId.trim().length > 0
        ? params.providerId.trim()
        : null;
    let groupFollow = rememberedRouting || groupRoute ? null : leadProviderGroupFollowCandidate(params, lead, workerLocation.agentDeviceId, requestedSourceId);
    let groupFollowRouting: OrcaWorkerProviderRoutingContext | undefined;
    if (groupFollow) {
      try {
        groupFollowRouting = groupFollow.agentDeviceId
          ? await deps.getProviderRoutingContext(params.agent, lead.remoteHostId, groupFollow.agentDeviceId)
          : await deps.getProviderRoutingContext(params.agent, lead.remoteHostId);
        const groupProvider = groupFollowRouting.availability[params.agent]
          ?.find((provider) => provider.id === groupFollow!.providerId);
        if (!groupProvider?.models.includes(params.model ?? lead.model)) groupFollow = null;
      } catch {
        groupFollow = null;
      }
    }
    const followedLead: OrcaLeadSessionSnapshot = groupFollow
      ? { ...lead, agentDeviceId: groupFollow.agentDeviceId, providerId: groupFollow.providerId }
      : lead;
    const explicitSourceId = groupFollow && requestedSourceId !== null ? groupFollow.providerId : requestedSourceId;
    const workerAgentDeviceId = groupFollow ? groupFollow.agentDeviceId : workerLocation.agentDeviceId;
    const sameLocationAsLead = workerAgentDeviceId === leadAgentDeviceId(followedLead);
    const routeLead: OrcaLeadSessionSnapshot = sameLocationAsLead
      ? followedLead
      : { ...lead, providerId: null };
    let providerRouting: OrcaWorkerProviderRoutingContext;
    if (rememberedRouting) {
      providerRouting = rememberedRouting;
    } else if (groupFollow && groupFollowRouting) {
      providerRouting = groupFollowRouting;
    } else if (workerAgentDeviceId) {
      try {
        providerRouting = await deps.getProviderRoutingContext(params.agent, lead.remoteHostId, workerAgentDeviceId);
      } catch (err) {
        return agentDeviceCatalogFailure(err);
      }
    } else {
      providerRouting = await deps.getProviderRoutingContext(params.agent, lead.remoteHostId);
    }
    const availableModels = providerRouting.remoteCodexModels ?? deps.getAvailableModels(params.agent);
    const providerAvailability = providerRouting.availability;
    const agentProviders = providerAvailability[params.agent] ?? [];
    const explicitModelResolution = params.model !== undefined
      ? resolveWorkerModelId({
          agent: params.agent,
          model: params.model,
          providerId: explicitSourceId,
          availableModels,
          providers: agentProviders,
        })
      : null;
    if (explicitModelResolution?.ok === false) {
      return {
        ok: false,
        errorCode: 'INVALID_PARAMS',
        message: explicitModelResolution.message,
      };
    }
    if (
      explicitModelResolution
      && !availableModels.some((model) => model.id === explicitModelResolution.model)
    ) {
      const validModels = availableModels.map((model) => model.id);
      return {
        ok: false,
        errorCode: 'INVALID_PARAMS',
        message: `model "${explicitModelResolution.model}" not available for ${params.agent}. valid: ${validModels.join(', ')}`,
      };
    }

    if (agentProviders.length === 0) {
      return {
        ok: false,
        errorCode: 'NO_PROVIDER_FOR_AGENT',
        message: buildNoProviderMessage(params.agent, providerAvailability),
      };
    }

    let workingDir = lead.workingDir ?? '';
    if (params.workingDir !== undefined) {
      const requested = typeof params.workingDir === 'string' ? params.workingDir : '';
      const paths = lead.remoteHostId ? path.posix : path;
      if (!requested || requested.length > 4096 || requested.includes('\0') || !paths.isAbsolute(requested)) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirInvalid };
      }
      try {
        workingDir = await deps.resolveWorkerWorkingDir(requested, lead);
      } catch {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable };
      }
    }

    let worktreeSource: string | undefined;
    let worktreeSourceSelection: WorkerWorktreeSourceSelection | undefined;
    if (params.worktree) {
      try {
        const source = await deps.resolveWorkerWorktreeSource!(workingDir, params.worktree.sourceBranch, lead.workingDir);
        worktreeSourceSelection = typeof source === 'string' ? { sourceBranch: source, source: params.worktree.sourceBranch ? 'explicit' : 'current' } : source;
        worktreeSource = worktreeSourceSelection.sourceBranch;
      } catch (error) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: error instanceof Error ? error.message : 'Worker worktree target is unavailable' };
      }
    }

    const defaults: OrcaWorkerDefaultsSnapshot = providerRouting.remoteWorkerDefaults
      ? providerRouting.remoteWorkerDefaults(routeLead, params.agent)
      : providerRouting.remoteCodexModels
        ? { model: lead.agentKind === 'codex' && availableModels.some((model) => model.id === lead.model)
            ? lead.model : availableModels[0]?.id, providerId: 'openai' }
        : deps.getWorkerDefaults(params.agent);
    const workerDefaultProviderId =
      typeof defaults.providerId === 'string' && defaults.providerId.trim()
        ? defaults.providerId.trim()
        : null;
    const inheritedModelComesFromDefaults =
      params.model === undefined
      && defaults.model !== undefined
      && defaults.model !== null;
    const canInheritLead = params.agent === lead.agentKind && (availableModels.some(m => m.id === lead.model)
      || (sameLocationAsLead && !providerRouting.remoteWorkerDefaults));
    let selectedModel = explicitModelResolution?.model ?? defaults.model ?? (canInheritLead ? lead.model : undefined);
    let visibleProviderForModel: ((model: string) => string | null) | undefined;
    if (selectedModel == null) {
      if (explicitSourceId === null) {
        visibleProviderForModel = await providerRouting.getVisibleProviderResolver?.(params.agent);
      }
      const sources = explicitSourceId === null ? agentProviders : agentProviders.filter(p => p.id === explicitSourceId);
      selectedModel = availableModels.find(model => visibleProviderForModel
        ? visibleProviderForModel(model.id) !== null
        : sources.some(provider => provider.models.includes(model.id)))?.id ?? '';
      if (!selectedModel && visibleProviderForModel) {
        return { ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE', message: `${params.agent} 没有可见的可用模型。` };
      }
    }
    const leadProviderId =
      params.agent === routeLead.agentKind && typeof routeLead.providerId === 'string' && routeLead.providerId.trim()
        ? routeLead.providerId.trim()
        : null;
    const leadProviderSnapshot = leadProviderId === null
      ? undefined
      : agentProviders.find((provider) => provider.id === leadProviderId);
    const leadRouteModelResolution = explicitSourceId === null && leadProviderSnapshot
      ? resolveWorkerModelId({
          agent: params.agent,
          model: selectedModel,
          providerId: leadProviderId,
          availableModels,
          providers: agentProviders,
        })
      : null;
    const routableLeadModelResolution =
      leadRouteModelResolution?.ok === true
      && leadProviderSnapshot?.models.includes(leadRouteModelResolution.model)
        ? leadRouteModelResolution
        : null;
    const explicitModelKeepsLeadRoute =
      params.model !== undefined
      && explicitModelResolution?.ok === true
      && (
        selectedModel === lead.model
        || explicitModelResolution.model === lead.model
        || leadProviderSnapshot?.models.includes(explicitModelResolution.model) === true
      );
    const compatibleLeadModelResolution =
      routableLeadModelResolution !== null
      && (params.model === undefined || explicitModelKeepsLeadRoute)
        ? routableLeadModelResolution
        : null;
    const compatibleLeadProviderId = compatibleLeadModelResolution === null
      ? null
      : leadProviderId;
    const inheritedLeadProviderUnusable =
      explicitSourceId === null
      && leadProviderId !== null
      && selectedModel === lead.model
      && routableLeadModelResolution === null;
    const inheritedProviderComesFromDefaults =
      explicitSourceId === null
      && compatibleLeadModelResolution === null
      && !inheritedLeadProviderUnusable
      && inheritedModelComesFromDefaults;
    const inheritedProviderId = explicitSourceId
      ?? compatibleLeadProviderId
      ?? (inheritedLeadProviderUnusable
        ? leadProviderId
        : inheritedProviderComesFromDefaults
          ? workerDefaultProviderId
          : null);
    const cachedProviderMayFallback =
      inheritedProviderComesFromDefaults
      && workerDefaultProviderId !== null;
    const modelResolution = compatibleLeadModelResolution
      ?? explicitModelResolution
      ?? resolveWorkerModelId({
        agent: params.agent,
        model: selectedModel,
        providerId: inheritedProviderId,
        allowProviderFallback: cachedProviderMayFallback,
        availableModels,
        providers: agentProviders,
      });
    if (!modelResolution.ok) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: modelResolution.message };
    }
    const resolvedConfig = resolveWorkerConfig({
      input: params,
      lead,
      defaults,
      availableModels,
      model: modelResolution.model,
      providerId: inheritedProviderId,
      useModelDefaultEffort: !!groupRoute,
    });
    if (!resolvedConfig.ok) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: resolvedConfig.message };
    }
    const cachedProviderRouteIsStale = params.model === undefined
      && inheritedProviderComesFromDefaults
      && workerDefaultProviderId !== null
      && !agentProviders.some(
        (provider) =>
          provider.id === workerDefaultProviderId
          && provider.models.includes(resolvedConfig.model),
      );
    const inheritedProviderSnapshot = inheritedProviderId === null
      ? undefined
      : agentProviders.find((provider) => provider.id === inheritedProviderId);
    const inheritedProvider = inheritedProviderSnapshot?.models.includes(resolvedConfig.model)
      ? inheritedProviderSnapshot
      : undefined;
    const needsImplicitSource = explicitSourceId === null && !inheritedProvider && !inheritedLeadProviderUnusable;
    if (needsImplicitSource && !visibleProviderForModel) {
      visibleProviderForModel = await providerRouting.getVisibleProviderResolver?.(params.agent);
    }
    const visibleDefault = needsImplicitSource && visibleProviderForModel;
    const defaultProviderId = visibleDefault
      ? visibleDefault(resolvedConfig.model)
      : providerRouting.resolveDefaultProviderIdForModel(params.agent, resolvedConfig.model);
    const resolved = {
      ...resolvedConfig,
      providerId: explicitSourceId
        ?? inheritedProvider?.id
        ?? (inheritedLeadProviderUnusable ? leadProviderId : defaultProviderId),
    };
    const routeProviderId = resolved.providerId ?? defaultProviderId;
    const routeProvider = routeProviderId === null
      ? undefined
      : agentProviders.find((provider) => provider.id === routeProviderId);
    if (routeProvider?.fastModels) {
      const providerSupportsFast = routeProvider.fastModels.includes(resolved.model);
      const leadFallbackFast = lead.agentKind === 'acp' ? false : (lead.fastMode ?? false);
      const requestedFast = agentConsumesExplicitFast(params.agent) && params.fast !== undefined
        ? params.fast
        : (defaults.fastMode ?? leadFallbackFast);
      resolved.fastMode = providerSupportsFast && requestedFast;
    }
    if ((resolved.fastMode === 'ultrafast' || params.fast === 'ultrafast') &&
        (params.agent !== 'codex' || !routeProvider?.ultrafastModels?.includes(resolved.model))) {
      if (params.fast === 'ultrafast') {
        return { ok: false, errorCode: 'INVALID_PARAMS',
          message: `Ultrafast is unavailable for model "${resolved.model}" on the selected account` };
      }
      resolved.fastMode = false;
    }
    const routeEffortMeta = routeProvider?.effortMetaByModel?.[resolved.model];
    if (routeEffortMeta) {
      const leadFallbackEffort = lead.agentKind === 'acp' ? undefined : lead.effort;
      const renormalized = normalizeResolvedEffort({
        model: {
          id: resolved.model,
          efforts: routeEffortMeta.efforts,
          defaultEffort: routeEffortMeta.defaultEffort,
          effortsUnknown: routeEffortMeta.effortsUnknown,
        },
        effort: params.effort ?? (groupRoute ? undefined : defaults.effort ?? leadFallbackEffort),
        explicit: params.effort !== undefined,
      });
      if (!renormalized.ok) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: renormalized.message };
      }
      resolved.effort = renormalized.effort;
    } else if (resolvedConfig.pendingEffortError) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: resolvedConfig.pendingEffortError };
    }
    const budgetRouteProviderId = resolved.providerId;

    if (
      !workerAgentDeviceId
      && budgetModelRequiresApiKey(params.agent, resolved.model, deps.readClaudeApiKey() != null)
      && (budgetRouteProviderId === null || budgetRouteProviderId === 'xd')
    ) {
      return {
        ok: false,
        errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE',
        message: budgetModelRequiresApiKeyMessage(resolved.model),
      };
    }

    if (lead.remoteHostId) {
      if (isSubscriptionDirectModel(resolved.model)) {
        return {
          ok: false,
          errorCode: 'INVALID_PARAMS',
          message:
            `model "${resolved.model}" is not available for SSH remote workers: ` +
            'subscription-direct models require the local proxy path — pick an SSH-compatible model',
        };
      }
      if (routeProvider?.localOnlyForSsh === true) {
        return {
          ok: false,
          errorCode: 'INVALID_PARAMS',
          message:
            `provider "${routeProvider.id}" is not available for SSH remote workers: ` +
            'this provider requires local execution — pick an SSH-compatible provider',
        };
      }
    }

    if (
      (params.model !== undefined || visibleDefault)
      && defaultProviderId === null
      && explicitSourceId === null
    ) {
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: buildProviderRouteUnavailableMessage(
          params.agent,
          null,
          resolved.model,
          undefined,
        ),
      };
    }

    if (cachedProviderRouteIsStale && defaultProviderId === null) {
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: buildProviderRouteUnavailableMessage(
          params.agent,
          null,
          resolved.model,
          undefined,
        ),
      };
    }

    if (resolved.providerId !== null) {
      const provider = agentProviders.find((candidate) => candidate.id === resolved.providerId);
      if (!provider || !provider.models.includes(resolved.model)) {
        return {
          ok: false,
          errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
          message: buildProviderRouteUnavailableMessage(
            params.agent,
            resolved.providerId,
            resolved.model,
            provider,
          ),
        };
      }
    }
    if (
      resolved.providerId === null
      && !agentProviders.some((provider) => provider.models.includes(resolved.model))
    ) {
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: buildProviderRouteUnavailableMessage(
          params.agent,
          null,
          resolved.model,
          undefined,
        ),
      };
    }
    return { ok: true, route: { workingDir, worktreeSource, worktreeSourceSelection, workerAgentDeviceId, resolved } };
  }

  return {
    createWorker,
    createWorkerInTeam,
  };
}
