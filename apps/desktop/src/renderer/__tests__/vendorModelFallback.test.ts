import { describe, it, expect } from 'vitest';
import type { CatalogModel, Provider, ProviderView } from '@cindy/model-providers';

import { shouldFallbackVendorModel } from '@/features/cc-agent/lib/vendorModelFallback';

function model(id: string): CatalogModel {
  return { id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null };
}

function provider(
  id: string,
  source: Provider['source'],
  models: Partial<Record<'claude-code' | 'codex' | 'pi', string[]>>,
): ProviderView {
  const agents = Object.keys(models) as Array<'claude-code' | 'codex' | 'pi'>;
  return {
    id,
    name: id,
    source,
    agents,
    auth: { method: source === 'user' ? 'apiKey' : 'managed' },
    routing: {},
    models: {
      ...(models['claude-code'] ? { 'claude-code': models['claude-code'].map(model) } : {}),
      ...(models.codex ? { codex: models.codex.map(model) } : {}),
      ...(models.pi ? { pi: models.pi.map(model) } : {}),
    },
    connected: true,
  };
}

const PROVIDERS: ProviderView[] = [
  provider('anthropic', 'builtin', { 'claude-code': ['claude-opus-4-8', 'claude-haiku-4-5'] }),
  provider('openai', 'builtin', { codex: ['gpt-5.5', 'gpt-5.4'] }),
  provider('xd', 'builtin', { 'claude-code': ['gpt-5.4'], codex: ['gpt-5.5', 'gpt-5.4'] }),
  provider('mimo', 'user', { 'claude-code': ['claude-mimo'], codex: ['mimo-codex'] }),
  provider('pi-local', 'user', { pi: ['pi-local-model', 'gpt-5.4'] }),
];

describe('shouldFallbackVendorModel', () => {
  const subscriptionRoutes = [
    provider('openai', 'builtin', {
      codex: ['gpt-6-astra'],
      pi: ['chatgpt/gpt-6-astra'],
    }),
    provider('xd', 'builtin', { pi: ['glm-5.3'] }),
  ];

  it('does not repair the old model while a cross-engine intent masks it', () => {
    expect(shouldFallbackVendorModel(subscriptionRoutes, 'gpt-6-astra', 'pi')).toBe(true);
    expect(shouldFallbackVendorModel(subscriptionRoutes, 'gpt-6-astra', 'pi', {
      hasSwitchIntent: true,
    })).toBe(false);
    expect(shouldFallbackVendorModel(subscriptionRoutes, 'gpt-6-astra', 'codex')).toBe(false);
  });

  it('preserves a bound route after intent consumption, even with a partial catalog', () => {
    expect(shouldFallbackVendorModel(subscriptionRoutes, 'chatgpt/gpt-6-astra', 'pi', {
      providerId: 'openai',
    })).toBe(false);
    expect(shouldFallbackVendorModel(subscriptionRoutes, 'gpt-6-astra', 'pi', {
      providerId: 'openai',
    })).toBe(false);
  });

  it('preserves host-authoritative selection when a phone or remote desktop switches it', () => {
    expect(shouldFallbackVendorModel(subscriptionRoutes, 'gpt-6-astra', 'pi', {
      hasSwitchIntent: true,
    })).toBe(false);
    expect(shouldFallbackVendorModel(subscriptionRoutes, 'gpt-6-astra', 'pi', {
      isRemote: true,
    })).toBe(false);
  });

  it('keeps a custom (mimo) codex model in a codex session (the fixed bug)', () => {
    expect(shouldFallbackVendorModel(PROVIDERS, 'mimo-codex', 'codex')).toBe(false);
  });

  it('keeps gpt-5.4 in a codex session even though cc also offers it (no id-collision misfire)', () => {
    expect(shouldFallbackVendorModel(PROVIDERS, 'gpt-5.4', 'codex')).toBe(false);
  });

  it('falls back when a codex session holds a claude-only model (genuine cross-vendor)', () => {
    expect(shouldFallbackVendorModel(PROVIDERS, 'claude-opus-4-8', 'codex')).toBe(true);
  });

  it('does NOT fall back for an id unknown to both vendors (stale / legacy / not-loaded)', () => {
    expect(shouldFallbackVendorModel(PROVIDERS, 'gpt-4-turbo-removed', 'codex')).toBe(false);
    expect(shouldFallbackVendorModel(PROVIDERS, 'gpt-5-codex', 'codex')).toBe(false);
  });

  it('does NOT fall back when providers are empty (catalog not loaded yet)', () => {
    expect(shouldFallbackVendorModel([], 'mimo-codex', 'codex')).toBe(false);
  });

  it('is symmetric for cc sessions: custom claude model kept, codex-only model falls back', () => {
    expect(shouldFallbackVendorModel(PROVIDERS, 'claude-mimo', 'claude-code')).toBe(false);
    expect(shouldFallbackVendorModel(PROVIDERS, 'gpt-5.5', 'claude-code')).toBe(true);
    expect(shouldFallbackVendorModel(PROVIDERS, 'gpt-5.4', 'claude-code')).toBe(false);
  });

  it('handles Pi as a real third vendor when checking genuine cross-vendor mismatches', () => {
    expect(shouldFallbackVendorModel(PROVIDERS, 'pi-local-model', 'pi')).toBe(false);
    expect(shouldFallbackVendorModel(PROVIDERS, 'claude-opus-4-8', 'pi')).toBe(true);
    expect(shouldFallbackVendorModel(PROVIDERS, 'gpt-5.4', 'pi')).toBe(false);
  });
});
