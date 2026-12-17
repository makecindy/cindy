import { describe, expect, it, vi } from 'vitest';
import type { CloudInstanceLoginView } from '../../../shared/cloudInstanceLogin.js';
import type { CloudLoginWindowState } from '../../../shared/cloudLoginWindow.js';
import {
  createHostCloudLoginWindowCoordinator,
  type HostCloudLoginDocument,
  type HostCloudLoginOwnerStamp,
  type HostCloudLoginTarget,
  type HostCloudLoginWindowManager,
} from '../hostCloudLoginWindowCore.js';

type FakeSender = { id: number; name: string };

function makeDoc(id: string): HostCloudLoginDocument & { abort(): void } {
  const controller = new AbortController();
  return { id, signal: controller.signal, abort: () => controller.abort() };
}

function makeView(overrides: Partial<CloudInstanceLoginView> = {}): CloudInstanceLoginView {
  return {
    handle: '11111111-2222-4333-8444-555555555555',
    state: { step: 'identifier', providers: { region: 'global', attribution: 'email', email: true, phone: false, social: ['google'] } },
    complete: false,
    ...overrides,
  };
}

function makeFixture() {
  const opener: FakeSender = { id: 1, name: 'main' };
  const loginWin: FakeSender = { id: 2, name: 'login' };
  const intruder: FakeSender = { id: 3, name: 'intruder' };
  let owner: HostCloudLoginOwnerStamp | null = { dataOwnerId: 'owner-a', ownerGeneration: 5 };
  let boundary = false;
  let state: CloudLoginWindowState = { generation: 0, target: null };
  let presentError: Error | null = null;
  let completedOpener: FakeSender | null = null;
  let boundOpener: FakeSender | null = null;
  const focused: number[] = [];
  const markedReady: FakeSender[] = [];
  const openedUrls: string[] = [];
  const closedGenerations: number[] = [];

  const manager: HostCloudLoginWindowManager<FakeSender> = {
    present(sender, target, generation, check) {
      check();
      if (presentError) throw presentError;
      boundOpener = sender;
      state = { generation, target: { ...target } };
      return loginWin;
    },
    focus() {
      focused.push(state.generation);
    },
    reset() {
      boundOpener = null;
      state = { generation: state.generation + 1, target: null };
    },
    state() {
      return state;
    },
    assertSender(sender) {
      if (sender !== loginWin) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
    },
    assertCurrent(sender, generation) {
      if (sender !== loginWin || !state.target || state.generation !== generation) {
        throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      }
      return state.target;
    },
    isSuperseded(sender, generation) {
      if (sender !== loginWin) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      return generation < state.generation;
    },
    complete(sender, generation) {
      if (sender !== loginWin || !state.target || state.generation !== generation) {
        throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      }
      completedOpener = boundOpener;
      boundOpener = null;
      state = { generation: state.generation + 1, target: null };
    },
    controller: {
      markRendererReady(sender) {
        markedReady.push(sender);
      },
    },
  };

  const target: HostCloudLoginTarget = { deviceId: 'cloud-a', name: 'Box A', ordinal: 1 };
  let hostGeneration = 0;
  let nextDispatchReply = { view: makeView(), completed: false } as {
    view: CloudInstanceLoginView;
    completed: boolean;
    openExternalUrl?: string;
  };
  let nextPollReply = { view: makeView(), completed: false };
  let onInvokeOpen: (() => void) | undefined;
  let onInvokeDispatch: (() => void) | undefined;

  const invokeOpen = vi.fn(async (_deviceId: string) => {
    onInvokeOpen?.();
    const reused = hostGeneration > 0 && state.target?.deviceId === target.deviceId;
    if (!reused) hostGeneration++;
    return { generation: hostGeneration, target, reused };
  });
  const invokeReady = vi.fn(async (generation: number) => ({ generation, target }));
  const invokeStart = vi.fn(async () => makeView());
  const invokeDispatch = vi.fn(async () => {
    onInvokeDispatch?.();
    return nextDispatchReply;
  });
  const invokePoll = vi.fn(async () => nextPollReply);
  const invokeEnd = vi.fn(async () => undefined);
  const invokeClose = vi.fn(async (generation: number) => {
    closedGenerations.push(generation);
  });

  const coordinator = createHostCloudLoginWindowCoordinator({
    manager,
    isOpenSender: sender => sender === opener,
    readOwner: () => owner,
    boundaryPending: () => boundary,
    expectedAuthOrigin: () => 'https://auth.invalid',
    openExternal: async url => { openedUrls.push(url); },
    invokeOpen,
    invokeReady,
    invokeStart,
    invokeDispatch,
    invokePoll,
    invokeEnd,
    invokeClose,
  });

  return {
    opener,
    loginWin,
    intruder,
    manager,
    coordinator,
    focused,
    markedReady,
    openedUrls,
    closedGenerations,
    invokeOpen,
    invokeReady,
    invokeStart,
    invokeDispatch,
    invokePoll,
    invokeEnd,
    invokeClose,
    getCompletedOpener: () => completedOpener,
    setOwner(next: HostCloudLoginOwnerStamp | null) { owner = next; },
    setBoundary(next: boolean) { boundary = next; },
    setPresentError(err: Error | null) { presentError = err; },
    setNextDispatchReply(reply: typeof nextDispatchReply) { nextDispatchReply = reply; },
    setNextPollReply(reply: typeof nextPollReply) { nextPollReply = reply; },
    setOnInvokeOpen(fn: (() => void) | undefined) { onInvokeOpen = fn; },
    setOnInvokeDispatch(fn: (() => void) | undefined) { onInvokeDispatch = fn; },
  };
}

describe('createHostCloudLoginWindowCoordinator', () => {
  it('orchestrates open, focus reuse, ready, start, safe openExternal dispatch, poll completion, and opener notification', async () => {
    const f = makeFixture();
    const openerDoc = makeDoc('doc-opener');
    const loginDoc = makeDoc('doc-login');

    await expect(f.coordinator.open(f.intruder, 'cloud-a', openerDoc)).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    expect(f.invokeOpen).not.toHaveBeenCalled();

    await f.coordinator.open(f.opener, 'cloud-a', openerDoc);
    expect(f.manager.state()).toEqual({ generation: 1, target: { deviceId: 'cloud-a', name: 'Box A', ordinal: 1 } });

    await f.coordinator.open(f.opener, 'cloud-a', openerDoc);
    expect(f.focused).toEqual([1]);

    const readyState = await f.coordinator.ready(f.loginWin, loginDoc);
    expect(readyState.generation).toBe(1);
    expect(f.markedReady).toEqual([f.loginWin]);

    const started = await f.coordinator.start(f.loginWin, 1, loginDoc);
    expect(started.state.step).toBe('identifier');

    f.setNextDispatchReply({
      view: makeView({ state: { step: 'browser-redirect', label: 'Google' } }),
      completed: false,
      openExternalUrl: 'https://auth.invalid/api/auth/social/google/authorize?device_id=cloud-a',
    });
    const redirected = await f.coordinator.dispatch(
      f.loginWin,
      { generation: 1, handle: started.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
      loginDoc,
    );
    expect(redirected.state.step).toBe('browser-redirect');
    expect(f.openedUrls).toEqual(['https://auth.invalid/api/auth/social/google/authorize?device_id=cloud-a']);

    f.setNextPollReply({ view: makeView({ complete: true }), completed: true });
    const done = await f.coordinator.poll(f.loginWin, { generation: 1, handle: started.handle }, loginDoc);
    expect(done.complete).toBe(true);
    expect(f.getCompletedOpener()).toBe(f.opener);
    expect(f.manager.state().target).toBeNull();
  });

  it('rejects untrusted external URLs and blocks openExternal when owner or document changes mid-dispatch', async () => {
    const f = makeFixture();
    const openerDoc = makeDoc('doc-opener');
    const loginDoc = makeDoc('doc-login');
    await f.coordinator.open(f.opener, 'cloud-a', openerDoc);
    await f.coordinator.ready(f.loginWin, loginDoc);

    f.setNextDispatchReply({
      view: makeView(),
      completed: false,
      openExternalUrl: 'https://evil.invalid/phish',
    });
    await expect(
      f.coordinator.dispatch(
        f.loginWin,
        { generation: 1, handle: makeView().handle, action: { type: 'reset' } },
        loginDoc,
      ),
    ).rejects.toThrow(/CLOUD_SETTINGS_INVALID_RESPONSE/);
    expect(f.openedUrls).toEqual([]);

    f.setNextDispatchReply({
      view: makeView(),
      completed: false,
      openExternalUrl: 'https://auth.invalid/api/auth/social/google/authorize?device_id=cloud-a',
    });
    f.setOnInvokeDispatch(() => f.setOwner({ dataOwnerId: 'owner-b', ownerGeneration: 6 }));
    await expect(
      f.coordinator.dispatch(
        f.loginWin,
        { generation: 1, handle: makeView().handle, action: { type: 'reset' } },
        loginDoc,
      ),
    ).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    expect(f.openedUrls).toEqual([]);
  });

  it('compensates Host close on present failure, handles superseded end idempotently, and retires Host session on OS close', async () => {
    const f = makeFixture();
    const openerDoc = makeDoc('doc-opener');
    const loginDoc = makeDoc('doc-login');

    f.setPresentError(new Error('WINDOW_FAILED'));
    await expect(f.coordinator.open(f.opener, 'cloud-a', openerDoc)).rejects.toThrow('WINDOW_FAILED');
    expect(f.closedGenerations).toEqual([1]);

    f.setPresentError(null);
    await f.coordinator.open(f.opener, 'cloud-a', openerDoc);
    await f.coordinator.ready(f.loginWin, loginDoc);

    await f.coordinator.end(f.loginWin, { generation: 1, handle: makeView().handle }, loginDoc);
    expect(f.invokeEnd).not.toHaveBeenCalled();

    f.coordinator.onWindowRetired();
    expect(f.closedGenerations).toEqual([1, 2]);
  });

  it('closes stale reused Host session if Desktop window already reset out-of-band', async () => {
    const f = makeFixture();
    const openerDoc = makeDoc('doc-opener');
    await f.coordinator.open(f.opener, 'cloud-a', openerDoc);
    f.manager.reset();
    f.invokeOpen.mockResolvedValueOnce({
      generation: 1,
      target: { deviceId: 'cloud-a', name: 'Box A', ordinal: 1 },
      reused: true,
    });
    await expect(f.coordinator.open(f.opener, 'cloud-a', openerDoc)).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    expect(f.closedGenerations).toEqual([1]);
    expect(f.focused).toEqual([]);
  });
});
