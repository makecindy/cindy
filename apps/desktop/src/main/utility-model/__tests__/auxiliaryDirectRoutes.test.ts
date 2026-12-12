import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider, type AgentKind } from '@cindy/model-providers';
import { buildTextOneshotPinOptions, decodeCatalogPin } from '../textOneshotPinOptions.js';
import { resolveDirectTextRoute } from '../directTextRoute.js';
import { normalizeAuxiliaryModelList } from '../../../shared/auxiliaryModelSettings.js';

const modelId = 'deepseek-v4.1-flash';
const preset = BUNDLED_CATALOG.presets!.find((entry) => entry.id === 'opencode-go')!;

function go(agents: AgentKind[] = ['claude-code', 'codex', 'pi'], enabled?: boolean) {
  return buildUserProvider({ id: 'go', name: 'OpenCode Go', runtimes: Object.fromEntries(
    agents.map((agent) => [agent, {
      ...preset.runtimes[agent], catalogPresetId: preset.id,
      models: [{ id: modelId, name: 'DeepSeek', ...(enabled !== undefined ? { defaultEnabled: enabled } : {}) }],
    }]),
  ) }, { presets: BUNDLED_CATALOG.presets });
}

describe('auxiliary direct HTTP admission', () => {
  it.each(['model', 'runtime'] as const)('does not bridge Google metadata with an explicit %s request path', (source) => {
    const preset = BUNDLED_CATALOG.presets!.find(entry => entry.id === 'google-gemini-api')!;
    const provider = buildUserProvider({ id: 'google-api', name: 'Google API', runtimes: {
      pi: { ...preset.runtimes.pi!, catalogPresetId: preset.id, models: [{ id: 'gemini-2.5-flash', name: 'Gemini', api: 'google-generative-ai' }] },
    } }, { presets: BUNDLED_CATALOG.presets });
    const model = provider.models.pi![0];
    if (source === 'model') model.route = {
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta', wireProtocol: 'google-generative-ai',
      requestPath: '/models/gemini-2.5-flash:generateContent',
    };
    else provider.routing.pi!.requestPath = '/models/gemini-2.5-flash:generateContent';
    const before = structuredClone(provider);
    expect(resolveDirectTextRoute(provider, 'pi', model)).toBeNull();
    expect(buildTextOneshotPinOptions({ ...BUNDLED_CATALOG, providers: [provider] }, undefined, undefined, () => true, 'auxiliary')).toEqual([]);
    expect(provider).toEqual(before);
  });

  it.each(['api', 'piApi', 'route'] as const)(
    'offers the Google Chat preset despite native catalog metadata (%s)', (field) => {
      const preset = BUNDLED_CATALOG.presets!.find(entry => entry.id === 'google-gemini-api')!;
      const provider = buildUserProvider({ id: 'google-api', name: 'Google API', runtimes: {
        pi: { ...preset.runtimes.pi!, catalogPresetId: preset.id, models: [{ id: 'gemini-2.5-flash', name: 'Gemini' }] },
      } }, { presets: BUNDLED_CATALOG.presets });
      const model = provider.models.pi![0];
      if (field === 'route') model.route = { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', wireProtocol: 'google-generative-ai' };
      else model[field] = 'google-generative-ai';
      const before = structuredClone(provider);
      expect(buildTextOneshotPinOptions({ ...BUNDLED_CATALOG, providers: [provider] }, undefined, undefined, () => true, 'auxiliary'))
        .toEqual([expect.objectContaining({ providerId: provider.id, modelId: model.id })]);
      expect(resolveDirectTextRoute(provider, 'pi', model)).toMatchObject({
        upstream: 'https://generativelanguage.googleapis.com/v1beta/openai', wireProtocol: 'openai-chat',
      });
      expect(provider).toEqual(before);
    },
  );

  it.each([['pi'], ['claude-code', 'codex', 'pi']] as AgentKind[][])(
    'offers Go Flash without enabling chat compatibility (%j)', (...agents) => {
      const provider = go(agents);
      const catalog = { ...BUNDLED_CATALOG, providers: [provider] };
      const before = structuredClone(provider);
      const options = buildTextOneshotPinOptions(catalog, undefined, undefined, () => true, 'auxiliary');
      expect(options).toHaveLength(agents.length);
      expect(options.every((option) => option.defaultEnabled)).toBe(true);
      expect(normalizeAuxiliaryModelList(options.map((option) => option.id))).toEqual(options.map((option) => option.id));
      expect(provider).toEqual(before);
      if (agents.includes('codex')) expect(provider.models.codex![0].defaultEnabled).toBe(false);
      for (const option of options) {
        expect(resolveDirectTextRoute(provider, option.agentKind, provider.models[option.agentKind]![0])).toMatchObject({
          upstream: 'https://opencode.ai/zen/go/v1', wireProtocol: 'openai-chat',
        });
      }
    },
  );

  it('preserves explicit model defaults, disable overrides, credentials and plugin admission', () => {
    const provider = go(['pi'], false);
    const catalog = { ...BUNDLED_CATALOG, providers: [provider] };
    expect(buildTextOneshotPinOptions(catalog, undefined, undefined, () => true, 'auxiliary')[0].defaultEnabled).toBe(false);
    expect(buildTextOneshotPinOptions(catalog, undefined, undefined, () => false, 'auxiliary')).toEqual([]);
    expect(buildTextOneshotPinOptions(catalog, { disabledModels: { [`${provider.id}:${modelId}`]: true } }, undefined, () => true, 'auxiliary')).toEqual([]);
    expect(buildTextOneshotPinOptions(catalog, { disabledProviders: { [provider.id]: true } }, undefined, () => true, 'auxiliary')).toEqual([]);
    expect(buildTextOneshotPinOptions(catalog, undefined)).toEqual([
      expect.objectContaining({ agentKind: 'pi', defaultEnabled: false }),
    ]);
    expect(decodeCatalogPin('cat:go:pi:deepseek-v4.1-flash')).toEqual({
      providerId: 'go', agentKind: 'pi', model: modelId,
    });
  });

  it.each(['google-generative-ai', 'bedrock-converse-stream', 'azure-openai-responses'] as const)(
    'does not offer unsupported SDK API %s even when the connection defaults to Chat', (api) => {
      const provider = go(['pi']);
      provider.models.pi![0].api = api;
      expect(buildTextOneshotPinOptions({ ...BUNDLED_CATALOG, providers: [provider] }, undefined, undefined, () => true, 'auxiliary')).toEqual([]);
    },
  );

  it.each([
    ['https://generativelanguage.googleapis.com/v1beta', undefined],
    ['https://generativelanguage.googleapis.com.example/v1beta/openai', undefined],
    ['https://generativelanguage.googleapis.com/v1beta/openai', 'https://proxy.example/v1beta'],
  ])('does not rewrite native Google or third-party endpoints (%s, %s)', (upstream, modelBase) => {
    const provider = go(['pi']);
    provider.routing.pi!.upstream = upstream;
    const model = provider.models.pi![0];
    model.api = 'google-generative-ai';
    model.route = { wireProtocol: 'google-generative-ai', baseUrl: modelBase ?? upstream };
    expect(resolveDirectTextRoute(provider, 'pi', model)).toBeNull();
  });

  it('pairs model protocol, address and path without inheriting the connection path', () => {
    const provider = go(['codex']);
    provider.routing.codex!.requestPath = '/old/chat';
    const model = provider.models.codex![0];
    model.api = 'anthropic-messages';
    model.route = { baseUrl: 'https://messages.example', wireProtocol: 'anthropic-messages', requestPath: '/tenant/messages' };
    expect(resolveDirectTextRoute(provider, 'codex', model)).toMatchObject({
      upstream: 'https://messages.example', wireProtocol: 'anthropic-messages', requestPath: '/tenant/messages',
    });
    delete model.route.requestPath;
    expect(resolveDirectTextRoute(provider, 'codex', model)?.requestPath).toBeUndefined();
  });

  it('inherits the connection path only while the effective address and protocol are unchanged', () => {
    const provider = go(['codex']);
    const routing = provider.routing.codex!;
    routing.requestPath = '/tenant/completions';
    const model = provider.models.codex![0];
    expect(model.route?.baseUrl).toBe(routing.upstream);
    expect(resolveDirectTextRoute(provider, 'codex', model)?.requestPath).toBe('/tenant/completions');
    model.route!.requestPath = '/model/completions';
    expect(resolveDirectTextRoute(provider, 'codex', model)?.requestPath).toBe('/model/completions');
    delete model.route!.requestPath;
    model.route!.baseUrl = 'https://other.example/v1';
    expect(resolveDirectTextRoute(provider, 'codex', model)?.requestPath).toBeUndefined();
    model.route!.baseUrl = routing.upstream;
    model.route!.wireProtocol = 'openai-responses';
    model.api = 'openai-responses';
    expect(resolveDirectTextRoute(provider, 'codex', model)?.requestPath).toBeUndefined();
  });
});
