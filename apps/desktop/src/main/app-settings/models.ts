import { manageAppPreferences } from './preferences.js';
import { isModelVisible, type AgentKind } from '@cindy/model-providers';
import type { AppModelsRequest } from '@cindy/mcps';
import { isBuiltinRefreshableProviderId } from '../../shared/providerModelRefresh.js';
import type { registerProviderHandlers } from '../maker-ipc/providerHandlers.js';
import { manageProviderConnection, type RequestProviderSecret } from './connections.js';
import { parseMediaInvocationGuide } from '../../shared/mediaInvocation.js';
import { getMediaGuide, fetchMediaInvocationGuide, localMediaGuides, MediaGuideCompatibilityError, resetExecutableMediaModelCache, supportsMediaCapability } from '../model-access/mediaModels.js';
import { providerMediaGuideOfficialOnly, providerMediaGuideScope, providerMediaGuideTarget } from '../cindy-media/providerMediaRuntime.js';
import { mediaGuideModel } from '../cindy-brain/customMediaConnection.js';
import { createLogger } from '../logger.js';
import { ServerApiError } from '../serverApiClient.desktop.js';
import { customRoutePluginEngineSelection, manageCustomRoutes, type CustomRouteSources } from './customRoutes.js';
import { fullModelCatalog, projectModelCatalog } from './modelCatalogProjection.js';

const log = createLogger('appSettings.models');
type Actions = ReturnType<typeof registerProviderHandlers>;
let actions: Actions | undefined;
type CatalogProviders = Awaited<ReturnType<Actions['list']>>['providers'];
function visibilityKey(target: { agent: string; providerId: string; modelId: string }): string {
  return `${target.agent}:${target.providerId}:${target.modelId}`;
}

function visibilityKeyIsUnambiguous(target: { providerId: string; modelId: string }): boolean {
  return !target.providerId.includes(':') && !target.modelId.includes(':');
}

export function configureModelSettingsActions(value: Actions): void { actions = value; }

export function broadcastModelSettingsChanged(): void { actions?.broadcastChanged?.(); }

export async function manageAppModels(input: AppModelsRequest, assertCurrent: () => Promise<void>,
  requestSecret: RequestProviderSecret = async () => { throw new Error('SECRET_INPUT_UNAVAILABLE'); }, signal?: AbortSignal,
  routeSources?: CustomRouteSources) {
  const deadline = Date.now() + 9 * 60_000;
  const assertWaiting = () => {
    signal?.throwIfAborted();
    if (input.operation === 'connection' && Date.now() >= deadline) throw new Error('MODEL_CONNECTION_EXPIRED');
  };
  assertWaiting();
  if (!actions) throw new Error('MODEL_SETTINGS_NOT_READY');
  const api = actions;
  await assertCurrent();
  const owner = api.owner();
  const guard = async () => {
    assertWaiting();
    await assertCurrent();
    assertWaiting();
    const current = api.owner();
    if (current.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration)
      throw new Error('OWNER_SCOPE_CHANGED');
  };
  if (input.operation === 'connection') return { scope: 'local', ...await manageProviderConnection(input.change, api.connections, guard,
    (name, endpoints) => requestSecret(name, endpoints, { signal, deadline })) };
  if (input.operation === 'customRoutes') {
    try {
      await routeSources?.refresh?.();
    } catch {
      if (input.change.action !== 'list' && input.change.action !== 'get') {
        await guard();
        return { ok: false, errorCode: 'ROUTE_CATALOG_UNAVAILABLE', message: '未能刷新路由目录，未保存任何改动。' };
      }
    }
    const selection = customRoutePluginEngineSelection(input.change);
    const [catalog, pluginEngines] = await Promise.all([
      api.list(false),
      selection === false || !routeSources?.pluginEngines
        ? null
        : routeSources.pluginEngines(selection),
    ]);
    await guard();
    return manageCustomRoutes(input.change, {
      providers: catalog.providers,
      pluginEngines,
      broadcastChanged: () => api.broadcastChanged?.(),
    });
  }
  if (input.operation === 'mediaGuide') {
    const { change } = input;
    if (input.target.providerId === 'xd') {
      if (change.action !== 'get') return { ok: false, errorCode: 'GUIDE_OVERRIDE_NOT_SUPPORTED',
        message: 'Cindy AI 只使用官方 Guide，不支持自定义覆盖；无需配置其他模型连接。' };
      const result = await fetchMediaInvocationGuide(input.target.modelId);
      await guard();
      return { scope: 'local', target: input.target, status: 'available', source: 'official', guide: result.guide, customRevision: null };
    }
    const target = providerMediaGuideTarget(input.target);
    if (providerMediaGuideOfficialOnly(target)) {
      if (change.action !== 'get') return { ok: false, errorCode: 'GUIDE_OVERRIDE_NOT_SUPPORTED',
        message: '企业下发的媒体模型只使用官方 Guide，不支持自定义覆盖；如需调整请联系企业管理员。' };
      let result: Awaited<ReturnType<typeof getMediaGuide>>;
      try {
        result = await getMediaGuide(target, 'official');
      } catch (error) {
        if (!(error instanceof ServerApiError) || error.code === 'EMPTY_RESPONSE') {
          log.warn('Enterprise official Guide lookup failed', error instanceof MediaGuideCompatibilityError ? error.code : 'GUIDE_ACCESS_FAILED');
        }
        return { ok: false, errorCode: 'GUIDE_ACCESS_FAILED', message: '该企业媒体模型的官方 Guide 查询失败，请稍后重试或联系企业管理员。' };
      } finally {
        await guard();
      }
      return { scope: 'local', target, customRevision: null,
        ...(result ? { status: 'available', source: 'official', guide: result.value }
          : { status: 'missing', errorCode: 'GUIDE_NOT_AVAILABLE', message: '该企业媒体模型的官方 Guide 暂不可用，请稍后重试或联系企业管理员。' }) };
    }
    const catalog = await api.list(false);
    await guard();
    const model = mediaGuideModel(catalog.providers.find(provider => provider.id === target.providerId), target);
    const connectionScope = providerMediaGuideScope(target);
    if (!model || !connectionScope) return { ok: false, errorCode: 'MEDIA_DECLARATION_REQUIRED',
      message: '先通过 configure_model_connection 为这个实际连接的型号声明 image_generation/video_generation 和 modalities。' };
    if (model.mode === 'audio_speech' && !('presetMedia' in model && model.presetMedia)) return { ok: false, errorCode: 'AUDIO_GUIDE_UNSUPPORTED',
      message: '自定义连接的配音型号只用于语音对话，media 工具不能调用；媒体配音目前只支持腾讯云 TokenHub 预设型号。' };
    try {
      if (change.action === 'get') {
        const result = await getMediaGuide(target, change.source);
        await guard();
        return { scope: 'local', target, customRevision: localMediaGuides.revision(target),
          ...(result ? { status: 'available', source: result.source, guide: result.value }
            : { status: 'missing', errorCode: 'GUIDE_NOT_AVAILABLE', message: '请用户提供接口文档、cURL 或提示，再通过 validate/save 补齐；不需要加载或重载。',
              example: { schemaVersion: 1, guideId: 'local-media', revision: 'draft', operations: [{
                capability: model.mode === 'video_generation' ? 'video.generate' : model.mode === 'audio_speech' ? 'audio.generate' : 'image.generate',
                request: { method: 'POST', path: '/replace-with-documented-path', bodyModelPath: ['model'], timeoutMs: 120000, maxRequestBytes: 33554432, maxResponseBytes: 33554432 },
                response: { mode: 'sync', media: [{ path: ['data', '*', 'url'], encoding: 'url', kind: model.mode === 'video_generation' ? 'video' : model.mode === 'audio_speech' ? 'audio' : 'image', allowedUrlHosts: [] }] },
                instructions: '按用户资料填写实际参数和结果结构；异步接口须声明 taskIdPath 及 poll。',
                exampleBody: { prompt: 'example' }, inputSchema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string', minLength: 1 } } },
              }] } }),
        };
      }
      if (change.action === 'clear') {
        await guard();
        if (providerMediaGuideScope(target) !== connectionScope) throw new Error('CONNECTION_CHANGED');
        localMediaGuides.clear(target, connectionScope, change.expectedRevision);
        resetExecutableMediaModelCache();
        return { scope: 'local', target, cleared: true, customRevision: null,
          message: '已清除自定义 Guide；之后 get/prepare 默认按官方 Guide 解析，已有调用快照不受影响。' };
      }
      const parsed = parseMediaInvocationGuide(change.guide, { strict: true });
      if (!parsed.ok) return { ok: false, errorCode: 'GUIDE_INVALID', message: parsed.error };
      if (Buffer.byteLength(JSON.stringify(parsed.value)) > 512 * 1024) return { ok: false, errorCode: 'GUIDE_TOO_LARGE' };
      const capabilityPrefix = model.mode === 'image_generation' ? 'image.' : model.mode === 'audio_speech' ? 'audio.' : 'video.';
      if (parsed.value.operations.some(operation => !operation.capability.startsWith(capabilityPrefix) ||
          (model.modalities && !supportsMediaCapability(model.modalities, operation.capability))))
        return { ok: false, errorCode: 'GUIDE_TARGET_MISMATCH', message: 'Guide 的操作超出这个实际连接声明的媒体能力，请先核对声明或接口资料。' };
      if (change.action === 'validate') return { scope: 'local', target, valid: true, capabilities: parsed.value.operations.map(operation => operation.capability) };
      await guard();
      if (providerMediaGuideScope(target) !== connectionScope) throw new Error('CONNECTION_CHANGED');
      const saved = localMediaGuides.save(target, connectionScope, parsed.value, change.expectedRevision, change.evidence);
      resetExecutableMediaModelCache();
      return { scope: 'local', target, saved: true, source: 'custom', customRevision: saved.guide.revision,
        guide: saved.guide, verification: 'not_called', message: '已保存。再次 get/prepare 即可使用；若原调用已经提交，新 prepare 传 source_invocation_id=原调用，再按 next_action 直接 request/poll 复用回执，不要重新生成。配置与调用仍走当前权限。' };
    } catch (error) {
      return { ok: false, errorCode: error instanceof Error && error.message === 'GUIDE_REVISION_CONFLICT' ? 'GUIDE_REVISION_CONFLICT' : 'GUIDE_ACCESS_FAILED',
        message: 'Guide 操作未完成，请重新 get 核对最新定义和连接；不要通过文件或原始 HTTP 绕过。' };
    }
  }
  if (input.operation === 'get') {
    const [context, imageInput, price] = await Promise.all([
      api.getContext(input.target), api.getImageInput(input.target), api.getPrice(input.target),
    ]);
    await guard();
    const catalog = await api.list(false);
    await guard();
    const model = catalog.providers.find(provider => provider.id === input.target.providerId)?.models[input.target.agent]?.find(model => model.id === input.target.modelId);
    const override = catalog.modelVisibilityOverrides[`${input.target.agent}:${input.target.providerId}:${input.target.modelId}`];
    return { scope: 'local', target: input.target, context, imageInput, price,
      reasoning: model && { value: model.reasoningOverride ?? null, efforts: model.efforts, thinkingToggle: model.thinkingToggle ?? false },
      visibility: { visible: isModelVisible(override, model?.defaultEnabled), customized: override !== undefined, disabled: model?.disabled === true } };

  }
  if (input.operation === 'set') {
    const { target, change } = input;
    await guard();
    let result: unknown;
    switch (change.setting) {
      case 'visible': {
        const catalog = await api.list(false);
        await guard();
        const provider = catalog.providers.find(entry => entry.id === target.providerId);
        const model = provider?.models[target.agent]?.find(model => model.id === target.modelId);
        const mediaEntry = !model && [...(provider?.imageModels ?? []), ...(provider?.videoModels ?? []),
          ...(provider?.audioModels ?? []), ...(provider?.evaluationModels ?? []),
          ...(provider?.embeddingModels ?? [])].some(entry => entry.id === target.modelId);
        if (!model && (change.value !== null || mediaEntry)) throw new Error('MODEL_NOT_IN_CATALOG');
        if (!model && catalog.modelVisibilityOverrides[visibilityKey(target)] === undefined) {
          throw new Error('MODEL_NOT_IN_CATALOG');
        }
        if (!model && !visibilityKeyIsUnambiguous(target)) {
          throw new Error('MODEL_NOT_IN_CATALOG');
        }
        await guard();
        const receipt = await manageAppPreferences('model-visibility', undefined, { target, visible: change.value, defaultEnabled: model?.defaultEnabled });
        if (!receipt.modelVisibility || (change.value === null
          ? receipt.modelVisibility.customized !== false
          : receipt.modelVisibility.visible !== change.value)) throw new Error('MODEL_VISIBILITY_NOT_CONFIRMED');
        result = receipt.modelVisibility;
        break;
      }
      case 'contextLimit': result = await api.setContext(target, change.value, owner); break;
      case 'compactionPercent': result = await api.setCompaction(target, change.value, owner); break;
      case 'reasoning': result = await api.setReasoning(target, change.value, owner); break;
      case 'imageInput': result = await api.setImageInput(target, change.value, owner); break;
      case 'price': result = change.value === null ? await api.resetPrice(target) : await api.setPrice(target, change.value); break;
    }
    await guard();
    return { scope: 'local', target, setting: change.setting, result };
  }
  if (input.operation === 'provider') {
    const change = input.change;
    await guard();
    if (change.action === 'visibility' || change.action === 'resetVisibility') {
      const known = (await api.list(false)).providers.some(provider => provider.id === change.providerId);
      await guard();
      if (!known) return { scope: 'local', ok: false, errorCode: 'PROVIDER_NOT_FOUND', message: '没有这个供应商，未做任何修改。请先用 list_model_providers 核对 providerId。' };
    }
    switch (change.action) {
      case 'subscriptionAccounts': {
        const { parseSubscriptionAccountCommand } = await import('../subscription-accounts/commands.js');
        const { executeSubscriptionAccountCommand } = await import('../subscription-accounts/service.js');
        await guard();
        const accounts = await executeSubscriptionAccountCommand(parseSubscriptionAccountCommand({ ...change.command, providerId: change.providerId }));
        await guard();
        return { scope: 'local', providerId: change.providerId, accounts };
      }
      case 'rename': case 'resetName': case 'remove': case 'restore': await api.presentation({ ...owner, ...change }); break;
      case 'order': await api.order({ ...owner, providerIds: change.providerIds }); break;
      case 'visibility': await api.visibility({ providerId: change.providerId, kind: change.modelIds ? 'model' : 'provider',
        disabled: change.disabled, ...(change.modelIds ? { modelIds: change.modelIds } : {}) }); break;
      case 'resetVisibility': await api.visibility({ providerId: change.providerId, kind: 'reset' }); break;
      case 'rediscover': {
        const connection = isBuiltinRefreshableProviderId(change.providerId)
          ? null : await api.connections.get(change.providerId);
        await guard();
        if (connection && !connection.auth?.native) {
          const agents = Object.keys(connection.runtimes) as AgentKind[];
          const connections: Array<Record<string, unknown>> = [];
          for (const agent of agents) connections.push({ agent, ...await manageProviderConnection(
            { action: 'refreshModels', providerId: change.providerId, agent }, api.connections, guard, async () => null) });
          if (!connections.length || connections.some(result => result.ok !== true))
            return { scope: 'local', ok: false, errorCode: 'MODEL_DISCOVERY_FAILED',
              message: '型号没有全部刷新成功；请按 connections 中每个 Agent 的结果说明，不要当作已更新。', connections };
          break;
        }
        const result = await api.rediscover(change.providerId);
        await guard();
        if (!result.ok) return { scope: 'local', ...('unsupported' in result
          ? { errorCode: 'MODEL_DISCOVERY_UNSUPPORTED', message: '没有执行刷新：找不到这个供应商，或它没有可刷新的型号列表。请先核对 providerId。' }
          : { errorCode: 'MODEL_DISCOVERY_FAILED', message: '没有取到新的型号列表；当前显示的仍是上次的结果。' }), ...result };
        break;
      }
    }
    await guard();
  }
  const state = await api.list(false);
  await guard();
  const providerId = input.operation === 'list' ? input.providerId
    : 'providerId' in input.change ? input.change.providerId : undefined;
  if (input.catalog === 'full') return { scope: 'local', ...fullModelCatalog(state, providerId) };
  return { scope: 'local', ...projectModelCatalog(state, input.operation === 'list' ? input : { providerId }, api.readContextLimits) };
}
