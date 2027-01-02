import { describe, expect, it } from 'vitest';
import type { Catalog, CatalogModel, Provider } from '@cindy/model-providers';
import {
  allowsCustomModelContextLimitOverride,
  projectSessionContextWindow,
  resolveConfiguredContextWindowValue,
  resolveConfiguredMaxEffectiveWindow,
  resolveRouteContextWindowBounds,
  resolveSessionContextWindow,
  resolveShareClientDefaultWindow,
  resolveVerifiedContextWindow,
} from '../sessionContextWindow';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../llamaCpp';
import { shouldRebuildForModelWindowSwitch } from '../../main/maker-ipc/contextOverflowRollover';

const model: CatalogModel = {
  id: 'gpt-6-astra',
  name: 'Astra',
  contextWindow: 272_000,
  contextWindowVerified: true,
  efforts: ['medium'],
  defaultEffort: 'medium',
};
function provider(id: string, row: CatalogModel = model): Provider {
  return {
    id,
    name: id,
    source: 'builtin',
    agents: ['codex', 'claude-code', 'pi'],
    auth: { method: 'oauth' },
    routing: {},
    models: { codex: [row], 'claude-code': [row], pi: [row] },
  };
}
const session = {
  agentKind: 'cc',
  model: model.id,
  providerId: 'openai',
  contextTokens: 140_500,
  contextWindow: 1_050_000,
};
const catalog: Pick<Catalog, 'providers'> = { providers: [provider('openai')] };

describe('session context read projection', () => {
  it('shares exact-first alias matching with window bounds and rejects ambiguous routes', () => {
    const route = provider('local');
    route.routing['claude-code'] = {
      upstream: 'https://example.invalid',
      authStrategy: 'oauth-passthrough',
      modelIdRewrite: { stripPrefix: 'gateway/' },
    };
    const routes = { providers: [route] };
    const wire = `gateway/${model.id}`;
    expect(resolveVerifiedContextWindow(routes, 'claude-code', 'local', wire)).toBe(272_000);
    expect(resolveRouteContextWindowBounds(routes, 'claude-code', 'local', wire)?.maxWindow).toBe(272_000);
    route.models['claude-code']!.push({ ...model, id: wire, contextWindow: 64_000 });
    expect(resolveVerifiedContextWindow(routes, 'claude-code', 'local', wire)).toBe(64_000);
    route.models['claude-code']!.push({ ...model, id: wire });
    expect(resolveVerifiedContextWindow(routes, 'claude-code', 'local', wire)).toBeNull();
    expect(resolveVerifiedContextWindow({ providers: [provider('a'), provider('b')] },
      'claude-code', null, model.id)).toBeNull();
  });
  it.each(['claude-code', 'codex', 'pi'] as const)('keeps %s history protection bounded when the budget exceeds capacity', (agent) => {
    const routes = { providers: [provider('local', { ...model, contextWindow: 128_000 })] };
    const target = resolveVerifiedContextWindow(routes, agent, 'local', model.id, 1_000_000);
    expect(target).toBe(128_000);
    expect(shouldRebuildForModelWindowSwitch({
      contextTokens: 200_000, currentContextWindow: 272_000, targetContextWindow: target!,
    })).toBe(true);
    expect(resolveVerifiedContextWindow(routes, agent, 'local', model.id, 100_000)).toBe(100_000);
    expect(resolveVerifiedContextWindow(routes, agent, 'local', model.id)).toBe(128_000);
    expect(routes.providers[0].models[agent]?.[0].contextWindow).toBe(128_000);
    expect(resolveVerifiedContextWindow(routes, agent, 'missing', model.id, 1_000_000)).toBeNull();
    const unverified = { providers: [provider('local', { ...model, contextWindowVerified: false })] };
    expect(resolveVerifiedContextWindow(unverified, agent, 'local', model.id, 1_000_000)).toBeNull();
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('allows %s explicit budgets above the default up to the verified maximum', (agent) => {
    const routes = { providers: [provider('xd', { ...model, contextWindow: 272_000, contextWindowMax: 1_000_000 })] };
    for (const budget of [100_000, 800_000, 1_000_000]) {
      expect(resolveVerifiedContextWindow(routes, agent, 'xd', model.id, budget)).toBe(budget);
    }
    expect(resolveVerifiedContextWindow(routes, agent, 'xd', model.id, 2_000_000)).toBe(1_000_000);
    const raised = resolveVerifiedContextWindow(routes, agent, 'xd', model.id, 1_000_000)!;
    expect(shouldRebuildForModelWindowSwitch({
      contextTokens: 700_000, currentContextWindow: 800_000, targetContextWindow: raised,
    })).toBe(false);
    const reset = resolveVerifiedContextWindow(routes, agent, 'xd', model.id, null)!;
    expect(reset).toBe(272_000);
    expect(shouldRebuildForModelWindowSwitch({
      contextTokens: 700_000, currentContextWindow: raised, targetContextWindow: reset,
    })).toBe(true);
    const unverified = { providers: [provider('xd', { ...model, contextWindowMax: 1_000_000, contextWindowVerified: false })] };
    expect(resolveVerifiedContextWindow(unverified, agent, 'xd', model.id, 1_000_000)).toBeNull();
  });

  it.each([undefined, 0, -1, NaN, Infinity])('falls back to the verified window for invalid maximum %s', (contextWindowMax) => {
    const routes = { providers: [provider('xd', { ...model, contextWindowMax })] };
    expect(resolveVerifiedContextWindow(routes, 'codex', 'xd', model.id, 1_000_000)).toBe(272_000);
  });

  it.each(['cc', 'claude-code', 'pi', 'codex'])(
    'preserves the applied %s history budget when catalog or settings change',
    (agentKind) => {
      for (const contextWindow of [1_000, 32_000, 500_000, 1_050_000]) {
        const saved = { ...session, agentKind, contextWindow, contextWindowRuntime: contextWindow };
        expect(projectSessionContextWindow(saved, () => 272_000)).toBe(saved);
      }
      const unknown = { ...session, agentKind, contextWindow: 0 };
      expect(projectSessionContextWindow(unknown, () => 32_000))
        .toEqual({ ...unknown, contextWindow: 32_000 });
    },
  );

  it.each([undefined, null, 500_000])('corrects unproven legacy windows with runtime marker %s', (contextWindowRuntime) => {
    const legacy = { ...session, contextWindowRuntime };
    expect(projectSessionContextWindow(legacy, (row) => resolveSessionContextWindow(catalog, row)))
      .toEqual({ ...legacy, contextWindow: 272_000 });
    expect(legacy.contextWindow).toBe(1_050_000);
    expect(projectSessionContextWindow(legacy, () => null)).toBe(legacy);
  });

  it('does not fill a shared route from the local namesake when rereading a session', () => {
    const shared = { ...session, agentDeviceId: 'share:team', contextWindow: 0 };
    const shareCatalog = { providers: [provider('openai', { ...model, contextWindow: 1_000_000 })] };
    const read = (row: typeof shared & { contextWindowRuntime?: number; remoteHostId?: string }) =>
      projectSessionContextWindow(row, route => resolveSessionContextWindow(catalog, route));
    expect(resolveSessionContextWindow(shareCatalog, shared)).toBe(1_000_000);
    expect(read(shared)).toEqual(shared);
    expect(read({ ...shared, contextWindow: 400_000, contextWindowRuntime: 400_000 }).contextWindow).toBe(400_000);
    expect(read({ ...shared, remoteHostId: 'ssh' }).contextWindow).toBe(272_000);
  });

  it('does not fill a remote-computer route from the local namesake when rereading a session', () => {
    const remote = { ...session, agentDeviceId: 'device-b', contextWindow: 0 };
    const read = (row: typeof remote & { contextWindowRuntime?: number; remoteHostId?: string }) =>
      projectSessionContextWindow(row, route => resolveSessionContextWindow(catalog, route));
    expect(read(remote)).toEqual(remote);
    expect(read({ ...remote, contextWindow: 400_000, contextWindowRuntime: 400_000 }).contextWindow).toBe(400_000);
    expect(read({ ...remote, remoteHostId: 'ssh' }).contextWindow).toBe(272_000);
  });

  it('uses the actual provider, preserving explicit long-window overrides', () => {
    const routes = {
      providers: [provider('openai'), provider('custom', { ...model, contextWindow: 872_000 })],
    };
    expect(resolveSessionContextWindow(routes, { ...session, providerId: 'custom' })).toBe(872_000);
    expect(resolveSessionContextWindow(routes, session)).toBe(272_000);
    expect(resolveSessionContextWindow(routes, { ...session, providerId: null })).toBeNull();
    expect(resolveSessionContextWindow(routes, { ...session, providerId: 'missing' })).toBeNull();
  });

  it('preserves Codex and Pi runtime snapshots and unknown or unverified routes', () => {
    for (const saved of [
      { ...session, agentKind: 'pi' },
      { ...session, agentKind: 'codex', contextWindow: 258_400 },
      { ...session, agentKind: 'codex', contextWindow: 828_400 },
      { ...session, model: '' },
    ]) {
      expect(
        projectSessionContextWindow(saved, (row) => resolveSessionContextWindow(catalog, row)),
      ).toBe(saved);
    }
    const unknown = { providers: [provider('openai', { ...model, contextWindowVerified: false })] };
    expect(resolveSessionContextWindow(unknown, session)).toBeNull();
    expect(resolveSessionContextWindow({ providers: [] }, session)).toBeNull();
  });

  it('follows catalog refresh without retaining an earlier result', () => {
    const before = { providers: [provider('openai', { ...model, contextWindow: 1_050_000 })] };
    expect(resolveSessionContextWindow(before, session)).toBe(1_050_000);
    expect(resolveSessionContextWindow(catalog, session)).toBe(272_000);
  });
});

describe('route context window bounds', () => {
  const boundsFor = (row: CatalogModel) =>
    resolveRouteContextWindowBounds(
      { providers: [provider('openai', row)] } as unknown as Pick<Catalog, 'providers'>,
      'claude-code',
      'openai',
      row.id,
    );

  it('uses a verified context window as the physical max', () => {
    expect(boundsFor({ ...model, contextWindow: 1_000_000 })).toEqual({
      providerId: 'openai', defaultWindow: 1_000_000, maxWindow: 1_000_000,
    });
  });

  it('prefers a declared max over the verified context window', () => {
    expect(boundsFor({ ...model, contextWindow: 200_000, contextWindowMax: 1_000_000 })).toEqual({
      providerId: 'openai', defaultWindow: 200_000, maxWindow: 1_000_000,
    });
  });

  it('keeps an unverified declared max as the ceiling', () => {
    expect(boundsFor({
      ...model, contextWindow: 200_000, contextWindowMax: 400_000, contextWindowVerified: false,
    })).toEqual({ providerId: 'openai', defaultWindow: 200_000, maxWindow: 400_000 });
  });

  it('does not promote an unverified fallback context window to a ceiling', () => {
    expect(boundsFor({ ...model, contextWindow: 200_000, contextWindowVerified: false })).toEqual({
      providerId: 'openai', defaultWindow: 200_000, maxWindow: null,
    });
  });

  it('falls back to a declared max when the route has no context window', () => {
    expect(boundsFor({
      ...model, contextWindow: 0, contextWindowMax: 400_000, contextWindowVerified: false,
    })).toEqual({ providerId: 'openai', defaultWindow: 400_000, maxWindow: 400_000 });
  });

  it('reports nothing for an ambiguous or empty route', () => {
    const row = { ...model, contextWindow: 200_000, contextWindowVerified: false };
    expect(resolveRouteContextWindowBounds(
      { providers: [provider('a', row), provider('b', row)] } as unknown as Pick<Catalog, 'providers'>,
      'claude-code',
      null,
      row.id,
    )).toBeNull();
    expect(boundsFor({ ...model, contextWindow: 0, contextWindowVerified: false })).toBeNull();
  });

  it('clamps ordinary remote routes to host override while letting provider share reach catalog max', () => {
    const row: CatalogModel = {
      ...model,
      contextWindow: 1_000_000,
      contextWindowMax: 1_000_000,
      contextWindowOverride: 300_000,
      contextWindowVerified: true,
    };
    const catalog = { providers: [provider('openai', row)] } as unknown as Pick<Catalog, 'providers'>;
    expect(resolveRouteContextWindowBounds(catalog, 'claude-code', 'openai', row.id, 'remote')).toEqual({
      providerId: 'openai', defaultWindow: 300_000, maxWindow: 300_000,
    });
    expect(resolveRouteContextWindowBounds(catalog, 'claude-code', 'openai', row.id, 'share')).toEqual({
      providerId: 'openai', defaultWindow: 300_000, maxWindow: 1_000_000,
    });
  });
});

describe('share client default window', () => {
  it('caps a configured limit only when a catalog maximum is known', () => {
    expect(resolveShareClientDefaultWindow(1_200_000, 400_000, 1_000_000)).toBe(1_000_000);
    expect(resolveShareClientDefaultWindow(600_000, 400_000, 1_000_000)).toBe(600_000);
    expect(resolveShareClientDefaultWindow(1_200_000, 400_000, null)).toBe(1_200_000);
    expect(resolveShareClientDefaultWindow(null, 400_000, 1_000_000)).toBe(400_000);
  });
});

describe('custom user provider model context limit overrides', () => {
  const declaredRow: CatalogModel = {
    ...model,
    id: 'Qwen3.8-FN-NVFP4-DQ6_K',
    name: 'Qwen3.8',
    contextWindow: 262_144,
    contextWindowMax: 262_144,
    contextWindowVerified: true,
  };

  function providerWith(overrides: Partial<Provider>, row: CatalogModel = declaredRow): Provider {
    return {
      ...provider(overrides.id ?? 'basalt', row),
      auth: { method: 'apiKey' },
      ...overrides,
      models: { codex: [row], 'claude-code': [row], pi: [row] },
    };
  }

  it.each(['pi', 'claude-code', 'codex'] as const)(
    'honors an explicit modelLimit above the declared verified window for a user custom provider (%s) while keeping session budgets tighten-only',
    (agent) => {
      const basalt = providerWith({ id: 'basalt', source: 'user', auth: { method: 'apiKey' } });
      const routes = { providers: [basalt] };
      expect(allowsCustomModelContextLimitOverride(basalt)).toBe(true);
      expect(
        resolveConfiguredContextWindowValue({
          catalog: routes,
          agent,
          sourceProviderId: 'basalt',
          modelId: declaredRow.id,
          modelLimit: 524_288,
        }),
      ).toBe(524_288);
      expect(
        resolveConfiguredContextWindowValue({
          catalog: routes,
          agent,
          sourceProviderId: 'basalt',
          modelId: declaredRow.id,
          modelLimit: 524_288,
          verification: 'required',
        }),
      ).toBe(524_288);
      expect(
        resolveConfiguredContextWindowValue({
          catalog: routes,
          agent,
          sourceProviderId: 'basalt',
          modelId: declaredRow.id,
          sessionBudget: 300_000,
          modelLimit: 524_288,
        }),
      ).toBe(300_000);
      expect(
        resolveConfiguredContextWindowValue({
          catalog: routes,
          agent,
          sourceProviderId: 'basalt',
          modelId: declaredRow.id,
          sessionBudget: 700_000,
          modelLimit: 524_288,
        }),
      ).toBe(524_288);
      expect(
        resolveConfiguredContextWindowValue({
          catalog: routes,
          agent,
          sourceProviderId: 'basalt',
          modelId: declaredRow.id,
          sessionBudget: 524_288,
          modelLimit: null,
        }),
      ).toBe(262_144);
      expect(
        resolveConfiguredMaxEffectiveWindow({
          catalog: routes,
          agent,
          sourceProviderId: 'basalt',
          modelId: declaredRow.id,
          modelLimit: 524_288,
        }),
      ).toBe(524_288);
      expect(
        resolveConfiguredMaxEffectiveWindow({
          catalog: routes,
          agent,
          sourceProviderId: 'basalt',
          modelId: declaredRow.id,
          modelLimit: null,
        }),
      ).toBe(262_144);
    },
  );

  it('projects custom user provider contextWindowOverride on catalog and remote routes without raising share guest ceiling', () => {
    const overriddenRow: CatalogModel = { ...declaredRow, contextWindowOverride: 524_288 };
    const routes = { providers: [providerWith({ id: 'basalt', source: 'user' }, overriddenRow)] };
    expect(resolveRouteContextWindowBounds(routes, 'pi', 'basalt', declaredRow.id, 'catalog')).toEqual({
      providerId: 'basalt',
      defaultWindow: 524_288,
      maxWindow: 524_288,
    });
    expect(resolveRouteContextWindowBounds(routes, 'pi', 'basalt', declaredRow.id, 'remote')).toEqual({
      providerId: 'basalt',
      defaultWindow: 524_288,
      maxWindow: 524_288,
    });
    expect(resolveRouteContextWindowBounds(routes, 'pi', 'basalt', declaredRow.id, 'share')).toEqual({
      providerId: 'basalt',
      defaultWindow: 262_144,
      maxWindow: 262_144,
    });
  });

  it.each([
    { label: 'builtin provider', overrides: { id: 'xd', source: 'builtin' as const } },
    { label: 'gateway provider with user source projection', overrides: { id: 'xd', source: 'user' as const } },
    { label: 'organization provider', overrides: { id: 'org-gateway', source: 'organization' as const } },
    { label: 'managed llama.cpp', overrides: { id: MANAGED_LLAMACPP_PROVIDER_ID, source: 'user' as const, auth: { method: 'none' as const } } },
    { label: 'native codex subscription account', overrides: { id: 'codex-acct-2', source: 'user' as const, auth: { method: 'oauth' as const, native: 'codex' as const } } },
    { label: 'native claude subscription account', overrides: { id: 'claude-acct-2', source: 'user' as const, auth: { method: 'oauth' as const, native: 'claude' as const } } },
    { label: 'native xai subscription account', overrides: { id: 'xai-acct-2', source: 'user' as const, auth: { method: 'oauth' as const, native: 'xai' as const } } },
    { label: 'subscription pool provider', overrides: { id: 'openai-pool-1', source: 'user' as const, auth: { method: 'oauth' as const }, subscriptionPool: 'openai' as const } },
  ])('keeps $label strictly capped at the declared verified window', ({ overrides }) => {
    const entry = providerWith(overrides, { ...declaredRow, contextWindowOverride: 524_288 });
    const routes = { providers: [entry] };
    expect(allowsCustomModelContextLimitOverride(entry)).toBe(false);
    expect(
      resolveConfiguredContextWindowValue({
        catalog: routes,
        agent: 'pi',
        sourceProviderId: entry.id,
        modelId: declaredRow.id,
        modelLimit: 524_288,
      }),
    ).toBe(262_144);
    expect(
      resolveConfiguredContextWindowValue({
        catalog: routes,
        agent: 'pi',
        sourceProviderId: entry.id,
        modelId: declaredRow.id,
        sessionBudget: 300_000,
        modelLimit: 524_288,
      }),
    ).toBe(262_144);
    expect(
      resolveConfiguredMaxEffectiveWindow({
        catalog: routes,
        agent: 'pi',
        sourceProviderId: entry.id,
        modelId: declaredRow.id,
        modelLimit: 524_288,
      }),
    ).toBe(262_144);
    expect(resolveRouteContextWindowBounds(routes, 'pi', entry.id, declaredRow.id, 'remote')).toEqual({
      providerId: entry.id,
      defaultWindow: 262_144,
      maxWindow: 262_144,
    });
  });
});
