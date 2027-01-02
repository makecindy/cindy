import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';

import {
  buildCodexSmartModelCatalog,
  parentReasoningEffortForSmartRoute,
  prepareCodexSmartSubagentConfig,
  selectCodexSmartSubagentCandidates,
  withParentReasoningEffort,
} from '../codex-smart-subagent-routing';

function model(id: string, group = 'china'): CatalogModel {
  return {
    id,
    name: id,
    group,
    contextWindow: 200_000,
    efforts: ['low', 'medium'],
    defaultEffort: 'medium',
    capabilities: { toolCall: true },
  };
}

function provider(
  id: string,
  models: CatalogModel[],
  opts: { connected?: boolean; authStrategy?: 'gateway-key' | 'oauth-passthrough' } = {},
): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    connected: opts.connected ?? true,
    agents: ['codex'],
    auth: { method: opts.authStrategy === 'oauth-passthrough' ? 'oauth' : 'managed' },
    routing: {
      codex: {
        upstream: `https://${id}.invalid/v1`,
        authStrategy: opts.authStrategy ?? 'gateway-key',
      },
    },
    models: { codex: models },
  } as ProviderView;
}

const baseCatalog = {
  models: [
    {
      slug: 'gpt-5.6-sol',
      display_name: 'Sol',
      priority: 6,
      multi_agent_version: 'v2',
      supported_reasoning_levels: [{ effort: 'low', description: 'low' }],
    },
    {
      slug: 'gpt-5.6-terra',
      display_name: 'Terra',
      priority: 7,
      multi_agent_version: 'v2',
      base_instructions: 'codex instructions',
      use_responses_lite: true,
      tool_mode: 'code_mode_only',
      include_skills_usage_instructions: false,
      supported_reasoning_levels: [{ effort: 'medium', description: 'medium' }],
    },
    {
      slug: 'gpt-5.6-luna',
      display_name: 'Luna',
      priority: 8,
      multi_agent_version: 'v1',
      supported_reasoning_levels: [{ effort: 'medium', description: 'medium' }],
    },
  ],
};

describe('Codex smart Subagent catalog', () => {
  it('does not borrow reasoning capabilities from existing records or GPT templates', () => {
    const raw = { models: baseCatalog.models.map(entry => ({
      ...entry, default_reasoning_level: 'medium',
    })) };
    const built = buildCodexSmartModelCatalog(raw, [
      { providerId: 'custom', model: { ...model('gpt-5.6-luna'), efforts: [], defaultEffort: null } },
      { providerId: 'custom', model: { ...model('unknown-model'), efforts: [], defaultEffort: null } },
      { providerId: 'custom', model: { ...model('declared-model'), defaultEffort: null } },
    ]);
    for (const slug of ['gpt-5.6-luna', 'unknown-model']) {
      expect(built?.models.find(entry => entry.slug === slug)).toMatchObject({
        supported_reasoning_levels: [], default_reasoning_level: null,
      });
    }
    expect(built?.models.find(entry => entry.slug === 'declared-model')).toMatchObject({
      supported_reasoning_levels: [expect.objectContaining({ effort: 'low' }), expect.objectContaining({ effort: 'medium' })],
      default_reasoning_level: null,
    });
    expect(raw.models[1].supported_reasoning_levels).toEqual([{ effort: 'medium', description: 'medium' }]);
  });

  it('only selects subscription routes belonging to the current account host', () => {
    const providers = [
      provider('openai', [model('gpt-account-default')], { authStrategy: 'oauth-passthrough' }),
      provider('account-a', [model('gpt-account-a')], { authStrategy: 'oauth-passthrough' }),
      provider('account-b', [model('gpt-account-b')], { authStrategy: 'oauth-passthrough' }),
      provider('xd', [model('api-model')]),
    ];
    expect(selectCodexSmartSubagentCandidates(providers, { allowChatGptOAuth: true, oauthProviderId: 'account-b' })
      .map((candidate) => candidate.providerId).sort()).toEqual(['account-b', 'xd']);
  });
  it('preserves a newly discovered native v2 model including its larger maximum window', () => {
    const astra = {
      slug: 'gpt-6-astra',
      multi_agent_version: 'v2',
      context_window: 272_000,
      max_context_window: 872_000,
      supported_reasoning_levels: [{ effort: 'ultra', description: 'native delegation' }],
    };
    const built = buildCodexSmartModelCatalog({ models: [astra] }, [
      { providerId: 'openai', model: model('gpt-6-astra', 'gpt') },
      { providerId: 'xd', model: model('deepseek/deepseek-v4-flash') },
    ]);
    expect(built?.models[0]).toEqual(astra);
    expect(built?.models[1]).toMatchObject({
      slug: 'deepseek/deepseek-v4-flash',
      context_window: 200_000,
      max_context_window: 200_000,
    });
  });

  it('keeps native Sol/Terra and selects additional connected Codex chat models', () => {
    const candidates = selectCodexSmartSubagentCandidates(
      [
        provider('openai', [model('gpt-5.6-sol'), model('gpt-5.6-luna', 'gpt-budget')], {
          authStrategy: 'oauth-passthrough',
        }),
        provider('xd', [model('deepseek/deepseek-v4-flash')]),
        provider('offline', [model('z-ai/glm-5.2')], { connected: false }),
      ],
      { allowChatGptOAuth: true },
    );
    expect(candidates.map(({ providerId, model: entry }) => [providerId, entry.id])).toEqual([
      ['openai', 'gpt-5.6-luna'],
      ['xd', 'deepseek/deepseek-v4-flash'],
    ]);
  });

  it('excludes ChatGPT passthrough routes when the host does not own that OAuth credential', () => {
    const candidates = selectCodexSmartSubagentCandidates(
      [
        provider('openai', [model('gpt-5.6-luna', 'gpt-budget')], {
          authStrategy: 'oauth-passthrough',
        }),
      ],
      { allowChatGptOAuth: false },
    );
    expect(candidates).toEqual([]);
  });

  it('falls back to another connected source for the same model without ChatGPT OAuth', () => {
    const shared = model('gpt-5.6-luna', 'gpt-budget');
    const candidates = selectCodexSmartSubagentCandidates(
      [
        provider('openai', [shared], { authStrategy: 'oauth-passthrough' }),
        provider('xd', [shared]),
      ],
      { allowChatGptOAuth: false },
    );
    expect(candidates.map(({ providerId, model: entry }) => [providerId, entry.id])).toEqual([
      ['xd', 'gpt-5.6-luna'],
    ]);
  });

  it('upgrades Luna to the parent V2 backend and clones safe metadata for routed models', () => {
    const candidates = [
      { providerId: 'openai', model: model('gpt-5.6-luna', 'gpt-budget') },
      { providerId: 'xd', model: model('deepseek/deepseek-v4-flash') },
    ];
    const built = buildCodexSmartModelCatalog(baseCatalog, candidates);
    expect(built?.routes).toEqual([
      { providerId: 'openai', catalogModel: 'gpt-5.6-luna' },
      { providerId: 'xd', catalogModel: 'deepseek/deepseek-v4-flash' },
    ]);
    expect(built?.models.find((entry) => entry.slug === 'gpt-5.6-luna')).toMatchObject({
      multi_agent_version: 'v2',
      display_name: 'gpt-5.6-luna',
    });
    expect(
      built?.models.find((entry) => entry.slug === 'deepseek/deepseek-v4-flash'),
    ).toMatchObject({
      multi_agent_version: 'v2',
      base_instructions: 'codex instructions',
      context_window: 200_000,
      use_responses_lite: false,
      tool_mode: null,
      include_skills_usage_instructions: true,
    });
  });

  it('recognizes a namespaced codex/gpt model as GPT while keeping full prompts for non-GPT routes', () => {
    const built = buildCodexSmartModelCatalog(baseCatalog, [
      { providerId: 'xd', model: model('codex/gpt-5.6-luna', 'gpt-budget') },
      { providerId: 'xd', model: model('z-ai/glm-5.2') },
    ]);
    expect(built?.models.find((entry) => entry.slug === 'codex/gpt-5.6-luna')).toMatchObject({
      use_responses_lite: true,
      tool_mode: 'code_mode_only',
      include_skills_usage_instructions: false,
      multi_agent_version: 'v2',
    });
    expect(built?.models.find((entry) => entry.slug === 'z-ai/glm-5.2')).toMatchObject({
      use_responses_lite: false,
      tool_mode: null,
      include_skills_usage_instructions: true,
      multi_agent_version: 'v2',
    });
  });

  it('stamps the parent level onto smart routes and leaves a missing level off', () => {
    const routes = [
      { providerId: 'openai', catalogModel: 'gpt-5.6-sol' },
      { providerId: 'xd', catalogModel: 'deepseek/deepseek-v4-flash', reasoningEffort: 'low' as const },
    ];
    expect(withParentReasoningEffort(routes, 'xhigh')).toEqual([
      { providerId: 'openai', catalogModel: 'gpt-5.6-sol', reasoningEffort: 'xhigh' },
      { providerId: 'xd', catalogModel: 'deepseek/deepseek-v4-flash', reasoningEffort: 'xhigh' },
    ]);
    expect(parentReasoningEffortForSmartRoute('max')).toBe('max');
    for (const missing of [undefined, null, '', '   ', 'none', 'default']) {
      expect(parentReasoningEffortForSmartRoute(missing)).toBeUndefined();
      expect(withParentReasoningEffort(routes, missing)).toEqual([
        { providerId: 'openai', catalogModel: 'gpt-5.6-sol' },
        { providerId: 'xd', catalogModel: 'deepseek/deepseek-v4-flash' },
      ]);
    }
  });

  it('uses the isolated base without importing models from the account cache', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-smart-isolation-'));
    try {
      fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({
        models: [...baseCatalog.models, { slug: 'group/coding' }],
      }));
      const result = prepareCodexSmartSubagentConfig({
        codexHome, baseCatalog, providerViews: [provider('xd', [model('deepseek/deepseek-v4-flash')])],
        allowChatGptOAuth: true, catalogRevision: 1,
      });
      const slugs = result?.modelCatalog.models.map(entry => entry.slug);
      expect(slugs).toContain('deepseek/deepseek-v4-flash');
      expect(slugs).not.toContain('group/coding');
      expect(JSON.parse(fs.readFileSync(result!.catalogPath, 'utf8'))).toEqual(result!.modelCatalog);
    } finally {
      fs.rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it('skips rewriting the smart catalog when content is unchanged and updates it when routes change', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-smart-subagent-'));
    try {
      fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify(baseCatalog), 'utf8');
      const initialProviders = [provider('xd', [model('deepseek/deepseek-v4-flash')])];
      const first = prepareCodexSmartSubagentConfig({
        codexHome,
        providerViews: initialProviders,
        allowChatGptOAuth: false,
        catalogRevision: 1,
      });
      expect(first).not.toBeNull();
      const catalogPath = first!.catalogPath;
      const pastTime = new Date(1_700_000_000_000);
      fs.utimesSync(catalogPath, pastTime, pastTime);

      const second = prepareCodexSmartSubagentConfig({
        codexHome,
        providerViews: initialProviders,
        allowChatGptOAuth: false,
        catalogRevision: 1,
      });
      expect(second).toEqual(first);
      expect(fs.statSync(catalogPath).mtimeMs).toBe(pastTime.getTime());

      const updated = prepareCodexSmartSubagentConfig({
        codexHome,
        providerViews: [provider('xd', [model('deepseek/deepseek-v4-flash'), model('z-ai/glm-5.2')])],
        allowChatGptOAuth: false,
        catalogRevision: 2,
      });
      expect(updated?.routes.map((route) => route.catalogModel)).toEqual([
        'deepseek/deepseek-v4-flash',
        'z-ai/glm-5.2',
      ]);
      expect(fs.statSync(catalogPath).mtimeMs).toBeGreaterThan(pastTime.getTime());
      const written = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as {
        models: Array<{ slug: string }>;
      };
      expect(written.models.some((entry) => entry.slug === 'z-ai/glm-5.2')).toBe(true);
    } finally {
      fs.rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it('writes generated smart subagent catalog into outputCodexHome instead of external codexHome', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-smart-output-home-'));
    const externalHome = path.join(root, '.codex');
    const outputHome = path.join(root, 'cindy-codex-home');
    fs.mkdirSync(externalHome, { recursive: true });
    fs.mkdirSync(outputHome, { recursive: true });
    try {
      fs.writeFileSync(
        path.join(externalHome, 'models_cache.json'),
        JSON.stringify(baseCatalog),
        'utf8',
      );
      const prepared = prepareCodexSmartSubagentConfig({
        codexHome: externalHome,
        outputCodexHome: outputHome,
        providerViews: [provider('xd', [model('deepseek/deepseek-v4-flash')])],
        allowChatGptOAuth: false,
        catalogRevision: 1,
      });
      expect(prepared?.catalogPath).toBe(path.join(outputHome, 'cindy-smart-subagent-models.json'));
      expect(fs.existsSync(path.join(outputHome, 'cindy-smart-subagent-models.json'))).toBe(true);
      expect(fs.readdirSync(externalHome)).toEqual(['models_cache.json']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
