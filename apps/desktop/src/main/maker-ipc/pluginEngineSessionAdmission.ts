import { isSharedTaskPeer, parseProviderSharePeer } from '@cindy/device-link';
import { convergeFastMode, offersFastMode, type FastMode, type ModelSpeed } from '@cindy/maker-shared/agent-capabilities';
import { ACP_SPEED_UNAVAILABLE_CODE } from '@cindy/maker-shared/error-redaction';
import { pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import {
  isModelDisabled,
  isProviderDisabled,
  type ModelDisableOverrides,
} from '@cindy/model-providers';
import type { PluginHarness } from '../cindy-brain/pluginHarnesses.js';
import { isXaiSubscriptionProviderId } from '../maker-host/subscription-account-kind.js';
import type { SessionOpenBody } from '../localDb/sessionOpening.js';
import { SessionModelUnavailableError } from './sessionExecutionSelection.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineModelDisabled,
  isPluginEngineEffort,
  isPureHostRoutedPluginEngine,
  parseOfferedPluginEngines,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  supportsPluginEngineHostModel,
  supportsPluginEngineHostProvider,
  xaiSubscriptionModelAliases,
  type PluginEngineEffort,
  type PluginEngineModel,
  type PluginEnginePermissionModeId,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';

function pluginEngineSuspendedMessage(name: string): string {
  return `${name} 已在「设置 → 模型供应商」中停用。启用后才能用它运行任务。`;
}

function pluginEngineModelOffMessage(name: string): string {
  return `${name} 的这个模型已在「设置 → 模型供应商」中关闭。请重新选择模型。`;
}

function xdHostModelAliases(modelId: string): string[] {
  const trimmed = modelId.trim();
  const stripped = trimmed.startsWith('xd/') ? trimmed.slice('xd/'.length) : trimmed;
  return [...new Set([trimmed, stripped, `xd/${stripped}`])];
}

function admitPluginEngineFastMode(
  name: string,
  speeds: readonly ModelSpeed[] | undefined,
  requested: unknown,
  carried?: unknown,
): FastMode {
  if ((requested === true || requested === 'ultrafast') && !offersFastMode(speeds, requested)) {
    throwIpcError('INVALID_PARAMS', `${ACP_SPEED_UNAVAILABLE_CODE} ${name} 的这个模型不支持${requested === true ? '快速' : '超快'}档位。请重新选择速度。`);
  }
  return convergeFastMode(speeds, requested ?? carried);
}

export function assertStandardSpeedHonored(requested: unknown, admitted: FastMode): void {
  if (requested !== false || admitted === false) return;
  throwIpcError('INVALID_PARAMS', `${ACP_SPEED_UNAVAILABLE_CODE} 这个模型不支持标准档位。请重新选择速度。`);
}

export function pluginEngineSelectionSpeed(input: {
  selection: { fastMode: FastMode; taskChoice?: true } | undefined;
  stored: FastMode;
  sameModel: boolean;
  explicit: boolean | undefined;
}): { explicit: boolean; fastMode: FastMode } {
  const { selection, stored, sameModel } = input;
  if (!selection) return { explicit: false, fastMode: stored };
  if (input.explicit !== undefined) return { explicit: input.explicit, fastMode: selection.fastMode };
  if (selection.fastMode) return { explicit: !sameModel || selection.fastMode !== stored, fastMode: selection.fastMode };
  return { explicit: false, fastMode: selection.taskChoice && sameModel ? stored : false };
}

function assertHostRoutedModelEnabled(
  hostProviderId: string,
  modelId: string,
  hostModelAccess?: ModelDisableOverrides,
): void {
  if (!hostModelAccess) return;
  if (isProviderDisabled(hostModelAccess, hostProviderId)) {
    throw new SessionModelUnavailableError('所选模型供应商已在「设置 → 模型供应商」中停用。启用后才能用它运行任务。');
  }
  const modelIds = isXaiSubscriptionProviderId(hostProviderId)
    ? xaiSubscriptionModelAliases(modelId, hostProviderId)
    : hostProviderId === 'xd'
      ? xdHostModelAliases(modelId)
      : [modelId];
  for (const mid of modelIds) {
    if (isModelDisabled(hostModelAccess, hostProviderId, mid)) {
      throw new SessionModelUnavailableError('所选模型已在「设置 → 模型供应商」中关闭。请重新选择模型。');
    }
  }
}

export function admitPluginEngineSession(
  body: SessionOpenBody,
  harnesses: readonly PluginHarness[],
  modelsOf: (harness: PluginHarness, key: string) => readonly PluginEngineModel[],
  settingsOf?: (provider: Pick<PluginHarness, 'key'>) => {
    suspended?: boolean;
    disabledModels?: readonly string[];
    modelEfforts?: PluginEngineView['modelEfforts'];
  },
  isRemoteDisabled?: (deviceId: string, providerId: string) => boolean,
  hostModelAccess?: ModelDisableOverrides,
): SessionOpenBody {
  const key = pluginEngineKeyFromProviderId(body.providerId);
  if (!key) throw new Error('插件引擎任务缺少引擎标识。请在新建任务时重新选择插件引擎。');
  if (body.remoteHostId) {
    throw new Error('插件引擎不能在 SSH 工作区里运行。请在新建任务时选择本机或你的另一台电脑。');
  }
  if (typeof body.agentDeviceId === 'string' && body.agentDeviceId.trim()) {
    if (pluginEngineHostProviderIdFromProviderId(body.providerId)?.startsWith('byok-')) {
      throw new SessionModelUnavailableError('插件引擎的企业 BYOK 模型仅能在本机使用。');
    }
    return admitPluginEngineSessionElsewhere(body, isRemoteDisabled);
  }
  const harness = harnesses.find((item) => item.key === key.replace(/~[a-z0-9]{8}$/, ''));
  if (!harness) {
    throw new SessionModelUnavailableError('提供这个引擎的插件已停用或卸载。请在新建任务时重新选择模型。');
  }
  const settings = settingsOf?.({ key });
  const models = modelsOf(harness, key);
  const pureHostRouted = isPureHostRoutedPluginEngine({
    hostModelRouting: harness.hostModelRouting,
    boundByokModels: harness.boundByokModels,
    hostModelRoutingDeclared: harness.hostModelRoutingDeclared,
    standaloneProvider: harness.standaloneProvider,
    models,
    accounts: harness.accounts,
  });
  if (!pureHostRouted && settings?.suspended) {
    throw new SessionModelUnavailableError(pluginEngineSuspendedMessage(harness.name));
  }
  if (harness.availability.state === 'unavailable') {
    const hint = harness.availability.message?.trim();
    throw new SessionModelUnavailableError(hint ? `${harness.name} 当前不可用：${hint}` : `${harness.name} 当前不可用。`);
  }
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(body.providerId);
  if (hostProviderId) {
    if (!supportsPluginEngineHostProvider(harness, hostProviderId, isXaiSubscriptionProviderId)) {
      throw new SessionModelUnavailableError(`${harness.name} 不支持绑定 Cindy 模型供应商，请重新选择模型或引擎。`);
    }
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : '';
    if (!model || model === PLUGIN_ENGINE_DEFAULT_MODEL) {
      throw new SessionModelUnavailableError(`${harness.name} 需要指定具体模型才能使用 Cindy 供应商。`);
    }
    if (!supportsPluginEngineHostModel(harness, hostProviderId, model, isXaiSubscriptionProviderId)) throw new SessionModelUnavailableError("The selected model is not bound to this plugin engine.");
    assertHostRoutedModelEnabled(hostProviderId, model, hostModelAccess);
    const effort = isPluginEngineEffort(body.effort) ? body.effort : '';
    return { ...body, model, effort, fastMode: admitPluginEngineFastMode(harness.name, undefined, body.fastMode, body.carriedFastMode) };
  }
  if (harness.boundByokModels !== undefined) throw new SessionModelUnavailableError("This plugin engine requires its bound supplier.");
  const model = typeof body.model === 'string' && body.model.trim() ? body.model : PLUGIN_ENGINE_DEFAULT_MODEL;
  if (isPluginEngineModelDisabled(model, settings?.disabledModels)) throw new SessionModelUnavailableError(pluginEngineModelOffMessage(harness.name));
  const requested = body.effort;
  const listed = models.find((item) => item.id === model);
  const offered = listed?.efforts ?? [];
  const saved = settings?.modelEfforts?.[model];
  const effort = isPluginEngineEffort(requested) && offered.includes(requested) ? requested
    : saved && offered.includes(saved) ? saved : '';
  return { ...body, model, effort, fastMode: admitPluginEngineFastMode(harness.name, listed?.speeds, body.fastMode, body.carriedFastMode) };
}

export function isDisallowedPluginEngineDeviceId(deviceId: string | null | undefined): boolean {
  return Boolean(deviceId && (isSharedTaskPeer(deviceId) || parseProviderSharePeer(deviceId)));
}

function admitPluginEngineSessionElsewhere(
  body: SessionOpenBody,
  isRemoteDisabled?: (deviceId: string, providerId: string) => boolean,
): SessionOpenBody {
  if (typeof body.agentDeviceId === 'string' && isDisallowedPluginEngineDeviceId(body.agentDeviceId)) {
    throw new Error('无效的插件引擎运行位置。请重新选择插件引擎。');
  }
  if (
    typeof body.agentDeviceId === 'string'
    && typeof body.providerId === 'string'
    && !isProviderShareAgentDeviceId(body.agentDeviceId)
    && isRemoteDisabled?.(body.agentDeviceId, body.providerId)
  ) {
    throw new SessionModelUnavailableError(pluginEngineSuspendedMessage('该插件引擎'));
  }
  const model = typeof body.model === 'string' && body.model.trim() ? body.model : PLUGIN_ENGINE_DEFAULT_MODEL;
  return { ...body, model, effort: isPluginEngineEffort(body.effort) ? body.effort : '', fastMode: body.fastMode ?? body.carriedFastMode ?? false };
}

export interface PluginEngineSwitchTarget {
  model: string;
  effort: PluginEngineEffort | '';
  fastMode: FastMode;
  permissionMode: PluginEnginePermissionModeId;
  engineName: string;
}

export function admitDispatchedPluginEngineTarget(
  target: { providerId?: string | null; model?: string; effort?: unknown; fastMode?: unknown; carriedFastMode?: unknown; permissionMode?: string | null },
  engines: readonly PluginEngineView[],
  hostModelAccess?: ModelDisableOverrides,
): PluginEngineSwitchTarget {
  const model = target.model?.trim() || PLUGIN_ENGINE_DEFAULT_MODEL;
  const engine = engines.find(item => item.key === pluginEngineKeyFromProviderId(target.providerId));
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(target.providerId);
  if (hostProviderId) {
    if (!engine || !supportsPluginEngineHostProvider(engine, hostProviderId, isXaiSubscriptionProviderId)) {
      throw new Error('The selected plugin engine does not support host model routing');
    }
    if (model === PLUGIN_ENGINE_DEFAULT_MODEL) {
      throw new Error('Host-routed plugin engine requires a concrete model');
    }
  } else if (model !== PLUGIN_ENGINE_DEFAULT_MODEL && !engine?.models.some(item => item.id === model)) {
    throw new Error('The selected plugin engine does not offer this model');
  }
  return admitPluginEngineSwitchTarget({ ...target, model, providerId: target.providerId }, engines, hostModelAccess);
}

export async function admitRemotePluginEngineSwitchTarget(
  deps: {
    listEngines(deviceId: string): Promise<{ ok: boolean; result?: unknown }>;
    unreachableCode: 'PRECONDITION_FAILED' | 'REMOTE_AGENT_DEVICE_UNREACHABLE';
    readSuspended?(): (engine: PluginEngineView) => boolean;
  },
  deviceId: string,
  target: Parameters<typeof admitPluginEngineSwitchTarget>[0],
): Promise<PluginEngineSwitchTarget> {
  let reply: { ok: boolean; result?: unknown };
  try {
    reply = await deps.listEngines(deviceId);
  } catch {
    reply = { ok: false };
  }
  if (!reply.ok) throwIpcError(deps.unreachableCode, 'could not check the plugin engines on the selected computer');
  const suspended = deps.readSuspended?.();
  const engines = parseOfferedPluginEngines(reply.result)
    .map((engine) => suspended?.(engine) ? { ...engine, suspended: true as const } : engine);
  return admitPluginEngineSwitchTarget(target, engines);
}

export function admitPluginEngineSwitchTarget(
  target: { providerId: string | null | undefined; model: string; effort?: unknown; fastMode?: unknown; carriedFastMode?: unknown; permissionMode?: string | null },
  engines: readonly PluginEngineView[],
  hostModelAccess?: ModelDisableOverrides,
  localBoundSettingsOf?: (provider: Pick<PluginHarness, 'key'>) => { disabledModels?: readonly string[] },
): PluginEngineSwitchTarget {
  const key = pluginEngineKeyFromProviderId(target.providerId);
  if (!key) throw new Error('缺少插件引擎标识。请重新选择插件引擎。');
  const engine = engines.find((item) => item.key === key);
  if (!engine) throw new SessionModelUnavailableError('提供这个引擎的插件已停用或卸载。请重新选择模型。');
  if (engine.suspended) throw new SessionModelUnavailableError(pluginEngineSuspendedMessage(engine.name));
  if (engine.availability.state === 'unavailable') {
    const hint = engine.availability.message?.trim();
    throw new SessionModelUnavailableError(hint ? `${engine.name} 当前不可用：${hint}` : `${engine.name} 当前不可用。`);
  }
  const model = target.model.trim() ? target.model : PLUGIN_ENGINE_DEFAULT_MODEL;
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(target.providerId);
  if (hostProviderId) {
    if (!supportsPluginEngineHostProvider(engine, hostProviderId, isXaiSubscriptionProviderId)) {
      throw new SessionModelUnavailableError(`${engine.name} 不支持通过 Cindy 宿主模型供应商运行。请重新选择执行引擎。`);
    }
    if (model === PLUGIN_ENGINE_DEFAULT_MODEL) {
      throw new SessionModelUnavailableError(`使用 ${engine.name} 搭配宿主模型时必须指定具体模型。请重新选择模型。`);
    }
    if (!supportsPluginEngineHostModel(engine, hostProviderId, model, isXaiSubscriptionProviderId)) throw new SessionModelUnavailableError("The selected model is not bound to this plugin engine.");
    assertHostRoutedModelEnabled(hostProviderId, model.trim(), hostModelAccess);
    const permissionMode = resolvePermissionModeForOptions(
      target.permissionMode,
      engine.permissionModes.map((mode) => mode.id),
      engine.defaultPermissionMode,
    ) as PluginEnginePermissionModeId;
    return {
      model: model.trim(),
      effort: isPluginEngineEffort(target.effort) ? target.effort : '',
      fastMode: admitPluginEngineFastMode(engine.name, undefined, target.fastMode, target.carriedFastMode),
      permissionMode,
      engineName: engine.name,
    };
  }
  if (engine.boundByokModels !== undefined) throw new SessionModelUnavailableError("This plugin engine requires its bound supplier.");
  if (engine.disabledModels?.some((item) => item.id === model)) throw new SessionModelUnavailableError(pluginEngineModelOffMessage(engine.name));
  if (engine.defaultModelAllowed === false
    && (model === PLUGIN_ENGINE_DEFAULT_MODEL || !engine.models.some((item) => item.id === model))) {
    if (localBoundSettingsOf && model !== PLUGIN_ENGINE_DEFAULT_MODEL && !engine.models.length && !engine.disabledModels?.length) {
      const disabled = localBoundSettingsOf({ key }).disabledModels;
      if (disabled?.includes(model)) throw new SessionModelUnavailableError(pluginEngineModelOffMessage(engine.name));
      if (disabled?.length) {
        throwIpcError('MODEL_CATALOG_UNCONFIRMED', 'The model list could not be confirmed. The saved model selection has been kept.');
      }
    }
    throw new SessionModelUnavailableError(`${engine.name} 当前没有开放这个模型。请重新选择模型。`);
  }
  const listed = engine.models.find((item) => item.id === model);
  const offered = listed?.efforts ?? [];
  const saved = engine.modelEfforts?.[model];
  const effort = isPluginEngineEffort(target.effort) && offered.includes(target.effort) ? target.effort
    : saved && offered.includes(saved) ? saved : '';
  const permissionMode = resolvePermissionModeForOptions(
    target.permissionMode,
    engine.permissionModes.map((mode) => mode.id),
    engine.defaultPermissionMode,
  ) as PluginEnginePermissionModeId;
  const fastMode = admitPluginEngineFastMode(engine.name, listed?.speeds, target.fastMode, target.carriedFastMode);
  return { model, effort, fastMode, permissionMode, engineName: pluginEngineHarnessName(engine) };
}
