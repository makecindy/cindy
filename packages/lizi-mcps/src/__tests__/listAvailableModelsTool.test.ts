import { describe, expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { XdtHelperToolResult } from '../lizi_xdtHelperToolRegistry.js';
import { registerListAvailableModelsTool } from '../xdt-helper/list_available_models.js';

function parse(result: XdtHelperToolResult) {
  const [block] = result.content;
  if (block?.type !== 'text') throw new Error('Expected first MCP content block to be text');
  return JSON.parse(block.text);
}

describe('list_available_models tool', () => {
  it('keeps compact account data off the plugin and unscoped surfaces', async () => {
    for (const context of [{}, { sessionId: 'task', hostCaller: { kind: 'plugin' } }]) {
      const registry = new XdtHelperToolRegistry();
      const listAvailableModels = vi.fn();
      registerListAvailableModelsTool(registry, { getSessionContext: () => context, listAvailableModels });
      expect(parse(await registry.call('list_available_models', { query: 'neon' }))).toMatchObject({
        ok: false, errorCode: 'PERMISSION_DENIED',
      });
      expect(listAvailableModels).not.toHaveBeenCalled();
    }
  });

  it('passes the caller and bounded activity options without serializing the raw directory', async () => {
    const registry = new XdtHelperToolRegistry();
    const listAvailableModels = vi.fn(async () => ({ ok: true as const, overview: { choices: [] },
      codex: [{ id: 'other', label: 'Other' }] }));
    registerListAvailableModelsTool(registry, { getSessionContext: () => ({ sessionId: 'ordinary' }), listAvailableModels });
    expect(parse(await registry.call('list_available_models', { query: ' neon ', scenario: 'project' })))
      .toEqual({ ok: true, choices: [] });
    expect(listAvailableModels).toHaveBeenCalledWith({ callerSessionId: 'ordinary', agent: undefined,
      overview: { query: 'neon', scenario: 'project', days: 7, offset: 0 } });
  });

  it.each([['execution_device_id', 'agent_device_id'], ['device', 'provider_device_id']])('forwards locations via %s/%s and preserves version errors', async (workKey, modelKey) => {
    const listAvailableModels = vi.fn(async () => ({ ok: false as const,
      errorCode: 'UNSUPPORTED_CAPABILITY', message: 'update work host' }));
    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, {
      getSessionContext: () => ({ sessionId: 'lead-1' }), listAvailableModels,
    });
    const result = parse(await registry.call('list_available_models', {
      [workKey]: 'worker-pc', [modelKey]: 'model-pc', agent: 'codex',
    }));
    expect(listAvailableModels).toHaveBeenCalledWith({ callerSessionId: 'lead-1',
      executionDeviceId: 'worker-pc', agentDeviceId: 'model-pc', agent: 'codex' });
    expect(result).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  });
  it('returns provider-aware routes without removing the existing model fields', async () => {
    const listAvailableModels = vi.fn(async () => ({
      ok: true as const,
      codex: [{
        id: 'deepseek/deepseek-v4-pro',
        label: 'DeepSeek V4 Pro',
        providers: [{ id: 'xd', name: 'XD Gateway' }],
        defaultProviderId: 'xd',
      }],
    }));
    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, { listAvailableModels });

    const result = parse(await registry.call('list_available_models', { agent: 'codex' }));

    expect(result.codex).toEqual([{
      id: 'deepseek/deepseek-v4-pro',
      label: 'DeepSeek V4 Pro',
      tier: 'standard',
      providers: [{ provider_id: 'xd', provider_name: 'XD Gateway' }],
      default_provider_id: 'xd',
    }]);
    expect(listAvailableModels).toHaveBeenCalledWith({ agent: 'codex' });
  });

  it('preserves per-provider Pi membership evidence without exposing other host metadata', async () => {
    const listAvailableModels = vi.fn(async () => ({
      ok: true as const,
      agentDeviceId: 'model-pc',
      pi: [{
        id: 'chatgpt/gpt-5.4-mini', label: 'GPT-5.4 Mini', defaultProviderId: 'account-a',
        providers: [
          { id: 'account-a', name: 'Account A', modelDetails: {
            membershipSource: 'public-catalog' as const,
            route: { baseUrl: 'https://private.invalid' },
          } },
          { id: 'account-b', name: 'Account B', modelDetails: { membershipSource: 'account-catalog' as const } },
          { id: 'manual', name: 'Manual', modelDetails: { membershipSource: 'user-configured' as const } },
          { id: 'legacy', name: 'Legacy' },
          { id: 'unknown', name: 'Unknown', modelDetails: { membershipSource: 'future-value' as 'public-catalog' } },
        ],
      }, {
        id: 'chatgpt/gpt-6.2-sol', label: 'GPT-6.2 Sol', defaultProviderId: 'account-a',
        providers: [{ id: 'account-a', name: 'Account A', modelDetails: { membershipSource: 'account-catalog' as const } }],
      }, {
        id: 'chatgpt/hidden-manual', label: 'Manual model', defaultProviderId: 'account-a',
        providers: [{ id: 'account-a', name: 'Account A', modelDetails: { membershipSource: 'user-configured' as const } }],
      }],
    }));
    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, { listAvailableModels });

    const result = parse(await registry.call('list_available_models', { agent: 'pi', provider_device_id: 'model-pc' }));

    expect(result.provider_device_id).toBe('model-pc');
    expect(result.pi).toEqual([{
      id: 'chatgpt/gpt-5.4-mini', label: 'GPT-5.4 Mini', tier: 'standard', default_provider_id: 'account-a',
      providers: [
        { provider_id: 'account-a', provider_name: 'Account A', membership_source: 'public-catalog' },
        { provider_id: 'account-b', provider_name: 'Account B', membership_source: 'account-catalog' },
        { provider_id: 'manual', provider_name: 'Manual', membership_source: 'user-configured' },
        { provider_id: 'legacy', provider_name: 'Legacy' },
        { provider_id: 'unknown', provider_name: 'Unknown' },
      ],
    }, {
      id: 'chatgpt/gpt-6.2-sol', label: 'GPT-6.2 Sol', tier: 'standard', default_provider_id: 'account-a',
      providers: [{ provider_id: 'account-a', provider_name: 'Account A', membership_source: 'account-catalog' }],
    }, {
      id: 'chatgpt/hidden-manual', label: 'Manual model', tier: 'standard', default_provider_id: 'account-a',
      providers: [{ provider_id: 'account-a', provider_name: 'Account A', membership_source: 'user-configured' }],
    }]);
    expect(JSON.stringify(result)).not.toContain('private.invalid');
  });

  it('passes the calling task so a task whose agent runs on another computer lists that computer', async () => {
    const listAvailableModels = vi.fn(async () => ({ ok: true as const, codex: [] }));
    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, {
      getSessionContext: () => ({ sessionId: 'lead-1' }),
      listAvailableModels,
    });

    await registry.call('list_available_models', { agent: 'codex' });

    expect(listAvailableModels).toHaveBeenCalledWith({ agent: 'codex', callerSessionId: 'lead-1' });
  });

  it('omits the caller when the MCP context has no task', async () => {
    const listAvailableModels = vi.fn(async () => ({ ok: true as const }));
    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, { getSessionContext: () => ({}), listAvailableModels });

    await registry.call('list_available_models', {});

    expect(listAvailableModels).toHaveBeenCalledWith({ agent: undefined });
  });

  it('lists another Worker Agent location and reports where it listed and what else is available', async () => {
    const listAvailableModels = vi.fn(async () => ({
      ok: true as const,
      agentDeviceId: null,
      locations: [{ agentDeviceId: 'device-b', name: 'Mac mini' }, { agentDeviceId: 'share:s1', name: 'Claude · Alex' }],
      codex: [],
    }));
    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, { listAvailableModels });

    const result = parse(await registry.call('list_available_models', { agent: 'codex', agent_device_id: 'local' }));

    expect(listAvailableModels).toHaveBeenCalledWith({ agent: 'codex', agentDeviceId: null });
    expect(result.agent_device_id).toBe('local');
    expect(result.locations).toEqual([
      { provider_device_id: 'device-b', agent_device_id: 'device-b', name: 'Mac mini' },
      { provider_device_id: 'share:s1', agent_device_id: 'share:s1', name: 'Claude · Alex' },
    ]);

    await registry.call('list_available_models', { agent_device_id: 'device-b' });
    expect(listAvailableModels).toHaveBeenLastCalledWith({ agent: undefined, agentDeviceId: 'device-b' });
  });

  it('keeps the reason when that computer or share cannot be read', async () => {
    const listAvailableModels = vi.fn(async () => ({
      ok: false as const, errorCode: 'REMOTE_AGENT_SHARE_PAUSED', message: 'paused',
    }));
    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, { listAvailableModels });

    const result = parse(await registry.call('list_available_models', { agent_device_id: 'share:s1' }));

    expect(result).toMatchObject({ ok: false, errorCode: 'REMOTE_AGENT_SHARE_PAUSED' });
  });

  it('filters plugin engines with agent="acp" and documents send_to_session usage', async () => {
    const listAvailableModels = vi.fn(async () => ({
      ok: true as const,
      agentDeviceId: null,
      pluginEngines: [{
        providerId: 'acp-plugin:antigravity:antigravity',
        name: 'Antigravity',
        available: true,
        models: [
          { id: 'default', label: 'Default (the engine chooses)' },
          { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
        ],
      }],
    }));
    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, { listAvailableModels });

    const filtered = parse(await registry.call('list_available_models', { agent: 'acp' }));
    expect(listAvailableModels).toHaveBeenCalledWith({ agent: 'acp' });
    expect(filtered).toMatchObject({
      ok: true,
      provider_device_id: 'local',
      plugin_engines: [{
        provider_id: 'acp-plugin:antigravity:antigravity',
        name: 'Antigravity',
        available: true,
        models: [
          { id: 'default', label: 'Default (the engine chooses)' },
          { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
        ],
      }],
    });
    expect(filtered.codex).toBeUndefined();
    expect(filtered.claude_code).toBeUndefined();
    expect(filtered.pi).toBeUndefined();

    listAvailableModels.mockResolvedValueOnce({ ok: true as const, agentDeviceId: null, pluginEngines: [] });
    const empty = parse(await registry.call('list_available_models', { agent: 'acp' }));
    expect(empty.plugin_engines).toEqual([]);

    const description = registry.get('list_available_models')!.description;
    expect(description).toContain('send_to_session');
    expect(description).toContain('agent_kind');
    expect(description).toContain('model_groups');
  });

  it('exposes local model_groups summary for model_group discovery', async () => {
    const listAvailableModels = vi.fn().mockResolvedValue({
      ok: true as const,
      agentDeviceId: null,
      codex: [],
      modelGroups: [
        { id: 'frontline', name: '前沿', strategy: 'order', sources: 3 },
      ],
    });
    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, {
      getSessionContext: () => ({ sessionId: 'lead-1' }),
      listAvailableModels,
    });
    const payload = parse(await registry.call('list_available_models', {}));
    expect(payload).toMatchObject({
      ok: true,
      model_groups: [{ id: 'frontline', name: '前沿', strategy: 'order', sources: 3 }],
    });
  });

  it('surfaces custom_routes and selection_guidance before concrete models and separates merged_provider_routes', async () => {
    const listAvailableModels = vi.fn().mockResolvedValue({
      ok: true as const,
      agentDeviceId: null,
      customRoutes: [
        {
          id: 'expert',
          name: '专家',
          note: '复杂架构与疑难排障',
          models: ['Claude Opus 4.6', 'GPT-5.4'],
          effort: 'high',
          strategy: 'expiring',
          sources: 2,
          available: true,
        },
      ],
      mergedProviderRoutes: [
        {
          id: 'auto:anthropic::claude-opus-4-6',
          name: 'Claude Opus 4.6',
          parentName: 'Anthropic',
          strategy: 'expiring',
          sources: 2,
        },
      ],
      codex: [{ id: 'gpt-5.4', label: 'GPT-5.4', providers: [{ id: 'openai', name: 'OpenAI' }] }],
    });
    const registry = new XdtHelperToolRegistry();
    registerListAvailableModelsTool(registry, { listAvailableModels });

    const payload = parse(await registry.call('list_available_models', {}));
    const keys = Object.keys(payload);
    expect(keys.indexOf('custom_routes')).toBeGreaterThan(-1);
    expect(keys.indexOf('custom_routes')).toBeLessThan(keys.indexOf('codex'));
    expect(keys.indexOf('selection_guidance')).toBeLessThan(keys.indexOf('codex'));
    expect(payload.custom_routes).toEqual([
      {
        id: 'expert',
        name: '专家',
        note: '复杂架构与疑难排障',
        models: ['Claude Opus 4.6', 'GPT-5.4'],
        effort: 'high',
        strategy: 'expiring',
        sources: 2,
        available: true,
      },
    ]);
    expect(payload.merged_provider_routes).toEqual([
      {
        id: 'auto:anthropic::claude-opus-4-6',
        name: 'Claude Opus 4.6',
        parent_name: 'Anthropic',
        strategy: 'expiring',
        sources: 2,
      },
    ]);
    expect(payload.model_groups).toBeUndefined();
  });
});
