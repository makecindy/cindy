import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  needsUpgrade: true, upToDate: false,
  quit: undefined as undefined | (() => void),
  install: vi.fn<(input: { signal: AbortSignal; artifact: { version: string } }) => Promise<string>>(),
  expose: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn() },
}));
vi.mock('../downloader/transport.desktop.js', () => ({}));
vi.mock('../lifecycle.js', () => ({ onQuit: (_name: string, stop: () => void) => { mocks.quit = stop; } }));
vi.mock('../logger.js', () => ({ createLogger: () => mocks.log }));
vi.mock('../managed-tools/installer.js', () => ({ installTool: mocks.install }));
vi.mock('../git-context/ghArtifact.js', () => ({ GH_VERSION: '2.108.0', ghArtifact: () => ({ id: 'gh', version: '2.108.0' }) }));
vi.mock('../git-context/ghBinary.js', () => ({
  managedGhRoot: () => '/managed', managedGhNeedsUpgrade: async () => mocks.needsUpgrade, exposeManagedGhOnPath: mocks.expose,
  resolveGhBinary: async () => '/existing/gh',
}));
vi.mock('../git-context/githubSetup.js', () => ({ checkGhBinary: vi.fn(), isGhUpToDate: async () => mocks.upToDate }));

import { currentGhBinary, installManagedGh, scheduleManagedGhUpgrade } from '../git-context/ghInstall.desktop';

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.needsUpgrade = true;
  mocks.install.mockReset().mockResolvedValue('/managed/gh');
});
afterEach(() => { vi.useRealTimers(); });

it('upgrades an older managed gh after startup without waiting for a followed PR', async () => {
  scheduleManagedGhUpgrade();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.install).toHaveBeenCalledOnce();
  expect(mocks.expose).toHaveBeenCalledExactlyOnceWith('/managed', '/managed/gh');
});

it('downloads nothing when there is no older managed gh', async () => {
  mocks.needsUpgrade = false;
  scheduleManagedGhUpgrade();
  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
  expect(mocks.install).not.toHaveBeenCalled();
});

it('retries a failed upgrade hourly', async () => {
  mocks.install.mockRejectedValue(new Error('offline'));
  scheduleManagedGhUpgrade();
  await vi.advanceTimersByTimeAsync(30_000 + 60 * 60_000);
  expect(mocks.install).toHaveBeenCalledTimes(2);
});

it('reuses a recent gh and otherwise installs the current one', async () => {
  mocks.upToDate = true;
  expect(await currentGhBinary()).toBe('/existing/gh');
  expect(mocks.install).not.toHaveBeenCalled();
  mocks.upToDate = false;
  expect(await currentGhBinary()).toBe('/managed/gh');
});

it('shares one download between the upgrade and the listeners and aborts it on quit', async () => {
  let finish!: (binary: string) => void;
  mocks.install.mockImplementation(() => new Promise<string>((resolve) => { finish = resolve; }));
  const both = Promise.all([installManagedGh(), installManagedGh()]);
  expect(mocks.install).toHaveBeenCalledOnce();
  mocks.quit!();
  expect(mocks.install.mock.calls[0]![0].signal.aborted).toBe(true);
  finish('/managed/gh');
  expect(await both).toEqual(['/managed/gh', '/managed/gh']);
  mocks.install.mockRejectedValue(new Error('aborted'));
  scheduleManagedGhUpgrade();
  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
  expect(mocks.install).toHaveBeenCalledTimes(2);
  expect(mocks.log.warn).not.toHaveBeenCalled();
});
