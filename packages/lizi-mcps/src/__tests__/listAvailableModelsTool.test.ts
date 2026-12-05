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
  // Unit: choosing a remote Worker must discover from its work host rather
  // than the Lead's model computer; unsupported peers retain their error code.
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
    // 没有调用方任务时参数与原来完全一致。
    expect(listAvailableModels).toHaveBeenCalledWith({ agent: 'codex' });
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

    // "local" = 任务所在电脑(host 侧 null)。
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

  // 2026-11-27: callers discovering plugin engines for send_to_session can filter directly with agent="acp"
  // and receive plugin_engines (including an explicit empty array when none are offered).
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

  // 2026-12-01 回归：list_available_models 须将宿主返回的本机 modelGroups 暴露为 model_groups，供 Agent 传 model_group。
  // 生产入口：registerListAvailableModelsTool；最小输入：含 modelGroups 的宿主目录快照；tier: unit。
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

  // 2026-12-02 回归：custom_routes 与 selection_guidance 必须排在普通具体模型之前，且与 merged_provider_routes 清晰分离。
  // 生产入口：registerListAvailableModelsTool；最小输入：同时含 customRoutes、mergedProviderRoutes 与 codex 的宿主回包；tier: unit。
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
