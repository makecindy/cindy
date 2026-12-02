/**
 * 进行中任务经智能路由切换/调档的会话应用编排（提取自 CCAgentSessionView，供单元回归直接验证）：
 * - 显式在合并行里调档(`context.taskEffort === true && context.effort`)时：
 *   1) 将 `taskEffort: true` 传给 `resolve` 与延迟暂存(`stage`)；
 *   2) 同 ACP 成员就地生效时向 `switchPlugin` 传 `{ taskChoice: true }`，并在 `bind` 上写 `{ taskEffort: true, taskEffortLevel }`；
 * - 普通点击模型行或路由行时保持 `bindOptions = { taskEffort: false }`，恢复路由默认。
 */
import { isSameAcpModelRoute } from '@cindy/maker-shared/model-route';
import type { AgentKind } from '@cindy/model-providers';

import type { Effort } from '@/lib/userPreferences.types';
import {
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
  type ModelGroupSelection,
} from '../../../shared/modelGroups';
import { isPluginEngineEffort, type PluginEngineEffort } from '../../../shared/pluginEngines';

export interface SessionModelGroupSwitchContext {
  effort?: string;
  fastMode?: true | 'ultrafast';
  taskEffort?: boolean;
}

export interface SessionModelGroupSwitchPorts {
  sessionId: string;
  currentSession: {
    remoteHostId?: string | null;
    agentKind?: string | null;
    providerId?: string | null;
    agentDeviceId?: string | null;
  } | null | undefined;
  /** 当前会话若挂着尚未落地的待切换路由，给出该路由选择；同条待切换路由就地调档时只原地更新暂存项，不重解析或改写运行中会话。 */
  pendingSelection?: ModelGroupSelection | null;
  /** 宿主确认该待切换路由具备可原子合并更新的持久化选择(deferredChoiceEditable === true)；缺失时(旧被控端或具体运行时意图)拒绝原地覆写。 */
  pendingSelectionEditable?: boolean;
  isNavigationCurrent(): boolean;
  resolve(
    selection: ModelGroupSelection,
    context: ModelGroupResolveRequest['context'] | undefined,
    sshHostId: string | undefined,
  ): Promise<ModelGroupResolveResult | null>;
  stage(
    selection: ModelGroupSelection,
    context: SessionModelGroupSwitchContext,
    options?: { updateExistingOnly?: boolean },
  ): Promise<boolean>;
  switchPlugin(
    selection: {
      providerId: string;
      modelId: string;
      deviceId?: string;
      effort?: PluginEngineEffort;
    },
    options: { alreadyLocked: true; taskChoice?: true },
  ): Promise<boolean>;
  pickBuiltIn(selection: {
    agent: AgentKind;
    providerId: string;
    modelId: string;
    effort?: Effort;
    fastMode?: boolean | 'ultrafast';
    agentDeviceId?: string | null;
  }): Promise<boolean>;
  bind(
    selection: ModelGroupSelection,
    result: ModelGroupResolveResult,
    options: { taskEffort: boolean; taskEffortLevel?: string },
  ): Promise<void>;
  onUnavailable?(groupName: string): void;
  onCommitted?(groupName: string, modelLabel: string): void;
}

function dbToMakerAgent(kind: 'cc' | 'codex' | 'pi'): AgentKind {
  return kind === 'cc' ? 'claude-code' : kind;
}

function isSameRouteSelection(a: ModelGroupSelection, b: ModelGroupSelection): boolean {
  return a.type === b.type && a.id === b.id && (a.deviceId ?? undefined) === (b.deviceId ?? undefined);
}

export async function executeSessionModelGroupSwitch(
  selection: ModelGroupSelection,
  context: SessionModelGroupSwitchContext | undefined,
  ports: SessionModelGroupSwitchPorts,
): Promise<boolean> {
  const sshHostId = ports.currentSession?.remoteHostId || undefined;
  const explicitTaskEffort = context?.taskEffort === true && !!context.effort;
  const clearTaskEffort = context?.taskEffort === false && !context.effort;
  if (
    (explicitTaskEffort || clearTaskEffort)
    && ports.pendingSelection
    && isSameRouteSelection(ports.pendingSelection, selection)
  ) {
    if (!ports.pendingSelectionEditable) return false;
    return ports.stage(
      selection,
      clearTaskEffort ? { taskEffort: false } : context,
      { updateExistingOnly: true },
    );
  }
  const resolveContext: ModelGroupResolveRequest['context'] | undefined = context
    ? {
        ...(context.effort ? { effort: context.effort } : {}),
        ...(context.fastMode ? { fastMode: context.fastMode } : {}),
        ...(explicitTaskEffort ? { taskEffort: true as const } : {}),
      }
    : undefined;
  const result = await ports.resolve(selection, resolveContext, sshHostId);
  if (!ports.isNavigationCurrent()) return false;
  if (!result || result.outcome !== 'routed') {
    if (result) ports.onUnavailable?.(result.groupName);
    return false;
  }
  if (
    result.supportsDeferredSessionSelection
    && !isSameAcpModelRoute(
      {
        agentKind: ports.currentSession?.agentKind,
        providerId: ports.currentSession?.providerId,
        agentDeviceId: ports.currentSession?.agentDeviceId,
      },
      result.route,
    )
  ) {
    const saved = await ports.stage(selection, context ?? {});
    if (!saved) ports.onUnavailable?.(result.groupName);
    else ports.onCommitted?.(result.groupName, `${result.modelName} · ${result.sourceName}`);
    return saved;
  }
  let applied: boolean;
  if (result.route.agentKind === 'acp') {
    applied = await ports.switchPlugin(
      {
        providerId: result.route.providerId,
        modelId: result.route.model,
        ...(result.route.agentDeviceId ? { deviceId: result.route.agentDeviceId } : {}),
        ...(isPluginEngineEffort(result.route.effort) ? { effort: result.route.effort } : {}),
      },
      { alreadyLocked: true, ...(explicitTaskEffort ? { taskChoice: true as const } : {}) },
    );
  } else {
    applied = await ports.pickBuiltIn({
      agent: dbToMakerAgent(result.route.agentKind),
      providerId: result.route.providerId,
      modelId: result.route.model,
      ...(result.route.effort ? { effort: result.route.effort as Effort } : {}),
      ...(result.route.fastMode !== undefined ? { fastMode: result.route.fastMode } : {}),
      ...(!sshHostId ? { agentDeviceId: result.route.agentDeviceId ?? null } : {}),
    });
  }
  if (!applied) return false;
  const bindOptions = explicitTaskEffort && context.effort
    ? { taskEffort: true, taskEffortLevel: context.effort }
    : { taskEffort: false };
  await ports.bind(selection, result, bindOptions);
  ports.onCommitted?.(result.groupName, `${result.modelName} · ${result.sourceName}`);
  return true;
}
