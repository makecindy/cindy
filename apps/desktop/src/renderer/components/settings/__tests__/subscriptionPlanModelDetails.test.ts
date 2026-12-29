import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import type { AgentKind, CatalogModel, ProviderRuntimeModelConfig, ProviderView } from '@cindy/model-providers';

import { applyExistingModelLocalPatch } from '../../../../main/maker-host/model-plane/localCatalogOverrides';
import {
  beginProviderImportConfirm, createProviderImportDraftFromRest, previewProviderImport,
} from '../../../../main/provider-import/providerImport';
import { providerViewToCustomProviderConfig } from '../../../lib/customProviders';
import { subscriptionPlanModelDetails } from '../subscriptionPlanModelDetails';

const AGENTS = ['claude-code', 'codex', 'pi'] as const;
const MODEL_ID = 'deepseek-v4.1-flash-economy';
type Config = Parameters<typeof buildUserProvider>[0];
type Extra = Partial<ProviderRuntimeModelConfig>;

const presetOf = (id: string) => BUNDLED_CATALOG.presets!.find(item => item.id === id)!;
const arkPreset = presetOf('volcengine-agent-plan');
const presetWindow = arkPreset.runtimes.pi!.models.find(item => item.id === MODEL_ID)!.contextWindow!;
const view = (config: Config, presets = BUNDLED_CATALOG.presets) => ({
  ...buildUserProvider(config, { presets, modelRegistry: BUNDLED_CATALOG.modelRegistry ?? undefined }), connected: true,
}) as ProviderView;
const planConfig = (extra: Partial<Record<AgentKind, Extra>>, preset = arkPreset, id = MODEL_ID): Config => ({
  id: 'plan', name: 'Plan', runtimes: Object.fromEntries(AGENTS.filter(agent => preset.runtimes[agent]).map(agent => [agent, {
    ...preset.runtimes[agent]!, catalogPresetId: preset.id, models: [{ id, name: 'Model', ...extra[agent] }],
  }])),
});
const everyAgent = (extra: Extra) => Object.fromEntries(AGENTS.map(agent => [agent, extra]));
const modelOf = (provider: ProviderView, agent: AgentKind): CatalogModel => provider.models[agent]![0];
const shown = (provider: ProviderView, agent: AgentKind) =>
  subscriptionPlanModelDetails(provider, agent, modelOf(provider, agent))!.contextWindow;

describe('subscription plan context window', () => {
  it.each(AGENTS)('shows the configured window %s runs with instead of the preset or discovered one', (agent) => {
    for (const discoveredMetadata of [undefined, { contextWindow: 1_024_000 }]) {
      const provider = view(planConfig(everyAgent({ contextWindow: 500_000, discoveredMetadata })));
      expect(modelOf(provider, agent).contextWindow).toBe(500_000);
      expect(shown(provider, agent)).toBe(500_000);
    }
  });

  it.each(AGENTS)('keeps discovered before preset for %s without a configured window', (agent) => {
    expect(shown(view(planConfig(everyAgent({ discoveredMetadata: { contextWindow: 1_024_000 } }))), agent)).toBe(1_024_000);
    expect(shown(view(planConfig({})), agent)).toBe(presetWindow);
  });

  it.each(AGENTS)('keeps an undeclared window unknown for %s', (agent) => {
    const provider = view(planConfig({}, arkPreset, 'unlisted-economy'));
    expect(modelOf(provider, agent)).toMatchObject({ contextWindow: 500_000 });
    expect(shown(provider, agent)).toBeUndefined();
  });

  it('resolves each engine on its own when only one is configured', () => {
    const provider = view(planConfig({ codex: { contextWindow: 500_000 } }));
    expect(AGENTS.map(agent => shown(provider, agent))).toEqual([presetWindow, 500_000, presetWindow]);
  });

  it('shows the window carried by a provider deep link', () => {
    const scope = { dataOwnerId: 'owner', generation: 1 };
    const payload = { kind: 'custom', name: 'Synthetic', auth: { method: 'apiKey', apiKey: 'FAKE' }, endpoints: [{
      protocol: 'openai-chat', baseUrl: arkPreset.runtimes.pi!.baseUrl, targets: ['codex', 'pi'],
      models: [{ id: MODEL_ID, name: 'Model', contextWindow: 500_000 }],
    }] };
    const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const importId = createProviderImportDraftFromRest(`provider/import?v=1&data=${data}`)!;
    previewProviderImport(importId, scope, []);
    const { draft } = beginProviderImportConfirm(importId, scope, []);
    const provider = view((draft as { config: Config }).config);
    expect([shown(provider, 'codex'), shown(provider, 'pi')]).toEqual([500_000, 500_000]);
  });

  it('keeps a stored window through an edit round trip and a preset refresh', () => {
    const stored = view(planConfig(everyAgent({ contextWindow: 500_000 })));
    const refreshed = BUNDLED_CATALOG.presets!.map(item => item.id !== arkPreset.id ? item : {
      ...item, runtimes: Object.fromEntries(Object.entries(item.runtimes).map(([agent, runtime]) => [agent, {
        ...runtime!, models: runtime!.models.map(model => ({ ...model, contextWindow: 1_024_000 })),
      }])),
    });
    const provider = view(providerViewToCustomProviderConfig(stored), refreshed);
    expect(AGENTS.map(agent => [modelOf(provider, agent).contextWindow, shown(provider, agent)]))
      .toEqual(AGENTS.map(() => [500_000, 500_000]));
  });

  it('follows a local catalog patch layered over the configured window', () => {
    const provider = view(planConfig(everyAgent({ contextWindow: 500_000 })));
    for (const agent of AGENTS) {
      const patched = applyExistingModelLocalPatch('plan', agent, modelOf(provider, agent), {
        additions: {}, patches: { [`plan:${MODEL_ID}`]: { base: { contextWindow: 300_000 } } },
      } as unknown as Parameters<typeof applyExistingModelLocalPatch>[3]);
      expect(patched.contextWindow).toBe(300_000);
      expect(subscriptionPlanModelDetails(provider, agent, patched)!.contextWindow).toBe(300_000);
    }
  });

  describe('after an online catalog refresh', () => {
    const refreshed = (contextWindow: number | undefined) => {
      const presets = structuredClone(BUNDLED_CATALOG.presets!);
      for (const runtime of Object.values(presets.find(item => item.id === arkPreset.id)!.runtimes)) {
        const model = runtime!.models.find(item => item.id === MODEL_ID)!;
        if (contextWindow === undefined) delete model.contextWindow;
        else model.contextWindow = contextWindow;
      }
      return presets;
    };

    it.each(AGENTS)('shows the refreshed window %s runs with', (agent) => {
      for (const extra of [{}, { discoveredMetadata: {} }]) {
        const provider = view(planConfig(everyAgent(extra)), refreshed(1_024_000));
        expect(modelOf(provider, agent)).toMatchObject({ contextWindow: 1_024_000, contextWindowVerified: true });
        expect(shown(provider, agent)).toBe(1_024_000);
      }
    });

    it.each(AGENTS)('keeps configured, then discovered, ahead of the refreshed window for %s', (agent) => {
      const discoveredMetadata = { contextWindow: 800_000 };
      expect(shown(view(planConfig(everyAgent({ discoveredMetadata })), refreshed(1_024_000)), agent)).toBe(800_000);
      expect(shown(view(planConfig(everyAgent({ contextWindow: 500_000, discoveredMetadata })), refreshed(1_024_000)), agent)).toBe(500_000);
    });

    it.each(AGENTS)('does not present an unverified fallback as the window for %s', (agent) => {
      const provider = view(planConfig({}), refreshed(undefined));
      expect(modelOf(provider, agent).contextWindow).toBe(500_000);
      expect(modelOf(provider, agent).contextWindowVerified).not.toBe(true);
      expect(shown(provider, agent)).toBe(presetWindow);
    });

    it.each(AGENTS)('keeps a saved limit out of the default window for %s', (agent) => {
      const provider = view(planConfig({}), refreshed(1_024_000));
      const limited = { ...modelOf(provider, agent), contextWindowOverride: 300_000 };
      expect(subscriptionPlanModelDetails(provider, agent, limited)!.contextWindow).toBe(1_024_000);
    });
  });

  it.each(AGENTS)('keeps a verified public window unknown when the plan does not declare one for %s', (agent) => {
    const provider = view(planConfig({}, arkPreset, 'kimi-k3'));
    expect(modelOf(provider, agent).contextWindowVerified).toBe(true);
    expect(shown(provider, agent)).toBeUndefined();
  });

  it('changes only the working window for other plans', () => {
    for (const preset of BUNDLED_CATALOG.presets!) {
      for (const agent of AGENTS) {
        const declared = preset.runtimes[agent]?.models.find(item => item.contextWindow !== undefined && !item.route);
        if (!declared) continue;
        const plain = view(planConfig({ [agent]: {} }, preset, declared.id));
        const pinned = view(planConfig({ [agent]: { contextWindow: 123_000 } }, preset, declared.id));
        const before = subscriptionPlanModelDetails(plain, agent, modelOf(plain, agent));
        const after = subscriptionPlanModelDetails(pinned, agent, modelOf(pinned, agent));
        expect(after, `${preset.id}:${agent}`).toEqual(before && { ...before, contextWindow: 123_000 });
      }
    }
  });
});
