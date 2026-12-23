import type { Schedule } from '@cindy/maker-scheduler';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GhEventListenerDeps } from '../ghEventListenerCore';

const mocks = vi.hoisted(() => ({
  quit: undefined as undefined | (() => void), covered: false,
  close: vi.fn<(url: string) => void>(),
  listen: vi.fn<(url: string, deps: GhEventListenerDeps) => () => void>(),
  notify: vi.fn<(urls: string[], isCurrent: () => boolean) => Promise<void>>(async () => {}),
}));
vi.mock('../../../lifecycle.js', () => ({ onQuit: (_name: string, stop: () => void) => { mocks.quit = stop; } }));
vi.mock('../../../git-context/ghCliTokenSource.js', () => ({ ghAccountEnv: () => ({}) }));
vi.mock('../../../git-context/ghInstall.desktop.js', () => ({ currentGhBinary: vi.fn(), ghFailureCode: () => 'UNEXPECTED' }));
vi.mock('../runtime.js', () => ({
  getScheduleWebhookHost: () => ({ githubEventsHealthy: () => mocks.covered }), notifyGithubPrs: mocks.notify,
}));
vi.mock('../ghEventListenerCore.js', () => ({ listenToGithubPr: mocks.listen }));

import { startGithubPrEvents, stopGithubPrEvents } from '../githubPrEvents.desktop';

const pr = (n: number) => `https://github.com/Acme/App/pull/${n}`;
const follow = (url: string) => ({ id: url, status: 'active', recurring: true, prTrigger: { url, change: 'any' } }) as Schedule;
const list = vi.fn<() => Promise<Schedule[]>>();
const warn = vi.fn();
const sync = () => vi.advanceTimersByTimeAsync(30_000);
const listened = () => mocks.listen.mock.calls.map(([url]) => url);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.covered = false;
  mocks.listen.mockImplementation((url) => () => mocks.close(url));
  list.mockResolvedValue([follow(pr(1)), follow(pr(1).toLowerCase()), follow(pr(2))]);
  startGithubPrEvents({ list }, { warn });
});
afterEach(() => { stopGithubPrEvents(); vi.useRealTimers(); });

it('shares one listener per followed PR and closes only the one that is dropped', async () => {
  await sync();
  await sync();
  expect(listened()).toHaveLength(2);
  const deps = mocks.listen.mock.calls[0]![1];
  await deps.refresh(pr(1), { reason: 'event', notify: [] });
  const isCurrent = mocks.notify.mock.calls[0]![1];
  expect(isCurrent()).toBe(true);
  list.mockResolvedValue([follow(pr(2))]);
  await sync();
  expect(mocks.close).toHaveBeenCalledOnce();
  expect(isCurrent()).toBe(false);
});

it('leaves PRs to a healthy GitHub App and takes over when it stops delivering', async () => {
  mocks.covered = true;
  await sync();
  expect(mocks.listen).not.toHaveBeenCalled();
  mocks.covered = false;
  await sync();
  expect(listened()).toHaveLength(2);
});

it('keeps its listeners through failed schedule reads and logs them once', async () => {
  await sync();
  list.mockRejectedValue(new Error('/private/path'));
  await sync();
  await sync();
  expect(mocks.close).not.toHaveBeenCalled();
  expect(warn.mock.calls).toEqual([[expect.any(String), { code: 'UNEXPECTED' }]]);
});

it('closes every listener on quit, even when a schedule read finishes afterwards', async () => {
  await sync();
  let finish!: (schedules: Schedule[]) => void;
  list.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await sync();
  mocks.quit!();
  finish([follow(pr(3))]);
  await sync();
  expect(mocks.close).toHaveBeenCalledTimes(2);
  expect(listened()).toHaveLength(2);
});
