import { onDemandWorktreeRequest } from '@cindy/maker-shared/worktree-paths';
import type {
  CreateSessionAndEnqueueModelRoute,
  CreateSessionAndEnqueueRequest,
  CreateSessionAndEnqueueResult,
  CreateSessionAndEnqueueWorktree,
} from '@cindy/maker-shared/device-link-contract';
import { connectedProvidersForAgent, fallbackSourceIdForCreditsCheck, type ProviderView } from '@cindy/model-providers/registry';
import { formatUnavailableModelGroup } from '@cindy/maker-shared/error-redaction';
import {
  isBelowReserveUnavailable,
  isCreditsExcludedFallback,
  MODEL_GROUPS_IPC,
  modelGroupResolveResultFromRemote,
  type ModelGroupResolveResult,
} from '../../shared/modelGroups.js';
import { PLUGIN_ENGINES_INVOKE, pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { buildModelGroupRouteNote } from '../../shared/modelGroupRouteNoteText.js';
import type { SupportedLocale } from '../../shared/locale.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readClaimedUiLanguage } from './uiLanguageErrorNote.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { workingDirEquals } from '../../shared/workingDir.js';
import { createLogger } from '../logger.js';
import { extractSafeTransportErrorCode } from '../utils/errorChain.js';
import { workdirDiagnosticErrorCode } from '../workdirDiagnostics.js';
import { detectCwd } from '../worktree/detectCwd.js';
import { UNTRUSTED_REPOSITORY_HINT } from '../worktree/errorClassifier.js';

const log = createLogger('maker-ipc:session-create-and-enqueue');

export interface SessionCreateAndEnqueueExistingRow {
  id: string;
  status?: string | null;
  agentKind?: string | null;
  model?: string | null;
  providerId?: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
  userSendAt?: string | null;
  workingDir?: string | null;
  worktreePath?: string | null;
  projectDir?: string | null;
  [key: string]: unknown;
}

export interface WorktreeDetectResult {
  isGitRepo?: boolean;
  repoRoot?: string | null;
  baseRepo?: string | null;
  defaultBranch?: string | null;
  currentBranch?: string | null;
  reason?: string;
  [key: string]: unknown;
}

export interface WorktreeBranchPrefResult {
  branch?: string | null;
  sourceBranch?: string | null;
  baseRepo?: string | null;
  [key: string]: unknown;
}

export interface WorktreeProvisionOutcome {
  state: 'ready' | 'provisioning' | 'failed';
  meta?: { path: string };
  message?: string;
}

export interface ResolvedModelRouteResult {
  outcome?: string;
  agentKind?: string;
  providerId?: string | null;
  model?: string;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  agentDeviceId?: string | null;
  [key: string]: unknown;
}

export type WorktreeProvisionRetryOutcome =
  | { ok: true; snapshot?: Record<string, unknown> }
  | { ok: false; errorCode?: string; message: string };

export interface WorktreeProvisioningServiceAdapter {
  beginProvisioning?: SessionCreateAndEnqueuePorts['beginWorktreeProvisioning'];
  getSnapshot(sessionId: string): { status: 'provisioning' | 'failed' } | null;
  enforceLockIfBlocked(sessionId: string): boolean;
  reconcileForCurrentOwner(assertCurrent?: () => void): Promise<void>;
  retryProvisioning(
    sessionId: string,
    assertCurrent?: () => void,
    options?: { waitForCompletion?: boolean },
  ): Promise<{
    ok: boolean;
    errorCode?: string;
    message?: string;
    snapshot?: unknown;
  }>;
}

export interface PreparedDeferredSessionResult {
  sessionId: string;
  agentKind: string;
  workDir: string;
  session: Record<string, unknown>;
}

export interface SessionCreateAndEnqueuePorts {
  assertOwnerCurrent(): void;
  getExistingSession(sessionId: string): Promise<SessionCreateAndEnqueueExistingRow | null>;
  resolveModelGroup?(
    route: CreateSessionAndEnqueueModelRoute,
    draft: CreateSessionAndEnqueueRequest,
  ): Promise<ResolvedModelRouteResult | null>;
  bindModelGroupSession?(
    sessionId: string,
    route: CreateSessionAndEnqueueModelRoute,
    resolved: ResolvedModelRouteResult,
  ): Promise<boolean | void>;
  unbindModelGroupSession?(sessionId: string): Promise<void>;
  applyModelGroupBinding?(
    sessionId: string,
    route: CreateSessionAndEnqueueModelRoute,
    resolved: ResolvedModelRouteResult,
    options?: { skipBind?: boolean },
  ): Promise<{ bound?: boolean } | void>;
  writeModelGroupRouteNote(sessionId: string, resolved: ResolvedModelRouteResult, locale?: SupportedLocale): Promise<void>;
  checkProviderAuth?(
    agentKind: CreateSessionAndEnqueueRequest['agentKind'],
    draft: CreateSessionAndEnqueueRequest,
  ): Promise<{ authenticated: boolean; message?: string; providers?: ProviderView[] }>;
  detectWorktreeCwd?(workingDir: string): Promise<WorktreeDetectResult | null>;
  getWorktreeBranchPref?(baseRepo: string): Promise<WorktreeBranchPrefResult | null>;
  beginWorktreeProvisioning?(input: {
    sessionId: string;
    baseRepo: string;
    workingDir: string;
    sourceRef?: string;
    onDemand?: true;
    agentKind?: string;
    sparseProfile?: string;
    fastWaitMs?: number;
    assertCurrent?: () => void;
    shouldAbortBeforeLock?: () => boolean;
    reconcileExistingRegistration?: boolean;
  }): Promise<WorktreeProvisionOutcome>;
  getWorktreeProvisioningStatus?(sessionId: string): 'provisioning' | 'failed' | null;
  retryWorktreeProvisioning?(sessionId: string): Promise<WorktreeProvisionRetryOutcome>;
  hasAcceptedInput?(sessionId: string, clientId: string): Promise<boolean>;
  hasLiveSessionInput?(sessionId: string): boolean;
  deleteUnsentSession?(sessionId: string): Promise<boolean | void>;
  prepareDeferredSession?(
    opts: Record<string, unknown>,
  ): Promise<PreparedDeferredSessionResult | null>;
  createSession(
    opts: Record<string, unknown>,
  ): Promise<{
    sessionId: string;
    agentKind?: string;
    workDir?: string;
    session?: Record<string, unknown>;
    created?: boolean;
  }>;
  enableOrca?(sessionId: string, options: Record<string, unknown>): Promise<void>;
  enqueueInput(
    sessionId: string,
    item: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseRequest(raw: unknown): CreateSessionAndEnqueueRequest {
  const body = asRecord(raw);
  if (!body) throwIpcError('INVALID_PARAMS', 'Create session and enqueue payload must be an object');
  const id = asNonEmptyString(body.id);
  if (!id) throwIpcError('INVALID_PARAMS', 'Session id is required');
  const agentKind = asNonEmptyString(body.agentKind);
  if (
    agentKind !== 'claude-code' &&
    agentKind !== 'codex' &&
    agentKind !== 'pi' &&
    agentKind !== 'acp'
  ) {
    throwIpcError('INVALID_PARAMS', 'Valid agentKind is required');
  }
  const model = asNonEmptyString(body.model) ?? '';
  const modelRoute = asRecord(body.modelRoute);
  if (!model && !asNonEmptyString(modelRoute?.routeId)) {
    throwIpcError('INVALID_PARAMS', 'Model is required');
  }
  const firstMessage = asRecord(body.firstMessage);
  if (!firstMessage || !asNonEmptyString(firstMessage.clientId)) {
    throwIpcError('INVALID_PARAMS', 'firstMessage with clientId is required');
  }
  return {
    ...(body as unknown as CreateSessionAndEnqueueRequest),
    id,
    agentKind,
    model,
    firstMessage,
  };
}

function normalizeEngineKind(kind: unknown, fallback: CreateSessionAndEnqueueRequest['agentKind']) {
  if (kind === 'cc' || kind === 'claude-code') return 'claude-code' as const;
  if (kind === 'codex' || kind === 'pi' || kind === 'acp') return kind;
  return fallback;
}

function enqueueCreateOptsAgentKind(
  requestAgentKind: CreateSessionAndEnqueueRequest['agentKind'],
  existingCreateOpts: Record<string, unknown>,
): string {
  if (requestAgentKind === 'acp') {
    const existing = asNonEmptyString(existingCreateOpts.agentKind);
    return existing && existing !== 'acp' ? existing : 'claude-code';
  }
  return requestAgentKind;
}

function applyExecutionFieldsToFirstMessage(
  rawFirstMessage: Record<string, unknown>,
  fields: {
    agentKind: CreateSessionAndEnqueueRequest['agentKind'];
    model: string;
    providerId?: string;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
    agentDeviceId?: string;
    remoteHostId?: string;
  },
): Record<string, unknown> {
  const firstMessage: Record<string, unknown> = { ...rawFirstMessage };
  delete firstMessage.effort;
  delete firstMessage.fastMode;
  delete firstMessage.providerId;
  delete firstMessage.agentDeviceId;
  delete firstMessage.remoteHostId;
  const existingCreateOpts: Record<string, unknown> = {
    ...(asRecord(firstMessage.createOpts) ?? {}),
  };
  delete existingCreateOpts.providerId;
  delete existingCreateOpts.effort;
  delete existingCreateOpts.fastMode;
  delete existingCreateOpts.agentDeviceId;
  delete existingCreateOpts.remoteHostId;
  firstMessage.model = fields.model;
  if (fields.effort !== undefined) firstMessage.effort = fields.effort;
  firstMessage.createOpts = {
    ...existingCreateOpts,
    agentKind: enqueueCreateOptsAgentKind(fields.agentKind, existingCreateOpts),
    model: fields.model,
    ...(fields.providerId !== undefined ? { providerId: fields.providerId } : {}),
    ...(fields.effort !== undefined ? { effort: fields.effort } : {}),
    ...(fields.fastMode !== undefined ? { fastMode: fields.fastMode } : {}),
    ...(fields.agentDeviceId !== undefined ? { agentDeviceId: fields.agentDeviceId } : {}),
    ...(fields.remoteHostId !== undefined ? { remoteHostId: fields.remoteHostId } : {}),
  };
  return firstMessage;
}

function applyResolvedRouteToRequest(
  request: CreateSessionAndEnqueueRequest,
  resolved: ResolvedModelRouteResult,
): CreateSessionAndEnqueueRequest {
  if (resolved.outcome !== 'routed') return request;
  const nextAgentKind = normalizeEngineKind(resolved.agentKind, request.agentKind);
  const nextModel = asNonEmptyString(resolved.model) ?? request.model;
  const nextProviderId = asNonEmptyString(resolved.providerId);
  const nextEffort = asNonEmptyString(resolved.effort);
  const nextFastMode =
    nextAgentKind === 'acp'
      ? false
      : resolved.fastMode === true || resolved.fastMode === false || resolved.fastMode === 'ultrafast'
        ? resolved.fastMode
        : undefined;
  const nextAgentDeviceId = asNonEmptyString(resolved.agentDeviceId);

  const firstMessage = applyExecutionFieldsToFirstMessage(request.firstMessage, {
    agentKind: nextAgentKind,
    model: nextModel,
    providerId: nextProviderId,
    effort: nextEffort,
    fastMode: nextFastMode,
    agentDeviceId: nextAgentDeviceId,
    remoteHostId: request.remoteHostId,
  });

  return {
    ...request,
    agentKind: nextAgentKind,
    model: nextModel,
    providerId: nextProviderId,
    effort: nextEffort,
    fastMode: nextFastMode,
    agentDeviceId: nextAgentDeviceId,
    firstMessage,
  };
}

function applyExistingSessionToRequest(
  request: CreateSessionAndEnqueueRequest,
  existing: SessionCreateAndEnqueueExistingRow,
): CreateSessionAndEnqueueRequest {
  const existingModel = asNonEmptyString(existing.model);
  if (!existingModel) return request;
  const nextAgentKind = normalizeEngineKind(existing.agentKind, request.agentKind);
  const nextProviderId = asNonEmptyString(existing.providerId);
  const nextEffort = asNonEmptyString(existing.effort);
  const nextFastMode =
    existing.fastMode === true || existing.fastMode === false || existing.fastMode === 'ultrafast'
      ? existing.fastMode
      : undefined;
  const nextAgentDeviceId = asNonEmptyString(existing.agentDeviceId);
  const nextRemoteHostId = asNonEmptyString(existing.remoteHostId);

  const firstMessage = applyExecutionFieldsToFirstMessage(request.firstMessage, {
    agentKind: nextAgentKind,
    model: existingModel,
    providerId: nextProviderId,
    effort: nextEffort,
    fastMode: nextFastMode,
    agentDeviceId: nextAgentDeviceId,
    remoteHostId: nextRemoteHostId,
  });

  return {
    ...request,
    agentKind: nextAgentKind,
    model: existingModel,
    providerId: nextProviderId,
    effort: nextEffort,
    fastMode: nextFastMode,
    agentDeviceId: nextAgentDeviceId,
    remoteHostId: nextRemoteHostId,
    firstMessage,
  };
}

function buildCreateSessionPayload(
  request: CreateSessionAndEnqueueRequest,
  overrides: {
    workingDir?: string;
    projectDir?: string;
    deferRuntimeStart?: boolean;
    modelGroup?: string;
  } = {},
): Record<string, unknown> {
  const workingDir = overrides.workingDir ?? request.workingDir;
  const projectDir = overrides.projectDir ?? request.projectDir;
  const modelGroup = asNonEmptyString(overrides.modelGroup);
  return {
    id: request.id,
    agentKind: request.agentKind,
    model: request.model,
    ...(request.workspaceKind ? { workspaceKind: request.workspaceKind } : {}),
    ...(workingDir ? { workingDir } : {}),
    ...(projectDir ? { projectDir } : {}),
    ...(request.title ? { title: request.title } : {}),
    ...(request.effort ? { effort: request.effort } : {}),
    ...(request.displayReasoning ? { displayReasoning: request.displayReasoning } : {}),
    ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}),
    ...(request.providerId ? { providerId: request.providerId } : {}),
    ...(modelGroup ? { modelGroup } : {}),
    ...(request.planMode !== undefined ? { planMode: request.planMode } : {}),
    ...(request.fastMode !== undefined ? { fastMode: request.fastMode } : {}),
    ...(request.extraDirs ? { extraDirs: request.extraDirs } : {}),
    ...(request.writableDirs ? { writableDirs: request.writableDirs } : {}),
    ...(request.agentDeviceId ? { agentDeviceId: request.agentDeviceId } : {}),
    ...(request.remoteHostId ? { remoteHostId: request.remoteHostId } : {}),
    ...(overrides.deferRuntimeStart ? { deferRuntimeStart: true } : {}),
  };
}

function patchFirstMessageForSession(
  firstMessage: Record<string, unknown>,
  request: CreateSessionAndEnqueueRequest,
  workDir: string | undefined,
  projectDir: string | undefined,
): Record<string, unknown> {
  const createOpts = asRecord(firstMessage.createOpts) ?? {};
  const nextWorkDir = workDir || asNonEmptyString(firstMessage.workingDir) || '';
  return {
    ...firstMessage,
    durableDelivery: true,
    workingDir: nextWorkDir,
    model: request.model,
    ...(request.effort ? { effort: request.effort } : {}),
    createOpts: {
      ...createOpts,
      agentKind: enqueueCreateOptsAgentKind(request.agentKind, createOpts),
      model: request.model,
      workingDir: nextWorkDir,
      ...(projectDir ? { projectDir } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
      ...(request.providerId ? { providerId: request.providerId } : {}),
      ...(request.fastMode !== undefined ? { fastMode: request.fastMode } : {}),
      ...(request.planMode !== undefined ? { planMode: request.planMode } : {}),
      ...(request.agentDeviceId ? { agentDeviceId: request.agentDeviceId } : {}),
      ...(request.remoteHostId ? { remoteHostId: request.remoteHostId } : {}),
    },
  };
}

function pickSourceBranch(
  worktree: CreateSessionAndEnqueueWorktree,
  pref: WorktreeBranchPrefResult | null | undefined,
  detected: WorktreeDetectResult,
): string | undefined {
  return (
    asNonEmptyString(worktree.sourceBranch) ??
    asNonEmptyString(pref?.sourceBranch) ??
    asNonEmptyString(pref?.branch) ??
    asNonEmptyString(detected.defaultBranch) ??
    asNonEmptyString(detected.currentBranch)
  );
}

const activeCreateAndEnqueueBySession = new Map<string, Promise<unknown>>();

async function serializeSessionCreateAndEnqueue<T>(
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = activeCreateAndEnqueueBySession.get(sessionId);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  activeCreateAndEnqueueBySession.set(sessionId, current);
  if (previous) await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (activeCreateAndEnqueueBySession.get(sessionId) === current) {
      activeCreateAndEnqueueBySession.delete(sessionId);
    }
  }
}

type ResolvedWorktreePlan =
  | { fallbackToBaseDir: true }
  | { fallbackToBaseDir: false; baseRepo: string; sourceBranch?: string };

async function resolveWorktreePlan(
  worktree: CreateSessionAndEnqueueWorktree,
  ports: SessionCreateAndEnqueuePorts,
): Promise<ResolvedWorktreePlan> {
  let detected: WorktreeDetectResult | null;
  try {
    detected = await ports.detectWorktreeCwd!(worktree.workingDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = isIpcError(error) ? error.code : workdirDiagnosticErrorCode(error);
    if (code !== 'ENOENT' && !(error instanceof Error && error.name === 'AbortError')) {
      log.warn('session create worktree probe failed %j', { code });
    }
    throwIpcError(
      'PRECONDITION_FAILED',
      `[WORKTREE_UNAVAILABLE] ${message || 'Worktree directory probe failed'}`,
    );
  }
  ports.assertOwnerCurrent();
  if (!detected || typeof detected.isGitRepo !== 'boolean') {
    throwIpcError('PRECONDITION_FAILED', '[WORKTREE_UNAVAILABLE] Worktree directory probe failed');
  }
  if (detected.reason === 'dubious-ownership') {
    throwIpcError('PRECONDITION_FAILED', `[WORKTREE_UNAVAILABLE] ${UNTRUSTED_REPOSITORY_HINT}`);
  }
  if ((worktree.baseRepo || worktree.onDemand) && (
    !detected.isGitRepo || detected.isInsideWorktree === true || detected.gitInstalled === false
  )) {
    throwIpcError('PRECONDITION_FAILED', '[WORKTREE_UNAVAILABLE] Selected repository is no longer available');
  }
  if (!detected.isGitRepo) {
    return { fallbackToBaseDir: true };
  }
  const detectedBaseRepo =
    asNonEmptyString(detected.repoRoot) ?? asNonEmptyString(detected.baseRepo);
  const requestedBaseRepo = asNonEmptyString(worktree.baseRepo);
  if (
    detectedBaseRepo &&
    requestedBaseRepo &&
    !workingDirEquals(detectedBaseRepo, requestedBaseRepo)
  ) {
    throwIpcError(
      'PRECONDITION_FAILED',
      '[WORKTREE_UNAVAILABLE] Worktree base repository does not match detected repository',
    );
  }
  const baseRepo = detectedBaseRepo ?? requestedBaseRepo;
  if (!baseRepo) {
    throwIpcError('PRECONDITION_FAILED', '[WORKTREE_UNAVAILABLE] Repository root unavailable');
  }
  const branchPref =
    !asNonEmptyString(worktree.sourceBranch) && ports.getWorktreeBranchPref
      ? await ports.getWorktreeBranchPref(baseRepo).catch(() => null)
      : null;
  ports.assertOwnerCurrent();
  return {
    fallbackToBaseDir: false,
    baseRepo,
    sourceBranch: pickSourceBranch(worktree, branchPref, detected),
  };
}

function readBoundWorktreePath(
  existing: SessionCreateAndEnqueueExistingRow | null | undefined,
): string | undefined {
  const boundWorktreePath = asNonEmptyString(existing?.worktreePath);
  if (!boundWorktreePath) return undefined;
  return workingDirEquals(asNonEmptyString(existing?.workingDir), boundWorktreePath)
    ? boundWorktreePath
    : undefined;
}

function existingSessionMatchesWorktreeDir(
  existing: SessionCreateAndEnqueueExistingRow,
  requestedWorkingDir: string,
): boolean {
  const target = asNonEmptyString(requestedWorkingDir);
  if (!target) return false;
  const storedWorkingDir = asNonEmptyString(existing.workingDir);
  if (storedWorkingDir !== undefined) {
    return workingDirEquals(storedWorkingDir, target);
  }
  const storedProjectDir = asNonEmptyString(existing.projectDir);
  if (storedProjectDir !== undefined) {
    return workingDirEquals(storedProjectDir, target);
  }
  return true;
}

async function rollbackPreboundModelGroupSession(
  sessionId: string,
  ports: SessionCreateAndEnqueuePorts,
): Promise<void> {
  try {
    ports.assertOwnerCurrent();
  } catch {
    return;
  }
  await ports.unbindModelGroupSession?.(sessionId).catch(() => undefined);
}

async function rollbackUnsentSession(
  sessionId: string,
  ports: SessionCreateAndEnqueuePorts,
  options?: { unbindModelGroup?: boolean },
): Promise<void> {
  try {
    ports.assertOwnerCurrent();
  } catch {
    return;
  }
  if (ports.hasLiveSessionInput?.(sessionId) === true) {
    return;
  }
  const deleted = await ports.deleteUnsentSession?.(sessionId)
    .then((result) => result === true)
    .catch(() => false) ?? false;
  if (deleted && options?.unbindModelGroup) {
    await rollbackPreboundModelGroupSession(sessionId, ports);
  }
}

export async function runSessionCreateAndEnqueue(
  rawRequest: unknown,
  ports: SessionCreateAndEnqueuePorts,
): Promise<CreateSessionAndEnqueueResult> {
  ports.assertOwnerCurrent();
  const initialRequest = parseRequest(rawRequest);
  const sessionId = initialRequest.id;

  return serializeSessionCreateAndEnqueue(sessionId, async () => {
    ports.assertOwnerCurrent();
    const existing = await ports.getExistingSession(sessionId);
    ports.assertOwnerCurrent();

    if (existing) {
      if (existing.status === 'deleted') {
        return { status: 'deleted', sessionId };
      }
      if (existing.status === 'archived') {
        return {
          status: 'archived',
          sessionId,
          agentKind: asNonEmptyString(existing.agentKind),
          workDir: asNonEmptyString(existing.workingDir),
          session: existing,
        };
      }
      const existingRequest = applyExistingSessionToRequest(initialRequest, existing);
      if (!asNonEmptyString(existingRequest.model)) {
        throwIpcError('INVALID_PARAMS', 'Model is required');
      }
      let existingWorkDir = asNonEmptyString(existing.workingDir) ?? existingRequest.workingDir;
      let existingProjectDir = asNonEmptyString(existing.projectDir) ?? existingRequest.projectDir;
      let existingSession: Record<string, unknown> = existing;
      let existingWorktreeProvisioning = false;
      let existingWorktreeFallbackToBaseDir = false;

      if (existingRequest.worktree) {
        const boundWorktreePath = readBoundWorktreePath(existing);
        if (boundWorktreePath) {
          existingWorkDir = boundWorktreePath;
        } else {
          const firstMessageClientId = asNonEmptyString(existingRequest.firstMessage.clientId);
          const alreadyAccepted =
            ports.hasAcceptedInput && firstMessageClientId !== undefined
              ? await ports.hasAcceptedInput(sessionId, firstMessageClientId)
              : existing.userSendAt != null;
          ports.assertOwnerCurrent();
          const provisioningStatus = ports.getWorktreeProvisioningStatus?.(sessionId) ?? null;
          if (provisioningStatus === 'provisioning') {
            existingWorktreeProvisioning = true;
          } else if (provisioningStatus === 'failed') {
            if (!alreadyAccepted) {
              if (!existingSessionMatchesWorktreeDir(existing, existingRequest.worktree.workingDir)) {
                throwIpcError(
                  'PRECONDITION_FAILED',
                  '[WORKTREE_UNAVAILABLE] Worktree directory does not match existing session',
                );
              }
              if (!ports.retryWorktreeProvisioning) {
                throwIpcError(
                  'PRECONDITION_FAILED',
                  '[WORKTREE_UNAVAILABLE] Worktree provisioning failed',
                );
              }
              const retried = await ports.retryWorktreeProvisioning(sessionId);
              ports.assertOwnerCurrent();
              if (!retried.ok) {
                if (retried.errorCode === 'INTERNAL') {
                  throwIpcError(
                    'INTERNAL',
                    `REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE: ${retried.message || 'Worktree provisioning state unavailable'}`,
                  );
                }
                throwIpcError(
                  'PRECONDITION_FAILED',
                  `[WORKTREE_UNAVAILABLE] ${retried.message || 'Worktree provisioning failed'}`,
                );
              }
              if (retried.snapshot) {
                existingWorktreeProvisioning = true;
              } else {
                const refreshed = await ports.getExistingSession(sessionId);
                ports.assertOwnerCurrent();
                if (!refreshed || refreshed.status === 'deleted') {
                  return { status: 'deleted', sessionId };
                }
                if (refreshed.status === 'archived') {
                  return {
                    status: 'archived',
                    sessionId,
                    agentKind: asNonEmptyString(refreshed.agentKind),
                    workDir: asNonEmptyString(refreshed.workingDir),
                    session: refreshed,
                  };
                }
                const refreshedBound = readBoundWorktreePath(refreshed);
                if (refreshedBound) {
                  existingWorkDir = refreshedBound;
                  existingProjectDir = asNonEmptyString(refreshed.projectDir) ?? existingProjectDir;
                  existingSession = refreshed;
                } else {
                  throwIpcError(
                    'PRECONDITION_FAILED',
                    '[WORKTREE_UNAVAILABLE] Worktree provisioning failed',
                  );
                }
              }
            }
          } else {
            const latestExisting = await ports.getExistingSession(sessionId);
            ports.assertOwnerCurrent();
            if (!latestExisting || latestExisting.status === 'deleted') {
              return { status: 'deleted', sessionId };
            }
            if (latestExisting.status === 'archived') {
              return {
                status: 'archived',
                sessionId,
                agentKind: asNonEmptyString(latestExisting.agentKind),
                workDir: asNonEmptyString(latestExisting.workingDir),
                session: latestExisting,
              };
            }
            existingSession = latestExisting;
            existingWorkDir = asNonEmptyString(latestExisting.workingDir) ?? existingWorkDir;
            existingProjectDir = asNonEmptyString(latestExisting.projectDir) ?? existingProjectDir;
            const latestBoundWorktreePath = readBoundWorktreePath(latestExisting);
            if (latestBoundWorktreePath) {
              existingWorkDir = latestBoundWorktreePath;
            } else if (!alreadyAccepted) {
              if (
                existingRequest.remoteHostId ||
                existingRequest.agentDeviceId ||
                existingRequest.agentKind === 'acp' ||
                !ports.detectWorktreeCwd ||
                !ports.beginWorktreeProvisioning
              ) {
                throwIpcError(
                  'PRECONDITION_FAILED',
                  '[WORKTREE_UNAVAILABLE] Worktree provisioning cannot be resumed on this host',
                );
              }
              if (!existingSessionMatchesWorktreeDir(latestExisting, existingRequest.worktree.workingDir)) {
                throwIpcError(
                  'PRECONDITION_FAILED',
                  '[WORKTREE_UNAVAILABLE] Worktree directory does not match existing session',
                );
              }
              const plan = await resolveWorktreePlan(existingRequest.worktree, ports);
              if (plan.fallbackToBaseDir) {
                existingWorktreeFallbackToBaseDir = true;
                existingWorkDir = asNonEmptyString(latestExisting.workingDir) ?? existingRequest.worktree.workingDir;
                existingProjectDir = undefined;
              } else {
                const postPlanAccepted =
                  ports.hasAcceptedInput && firstMessageClientId !== undefined
                    ? await ports.hasAcceptedInput(sessionId, firstMessageClientId)
                    : false;
                ports.assertOwnerCurrent();
                const postPlanStatus = ports.getWorktreeProvisioningStatus?.(sessionId) ?? null;
                if (postPlanStatus === 'provisioning') {
                  existingWorktreeProvisioning = true;
                } else if (postPlanStatus === 'failed') {
                  if (!postPlanAccepted) {
                    throwIpcError(
                      'INTERNAL',
                      'REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE: worktree provisioning state changed',
                    );
                  }
                } else {
                  const postPlanExisting = await ports.getExistingSession(sessionId);
                  ports.assertOwnerCurrent();
                  if (!postPlanExisting || postPlanExisting.status === 'deleted') {
                    return { status: 'deleted', sessionId };
                  }
                  if (postPlanExisting.status === 'archived') {
                    return {
                      status: 'archived',
                      sessionId,
                      agentKind: asNonEmptyString(postPlanExisting.agentKind),
                      workDir: asNonEmptyString(postPlanExisting.workingDir),
                      session: postPlanExisting,
                    };
                  }
                  existingSession = postPlanExisting;
                  existingWorkDir = asNonEmptyString(postPlanExisting.workingDir) ?? existingWorkDir;
                  existingProjectDir = asNonEmptyString(postPlanExisting.projectDir) ?? existingProjectDir;
                  const postPlanBound = readBoundWorktreePath(postPlanExisting);
                  if (postPlanBound) {
                    existingWorkDir = postPlanBound;
                  } else if (!postPlanAccepted && !ports.hasLiveSessionInput?.(sessionId)) {
                    if (!existingSessionMatchesWorktreeDir(postPlanExisting, existingRequest.worktree.workingDir)) {
                      throwIpcError(
                        'PRECONDITION_FAILED',
                        '[WORKTREE_UNAVAILABLE] Worktree directory does not match existing session',
                      );
                    }
                    let abortedForConcurrentInput = false;
                    let outcome: WorktreeProvisionOutcome;
                    try {
                      outcome = await ports.beginWorktreeProvisioning({
                        sessionId,
                        baseRepo: plan.baseRepo,
                        workingDir: existingRequest.worktree.workingDir,
                        ...(plan.sourceBranch ? { sourceRef: plan.sourceBranch } : {}),
                        ...(existingRequest.worktree.sparseProfile ? { sparseProfile: existingRequest.worktree.sparseProfile } : {}),
                        ...onDemandWorktreeRequest(
                          existingRequest.worktree.onDemand === true && !existingRequest.orcaEnable,
                          existingRequest.agentKind,
                          existingRequest.agentDeviceId,
                        ),
                        fastWaitMs: 0,
                        assertCurrent: ports.assertOwnerCurrent,
                        reconcileExistingRegistration: true,
                        shouldAbortBeforeLock: () => {
                          if (
                            ports.hasLiveSessionInput?.(sessionId) === true ||
                            ports.getWorktreeProvisioningStatus?.(sessionId) != null
                          ) {
                            abortedForConcurrentInput = true;
                            return true;
                          }
                          return false;
                        },
                      });
                    } catch (error) {
                      ports.assertOwnerCurrent();
                      throwRetryableSessionStateError(error, 'worktree binding unavailable');
                    }
                    ports.assertOwnerCurrent();
                    if (abortedForConcurrentInput) {
                      const postAbortStatus = ports.getWorktreeProvisioningStatus?.(sessionId) ?? null;
                      if (postAbortStatus === 'provisioning') {
                        existingWorktreeProvisioning = true;
                      }
                    } else if (outcome.state === 'failed') {
                      throwIpcError(
                        'PRECONDITION_FAILED',
                        `[WORKTREE_UNAVAILABLE] ${outcome.message || 'Worktree provisioning failed'}`,
                      );
                    } else if (outcome.state === 'ready' && outcome.meta?.path) {
                      existingWorkDir = outcome.meta.path;
                      existingSession = {
                        ...existingSession,
                        workingDir: existingWorkDir,
                        worktreePath: existingWorkDir,
                        projectDir: existingProjectDir,
                      };
                    } else {
                      existingWorktreeProvisioning = true;
                    }
                  }
                }
              }
            }
          }
        }
      }

      const enqueuedItem = patchFirstMessageForSession(
        existingRequest.firstMessage,
        existingRequest,
        existingWorkDir,
        existingProjectDir,
      );
      const projection = await ports.enqueueInput(
        sessionId,
        enqueuedItem,
        existingRequest.enqueueOpts,
      );
      ports.assertOwnerCurrent();
      return {
        status: 'accepted',
        sessionId,
        agentKind: asNonEmptyString(existing.agentKind) ?? existingRequest.agentKind,
        workDir: existingWorkDir,
        session: existingSession,
        projection: { ...projection, inputDeliveryVersion: 1, accepted: true },
        ...(existingWorktreeProvisioning ? { worktreeProvisioning: true } : {}),
        ...(existingWorktreeFallbackToBaseDir ? { worktreeFallbackToBaseDir: true } : {}),
      };
    }

    let request = initialRequest;
    let resolvedModelRoute: ResolvedModelRouteResult | null = null;
    if (request.modelRoute && ports.resolveModelGroup) {
      resolvedModelRoute = await ports.resolveModelGroup(request.modelRoute, request);
      ports.assertOwnerCurrent();
      if (resolvedModelRoute && isBelowReserveUnavailable(resolvedModelRoute)) {
        throwIpcError(
          'MODEL_SELECTION_UNAVAILABLE',
          formatUnavailableModelGroup(asNonEmptyString(resolvedModelRoute.groupName) ?? '', ['belowReserve']),
        );
      }
      if (resolvedModelRoute) {
        request = applyResolvedRouteToRequest(request, resolvedModelRoute);
      }
    }
    if (!asNonEmptyString(request.model)) {
      throwIpcError('INVALID_PARAMS', 'Model is required');
    }
    const routedModelGroup =
      resolvedModelRoute?.outcome === 'routed'
        ? asNonEmptyString(request.modelRoute?.routeId)
        : undefined;

    if (!request.agentDeviceId && request.agentKind !== 'acp') {
      const verdict = await ports.checkProviderAuth?.(request.agentKind, request);
      ports.assertOwnerCurrent();
      if (verdict && !verdict.authenticated) {
        throwIpcError('PRECONDITION_FAILED', `[AUTH_REQUIRED] ${verdict.message || 'Authentication required'}`);
      }
      if (!request.remoteHostId && resolvedModelRoute?.outcome === 'unavailable'
        && isCreditsExcludedFallback(resolvedModelRoute, {
          providerId: fallbackSourceIdForCreditsCheck(verdict?.providers, { ...request, agentKind: request.agentKind }),
        })) {
        throwIpcError(
          'MODEL_SELECTION_UNAVAILABLE',
          formatUnavailableModelGroup(asNonEmptyString(resolvedModelRoute.groupName) ?? '', ['limited']),
        );
      }
    }

    let worktreeProvisioning = false;
    let worktreeFallbackToBaseDir = false;
    let sessionRecord: Record<string, unknown> | undefined;
    let finalWorkDir = request.workingDir;
    let finalProjectDir = request.projectDir;

    const canDeferRuntime =
      !request.remoteHostId &&
      !request.agentDeviceId &&
      request.agentKind !== 'acp' &&
      typeof ports.prepareDeferredSession === 'function';

    if (request.worktree) {
      if (!ports.detectWorktreeCwd || !ports.beginWorktreeProvisioning || !canDeferRuntime) {
        throwIpcError(
          'UNSUPPORTED_CAPABILITY',
          '[UNSUPPORTED_CAPABILITY] Atomic worktree session creation is not supported on this host',
        );
      }
      const plan = await resolveWorktreePlan(request.worktree, ports);
      if (plan.fallbackToBaseDir) {
        worktreeFallbackToBaseDir = true;
        finalWorkDir = request.worktree.workingDir;
        finalProjectDir = undefined;
      } else {
        finalWorkDir = request.worktree.workingDir;
        finalProjectDir = request.worktree.workingDir;
        const prepared = await ports.prepareDeferredSession!(
          buildCreateSessionPayload(request, {
            workingDir: finalWorkDir,
            projectDir: finalProjectDir,
            deferRuntimeStart: true,
            ...(routedModelGroup ? { modelGroup: routedModelGroup } : {}),
          }),
        );
        ports.assertOwnerCurrent();
        if (!prepared) {
          throwIpcError('INTERNAL', 'Failed to prepare session for worktree provisioning');
        }
        sessionRecord = prepared.session;
        finalWorkDir = prepared.workDir;
        let outcome: WorktreeProvisionOutcome;
        try {
          outcome = await ports.beginWorktreeProvisioning({
            sessionId,
            baseRepo: plan.baseRepo,
            workingDir: request.worktree.workingDir,
            ...(plan.sourceBranch ? { sourceRef: plan.sourceBranch } : {}),
            ...(request.worktree.sparseProfile ? { sparseProfile: request.worktree.sparseProfile } : {}),
            ...onDemandWorktreeRequest(request.worktree.onDemand === true && !request.orcaEnable, request.agentKind, request.agentDeviceId),
            fastWaitMs: 0,
            assertCurrent: ports.assertOwnerCurrent,
          });
        } catch (error) {
          await rollbackUnsentSession(sessionId, ports);
          throw error;
        }
        ports.assertOwnerCurrent();
        if (outcome.state === 'failed') {
          await rollbackUnsentSession(sessionId, ports);
          throwIpcError('PRECONDITION_FAILED', `[WORKTREE_UNAVAILABLE] ${outcome.message || 'Worktree provisioning failed'}`);
        }
        if (outcome.state === 'ready' && outcome.meta?.path) {
          finalWorkDir = outcome.meta.path;
          sessionRecord = {
            ...sessionRecord,
            workingDir: finalWorkDir,
            worktreePath: finalWorkDir,
            projectDir: finalProjectDir,
          };
        } else {
          worktreeProvisioning = true;
        }
      }
    }

    let createdInThisCall = false;
    let modelGroupPrebound = false;
    if (!sessionRecord) {
      if (
        request.modelRoute
        && resolvedModelRoute?.outcome === 'routed'
        && ports.bindModelGroupSession
      ) {
        try {
          const bound = await ports.bindModelGroupSession(sessionId, request.modelRoute, resolvedModelRoute);
          modelGroupPrebound = bound !== false;
        } catch {
          modelGroupPrebound = false;
        }
        ports.assertOwnerCurrent();
      }
      try {
        if (canDeferRuntime) {
          const prepared = await ports.prepareDeferredSession!(
            buildCreateSessionPayload(request, {
              workingDir: finalWorkDir,
              projectDir: finalProjectDir,
              deferRuntimeStart: true,
              ...(routedModelGroup ? { modelGroup: routedModelGroup } : {}),
            }),
          );
          ports.assertOwnerCurrent();
          if (prepared) {
            sessionRecord = prepared.session;
            finalWorkDir = prepared.workDir;
            createdInThisCall = true;
          }
        }
        if (!sessionRecord) {
          const created = await ports.createSession(
            buildCreateSessionPayload(request, {
              workingDir: finalWorkDir,
              projectDir: finalProjectDir,
              deferRuntimeStart: request.workspaceKind === 'dialogue',
              ...(routedModelGroup ? { modelGroup: routedModelGroup } : {}),
            }),
          );
          ports.assertOwnerCurrent();
          finalWorkDir = created.workDir ?? finalWorkDir;
          sessionRecord =
            created.session ?? (await ports.getExistingSession(sessionId)) ?? undefined;
          createdInThisCall = created.created !== false;
        }
      } catch (error) {
        if (modelGroupPrebound) {
          let ownerStillCurrent = true;
          try {
            ports.assertOwnerCurrent();
          } catch {
            ownerStillCurrent = false;
          }
          if (ownerStillCurrent) {
            const surviving = await ports.getExistingSession(sessionId).catch(() => ({ id: sessionId }));
            if (!surviving) {
              await rollbackPreboundModelGroupSession(sessionId, ports);
            }
          }
        }
        throw error;
      }
    }

    let modelGroupBound = modelGroupPrebound;
    let modelRouteApplied = false;
    if (request.modelRoute && resolvedModelRoute && ports.applyModelGroupBinding) {
      try {
        const applyResult = await ports.applyModelGroupBinding(
          sessionId,
          request.modelRoute,
          resolvedModelRoute,
          modelGroupPrebound ? { skipBind: true } : undefined,
        );
        if (!modelGroupPrebound) {
          if (applyResult && typeof applyResult.bound === 'boolean') {
            if (applyResult.bound) modelGroupBound = true;
          } else if (resolvedModelRoute.outcome === 'routed') {
            modelGroupBound = true;
          }
        }
        modelRouteApplied = true;
      } catch (error) {
        const code = modelGroupSettlementFailureCode(error);
        if (code) log.warn('session create model group settlement failed %j', { apply: code });
        modelRouteApplied = false;
      }
      ports.assertOwnerCurrent();
    }

    let orcaApplied = false;
    let orcaError: string | undefined;
    if (request.orcaEnable && ports.enableOrca) {
      try {
        await ports.enableOrca(sessionId, request.orcaEnable);
        orcaApplied = true;
      } catch (error) {
        orcaError = error instanceof Error ? error.message : String(error);
      }
      ports.assertOwnerCurrent();
    }

    const enqueuedItem = patchFirstMessageForSession(
      request.firstMessage,
      request,
      finalWorkDir,
      finalProjectDir,
    );
    let projection: Record<string, unknown>;
    try {
      projection = await ports.enqueueInput(sessionId, enqueuedItem, request.enqueueOpts);
    } catch (error) {
      if (createdInThisCall && !worktreeProvisioning) {
        await rollbackUnsentSession(sessionId, ports, { unbindModelGroup: modelGroupBound });
      }
      throw error;
    }
    ports.assertOwnerCurrent();

    if (routedModelGroup && resolvedModelRoute) {
      void writeAcceptedRouteNote(ports, sessionId, resolvedModelRoute, readClaimedUiLanguage(request.firstMessage) ?? undefined);
    }

    return {
      status: 'accepted',
      sessionId,
      agentKind: request.agentKind,
      workDir: finalWorkDir,
      ...(sessionRecord ? { session: sessionRecord } : {}),
      projection: { ...projection, inputDeliveryVersion: 1, accepted: true },
      ...(worktreeProvisioning ? { worktreeProvisioning: true } : {}),
      ...(worktreeFallbackToBaseDir ? { worktreeFallbackToBaseDir: true } : {}),
      ...(modelRouteApplied ? { modelRouteApplied: true } : {}),
      ...(resolvedModelRoute ? { resolvedModelRoute } : {}),
      ...(orcaApplied ? { orcaApplied: true } : {}),
      ...(orcaError ? { orcaError } : {}),
    };
  });
}

export function createAsyncAutoTitleCommitter(deps: {
  sessionId: string;
  isEligible: () => Promise<boolean>;
  isOwnerCurrent: () => boolean;
  schedule: () => void;
  onError?: (err: unknown) => void;
}): () => void {
  let committed = false;
  return () => {
    if (committed) return;
    committed = true;
    void deps
      .isEligible()
      .catch((err) => {
        deps.onError?.(err);
        return true;
      })
      .then((eligible) => {
        if (!eligible || !deps.isOwnerCurrent()) return;
        deps.schedule();
      });
  };
}

function throwRetryableSessionStateError(error: unknown, detail: string): never {
  if (isIpcError(error) && error.code !== 'INTERNAL') throw error;
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.includes('REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE') ||
    message.includes('HOST_PROFILE_IN_USE_BY_DESKTOP') ||
    message.includes('HOST_OWNER_WRITE_DRAINING') ||
    message.includes('[NOT_FOUND]') ||
    message.includes('[PRECONDITION_FAILED]') ||
    message.includes('[OWNER_CHANGED]')
  ) {
    throw error;
  }
  throwIpcError('INTERNAL', `REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE: ${detail}`);
}

function modelGroupSettlementFailureCode(error: unknown): string | undefined {
  if (error instanceof Error && error.name === 'AbortError') return;
  return isIpcError(error) ? error.code : extractSafeTransportErrorCode(error);
}

async function writeAcceptedRouteNote(
  ports: SessionCreateAndEnqueuePorts,
  sessionId: string,
  resolved: ResolvedModelRouteResult,
  locale?: SupportedLocale,
): Promise<void> {
  try {
    await ports.writeModelGroupRouteNote(sessionId, resolved, locale);
  } catch (error) {
    const code = modelGroupSettlementFailureCode(error);
    if (code) log.warn('session create model group route note failed %j', { code });
  }
}

export function createDispatchBackedSessionCreateAndEnqueuePorts(deps: {
  assertOwnerCurrent(): void;
  modelGroupNoteText: {
    t(key: string, locale?: SupportedLocale): string;
    locale(): SupportedLocale;
    locationName(agentDeviceId: string, locale?: SupportedLocale): string;
  };
  getExistingSession(sessionId: string): Promise<SessionCreateAndEnqueueExistingRow | null>;
  dispatchLocal(channel: string, args: unknown[]): Promise<unknown>;
  prepareDeferredSession?(opts: Record<string, unknown>): Promise<PreparedDeferredSessionResult | null>;
  getWorktreeBranchPref?(baseRepo: string): Promise<WorktreeBranchPrefResult | null>;
  beginWorktreeProvisioning?: SessionCreateAndEnqueuePorts['beginWorktreeProvisioning'];
  getWorktreeProvisioning: () => WorktreeProvisioningServiceAdapter | null;
  hasAcceptedInput: NonNullable<SessionCreateAndEnqueuePorts['hasAcceptedInput']>;
  hasLiveSessionInput?: SessionCreateAndEnqueuePorts['hasLiveSessionInput'];
  createSession?: SessionCreateAndEnqueuePorts['createSession'];
  deleteUnsentSession?(sessionId: string): Promise<boolean | void>;
}): SessionCreateAndEnqueuePorts {
  const initialProvisioning = deps.getWorktreeProvisioning();
  const beginWorktreeProvisioning: SessionCreateAndEnqueuePorts['beginWorktreeProvisioning'] =
    deps.beginWorktreeProvisioning ??
    (initialProvisioning?.beginProvisioning
      ? (input) => {
          deps.assertOwnerCurrent();
          const holder = deps.getWorktreeProvisioning();
          if (!holder?.beginProvisioning) {
            return Promise.resolve({
              state: 'failed' as const,
              message: 'Worktree provisioning unavailable',
            });
          }
          return holder.beginProvisioning(input);
        }
      : undefined);

  return {
    assertOwnerCurrent: deps.assertOwnerCurrent,
    async getExistingSession(sessionId) {
      try {
        return await deps.getExistingSession(sessionId);
      } catch (error) {
        deps.assertOwnerCurrent();
        throwRetryableSessionStateError(error, 'session state unavailable');
      }
    },
    prepareDeferredSession: deps.prepareDeferredSession,
    getWorktreeBranchPref: deps.getWorktreeBranchPref,
    beginWorktreeProvisioning,
    getWorktreeProvisioningStatus(sessionId) {
      const holder = deps.getWorktreeProvisioning();
      if (!holder) return null;
      const snapshot = holder.getSnapshot(sessionId);
      if (!snapshot) return null;
      holder.enforceLockIfBlocked(sessionId);
      return snapshot.status;
    },
    async retryWorktreeProvisioning(sessionId) {
      const holder = deps.getWorktreeProvisioning();
      if (!holder) {
        return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'Worktree provisioning unavailable' };
      }
      await holder.reconcileForCurrentOwner(deps.assertOwnerCurrent);
      deps.assertOwnerCurrent();
      const snapshot = holder.getSnapshot(sessionId);
      if (!snapshot) return { ok: true };
      if (snapshot.status === 'provisioning') {
        holder.enforceLockIfBlocked(sessionId);
        return { ok: true, snapshot: snapshot as unknown as Record<string, unknown> };
      }
      const result = await holder.retryProvisioning(sessionId, deps.assertOwnerCurrent, {
        waitForCompletion: false,
      });
      if (!result.ok) {
        return {
          ok: false,
          errorCode: result.errorCode,
          message: result.message || 'Worktree provisioning failed',
        };
      }
      return result.snapshot && typeof result.snapshot === 'object'
        ? { ok: true, snapshot: result.snapshot as Record<string, unknown> }
        : { ok: true };
    },
    async hasAcceptedInput(sessionId, clientId) {
      try {
        return await deps.hasAcceptedInput(sessionId, clientId);
      } catch (error) {
        deps.assertOwnerCurrent();
        throwRetryableSessionStateError(error, 'input queue state unavailable');
      }
    },
    hasLiveSessionInput: deps.hasLiveSessionInput,
    deleteUnsentSession: deps.deleteUnsentSession,
    async resolveModelGroup(route, draft) {
      const resolved = await deps
        .dispatchLocal('model-groups:resolve', [
          {
            selection: { type: 'route', id: route.routeId },
            context: {
              hasImages: route.hasImages === true,
              ...(route.taskEffort
                ? { effort: route.taskEffort, taskEffort: true }
                : route.isSourceRoute && draft.effort
                  ? { effort: draft.effort }
                  : {}),
              ...(route.isSourceRoute && draft.fastMode ? { fastMode: draft.fastMode } : {}),
            },
            ...(draft.remoteHostId ? { sshHostId: draft.remoteHostId } : {}),
          },
        ])
        .catch((error) => {
          if (!asNonEmptyString(draft.model)) {
            throw error;
          }
          return null;
        });
      const record = asRecord(resolved);
      if (!record) return null;
      const routeObj = asRecord(record.route);
      return {
        ...record,
        outcome: asNonEmptyString(record.outcome),
        agentKind: asNonEmptyString(routeObj?.agentKind) ?? asNonEmptyString(record.agentKind),
        providerId:
          routeObj && 'providerId' in routeObj
            ? (routeObj.providerId as string | null)
            : (record.providerId as string | null | undefined),
        model: asNonEmptyString(routeObj?.model) ?? asNonEmptyString(record.model),
        effort:
          routeObj && 'effort' in routeObj
            ? (routeObj.effort as string | null)
            : (record.effort as string | null | undefined),
        fastMode:
          routeObj && 'fastMode' in routeObj
            ? (routeObj.fastMode as boolean | 'ultrafast' | null)
            : (record.fastMode as boolean | 'ultrafast' | null | undefined),
        agentDeviceId:
          routeObj && 'agentDeviceId' in routeObj
            ? (routeObj.agentDeviceId as string | null)
            : (record.agentDeviceId as string | null | undefined),
      };
    },
    async bindModelGroupSession(sessionId, route, resolved) {
      const routeObj = asRecord(resolved.route);
      if (resolved.outcome !== 'routed' || !routeObj) return false;
      await deps.dispatchLocal('model-groups:bind-session', [
        {
          sessionId,
          selection: { type: 'route', id: route.routeId },
          route: {
            agentKind: routeObj.agentKind,
            providerId: routeObj.providerId,
            model: routeObj.model,
            ...(asNonEmptyString(routeObj.agentDeviceId)
              ? { agentDeviceId: routeObj.agentDeviceId }
              : {}),
            ...(!asNonEmptyString(routeObj.agentDeviceId) && asNonEmptyString(routeObj.accountId)
              ? { accountId: routeObj.accountId }
              : {}),
          },
          ...(route.taskEffort
            ? { taskEffort: true, taskEffortLevel: route.taskEffort }
            : {}),
        },
      ]);
      return true;
    },
    async unbindModelGroupSession(sessionId) {
      await deps.dispatchLocal('model-groups:unbind-session', [{ sessionId }]);
    },
    async applyModelGroupBinding(sessionId, route, resolved, options) {
      const decisionId = asNonEmptyString(resolved.decisionId);
      const tasks: Promise<unknown>[] = [];
      let commitFailure: string | undefined;
      let bindFailure: string | undefined;
      let bound = false;
      if (decisionId) {
        tasks.push(deps.dispatchLocal('model-groups:commit', [decisionId]).catch((error: unknown) => {
          commitFailure = modelGroupSettlementFailureCode(error);
        }));
      }
      const routeObj = asRecord(resolved.route);
      if (!options?.skipBind && resolved.outcome === 'routed' && routeObj) {
        tasks.push(
          deps
            .dispatchLocal('model-groups:bind-session', [
              {
                sessionId,
                selection: { type: 'route', id: route.routeId },
                route: {
                  agentKind: routeObj.agentKind,
                  providerId: routeObj.providerId,
                  model: routeObj.model,
                  ...(asNonEmptyString(routeObj.agentDeviceId)
                    ? { agentDeviceId: routeObj.agentDeviceId }
                    : {}),
                  ...(!asNonEmptyString(routeObj.agentDeviceId) && asNonEmptyString(routeObj.accountId)
                    ? { accountId: routeObj.accountId }
                    : {}),
                },
                ...(route.taskEffort
                  ? { taskEffort: true, taskEffortLevel: route.taskEffort }
                  : {}),
              },
            ])
            .then(() => {
              bound = true;
            })
            .catch((error: unknown) => {
              bindFailure = modelGroupSettlementFailureCode(error);
            }),
        );
      }
      await Promise.all(tasks);
      if (commitFailure || bindFailure) {
        log.warn('session create model group settlement failed %j', {
          ...(commitFailure ? { commit: commitFailure } : {}),
          ...(bindFailure ? { bind: bindFailure } : {}),
        });
      }
      return { bound };
    },
    async writeModelGroupRouteNote(sessionId, resolved, requestedLocale) {
      if (
        resolved.outcome !== 'routed' || !asRecord(resolved.route) ||
        !asNonEmptyString(resolved.groupName) || !asNonEmptyString(resolved.modelName) ||
        !asNonEmptyString(resolved.sourceName) || !asNonEmptyString(resolved.why)
      ) return;
      const { t, locale, locationName } = deps.modelGroupNoteText;
      const noteLocale = requestedLocale ?? locale();
      const result = modelGroupResolveResultFromRemote(resolved as ModelGroupResolveResult);
      let harnessName: string | undefined;
      if (result.outcome === 'routed' && result.route.agentKind === 'acp' && !result.route.agentDeviceId
        && pluginEngineHostProviderIdFromProviderId(result.route.providerId)) {
        const key = pluginEngineKeyFromProviderId(result.route.providerId);
        const engines = await deps.dispatchLocal(PLUGIN_ENGINES_INVOKE.LIST, []).catch((error: unknown) => {
          const code = modelGroupSettlementFailureCode(error);
          if (code) log.warn('session create model group harness lookup failed %j', { code });
          return null;
        });
        deps.assertOwnerCurrent();
        if (key && Array.isArray(engines)) {
          harnessName = asNonEmptyString(asRecord(engines.find(engine => asRecord(engine)?.key === key))?.name);
        }
      }
      const note = buildModelGroupRouteNote(
        result,
        '',
        (key, values) => t(key, noteLocale).replace(/\{\{(\w+)\}\}/g, (match, name: string) => String(values?.[name] ?? match)),
        noteLocale,
        id => locationName(id, noteLocale),
        () => harnessName,
      );
      if (note) await deps.dispatchLocal(MODEL_GROUPS_IPC.ROUTE_NOTE, [{ sessionId, note }]);
    },
    async checkProviderAuth(agentKind) {
      if (agentKind === 'acp') return { authenticated: true };
      const raw = await deps.dispatchLocal('maker:provider:list', []).catch(() => null);
      const providers = Array.isArray(asRecord(raw)?.providers)
        ? (asRecord(raw)!.providers as ProviderView[])
        : null;
      if (!providers || providers.length === 0) return { authenticated: true };
      const connected = connectedProvidersForAgent(providers, agentKind);
      return {
        authenticated: connected.length > 0,
        providers,
        ...(connected.length === 0 ? { message: `No authenticated provider for ${agentKind}` } : {}),
      };
    },
    async detectWorktreeCwd(workingDir) {
      const raw = await deps.dispatchLocal('worktree:detect-cwd', [{ cwd: workingDir }]);
      const detected = asRecord(raw) as WorktreeDetectResult | null;
      if (detected?.isGitRepo !== false) return detected;
      const local = await detectCwd(workingDir, { repairSafeDirectory: false }).catch(() => null);
      return local?.dubiousOwnership ? { ...detected, reason: 'dubious-ownership' } : detected;
    },
    async createSession(opts) {
      if (deps.createSession) return deps.createSession(opts);
      const raw = await deps.dispatchLocal('maker:create-session', [opts]);
      const rec = asRecord(raw);
      return {
        sessionId: asNonEmptyString(rec?.sessionId) ?? String(opts.id ?? ''),
        agentKind: asNonEmptyString(rec?.agentKind),
        workDir: asNonEmptyString(rec?.workDir),
        session: asRecord(rec?.session),
        ...(typeof rec?.created === 'boolean' ? { created: rec.created } : {}),
      };
    },
    async enableOrca(sessionId, options) {
      await deps.dispatchLocal('maker:session:enable-orca', [sessionId, options]);
    },
    async enqueueInput(sessionId, item, opts) {
      const raw = await deps.dispatchLocal('maker:input:enqueue', [sessionId, item, opts]);
      return asRecord(raw) ?? {};
    },
  };
}
