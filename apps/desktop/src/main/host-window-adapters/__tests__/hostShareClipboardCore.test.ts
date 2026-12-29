import { EventEmitter } from 'node:events';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, registerHostIpcProxies } from '../../host-ipc-proxy';
import { clearIssuedClipboardText, copyTextToClipboard } from '../../textClipboard';
import { isFocusedAppContentWindow, markAppContentWindow } from '../../windowFocusClassifier';
import {
  clearHostIssuedShareUrls,
  isHostIssuedShareUrlForEvent,
  isValidHostShareUrl,
  recordHostIssuedShareUrl,
} from '../hostShareClipboardCore';
import { throwIpcError } from '../../utils/ipcValidate';

const SHARE_ID_A = 'A'.repeat(32);
const SHARE_ID_B = 'B'.repeat(32);
const SHARE_URL_A = `https://share.cindy.invalid/s/${SHARE_ID_A}`;
const SHARE_URL_B = `https://share.cindy.invalid/s/${SHARE_ID_B}`;
const PLUGIN_ID = 'c' + 'a'.repeat(24);
const OPERATION_ID = 'op-share-' + '1'.repeat(16);

interface MockFrame {
  frameToken: string;
  parent: MockFrame | null;
  detached: boolean;
  destroyed: boolean;
  isDestroyed(): boolean;
}

interface MockSender extends EventEmitter {
  id: number;
  destroyed: boolean;
  mainFrame: MockFrame;
  isDestroyed(): boolean;
}

function makeWindow(id: number, frameToken: string, markContent = true) {
  const frame: MockFrame = {
    frameToken,
    parent: null,
    detached: false,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
  };
  const sender = Object.assign(new EventEmitter(), {
    id,
    destroyed: false,
    mainFrame: frame,
    isDestroyed() {
      return this.destroyed;
    },
  }) as MockSender;
  const state = { focused: false, destroyed: false };
  const browserWindow = {
    webContents: sender,
    isFocused: () => !state.destroyed && state.focused,
    isDestroyed: () => state.destroyed,
  } as unknown as BrowserWindow;
  if (markContent) markAppContentWindow(browserWindow);
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  return {
    sender,
    frame,
    event,
    window: browserWindow,
    setFocused(value: boolean) {
      state.focused = value;
    },
    destroyWindow() {
      state.destroyed = true;
      sender.destroyed = true;
    },
  };
}

function clipboardDeps(focused: () => boolean, trusted = true) {
  let stored = '';
  return {
    written: () => stored,
    deps: {
      assertTrustedSender: vi.fn(() => {
        if (!trusted) throwIpcError('PERMISSION_DENIED', 'Untrusted sender');
      }),
      assertFocusedSender: vi.fn(() => {
        if (!focused()) throwIpcError('PERMISSION_DENIED', 'Window not focused');
      }),
      write: vi.fn(async (text: string) => {
        stored = text;
      }),
      read: vi.fn(async () => stored),
    },
  };
}

describe('hostShareClipboardCore', () => {
  afterEach(() => {
    clearIssuedClipboardText();
    clearHostIssuedShareUrls();
  });

  it('validates strict share URL shapes only', () => {
    expect(isValidHostShareUrl(SHARE_URL_A)).toBe(true);
    expect(isValidHostShareUrl(`http://127.0.0.1:8787/s/${SHARE_ID_A}`)).toBe(true);
    expect(isValidHostShareUrl('https://share.cindy.invalid/s/too-short')).toBe(false);
    expect(isValidHostShareUrl(`${SHARE_URL_A}?extra=1`)).toBe(false);
    expect(isValidHostShareUrl(`${SHARE_URL_A}#frag`)).toBe(false);
    expect(isValidHostShareUrl(`https://user:pass@share.cindy.invalid/s/${SHARE_ID_A}`)).toBe(false);
    expect(isValidHostShareUrl(`http://evil.invalid/s/${SHARE_ID_A}`)).toBe(false);
    expect(isValidHostShareUrl('javascript:alert(1)')).toBe(false);
  });

  it('grants clipboard copy only to the focused originating window and revokes on frame or scope invalidation', async () => {
    const winA = makeWindow(1, 'frame-a');
    const winB = makeWindow(2, 'frame-b');
    const abort = new AbortController();
    let active = true;
    expect(recordHostIssuedShareUrl(winA.event, SHARE_URL_A, { signal: abort.signal, isCurrent: () => active })).toBe(true);

    const focusedA = clipboardDeps(() => true);
    await copyTextToClipboard(winA.event, { text: SHARE_URL_A }, focusedA.deps);
    expect(focusedA.written()).toBe(SHARE_URL_A);

    const unfocusedA = clipboardDeps(() => false);
    await expect(copyTextToClipboard(winA.event, { text: SHARE_URL_A }, unfocusedA.deps)).rejects.toThrow('[PERMISSION_DENIED]');
    expect(unfocusedA.deps.write).not.toHaveBeenCalled();

    const focusedB = clipboardDeps(() => true);
    await expect(copyTextToClipboard(winB.event, { text: SHARE_URL_A }, focusedB.deps)).rejects.toThrow('[PERMISSION_DENIED]');
    expect(focusedB.deps.write).not.toHaveBeenCalled();

    const wrongFrame = { sender: winA.sender, senderFrame: { ...winA.frame, frameToken: 'other' } } as unknown as IpcMainInvokeEvent;
    await expect(copyTextToClipboard(wrongFrame, { text: SHARE_URL_A }, focusedA.deps)).rejects.toThrow('[PERMISSION_DENIED]');

    active = false;
    await expect(copyTextToClipboard(winA.event, { text: SHARE_URL_A }, focusedA.deps)).rejects.toThrow('[PERMISSION_DENIED]');
    expect(isHostIssuedShareUrlForEvent(winA.event, SHARE_URL_A)).toBe(false);
  });

  it('wires prepare-share and prepare-local-share through registerHostIpcProxies with focused originating window confirmation', async () => {
    const prepareShare = findHostIpcEntry('plugin-market:prepare-share')!;
    const prepareLocal = findHostIpcEntry('plugin-market:prepare-local-share')!;
    const entries = [prepareShare, prepareLocal];

    const state = {
      owner: { dataOwnerId: 'owner-1' as string | null, ownerGeneration: 1, canEnterApp: true },
      boundaryPending: false,
      localConfirmed: false,
      shareUrl: SHARE_URL_A,
    };
    const streamAbort = new AbortController();
    const modelConnection = { id: 'stream-1', instance: 'host-1', owner: { dataOwnerId: 'owner-1', ownerGeneration: 1 }, signal: streamAbort.signal };

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith('/control/ipc-manifest')) {
        return new Response(JSON.stringify({
          protocol: 1,
          instanceId: 'host-1',
          entries: entries.map(entry => ({ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) })),
        }), { status: 200 });
      }
      if (url.includes(encodeURIComponent('internal:document-lifetime'))) {
        return new Response(JSON.stringify({ ok: true, result: 'ticket-1' }), { status: 200 });
      }
      if (url.includes(encodeURIComponent('plugin-market:prepare-share'))) {
        return new Response(JSON.stringify({
          ok: true,
          result: { title: 'Demo', url: state.shareUrl, imageSvg: '<svg />' },
        }), { status: 200 });
      }
      if (url.includes(encodeURIComponent('plugin-market:prepare-local-share'))) {
        const uploadConfirmed = body.args?.[4] === true;
        return new Response(JSON.stringify({
          ok: true,
          result: uploadConfirmed
            ? { title: 'Local Demo', url: SHARE_URL_B, imageSvg: '<svg />' }
            : { confirmationRequired: true },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'not found' } }), { status: 404 });
    });

    const proxy = createHostIpcProxy({
      baseUrl: 'http://127.0.0.1:41234',
      token: 'synthetic',
      instanceId: 'host-1',
      fetch: fetchMock as unknown as typeof fetch,
      modelConnection: () => modelConnection,
      readOwner: () => state.owner,
      isOwnerBoundaryPending: () => state.boundaryPending,
      applyAuthState: () => {},
    });

    const winA = makeWindow(10, 'tok-a');
    const winB = makeWindow(20, 'tok-b');
    const windows = new Map<unknown, BrowserWindow>([
      [winA.sender, winA.window],
      [winB.sender, winB.window],
    ]);

    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    registerHostIpcProxies({
      ipcMain: {
        removeHandler: ch => handlers.delete(ch),
        handle: (ch, fn) => { handlers.set(ch, fn); },
      },
      proxy,
      entries,
      admit: {
        'trusted-app-renderer': () => {},
        'trusted-main-shell-renderer': () => {},
        'trusted-main-window-main-frame': () => {},
      },
      isFocusedSender: (event) => isFocusedAppContentWindow(windows.get(event.sender)),
    });

    const prepareShareHandler = handlers.get('plugin-market:prepare-share')!;
    const prepareLocalHandler = handlers.get('plugin-market:prepare-local-share')!;

    const prepared = await prepareShareHandler(winA.event, PLUGIN_ID, { includeAttribution: false });
    expect(prepared).toEqual({ title: 'Demo', url: SHARE_URL_A, imageSvg: '<svg />' });

    const clipA = clipboardDeps(() => true);
    await copyTextToClipboard(winA.event, { text: SHARE_URL_A }, clipA.deps);
    expect(clipA.written()).toBe(SHARE_URL_A);

    const clipB = clipboardDeps(() => true);
    await expect(copyTextToClipboard(winB.event, { text: SHARE_URL_A }, clipB.deps)).rejects.toThrow('[PERMISSION_DENIED]');

    const clipUnfocused = clipboardDeps(() => false);
    await expect(copyTextToClipboard(winA.event, { text: SHARE_URL_A }, clipUnfocused.deps)).rejects.toThrow('[PERMISSION_DENIED]');

    const needConfirm = await prepareLocalHandler(
      winA.event,
      'local/demo',
      OPERATION_ID,
      { includeAttribution: false },
      { version: '1.0.0', approvalToken: 'approved:rev-1' },
      false,
    );
    expect(needConfirm).toEqual({ confirmationRequired: true });
    await expect(copyTextToClipboard(winA.event, { text: SHARE_URL_B }, clipA.deps)).rejects.toThrow('[PERMISSION_DENIED]');

    winA.setFocused(true);
    const localReady = await prepareLocalHandler(
      winA.event,
      'local/demo',
      OPERATION_ID,
      { includeAttribution: false },
      { version: '1.0.0', approvalToken: 'approved:rev-1' },
      true,
    );
    expect(localReady).toEqual({ title: 'Local Demo', url: SHARE_URL_B, imageSvg: '<svg />' });
    await copyTextToClipboard(winA.event, { text: SHARE_URL_B }, clipA.deps);
    expect(clipA.written()).toBe(SHARE_URL_B);

    state.boundaryPending = true;
    await expect(copyTextToClipboard(winA.event, { text: SHARE_URL_B }, clipA.deps)).rejects.toThrow('[PERMISSION_DENIED]');
    state.boundaryPending = false;

    const prepared2 = await prepareShareHandler(winA.event, PLUGIN_ID, { includeAttribution: false });
    expect(prepared2).toEqual({ title: 'Demo', url: SHARE_URL_A, imageSvg: '<svg />' });
    winA.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    await expect(copyTextToClipboard(winA.event, { text: SHARE_URL_A }, clipA.deps)).rejects.toThrow('[PERMISSION_DENIED]');

    winA.sender.emit('did-stop-loading');
    await prepareShareHandler(winA.event, PLUGIN_ID, { includeAttribution: false });
    proxy.invalidate();
    await expect(copyTextToClipboard(winA.event, { text: SHARE_URL_A }, clipA.deps)).rejects.toThrow('[PERMISSION_DENIED]');

    state.shareUrl = 'https://evil.invalid/not-a-share';
    const forged = await prepareShareHandler(winA.event, PLUGIN_ID, { includeAttribution: false });
    expect(forged).toEqual({ title: 'Demo', url: 'https://evil.invalid/not-a-share', imageSvg: '<svg />' });
    await expect(copyTextToClipboard(winA.event, { text: 'https://evil.invalid/not-a-share' }, clipA.deps)).rejects.toThrow('[PERMISSION_DENIED]');

    state.shareUrl = SHARE_URL_A;
    await prepareShareHandler(winA.event, PLUGIN_ID, { includeAttribution: false });
    state.owner = { dataOwnerId: 'owner-2', ownerGeneration: 2, canEnterApp: true };
    await expect(copyTextToClipboard(winA.event, { text: SHARE_URL_A }, clipA.deps)).rejects.toThrow('[PERMISSION_DENIED]');
  });

  it('rejects unfocused or cross-window local-share upload confirmations before dispatch while keeping precheck, single upload, release, and invalidation intact', async () => {
    const prepareLocal = findHostIpcEntry('plugin-market:prepare-local-share')!;
    const releaseLocal = findHostIpcEntry('plugin-market:release-local-share')!;
    const entries = [prepareLocal, releaseLocal];
    const binding = { version: '1.0.0', approvalToken: 'approved:rev-1' };
    const winA = makeWindow(31, 'tok-win-a');
    const winB = makeWindow(32, 'tok-win-b');
    const windows = new Map<unknown, BrowserWindow>([
      [winA.sender, winA.window],
      [winB.sender, winB.window],
    ]);

    const state = {
      owner: { dataOwnerId: 'owner-1' as string | null, ownerGeneration: 1, canEnterApp: true },
      boundaryPending: false,
      uploadCount: 0,
      releaseCount: 0,
      committedOps: new Set<string>(),
      opOwners: new Map<string, string>(),
      pendingUploadGate: null as null | { started: () => void; release: Promise<void> },
    };
    const streamAbort = new AbortController();
    const modelConnection = { id: 'stream-dual', instance: 'host-dual', owner: { dataOwnerId: 'owner-1', ownerGeneration: 1 }, signal: streamAbort.signal };

    let nextTicket = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = init?.body ? JSON.parse(String(init.body)) as { documentTicket?: unknown; args?: unknown[] } | null : null;
      const body = parsed ?? {};
      const callerTicket = typeof body.documentTicket === 'string' ? body.documentTicket : '';
      if (url.endsWith('/control/ipc-manifest')) {
        return new Response(JSON.stringify({
          protocol: 1,
          instanceId: 'host-dual',
          entries: entries.map(entry => ({ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) })),
        }), { status: 200 });
      }
      if (url.includes(encodeURIComponent('internal:document-lifetime'))) {
        return new Response(JSON.stringify({ ok: true, result: `ticket-dual-${++nextTicket}` }), { status: 200 });
      }
      if (url.includes(encodeURIComponent('plugin-market:prepare-local-share'))) {
        const opId = String(body.args?.[1] ?? '');
        const options = body.args?.[2] as { includeAttribution?: boolean } | undefined;
        const uploadConfirmed = body.args?.[4] === true;
        if (!uploadConfirmed) {
          if (callerTicket) state.opOwners.set(opId, callerTicket);
          return new Response(JSON.stringify({ ok: true, result: { confirmationRequired: true } }), { status: 200 });
        }
        if (state.pendingUploadGate) {
          const gate = state.pendingUploadGate;
          state.pendingUploadGate = null;
          gate.started();
          await gate.release;
        }
        if (!state.committedOps.has(opId)) {
          state.uploadCount += 1;
          state.committedOps.add(opId);
        }
        return new Response(JSON.stringify({
          ok: true,
          result: {
            title: 'Local Dual',
            url: options?.includeAttribution ? SHARE_URL_A : SHARE_URL_B,
            imageSvg: '<svg />',
          },
        }), { status: 200 });
      }
      if (url.includes(encodeURIComponent('plugin-market:release-local-share'))) {
        const opId = String(body.args?.[0] ?? '');
        const ownerDoc = state.opOwners.get(opId);
        if (!ownerDoc || ownerDoc !== callerTicket) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'PRECONDITION_FAILED', message: 'not owner' } }), { status: 400 });
        }
        state.opOwners.delete(opId);
        state.releaseCount += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'not found' } }), { status: 404 });
    });

    const proxy = createHostIpcProxy({
      baseUrl: 'http://127.0.0.1:41234',
      token: 'synthetic',
      instanceId: 'host-dual',
      fetch: fetchMock as unknown as typeof fetch,
      modelConnection: () => modelConnection,
      readOwner: () => state.owner,
      isOwnerBoundaryPending: () => state.boundaryPending,
      applyAuthState: () => {},
    });

    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    registerHostIpcProxies({
      ipcMain: {
        removeHandler: ch => handlers.delete(ch),
        handle: (ch, fn) => { handlers.set(ch, fn); },
      },
      proxy,
      entries,
      admit: {
        'trusted-app-renderer': () => {},
        'trusted-main-shell-renderer': () => {},
        'trusted-main-window-main-frame': () => {},
      },
      isFocusedSender: (event) => isFocusedAppContentWindow(windows.get(event.sender)),
    });

    const prepareLocalHandler = handlers.get('plugin-market:prepare-local-share')!;
    const releaseLocalHandler = handlers.get('plugin-market:release-local-share')!;
    const opBlur = 'op-blur-' + 'a'.repeat(16);

    winA.setFocused(false);
    winB.setFocused(false);
    const precheck = await prepareLocalHandler(winA.event, 'local/demo', opBlur, { includeAttribution: false }, binding, false);
    expect(precheck).toEqual({ confirmationRequired: true });
    expect(state.uploadCount).toBe(0);

    winA.setFocused(false);
    winB.setFocused(true);
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opBlur, { includeAttribution: false }, binding, true),
    ).rejects.toThrow('[PERMISSION_DENIED]');
    expect(state.uploadCount).toBe(0);

    await expect(
      prepareLocalHandler(winB.event, 'local/demo', opBlur, { includeAttribution: false }, binding, true),
    ).rejects.toThrow('[PERMISSION_DENIED]');
    expect(state.uploadCount).toBe(0);

    await expect(releaseLocalHandler(winB.event, opBlur)).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(state.uploadCount).toBe(0);

    winA.setFocused(true);
    winB.setFocused(false);
    await expect(
      prepareLocalHandler(winA.event, 'local/other', opBlur, { includeAttribution: false }, binding, true),
    ).rejects.toThrow('[PERMISSION_DENIED]');
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opBlur, { includeAttribution: false }, { ...binding, approvalToken: 'approved:rev-2' }, true),
    ).rejects.toThrow('[PERMISSION_DENIED]');
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opBlur, { includeAttribution: false }, binding, 'true'),
    ).rejects.toThrow('[INVALID_PARAMS]');
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', 'op-unseen-' + 'z'.repeat(16), { includeAttribution: false }, binding, true),
    ).rejects.toThrow('[PERMISSION_DENIED]');
    const subframeEvent = {
      sender: winA.sender,
      senderFrame: { ...winA.frame, parent: winA.frame, frameToken: 'subframe-a' },
    } as unknown as IpcMainInvokeEvent;
    await expect(
      prepareLocalHandler(subframeEvent, 'local/demo', opBlur, { includeAttribution: false }, binding, true),
    ).rejects.toThrow('[PERMISSION_DENIED]');
    expect(state.uploadCount).toBe(0);

    const uploaded = await prepareLocalHandler(winA.event, 'local/demo', opBlur, { includeAttribution: false }, binding, true);
    expect(uploaded).toEqual({ title: 'Local Dual', url: SHARE_URL_B, imageSvg: '<svg />' });
    expect(state.uploadCount).toBe(1);

    const clipA = clipboardDeps(() => winA.window.isFocused());
    const clipB = clipboardDeps(() => winB.window.isFocused());
    await copyTextToClipboard(winA.event, { text: SHARE_URL_B }, clipA.deps);
    expect(clipA.written()).toBe(SHARE_URL_B);
    winB.setFocused(true);
    await expect(copyTextToClipboard(winB.event, { text: SHARE_URL_B }, clipB.deps)).rejects.toThrow('[PERMISSION_DENIED]');

    winA.setFocused(true);
    winB.setFocused(false);
    const attributed = await prepareLocalHandler(winA.event, 'local/demo', opBlur, { includeAttribution: true }, binding, true);
    expect(attributed).toEqual({ title: 'Local Dual', url: SHARE_URL_A, imageSvg: '<svg />' });
    expect(state.uploadCount).toBe(1);
    await copyTextToClipboard(winA.event, { text: SHARE_URL_A }, clipA.deps);
    expect(clipA.written()).toBe(SHARE_URL_A);

    winA.setFocused(false);
    winB.setFocused(true);
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opBlur, { includeAttribution: false }, binding, true),
    ).rejects.toThrow('[PERMISSION_DENIED]');
    expect(state.uploadCount).toBe(1);

    const opMidBlur = 'op-midblur-' + 'b'.repeat(16);
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opMidBlur, { includeAttribution: false }, binding, false),
    ).resolves.toEqual({ confirmationRequired: true });
    let releaseInFlight!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    state.pendingUploadGate = {
      started: markStarted,
      release: new Promise<void>(resolve => { releaseInFlight = resolve; }),
    };
    winA.setFocused(true);
    winB.setFocused(false);
    const inFlight = prepareLocalHandler(winA.event, 'local/demo', opMidBlur, { includeAttribution: false }, binding, true);
    await started;
    winA.setFocused(false);
    winB.setFocused(true);
    releaseInFlight();
    await expect(inFlight).resolves.toEqual({ title: 'Local Dual', url: SHARE_URL_B, imageSvg: '<svg />' });
    expect(state.uploadCount).toBe(2);
    await expect(copyTextToClipboard(winA.event, { text: SHARE_URL_B }, clipA.deps)).rejects.toThrow('[PERMISSION_DENIED]');
    winA.setFocused(true);
    winB.setFocused(false);
    await copyTextToClipboard(winA.event, { text: SHARE_URL_B }, clipA.deps);
    expect(clipA.written()).toBe(SHARE_URL_B);

    const opRelease = 'op-release-' + 'c'.repeat(16);
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opRelease, { includeAttribution: false }, binding, false),
    ).resolves.toEqual({ confirmationRequired: true });
    winA.setFocused(false);
    const releasesBefore = state.releaseCount;
    await releaseLocalHandler(winA.event, opRelease);
    expect(state.releaseCount).toBe(releasesBefore + 1);
    winA.setFocused(true);
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opRelease, { includeAttribution: false }, binding, true),
    ).rejects.toThrow('[PERMISSION_DENIED]');
    expect(state.uploadCount).toBe(2);

    const opBoundary = 'op-boundary-' + 'd'.repeat(16);
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opBoundary, { includeAttribution: false }, binding, false),
    ).resolves.toEqual({ confirmationRequired: true });
    state.boundaryPending = true;
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opBoundary, { includeAttribution: false }, binding, true),
    ).rejects.toThrow('[PERMISSION_DENIED]');
    state.boundaryPending = false;
    expect(state.uploadCount).toBe(2);

    const opNav = 'op-nav-' + 'e'.repeat(16);
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opNav, { includeAttribution: false }, binding, false),
    ).resolves.toEqual({ confirmationRequired: true });
    winA.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    winA.sender.emit('did-navigate');
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opNav, { includeAttribution: false }, binding, true),
    ).rejects.toThrow('[PERMISSION_DENIED]');
    expect(state.uploadCount).toBe(2);

    const opSwitch = 'op-switch-' + 'f'.repeat(16);
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opSwitch, { includeAttribution: false }, binding, false),
    ).resolves.toEqual({ confirmationRequired: true });
    state.owner = { dataOwnerId: 'owner-2', ownerGeneration: 2, canEnterApp: true };
    await expect(
      prepareLocalHandler(winA.event, 'local/demo', opSwitch, { includeAttribution: false }, binding, true),
    ).rejects.toThrow('[PERMISSION_DENIED]');
    expect(state.uploadCount).toBe(2);
  });

  it('fails closed when the native focus checker is missing, throws, or points to an unmarked or destroyed window', async () => {
    const prepareLocal = findHostIpcEntry('plugin-market:prepare-local-share')!;
    const binding = { version: '1.0.0', approvalToken: 'approved:rev-1' };
    const opId = 'op-failclosed-' + '9'.repeat(16);
    let uploadCount = 0;

    const buildProxy = (withScope = true) => {
      const stream = { id: 'stream-fc', instance: 'host-fc', owner: { dataOwnerId: 'owner-1', ownerGeneration: 1 }, signal: new AbortController().signal };
      const base = createHostIpcProxy({
        baseUrl: 'http://127.0.0.1:41234',
        token: 'synthetic',
        instanceId: 'host-fc',
        fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          if (url.endsWith('/control/ipc-manifest')) {
            return new Response(JSON.stringify({
              protocol: 1,
              instanceId: 'host-fc',
              entries: [{ channel: prepareLocal.channel, fingerprint: hostIpcFingerprint(prepareLocal) }],
            }), { status: 200 });
          }
          if (url.includes(encodeURIComponent('internal:document-lifetime'))) {
            return new Response(JSON.stringify({ ok: true, result: 'ticket-fc' }), { status: 200 });
          }
          if (body.args?.[4] === true) {
            uploadCount += 1;
            return new Response(JSON.stringify({ ok: true, result: { title: 'Should Not Upload', url: SHARE_URL_B, imageSvg: '<svg />' } }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, result: { confirmationRequired: true } }), { status: 200 });
        }) as unknown as typeof fetch,
        modelConnection: () => stream,
        readOwner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true }),
        applyAuthState: () => {},
      });
      if (withScope) return base;
      const { captureShareGrantScope: _omitted, ...withoutScope } = base;
      return withoutScope;
    };

    const register = (options: { isFocusedSender?: (event: IpcMainInvokeEvent) => boolean; withScope?: boolean }) => {
      const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
      registerHostIpcProxies({
        ipcMain: {
          removeHandler: ch => handlers.delete(ch),
          handle: (ch, fn) => { handlers.set(ch, fn); },
        },
        proxy: buildProxy(options.withScope ?? true),
        entries: [prepareLocal],
        admit: {
          'trusted-app-renderer': () => {},
          'trusted-main-shell-renderer': () => {},
          'trusted-main-window-main-frame': () => {},
        },
        isFocusedSender: options.isFocusedSender,
      });
      return handlers.get('plugin-market:prepare-local-share')!;
    };

    const winMarked = makeWindow(41, 'tok-marked', true);
    winMarked.setFocused(true);

    const missingChecker = register({});
    await expect(missingChecker(winMarked.event, 'local/demo', opId, { includeAttribution: false }, binding, false))
      .resolves.toEqual({ confirmationRequired: true });
    await expect(missingChecker(winMarked.event, 'local/demo', opId, { includeAttribution: false }, binding, true))
      .rejects.toThrow('[PERMISSION_DENIED]');

    const throwingChecker = register({
      isFocusedSender: () => { throw new Error('window lookup failed'); },
    });
    await expect(throwingChecker(winMarked.event, 'local/demo', opId, { includeAttribution: false }, binding, false))
      .resolves.toEqual({ confirmationRequired: true });
    await expect(throwingChecker(winMarked.event, 'local/demo', opId, { includeAttribution: false }, binding, true))
      .rejects.toThrow('[PERMISSION_DENIED]');

    const winUnmarked = makeWindow(42, 'tok-unmarked', false);
    winUnmarked.setFocused(true);
    const unmarkedChecker = register({
      isFocusedSender: (event) => isFocusedAppContentWindow(event.sender === winUnmarked.event.sender ? winUnmarked.window : null),
    });
    await expect(unmarkedChecker(winUnmarked.event, 'local/demo', opId, { includeAttribution: false }, binding, false))
      .resolves.toEqual({ confirmationRequired: true });
    await expect(unmarkedChecker(winUnmarked.event, 'local/demo', opId, { includeAttribution: false }, binding, true))
      .rejects.toThrow('[PERMISSION_DENIED]');

    const winDestroyed = makeWindow(43, 'tok-destroyed', true);
    winDestroyed.setFocused(true);
    const destroyedChecker = register({
      isFocusedSender: () => isFocusedAppContentWindow(winDestroyed.window),
    });
    await expect(destroyedChecker(winDestroyed.event, 'local/demo', opId, { includeAttribution: false }, binding, false))
      .resolves.toEqual({ confirmationRequired: true });
    winDestroyed.destroyWindow();
    await expect(destroyedChecker(winDestroyed.event, 'local/demo', opId, { includeAttribution: false }, binding, true))
      .rejects.toThrow('[PERMISSION_DENIED]');

    const missingScope = register({
      withScope: false,
      isFocusedSender: () => true,
    });
    await expect(missingScope(winMarked.event, 'local/demo', opId, { includeAttribution: false }, binding, false))
      .resolves.toEqual({ confirmationRequired: true });
    await expect(missingScope(winMarked.event, 'local/demo', opId, { includeAttribution: false }, binding, true))
      .rejects.toThrow('[PERMISSION_DENIED]');

    expect(uploadCount).toBe(0);
  });
});
