import { beforeEach, expect, it, vi } from 'vitest';
import type { GhEventListenerDeps } from '../ghEventListenerCore';

const mocks = vi.hoisted(() => ({
  quit: undefined as undefined | (() => void),
  close: vi.fn<(url: string) => void>(),
  listen: vi.fn<(url: string, deps: GhEventListenerDeps) => () => void>(),
}));
vi.mock('../../../lifecycle.js', () => ({ onQuit: (_name: string, stop: () => void) => { mocks.quit = stop; } }));
vi.mock('../../../git-context/ghCliTokenSource.js', () => ({ ghAccountEnv: () => ({}) }));
vi.mock('../../../git-context/ghInstall.desktop.js', () => ({ currentGhBinary: vi.fn() }));
vi.mock('../ghEventListenerCore.js', () => ({ listenToGithubPr: mocks.listen }));

import { stopGithubPrListeners, syncGithubPrListeners } from '../githubPrEvents.desktop';

const warn = vi.fn();
const sync = (...urls: string[]) => syncGithubPrListeners(urls, { warn }, async () => {});
const listened = () => mocks.listen.mock.calls.map(([url]) => url);

beforeEach(() => {
  stopGithubPrListeners();
  vi.clearAllMocks();
  mocks.listen.mockImplementation((url) => () => mocks.close(url));
});

it('keeps one listener per PR and closes only the one that is dropped', () => {
  sync('a', 'b');
  sync('b', 'c');
  expect(listened()).toEqual(['a', 'b', 'c']);
  expect(mocks.close.mock.calls).toEqual([['a']]);
});

it('logs each failure code once, without details', () => {
  sync('a');
  const { onFailed } = mocks.listen.mock.calls[0]![1];
  onFailed(new Error('/private/path'));
  onFailed(new Error('/private/path'));
  onFailed(Object.assign(new Error('spawn /private/path'), { code: 'ENOENT' }));
  expect(warn.mock.calls.map(([, meta]) => meta)).toEqual([{ code: 'UNEXPECTED' }, { code: 'ENOENT' }]);
});

it('closes every listener on quit and starts none afterwards', () => {
  sync('a', 'b');
  mocks.quit!();
  sync('a', 'b');
  expect(mocks.close).toHaveBeenCalledTimes(2);
  expect(listened()).toEqual(['a', 'b']);
});
