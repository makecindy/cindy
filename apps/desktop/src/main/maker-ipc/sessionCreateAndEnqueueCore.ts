import { onDemandWorktreeRequest } from '@cindy/maker-shared/worktree-paths';
import type {
  CreateSessionAndEnqueueModelRoute,
  CreateSessionAndEnqueueRequest,
  CreateSessionAndEnqueueResult,
  CreateSessionAndEnqueueWorktree,
} from '@cindy/maker-shared/device-link-contract';
import { connectedProvidersForAgent, type ProviderView } from '@cindy/model-providers/registry';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface SessionCreateAndEnqueueExistingRow {
  id: string;
  status?: string | null;
  agentKind?: string | null;
  workingDir?: string | null;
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
  applyModelGroupBinding?(
    sessionId: string,
    route: CreateSessionAndEnqueueModelRoute,
    resolved: ResolvedModelRouteResult,
  ): Promise<void>;
  checkProviderAuth?(
    agentKind: CreateSessionAndEnqueueRequest['agentKind'],
    draft: CreateSessionAndEnqueueRequest,
  ): Promise<{ authenticated: boolean; message?: string }>;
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
  }): Promise<WorktreeProvisionOutcome>;
  deleteUnsentSession?(sessionId: string): Promise<void>;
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
  const model = asNonEmptyString(body.model);
  if (!model) throwIpcError('INVALID_PARAMS', 'Model is required');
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

function applyResolvedRouteToRequest(
  request: CreateSessionAndEnqueueRequest,
  resolved: ResolvedModelRouteResult,
): CreateSessionAndEnqueueRequest {
  if (resolved.outcome !== 'routed') return request;
  const nextAgentKind = normalizeEngineKind(resolved.agentKind, request.agentKind);
  const nextModel = asNonEmptyString(resolved.model) ?? request.model;
  const nextProviderId =
    resolved.providerId === null
      ? undefined
      : asNonEmptyString(resolved.providerId) ?? request.providerId;
  const nextEffort =
    resolved.effort === null ? undefined : asNonEmptyString(resolved.effort) ?? request.effort;
  const nextFastMode =
    resolved.fastMode === null
      ? undefined
      : resolved.fastMode !== undefined
        ? resolved.fastMode
        : request.fastMode;
  const nextAgentDeviceId =
    resolved.agentDeviceId === null
      ? undefined
      : asNonEmptyString(resolved.agentDeviceId) ?? request.agentDeviceId;

  const firstMessage = { ...request.firstMessage };
  const existingCreateOpts = asRecord(firstMessage.createOpts) ?? {};
  firstMessage.model = nextModel;
  if (nextEffort !== undefined) firstMessage.effort = nextEffort;
  firstMessage.createOpts = {
    ...existingCreateOpts,
    agentKind: enqueueCreateOptsAgentKind(nextAgentKind, existingCreateOpts),
    model: nextModel,
    ...(nextProviderId !== undefined ? { providerId: nextProviderId } : {}),
    ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
    ...(nextFastMode !== undefined ? { fastMode: nextFastMode } : {}),
    ...(nextAgentDeviceId !== undefined ? { agentDeviceId: nextAgentDeviceId } : {}),
  };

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

function buildCreateSessionPayload(
  request: CreateSessionAndEnqueueRequest,
  overrides: {
    workingDir?: string;
    projectDir?: string;
    deferRuntimeStart?: boolean;
  } = {},
): Record<string, unknown> {
  const workingDir = overrides.workingDir ?? request.workingDir;
  const projectDir = overrides.projectDir ?? request.projectDir;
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
      const existingWorkDir = asNonEmptyString(existing.workingDir) ?? initialRequest.workingDir;
      const existingProjectDir = asNonEmptyString(existing.projectDir) ?? initialRequest.projectDir;
      const enqueuedItem = patchFirstMessageForSession(
        initialRequest.firstMessage,
        initialRequest,
        existingWorkDir,
        existingProjectDir,
      );
      const projection = await ports.enqueueInput(
        sessionId,
        enqueuedItem,
        initialRequest.enqueueOpts,
      );
      ports.assertOwnerCurrent();
      return {
        status: 'accepted',
        sessionId,
        agentKind: asNonEmptyString(existing.agentKind) ?? initialRequest.agentKind,
        workDir: existingWorkDir,
        session: existing,
        projection: { ...projection, inputDeliveryVersion: 1, accepted: true },
      };
    }

    let request = initialRequest;
    let resolvedModelRoute: ResolvedModelRouteResult | null = null;
    if (request.modelRoute && ports.resolveModelGroup) {
      resolvedModelRoute = await ports.resolveModelGroup(request.modelRoute, request);
      ports.assertOwnerCurrent();
      if (resolvedModelRoute) {
        request = applyResolvedRouteToRequest(request, resolvedModelRoute);
      }
    }

    if (!request.agentDeviceId && request.agentKind !== 'acp' && ports.checkProviderAuth) {
      const verdict = await ports.checkProviderAuth(request.agentKind, request);
      ports.assertOwnerCurrent();
      if (!verdict.authenticated) {
        throwIpcError('PRECONDITION_FAILED', `[AUTH_REQUIRED] ${verdict.message || 'Authentication required'}`);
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
      let detected: WorktreeDetectResult | null;
      try {
        detected = await ports.detectWorktreeCwd(request.worktree.workingDir);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throwIpcError(
          'PRECONDITION_FAILED',
          `[WORKTREE_UNAVAILABLE] ${message || 'Worktree directory probe failed'}`,
        );
      }
      ports.assertOwnerCurrent();
      if (!detected || typeof detected.isGitRepo !== 'boolean') {
        throwIpcError('PRECONDITION_FAILED', '[WORKTREE_UNAVAILABLE] Worktree directory probe failed');
      }
      if ((request.worktree.baseRepo || request.worktree.onDemand) && (
        !detected.isGitRepo || detected.isInsideWorktree === true || detected.gitInstalled === false
      )) {
        throwIpcError('PRECONDITION_FAILED', '[WORKTREE_UNAVAILABLE] Selected repository is no longer available');
      }
      if (!detected.isGitRepo) {
        worktreeFallbackToBaseDir = true;
        finalWorkDir = request.worktree.workingDir;
        finalProjectDir = undefined;
      } else {
        const baseRepo =
          asNonEmptyString(request.worktree.baseRepo) ??
          asNonEmptyString(detected.repoRoot) ??
          asNonEmptyString(detected.baseRepo);
        if (!baseRepo) {
          throwIpcError('PRECONDITION_FAILED', '[WORKTREE_UNAVAILABLE] Repository root unavailable');
        }
        const branchPref =
          !asNonEmptyString(request.worktree.sourceBranch) && ports.getWorktreeBranchPref
            ? await ports.getWorktreeBranchPref(baseRepo).catch(() => null)
            : null;
        ports.assertOwnerCurrent();
        const sourceBranch = pickSourceBranch(request.worktree, branchPref, detected);
        finalWorkDir = request.worktree.workingDir;
        finalProjectDir = request.worktree.workingDir;
        const prepared = await ports.prepareDeferredSession!(
          buildCreateSessionPayload(request, {
            workingDir: finalWorkDir,
            projectDir: finalProjectDir,
            deferRuntimeStart: true,
          }),
        );
        ports.assertOwnerCurrent();
        if (!prepared) {
          throwIpcError('INTERNAL', 'Failed to prepare session for worktree provisioning');
        }
        sessionRecord = prepared.session;
        finalWorkDir = prepared.workDir;
        const outcome = await ports.beginWorktreeProvisioning({
          sessionId,
          baseRepo,
          workingDir: request.worktree.workingDir,
          ...(sourceBranch ? { sourceRef: sourceBranch } : {}),
          ...(request.worktree.sparseProfile ? { sparseProfile: request.worktree.sparseProfile } : {}),
          ...onDemandWorktreeRequest(request.worktree.onDemand === true && !request.orcaEnable, request.agentKind, request.agentDeviceId),
          fastWaitMs: 0,
        });
        ports.assertOwnerCurrent();
        if (outcome.state === 'failed') {
          await ports.deleteUnsentSession?.(sessionId).catch(() => undefined);
          throwIpcError('PRECONDITION_FAILED', `[WORKTREE_UNAVAILABLE] ${outcome.message || 'Worktree provisioning failed'}`);
        }
        if (outcome.state === 'ready' && outcome.meta?.path) {
          finalWorkDir = outcome.meta.path;
          sessionRecord = {
            ...sessionRecord,
            workingDir: finalWorkDir,
            projectDir: finalProjectDir,
          };
        } else {
          worktreeProvisioning = true;
        }
      }
    }

    let createdInThisCall = false;
    if (!sessionRecord) {
      if (canDeferRuntime) {
        const prepared = await ports.prepareDeferredSession!(
          buildCreateSessionPayload(request, {
            workingDir: finalWorkDir,
            projectDir: finalProjectDir,
            deferRuntimeStart: true,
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
          }),
        );
        ports.assertOwnerCurrent();
        finalWorkDir = created.workDir ?? finalWorkDir;
        sessionRecord =
          created.session ?? (await ports.getExistingSession(sessionId)) ?? undefined;
        createdInThisCall = true;
      }
    }

    let modelRouteApplied = false;
    if (request.modelRoute && resolvedModelRoute && ports.applyModelGroupBinding) {
      try {
        await ports.applyModelGroupBinding(sessionId, request.modelRoute, resolvedModelRoute);
        modelRouteApplied = true;
      } catch {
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
        await ports.deleteUnsentSession?.(sessionId).catch(() => undefined);
      }
      throw error;
    }
    ports.assertOwnerCurrent();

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

export function createDispatchBackedSessionCreateAndEnqueuePorts(deps: {
  assertOwnerCurrent(): void;
  getExistingSession(sessionId: string): Promise<SessionCreateAndEnqueueExistingRow | null>;
  dispatchLocal(channel: string, args: unknown[]): Promise<unknown>;
  prepareDeferredSession?(opts: Record<string, unknown>): Promise<PreparedDeferredSessionResult | null>;
  getWorktreeBranchPref?(baseRepo: string): Promise<WorktreeBranchPrefResult | null>;
  beginWorktreeProvisioning?: SessionCreateAndEnqueuePorts['beginWorktreeProvisioning'];
  deleteUnsentSession?(sessionId: string): Promise<void>;
}): SessionCreateAndEnqueuePorts {
  return {
    assertOwnerCurrent: deps.assertOwnerCurrent,
    getExistingSession: deps.getExistingSession,
    prepareDeferredSession: deps.prepareDeferredSession,
    getWorktreeBranchPref: deps.getWorktreeBranchPref,
    beginWorktreeProvisioning: deps.beginWorktreeProvisioning,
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
        .catch(() => null);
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
    async applyModelGroupBinding(sessionId, route, resolved) {
      const decisionId = asNonEmptyString(resolved.decisionId);
      const tasks: Promise<unknown>[] = [];
      if (decisionId) {
        tasks.push(deps.dispatchLocal('model-groups:commit', [decisionId]).catch(() => undefined));
      }
      const routeObj = asRecord(resolved.route);
      if (resolved.outcome === 'routed' && routeObj) {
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
            .catch(() => undefined),
        );
      }
      await Promise.all(tasks);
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
        ...(connected.length === 0 ? { message: `No authenticated provider for ${agentKind}` } : {}),
      };
    },
    async detectWorktreeCwd(workingDir) {
      const raw = await deps.dispatchLocal('worktree:detect-cwd', [{ cwd: workingDir }]);
      return asRecord(raw) as WorktreeDetectResult | null;
    },
    async createSession(opts) {
      const raw = await deps.dispatchLocal('maker:create-session', [opts]);
      const rec = asRecord(raw);
      return {
        sessionId: asNonEmptyString(rec?.sessionId) ?? String(opts.id ?? ''),
        agentKind: asNonEmptyString(rec?.agentKind),
        workDir: asNonEmptyString(rec?.workDir),
        session: asRecord(rec?.session),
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
