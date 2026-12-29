import { expect, it, vi } from 'vitest';
import { createDesktopEngineStartup } from '../desktop-engine-startup.js';
import type { AgentBinaryKind } from '../binaryStatus.js';
import type { PrepareOpts, PrepareResult } from '../types.js';

function startup(hostClientMode: boolean) {
  const download = vi.fn();
  const installCachedArchive = vi.fn();
  const subscribeToManifest = vi.fn();
  const prefetch = vi.fn();
  const markUnavailable = vi.fn();
  const retryPi = vi.fn(async () => false);
  const cleanupObsoleteVersions = vi.fn(async () => {});
  const ports = {
    hostClientMode,
    isPackaged: true,
    platform: 'darwin' as const,
    markRendererAlive: vi.fn(),
    registerLocalServices: vi.fn(async () => {}),
    hasCachedManifest: vi.fn(() => false),
    fetchManifest: vi.fn(async () => null),
    prepare: vi.fn(async (_kind: AgentBinaryKind, options: PrepareOpts): Promise<PrepareResult> => {
      if (options.localOnly) installCachedArchive();
      else download();
      return { ready: false, error: 'runtime_not_installed' };
    }),
    cleanupObsoleteVersions,
    isClaudeAuthRevoked: vi.fn(() => false),
    refreshClaudeLoginStatus: vi.fn(async () => {}),
    ensureRipgrepReady: vi.fn(),
    canRegisterPi: vi.fn(() => true),
    createPiRecovery: vi.fn(() => ({ markUnavailable, retryNow: retryPi, dispose: vi.fn(), isDisabled: () => false })),
    startBackgroundUpdates: vi.fn(() => {
      subscribeToManifest();
      prefetch();
    }),
    onStartupReady: vi.fn(),
    logRipgrepFailure: vi.fn(),
    logPiFailure: vi.fn(),
  } satisfies Parameters<typeof createDesktopEngineStartup>[0];
  return { ports, download, installCachedArchive, subscribeToManifest, prefetch, markUnavailable, retryPi };
}

it('registers window services without preparing or updating engines in a packaged Host client', async () => {
  const { ports, download, installCachedArchive, subscribeToManifest, prefetch, markUnavailable, retryPi } = startup(true);
  const engineStartup = createDesktopEngineStartup(ports);
  const result = await engineStartup.checkEnvironment();
  engineStartup.retryPi();
  expect(result).toEqual({
    allPassed: true, platform: 'darwin', claudeCode: { status: 'skipped' }, codex: { status: 'skipped' },
    pi: { status: 'skipped' }, ripgrep: { status: 'skipped' },
  });
  expect(ports.markRendererAlive).toHaveBeenCalledOnce();
  expect(ports.registerLocalServices).toHaveBeenCalledOnce();
  expect(ports.onStartupReady).toHaveBeenCalledOnce();
  expect(ports.registerLocalServices).toHaveBeenCalledBefore(ports.onStartupReady);
  for (const enginePort of [
    ports.hasCachedManifest, ports.fetchManifest, ports.prepare, ports.cleanupObsoleteVersions, download, installCachedArchive,
    ports.createPiRecovery, markUnavailable, retryPi, ports.startBackgroundUpdates, subscribeToManifest,
    prefetch, ports.ensureRipgrepReady,
  ]) expect(enginePort).not.toHaveBeenCalled();
});

it('cleans obsolete version directories once on cold startup and skips cleanup on subsequent window reloads', async () => {
  const { ports } = startup(false);
  ports.prepare.mockImplementation(async (kind) => {
    if (kind === 'claude-code') return { ready: true, path: '/userData/claude-code/2.0.0/claude' };
    if (kind === 'codex') return { ready: true, path: '/userData/codex-package/0.177.1/bin/codex' };
    return { ready: false, error: 'runtime_not_installed' };
  });
  const engineStartup = createDesktopEngineStartup(ports);
  await engineStartup.checkEnvironment();
  await engineStartup.checkEnvironment();
  expect(ports.cleanupObsoleteVersions).toHaveBeenCalledTimes(2);
  expect(ports.cleanupObsoleteVersions).toHaveBeenNthCalledWith(1, 'claude-code', '/userData/claude-code/2.0.0/claude');
  expect(ports.cleanupObsoleteVersions).toHaveBeenNthCalledWith(2, 'codex', '/userData/codex-package/0.177.1/bin/codex');
});

it('still runs obsolete version cleanup when an earlier checkEnvironment fails before reaching cleanup', async () => {
  const { ports } = startup(false);
  ports.fetchManifest.mockRejectedValueOnce(new Error('manifest fetch aborted'));
  ports.prepare.mockImplementation(async (kind) => {
    if (kind === 'claude-code') return { ready: true, path: '/userData/claude-code/2.0.0/claude' };
    if (kind === 'codex') return { ready: true, path: '/userData/codex-package/0.177.1/bin/codex' };
    return { ready: false, error: 'runtime_not_installed' };
  });
  const engineStartup = createDesktopEngineStartup(ports);
  await expect(engineStartup.checkEnvironment()).rejects.toThrow('manifest fetch aborted');
  expect(ports.cleanupObsoleteVersions).not.toHaveBeenCalled();

  await engineStartup.checkEnvironment();
  await engineStartup.checkEnvironment();
  expect(ports.cleanupObsoleteVersions).toHaveBeenCalledTimes(2);
  expect(ports.cleanupObsoleteVersions).toHaveBeenNthCalledWith(1, 'claude-code', '/userData/claude-code/2.0.0/claude');
  expect(ports.cleanupObsoleteVersions).toHaveBeenNthCalledWith(2, 'codex', '/userData/codex-package/0.177.1/bin/codex');
});

it('does not run obsolete version cleanup twice across concurrent checkEnvironment calls or reopen after background updates start', async () => {
  const { ports } = startup(false);
  const cleanupGate = Promise.withResolvers<void>();
  ports.prepare.mockImplementation(async (kind) => {
    if (kind === 'claude-code') return { ready: true, path: '/userData/claude-code/2.0.0/claude' };
    if (kind === 'codex') return { ready: true, path: '/userData/codex-package/0.177.1/bin/codex' };
    return { ready: false, error: 'runtime_not_installed' };
  });
  ports.cleanupObsoleteVersions.mockImplementationOnce(async () => {
    await cleanupGate.promise;
    throw new Error('cleanup lock busy');
  });
  const engineStartup = createDesktopEngineStartup(ports);
  const first = engineStartup.checkEnvironment();
  const second = engineStartup.checkEnvironment();
  await second;
  expect(ports.startBackgroundUpdates).toHaveBeenCalledOnce();
  cleanupGate.resolve();
  await expect(first).rejects.toThrow('cleanup lock busy');

  await engineStartup.checkEnvironment();
  expect(ports.cleanupObsoleteVersions).toHaveBeenCalledOnce();
});

it('keeps packaged embedded startup on the local engine path when engines are missing', async () => {
  const { ports, installCachedArchive, markUnavailable, subscribeToManifest, prefetch, retryPi } = startup(false);
  const engineStartup = createDesktopEngineStartup(ports);
  expect(await engineStartup.checkEnvironment()).toMatchObject({
    allPassed: true, claudeCode: { status: 'failed' }, codex: { status: 'skipped' },
    pi: { status: 'failed', error: 'runtime_not_installed' }, ripgrep: { status: 'passed' },
  });
  expect(ports.fetchManifest).toHaveBeenCalledExactlyOnceWith(2_500);
  expect(ports.prepare.mock.calls.map(([kind]) => kind)).toEqual(['claude-code', 'codex', 'pi']);
  expect(installCachedArchive).toHaveBeenCalledTimes(3);
  expect(ports.createPiRecovery).toHaveBeenCalledOnce();
  expect(markUnavailable).toHaveBeenCalledExactlyOnceWith('manifest_failed');
  expect(markUnavailable).toHaveBeenCalledBefore(ports.onStartupReady);
  expect(ports.canRegisterPi).not.toHaveBeenCalled();
  expect(subscribeToManifest).toHaveBeenCalledOnce();
  expect(prefetch).toHaveBeenCalledOnce();
  expect(ports.registerLocalServices).toHaveBeenCalledOnce();
  expect(ports.onStartupReady).toHaveBeenCalledOnce();
  engineStartup.retryPi();
  expect(retryPi).toHaveBeenCalledExactlyOnceWith('window-focus');
});
