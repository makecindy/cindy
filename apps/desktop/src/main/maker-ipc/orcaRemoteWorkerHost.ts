import {
  ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL,
  ORCA_REMOTE_WORKER_CAPS_CHANNEL,
  ORCA_REMOTE_WORKER_MODELS_CHANNEL,
  ORCA_REMOTE_WORKER_OPEN_CHANNEL,
  ORCA_REMOTE_WORKER_RELEASE_CHANNEL,
  ORCA_REMOTE_WORKER_VERSION,
  ORCA_REMOTE_WORKER_WORKTREE_CHANNEL,
  parseOrcaRemoteWorkerOpenRequest,
  parseOrcaArchiveTarget,
  type OrcaArchiveTarget,
  parseOrcaRemoteWorkerModelsRequest,
  parseOrcaRemoteWorkerReleaseRequest,
  type OrcaRemoteWorkerCaps,
  type OrcaRemoteWorkerCompanionSummary,
  type OrcaRemoteWorkerOpenRequest,
  type OrcaRemoteWorkerOpenResult,
  type OrcaRemoteWorkerModel,
  type OrcaRemoteWorkerModelsRequest,
  type OrcaRemoteWorkerModelsResult,
  type OrcaRemoteWorkerWorktreeResult,
} from '@cindy/device-link';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentKind } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import { dbToMakerEngineKind } from '../../shared/agentKindConversion.js';
import { revokedWorkerModelAccess } from './orcaServiceFailure.js';
import { isModelGroupTaskEffort } from '../../shared/modelGroups.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { validateHandoffWorkingDir, type HandoffWorkingDirValidation } from './handoffWorkingDir.js';
import {
  checkRemoteWorkingDir,
  remoteWorkingDirRejectionToIpcError,
  selectTrailingSpaceWorkingDir,
  type RemoteWorkingDirCheckResult,
  type RemoteWorkingDirRejectionReason,
} from '../device-link/remote-workdir-guard.js';

import type { ModelGroupSessionStart } from '../model-groups/sessionStart.js';
import type { OrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import type { OrcaWorkerProviderSnapshot } from './orcaWorkerCreationService.js';
import { deviceWorkerRoutingContext } from './orcaProviderRoutingContext.js';
import {
  resolveSessionExecutionSelection,
  SessionModelUnavailableError,
  type SessionExecutionResolverDeps,
} from './sessionExecutionSelection.js';
import type { OpenedSessionRow, openSession } from '../localDb/sessionOpening.js';

const log = createLogger('orca-remote-worker');

function trailingSpaceWorkingDirError(
  dir: string,
  reason?: RemoteWorkingDirRejectionReason,
  displayDir = path.resolve(dir),
) {
  return reason === 'timeout'
    ? remoteWorkingDirRejectionToIpcError(reason)
    : { code: 'INVALID_PARAMS' as const, message: `working_dir 不存在或不可访问:${displayDir}` };
}

async function selectFsWorkingDir(rawDir: string): Promise<{ selected: RemoteWorkingDirCheckResult; failedDir: string }> {
  let failedDir = rawDir;
  const selected = !rawDir.endsWith(' ')
    ? { allowed: true as const, source: 'filesystem' as const, workingDir: rawDir }
    : await selectTrailingSpaceWorkingDir(rawDir, (dir) => {
        failedDir = dir;
        return checkRemoteWorkingDir(dir);
      }, dir => path.resolve(dir));
  return { selected, failedDir };
}

export async function validateOrcaRemoteWorkerWorkingDir(rawDir: string): Promise<HandoffWorkingDirValidation> {
  if (!rawDir.endsWith(' ')) return validateHandoffWorkingDir(rawDir);
  if (!path.isAbsolute(rawDir)) return { ok: false, message: `working_dir 必须是绝对路径:${rawDir}` };
  const { selected, failedDir } = await selectFsWorkingDir(rawDir);
  if (!selected.allowed) return { ok: false, message: trailingSpaceWorkingDirError(failedDir, selected.reason).message };
  const dir = selected.workingDir ?? rawDir;
  let canonicalDir: string;
  try {
    canonicalDir = await fs.promises.realpath(dir);
  } catch {
    return { ok: false, message: trailingSpaceWorkingDirError(dir).message };
  }
  if (canonicalDir !== dir) {
    const canonicalCheck = await checkRemoteWorkingDir(canonicalDir);
    if (!canonicalCheck.allowed) {
      return { ok: false, message: trailingSpaceWorkingDirError(canonicalDir, canonicalCheck.reason, canonicalDir).message };
    }
  }
  return { ok: true, dir: canonicalDir };
}

export type RemoteCompanionWorkerSpecResult =
  | {
      ok: true;
      botId: string;
      displayName: string;
      avatar?: string | null;
      avatarColor?: string | null;
      agent?: OrcaRemoteWorkerOpenResult['agentKind'];
      model?: string;
      providerId?: string | null;
      effort?: string;
      fast?: boolean | 'ultrafast';
      agentDeviceId?: string | null;
      modelGroup?: string;
    }
  | { ok: false; errorCode: string; message: string };

interface VisibleLocalWorkerModel extends OrcaRemoteWorkerModel {
  providers?: Array<{
    id: string;
    name: string;
    modelDetails?: NonNullable<OrcaWorkerProviderSnapshot['modelDetailsByModel']>[string];
  }>;
}

export async function resolveRemoteDeviceWorkerSelection(
  request: OrcaRemoteWorkerOpenRequest,
  readDeviceViews: (deviceId: string, options?: { visibleOnly?: boolean }) => Promise<ProviderView[]>,
): Promise<OrcaRemoteWorkerOpenRequest> {
  if (request.agentKind === 'acp') {
    throwIpcError('INVALID_PARAMS', 'Plugin engines do not use built-in model routing');
  }
  const explicitProviderId = request.providerId?.trim() || undefined;
  const views = await readDeviceViews(
    request.agentDeviceId!,
    explicitProviderId ? undefined : { visibleOnly: true },
  );
  const routingViews = explicitProviderId ? views : views.filter(view => view.hidden !== true);
  const routing = deviceWorkerRoutingContext(routingViews, request.agentKind);
  const models = routing.remoteCodexModels ?? [];
  const providers = routing.availability[request.agentKind];
  const model = request.model ?? (explicitProviderId
    ? providers.find(provider => provider.id === explicitProviderId)?.models[0]
    : models[0]?.id);
  if (!explicitProviderId && !model) {
    throwIpcError('PROVIDER_ROUTE_UNAVAILABLE', 'Choose a visible Worker model');
  }
  try {
    const selected = resolveSessionExecutionSelection({
      selection: {
        agentKind: request.agentKind,
        model,
        providerId: explicitProviderId,
        effort: request.effort,
        fastMode: request.fastMode,
      },
      availableAgents: [request.agentKind],
      availableModels: models,
      providerRouting: routing,
      hasCindyAiApiKey: true,
    });
    return {
      ...request,
      model: selected.model,
      providerId: selected.providerId ?? undefined,
      effort: selected.effort,
      fastMode: selected.fastMode,
    };
  } catch (error) {
    const code = !explicitProviderId && error instanceof SessionModelUnavailableError
      ? 'PROVIDER_ROUTE_UNAVAILABLE'
      : 'INVALID_PARAMS';
    throwIpcError(code, error instanceof Error ? error.message : 'Worker model is unavailable');
  }
}

type WorkerSelectionRequest = OrcaRemoteWorkerOpenRequest & { carriedFastMode?: boolean | 'ultrafast' };

export function createOrcaRemoteWorkerSessionOpener(deps: {
  openSession: typeof openSession;
  insertSession(row: OpenedSessionRow): Promise<void>;
  bootstrapSession(row: OpenedSessionRow, assertCurrent: () => void, modelGroupStart?: string): Promise<unknown>;
  modelGroupStart?: Pick<ModelGroupSessionStart, 'prepare'>;
  broadcastSessionCreated(sessionId: string): void;
  isSelfDeviceId?(deviceId: string): boolean;
  readLocalDraftDefault: SessionExecutionResolverDeps['readDefault'];
  readVisibleLocalModels(agent: AgentKind): Promise<readonly VisibleLocalWorkerModel[]>;
  discoverVisibleLocalModels: ((agent: AgentKind, assertCurrent: () => void) => Promise<readonly VisibleLocalWorkerModel[]>) | null;
  resolveAgentSelection?(request: WorkerSelectionRequest): Promise<OrcaRemoteWorkerOpenRequest>;
  resolveBotWorkerSpec?(botId: string): Promise<RemoteCompanionWorkerSpecResult>;
  linkBotToCollabSession?(botId: string, sessionId: string): Promise<boolean>;
  unlinkBotCollabSession?(sessionId: string): Promise<void>;
  notifyBotJoinedCollab?(input: {
    botId: string;
    leadSessionId: string;
    leadTitle: string;
    workerSessionId: string;
  }): Promise<void>;
  captureOwner?(): () => void;
  onPersistenceStarted?(): void;
  deferGitInit?: boolean;
  workingDirValidated?: boolean;
}): OrcaRemoteWorkerHostDeps['openSession'] {
  return async (opened, lead, owned) => {
    const { fastModeCarried, ...requested } = opened;
    let request: WorkerSelectionRequest = fastModeCarried && opened.agentKind === 'acp'
      ? { ...requested, fastMode: undefined, carriedFastMode: requested.fastMode } : requested;
    const assertOwner = owned?.check ?? deps.captureOwner?.() ?? (() => {});
    assertOwner();
    if (request.workingDir && !deps.workingDirValidated) {
      const { selected, failedDir } = await selectFsWorkingDir(request.workingDir);
      assertOwner();
      if (!selected.allowed) {
        const { code, message } = trailingSpaceWorkingDirError(failedDir, selected.reason);
        throwIpcError(code, message);
      }
      const workingDir = selected.workingDir ?? request.workingDir;
      if (workingDir !== request.workingDir) request = { ...request, workingDir };
    }
    let companion: OrcaRemoteWorkerCompanionSummary | undefined;
    let companionDefaultsApplied = false;
    if (request.botId) {
      if (!deps.resolveBotWorkerSpec || !deps.linkBotToCollabSession) {
        fail('UNSUPPORTED_CAPABILITY', 'companion Workers are unavailable on this computer');
      }
      const spec = await deps.resolveBotWorkerSpec(request.botId);
      assertOwner();
      if (!spec.ok) {
        fail(spec.errorCode, spec.message);
      }
      companion = {
        id: spec.botId,
        name: spec.displayName,
        ...(spec.avatar !== undefined ? { avatar: spec.avatar } : {}),
        ...(spec.avatarColor !== undefined ? { avatarColor: spec.avatarColor } : {}),
      };
      if (
        request.useCompanionModelDefaults
        && !request.model
        && !request.modelGroup
        && !request.providerId
        && spec.agent
      ) {
        companionDefaultsApplied = true;
        request = {
          ...request,
          agentKind: spec.agent,
          ...(spec.model ? { model: spec.model } : {}),
          ...(spec.providerId !== undefined && spec.providerId !== null ? { providerId: spec.providerId } : {}),
          ...(spec.effort ? { effort: spec.effort } : {}),
          ...(spec.fast !== undefined ? { [spec.agent === 'acp' ? 'carriedFastMode' : 'fastMode']: spec.fast } : {}),
          ...(spec.agentDeviceId !== undefined ? { agentDeviceId: spec.agentDeviceId } : {}),
          ...(spec.modelGroup ? { modelGroup: spec.modelGroup, agentKind: spec.agent === 'acp' ? 'claude-code' : spec.agent } : {}),
        };
      }
    }
    const modelGroup = request.modelGroup;
    if (modelGroup && request.agentKind === 'acp') fail('INVALID_PARAMS', 'Plugin engines do not support model groups');
    if (request.modelGroup && !deps.modelGroupStart) fail('UNSUPPORTED_CAPABILITY', 'Worker model groups are unavailable');
    const routeTaskEffort = request.lead.routeTaskEffort;
    const explicitRouteEffort = isModelGroupTaskEffort(routeTaskEffort) ? routeTaskEffort : undefined;
    if (modelGroup && routeTaskEffort != null && explicitRouteEffort === undefined) {
      log.debug('Ignoring unknown Worker route task effort');
    }
    const taskEffort = routeTaskEffort === null ? undefined : explicitRouteEffort ?? request.effort;
    const group = request.modelGroup ? await deps.modelGroupStart!.prepare(request.modelGroup, {
      keptModelName: request.model ?? '',
      ...(taskEffort ? { context: { effort: taskEffort, taskEffort: true } } : {}),
    }) : null;
    assertOwner();
    if (request.modelGroup && !group?.route && !request.model) {
      fail('PROVIDER_ROUTE_UNAVAILABLE', `Model group "${request.modelGroup}" has no available route on this computer.`);
    }
    if (group?.route) {
      const route = group.route;
      const { modelGroup: _resolvedGroup, ...concrete } = request;
      request = {
        ...concrete,
        agentKind: route.agentKind === 'cc' ? 'claude-code' : route.agentKind,
        providerId: route.providerId,
        model: route.model,
        effort: route.effort,
        ...(route.agentKind === 'acp'
          ? { fastMode: undefined, carriedFastMode: request.fastMode ?? request.carriedFastMode ?? route.fastMode }
          : { fastMode: request.fastMode ?? route.fastMode ?? false }),
        agentDeviceId: route.agentDeviceId,
      };
    }
    if (request.agentDeviceId && deps.isSelfDeviceId?.(request.agentDeviceId)) {
      request = { ...request, agentDeviceId: null };
    }
    if (request.agentDeviceId || request.agentKind === 'acp') {
      if (!deps.resolveAgentSelection) fail('UNSUPPORTED_CAPABILITY', 'remote Worker Agent selection is unavailable');
      try {
        request = await deps.resolveAgentSelection(request);
      } catch (error) {
        const revoked = request.agentDeviceId && revokedWorkerModelAccess(error);
        if (revoked) fail(revoked.errorCode, revoked.message);
        throw error;
      }
      assertOwner();
    } else if (!modelGroup && request.agentDeviceId == null && request.providerId == null) {
      assertOwner();
      const draft = companionDefaultsApplied ? undefined : deps.readLocalDraftDefault();
      const model = request.model ?? draft?.model;
      if (model) {
        const matchingDraft = draft?.agentKind === request.agentKind && draft.model === model ? draft : undefined;
        let providerId = request.model === undefined ? matchingDraft?.providerId : undefined;
        let rememberedEffort = matchingDraft?.effort;
        let rememberedFastMode = matchingDraft?.fastMode;
        if (!providerId) {
          const models = await deps.readVisibleLocalModels(request.agentKind);
          assertOwner();
          let availableModel = models.find(entry => entry.id === model);
          if (!availableModel?.defaultProviderId && deps.discoverVisibleLocalModels) {
            const discovered = await deps.discoverVisibleLocalModels(request.agentKind, assertOwner);
            assertOwner();
            availableModel = discovered.find(entry => entry.id === model);
          }
          if (!availableModel?.defaultProviderId) throwIpcError('PROVIDER_ROUTE_UNAVAILABLE', 'Choose a visible Worker model');
          providerId = availableModel.defaultProviderId;
          const tuning = availableModel.providers?.find(provider => provider.id === providerId)?.modelDetails;
          if (rememberedEffort && !tuning?.effortsUnknown && !tuning?.efforts.includes(rememberedEffort)) {
            rememberedEffort = undefined;
          }
          const supportsFastMode = tuning?.supportsFastMode === true;
          const supportsUltrafastMode = request.agentKind === 'codex' && tuning?.supportsUltrafastMode === true;
          if (rememberedFastMode && (!supportsFastMode || (rememberedFastMode === 'ultrafast' && !supportsUltrafastMode))) {
            rememberedFastMode = undefined;
          }
        }
        request = {
          ...request,
          model,
          providerId,
          effort: request.effort ?? rememberedEffort,
          fastMode: request.fastMode ?? rememberedFastMode,
        };
      }
    }
    const { row } = await deps.openSession({
      id: request.sessionId,
      ...(request.hidden === true ? { hiddenAt: Date.now() } : {}),
      assertCurrent: assertOwner,
      onPersistenceStarted: deps.onPersistenceStarted,
      deferGitInit: owned ? true : deps.deferGitInit,
      body: {
        title: request.title,
        agentKind: request.agentKind === 'claude-code' ? 'cc' : request.agentKind,
        model: request.model,
        providerId: request.providerId,
        ...(request.agentDeviceId !== undefined ? { agentDeviceId: request.agentDeviceId } : {}),
        effort: request.effort,
        fastMode: request.fastMode,
        permissionMode: request.permissionMode,
        workspaceKind: request.workingDir ? 'project' : 'dialogue',
        workingDir: request.workingDir,
        orcaRemoteLead: lead,
      },
    }, async (opened, assertCurrent) => {
      assertCurrent();
      if (owned) owned.insert(opened);
      else await deps.insertSession(opened);
      assertCurrent();
      let linkedCompanion = false;
      if (companion && deps.linkBotToCollabSession) {
        linkedCompanion = await deps.linkBotToCollabSession(companion.id, opened.id);
        if (!linkedCompanion) {
          fail('NOT_FOUND', `companion "${companion.id}" could not be linked to remote Worker session`);
        }
        assertCurrent();
      }
      try {
        if (group) await deps.bootstrapSession(opened, assertCurrent, group.token);
        else await deps.bootstrapSession(opened, assertCurrent);
      } catch (err) {
        if (linkedCompanion) {
          await deps.unlinkBotCollabSession?.(opened.id).catch(() => undefined);
        }
        throw err;
      }
    });
    if (row.hiddenAt == null) deps.broadcastSessionCreated(row.id);
    if (companion && deps.notifyBotJoinedCollab) {
      void deps.notifyBotJoinedCollab({
        botId: companion.id,
        leadSessionId: lead.leadSessionId,
        leadTitle: lead.leadTitle || request.title,
        workerSessionId: row.id,
      }).catch(() => undefined);
    }
    const agentKind = dbToMakerEngineKind(row.agentKind);
    return { workingDir: row.workingDir ?? '', model: row.model, agentKind, effort: row.effort, fastMode: row.fastMode,
      ...(modelGroup || request.agentDeviceId !== undefined || agentKind === 'acp'
        ? { agentDeviceId: row.agentDeviceId ?? null, providerId: row.providerId ?? null } : {}),
      ...(companion ? { companion } : {}) };
  };
}

export interface OrcaRemoteWorkerCaller {
  controllerDeviceId: string;
  controllerName?: string;
  sharedTask?: unknown;
}

export interface OrcaRemoteWorkerExistingSession {
  status: 'active' | 'archived' | 'deleted';
  orcaRemoteLead: OrcaRemoteLead | null;
  rawRemoteLead?: string;
  workingDir: string | null;
  model: string;
  agentKind: OrcaRemoteWorkerOpenResult['agentKind'];
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  agentDeviceId?: string | null;
  providerId?: string | null;
}

export interface OrcaRemoteWorkerHostDeps {
  getCaller(): OrcaRemoteWorkerCaller | null;
  supportsAgentDevice?: boolean;
  supportsModelCatalogSnapshot?: boolean;
  supportsModelGroup?: boolean;
  supportsPluginEngines?: boolean;
  supportsCompanionWorker?: boolean;
  ownedWorktree?(raw: unknown): Promise<OrcaRemoteWorkerWorktreeResult>;
  assertLegacyMutationAllowed?(sessionId: string): void;
  readSession(sessionId: string): Promise<OrcaRemoteWorkerExistingSession | null>;
  readExistingCompanion?(sessionId: string): Promise<OrcaRemoteWorkerCompanionSummary | null>;
  readModels?(request: OrcaRemoteWorkerModelsRequest): Promise<OrcaRemoteWorkerModelsResult>;
  openSession(
    request: WorkerSelectionRequest,
    lead: OrcaRemoteLead,
    owned?: { check(): void; insert(row: OpenedSessionRow): void },
  ): Promise<{
    workingDir: string;
    model: string;
    agentKind: OrcaRemoteWorkerOpenResult['agentKind'];
    effort?: string;
    fastMode?: boolean | 'ultrafast';
    agentDeviceId?: string | null;
    providerId?: string | null;
    companion?: OrcaRemoteWorkerCompanionSummary;
  }>;
  liveAgentDeviceId?(sessionId: string): string | null | undefined;
  localRuntimeInstanceId?(sessionId: string): string | null;
  previousProviderReceipt?(deviceId: string, sessionId: string): Promise<unknown>;
  providerArchive?(deviceId: string, sessionId: string, runId?: string, check?: () => void): Promise<unknown>;
  deviceDisplayName?(deviceId: string): string | null | undefined;
  closeRuntime?(sessionId: string, origin: 'orca-archive', providerRun?: string, check?: () => void): Promise<void>;
  captureOwner?(): () => void;
  releaseLiveWorker?(sessionId: string, assertOwner?: () => void): Promise<void>;
  writeRemoteLead(sessionId: string, lead: OrcaRemoteLead, expected?: { origin: string; deviceId: string | null }): Promise<void>;
  withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
  onMutationStarted?(): void;
  now(): number;
}

function fail(code: string, message: string): never {
  throw new Error(`[${code}] ${message}`);
}

function failProviderArchive(error: unknown, provider: string, deviceName?: string | null): never {
  const code = /^\[(REMOTE_[A-Z_]+)\]/.exec(error instanceof Error ? error.message : '')?.[1];
  const label = deviceName ? `${provider}（${deviceName}）` : provider;
  switch (code) {
    case undefined: throw error;
    case 'REMOTE_AGENT_BUSY': fail('WORKER_STATE_CHANGED', `${label}上的 Worker 仍在执行任务或正在启动，请稍后重试归档。`);
    case 'REMOTE_AGENT_PEER_TOO_OLD':
      fail('UNSUPPORTED_CAPABILITY', `请更新${label}上的 Cindy 后重试归档。`);
    case 'REMOTE_AGENT_INVALID':
      fail('UNSUPPORTED_CAPABILITY', `${label}无法识别或未授权处理此次归档，Worker 已保留。若该电脑上的 Cindy 不是最新版本，请更新后重试归档；否则请确认已登录后重试归档。`);
    case 'REMOTE_AGENT_ACCESS_DENIED':
      fail('UNSUPPORTED_CAPABILITY', `未获准访问${label}或对方已关闭远程控制，无法确认 Worker 已停止，Worker 已保留。请先检查${label}的远程访问设置后重试归档。`);
    case 'REMOTE_AGENT_ACCOUNT_CHANGED':
      fail('UNSUPPORTED_CAPABILITY', `Worker 所在电脑的账号已变更，无法向${label}确认停机，Worker 已保留。请确认两台电脑登录同一账号后重试归档。`);
    case 'REMOTE_AGENT_UNAVAILABLE':
      if (error instanceof Error && 'code' in error && error.code === 'DEVICE_LINK_CONTROL_DISABLED') {
        fail('UNSUPPORTED_CAPABILITY', `Worker 所在电脑已关闭对${label}的控制，Worker 已保留。请在 Worker 所在电脑的「设置 → 远程连接」中重新开启控制后重试归档。`);
      }
      fail('UNSUPPORTED_CAPABILITY', `${label}暂时无法确认此 Worker 的运行状态，Worker 已保留。请确认该电脑上的 Cindy 正在运行后重试归档。`);
    case 'REMOTE_AGENT_WORKER_UNCLOSED':
      fail('UNSUPPORTED_CAPABILITY', `${label}上这个 Worker 还有未确认关闭的运行实例，Worker 已保留。若一直如此，可在${label}上重启 Cindy 后重试归档。`);
    case 'REMOTE_AGENT_OFFLINE': case 'REMOTE_AGENT_TIMEOUT': case 'REMOTE_AGENT_UNRESPONSIVE': case 'REMOTE_AGENT_LINK_BUSY':
      fail('UNSUPPORTED_CAPABILITY', `暂时连不上${label}，无法确认 Worker 已停止，Worker 已保留。请等它在线后重试归档。`);
    default:
      fail('UNSUPPORTED_CAPABILITY', `${label}尚未确认此 Worker 已停止，Worker 已保留。请稍后重试归档。`);
  }
}

function requireCaller(caller: OrcaRemoteWorkerCaller | null): OrcaRemoteWorkerCaller {
  if (!caller || !caller.controllerDeviceId) {
    fail('PRECONDITION_FAILED', 'remote worker requests must come from another device');
  }
  if (caller.sharedTask) fail('PERMISSION_DENIED', 'shared task guests cannot open remote workers');
  return caller;
}

export function createRemoteWorkerModelsHandler(
  deps: Pick<OrcaRemoteWorkerHostDeps, 'getCaller' | 'readModels' | 'supportsModelCatalogSnapshot'>,
) {
  return async (raw: unknown): Promise<OrcaRemoteWorkerModelsResult> => {
    requireCaller(deps.getCaller());
    if (!deps.readModels) fail('UNSUPPORTED_CAPABILITY', 'remote Worker model discovery is unavailable');
    const request = parseOrcaRemoteWorkerModelsRequest(raw);
    if ((request.snapshotOnly || request.omitLocations) && !deps.supportsModelCatalogSnapshot)
      fail('UNSUPPORTED_CAPABILITY', 'Model catalog snapshots are unavailable');
    return deps.readModels(request);
  };
}

export function createOrcaRemoteWorkerHost(deps: OrcaRemoteWorkerHostDeps) {
  return {
    caps(): OrcaRemoteWorkerCaps {
      requireCaller(deps.getCaller());
      return {
        version: ORCA_REMOTE_WORKER_VERSION,
        workerBridge: true,
        archiveReasons: true,
        ...(deps.ownedWorktree ? { ownedWorktree: 1 as const } : {}),
        ...(deps.readModels && deps.supportsAgentDevice !== false ? { agentDevice: true } : {}),
        ...(deps.readModels && deps.supportsModelCatalogSnapshot ? { modelCatalogSnapshot: true } : {}),
        ...(deps.supportsModelGroup ? { modelGroup: true } : {}),
        ...(deps.supportsPluginEngines ? { pluginEngines: true } : {}),
        ...(deps.supportsCompanionWorker ? { companionWorker: true } : {}),
      };
    },

    models: createRemoteWorkerModelsHandler(deps),
    ownedWorktree: deps.ownedWorktree,

    async open(raw: unknown): Promise<OrcaRemoteWorkerOpenResult> {
      const caller = requireCaller(deps.getCaller());
      const request = parseOrcaRemoteWorkerOpenRequest(raw);
      const assertOwner = deps.captureOwner?.();
      return deps.withSessionLock(request.sessionId, async () => {
        assertOwner?.();
        const existing = await deps.readSession(request.sessionId);
        assertOwner?.();
        if (!existing) deps.assertLegacyMutationAllowed?.(request.sessionId);
        if (existing) {
          const lead = existing.orcaRemoteLead;
          if (lead?.ownedWorktree === 1) fail('UNSUPPORTED_CAPABILITY', 'Use the Worker worktree operation for this task');
          if (
            lead &&
            lead.leadDeviceId === caller.controllerDeviceId &&
            lead.leadSessionId === request.lead.leadSessionId &&
            lead.releasedAt === undefined
          ) {
            if (existing.status !== 'active') {
              fail('PRECONDITION_FAILED', 'remote worker task is no longer active');
            }
            const existingCompanion = deps.readExistingCompanion
              ? await deps.readExistingCompanion(request.sessionId).catch(() => null)
              : null;
            assertOwner?.();
            if (request.botId && existingCompanion?.id !== request.botId) {
              fail('PRECONDITION_FAILED', 'remote companion binding is missing or differs');
            }
            return {
              sessionId: request.sessionId,
              workingDir: existing.workingDir ?? '',
              model: existing.model,
              agentKind: existing.agentKind,
              effort: existing.effort,
              fastMode: existing.fastMode,
              ...(request.botId || request.modelGroup || request.agentDeviceId !== undefined || existing.agentKind === 'acp'
                ? { agentDeviceId: existing.agentDeviceId ?? null, providerId: existing.providerId ?? null } : {}),
              ...(existingCompanion ? { companion: existingCompanion } : {}),
            };
          }
          fail('ALREADY_EXISTS', 'a different task already uses this id');
        }
        const lead: OrcaRemoteLead = {
          leadDeviceId: caller.controllerDeviceId,
          leadDeviceName: caller.controllerName ?? '',
          leadSessionId: request.lead.leadSessionId,
          leadTitle: request.lead.leadTitle,
          workerLabel: request.lead.workerLabel,
        };
        const opened = await deps.openSession(request, lead);
        assertOwner?.();
        return { sessionId: request.sessionId, ...opened };
      });
    },

    archive: (raw: unknown) => archive(raw),

    async stopOwnedRuntime(sessionId: string, check: () => void) {
      const prepared = await archive({ sessionId, prepare: true }, check);
      check();
      if ('runtimeClosed' in prepared) return;
      const receipt = await archive({ sessionId, target: prepared.target }, check);
      check();
      if (!('runtimeClosed' in receipt)) fail('PRECONDITION_FAILED', 'Worker stop is unconfirmed');
    },

    async release(raw: unknown): Promise<{ released: boolean }> {
      const caller = requireCaller(deps.getCaller());
      const { sessionId } = parseOrcaRemoteWorkerReleaseRequest(raw);
      const assertOwner = deps.captureOwner?.();
      return deps.withSessionLock(sessionId, async () => {
        assertOwner?.();
        const existing = await deps.readSession(sessionId);
        assertOwner?.();
        if (!existing) {
          deps.assertLegacyMutationAllowed?.(sessionId);
          return { released: true };
        }
        const lead = existing.orcaRemoteLead;
        if (lead?.ownedWorktree === 1) fail('UNSUPPORTED_CAPABILITY', 'Use the Worker worktree operation for this task');
        if (!lead || lead.leadDeviceId !== caller.controllerDeviceId) {
          fail('NOT_FOUND', 'no remote worker from this device');
        }
        if (lead.releasedAt === undefined) {
          deps.onMutationStarted?.();
          await deps.writeRemoteLead(sessionId, { ...lead, releasedAt: deps.now() });
          assertOwner?.();
        }
        await deps.releaseLiveWorker?.(sessionId, assertOwner);
        assertOwner?.();
        return { released: true };
      });
    },
  };
  async function archive(raw: unknown, ownedCheck?: () => void): Promise<{ runtimeClosed: true } | { sessionId: string; target: OrcaArchiveTarget }> {
    const caller = requireCaller(deps.getCaller());
    const assertOwner = ownedCheck ?? deps.captureOwner?.();
    const { sessionId } = parseOrcaRemoteWorkerReleaseRequest(raw);
    const prepare = !!raw && typeof raw === 'object' && 'prepare' in raw && raw.prepare === true;
    const target = raw && typeof raw === 'object' && 'target' in raw ? parseOrcaArchiveTarget(raw.target) : undefined;
    return deps.withSessionLock(sessionId, async () => {
      assertOwner?.();
      const session = await deps.readSession(sessionId);
      assertOwner?.();
      if (!session) {
        if (!ownedCheck) deps.assertLegacyMutationAllowed?.(sessionId);
        return { runtimeClosed: true };
      }
      const lead = session.orcaRemoteLead;
      if (!ownedCheck && lead?.ownedWorktree === 1) fail('UNSUPPORTED_CAPABILITY', 'Use the Worker worktree operation for this task');
      if (!lead || lead.leadDeviceId !== caller.controllerDeviceId) {
        fail('NOT_FOUND', 'no remote worker from this device');
      }
      if (lead.releasedAt !== undefined) {
        if (!lead.runtimeClosed) fail('PRECONDITION_FAILED', 'Worker was already released without a stop receipt');
        return { runtimeClosed: true };
      }
      const liveDevice = deps.liveAgentDeviceId?.(sessionId);
      const agentDevice = liveDevice === undefined ? session.agentDeviceId : liveDevice;
      const receiptDevice = agentDevice && !isProviderShareAgentDeviceId(agentDevice) ? agentDevice : null;
      if (prepare && !receiptDevice && deps.localRuntimeInstanceId) {
        return { sessionId, target: { deviceId: null, runId: deps.localRuntimeInstanceId(sessionId) } };
      }
      if (prepare && receiptDevice) {
        if (!deps.providerArchive) fail('UNSUPPORTED_CAPABILITY', '无法确认供应电脑上的 Worker 已停止。');
        const snapshot = await deps.providerArchive(receiptDevice, sessionId)
          .catch(error => failProviderArchive(error, '供应电脑', deps.deviceDisplayName?.(receiptDevice)));
        assertOwner?.();
        if (!snapshot || typeof snapshot !== 'object' || !('sessionId' in snapshot) || snapshot.sessionId !== sessionId
          || !('runId' in snapshot)) fail('PRECONDITION_FAILED', 'Worker provider run unavailable');
        return { sessionId, target: parseOrcaArchiveTarget({ deviceId: receiptDevice, runId: snapshot.runId }) };
      }
      if (target !== undefined && target.deviceId !== receiptDevice) {
        fail('WORKER_STATE_CHANGED', 'Worker provider changed');
      }
      for (const previous of lead.previousProviderDevices ?? []) {
        if (previous === receiptDevice || isProviderShareAgentDeviceId(previous)) continue;
        const receipt = await deps.previousProviderReceipt?.(previous, sessionId)
          .catch(error => failProviderArchive(error, '先前的供应电脑', deps.deviceDisplayName?.(previous)));
        assertOwner?.();
        if (!receipt || typeof receipt !== 'object' || !('sessionId' in receipt) || receipt.sessionId !== sessionId
          || !('runId' in receipt) || typeof receipt.runId !== 'string' || !receipt.runId
          || !(('runtimeClosed' in receipt && receipt.runtimeClosed === true) || ('startupEnded' in receipt && receipt.startupEnded === true))) {
          fail('UNSUPPORTED_CAPABILITY', '先前供应电脑尚未确认此 Worker 已停止。');
        }
      }
      if (!deps.closeRuntime) fail('UNSUPPORTED_CAPABILITY', 'Worker archive unavailable');
      if (receiptDevice) {
        if (!target?.deviceId || !deps.providerArchive) fail('UNSUPPORTED_CAPABILITY', '无法确认供应电脑上的 Worker 已停止。');
        deps.onMutationStarted?.();
        const receipt = await deps.providerArchive(receiptDevice, sessionId, target.runId, ...(ownedCheck ? [ownedCheck] : []))
          .catch(error => failProviderArchive(error, '供应电脑', deps.deviceDisplayName?.(receiptDevice)));
        assertOwner?.();
        if (!receipt || typeof receipt !== 'object' || !('sessionId' in receipt) || receipt.sessionId !== sessionId
          || !('runId' in receipt) || receipt.runId !== target.runId
          || !(('runtimeClosed' in receipt && receipt.runtimeClosed === true) || ('startupEnded' in receipt && receipt.startupEnded === true))) {
          fail('PRECONDITION_FAILED', 'Worker provider stop is unconfirmed');
        }
        await deps.closeRuntime(sessionId, 'orca-archive', target.runId, ...(ownedCheck ? [ownedCheck] : []));
      } else {
        if (target && target.runId !== deps.localRuntimeInstanceId?.(sessionId)) {
          fail('WORKER_STATE_CHANGED', 'Worker runtime changed');
        }
        deps.onMutationStarted?.();
        if (ownedCheck) await deps.closeRuntime(sessionId, 'orca-archive', undefined, ownedCheck);
        else await deps.closeRuntime(sessionId, 'orca-archive');
      }
      assertOwner?.();
      if (ownedCheck) return { runtimeClosed: true };
      await deps.writeRemoteLead(sessionId, { ...lead, releasedAt: deps.now(), runtimeClosed: true },
        session.rawRemoteLead === undefined ? undefined : { origin: session.rawRemoteLead, deviceId: session.agentDeviceId ?? null });
      log.info('Worker archive receipt recorded', { sessionId, origin: 'orca-archive', runtimeClosed: true });
      return { runtimeClosed: true };
    });
  }
}

export type OrcaRemoteWorkerHost = ReturnType<typeof createOrcaRemoteWorkerHost>;

export function registerOrcaRemoteWorkerHandlers(
  registry: IpcHandlerRegistry,
  host: OrcaRemoteWorkerHost,
): void {
  registry.handle(ORCA_REMOTE_WORKER_CAPS_CHANNEL, () => host.caps());
  registry.handle(ORCA_REMOTE_WORKER_MODELS_CHANNEL, (_event, raw) => host.models(raw));
  registry.handle(ORCA_REMOTE_WORKER_OPEN_CHANNEL, (_event, raw) => host.open(raw));
  registry.handle(ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, (_event, raw) => host.archive(raw));
  registry.handle(ORCA_REMOTE_WORKER_RELEASE_CHANNEL, (_event, raw) => host.release(raw));
  if (host.ownedWorktree) registry.handle(ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, (_event, raw) => host.ownedWorktree!(raw));
}
