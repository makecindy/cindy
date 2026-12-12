import { describe, expect, it, vi } from 'vitest';

import { countProviderRunningTurns, type ProviderLocalLoadDeps, type ProviderLocalLoadRoute } from '../localLoad';

const route = (id: string, patch: Partial<ProviderLocalLoadRoute> = {}): ProviderLocalLoadRoute => ({
  id,
  agentKind: 'claude-code',
  model: 'claude-sonnet-5',
  providerId: 'anthropic',
  agentDeviceId: null,
  remoteHostId: null,
  ...patch,
});

function deps(overrides: Partial<ProviderLocalLoadDeps> = {}): ProviderLocalLoadDeps {
  return {
    listTurnRunningSessions: () => [],
    readSessionRoutes: async () => [],
    resolveImplicitProvider: async () => null,
    hostRunningProviders: () => [],
    ...overrides,
  };
}

describe('countProviderRunningTurns', () => {
  it('counts local tasks by provider and adds tasks run for other computers', async () => {
    const routes = [
      route('a'),
      route('b'),
      route('c', { agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai' }),
      route('d', { agentDeviceId: 'mini' }),
      route('e', { agentDeviceId: 'share:s1' }),
      route('f', { remoteHostId: 'ssh-1' }),
    ];
    const readSessionRoutes = vi.fn(async () => routes);
    const counts = await countProviderRunningTurns(deps({
      listTurnRunningSessions: () => routes.map((r) => r.id),
      readSessionRoutes,
      hostRunningProviders: () => ['anthropic', 'deepseek'],
    }));
    expect(Object.fromEntries(counts)).toEqual({ anthropic: 3, openai: 1, deepseek: 1 });
    expect(readSessionRoutes).toHaveBeenCalledWith(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('resolves tasks without a recorded provider once per model', async () => {
    const resolveImplicitProvider = vi.fn(async (_kind: string, model: string) => (model === 'claude-sonnet-5' ? 'anthropic' : null));
    const counts = await countProviderRunningTurns(deps({
      listTurnRunningSessions: () => ['a', 'b', 'c', 'd'],
      readSessionRoutes: async () => [
        route('a', { providerId: null }),
        route('b', { providerId: null }),
        route('c', { providerId: null, model: 'mystery' }),
        route('d', { providerId: null, model: null }),
      ],
      resolveImplicitProvider,
    }));
    expect(Object.fromEntries(counts)).toEqual({ anthropic: 2 });
    expect(resolveImplicitProvider).toHaveBeenCalledTimes(2);
  });

  it('does not read task records when nothing local is running', async () => {
    const readSessionRoutes = vi.fn(async () => []);
    const counts = await countProviderRunningTurns(deps({ readSessionRoutes, hostRunningProviders: () => ['anthropic'] }));
    expect(Object.fromEntries(counts)).toEqual({ anthropic: 1 });
    expect(readSessionRoutes).not.toHaveBeenCalled();
  });
});
