import { expect, it, vi } from 'vitest';
import { createDesktopEngineStartup } from '../desktop-engine-startup.js';

function startup(hostClientMode: boolean) {
  const download = vi.fn();
  const installCachedArchive = vi.fn();
  const subscribeToManifest = vi.fn();
  const prefetch = vi.fn();
  const markUnavailable = vi.fn();
  const retryPi = vi.fn(async () => false);
  const ports = {
    hostClientMode,
    isPackaged: true,
    platform: 'darwin' as const,
    markRendererAlive: vi.fn(),
    registerLocalServices: vi.fn(async () => {}),
    hasCachedManifest: vi.fn(() => false),
    fetchManifest: vi.fn(async () => null),
    prepare: vi.fn(async (_kind, options) => {
      if (options.localOnly) installCachedArchive();
      else download();
      return { ready: false as const, error: 'runtime_not_installed' };
    }),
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

// Unit, packaged startup through the production check-environment handler.
// Missing engines and a prepared cache could otherwise install locally even
// though the Host is the only engine owner.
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
    ports.hasCachedManifest, ports.fetchManifest, ports.prepare, download, installCachedArchive,
    ports.createPiRecovery, markUnavailable, retryPi, ports.startBackgroundUpdates, subscribeToManifest,
    prefetch, ports.ensureRipgrepReady,
  ]) expect(enginePort).not.toHaveBeenCalled();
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
