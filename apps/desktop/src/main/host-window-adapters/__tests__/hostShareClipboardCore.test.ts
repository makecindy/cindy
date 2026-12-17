import { EventEmitter } from 'node:events';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, registerHostIpcProxies } from '../../host-ipc-proxy';
import { clearIssuedClipboardText, copyTextToClipboard } from '../../textClipboard';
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

function makeWindow(id: number, frameToken: string) {
  const frame: MockFrame = {
    frameToken,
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
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  return { sender, frame, event };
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
    });

    const winA = makeWindow(10, 'tok-a');
    const winB = makeWindow(20, 'tok-b');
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
});
