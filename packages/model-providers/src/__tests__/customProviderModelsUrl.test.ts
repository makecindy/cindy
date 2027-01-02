import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG } from '../builtin.js';
import { buildUserProvider } from '../user-provider.js';

describe('custom provider models URL', () => {
  it('keeps the configured modelsUrl when the preset endpoint was customized', () => {
    const provider = buildUserProvider({
      id: 'openrouter-proxy',
      name: 'OpenRouter proxy',
      runtimes: {
        pi: {
          baseUrl: 'https://proxy.example/v1',
          wireProtocol: 'openai-chat',
          catalogPresetId: 'openrouter',
          modelsUrl: 'https://proxy.example/v1/catalog/models',
          models: [{ id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
        },
      },
    }, { presets: BUNDLED_CATALOG.presets });
    expect(provider.routing.pi?.modelsUrl).toBe('https://proxy.example/v1/catalog/models');
  });

  it('does not fall back to the preset models URL after changing the endpoint', () => {
    const provider = buildUserProvider({
      id: 'openrouter-proxy',
      name: 'OpenRouter proxy',
      runtimes: {
        pi: {
          baseUrl: 'https://proxy.example/v1',
          wireProtocol: 'openai-chat',
          catalogPresetId: 'openrouter',
          models: [{ id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
        },
      },
    }, { presets: BUNDLED_CATALOG.presets });
    expect(provider.routing.pi?.modelsUrl).toBeUndefined();
  });

  it('keeps the preset models URL while the endpoint still matches the preset', () => {
    const provider = buildUserProvider({
      id: 'openrouter',
      name: 'OpenRouter',
      runtimes: {
        pi: {
          baseUrl: 'https://openrouter.ai/api/v1',
          wireProtocol: 'openai-chat',
          catalogPresetId: 'openrouter',
          models: [{ id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
        },
      },
    }, { presets: BUNDLED_CATALOG.presets });
    expect(provider.routing.pi?.modelsUrl).toBe('https://openrouter.ai/api/v1/models');
  });

  it('keeps the preset models URL when the base URL matches but the protocol or request path differs', () => {
    const withOtherProtocol = buildUserProvider({
      id: 'openrouter',
      name: 'OpenRouter',
      runtimes: {
        pi: {
          baseUrl: 'https://openrouter.ai/api/v1',
          wireProtocol: 'openai-responses',
          catalogPresetId: 'openrouter',
          models: [{ id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
        },
      },
    }, { presets: BUNDLED_CATALOG.presets });
    expect(withOtherProtocol.routing.pi?.modelsUrl).toBe('https://openrouter.ai/api/v1/models');

    const withOtherRequestPath = buildUserProvider({
      id: 'openrouter',
      name: 'OpenRouter',
      runtimes: {
        pi: {
          baseUrl: 'https://openrouter.ai/api/v1',
          wireProtocol: 'openai-chat',
          requestPath: '/custom',
          catalogPresetId: 'openrouter',
          models: [{ id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
        },
      },
    }, { presets: BUNDLED_CATALOG.presets });
    expect(withOtherRequestPath.routing.pi?.modelsUrl).toBe('https://openrouter.ai/api/v1/models');
  });

  it('keeps the preset models URL when the base URL only differs in scheme, hostname case, default port, dot segments, or empty query or fragment', () => {
    const explicitDefaultPort = ['https://api.moonshot.cn', ':443', '/anthropic'].join('');
    for (const baseUrl of [
      explicitDefaultPort,
      'HTTPS://API.MOONSHOT.CN/anthropic',
      'https://api.moonshot.cn/anthropic#',
      'https://api.moonshot.cn/anthropic?',
      'https:///api.moonshot.cn/anthropic',
      'https://api.moonshot.cn/anthropic/.',
    ]) {
      const provider = buildUserProvider({
        id: 'moonshot-kimi-cn',
        name: 'Kimi',
        runtimes: {
          'claude-code': {
            baseUrl,
            catalogPresetId: 'moonshot-kimi-cn',
            models: [{ id: 'kimi-k3', name: 'Kimi K3' }],
          },
        },
      }, { presets: BUNDLED_CATALOG.presets });
      expect(provider.routing['claude-code']?.modelsUrl, baseUrl).toBe('https://api.moonshot.cn/v1/models');
      expect(provider.routing['claude-code']?.usagePresetId, baseUrl).toBeUndefined();
    }

    const otherPath = buildUserProvider({
      id: 'moonshot-kimi-cn',
      name: 'Kimi',
      runtimes: {
        'claude-code': {
          baseUrl: ['https://api.moonshot.cn', ':443', '/other'].join(''),
          catalogPresetId: 'moonshot-kimi-cn',
          models: [{ id: 'kimi-k3', name: 'Kimi K3' }],
        },
      },
    }, { presets: BUNDLED_CATALOG.presets });
    expect(otherPath.routing['claude-code']?.modelsUrl).toBeUndefined();
  });

  it('keeps the current preset models URL while the endpoint still follows the preset', () => {
    const provider = buildUserProvider({
      id: 'openrouter',
      name: 'OpenRouter',
      runtimes: {
        pi: {
          baseUrl: 'https://openrouter.ai/api/v1',
          wireProtocol: 'openai-chat',
          catalogPresetId: 'openrouter',
          modelsUrl: 'https://openrouter.ai/api/v1/old-models',
          models: [{ id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
        },
      },
    }, { presets: BUNDLED_CATALOG.presets });
    expect(provider.routing.pi?.modelsUrl).toBe('https://openrouter.ai/api/v1/models');
  });
});
