import type { ChildProcess } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import type { RunningChrome } from '../_generated/extension/src/browser/chrome.js';
import type { BrowserServerState } from '../_generated/extension/src/browser/server-context.types.js';

const probe = vi.hoisted(() => {
  const loadStarted = Promise.withResolvers<void>();
  const loadRelease = Promise.withResolvers<void>();
  let dispatchRelease = Promise.withResolvers<void>();
  return {
    dispatch: vi.fn(async () => {
      await dispatchRelease.promise;
      return {
        status: 200,
        body: { tabs: [{ targetId: 'fixture-tab', wsUrl: 'ws://127.0.0.1/fixture' }] },
      };
    }),
    releaseDispatch: () => dispatchRelease.resolve(),
    resetDispatch: () => { dispatchRelease = Promise.withResolvers<void>(); },
    loadStarted,
    loadRelease,
    connections: 0,
    openSocket: vi.fn(async (_url: string, ownership?: { assertOwnership(): Promise<void> }) => {
      await ownership?.assertOwnership();
      probe.connections++;
      return {
        send: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        dispose: vi.fn(),
      };
    }),
  };
});

vi.mock('../_generated/extension/src/browser/local-dispatch.runtime.js', async () => {
  probe.loadStarted.resolve();
  await probe.loadRelease.promise;
  return { dispatchBrowserControlRequest: probe.dispatch };
});

vi.mock('../recipe-socket.js', () => ({
  openRecipeSocket: probe.openSocket,
}));

import { createBrowserControlRuntime } from '../runtime.js';
import { configureWindowsChromeHandoff } from '../shim/windows-chrome-handoff.js';
import type { WindowsChromeHandoff } from '../shim/managed-chrome-ownership.js';

function makeState(profileNames: string[], handoffs: Map<string, WindowsChromeHandoff>): BrowserServerState {
  return {
    resolved: { defaultProfile: profileNames[0] },
    profiles: new Map(profileNames.map(profile => [profile, {
      running: { windowsHandoff: handoffs.get(profile) },
    }])),
  } as BrowserServerState;
}

function makeRunning(handoff: WindowsChromeHandoff): RunningChrome {
  return {
    pid: 1,
    exe: { kind: 'chrome', path: '/fixture/chrome.exe' },
    userDataDir: '/fixture/profile',
    cdpPort: 41231,
    startedAt: 1,
    proc: { exitCode: 0, signalCode: null } as ChildProcess,
    windowsHandoff: handoff,
  };
}

function makeHandoff() {
  return {
    listener: { pid: 1, createdAt: 1 },
    verify: vi.fn(async () => true),
    close: vi.fn(async () => true),
  };
}

afterEach(() => {
  configureWindowsChromeHandoff(() => null, () => {});
  probe.dispatch.mockClear();
  probe.resetDispatch();
  probe.openSocket.mockClear();
  probe.connections = 0;
});

it('keeps Cindy.begin bound to the captured owner while dispatch loading is deferred', async () => {
  const handoffA = makeHandoff();
  const handoffB = makeHandoff();
  const state = makeState(['A'], new Map([['A', handoffA]]));
  configureWindowsChromeHandoff(() => state, () => {});
  const runtime = createBrowserControlRuntime();

  const resultPromise = runtime.call({
    action: 'recipeCommand',
    profile: 'A',
    targetId: 'fixture-tab',
    recipeCommand: { method: 'Cindy.begin' },
  });
  await probe.loadStarted.promise;
  const ownerA = state.profiles.get('A');
  state.profiles.delete('A');
  if (!ownerA) throw new Error('owner A is missing');
  state.profiles.set('B', { ...ownerA, running: makeRunning(handoffB) });
  probe.loadRelease.resolve();
  probe.releaseDispatch();

  await expect(resultPromise).resolves.toMatchObject({
    ok: false,
    status: 409,
    errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
  });
  expect(probe.dispatch).toHaveBeenCalledOnce();
  expect(probe.openSocket).toHaveBeenCalledOnce();
  expect(probe.connections).toBe(0);
  expect(handoffB.verify).not.toHaveBeenCalled();
  runtime.dispose?.();
});

it('rejects a no-owner capture when an owner appears before socket creation', async () => {
  const handoffB = makeHandoff();
  const state = makeState(['B'], new Map());
  configureWindowsChromeHandoff(() => state, () => {});
  const runtime = createBrowserControlRuntime();

  const resultPromise = runtime.call({
    action: 'recipeCommand',
    profile: 'B',
    targetId: 'fixture-tab',
    recipeCommand: { method: 'Cindy.begin' },
  });
  const ownerB = state.profiles.get('B');
  if (!ownerB) throw new Error('owner B is missing');
  ownerB.running = makeRunning(handoffB);
  probe.releaseDispatch();

  await expect(resultPromise).resolves.toMatchObject({
    ok: false,
    status: 409,
    errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
  });
  expect(probe.openSocket).not.toHaveBeenCalled();
  expect(probe.connections).toBe(0);
  expect(handoffB.verify).not.toHaveBeenCalled();
  runtime.dispose?.();
});
