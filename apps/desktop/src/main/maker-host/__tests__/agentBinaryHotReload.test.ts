import { describe, expect, it, vi } from 'vitest';
import { createAgentBinaryHotReloadHandler, type AgentBinaryHotReloadDeps } from '../agentBinaryHotReload';

function createDeps(): AgentBinaryHotReloadDeps {
  return {
    ensureCodexCliLauncher: vi.fn(),
    refreshActiveCatalog: vi.fn(async () => undefined),
    resetProviderAutoRefreshCooldown: vi.fn(),
    refreshAnthropicModels: vi.fn(async () => true),
    refreshSubscriptionPoolCodexModels: vi.fn(async () => undefined),
    resetCodexModelBackfill: vi.fn(),
    requestCodexModelBackfill: vi.fn(async () => undefined),
    resetCodexApiModelBackfill: vi.fn(),
    requestCodexApiModelBackfill: vi.fn(async () => undefined),
    listAuthenticatedLegacyCodexProviderIds: vi.fn(() => []),
    refreshLegacyCodexProviderModels: vi.fn(async () => true),
    broadcastProviderChanged: vi.fn(),
    scheduleDeferredCodexRestart: vi.fn(),
    settleDeferredCodexRestart: vi.fn(),
    log: {
      info: vi.fn(),
      warn: vi.fn(),
    },
  };
}

describe('createAgentBinaryHotReloadHandler', () => {
  it('refreshes anthropic catalog and models on claude-code hot-update without touching codex hosts', async () => {
    const deps = createDeps();
    const handle = createAgentBinaryHotReloadHandler(deps);

    await handle({
      kind: 'claude-code',
      previousPath: '/userData/claude-code/1.0.0/claude',
      binaryPath: '/userData/claude-code/1.1.0/claude',
      version: '1.1.0',
    });

    expect(deps.resetProviderAutoRefreshCooldown).toHaveBeenCalledExactlyOnceWith('anthropic');
    expect(deps.refreshActiveCatalog).toHaveBeenCalledOnce();
    expect(deps.refreshAnthropicModels).toHaveBeenCalledOnce();
    expect(deps.ensureCodexCliLauncher).not.toHaveBeenCalled();
    expect(deps.refreshSubscriptionPoolCodexModels).not.toHaveBeenCalled();
    expect(deps.scheduleDeferredCodexRestart).not.toHaveBeenCalled();
    expect(deps.settleDeferredCodexRestart).not.toHaveBeenCalled();
  });

  it('refreshes launcher, catalog, all codex accounts/providers, and schedules deferred codex restart on codex hot-update', async () => {
    const deps = createDeps();
    vi.mocked(deps.listAuthenticatedLegacyCodexProviderIds).mockReturnValue(['openai-aaa', 'openai-bbb']);
    const handle = createAgentBinaryHotReloadHandler(deps);

    await handle({
      kind: 'codex',
      previousPath: '/userData/codex-package/0.175.0/bin/codex',
      binaryPath: '/userData/codex-package/0.177.1/bin/codex',
      version: '0.177.1',
    });

    expect(deps.ensureCodexCliLauncher).toHaveBeenCalledExactlyOnceWith('/userData/codex-package/0.177.1/bin/codex');
    expect(deps.resetProviderAutoRefreshCooldown).toHaveBeenCalledExactlyOnceWith('openai');
    expect(deps.refreshActiveCatalog).toHaveBeenCalledOnce();
    expect(deps.resetCodexModelBackfill).toHaveBeenCalledOnce();
    expect(deps.resetCodexApiModelBackfill).toHaveBeenCalledOnce();
    expect(deps.refreshSubscriptionPoolCodexModels).toHaveBeenCalledOnce();
    expect(deps.requestCodexModelBackfill).toHaveBeenCalledOnce();
    expect(deps.requestCodexApiModelBackfill).toHaveBeenCalledOnce();
    expect(deps.refreshLegacyCodexProviderModels).toHaveBeenCalledTimes(2);
    expect(deps.refreshLegacyCodexProviderModels).toHaveBeenNthCalledWith(1, 'openai-aaa');
    expect(deps.refreshLegacyCodexProviderModels).toHaveBeenNthCalledWith(2, 'openai-bbb');
    expect(deps.broadcastProviderChanged).toHaveBeenCalledOnce();
    expect(deps.scheduleDeferredCodexRestart).toHaveBeenCalledExactlyOnceWith('codex-binary-updated');
    expect(deps.settleDeferredCodexRestart).toHaveBeenCalledOnce();
  });

  it('continues remaining refreshes, broadcasts, and settles deferred restart when one refresh rejects', async () => {
    const deps = createDeps();
    vi.mocked(deps.refreshActiveCatalog).mockRejectedValueOnce(new Error('catalog offline'));
    vi.mocked(deps.refreshSubscriptionPoolCodexModels).mockRejectedValueOnce(new Error('pool timeout'));
    vi.mocked(deps.listAuthenticatedLegacyCodexProviderIds).mockReturnValue(['openai-aaa']);
    const handle = createAgentBinaryHotReloadHandler(deps);

    await expect(handle({
      kind: 'codex',
      previousPath: '/userData/codex-package/0.175.0/bin/codex',
      binaryPath: '/userData/codex-package/0.177.1/bin/codex',
      version: '0.177.1',
    })).resolves.toBeUndefined();

    expect(deps.requestCodexModelBackfill).toHaveBeenCalledOnce();
    expect(deps.requestCodexApiModelBackfill).toHaveBeenCalledOnce();
    expect(deps.refreshLegacyCodexProviderModels).toHaveBeenCalledExactlyOnceWith('openai-aaa');
    expect(deps.broadcastProviderChanged).toHaveBeenCalledOnce();
    expect(deps.scheduleDeferredCodexRestart).toHaveBeenCalledExactlyOnceWith('codex-binary-updated');
    expect(deps.settleDeferredCodexRestart).toHaveBeenCalledOnce();
    expect(deps.log.warn).toHaveBeenCalledTimes(2);
  });

  it('serializes and coalesces overlapping updates for the same engine kind', async () => {
    const deps = createDeps();
    const firstCatalog = Promise.withResolvers<void>();
    vi.mocked(deps.refreshActiveCatalog).mockReturnValueOnce(firstCatalog.promise);
    const handle = createAgentBinaryHotReloadHandler(deps);

    const first = handle({ kind: 'codex', previousPath: '/codex/0', binaryPath: '/codex/1', version: '0.177.0' });
    const second = handle({ kind: 'codex', previousPath: '/codex/1', binaryPath: '/codex/2', version: '0.177.1' });
    const third = handle({ kind: 'codex', previousPath: '/codex/2', binaryPath: '/codex/3', version: '0.177.2' });

    expect(deps.ensureCodexCliLauncher).toHaveBeenCalledExactlyOnceWith('/codex/1');
    firstCatalog.resolve();
    await Promise.all([first, second, third]);

    expect(deps.ensureCodexCliLauncher).toHaveBeenCalledTimes(2);
    expect(deps.ensureCodexCliLauncher).toHaveBeenNthCalledWith(1, '/codex/1');
    expect(deps.ensureCodexCliLauncher).toHaveBeenNthCalledWith(2, '/codex/3');
  });

  it('catches synchronous errors without rejecting and still drains queued newer updates', async () => {
    const deps = createDeps();
    const firstCatalog = Promise.withResolvers<void>();
    vi.mocked(deps.refreshActiveCatalog).mockReturnValueOnce(firstCatalog.promise);
    vi.mocked(deps.ensureCodexCliLauncher).mockImplementationOnce(() => {
      throw new Error('launcher EACCES');
    });
    vi.mocked(deps.broadcastProviderChanged).mockImplementationOnce(() => {
      throw new Error('broadcast failed');
    });
    const handle = createAgentBinaryHotReloadHandler(deps);

    const first = handle({ kind: 'codex', previousPath: '/codex/0', binaryPath: '/codex/1', version: '0.177.0' });
    const second = handle({ kind: 'codex', previousPath: '/codex/1', binaryPath: '/codex/2', version: '0.177.1' });

    firstCatalog.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);

    expect(deps.ensureCodexCliLauncher).toHaveBeenCalledTimes(2);
    expect(deps.ensureCodexCliLauncher).toHaveBeenNthCalledWith(2, '/codex/2');
    expect(deps.broadcastProviderChanged).toHaveBeenCalledTimes(2);
    expect(deps.scheduleDeferredCodexRestart).toHaveBeenCalledExactlyOnceWith('codex-binary-updated');
    expect(deps.log.warn).toHaveBeenCalledTimes(2);
  });
});
