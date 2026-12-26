import { beforeEach, expect, it, vi } from 'vitest';
import type { GhEventListenerDeps } from '../ghEventListenerCore';

const mocks = vi.hoisted(() => ({
  upToDate: true, quit: undefined as undefined | (() => void),
  close: vi.fn<(url: string) => void>(),
  listen: vi.fn<(url: string, deps: GhEventListenerDeps) => () => void>(),
}));
vi.mock('../../../lifecycle.js', () => ({ onQuit: (_name: string, stop: () => void) => { mocks.quit = stop; } }));
vi.mock('../../../git-context/ghCliTokenSource.js', () => ({ ghAccountEnv: () => ({}) }));
vi.mock('../../../git-context/ghBinary.js', () => ({ resolveGhBinary: async () => '/existing/gh' }));
vi.mock('../../../git-context/githubSetup.js', () => ({ isGhUpToDate: async () => mocks.upToDate }));
vi.mock('../ghEventListenerCore.js', () => ({ listenToGithubPr: mocks.listen }));

import { stopGithubPrListeners, syncGithubPrListeners } from '../githubPrEvents.desktop';

const warn = vi.fn();
const sync = (...urls: string[]) => syncGithubPrListeners(urls, { warn }, async () => {});

beforeEach(() => {
  stopGithubPrListeners();
  vi.clearAllMocks();
  mocks.listen.mockImplementation((url) => () => mocks.close(url));
});

it('listens only with a gh that supports events', async () => {
  sync('a');
  const { binary } = mocks.listen.mock.calls[0]![1];
  expect(await binary()).toBe('/existing/gh');
  mocks.upToDate = false;
  await expect(binary()).rejects.toThrow('GH_OUTDATED');
});

it('logs each failure code once, without details', () => {
  sync('a');
  const { onFailed } = mocks.listen.mock.calls[0]![1];
  onFailed(new Error('/private/path'));
  onFailed(new Error('/private/path'));
  onFailed(Object.assign(new Error('spawn /private/path'), { code: 'ENOENT' }));
  expect(warn.mock.calls.map(([, meta]) => meta)).toEqual([{ code: 'UNEXPECTED' }, { code: 'ENOENT' }]);
});

it('keeps one listener per PR, closes the dropped ones, and starts none after quit', () => {
  sync('a', 'b');
  sync('b', 'c');
  expect(mocks.close.mock.calls).toEqual([['a']]);
  mocks.quit!();
  sync('a');
  expect(mocks.close.mock.calls).toEqual([['a'], ['b'], ['c']]);
  expect(mocks.listen.mock.calls.map(([url]) => url)).toEqual(['a', 'b', 'c']);
});
