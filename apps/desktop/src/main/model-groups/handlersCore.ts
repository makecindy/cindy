import { isSameAcpModelRoute } from '@cindy/maker-shared/model-route';
import type { StoredSessionModelChoice } from '../localDb/sessionModelChoice.js';
/**
 * 模型组统一请求处理器(纯 Node，零 Electron 依赖，Desktop 与 Node Host 共用，见 architecture-invariants §5)。
 * 覆盖：get / set / resolve / commit / bind-session / unbind-session / get-session-binding / switch-offer / route-note / decisions。
 */
import {
  MODEL_GROUP_LIMITS,
  modelGroupAccountId,
  modelGroupAgentDeviceId,
  modelGroupCandidateKey,
  findModelGroupRoute,
  modelGroupResolveResultForRemote,
  modelGroupsConfigForRemote,
  modelGroupSelectionForOwner,
  normalizeModelGroupsConfig,
  sanitizeModelGroupRouteNote,
  sanitizeModelGroupSelection,
  type ModelGroupGetOptions,
  type ModelGroupResolveRequest,
  type ModelGroupSelection,
  type ModelGroupSessionBindingView,
} from '../../shared/modelGroups.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readModelGroupDecisions } from './decisionLog.js';
import { assertModelGroupsCallerCore } from './remoteAccessCore.js';
import { acceptModelGroupRouteNote, type ModelGroupRouteNotePorts } from './routeNote.js';
import type { ModelGroupRuntime } from './runtimeCore.js';
import {
  bindModelGroupSession,
  projectModelGroupSessionBinding,
  readModelGroupSessionBinding,
  sanitizeModelGroupDeferredChoice,
  unbindModelGroupSession,
  type ModelGroupSessionTarget,
  type PendingModelGroupTarget,
} from './sessionBindings.js';
import { MODEL_GROUPS_KEPT_FIELDS, readModelGroupsConfig, readModelGroupsConfigForSelected, writeModelGroupsConfig } from './store.js';

export interface ModelGroupHandlersPorts {
  runtime(): ModelGroupRuntime;
  isDeviceLink(): boolean;
  deviceLinkOrigin(): 'owner' | 'scoped' | undefined;
  readSessionTarget(sessionId: string): Promise<ModelGroupSessionTarget | null>;
  readPendingSessionTarget?(sessionId: string): PendingModelGroupTarget | null;
  markPendingModelGroupPick?(sessionId: string, pickedKey: string): void;
  /** Desktop commits an explicit deferred route under the same lock as a model pick and send. */
  withSelectionLock?<T>(sessionId: string, work: (assertCurrent: () => void) => Promise<T>): Promise<T>;
  readSessionModelChoice?(sessionId: string): Promise<StoredSessionModelChoice | null>;
  saveDeferredRouteChoice?(sessionId: string, selection: ModelGroupSelection, options: NonNullable<ReturnType<typeof sanitizeModelGroupDeferredChoice>>): Promise<void>;
  cancelDeferredRouteChoice?(sessionId: string, beforeMutation?: () => Promise<void>): Promise<boolean>;
  /** 绑定本机来源时固定到选中的账号槽位，并解除同供应商的旧电脑组二次选路。 */
  pinLocalSource?(sessionId: string, route: { providerId: string; accountId?: string }): Promise<void> | void;
  routeNotePorts: ModelGroupRouteNotePorts;
}

const log = createLogger('model-groups:handlers');

function sessionIdOf(value: Record<string, unknown>): string {
  const sessionId = value.sessionId;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) {
    throwIpcError('INVALID_PARAMS', 'sessionId is required');
  }
  return sessionId;
}

export function createModelGroupHandlers(ports: ModelGroupHandlersPorts) {
  const assertCaller = (assertLocal?: () => void) =>
    assertModelGroupsCallerCore({
      isDeviceLink: () => ports.isDeviceLink(),
      origin: () => ports.deviceLinkOrigin(),
      assertLocal,
    });

  const assertLocalOnly = (assertLocal?: () => void) => {
    if (ports.isDeviceLink()) {
      throwIpcError('PRECONDITION_FAILED', 'this model groups operation is local-only');
    }
    assertLocal?.();
  };

  const remoteSafeSelection = (raw: unknown) => {
    const selection = sanitizeModelGroupSelection(raw);
    return selection && ports.isDeviceLink() ? modelGroupSelectionForOwner(selection) : selection;
  };

  const withSelectionLock = <T>(sessionId: string, work: (assertCurrent: () => void) => Promise<T>) =>
    ports.withSelectionLock ? ports.withSelectionLock(sessionId, work) : work(() => {});
  const detachSession = (sessionId: string, beforeMutation?: () => Promise<void>) => withSelectionLock(sessionId, async (assertCurrent) => {
    const guard = async () => {
      assertCurrent();
      await beforeMutation?.();
      assertCurrent();
    };
    const canceled = ports.cancelDeferredRouteChoice
      ? await ports.cancelDeferredRouteChoice(sessionId, guard)
      : await guard();
    assertCurrent();
    const unbound = unbindModelGroupSession(sessionId, undefined, { pendingChoiceChanged: canceled === true });
    return { ok: true, unbound: unbound || canceled === true };
  });

  return {
    async get(rawOptions?: unknown, assertLocal?: () => void) {
      assertCaller(assertLocal);
      const remoteCaller = ports.isDeviceLink();
      const opts = rawOptions && typeof rawOptions === 'object' ? rawOptions as Record<string, unknown> : null;
      const includeSourceRoutes = opts?.includeSourceRoutes === true;
      const getOptions: ModelGroupGetOptions = includeSourceRoutes ? { includeSourceRoutes: true } : {};
      // 远端旧控制端不要求 sourceRoutes，无需白等 2 秒远程目录读取；新控制端显式请求 includeSourceRoutes 时补齐。
      const runtime = ports.runtime();
      await runtime.refreshAutoModelGroupRoutes({ waitRemote: !remoteCaller || includeSourceRoutes });
      if (remoteCaller) return modelGroupsConfigForRemote(readModelGroupsConfig(), getOptions);
      const autoModelPriorities = await runtime.autoModelPriorities();
      const localConfig = readModelGroupsConfig();
      return autoModelPriorities ? { ...localConfig, autoModelPriorities } : localConfig;
    },

    set(raw: unknown, assertLocal?: () => void) {
      assertLocalOnly(assertLocal);
      if (!raw || typeof raw !== 'object') throwIpcError('INVALID_PARAMS', 'model groups config must be an object');
      const keep = MODEL_GROUPS_KEPT_FIELDS.filter((key) => !Object.hasOwn(raw, key));
      return writeModelGroupsConfig(normalizeModelGroupsConfig(raw), keep);
    },

    async resolve(raw: unknown, assertLocal?: () => void) {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const selection = remoteSafeSelection(value.selection);
      if (!selection) throwIpcError('INVALID_PARAMS', 'model group selection is required');
      const context = value.context && typeof value.context === 'object' ? value.context as Record<string, unknown> : null;
      const rawLocation = value.location && typeof value.location === 'object' ? value.location as Record<string, unknown> : null;
      const locationId = rawLocation
        ? rawLocation.agentDeviceId === null || rawLocation.agentDeviceId === undefined ? null : modelGroupAgentDeviceId(rawLocation.agentDeviceId)
        : null;
      if (rawLocation && rawLocation.agentDeviceId !== null && rawLocation.agentDeviceId !== undefined && !locationId) {
        throwIpcError('INVALID_PARAMS', 'model group location is invalid');
      }
      const sshHostId = typeof value.sshHostId === 'string' && value.sshHostId.trim() && value.sshHostId.trim().length <= 256
        ? value.sshHostId.trim()
        : undefined;
      // 在 await 之前读：调用来源只在同步段里可靠。
      const remote = ports.isDeviceLink();
      const request: ModelGroupResolveRequest = {
        selection,
        dryRun: value.dryRun === true,
        ...(value.cachedQuota === true ? { cachedQuota: true } : {}),
        ...(value.passiveQuota === true ? { passiveQuota: true } : {}),
        ...(context ? { context: {
          ...(context.hasImages === true ? { hasImages: true } : {}),
          ...(typeof context.effort === 'string' && /^[a-z]{1,32}$/.test(context.effort) ? { effort: context.effort } : {}),
          ...(context.fastMode === true || context.fastMode === 'ultrafast' ? { fastMode: context.fastMode } : {}),
          ...(context.taskEffort === true ? { taskEffort: true } : {}),
        } } : {}),
        ...(rawLocation ? { location: { agentDeviceId: locationId } } : {}),
        ...(value.remoteInvocableOnly === true ? { remoteInvocableOnly: true } : {}),
        ...(sshHostId ? { sshHostId } : {}),
      };
      const runtime = ports.runtime();
      let result = await runtime.resolver.resolve(request);
      if (result.outcome === 'missing') {
        await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
        result = await runtime.resolver.resolve(request);
      }
      if (value.existingSession === true && ports.saveDeferredRouteChoice) result.supportsDeferredSessionSelection = true;
      return remote ? modelGroupResolveResultForRemote(result) : result;
    },

    commit(decisionId: unknown, assertLocal?: () => void) {
      assertCaller(assertLocal);
      if (typeof decisionId !== 'string' || decisionId.length > 64) {
        throwIpcError('INVALID_PARAMS', 'decisionId is required');
      }
      return ports.runtime().resolver.commit(decisionId);
    },

    async bindSession(raw: unknown, assertLocal?: () => void) {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const sessionId = sessionIdOf(value);
      if (value.selection === null) {
        await detachSession(sessionId);
        return;
      }
      const selection = remoteSafeSelection(value.selection);
      const deferredChoice = sanitizeModelGroupDeferredChoice(value.deferSelection);
      if (deferredChoice && ports.saveDeferredRouteChoice) {
        if (!selection) throwIpcError('INVALID_PARAMS', 'model group selection is required');
        return withSelectionLock(sessionId, async (assertCurrent) => {
          const current = await ports.readSessionTarget(sessionId);
          assertCurrent();
          // An archived task keeps the route for its next send, which restores the task first.
          if (!current || current.status === 'deleted') {
            throwIpcError('NOT_FOUND', 'Task not found');
          }
          if (!findModelGroupRoute(readModelGroupsConfigForSelected(), selection)) {
            await ports.runtime().refreshAutoModelGroupRoutes({ waitRemote: true });
            assertCurrent();
          }
          if (!findModelGroupRoute(readModelGroupsConfigForSelected(), selection)) {
            throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected route no longer exists');
          }
          await ports.saveDeferredRouteChoice!(sessionId, selection, deferredChoice);
          return { deferred: true as const };
        }).catch((err: unknown) => {
          // Electron's own handler error line names no task; this one ties the refusal to it.
          log.warn('deferred route choice refused', { sessionId, code: isIpcError(err) ? err.code : undefined });
          throw err;
        });
      }
      const route = value.route && typeof value.route === 'object' ? value.route as Record<string, unknown> : {};
      const agentKind = route.agentKind;
      const providerId = route.providerId;
      const model = route.model;
      const agentDeviceId = route.agentDeviceId === undefined || route.agentDeviceId === null
        ? undefined
        : modelGroupAgentDeviceId(route.agentDeviceId);
      const accountId = route.accountId === undefined || route.accountId === null
        ? undefined
        : (agentDeviceId ? null : modelGroupAccountId(route.accountId));
      if (!selection || (agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp')
        || typeof providerId !== 'string' || !providerId || providerId.length > MODEL_GROUP_LIMITS.field
        || (agentKind === 'acp' && !pluginEngineKeyFromProviderId(providerId))
        || typeof model !== 'string' || !model || model.length > MODEL_GROUP_LIMITS.field
        || agentDeviceId === null || accountId === null) {
        throwIpcError('INVALID_PARAMS', 'model group selection and route are required');
      }
      const pickedKey = modelGroupCandidateKey({ agentKind, providerId, model, agentDeviceId, accountId });
      return withSelectionLock(sessionId, async (assertCurrent) => {
        assertCurrent();
        const bindOptions = typeof value.taskEffort === 'boolean'
          ? {
              taskEffort: value.taskEffort,
              ...(value.taskEffort && typeof value.taskEffortLevel === 'string'
                ? { taskEffortLevel: value.taskEffortLevel }
                : {}),
            }
          : {};
        // A same-engine ACP picker writes its concrete model before binding.
        // Retire a previously staged route only after verifying that model on
        // the owning host; a deferred cross-engine/location pick still uses
        // the pending registry, and must not lose its intent here.
        const current = agentKind === 'acp' && ports.cancelDeferredRouteChoice
          ? await ports.readSessionTarget(sessionId) : null;
        assertCurrent();
        if (bindModelGroupSession(sessionId, selection, pickedKey, undefined, bindOptions)) {
          if (current?.status === 'active' && current.model === model &&
              isSameAcpModelRoute(current, { agentKind, providerId, agentDeviceId })) {
            await ports.cancelDeferredRouteChoice?.(sessionId);
            assertCurrent();
          }
          ports.markPendingModelGroupPick?.(sessionId, pickedKey);
        }
        if (!agentDeviceId && ports.pinLocalSource) {
          await ports.pinLocalSource(sessionId, { providerId, ...(accountId ? { accountId } : {}) });
        }
      });
    },

    unbindSession(raw: unknown, assertLocal?: () => void, beforeMutation?: () => Promise<void>) {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      return detachSession(sessionIdOf(value), beforeMutation);
    },

    async getSessionBinding(raw: unknown, assertLocal?: () => void): Promise<ModelGroupSessionBindingView | null> {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const sessionId = sessionIdOf(value);
      await ports.runtime().refreshAutoModelGroupRoutes({ waitRemote: false });
      const entry = readModelGroupSessionBinding(sessionId);
      const saved = await ports.readSessionModelChoice?.(sessionId);
      if (saved?.choice.kind === 'manual') return null;
      if (saved?.choice.kind === 'applied' && !saved.choice.binding) return null;
      const applied = saved?.choice.kind === 'applied' ? saved.choice.binding : null;
      const current = await ports.readSessionTarget(sessionId);
      const pending = ports.readPendingSessionTarget?.(sessionId) ?? null;
      return projectModelGroupSessionBinding({
        binding: applied ? { ...applied, at: 0 } : entry,
        deferredRoute: saved?.choice.kind === 'route' ? saved.choice.selection : undefined,
        deferredEffort: saved?.choice.kind === 'route' ? saved.choice.options.effort : undefined,
        deferredFastMode: saved?.choice.kind === 'route' ? saved.choice.options.fastMode : undefined,
        config: readModelGroupsConfigForSelected(),
        current,
        pending,
      });
    },

    async switchOffer(raw: unknown, assertLocal?: () => void) {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      // providerGroupExhausted：新版控制端附带的只读事实(append-only，旧主机忽略)，只会让提议更保守。
      return ports.runtime().readModelGroupRecoveryOffer(sessionIdOf(value), undefined,
        value.providerGroupExhausted === true ? { providerGroupExhausted: true } : undefined);
    },

    async routeNote(raw: unknown, assertLocal?: () => void) {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const sessionId = sessionIdOf(value);
      const note = sanitizeModelGroupRouteNote(value.note);
      if (!note) throwIpcError('INVALID_PARAMS', 'model group route note is invalid');
      if (!(await acceptModelGroupRouteNote(ports.routeNotePorts, sessionId, note))) {
        throwIpcError('NOT_FOUND', 'session not found');
      }
    },

    decisions(assertLocal?: () => void) {
      assertLocalOnly(assertLocal);
      return readModelGroupDecisions();
    },
  };
}
