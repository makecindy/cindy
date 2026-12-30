import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG } from '../catalog.js';
import { matchOfficialProviders } from '../providerDetection.js';
import { providerSetupLink } from '../providerSetupLinks.js';
import { resolveProviderLogoKind } from '../providerBranding.js';
import { parseModelsListResponse } from '../modelDiscovery.js';
import { availableModelInterfaces } from '../providerInterfaceRoutes.js';

const root = 'https://api-inference.modelscope.cn';
const modelsUrl = root + '/v1/models';
const modelIds = [
  'Qwen/Qwen3.8-27B',
  'Qwen/Qwen3.8-Flash-Next',
  'Qwen/Qwen4-35B-A3B',
  'deepseek-ai/DeepSeek-V4.1-Flash-1214',
  'deepseek-ai/DeepSeek-V4.1-Flash-1017',
];

function preset() {
  return BUNDLED_CATALOG.presets!.find(p => p.id === 'modelscope')!;
}

describe('ModelScope connection preset', () => {
  it.each(['claude-code', 'codex', 'pi'] as const)('routes %s through the verified ModelScope protocol', agent => {
    const current = preset();
    expect(current.regionHint).toBe('cn');
    expect(Object.keys(current.runtimes)).toEqual(['claude-code', 'codex', 'pi']);
    expect(current.runtimes[agent]).toMatchObject({
      baseUrl: agent === 'claude-code' ? root : root + '/v1',
      wireProtocol: agent === 'claude-code' ? 'anthropic-messages' : 'openai-chat',
      modelsUrl,
    });
    expect(current.runtimes[agent]!.models.map(model => model.id)).toEqual(modelIds);
  });

  it.each([
    ['Qwen/Qwen3.8-27B', 1000000, 131072, ['low', 'medium', 'xhigh'], 'medium'],
    ['Qwen/Qwen3.8-Flash-Next', 1000000, 131072, ['low', 'medium', 'xhigh'], 'medium'],
    ['Qwen/Qwen4-35B-A3B', 1000000, 262144, ['low', 'high', 'xhigh'], 'high'],
    ['deepseek-ai/DeepSeek-V4.1-Flash-1214', 1048576, 384000, ['low', 'high', 'max'], 'high'],
    ['deepseek-ai/DeepSeek-V4.1-Flash-1017', 1048576, 384000, ['low', 'high', 'max'], 'high'],
  ] as const)('keeps the verified %s capabilities for Pi after catalog parsing', (id, contextWindow, maxOutputTokens, efforts, defaultEffort) => {
    expect(preset().runtimes.pi!.models.find(model => model.id === id)).toMatchObject({
      contextWindow,
      maxOutputTokens,
      supportsImageInput: true,
      reasoning: true,
      reasoningEfforts: efforts,
      reasoningDefaultEffort: defaultEffort,
    });
  });

  it('links the access token page, brands the official host and rejects lookalikes', () => {
    expect(providerSetupLink(preset())).toEqual({ kind: 'apiKey', url: 'https://www.modelscope.cn/my/myaccesstoken' });
    expect(resolveProviderLogoKind('modelscope')).toBe('modelscope');
    expect(resolveProviderLogoKind('renamed', { pi: { upstream: root + '/v1' } })).toBe('modelscope');
    expect(resolveProviderLogoKind('renamed', { pi: { upstream: 'https://api-inference.modelscope.cn.evil.example/v1' } })).toBeNull();
    expect(matchOfficialProviders(root + '/v1', BUNDLED_CATALOG.presets!).map(p => p.id)).toEqual(['modelscope']);
    expect(matchOfficialProviders('https://api-inference.modelscope.cn.evil.example/v1', BUNDLED_CATALOG.presets!)).toEqual([]);
  });

  it('enables image input for the Codex chat bridge on the bundled interface profile only', () => {
    const registry = BUNDLED_CATALOG.modelRegistry!;
    const choices = availableModelInterfaces(registry, 'modelscope', 'Qwen/Qwen3.8-27B', root + '/v1', 'codex');
    expect(choices.find(candidate => candidate.preferred)).toMatchObject({
      profileId: 'modelscope-openai-completions', api: 'openai-completions', compatibility: ['chat-image-v1'],
      defaults: { supportsImageInput: true }, route: { baseUrl: root + '/v1' },
    });
    expect(availableModelInterfaces(registry, 'modelscope', 'Qwen/Qwen3.8-27B', root + '/v1', 'pi').every(candidate => candidate.preferred !== true)).toBe(true);
    expect(preset().runtimes.codex!.models.every(model => model.selectedInterface?.profileId === 'modelscope-openai-completions')).toBe(true);
    expect(preset().runtimes.pi!.models.every(model => model.selectedInterface === undefined)).toBe(true);
  });

  it('discovers live model ids and keeps hosted-provider suffixes verbatim', () => {
    const rows = [
      { id: 'Qwen/Qwen3.5-27B', object: '', owned_by: 'system', created: 1787329971 },
      { id: 'Qwen/Qwen3.5-27B:DashScope', object: '', owned_by: 'system', created: 1787329971 },
    ];
    expect(parseModelsListResponse({ object: 'list', data: rows }, modelsUrl)?.map(model => model.id))
      .toEqual(['Qwen/Qwen3.5-27B', 'Qwen/Qwen3.5-27B:DashScope']);
    expect(parseModelsListResponse({ error: { code: 'Throttling.ServiceOverloaded' } }, modelsUrl)).toBeNull();
  });
});
