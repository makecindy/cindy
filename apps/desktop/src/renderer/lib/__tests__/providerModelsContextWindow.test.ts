import type { AgentKind, CatalogModel, ProviderView } from '@cindy/model-providers';
import { describe, expect, it } from 'vitest';

import { resolveProviderModelContextWindow } from '../providerModels';

const model = (overrides: Partial<CatalogModel> = {}): CatalogModel => ({
  id: 'custom-model',
  name: 'Custom Model',
  contextWindow: 500_000,
  efforts: [],
  defaultEffort: null,
  ...overrides,
});

const provider = (
  agent: AgentKind,
  models: CatalogModel[],
  id = 'custom-source',
): ProviderView =>
  ({
    id,
    name: id,
    connected: true,
    agents: [agent],
    routing: { [agent]: {} },
    models: { [agent]: models },
  }) as unknown as ProviderView;

describe('resolveProviderModelContextWindow effective windows', () => {
  const agent: AgentKind = 'claude-code';
  const unverified = model();
  const explicit = model({ contextWindowVerified: true, contextWindowExplicit: true });

  it('does not treat an unverified catalog placeholder as a usable target window', () => {
    expect(
      resolveProviderModelContextWindow({
        providers: [provider(agent, [unverified])],
        providerId: 'custom-source',
        modelId: unverified.id,
        agentKind: agent,
      }),
    ).toBeUndefined();
  });

  it('uses the task budget for an unverified model when the budget is known', () => {
    const params = {
      providers: [provider(agent, [unverified])],
      providerId: 'custom-source',
      modelId: unverified.id,
      agentKind: agent,
    };
    expect(resolveProviderModelContextWindow({ ...params, sessionBudget: 1_000_000 })).toBe(1_000_000);
    expect(resolveProviderModelContextWindow({ ...params, sessionBudget: 300_000 })).toBe(300_000);
  });

  it('clamps an unverified model by its declared catalog maximum', () => {
    const discovered = model({ contextWindow: 500_000, contextWindowMax: 400_000, contextWindowVerified: false });
    expect(
      resolveProviderModelContextWindow({
        providers: [provider(agent, [discovered])],
        providerId: 'custom-source',
        modelId: discovered.id,
        agentKind: agent,
        sessionBudget: 10_000_000,
      }),
    ).toBe(400_000);
    expect(
      resolveProviderModelContextWindow({
        providers: [provider(agent, [discovered])],
        providerId: 'custom-source',
        modelId: discovered.id,
        agentKind: agent,
      }),
    ).toBeUndefined();
  });

  it('keeps an explicitly configured 500K window', () => {
    const params = {
      providers: [provider(agent, [explicit])],
      providerId: 'custom-source',
      modelId: explicit.id,
      agentKind: agent,
    };
    expect(resolveProviderModelContextWindow(params)).toBe(500_000);
    expect(resolveProviderModelContextWindow({ ...params, sessionBudget: 1_000_000 })).toBe(500_000);
  });

  it('applies the budget, catalog maximum and model-level limit to verified models', () => {
    const verified = model({ contextWindow: 200_000, contextWindowMax: 1_000_000, contextWindowVerified: true });
    const params = {
      providers: [provider(agent, [verified])],
      providerId: 'custom-source',
      modelId: verified.id,
      agentKind: agent,
    };
    expect(resolveProviderModelContextWindow(params)).toBe(200_000);
    expect(resolveProviderModelContextWindow({ ...params, sessionBudget: 1_000_000 })).toBe(1_000_000);
    expect(resolveProviderModelContextWindow({ ...params, sessionBudget: 100_000 })).toBe(100_000);
    expect(
      resolveProviderModelContextWindow({ ...params, sessionBudget: 1_000_000, modelLimit: 300_000 }),
    ).toBe(300_000);
    expect(
      resolveProviderModelContextWindow({ ...params, sessionBudget: 1_000_000, modelLimit: null }),
    ).toBe(1_000_000);
  });

  it('honors a saved model-level limit on an unverified route', () => {
    const limited = model({ contextWindowOverride: 262_144 });
    expect(
      resolveProviderModelContextWindow({
        providers: [provider(agent, [limited])],
        providerId: 'custom-source',
        modelId: limited.id,
        agentKind: agent,
      }),
    ).toBe(262_144);
  });

  it('preserves the raw placeholder lookup for Pi and explicitly non-effective callers', () => {
    const piProvider = provider('pi', [unverified]);
    expect(
      resolveProviderModelContextWindow({
        providers: [piProvider],
        providerId: 'custom-source',
        modelId: unverified.id,
        agentKind: 'pi',
      }),
    ).toBe(500_000);
    expect(
      resolveProviderModelContextWindow({
        providers: [provider(agent, [unverified])],
        providerId: 'custom-source',
        modelId: unverified.id,
        agentKind: agent,
        effectiveWindow: false,
      }),
    ).toBe(500_000);
  });

  it('honors custom user provider contextWindowOverride for Pi while capping non-custom providers', () => {
    const declared = model({
      id: 'Qwen3.8-FN-NVFP4-DQ6_K',
      contextWindow: 262_144,
      contextWindowMax: 262_144,
      contextWindowVerified: true,
      contextWindowOverride: 524_288,
    });
    const basalt: ProviderView = {
      ...provider('pi', [declared], 'basalt'),
      source: 'user',
      auth: { method: 'apiKey' },
    };
    const builtin: ProviderView = {
      ...provider('pi', [declared], 'xd'),
      source: 'builtin',
      auth: { method: 'apiKey' },
    };
    expect(
      resolveProviderModelContextWindow({
        providers: [basalt],
        providerId: 'basalt',
        modelId: declared.id,
        agentKind: 'pi',
      }),
    ).toBe(524_288);
    expect(
      resolveProviderModelContextWindow({
        providers: [basalt],
        providerId: 'basalt',
        modelId: declared.id,
        agentKind: 'pi',
        sessionBudget: 300_000,
      }),
    ).toBe(300_000);
    expect(
      resolveProviderModelContextWindow({
        providers: [builtin],
        providerId: 'xd',
        modelId: declared.id,
        agentKind: 'pi',
      }),
    ).toBe(262_144);
  });
});
