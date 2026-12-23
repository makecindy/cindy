import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  needsUpgrade: true,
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
}));
vi.mock('../git-context/githubSetup.js', () => ({ checkGhBinary: vi.fn() }));

import { scheduleManagedGhUpgrade } from '../git-context/ghInstall.desktop';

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

it('keeps the installed gh and logs once when the upgrade fails', async () => {
  mocks.install.mockRejectedValue(new Error('/private/path'));
  scheduleManagedGhUpgrade();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(mocks.log.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), { version: '2.108.0' });
});

it('aborts the upgrade on quit without reporting a failure', async () => {
  mocks.install.mockImplementation(({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  scheduleManagedGhUpgrade();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(mocks.install).toHaveBeenCalledOnce();
  mocks.quit!();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.log.warn).not.toHaveBeenCalled();
});
