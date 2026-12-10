import type { ProviderView } from '@cindy/model-providers';
import { expect, it, vi } from 'vitest';
import { XdtHelperToolRegistry } from '../../../../../../packages/lizi-mcps/src/lizi_xdtHelperToolRegistry.js';
import { registerListAvailableModelsTool } from '../../../../../../packages/lizi-mcps/src/xdt-helper/list_available_models.js';
import { registerSendToSessionTool } from '../../../../../../packages/lizi-mcps/src/xdt-helper/send_to_session.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { readLocalTaskPluginEngines } from '../localTaskPluginEngineCatalog.js';
import { pluginEngineDescriptors } from '../pluginEnginesIpc.js';
import { resolveSendToSessionCreateRoute } from '../sendToSessionExecutionConfig.js';

const catalog = vi.hoisted(() => ({
  providers: vi.fn<() => Promise<ProviderView[]>>(),
  engines: vi.fn<() => PluginEngineView[]>(),
}));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({}));
vi.mock('../../maker-host/pluginEngineModelCache.js', () => ({}));
vi.mock('../pluginEnginesIpc.js', async importOriginal => ({
  ...await importOriginal<typeof import('../pluginEnginesIpc.js')>(),
  listPluginEngineViews: catalog.engines,
}));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders: catalog.providers }),
}));
vi.mock('../../maker-host/model-visibility-mirror.js', () => ({
  waitForModelVisibilityMirror: async () => {},
  getModelVisibilityOverride: () => undefined,
}));
vi.mock('../../appSessionState.js', () => ({
  isAppSessionBoundaryPending: () => false,
  activeOwnerScopeKey: () => 'owner',
}));

it('round-trips the local harness and host model through the companion tools and rechecks the catalog on create', async () => {
  const engine: PluginEngineView = {
    key: 'demo:grok', providerId: 'acp-plugin:demo:grok', name: 'Grok', ghostId: 'demo', harnessId: 'grok',
    availability: { state: 'available' }, models: [], permissionModes: [], defaultPermissionMode: 'ask',
    hostModelRouting: { protocols: ['openai-responses'], providers: ['xai'] },
  };
  const provider: ProviderView = {
    name: 'xAI', id: 'xai', source: 'builtin', connected: true, auth: { method: 'oauth', native: 'xai' }, agents: ['codex'],
    routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
    models: { codex: [{ id: 'grok-4', name: 'Grok 4', contextWindow: 128_000, status: 'active', mode: 'chat', defaultEnabled: true,
      efforts: ['low', 'high'], defaultEffort: 'low' }] },
  };
  catalog.engines.mockReturnValue([engine]);
  catalog.providers.mockResolvedValue([provider]);
  const unavailable = async (): Promise<never> => { throw new Error('Unexpected routing lookup'); };
  const registry = new XdtHelperToolRegistry();
  registerListAvailableModelsTool(registry, {
    listAvailableModels: async () => ({ ok: true, pluginEngines: pluginEngineDescriptors(await readLocalTaskPluginEngines()) }),
  });
  registerSendToSessionTool(registry, {
    getSessionContext: () => ({ sessionId: 'companion', agentKind: 'codex', workingDir: '.' }),
    sendToSession: async ({ agentKind, providerId, model, effort, fast, agentDeviceId }) => {
      const result = await resolveSendToSessionCreateRoute({
        source: { agentKind: 'codex', model: 'source', fastMode: false, permissionMode: 'ask' },
        sourceAgentDeviceId: null, sourceIsSsh: false, requestedAgentDeviceId: agentDeviceId,
        overrides: { agentKind, providerId, model, effort, fastMode: fast },
      }, {
        isSelfDeviceId: () => false, readLocalRouting: unavailable, readDeviceRouting: unavailable,
        readLocalPluginEngines: readLocalTaskPluginEngines,
      });
      if (!result.ok) return result;
      return { ok: true, ...result.config, targetSessionId: 'new-task', wakeKind: 'created',
        targetTitle: null, targetLastUserSendAt: null, providerDeviceId: result.agentDeviceId };
    },
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await registry.call(name, args);
    const block = result.content[0];
    if (block?.type !== 'text') throw new Error('Expected text receipt');
    return JSON.parse(block.text);
  };
  const listed = await call('list_available_models', { agent: 'acp', provider_device_id: 'local' });
  expect(listed.plugin_engines).toEqual([expect.objectContaining({
    provider_id: 'acp-plugin:demo:grok@xai', available: true,
    models: [{ id: 'grok-4', label: 'Grok 4', efforts: ['low', 'high'] }],
  })]);
  const [route] = listed.plugin_engines;
  const request = { message: 'hello', agent_kind: 'acp', provider_id: route.provider_id,
    model: route.models[0].id, effort: 'high', provider_device_id: 'local' };
  expect(await call('send_to_session', request)).toMatchObject({
    ok: true, agent_kind: 'acp', provider_id: route.provider_id, model: request.model, effort: 'high', provider_device_id: 'local',
  });
  for (const override of [{ model: 'default' }, { model: 'missing' }, { provider_id: engine.providerId },
    { provider_id: 'acp-plugin:demo:grok@other' }, { effort: 'max' }, { provider_device_id: 'other-device' }]) {
    expect(await call('send_to_session', { ...request, ...override })).toMatchObject({ ok: false });
  }
  for (const change of [{ connected: false }, { suspended: true },
    { models: { codex: provider.models.codex!.map(model => ({ ...model, defaultEnabled: false })) } }]) {
    catalog.providers.mockResolvedValue([{ ...provider, ...change }]);
    expect(await call('list_available_models', { agent: 'acp' })).toMatchObject({ plugin_engines: [] });
    expect(await call('send_to_session', request)).toMatchObject({ ok: false });
  }
  catalog.providers.mockResolvedValue([provider]);
  for (const change of [{ suspended: true as const }, { hostModelRouting: { protocols: ['anthropic-messages' as const] } }]) {
    catalog.engines.mockReturnValue([{ ...engine, ...change }]);
    expect(await call('list_available_models', { agent: 'acp' })).toMatchObject({ plugin_engines: [] });
    expect(await call('send_to_session', request)).toMatchObject({ ok: false });
  }
});
