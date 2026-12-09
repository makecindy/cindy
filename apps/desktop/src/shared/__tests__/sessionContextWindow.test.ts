import { describe, expect, it } from 'vitest';
import type { Catalog, CatalogModel, Provider } from '@cindy/model-providers';
import { clampManagedOllamaContextWindow, clampManagedOllamaModelContextWindow, projectSessionContextWindow, resolvePiNativeModelContextCapacity, resolveRouteContextWindowBounds, resolveSessionContextWindow, resolveVerifiedContextWindow } from '../sessionContextWindow';
import { shouldRebuildForModelWindowSwitch } from '../../main/maker-ipc/contextOverflowRollover';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../localModelRuntime';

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
    // 已核实路由：resolveVerifiedContextWindow 按 min(预算, contextWindowMax ?? contextWindow)
    // 夹，contextWindow 就是真容量。
    expect(boundsFor({ ...model, contextWindow: 1_000_000 })).toEqual({
      providerId: 'openai', defaultWindow: 1_000_000, maxWindow: 1_000_000,
    });
  });

  it('caps managed Ollama work budgets at num_ctx, below model capability', () => {
    const row = { ...model, contextWindow: 4_096, contextWindowMax: 128_000 };
    const catalog = { providers: [provider(MANAGED_OLLAMA_PROVIDER_ID, row)] };
    expect(resolveRouteContextWindowBounds(
      catalog, 'pi', MANAGED_OLLAMA_PROVIDER_ID, row.id,
    )).toEqual({
      providerId: MANAGED_OLLAMA_PROVIDER_ID,
      defaultWindow: 4_096,
      maxWindow: 4_096,
    });
    for (const agent of ['pi', 'claude-code', 'codex'] as const) {
      expect(resolveVerifiedContextWindow(
        catalog, agent, MANAGED_OLLAMA_PROVIDER_ID, row.id, 128_000,
      )).toBe(4_096);
      // An omitted provider is resolved from the unique route; it must use the
      // same request-window ceiling rather than the advertised model maximum.
      expect(resolveVerifiedContextWindow(catalog, agent, null, row.id, 128_000)).toBe(4_096);
    }
  });

  it.each(['pi', 'claude-code', 'codex'] as const)(
    'clamps %s model compaction budgets to the Ollama request window',
    (agent) => {
      // Smallest failing case: a saved 64K model budget with Ollama num_ctx=32K.
      const row = { ...model, contextWindow: 32_768, contextWindowMax: 65_536 };
      const catalog = { providers: [provider(MANAGED_OLLAMA_PROVIDER_ID, row)] };
      expect(clampManagedOllamaModelContextWindow(
        catalog, agent, MANAGED_OLLAMA_PROVIDER_ID, row.id, 65_536,
      )).toBe(32_768);
      // Other providers retain their explicit model-level budget semantics.
      expect(clampManagedOllamaModelContextWindow(
        catalog, agent, 'custom-provider', row.id, 65_536,
      )).toBe(65_536);
    },
  );

  it('preserves explicit non-Ollama Pi model limits above the catalog window', () => {
    expect(clampManagedOllamaContextWindow('custom-pi', 256_000, 128_000)).toBe(256_000);
  });

  it('keeps Pi native Ollama capacity separate from its num_ctx work budget', () => {
    // Ollama's default request window can be 4K even when the model supports 1M.
    const nativeCapacity = resolvePiNativeModelContextCapacity(
      MANAGED_OLLAMA_PROVIDER_ID, 4_096, 1_048_576,
    );
    expect(nativeCapacity).toBe(1_048_576);
    // Pi reserves 4K from native capacity for output, while context compaction
    // still uses the smaller request window.
    expect(nativeCapacity! - 4_096).toBeGreaterThan(4_096);
    expect(clampManagedOllamaContextWindow(
      MANAGED_OLLAMA_PROVIDER_ID, nativeCapacity ?? null, 4_096,
    )).toBe(4_096);
  });

  it('prefers a declared max over the verified context window', () => {
    expect(boundsFor({ ...model, contextWindow: 200_000, contextWindowMax: 1_000_000 })).toEqual({
      providerId: 'openai', defaultWindow: 200_000, maxWindow: 1_000_000,
    });
  });

  it('keeps an unverified declared max as the ceiling', () => {
    // 发现流程只拿到 max 的形态：未核实也按它夹（resolveConfiguredContextWindow）。
    expect(boundsFor({
      ...model, contextWindow: 200_000, contextWindowMax: 400_000, contextWindowVerified: false,
    })).toEqual({ providerId: 'openai', defaultWindow: 200_000, maxWindow: 400_000 });
  });

  it('does not promote an unverified fallback context window to a ceiling', () => {
    // 自定义连接未声明窗口：contextWindow 只是兜底默认（DEFAULT_CUSTOM_CONTEXT_WINDOW=200K），
    // main 刻意不按它夹 —— 报成 maxWindow 会把档位基准钉在 200K，让「模型默认 1M」显示成 500%
    // （用户实测报障，2026-09-22）。默认窗口仍要给（没有模型级上限时它就是运行窗口）。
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
});
