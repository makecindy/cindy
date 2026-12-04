/**
 * 2026-12-02 回归：验证 AI 模型发现层（aiDiscovery）严格区分自定义路由与合并供应商路由、
 * 过滤隐藏路由、脱敏展示模型简称（绝不泄露供应商名/邮箱/账号/设备名）、展开合并来源并计算可用性。
 */
import type { ProviderView } from '@cindy/model-providers';
import { describe, expect, it } from 'vitest';

import type { PluginEngineView } from '../../../shared/pluginEngines';
import type { ModelGroupsConfig } from '../../../shared/modelGroups';
import { buildAiModelGroupDiscovery } from '../aiDiscovery';

describe('buildAiModelGroupDiscovery', () => {
  // Keep all account data synthetic while exercising the same redaction contract.
  const fixtureEmail = 'route-account@example.test';
  const fixtureProviderId = `anthropic~fixture-account:${fixtureEmail}`;
  const fixtureProviderName = `Synthetic Subscription (${fixtureEmail})`;
  const config: ModelGroupsConfig = {
    routes: [
      {
        id: 'expert',
        name: '专家',
        note: '复杂架构设计、疑难排障',
        strategy: 'expiring',
        effort: 'high',
        candidates: [
          {
            agentKind: 'cc',
            providerId: fixtureProviderId,
            model: 'claude-opus-4-6',
          },
          {
            agentKind: 'codex',
            providerId: 'openai-personal',
            model: 'gpt-5.4',
            agentDeviceId: 'mac-studio-secret',
          },
          {
            agentKind: 'cc',
            providerId: 'anthropic-disabled',
            model: 'claude-sonnet-4-6',
            off: true,
          },
        ],
      },
      {
        id: 'hidden-route',
        name: '隐藏路由',
        note: '不该被 AI 发现',
        hidden: true,
        strategy: 'order',
        candidates: [{ agentKind: 'codex', providerId: 'openai-personal', model: 'gpt-5.4' }],
      },
      {
        id: 'offline-custom',
        name: '已断连路由',
        strategy: 'order',
        candidates: [{ agentKind: 'codex', providerId: 'disconnected-provider', model: 'gpt-5.4-mini' }],
      },
      {
        id: 'auto:anthropic::claude-opus-4-6',
        name: 'Claude Opus 4.6',
        parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-opus-4-6' },
        strategy: 'expiring',
        candidates: [
          { agentKind: 'cc', providerId: fixtureProviderId, model: 'claude-opus-4-6' },
        ],
      },
    ],
    sourceRoutes: [
      {
        id: 'auto:anthropic',
        name: 'Anthropic',
        strategy: 'expiring',
        sources: [{ providerId: fixtureProviderId }],
      },
    ],
  };

  const providers = [
    {
      id: fixtureProviderId,
      name: fixtureProviderName,
      connected: true,
      models: {
        'claude-code': [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6', disabled: false }],
      },
    },
    {
      id: 'openai-personal',
      name: 'OpenAI Personal',
      connected: true,
      models: {
        codex: [{ id: 'gpt-5.4', name: 'GPT-5.4', disabled: false }],
      },
    },
    {
      id: 'disconnected-provider',
      name: 'Disconnected',
      connected: false,
      models: {
        codex: [{ id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', disabled: false }],
      },
    },
  ] as unknown as ProviderView[];

  it('separates custom routes from merged provider routes, omits hidden routes, and strips sensitive metadata', () => {
    const result = buildAiModelGroupDiscovery(config, { providers });

    expect(result.customRoutes).toEqual([
      {
        id: 'expert',
        name: '专家',
        note: '复杂架构设计、疑难排障',
        models: ['Opus 4.6', 'gpt-5.4'],
        effort: 'high',
        strategy: 'expiring',
        sources: 2,
        available: true,
      },
      {
        id: 'offline-custom',
        name: '已断连路由',
        models: ['GPT-5.4 Mini'],
        // Older custom routes without an explicit effort still expose the route default.
        effort: 'medium',
        strategy: 'order',
        sources: 1,
        available: false,
      },
    ]);

    expect(result.mergedProviderRoutes).toEqual([
      {
        id: 'auto:anthropic::claude-opus-4-6',
        name: 'Claude Opus 4.6',
        parentName: 'Anthropic',
        strategy: 'expiring',
        sources: 1,
      },
    ]);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(fixtureEmail);
    expect(serialized).not.toContain(fixtureProviderName);
    expect(serialized).not.toContain(fixtureProviderId);
    expect(serialized).not.toContain('mac-studio-secret');
    expect(serialized).not.toContain('hidden-route');
    expect(serialized).not.toContain('claude-sonnet-4-6');
  });

  it('recognizes plugin engine candidates and computes availability from pluginEngines catalog', () => {
    const pluginConfig: ModelGroupsConfig = {
      routes: [
        {
          id: 'agy-fast',
          name: '苦工',
          note: '日常脚本和整理',
          strategy: 'order',
          candidates: [
            { agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-flash' },
          ],
        },
      ],
    };

    const model = { id: 'gemini-3-flash', displayName: 'Gemini 3 Flash' };
    const engine: PluginEngineView = {
      key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy',
      name: 'Antigravity', availability: { state: 'available' }, models: [model],
      permissionModes: [], defaultPermissionMode: 'ask',
    };
    const summarize = (...pluginEngines: PluginEngineView[]) =>
      buildAiModelGroupDiscovery(pluginConfig, { pluginEngines }).customRoutes[0];
    expect(summarize(engine)).toMatchObject({ models: ['Gemini 3 Flash'], available: true });
    expect(summarize({ ...engine, availability: { state: 'unavailable' } })?.available).toBe(false);
    expect(summarize({ ...engine, models: [model], disabledModels: [model] })?.available).toBe(false);
    expect(summarize({ ...engine, models: [{ id: 'other', displayName: 'Other' }] })?.available).toBe(false);
  });

  it.each([{ disabled: true }, { status: 'retired' }, { availability: 'requires_payment' }] as const)(
    'reports a connected but unselectable model as unavailable: %j', flags => {
      const views = providers.map(provider => provider.id === 'openai-personal'
        ? { ...provider, models: { codex: provider.models.codex!.map(model => ({ ...model, ...flags })) } }
        : { ...provider, connected: false });
      const localOnly: ModelGroupsConfig = {
        routes: [{ ...config.routes[0]!, candidates: [{ agentKind: 'codex', providerId: 'openai-personal', model: 'gpt-5.4' }] }],
      };
      expect(buildAiModelGroupDiscovery(localOnly, { providers: views }).customRoutes[0]?.available).toBe(false);
    },
  );
});
