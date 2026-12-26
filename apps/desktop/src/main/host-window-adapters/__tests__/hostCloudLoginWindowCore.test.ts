import { describe, expect, it, vi } from 'vitest';
import type { CloudInstanceLoginView } from '../../../shared/cloudInstanceLogin.js';
import { CLOUD_LOGIN_WINDOW, type CloudLoginWindowState } from '../../../shared/cloudLoginWindow.js';
import {
  assertSafeCloudLoginExternalUrl,
  createHostCloudLoginWindowCoordinator,
  isHostCloudLoginChannel,
  type HostCloudLoginDocument,
  type HostCloudLoginOwnerStamp,
  type HostCloudLoginWindowManager,
} from '../hostCloudLoginWindowCore.js';

interface FakeSender {
  readonly id: number;
}

function makeDoc(id: string): HostCloudLoginDocument & { abort(): void } {
  const controller = new AbortController();
  return {
    id,
    signal: controller.signal,
    abort: () => controller.abort(),
  };
}

function createFixture() {
  const opener: FakeSender = { id: 1 };
  const secondOpener: FakeSender = { id: 4 };
  const loginSender: FakeSender = { id: 2 };
  const foreign: FakeSender = { id: 3 };
  let owner: HostCloudLoginOwnerStamp | null = { dataOwnerId: 'owner-a', ownerGeneration: 1, realm: 'global' };
  let boundary = false;
  let authOrigin: string | null = 'https://auth.example.test';
  let winState: CloudLoginWindowState = { generation: 0, target: null };
  let activeCheck: (() => void) | null = null;
  let onRetired: (() => void) | undefined;

  const markRendererReady = vi.fn();
  const focus = vi.fn();
  const complete = vi.fn((sender: FakeSender, generation: number) => {
    if (sender !== loginSender || winState.generation !== generation) {
      throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
    }
    winState = { generation: winState.generation + 1, target: null };
    activeCheck = null;
  });

  const manager: HostCloudLoginWindowManager<FakeSender> = {
    present(_sender, target, generation, check) {
      check();
      activeCheck = check;
      winState = { generation, target: { ...target } };
      return loginSender;
    },
    focus,
    reset() {
      const had = winState.target !== null;
      winState = { generation: winState.generation + 1, target: null };
      activeCheck = null;
      if (had) onRetired?.();
    },
    state: () => winState,
    assertSender(sender) {
      if (sender !== loginSender) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
    },
    assertCurrent(sender, generation) {
      if (sender !== loginSender || !winState.target || winState.generation !== generation) {
        throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      }
      activeCheck?.();
      return winState.target;
    },
    isSuperseded(sender, generation) {
      if (sender !== loginSender) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      return generation < winState.generation;
    },
    complete,
    controller: { markRendererReady },
  };

  const openExternal = vi.fn(async (_url: string) => {});
  const invokeOpen = vi.fn();
  const invokeReady = vi.fn();
  const invokeStart = vi.fn();
  const invokeDispatch = vi.fn();
  const invokePoll = vi.fn();
  const invokeEnd = vi.fn(async () => {});
  const invokeClose = vi.fn(async (_input: { generation: number; windowId?: string }, _document: HostCloudLoginDocument) => {});

  const coordinator = createHostCloudLoginWindowCoordinator<FakeSender>({
    manager,
    isOpenSender: sender => sender === opener || sender === secondOpener,
    readOwner: () => owner,
    boundaryPending: () => boundary,
    expectedAuthOrigin: () => authOrigin,
    openExternal,
    invokeOpen,
    invokeReady,
    invokeStart,
    invokeDispatch,
    invokePoll,
    invokeEnd,
    invokeClose,
  });
  onRetired = () => coordinator.onWindowRetired();

  return {
    opener,
    secondOpener,
    loginSender,
    foreign,
    manager,
    coordinator,
    markRendererReady,
    focus,
    complete,
    openExternal,
    invokeOpen,
    invokeReady,
    invokeStart,
    invokeDispatch,
    invokePoll,
    invokeEnd,
    invokeClose,
    getState: () => winState,
    setOwner: (next: HostCloudLoginOwnerStamp | null) => { owner = next; },
    setBoundary: (next: boolean) => { boundary = next; },
    setAuthOrigin: (next: string | null) => { authOrigin = next; },
  };
}

const sampleView = (complete = false): CloudInstanceLoginView => ({
  handle: '11111111-2222-4333-8444-555555555555',
  state: { step: 'identifier', providers: { region: 'global', attribution: 'email', email: true, phone: false, social: ['google'] } },
  complete,
});

describe('hostCloudLoginWindowCore', () => {
  it('identifies only the 7 Host-managed cloud-login-window channels and refuses unsafe or origin-less external URLs', () => {
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.open)).toBe(true);
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.ready)).toBe(true);
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.close)).toBe(true);
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.start)).toBe(true);
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.dispatch)).toBe(true);
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.poll)).toBe(true);
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.end)).toBe(true);
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.state)).toBe(false);
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.presented)).toBe(false);
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.changed)).toBe(false);
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.locale)).toBe(false);
    expect(isHostCloudLoginChannel(CLOUD_LOGIN_WINDOW.completed)).toBe(false);

    const valid = 'https://auth.example.test/api/auth/social/google/authorize?device_id=dev-1';
    expect(assertSafeCloudLoginExternalUrl(valid, 'https://auth.example.test', 'dev-1')).toBe(valid);
    for (const badOrigin of [null, undefined, '', 'http://auth.example.test', 'not-a-url', 'https://other.example.test']) {
      expect(() => assertSafeCloudLoginExternalUrl(valid, badOrigin, 'dev-1')).toThrow(/CLOUD_SETTINGS_INVALID_RESPONSE/);
    }
    expect(() => assertSafeCloudLoginExternalUrl('https://auth.example.test/other?device_id=dev-1', 'https://auth.example.test', 'dev-1'))
      .toThrow(/CLOUD_SETTINGS_INVALID_RESPONSE/);
    expect(() => assertSafeCloudLoginExternalUrl('https://auth.example.test/api/auth/social/google/authorize?device_id=other', 'https://auth.example.test', 'dev-1'))
      .toThrow(/CLOUD_SETTINGS_INVALID_RESPONSE/);
    expect(() => assertSafeCloudLoginExternalUrl('http://auth.example.test/api/auth/social/google/authorize?device_id=dev-1', 'https://auth.example.test', 'dev-1'))
      .toThrow(/CLOUD_SETTINGS_INVALID_RESPONSE/);
  });

  it('presents login window, pairs opener + login document, validates external auth URL, and completes', async () => {
    const f = createFixture();
    const openerDoc = makeDoc('doc-opener');
    const loginDoc = makeDoc('doc-login');
    const target = { deviceId: 'dev-1', name: 'Box 1', ordinal: 1 };

    f.invokeOpen.mockResolvedValueOnce({ generation: 1, target, reused: false });
    await f.coordinator.open(f.opener, 'dev-1', openerDoc);
    expect(f.invokeOpen).toHaveBeenCalledWith({ deviceId: 'dev-1', minGeneration: 1 }, openerDoc);
    expect(f.getState()).toEqual({ generation: 1, target });

    f.invokeOpen.mockResolvedValueOnce({ generation: 1, target, reused: true });
    await f.coordinator.open(f.opener, 'dev-1', openerDoc);
    expect(f.focus).toHaveBeenCalledTimes(1);

    f.invokeReady.mockResolvedValueOnce({ generation: 1, target });
    const readyState = await f.coordinator.ready(f.loginSender, loginDoc);
    expect(readyState).toEqual({ generation: 1, target });
    expect(f.markRendererReady).toHaveBeenCalledWith(f.loginSender);
    expect(f.invokeReady).toHaveBeenCalledWith(
      { generation: 1, windowId: loginDoc.id },
      expect.objectContaining({ id: openerDoc.id }),
    );

    f.invokeStart.mockResolvedValueOnce(sampleView(false));
    const started = await f.coordinator.start(f.loginSender, 1, loginDoc);
    expect(started.handle).toBe(sampleView().handle);

    const authUrl = 'https://auth.example.test/api/auth/social/google/authorize?device_id=dev-1';
    f.invokeDispatch.mockResolvedValueOnce({ view: sampleView(false), completed: false, openExternalUrl: authUrl });
    await f.coordinator.dispatch(
      f.loginSender,
      { generation: 1, handle: started.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
      loginDoc,
    );
    expect(f.openExternal).toHaveBeenCalledExactlyOnceWith(authUrl);

    f.invokePoll.mockResolvedValueOnce({ view: sampleView(true), completed: true });
    const done = await f.coordinator.poll(f.loginSender, { generation: 1, handle: started.handle }, loginDoc);
    expect(done.complete).toBe(true);
    expect(f.complete).toHaveBeenCalledExactlyOnceWith(f.loginSender, 1);
    expect(f.invokeClose).not.toHaveBeenCalled();
  });

  it('refuses generic renderers, missing auth origin, invalid params, and navigated login documents', async () => {
    const f = createFixture();
    const openerDoc = makeDoc('doc-opener');
    const loginDoc = makeDoc('doc-login');
    const navigatedLoginDoc = makeDoc('doc-login-2');
    const foreignDoc = makeDoc('doc-foreign');
    const target = { deviceId: 'dev-1', name: 'Box 1', ordinal: 1 };

    await expect(f.coordinator.invokeChannel(CLOUD_LOGIN_WINDOW.open, f.opener, [{ deviceId: 'dev-1', extra: 1 }], openerDoc))
      .rejects.toThrow(/INVALID_PARAMS/);
    await expect(f.coordinator.open(f.foreign, 'dev-1', foreignDoc)).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    await expect(f.coordinator.open(f.loginSender, 'dev-1', loginDoc)).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);

    f.invokeOpen.mockResolvedValueOnce({ generation: 1, target, reused: false });
    await f.coordinator.open(f.opener, 'dev-1', openerDoc);

    await expect(f.coordinator.ready(f.opener, openerDoc)).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    await expect(f.coordinator.ready(f.foreign, foreignDoc)).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);

    f.invokeReady.mockResolvedValueOnce({ generation: 1, target });
    await f.coordinator.ready(f.loginSender, loginDoc);

    await expect(f.coordinator.start(f.loginSender, 1, navigatedLoginDoc)).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);

    f.setAuthOrigin(null);
    f.invokeDispatch.mockResolvedValueOnce({
      view: sampleView(false),
      completed: false,
      openExternalUrl: 'https://auth.example.test/api/auth/social/google/authorize?device_id=dev-1',
    });
    await expect(
      f.coordinator.dispatch(
        f.loginSender,
        { generation: 1, handle: sampleView().handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
        loginDoc,
      ),
    ).rejects.toThrow(/CLOUD_SETTINGS_INVALID_RESPONSE/);
    expect(f.openExternal).not.toHaveBeenCalled();

    loginDoc.abort();
    expect(f.getState().target).toBeNull();
    expect(f.invokeClose).toHaveBeenCalledTimes(1);
    expect(f.invokeClose).toHaveBeenCalledWith({ generation: 1, windowId: loginDoc.id }, openerDoc);
  });

  it('compensates Host close on OS close or failed open, ignores stale close/end, and drops late replies', async () => {
    const f = createFixture();
    const openerDoc = makeDoc('doc-opener');
    const loginDoc = makeDoc('doc-login');
    const target = { deviceId: 'dev-1', name: 'Box 1', ordinal: 1 };

    const deferred = Promise.withResolvers<{ generation: number; target: typeof target; reused: boolean }>();
    f.invokeOpen.mockReturnValueOnce(deferred.promise);
    const pendingOpen = f.coordinator.open(f.opener, 'dev-1', openerDoc);
    f.setOwner({ dataOwnerId: 'owner-b', ownerGeneration: 2, realm: 'global' });
    deferred.resolve({ generation: 1, target, reused: false });
    await expect(pendingOpen).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    expect(f.invokeClose).toHaveBeenCalledExactlyOnceWith({ generation: 1 }, openerDoc);

    f.invokeClose.mockClear();
    f.invokeOpen.mockResolvedValueOnce({ generation: 2, target, reused: false });
    await f.coordinator.open(f.opener, 'dev-1', openerDoc);
    f.invokeStart.mockResolvedValueOnce(sampleView(false));
    await f.coordinator.start(f.loginSender, 2, loginDoc);

    const latePoll = Promise.withResolvers<{ view: CloudInstanceLoginView; completed: boolean }>();
    f.invokePoll.mockReturnValueOnce(latePoll.promise);
    const polling = f.coordinator.poll(f.loginSender, { generation: 2, handle: sampleView().handle }, loginDoc);
    await f.coordinator.close(f.loginSender, 1, loginDoc);
    expect(f.getState().generation).toBe(2);
    expect(f.invokeClose).not.toHaveBeenCalled();

    f.manager.reset();
    expect(f.invokeClose).toHaveBeenCalledExactlyOnceWith({ generation: 2, windowId: loginDoc.id }, openerDoc);
    f.coordinator.onWindowRetired();
    expect(f.invokeClose).toHaveBeenCalledTimes(1);

    latePoll.resolve({ view: sampleView(true), completed: true });
    await expect(polling).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    expect(f.complete).not.toHaveBeenCalled();

    await expect(f.coordinator.end(f.loginSender, { generation: 2, handle: sampleView().handle }, loginDoc)).resolves.toBeUndefined();
    expect(f.invokeEnd).not.toHaveBeenCalled();
  });

  it('replaces active target or authorized opener without closing, detaches prior opener abort, and compensates late concurrent open', async () => {
    const f = createFixture();
    const openerDoc1 = makeDoc('doc-opener-1');
    const openerDoc2 = makeDoc('doc-opener-2');
    const loginDoc = makeDoc('doc-login-replace');
    const targetA = { deviceId: 'dev-1', name: 'Box 1', ordinal: 1 };
    const targetB = { deviceId: 'dev-2', name: 'Box 2', ordinal: 2 };

    f.invokeOpen.mockResolvedValueOnce({ generation: 1, target: targetA, reused: false });
    await f.coordinator.open(f.opener, 'dev-1', openerDoc1);
    f.invokeReady.mockResolvedValueOnce({ generation: 1, target: targetA });
    await f.coordinator.ready(f.loginSender, loginDoc);

    f.invokeOpen.mockResolvedValueOnce({ generation: 2, target: targetB, reused: false });
    await f.coordinator.open(f.opener, 'dev-2', openerDoc1);
    expect(f.invokeOpen).toHaveBeenLastCalledWith({ deviceId: 'dev-2', minGeneration: 2 }, openerDoc1);
    expect(f.getState()).toEqual({ generation: 2, target: targetB });
    expect(f.invokeClose).not.toHaveBeenCalled();

    f.invokeReady.mockResolvedValueOnce({ generation: 2, target: targetB });
    expect(await f.coordinator.ready(f.loginSender, loginDoc)).toEqual({ generation: 2, target: targetB });

    f.invokeOpen.mockResolvedValueOnce({ generation: 3, target: targetB, reused: false });
    await f.coordinator.open(f.secondOpener, 'dev-2', openerDoc2);
    expect(f.invokeOpen).toHaveBeenLastCalledWith({ deviceId: 'dev-2', minGeneration: 3 }, openerDoc2);
    expect(f.getState()).toEqual({ generation: 3, target: targetB });

    openerDoc1.abort();
    await f.coordinator.close(f.loginSender, 2, loginDoc);
    expect(f.getState()).toEqual({ generation: 3, target: targetB });
    expect(f.invokeClose).not.toHaveBeenCalled();

    f.invokeReady.mockResolvedValueOnce({ generation: 3, target: targetB });
    expect(await f.coordinator.ready(f.loginSender, loginDoc)).toEqual({ generation: 3, target: targetB });

    const lateReply = Promise.withResolvers<{ generation: number; target: typeof targetA; reused: boolean }>();
    f.invokeOpen.mockReturnValueOnce(lateReply.promise);
    const lateOpen = f.coordinator.open(f.secondOpener, 'dev-1', openerDoc2);
    f.invokeOpen.mockResolvedValueOnce({ generation: 5, target: targetA, reused: false });
    const winner = f.coordinator.open(f.secondOpener, 'dev-1', openerDoc2);
    expect(f.invokeOpen).toHaveBeenCalledTimes(4);

    lateReply.resolve({ generation: 4, target: targetA, reused: false });
    await expect(lateOpen).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    await winner;
    expect(f.invokeOpen).toHaveBeenCalledTimes(5);
    expect(f.invokeOpen).toHaveBeenLastCalledWith({ deviceId: 'dev-1', minGeneration: 4 }, openerDoc2);
    expect(f.invokeClose).toHaveBeenCalledExactlyOnceWith({ generation: 4 }, openerDoc2);
    expect(f.getState()).toEqual({ generation: 5, target: targetA });
  });

  it('lets the latest same-target open wait for the superseded open close, survives a failed close, and stops when the document goes away', async () => {
    const f = createFixture();
    const target = { deviceId: 'dev-1', name: 'Box 1', ordinal: 1 };
    let hostEpoch: number | null = null;
    let hostDoc: string | null = null;
    let epoch = 0;
    const firstReply = Promise.withResolvers<void>();
    let holdFirstReply = true;
    const closeGates: Array<PromiseWithResolvers<void>> = [];
    const trace: string[] = [];
    f.invokeOpen.mockImplementation(async (input: { deviceId: string; minGeneration: number }, doc: { id: string }) => {
      if (holdFirstReply) {
        holdFirstReply = false;
        await firstReply.promise;
      }
      const reused = hostEpoch !== null && hostDoc === doc.id && input.deviceId === target.deviceId;
      if (!reused) {
        epoch = Math.max(epoch + 1, input.minGeneration);
        hostEpoch = epoch;
        hostDoc = doc.id;
      }
      trace.push(`open ${hostEpoch} reused=${reused}`);
      return { generation: hostEpoch, target, reused };
    });
    f.invokeClose.mockImplementation(async (input: { generation: number }) => {
      trace.push(`close ${input.generation}`);
      const gate = Promise.withResolvers<void>();
      closeGates.push(gate);
      await gate.promise;
      if (hostEpoch === input.generation) hostEpoch = null;
    });
    const settleTick = () => new Promise<void>(resolve => setImmediate(resolve));

    const doc = makeDoc('doc-same-target');
    const earlier = f.coordinator.open(f.opener, 'dev-1', doc);
    const latest = f.coordinator.open(f.opener, 'dev-1', doc);
    firstReply.resolve();
    await expect(earlier).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    await settleTick();
    expect(f.invokeOpen).toHaveBeenCalledTimes(1);
    expect(closeGates).toHaveLength(1);
    closeGates[0]!.resolve();
    await latest;
    expect(f.invokeOpen).toHaveBeenCalledTimes(2);
    expect(f.getState()).toEqual({ generation: hostEpoch, target });
    const presented = f.getState().generation;
    expect(f.invokeClose.mock.calls.map(([input]) => input.generation)).not.toContain(presented);
    expect(trace).toEqual(['open 1 reused=false', 'close 1', `open ${presented} reused=false`]);

    f.invokeClose.mockImplementationOnce(async (input: { generation: number }) => {
      trace.push(`close ${input.generation} failed`);
      throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
    });
    f.manager.reset();
    const afterFailure = f.coordinator.open(f.opener, 'dev-1', doc);
    await expect(afterFailure).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    expect(f.getState().target).toBeNull();
    const retryClose = closeGates.at(-1)!;
    const retry = f.coordinator.open(f.opener, 'dev-1', doc);
    await settleTick();
    retryClose.resolve();
    await retry;
    expect(f.getState()).toEqual({ generation: hostEpoch, target });
    expect(f.invokeClose.mock.calls.filter(([input]) => input.generation === f.getState().generation)).toHaveLength(0);

    const goneDoc = makeDoc('doc-gone');
    f.manager.reset();
    const opensBefore = f.invokeOpen.mock.calls.length;
    const waiting = f.coordinator.open(f.opener, 'dev-1', goneDoc);
    await settleTick();
    goneDoc.abort();
    await expect(waiting).rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    expect(f.invokeOpen).toHaveBeenCalledTimes(opensBefore);
    closeGates.at(-1)!.resolve();
    const revived = makeDoc('doc-after-gone');
    await f.coordinator.open(f.opener, 'dev-1', revived);
    expect(f.getState()).toEqual({ generation: hostEpoch, target });
  });
});
