import { BUNDLED_CATALOG, buildRegistry, type ModelDisableOverrides } from '@cindy/model-providers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry } from '../../../../../../packages/lizi-mcps/src/lizi_xdtHelperToolRegistry.js';
import { registerListAvailableModelsTool } from '../../../../../../packages/lizi-mcps/src/xdt-helper/list_available_models.js';
import { registerSendToSessionTool } from '../../../../../../packages/lizi-mcps/src/xdt-helper/send_to_session.js';
import type { PluginHarness } from '../../cindy-brain/pluginHarnesses.js';
import type { SessionOpenBody } from '../../localDb/sessionOpening.js';
import { admitPluginEngineSession } from '../pluginEngineSessionAdmission.js';
import { resolveSendToSessionCreateRoute } from '../sendToSessionExecutionConfig.js';

const host = vi.hoisted(() => ({ harnesses: [] as PluginHarness[] }));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/unused-host-routed-companion-test' } }));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({
  getPluginHarnessRegistry: () => ({ list: () => host.harnesses, onChange: () => () => {} }),
  requestPluginHarnessRefresh: () => {},
  readPluginHarnessUsage: () => null,
}));
vi.mock('../../maker-host/pluginEngineModelCache.js', () => ({
  getCachedPluginHarnessModels: () => [],
  getReportedPluginEngineModelDetails: () => [],
  onPluginHarnessModelsChanged: () => () => {},
  onReportedPluginEngineModelDetailsChanged: () => () => {},
}));

import {
  listPluginEngineViews,
  pluginEngineDescriptors,
  pluginEngineModelsOf,
  pluginEngineSettingsOf,
} from '../pluginEnginesIpc.js';

const GROK_KEY = '_root__grok-acp:grok';
const DSH_KEY = '_ns__local__dsh-acp:dsh';

const grokHarness = (): PluginHarness => ({
  key: GROK_KEY,
  ghostId: '_root__grok-acp',
  harnessId: 'grok',
  name: 'Grok Harness',
  protocol: 'acp',
  availability: { state: 'available', version: '0.1.0' },
  hostModelRouting: { protocols: ['openai-responses'], providers: ['xai'] },
  hostModelRoutingDeclared: true,
});

const standaloneHarness = (): PluginHarness => ({
  key: DSH_KEY,
  ghostId: '_ns__local__dsh-acp',
  harnessId: 'dsh',
  name: 'DeepSeek Harness',
  protocol: 'acp',
  availability: { state: 'available', version: '0.2.2' },
  models: [
    { id: 'deepseek-v4', name: 'DeepSeek-V4-Pro', efforts: ['low', 'high'], defaultEffort: 'high' },
  ],
});

function parseMcpPayload(result: { content: Array<{ type: string; text?: string }> }) {
  const [block] = result.content;
  if (!block || block.type !== 'text' || typeof block.text !== 'string') {
    throw new Error('Expected first MCP content block to be text');
  }
  return JSON.parse(block.text) as {
    ok: boolean;
    plugin_engines?: Array<{
      provider_id: string;
      name: string;
      available: boolean;
      models: Array<{ id: string; label: string; efforts?: string[] }>;
    }>;
  };
}

function makeDeps(connected: Record<string, boolean>, hostModelAccess: ModelDisableOverrides = {}) {
  const providers = buildRegistry(BUNDLED_CATALOG, connected, {}, hostModelAccess);
  return {
    providers,
    hostModelAccess,
    routeDeps: {
      isSelfDeviceId: (deviceId: string) => deviceId === 'self-device',
      readLocalRouting: vi.fn(async () => ({
        availableModels: [],
        providerRouting: {
          availability: { 'claude-code': [], codex: [], pi: [] },
          resolveDefaultProviderIdForModel: () => null,
        },
        hasCindyAiApiKey: false,
      })),
      readDeviceRouting: vi.fn(async () => ({
        availableModels: [],
        providerRouting: {
          availability: { 'claude-code': [], codex: [], pi: [] },
          resolveDefaultProviderIdForModel: () => null,
        },
        hasCindyAiApiKey: false,
      })),
      readLocalPluginEngines: () => listPluginEngineViews(),
      readLocalHostModelCatalog: async () => ({ providers, hostModelAccess }),
      readDevicePluginEngines: async () => [],
    },
  };
}

afterEach(() => {
  host.harnesses = [];
});

describe('local companion host-routed plugin harness dispatch (#17572)', () => {
  it('discovers Grok Harness on local xAI via list_available_models, resolves send_to_session config, and admits session while keeping standalone descriptors pure (#16064)', async () => {
    host.harnesses = [standaloneHarness(), grokHarness()];
    const env = makeDeps({ xai: true, openai: true });

    expect(pluginEngineDescriptors().map((item) => item.providerId)).toEqual([`acp-plugin:${DSH_KEY}`]);

    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, {
      listAvailableModels: async () => ({
        ok: true,
        agentDeviceId: null,
        pluginEngines: pluginEngineDescriptors(listPluginEngineViews(), {
          hostModelCatalog: {
            providers: env.providers,
            hostModelAccess: env.hostModelAccess,
          },
        }),
      }),
    });

    const payload = parseMcpPayload(await registry.call('list_available_models', { agent: 'acp' }));
    expect(payload.ok).toBe(true);
    const grokEntry = payload.plugin_engines?.find((item) => item.provider_id === `acp-plugin:${GROK_KEY}@xai`);
    expect(grokEntry).toBeDefined();
    expect(grokEntry!.available).toBe(true);
    expect(grokEntry!.models.some((model) => model.id === 'default')).toBe(false);
    const grokModel = grokEntry!.models.find((model) => model.id === 'grok-4.7');
    expect(grokModel).toBeDefined();
    expect(grokModel!.efforts).toContain('high');

    const resolved = await resolveSendToSessionCreateRoute({
      source: {
        agentKind: 'claude-code',
        model: 'claude-opus-5',
        effort: 'high',
        fastMode: false,
        providerId: 'anthropic',
      },
      sourceAgentDeviceId: null,
      sourceIsSsh: false,
      overrides: {
        agentKind: 'acp',
        providerId: grokEntry!.provider_id,
        model: grokModel!.id,
        effort: 'high',
      },
    }, env.routeDeps);
    expect(resolved).toEqual({
      ok: true,
      agentDeviceId: null,
      config: {
        agentKind: 'acp',
        providerId: `acp-plugin:${GROK_KEY}@xai`,
        model: 'grok-4.7',
        effort: 'high',
        fastMode: false,
      },
    });
    if (!resolved.ok) throw new Error(resolved.message);

    const openBody: SessionOpenBody = {
      agentKind: 'acp' as unknown as SessionOpenBody['agentKind'],
      providerId: resolved.config.providerId ?? undefined,
      model: resolved.config.model,
      effort: resolved.config.effort ?? '',
      permissionMode: 'ask',
      fastMode: false,
      workspaceKind: 'dialogue',
    };
    const admitted = admitPluginEngineSession(
      openBody,
      host.harnesses,
      pluginEngineModelsOf,
      pluginEngineSettingsOf,
      undefined,
      env.hostModelAccess,
    );
    expect(admitted).toMatchObject({
      agentKind: 'acp',
      providerId: `acp-plugin:${GROK_KEY}@xai`,
      model: 'grok-4.7',
      effort: 'high',
      fastMode: false,
    });

    const standaloneEntry = payload.plugin_engines?.find((item) => item.provider_id === `acp-plugin:${DSH_KEY}`);
    expect(standaloneEntry?.models.map((model) => model.id)).toContain('default');
    const standaloneResolved = await resolveSendToSessionCreateRoute({
      source: {
        agentKind: 'claude-code',
        model: 'claude-opus-5',
        fastMode: false,
        providerId: 'anthropic',
      },
      sourceAgentDeviceId: null,
      sourceIsSsh: false,
      overrides: {
        agentKind: 'acp',
        providerId: standaloneEntry!.provider_id,
        model: 'default',
      },
    }, env.routeDeps);
    expect(standaloneResolved).toMatchObject({
      ok: true,
      config: {
        agentKind: 'acp',
        providerId: `acp-plugin:${DSH_KEY}`,
        model: 'default',
        fastMode: false,
      },
    });
  });

  it('rejects disabled/disconnected/incompatible host routes and default model across discovery, config resolution, and admission', async () => {
    host.harnesses = [grokHarness()];

    const disabledEnv = makeDeps({ xai: true }, { disabledProviders: { xai: true } });
    expect(pluginEngineDescriptors(listPluginEngineViews(), {
      hostModelCatalog: { providers: disabledEnv.providers, hostModelAccess: disabledEnv.hostModelAccess },
    })).toEqual([]);
    expect(await resolveSendToSessionCreateRoute({
      source: { agentKind: 'claude-code', model: 'claude-opus-5', fastMode: false },
      sourceAgentDeviceId: null,
      sourceIsSsh: false,
      overrides: { agentKind: 'acp', providerId: `acp-plugin:${GROK_KEY}@xai`, model: 'grok-4.7' },
    }, disabledEnv.routeDeps)).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });

    const modelOffEnv = makeDeps({ xai: true }, { disabledModels: { 'xai:xai/grok-4.7': true } });
    const discoveredModelOff = pluginEngineDescriptors(listPluginEngineViews(), {
      hostModelCatalog: { providers: modelOffEnv.providers, hostModelAccess: modelOffEnv.hostModelAccess },
    });
    expect(discoveredModelOff[0]?.models.some((model) => model.id === 'grok-4.7')).toBe(false);
    expect(await resolveSendToSessionCreateRoute({
      source: { agentKind: 'claude-code', model: 'claude-opus-5', fastMode: false },
      sourceAgentDeviceId: null,
      sourceIsSsh: false,
      overrides: { agentKind: 'acp', providerId: `acp-plugin:${GROK_KEY}@xai`, model: 'grok-4.7' },
    }, modelOffEnv.routeDeps)).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });

    const enabledEnv = makeDeps({ xai: true, openai: true });
    expect(await resolveSendToSessionCreateRoute({
      source: { agentKind: 'claude-code', model: 'claude-opus-5', fastMode: false },
      sourceAgentDeviceId: null,
      sourceIsSsh: false,
      overrides: { agentKind: 'acp', providerId: `acp-plugin:${GROK_KEY}@xai`, model: 'default' },
    }, enabledEnv.routeDeps)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(await resolveSendToSessionCreateRoute({
      source: { agentKind: 'claude-code', model: 'claude-opus-5', fastMode: false },
      sourceAgentDeviceId: null,
      sourceIsSsh: false,
      overrides: { agentKind: 'acp', providerId: `acp-plugin:${GROK_KEY}@openai`, model: 'gpt-5.6-sol' },
    }, enabledEnv.routeDeps)).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
  });

  it('passes discovered host-routed provider_id and model from list_available_models verbatim through send_to_session MCP tool while keeping non-opted-in remote descriptors pure', async () => {
    host.harnesses = [standaloneHarness(), grokHarness()];
    const env = makeDeps({ xai: true });

    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, {
      listAvailableModels: async ({ agentDeviceId }) => ({
        ok: true,
        agentDeviceId: agentDeviceId ?? null,
        pluginEngines: agentDeviceId
          ? pluginEngineDescriptors(listPluginEngineViews())
          : pluginEngineDescriptors(listPluginEngineViews(), {
              hostModelCatalog: {
                providers: env.providers,
                hostModelAccess: env.hostModelAccess,
              },
            }),
      }),
    });
    const admittedBodies: SessionOpenBody[] = [];
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({
        sessionId: 'companion-1',
        agentKind: 'claude-code',
        workingDir: '/tmp/wd',
      }),
      sendToSession: async (request) => {
        const resolved = await resolveSendToSessionCreateRoute({
          source: {
            agentKind: 'claude-code',
            model: 'claude-opus-5',
            effort: 'high',
            fastMode: false,
            providerId: 'anthropic',
          },
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
          ...(request.agentDeviceId !== undefined ? { requestedAgentDeviceId: request.agentDeviceId } : {}),
          overrides: {
            ...(request.agentKind ? { agentKind: request.agentKind } : {}),
            ...(request.providerId ? { providerId: request.providerId } : {}),
            ...(request.model ? { model: request.model } : {}),
            ...(request.effort ? { effort: request.effort } : {}),
          },
        }, env.routeDeps);
        if (!resolved.ok) {
          return { ok: false, errorCode: resolved.errorCode, message: resolved.message };
        }
        const admitted = admitPluginEngineSession(
          {
            agentKind: 'acp' as unknown as SessionOpenBody['agentKind'],
            providerId: resolved.config.providerId ?? undefined,
            model: resolved.config.model,
            effort: resolved.config.effort ?? '',
            permissionMode: 'ask',
            fastMode: false,
            workspaceKind: 'dialogue',
          },
          host.harnesses,
          pluginEngineModelsOf,
          pluginEngineSettingsOf,
          undefined,
          env.hostModelAccess,
        );
        admittedBodies.push(admitted);
        return {
          ok: true,
          targetSessionId: 'grok-task-1',
          agentKind: 'acp',
          wakeKind: 'created',
          targetTitle: 'Grok OK check',
          targetLastUserSendAt: null,
          model: admitted.model,
          providerId: admitted.providerId ?? null,
          effort: resolved.config.effort ?? null,
        };
      },
    });

    const remotePayload = parseMcpPayload(await registry.call('list_available_models', {
      agent: 'acp',
      provider_device_id: 'remote-mac',
    }));
    expect(remotePayload.plugin_engines?.map((item) => item.provider_id)).toEqual([`acp-plugin:${DSH_KEY}`]);

    const localPayload = parseMcpPayload(await registry.call('list_available_models', { agent: 'acp' }));
    const grokEntry = localPayload.plugin_engines?.find((item) => item.provider_id === `acp-plugin:${GROK_KEY}@xai`);
    expect(grokEntry).toBeDefined();
    const grokModel = grokEntry!.models.find((model) => model.id === 'grok-4.7');
    expect(grokModel).toBeDefined();

    const sendRaw = await registry.call('send_to_session', {
      message: '只回复 OK',
      agent_kind: 'acp',
      provider_id: grokEntry!.provider_id,
      model: grokModel!.id,
      effort: 'high',
    });
    const sendPayload = JSON.parse((sendRaw.content[0] as { text: string }).text) as {
      ok: boolean;
      target_session_id?: string;
      agent_kind?: string;
    };
    expect(sendPayload).toMatchObject({
      ok: true,
      target_session_id: 'grok-task-1',
      agent_kind: 'acp',
    });
    expect(admittedBodies).toEqual([
      expect.objectContaining({
        agentKind: 'acp',
        providerId: `acp-plugin:${GROK_KEY}@xai`,
        model: 'grok-4.7',
        effort: 'high',
        fastMode: false,
      }),
    ]);

    const defaultRejectRaw = await registry.call('send_to_session', {
      message: '只回复 OK',
      agent_kind: 'acp',
      provider_id: grokEntry!.provider_id,
      model: 'default',
    });
    expect(JSON.parse((defaultRejectRaw.content[0] as { text: string }).text)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_ARGS',
    });
  });

  it('does not advertise or dispatch built-in xAI routes for anthropic-messages-only harnesses lacking openai-responses', async () => {
    const anthropicOnlyHarness: PluginHarness = {
      key: '_root__claude-acp:claude',
      ghostId: '_root__claude-acp',
      harnessId: 'claude',
      name: 'Claude Messages Harness',
      protocol: 'acp',
      availability: { state: 'available', version: '0.1.0' },
      hostModelRouting: { protocols: ['anthropic-messages'] },
      hostModelRoutingDeclared: true,
    };
    host.harnesses = [grokHarness(), anthropicOnlyHarness];
    const env = makeDeps({ xai: true });

    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, {
      listAvailableModels: async () => ({
        ok: true,
        agentDeviceId: null,
        pluginEngines: pluginEngineDescriptors(listPluginEngineViews(), {
          hostModelCatalog: {
            providers: env.providers,
            hostModelAccess: env.hostModelAccess,
          },
        }),
      }),
    });

    const payload = parseMcpPayload(await registry.call('list_available_models', { agent: 'acp' }));
    expect(payload.plugin_engines?.map((item) => item.provider_id)).toEqual([`acp-plugin:${GROK_KEY}@xai`]);

    expect(await resolveSendToSessionCreateRoute({
      source: { agentKind: 'claude-code', model: 'claude-opus-5', fastMode: false },
      sourceAgentDeviceId: null,
      sourceIsSsh: false,
      overrides: {
        agentKind: 'acp',
        providerId: 'acp-plugin:_root__claude-acp:claude@xai',
        model: 'xai/grok-4.7',
      },
    }, env.routeDeps)).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
  });
});
