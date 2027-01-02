import type { AgentKind } from '@cindy/maker-core';
import { isSharedTaskPeer, parseProviderSharePeer } from '@cindy/device-link';
import type { CompanionModelRoute } from '@cindy/maker-shared/model-route';
import type { openSession, OpenedSessionRow } from '../localDb/sessionOpening.js';
import type { TaskActionDeliveryGuard } from './taskActionAuthorization.js';
import type { RemoteSessionCreation, RemoteSessionCreated } from '../../shared/remoteSessionCreation.js';
import { resolveSessionExecutionSelection, type SessionExecutionSelection } from './sessionExecutionSelection.js';
import { resolveSendToSessionPluginEngineConfig } from './sendToSessionExecutionConfig.js';
import {
  isPluginEngineKind,
  pluginEngineKeyFromProviderId,
  resolveInheritedPluginEngineSelection,
  type PluginEngineCatalogCandidate,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import type { SessionCreatedBy } from '../../shared/sessionOrigin.js';
import type { HandoffWorkingDirValidation } from './handoffWorkingDir.js';
import { runCancellableHandoffWorktree } from './handoffWorktree.js';
import { checkWorktreeSparseProfileArg } from '@cindy/maker-shared/worktree-paths';
import { checkWorktreeBaseRefArg } from '../worktree/sourceRef.js';
import type { ModelGroupSessionStart, ModelGroupStartPrepared } from '../model-groups/sessionStart.js';

type Failure = { ok: false; errorCode: string; message: string };
type Execution = Pick<RemoteSessionCreated, 'agentKind' | 'model' | 'fastMode'>
  & {
    providerId?: string | null;
    effort?: RemoteSessionCreated['effort'];
    agentDeviceId?: string | null;
    permissionMode?: RemoteSessionCreation['permissionMode'];
  };

export function resolveInheritedRemoteAcpCreation(params: {
  source: {
    agentKind?: string | null;
    providerId?: string | null;
    model?: string | null;
    effort?: string | null;
  };
  overrides?: {
    agentKind?: unknown;
    model?: unknown;
    providerId?: unknown;
    modelGroup?: unknown;
    agentDeviceId?: unknown;
    effort?: RemoteSessionCreation['effort'];
    fast?: RemoteSessionCreation['fast'];
  };
  pluginEngines: readonly PluginEngineCatalogCandidate[];
}): Pick<RemoteSessionCreation, 'agentKind' | 'providerId' | 'model' | 'effort'> | undefined {
  const { source, overrides, pluginEngines } = params;
  if (
    overrides?.agentKind !== undefined
    || overrides?.model !== undefined
    || overrides?.providerId !== undefined
    || overrides?.modelGroup !== undefined
    || overrides?.agentDeviceId !== undefined
  ) {
    return undefined;
  }
  if (!isPluginEngineKind(source.agentKind) || !pluginEngineKeyFromProviderId(source.providerId)) {
    return undefined;
  }
  const resolved = resolveInheritedPluginEngineSelection({
    callerProviderId: source.providerId,
    callerModel: source.model,
    callerEffort: source.effort,
    requestedEffort: overrides?.effort,
    requestedFast: overrides?.fast,
    requireSupportedEffort: true,
    requireSupportedFast: true,
    candidates: pluginEngines,
    allowFallbackKey: true,
  });
  if (!resolved || resolved.providerId.length > 256 || resolved.model.length > 512) return undefined;
  return {
    agentKind: 'acp',
    providerId: resolved.providerId,
    model: resolved.model,
    ...(resolved.effort ? { effort: resolved.effort } : {}),
  };
}

export async function probeInheritedRemoteAcpCreation(params: {
  source: {
    agentKind?: string | null;
    providerId?: string | null;
    model?: string | null;
    effort?: string | null;
  } | undefined;
  overrides?: {
    agentKind?: unknown;
    model?: unknown;
    providerId?: unknown;
    modelGroup?: unknown;
    agentDeviceId?: unknown;
    effort?: RemoteSessionCreation['effort'];
    fast?: RemoteSessionCreation['fast'];
  };
  readRemotePluginEngines: (options: { snapshotOnly: boolean }) => Promise<{
    ok: boolean;
    errorCode?: string;
    pluginEngineCatalogUnavailable?: boolean;
    pluginEngines?: readonly PluginEngineCatalogCandidate[];
  }>;
}): Promise<Pick<RemoteSessionCreation, 'agentKind' | 'providerId' | 'model' | 'effort'> | undefined> {
  const { source, overrides, readRemotePluginEngines } = params;
  if (
    !source
    || !isPluginEngineKind(source.agentKind)
    || !pluginEngineKeyFromProviderId(source.providerId)
    || overrides?.agentKind !== undefined
    || overrides?.model !== undefined
    || overrides?.providerId !== undefined
    || overrides?.modelGroup !== undefined
    || overrides?.agentDeviceId !== undefined
  ) {
    return undefined;
  }
  let catalog = await readRemotePluginEngines({ snapshotOnly: true });
  if (!catalog.ok && catalog.errorCode === 'UNSUPPORTED_CAPABILITY') {
    catalog = await readRemotePluginEngines({ snapshotOnly: false });
  }
  if (!catalog.ok || catalog.pluginEngineCatalogUnavailable || !catalog.pluginEngines?.length) {
    return undefined;
  }
  return resolveInheritedRemoteAcpCreation({
    source,
    overrides,
    pluginEngines: catalog.pluginEngines,
  });
}

export function createRemoteSessionExecutionResolver(deps: {
  isSelfDeviceId(id: string): boolean;
  resolveLocal(input: RemoteSessionCreation): Promise<Execution>;
  readDefault(): SessionExecutionSelection | undefined;
  readAppDefault(): CompanionModelRoute | undefined;
  readRemoteRouting(deviceId: string, agent: AgentKind, options?: { live: true }): Promise<Parameters<typeof resolveSessionExecutionSelection>[0]['providerRouting']>;
  readLocalPluginEngines?: (providerId?: string | null, model?: string | null) => readonly PluginEngineView[] | Promise<readonly PluginEngineView[]>;
  readRemotePluginEngines?: (deviceId: string) => Promise<readonly PluginEngineView[]>;
  readLocalPluginEngineSettings?: (provider: { key: string }) => { disabledModels?: readonly string[] };
}) {
  return async (input: RemoteSessionCreation): Promise<Execution> => {
    const appDefault = input.agentKind === undefined && input.model === undefined && input.providerId === undefined
      && input.agentDeviceId === undefined && input.modelGroup === undefined ? deps.readAppDefault() : undefined;
    const remoteDefault = appDefault?.agentDeviceId && !appDefault.modelGroup && !deps.isSelfDeviceId(appDefault.agentDeviceId)
      ? appDefault : undefined;
    const requestedDeviceId = remoteDefault?.agentDeviceId ?? input.agentDeviceId;
    const deviceId = requestedDeviceId && !deps.isSelfDeviceId(requestedDeviceId) ? requestedDeviceId : null;
    const requestedAgent = remoteDefault
      ? (remoteDefault.harness === 'claude' ? 'claude-code' : remoteDefault.harness)
      : input.agentKind;
    const model = remoteDefault?.model ?? input.model;
    const fastMode = input.fast ?? remoteDefault?.fastMode;
    if (requestedAgent === 'acp') {
      if (deviceId && (isSharedTaskPeer(deviceId) || Boolean(parseProviderSharePeer(deviceId)))) {
        throw Object.assign(new Error('无效的插件引擎运行位置。'), { code: 'INVALID_ARGS' });
      }
      let engines: readonly PluginEngineView[];
      if (!deviceId) {
        if (!deps.readLocalPluginEngines) {
          throw Object.assign(new Error('Plugin engines are not supported on this computer'), { code: 'UNSUPPORTED_CAPABILITY' });
        }
        engines = await deps.readLocalPluginEngines(input.providerId?.trim(), input.model);
      } else {
        if (!deps.readRemotePluginEngines) {
          throw Object.assign(new Error(`Cannot read plugin engines of provider_device_id "${deviceId}"`), { code: 'PROVIDER_ROUTE_UNAVAILABLE' });
        }
        try {
          engines = await deps.readRemotePluginEngines(deviceId);
        } catch (error) {
          throw Object.assign(
            new Error(`Cannot read plugin engines of provider_device_id "${deviceId}": ${error instanceof Error ? error.message : String(error)}`),
            { code: 'PROVIDER_ROUTE_UNAVAILABLE' },
          );
        }
      }
      const resolved = resolveSendToSessionPluginEngineConfig({
        source: {
          agentKind: 'acp',
          providerId: remoteDefault?.providerId,
          model: remoteDefault?.model ?? '',
          effort: remoteDefault?.effort,
          fastMode: remoteDefault?.fastMode,
          permissionMode: input.permissionMode,
        },
        overrides: {
          agentKind: 'acp',
          providerId: input.providerId,
          model: input.model,
          effort: input.effort,
          fastMode: input.fast,
        },
        engines,
        agentDeviceId: deviceId,
        locationChanged: Boolean(deviceId),
        ...(!deviceId && deps.readLocalPluginEngineSettings
          ? { localPluginEngineSettingsOf: deps.readLocalPluginEngineSettings }
          : {}),
      });
      if (!resolved.ok) throw Object.assign(new Error(resolved.message), { code: resolved.errorCode });
      return {
        agentKind: 'acp',
        model: resolved.config.model,
        providerId: resolved.config.providerId ?? null,
        effort: resolved.config.effort ?? null,
        fastMode: resolved.config.fastMode,
        agentDeviceId: deviceId,
        ...(resolved.config.permissionMode ? { permissionMode: resolved.config.permissionMode } : {}),
      };
    }
    if (input.providerId !== undefined) {
      throw Object.assign(new Error('provider_id 仅用于插件引擎(agent_kind="acp")的远程新建。'), { code: 'INVALID_ARGS' });
    }
    if (!deviceId) return deps.resolveLocal(input);
    const defaults = remoteDefault ? undefined : deps.readDefault();
    const agentKind = requestedAgent ?? defaults?.agentKind;
    if (!agentKind) throw new Error('Select an agent for the remote provider');
    let routing: Awaited<ReturnType<typeof deps.readRemoteRouting>>;
    try { routing = await deps.readRemoteRouting(deviceId, agentKind, remoteDefault ? { live: true } : undefined); }
    catch (error) {
      throw Object.assign(new Error(`Cannot read providers of provider_device_id "${deviceId}": ${error instanceof Error ? error.message : String(error)}`),
        { code: 'PROVIDER_ROUTE_UNAVAILABLE' });
    }
    const selected = resolveSessionExecutionSelection({
      selection: { agentKind, model, providerId: remoteDefault?.providerId,
        effort: input.effort ?? (remoteDefault?.effort || undefined), fastMode },
      source: defaults ? { ...defaults, providerId: undefined } : undefined,
      availableAgents: [agentKind], availableModels: routing.remoteCodexModels ?? [], providerRouting: routing,
      hasCindyAiApiKey: true, locationChanged: true,
    });
    return { ...selected, providerId: selected.providerId ?? routing.resolveDefaultProviderIdForModel(agentKind, selected.model),
      agentDeviceId: deviceId };
  };
}

export function createRemoteSessionOpener(deps: {
  openSession: typeof openSession;
  openSessionCommit(row: OpenedSessionRow, assertCurrent: () => void): Promise<void>;
  captureOwner(): () => void;
  withSessionLock<T>(id: string, run: () => Promise<T>): Promise<T>;
  sessionExists(id: string): Promise<boolean>;
  resolveProject(input: { projectDir?: string | null; workingDir?: string }): Promise<{ ok: true; projectDir: string | null } | Failure>;
  validateDirectory(path: string): Promise<HandoffWorkingDirValidation>;
  resolveExecution(options: RemoteSessionCreation): Promise<Execution>;
  modelGroupStart?: Pick<ModelGroupSessionStart, 'prepare' | 'attach'>;
  localOnlyModelGroup?: boolean;
  prepareWorktree(id: string, directory: string, baseRef?: string, signal?: AbortSignal, sparseProfile?: string): Promise<
    { ok: true; path: string; baseRef?: string; sparseProfile?: string; staleBaseReason?: string } | Failure>;
  discardWorktree(id: string, path: string, assertOwner: () => void): Promise<unknown>;
  preflightWorktree?: (directory: string, sparseProfile?: string) => Promise<{ ok: true; baseRepo: string } | Failure>;
  beginAsyncWorktree?: (input: {
    sessionId: string;
    baseRepo: string;
    workingDir: string;
    sourceRef?: string;
    sparseProfile?: string;
    signal?: AbortSignal;
  }) => Promise<
    | { state: 'ready'; path: string; baseRef?: string; sparseProfile?: string; staleBaseReason?: string }
    | { state: 'failed'; message: string; cancelled?: true }
    | { state: 'provisioning' }
  >;
  rollbackUnsentSession?: (id: string) => Promise<boolean>;
  broadcastCreated(id: string, options?: { silentPendingArchive?: boolean }): void;
}) {
  return async (
    id: string,
    input: RemoteSessionCreation,
    guard: TaskActionDeliveryGuard,
    options?: { createdBySession?: SessionCreatedBy; silentPendingArchive?: boolean; signal?: AbortSignal;
      onLocalSessionAllocationChanged?: (sessionId: string | null) => void },
  ): Promise<({ ok: true } & RemoteSessionCreated) | Failure> => {
    const signal = options?.signal;
    const cancelledFailure = (): Failure => ({
      ok: false,
      errorCode: 'REQUEST_CANCELLED',
      message: 'Task creation cancelled by caller.',
    });
    if (signal?.aborted) return cancelledFailure();
    const assertOwner = deps.captureOwner();
    const check = async () => { assertOwner(); await guard(); assertOwner(); };
    try { return await deps.withSessionLock(id, async () => {
      await check();
      if (signal?.aborted) return cancelledFailure();
      if (await deps.sessionExists(id)) return { ok: false, errorCode: 'DELIVERY_UNKNOWN',
        message: 'This task ID already exists. Inspect its history and queue; do not create another task.' };
      const checkedBase = checkWorktreeBaseRefArg(input.baseRef, input.useWorktree);
      if (!checkedBase.ok) return { ok: false, errorCode: 'INVALID_ARGS', message: checkedBase.message };
      const baseRef = checkedBase.value;
      const { sparseProfile } = input;
      const profileFailure = checkWorktreeSparseProfileArg(sparseProfile, input.useWorktree);
      if (profileFailure) return profileFailure;
      const project = await deps.resolveProject(input);
      await check();
      if (!project.ok) return project;
      let workingDir = input.workingDir ?? project.projectDir ?? undefined;
      if (workingDir !== undefined) {
        const checked = await deps.validateDirectory(workingDir);
        await check();
        if (!checked.ok) return { ok: false, errorCode: 'INVALID_ARGS', message: checked.message };
        workingDir = checked.dir;
      }
      let preparedModelGroup: ModelGroupStartPrepared | null = null;
      let execution: Execution;
      if (input.modelGroup !== undefined) {
        if (
          input.agentKind !== undefined
          || input.model !== undefined
          || input.providerId !== undefined
          || input.agentDeviceId !== undefined
        ) {
          return {
            ok: false,
            errorCode: 'INVALID_ARGS',
            message: 'model_group cannot be combined with agent_kind, model, provider_id, or provider_device_id.',
          };
        }
        if (!deps.modelGroupStart) {
          return {
            ok: false,
            errorCode: 'UNSUPPORTED_CAPABILITY',
            message: 'Model groups are unavailable on the destination computer.',
          };
        }
        preparedModelGroup = await deps.modelGroupStart.prepare(input.modelGroup, {
          keptModelName: '',
          ...(input.effort !== undefined ? { context: { effort: input.effort, taskEffort: true } } : {}),
          ...(deps.localOnlyModelGroup ? { localOnly: true } : {}),
        });
        await check();
        if (!preparedModelGroup?.route) {
          return {
            ok: false,
            errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
            message: `Model group "${input.modelGroup}" has no available route right now.`,
          };
        }
        const route = preparedModelGroup.route;
        execution = {
          agentKind: route.agentKind === 'cc' ? 'claude-code' : route.agentKind,
          model: route.model,
          providerId: route.providerId,
          effort: (route.effort ?? null) as RemoteSessionCreated['effort'],
          fastMode: input.fast ?? route.fastMode ?? false,
          agentDeviceId: route.agentDeviceId ?? null,
        };
      } else {
        execution = await deps.resolveExecution(input);
        await check();
      }
      let worktreePath: string | null = null;
      let worktreeSparseProfile: string | undefined;
      let worktreeBase: { worktreeBaseRef?: string; worktreeBaseStaleReason?: string } = {};
      let worktreeStatus: 'provisioning' | undefined;
      let persistenceStarted = false;
      const useAsyncWorktree = Boolean(
        input.useWorktree && deps.preflightWorktree && deps.beginAsyncWorktree,
      );
      let asyncBaseRepo: string | undefined;
      try {
        if (signal?.aborted) return cancelledFailure();
        if (input.useWorktree) {
          if (!workingDir) return { ok: false, errorCode: 'INVALID_ARGS', message: 'use_worktree requires a project or working_dir on the destination.' };
          if (useAsyncWorktree) {
            const preflight = await deps.preflightWorktree!(workingDir, sparseProfile);
            await check();
            if (signal?.aborted) return cancelledFailure();
            if (!preflight.ok) return preflight;
            asyncBaseRepo = preflight.baseRepo;
          } else {
            const prepared = await runCancellableHandoffWorktree(
              () => signal || sparseProfile
                ? deps.prepareWorktree(id, workingDir!, baseRef, signal, sparseProfile)
                : deps.prepareWorktree(id, workingDir!, baseRef),
              signal,
              (late) => deps.discardWorktree(id, late.path, assertOwner),
            );
            if (prepared.aborted) return cancelledFailure();
            const tree = prepared.result;
            if (!tree.ok) return baseRef === undefined ? tree
              : { ...tree, message: `Could not create the worktree from base_ref "${baseRef}": ${tree.message}` };
            worktreePath = tree.path;
            worktreeSparseProfile = tree.sparseProfile;
            worktreeBase = {
              ...(tree.baseRef ? { worktreeBaseRef: tree.baseRef } : {}),
              ...(tree.staleBaseReason ? { worktreeBaseStaleReason: tree.staleBaseReason } : {}),
            };
            workingDir = tree.path;
            await check();
            if (signal?.aborted) {
              await deps.discardWorktree(id, worktreePath, assertOwner).catch(() => undefined);
              worktreePath = null;
              return cancelledFailure();
            }
          }
        }
        if (signal?.aborted) {
          if (worktreePath) {
            await deps.discardWorktree(id, worktreePath, assertOwner).catch(() => undefined);
            worktreePath = null;
          }
          return cancelledFailure();
        }
        const { row } = await deps.openSession({ id, assertCurrent: assertOwner,
          ...(useAsyncWorktree ? { deferGitInit: true } : {}),
          body: {
            title: input.title,
            projectDir: project.projectDir,
            workspaceKind: project.projectDir === null ? 'dialogue' : 'project',
            workingDir,
            agentKind: execution.agentKind === 'claude-code' ? 'cc' : execution.agentKind,
            model: execution.model, providerId: execution.providerId,
            agentDeviceId: execution.agentDeviceId ?? null,
            effort: execution.effort ?? '',
            ...(preparedModelGroup && execution.agentKind === 'acp'
              ? { carriedFastMode: execution.fastMode } : { fastMode: execution.fastMode }),
            permissionMode: execution.permissionMode ?? input.permissionMode,
            ...(options?.createdBySession ? { createdBySession: options.createdBySession } : {}),
          },
        }, async (row, assertCurrent) => {
          await check(); assertCurrent();
          if (signal?.aborted) throw Object.assign(new Error('Task creation cancelled by caller.'), { code: 'REQUEST_CANCELLED' });
          persistenceStarted = true;
          await deps.openSessionCommit({ ...row, worktreePath }, assertCurrent);
          options?.onLocalSessionAllocationChanged?.(row.id);
          if (preparedModelGroup) {
            deps.modelGroupStart?.attach(row.id, preparedModelGroup.token);
          }
        });
        assertOwner();
        let finalWorkingDir = row.workingDir ?? '';
        if (useAsyncWorktree && asyncBaseRepo) {
          const rollback = async () => {
            assertOwner();
            if (await deps.rollbackUnsentSession?.(id)) options?.onLocalSessionAllocationChanged?.(null);
          };
          if (signal?.aborted) {
            await rollback().catch(() => undefined);
            return cancelledFailure();
          }
          const outcome = await deps.beginAsyncWorktree!({
            sessionId: id,
            baseRepo: asyncBaseRepo,
            workingDir: workingDir!,
            ...(baseRef ? { sourceRef: baseRef } : {}),
            ...(sparseProfile ? { sparseProfile } : {}),
            ...(signal ? { signal } : {}),
          });
          if (outcome.state === 'failed') {
            await rollback();
            if (outcome.cancelled) return cancelledFailure();
            return {
              ok: false,
              errorCode: 'WORKTREE_UNAVAILABLE',
              message: baseRef
                ? `Could not create the worktree from base_ref "${baseRef}": ${outcome.message}`
                : outcome.message,
            };
          }
          if (outcome.state === 'ready') {
            worktreePath = outcome.path;
            worktreeSparseProfile = outcome.sparseProfile;
            worktreeBase = { worktreeBaseRef: outcome.baseRef, worktreeBaseStaleReason: outcome.staleBaseReason };
            finalWorkingDir = outcome.path;
          } else {
            worktreeStatus = 'provisioning';
            worktreeSparseProfile = sparseProfile;
          }
        }
        assertOwner();
        if (options?.silentPendingArchive) {
          deps.broadcastCreated(id, { silentPendingArchive: true });
        } else {
          deps.broadcastCreated(id);
        }
        return { ok: true, targetSessionId: id, targetTitle: row.title ?? null,
          agentKind: execution.agentKind, model: row.model, providerId: row.providerId ?? null,
          ...(input.modelGroup ? { modelGroup: input.modelGroup } : {}),
          effort: (row.effort || null) as RemoteSessionCreated['effort'], fastMode: row.fastMode ?? false,
          projectDir: project.projectDir, workspaceKind: row.workspaceKind ?? (project.projectDir === null ? 'dialogue' : 'project'),
          workingDir: finalWorkingDir, worktreePath, ...worktreeBase,
          ...(worktreeSparseProfile ? { worktreeSparseProfile } : {}),
          ...(worktreeStatus ? { worktreeStatus } : {}),
          agentDeviceId: row.agentDeviceId ?? null };
      } catch (error) {
        if (worktreePath && !persistenceStarted) await deps.discardWorktree(id, worktreePath, assertOwner).catch(() => undefined);
        if (!persistenceStarted && error && typeof error === 'object' && 'code' in error && error.code === 'REQUEST_CANCELLED') {
          return cancelledFailure();
        }
        if (persistenceStarted) return { ok: false, errorCode: 'DELIVERY_UNKNOWN',
          message: 'Creation may have completed. Inspect this task ID before sending or creating again.' };
        throw error;
      }
    }); } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      return { ok: false, errorCode: code === 'PROVIDER_ROUTE_UNAVAILABLE' || code === 'BUDGET_MODEL_REQUIRES_API_MODE' || code === 'MODEL_CATALOG_UNCONFIRMED' || code === 'UNSUPPORTED_CAPABILITY' ? code : 'INVALID_ARGS',
        message: error instanceof Error ? error.message : 'Task creation validation failed' };
    }
  };
}
