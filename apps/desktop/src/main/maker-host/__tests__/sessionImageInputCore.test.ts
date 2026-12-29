import { describe, expect, it } from 'vitest';
import type { Catalog, CatalogModel, Provider } from '@cindy/model-providers';
import type { UserMessage } from '@cindy/maker-core';
import {
  MODEL_IMAGE_INPUT_UNSUPPORTED_CODE,
  isModelImageInputUnsupportedError,
} from '../../../shared/inputError.js';
import {
  assertSessionImageInputSupported,
  resolveSessionSupportsImageInput,
} from '../sessionImageInputCore.js';

function makeModel(overrides: Partial<CatalogModel> & { id: string }): CatalogModel {
  return {
    name: overrides.id,
    contextWindow: 128_000,
    efforts: [],
    defaultEffort: null,
    status: 'active',
    ...overrides,
  };
}

function makeProvider(overrides: Partial<Provider> & { id: string }): Provider {
  return {
    name: overrides.id,
    source: 'builtin',
    agents: ['claude-code', 'codex', 'pi'],
    auth: { method: 'apiKey' },
    routing: {},
    models: {},
    ...overrides,
  };
}

function makeCatalog(providers: Provider[]): Pick<Catalog, 'providers' | 'modelRegistry'> {
  return { providers };
}

const IMAGE_MESSAGE: UserMessage = {
  type: 'user',
  content: [
    { type: 'text', text: 'what is in this image?' },
    { type: 'image', path: '/tmp/screenshot.png' },
  ],
};

const TEXT_MESSAGE: UserMessage = {
  type: 'user',
  content: 'hello without images',
};

describe('sessionImageInputCore', () => {
  it('blocks image input on Claude Code and Codex when the active model sets supportsImageInput to false', () => {
    const catalog = makeCatalog([
      makeProvider({
        id: 'xd',
        models: {
          'claude-code': [
            makeModel({ id: 'deepseek/deepseek-v4-pro', supportsImageInput: false }),
          ],
          codex: [
            makeModel({ id: 'deepseek/deepseek-v4-pro', supportsImageInput: false }),
          ],
        },
      }),
    ]);

    for (const agentKind of ['claude-code', 'codex'] as const) {
      let caught: unknown;
      try {
        assertSessionImageInputSupported(
          { id: `sess-${agentKind}`, agentKind, model: 'deepseek/deepseek-v4-pro' },
          IMAGE_MESSAGE,
          {
            getCatalog: () => catalog,
            getSessionProvider: () => 'xd',
            resolveContextProviderId: () => 'xd',
          },
        );
      } catch (error) {
        caught = error;
      }
      expect(isModelImageInputUnsupportedError(caught)).toBe(true);
      expect((caught as { code?: unknown }).code).toBe(MODEL_IMAGE_INPUT_UNSUPPORTED_CODE);
    }
  });

  it('respects per-engine capability differences such as DeepSeek Flash on Codex vs Claude Code', () => {
    const catalog = makeCatalog([
      makeProvider({
        id: 'deepseek',
        models: {
          'claude-code': [makeModel({ id: 'deepseek-flash', supportsImageInput: true })],
          codex: [makeModel({ id: 'deepseek-flash', supportsImageInput: false })],
        },
      }),
    ]);

    expect(() =>
      assertSessionImageInputSupported(
        { id: 'sess-cc-flash', agentKind: 'claude-code', model: 'deepseek-flash' },
        IMAGE_MESSAGE,
        {
          getCatalog: () => catalog,
          getSessionProvider: () => 'deepseek',
          resolveContextProviderId: () => 'deepseek',
        },
      ),
    ).not.toThrow();

    expect(() =>
      assertSessionImageInputSupported(
        { id: 'sess-codex-flash', agentKind: 'codex', model: 'deepseek-flash' },
        IMAGE_MESSAGE,
        {
          getCatalog: () => catalog,
          getSessionProvider: () => 'deepseek',
          resolveContextProviderId: () => 'deepseek',
        },
      ),
    ).toThrow('[MODEL_IMAGE_INPUT_UNSUPPORTED]');
  });

  it('allows text-only messages even on non-vision models', () => {
    const catalog = makeCatalog([
      makeProvider({
        id: 'deepseek',
        models: {
          codex: [makeModel({ id: 'deepseek-v4-pro', supportsImageInput: false })],
        },
      }),
    ]);

    expect(() =>
      assertSessionImageInputSupported(
        { id: 'sess-text-only', agentKind: 'codex', model: 'deepseek-v4-pro' },
        TEXT_MESSAGE,
        {
          getCatalog: () => catalog,
          getSessionProvider: () => 'deepseek',
          resolveContextProviderId: () => 'deepseek',
        },
      ),
    ).not.toThrow();
  });

  it('respects explicit user overrides and does not block unspecified custom models', () => {
    const catalog = makeCatalog([
      makeProvider({
        id: 'custom-relay',
        source: 'user',
        models: {
          'claude-code': [
            makeModel({ id: 'deepseek-v4-pro', supportsImageInput: true }),
            makeModel({ id: 'my-custom-vlm' }),
            makeModel({ id: 'my-text-only-model', supportsImageInput: false }),
          ],
        },
      }),
    ]);

    expect(
      resolveSessionSupportsImageInput({
        sessionId: 'sess-override',
        agentKind: 'claude-code',
        model: 'deepseek-v4-pro',
        providerId: 'custom-relay',
        catalog,
        resolveContextProviderId: () => 'custom-relay',
      }),
    ).toBe(true);

    expect(
      resolveSessionSupportsImageInput({
        sessionId: 'sess-custom-unknown',
        agentKind: 'claude-code',
        model: 'my-custom-vlm',
        providerId: 'custom-relay',
        catalog,
        resolveContextProviderId: () => 'custom-relay',
      }),
    ).toBeNull();

    expect(() =>
      assertSessionImageInputSupported(
        { id: 'sess-custom-unknown', agentKind: 'claude-code', model: 'my-custom-vlm' },
        IMAGE_MESSAGE,
        {
          getCatalog: () => catalog,
          getSessionProvider: () => 'custom-relay',
          resolveContextProviderId: () => 'custom-relay',
        },
      ),
    ).not.toThrow();

    expect(() =>
      assertSessionImageInputSupported(
        { id: 'sess-custom-text', agentKind: 'claude-code', model: 'my-text-only-model' },
        IMAGE_MESSAGE,
        {
          getCatalog: () => catalog,
          getSessionProvider: () => 'custom-relay',
          resolveContextProviderId: () => 'custom-relay',
        },
      ),
    ).toThrow('[MODEL_IMAGE_INPUT_UNSUPPORTED]');
  });

  it.each<[string, Partial<CatalogModel>, boolean]>([
    ['unspecified', {}, true],
    ['enabled', { supportsImageInput: true }, true],
    ['disabled', { supportsImageInput: false }, false],
    ['text only', { modalities: { input: ['text'], output: ['text'] } }, false],
  ])('checks the legacy Flash alias on custom Codex routes with %s image input', (_, metadata, allowed) => {
    const model = 'deepseek/deepseek-v4-flash';
    const catalog = makeCatalog([
      makeProvider({
        id: 'custom-relay',
        source: 'user',
        models: { codex: [makeModel({ id: model, ...metadata })] },
      }),
    ]);
    const sendImage = () => assertSessionImageInputSupported(
      { id: 'sess-codex', agentKind: 'codex', model },
      IMAGE_MESSAGE,
      {
        getCatalog: () => catalog,
        getSessionProvider: () => 'custom-relay',
        resolveContextProviderId: () => 'custom-relay',
      },
    );

    if (allowed) expect(sendImage).not.toThrow();
    else expect(sendImage).toThrow(expect.objectContaining({ code: MODEL_IMAGE_INPUT_UNSUPPORTED_CODE }));
  });

  it.each([
    'deepseek-v4-1-flash-economy-261214',
    'deepseek-v4.1-flash-1017',
    'deepseek/deepseek-v4.1-flash:batch',
  ])('allows DeepSeek V4.1 Flash variant %s on Codex without catalog metadata', (model) => {
    const catalog = makeCatalog([
      makeProvider({
        id: 'custom-relay',
        source: 'user',
        models: { codex: [makeModel({ id: model })] },
      }),
    ]);
    expect(() =>
      assertSessionImageInputSupported(
        { id: 'sess-codex-v41', agentKind: 'codex', model },
        IMAGE_MESSAGE,
        {
          getCatalog: () => catalog,
          getSessionProvider: () => 'custom-relay',
          resolveContextProviderId: () => 'custom-relay',
        },
      ),
    ).not.toThrow();

    const emptyCatalog = makeCatalog([]);
    expect(() =>
      assertSessionImageInputSupported(
        { id: 'sess-codex-v41-absent', agentKind: 'codex', model },
        IMAGE_MESSAGE,
        {
          getCatalog: () => emptyCatalog,
          getSessionProvider: () => null,
          resolveContextProviderId: () => null,
        },
      ),
    ).not.toThrow();
  });

  it.each<[string, Partial<CatalogModel>]>([
    ['disabled', { supportsImageInput: false }],
    ['text only', { modalities: { input: ['text'], output: ['text'] } }],
  ])('still rejects DeepSeek V4.1 Flash variants on Codex when catalog declares %s image input', (_, metadata) => {
    const model = 'deepseek-v4-1-flash-economy-261214';
    const catalog = makeCatalog([
      makeProvider({
        id: 'custom-relay',
        source: 'user',
        models: { codex: [makeModel({ id: model, ...metadata })] },
      }),
    ]);
    expect(() =>
      assertSessionImageInputSupported(
        { id: 'sess-codex-v41-text', agentKind: 'codex', model },
        IMAGE_MESSAGE,
        {
          getCatalog: () => catalog,
          getSessionProvider: () => 'custom-relay',
          resolveContextProviderId: () => 'custom-relay',
        },
      ),
    ).toThrow(expect.objectContaining({ code: MODEL_IMAGE_INPUT_UNSUPPORTED_CODE }));
  });

  it('blocks known non-vision models via fallback classification when catalog entry is absent', () => {
    const emptyCatalog = makeCatalog([]);

    expect(() =>
      assertSessionImageInputSupported(
        { id: 'sess-fallback', agentKind: 'claude-code', model: 'deepseek/deepseek-v4-pro' },
        IMAGE_MESSAGE,
        {
          getCatalog: () => emptyCatalog,
          getSessionProvider: () => null,
          resolveContextProviderId: () => null,
        },
      ),
    ).toThrow('[MODEL_IMAGE_INPUT_UNSUPPORTED]');

    expect(() =>
      assertSessionImageInputSupported(
        { id: 'sess-fallback-unknown', agentKind: 'codex', model: 'vendor/custom-model-x' },
        IMAGE_MESSAGE,
        {
          getCatalog: () => emptyCatalog,
          getSessionProvider: () => null,
          resolveContextProviderId: () => null,
        },
      ),
    ).not.toThrow();
  });

  it.each([
    ['gpt-oss-120b-medium', false],
    ['gpt-3.5-turbo', false],
    ['gpt-4o', true],
    ['gpt-5', true],
    ['codex/gpt-5.5:auto', true],
    ['gpt-custom-engine', null],
  ] as const)('resolves Codex image input for %s without provider metadata', (model, expected) => {
    const providerId = 'custom-relay';
    const catalog = makeCatalog([
      makeProvider({ id: providerId, source: 'user', models: { codex: [makeModel({ id: model })] } }),
    ]);
    expect(resolveSessionSupportsImageInput({
      sessionId: 'sess-codex',
      agentKind: 'codex',
      model,
      providerId,
      catalog,
      resolveContextProviderId: () => providerId,
    })).toBe(expected);
  });

  it('checks selectedInterface supportsImageInput before catalog defaults', () => {
    const catalog = makeCatalog([
      makeProvider({
        id: 'deepseek',
        models: {
          codex: [
            makeModel({
              id: 'deepseek-flash',
              supportsImageInput: true,
              selectedInterface: {
                profileId: 'deepseek-chat',
                providerId: 'deepseek',
                revision: '1',
                wireModelId: 'deepseek-flash',
                preferred: true,
                api: 'openai-completions',
                route: { baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-chat' },
                compatibility: [],
                defaults: { supportsImageInput: false },
              },
            }),
          ],
        },
      }),
    ]);

    expect(() =>
      assertSessionImageInputSupported(
        { id: 'sess-interface-false', agentKind: 'codex', model: 'deepseek-flash' },
        IMAGE_MESSAGE,
        {
          getCatalog: () => catalog,
          getSessionProvider: () => 'deepseek',
          resolveContextProviderId: () => 'deepseek',
        },
      ),
    ).toThrow('[MODEL_IMAGE_INPUT_UNSUPPORTED]');
  });

  it('skips remote-device proxy sessions and Pi/ACP engines', () => {
    const catalog = makeCatalog([
      makeProvider({
        id: 'xd',
        models: {
          'claude-code': [makeModel({ id: 'deepseek/deepseek-v4-pro', supportsImageInput: false })],
          codex: [makeModel({ id: 'deepseek/deepseek-v4-pro', supportsImageInput: false })],
        },
      }),
    ]);

    expect(() =>
      assertSessionImageInputSupported(
        {
          id: 'sess-remote',
          agentKind: 'codex',
          model: 'deepseek/deepseek-v4-pro',
          agentDeviceId: 'device-remote-1',
        },
        IMAGE_MESSAGE,
        {
          getCatalog: () => catalog,
          getSessionProvider: () => 'xd',
          resolveContextProviderId: () => 'xd',
        },
      ),
    ).not.toThrow();

    for (const agentKind of ['pi', 'acp'] as const) {
      expect(() =>
        assertSessionImageInputSupported(
          { id: `sess-${agentKind}`, agentKind, model: 'deepseek/deepseek-v4-pro' },
          IMAGE_MESSAGE,
          {
            getCatalog: () => catalog,
            getSessionProvider: () => 'xd',
            resolveContextProviderId: () => 'xd',
          },
        ),
      ).not.toThrow();
    }
  });
});
