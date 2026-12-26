import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  version: '', installed: new Map<string, string>(),
  quit: undefined as undefined | (() => void), warn: vi.fn(),
  install: vi.fn<(input: { signal: AbortSignal; artifact: { version: string } }) => Promise<string>>(),
  spawn: vi.fn<(binary: string, args: string[]) => unknown>(),
}));
vi.mock('node:child_process', () => ({
  execFile: (_binary: string, _args: string[], _options: unknown, done: (error: Error | null, stdout: string) => void) =>
    done(null, `gh version ${mocks.version} (2026-12-16)\n`),
  spawn: mocks.spawn,
}));
vi.mock('../downloader/transport.desktop.js', () => ({}));
vi.mock('../lifecycle.js', () => ({ onQuit: (_name: string, stop: () => void) => { mocks.quit = stop; } }));
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn: mocks.warn }) }));
vi.mock('../managed-tools/installer.js', () => ({ installTool: mocks.install }));
vi.mock('../managed-tools/installed.js', () => ({
  installedTool: async (_root: string, artifact: { version: string }) => mocks.installed.get(artifact.version),
}));

import { GH_VERSION, PREVIOUS_GH_VERSION } from '../git-context/ghArtifact';
import { configureManagedGhRoot, resolveGhBinary } from '../git-context/ghBinary';
import { scheduleManagedGhUpgrade } from '../git-context/ghInstall.desktop';
import { loginWithGh } from '../git-context/githubSetup';

const startApp = async () => { scheduleManagedGhUpgrade(); await vi.advanceTimersByTimeAsync(60_000); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('PATH', '/usr/bin');
  configureManagedGhRoot('/managed');
  mocks.installed = new Map([[PREVIOUS_GH_VERSION, '/managed/previous/gh']]);
  mocks.warn.mockReset();
  mocks.install.mockReset().mockImplementation(async ({ artifact }) => {
    mocks.installed.set(artifact.version, '/managed/current/gh');
    return '/managed/current/gh';
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('upgrades an older managed gh once after startup and then uses it', async () => {
  expect(await resolveGhBinary()).toBe('/managed/previous/gh');
  await startApp();
  expect(await resolveGhBinary()).toBe('/managed/current/gh');
  await startApp();
  expect(mocks.install).toHaveBeenCalledOnce();
});

it('downloads nothing when Cindy has not installed gh', async () => {
  mocks.installed.clear();
  await startApp();
  expect(mocks.install).not.toHaveBeenCalled();
});

it('keeps using the older gh when the upgrade fails, and logs no details', async () => {
  mocks.install.mockRejectedValue(new Error('/private/path'));
  await startApp();
  expect(await resolveGhBinary()).toBe('/managed/previous/gh');
  expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), { version: GH_VERSION });
});

it.each([
  { version: '2.108.0', mode: 'login', permanent: true },
  { version: '2.110.1', mode: 'login', permanent: true },
  { version: '2.101.0', mode: 'login', permanent: false },
  { version: 'DEV', mode: 'login', permanent: false },
  { version: '2.108.0', mode: 'refresh', permanent: false },
] as const)('asks gh $version for a non-expiring $mode: $permanent', async ({ version, mode, permanent }) => {
  mocks.version = version;
  mocks.spawn.mockReset().mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
  await loginWithGh('gh', new AbortController().signal, () => undefined, { mode });
  expect(mocks.spawn.mock.calls[0]![1].includes('--no-expiring')).toBe(permanent);
});

it('aborts a running upgrade on quit without reporting a failure', async () => {
  mocks.install.mockImplementation(({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  await startApp();
  mocks.quit!();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.install.mock.calls[0]![0].signal.aborted).toBe(true);
  expect(mocks.warn).not.toHaveBeenCalled();
});
